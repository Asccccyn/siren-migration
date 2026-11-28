/**
 * 播放回执投影（协议 v3）。
 *
 * 客户端持有真实设备事实（实际消费了多少采样帧）；这里只保存服务端投影：
 * - 单调：倒退/重复回执不覆盖更新的进度；
 * - 按尝试归属：旧 attempt 的回执无效；
 * - 终态优先：已有终态的片段不再被改写；
 * - drained 的前提是片段完整结束且应有采样帧全部被实际消费者消费——
 *   人工 stop、截断、失败前缀播完都只是 partial，不是 drained。
 *
 * 客户端始终不回执时由看门狗收口为 unknown，不让它永远占住输出队列。
 */
import type { Logger } from '@siren/telemetry';
import type { CallOutputQueue, OutputSegment, ResponsePlan } from './output-plan.ts';
import { isTerminalPlayback, segmentAudioMs } from './output-plan.ts';

export interface PlaybackReceiptMessage {
  response_id: string;
  segment_id: string;
  attempt_id: string | null;
  played_samples: number;
}

export class PlaybackReceipts {
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly pending = new Map<string, { plan: ResponsePlan; segment: OutputSegment }>();
  private paused = false;

  /**
   * onSegmentClosed：该片段已有播放终态（或等不到回执）——它的音频不会再变回"未播"，
   * 调用方据此重估客户端未播水位（传入本次收口实际消除的剩余未播毫秒，避免与 progress 重复扣减）。
   * onSettled：可能使整条回复收口。
   */
  constructor(
    private readonly log: Logger,
    private readonly queue: CallOutputQueue,
    private readonly noProgressMs: number,
    private readonly onSegmentClosed: (segment: OutputSegment, remainingMs: number) => void,
    private readonly onSettled: (plan: ResponsePlan) => void
  ) {}

  /** 客户端暂停/恢复播放：暂停时冻结所有未决片段的看门狗；恢复时按当前队列重新起算（§10.8） */
  setPaused(paused: boolean): void {
    if (this.paused === paused) return;
    this.paused = paused;
    if (paused) {
      for (const timer of this.timers.values()) clearTimeout(timer);
      this.timers.clear();
      return;
    }
    for (const entry of this.pending.values()) {
      if (entry.segment.playback.state === 'sent') this.scheduleTimer(entry.plan, entry.segment);
    }
  }

  /** 片段已下发：客户端迟迟不回执时在"队列前方剩余音频 + 本段音频 + 无进展期限"后记为 unknown */
  arm(plan: ResponsePlan, segment: OutputSegment): void {
    this.pending.set(segment.segmentId, { plan, segment });
    if (!this.paused) this.scheduleTimer(plan, segment);
  }

  private scheduleTimer(plan: ResponsePlan, segment: OutputSegment): void {
    const existing = this.timers.get(segment.segmentId);
    if (existing) clearTimeout(existing);
    const queuedAheadMs = this.queuedUnplayedAheadMs(segment.segmentId);
    const delayMs = queuedAheadMs + segmentAudioMs(segment) + this.noProgressMs * 2;
    const timer = setTimeout(() => {
      this.timers.delete(segment.segmentId);
      this.pending.delete(segment.segmentId);
      if (this.paused) return;
      if (segment.playback.state === 'sent') {
        const remainingMs = this.remainingAudioMs(segment);
        segment.playback.state = 'unknown';
        this.log.warn('playback_receipt_missing', { segment_id: segment.segmentId });
        this.onSegmentClosed(segment, remainingMs);
        this.onSettled(plan);
      }
    }, delayMs);
    timer.unref?.();
    this.timers.set(segment.segmentId, timer);
  }

  /** 计算队列中排在 targetSegmentId 之前、尚未收口的音频总时长，避免排在后面的片段误超时 */
  private queuedUnplayedAheadMs(targetSegmentId: string): number {
    let total = 0;
    for (const plan of this.queue.all()) {
      for (const seg of plan.segments) {
        if (seg.segmentId === targetSegmentId) return total;
        if (seg.playback.state === 'sent') total += this.remainingAudioMs(seg);
      }
    }
    return total;
  }

  private remainingAudioMs(segment: OutputSegment): number {
    const totalMs = segmentAudioMs(segment);
    if (segment.totalSamples && segment.totalSamples > 0 && segment.playback.playedSamples > 0) {
      const ratio = Math.min(1, segment.playback.playedSamples / segment.totalSamples);
      return Math.max(0, Math.round(totalMs * (1 - ratio)));
    }
    return totalMs;
  }

  /** 进度回执：只推进当前 attempt 的游标 */
  progress(message: PlaybackReceiptMessage): void {
    const segment = this.find(message.response_id, message.segment_id);
    if (!segment || segment.attemptId !== message.attempt_id || isTerminalPlayback(segment.playback.state)) return;
    if (message.played_samples <= segment.playback.playedSamples) return; // 倒退/重复回执不覆盖新事实
    segment.playback.playedSamples = Math.min(message.played_samples, segment.totalSamples ?? message.played_samples);
  }

  /** 真正播完：片段完整结束（completeness === 'complete'）且应有采样帧全部被消费。截断/失败前缀播完只是 partial，不是 drained（§10.6） */
  drained(message: PlaybackReceiptMessage): void {
    const located = this.playable(message.response_id, message.segment_id);
    if (!located || located.segment.attemptId !== message.attempt_id) return;
    const { plan, segment } = located;
    const remainingMs = this.remainingAudioMs(segment);
    this.clear(segment.segmentId);
    segment.playback.playedSamples = Math.max(segment.playback.playedSamples, message.played_samples);
    const completeAndFull =
      segment.state === 'sent' &&
      segment.completeness === 'complete' &&
      segment.totalSamples !== null &&
      message.played_samples >= segment.totalSamples;
    segment.playback.state = completeAndFull ? 'drained' : 'partial';
    this.onSegmentClosed(segment, remainingMs);
    this.onSettled(plan);
  }

  failed(message: PlaybackReceiptMessage): void {
    const located = this.playable(message.response_id, message.segment_id);
    if (!located) return;
    const { plan, segment } = located;
    if (message.attempt_id !== null && segment.attemptId !== message.attempt_id) return;
    const remainingMs = this.remainingAudioMs(segment);
    this.clear(segment.segmentId);
    segment.playback.playedSamples = Math.max(segment.playback.playedSamples, message.played_samples);
    segment.playback.state = 'failed';
    this.onSegmentClosed(segment, remainingMs);
    this.onSettled(plan);
  }

  clear(segmentId: string): void {
    const timer = this.timers.get(segmentId);
    if (timer) clearTimeout(timer);
    this.timers.delete(segmentId);
    this.pending.delete(segmentId);
  }

  clearFor(plan: ResponsePlan): void {
    for (const segment of plan.segments) this.clear(segment.segmentId);
  }

  clearAll(): void {
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    this.pending.clear();
  }

  /** 已下发、可以接收播放回执的片段：正常下发的，或失败但前缀有效的 */
  private playable(responseId: string, segmentId: string): { plan: ResponsePlan; segment: OutputSegment } | null {
    const plan = this.queue.get(responseId);
    const segment = this.find(responseId, segmentId);
    if (!plan || !segment) return null;
    const playable = segment.state === 'sent' || (segment.state === 'failed' && segment.failure?.prefixValid === true);
    return playable && isTerminalPlayback(segment.playback.state) === false ? { plan, segment } : null;
  }

  private find(responseId: string, segmentId: string): OutputSegment | undefined {
    return this.queue.get(responseId)?.segments.find((segment) => segment.segmentId === segmentId);
  }
}
