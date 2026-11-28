/**
 * 合成调度（协议 v3）：按输出计划的顺序，一次合成一个片段，把 PCM 按帧下发给客户端。
 *
 * - 顺序只由计划决定：哪段先合成完都不改变播放顺序；
 * - 准入按客户端未播水位：到达高水位后不再启动新的合成，回落到低水位才恢复——
 *   播放慢或暂停只限制后续 TTS 启动，模型流读取从不在这里等待播放器；
 * - 失败与重试以片段尝试为单位：未出声的片段换 attempt 重试一次（只播一份），
 *   已出声的片段如实记为失败，已下发的前缀仍可播；
 * - 真取消（明确舍弃/挂断）传到 provider，取消中的任务在真正退出前不结束。
 */
import { CoreBridgeError } from '@siren/core-bridge';
import type { ServerWsMessage, TtsCompleteness, TtsProvider, TtsRequest, VoiceProfile, VoiceStyle } from '@siren/contracts';
import { ProviderError, REALTIME_OUTPUT_SAMPLE_RATE } from '@siren/contracts';
import { Pcm16Framer, pcmDurationMs } from '@siren/audio';
import { errorFields, type LatencyTracker, type Logger } from '@siren/telemetry';
import type { SirenConfig } from './config.ts';
import type { CallOutputQueue, OutputSegment, PcmFrameHeader, ResponsePlan } from './output-plan.ts';
import { newAttemptId } from './output-plan.ts';

export interface SegmentSynthesizerPort {
  sendJson(message: ServerWsMessage): void;
  /** 返回 false=连接已不可写（会话将按背压故障收口） */
  sendPcm(header: PcmFrameHeader, audio: Buffer): boolean;
  /** 正文首音到达：取消挂起的等待音 */
  onContentAudio(responseId: string): void;
  /** 片段音频已下发：挂播放回执看门狗 */
  onSegmentDelivered(plan: ResponsePlan, segment: OutputSegment): void;
  /** 片段的合成状态已变化（可能使整条回复收口） */
  onSegmentSettled(plan: ResponsePlan): void;
}

export interface SegmentSynthesizerDeps {
  callId: string;
  profile: VoiceProfile;
  style: VoiceStyle;
  tts: TtsProvider;
  /** 本通话片段的合成入口：由宿主传入（内部走统一 TTS 调度与推理槽） */
  synthesize: (callId: string, signal: AbortSignal, run: (signal: AbortSignal) => Promise<void>) => Promise<void>;
  output: SirenConfig['realtime']['output'];
  /** D07：活跃 pending/synthesizing 片段预算上限（从 stagedPieces 增量提升） */
  maxPending: number;
  /** 已带 call_id 作用域的日志 */
  log: Logger;
  queue: CallOutputQueue;
  isActive(): boolean;
  metricsOf(responseId: string): LatencyTracker | undefined;
  port: SegmentSynthesizerPort;
}

export class SegmentSynthesizer {
  private readonly log: Logger;
  private readonly cancels = new Map<string, AbortController>();
  /** 已下发片段的 PCM（回复音频留档用；有界，超过上限后不再保留） */
  readonly replyFrames = new Map<string, Buffer[]>();
  private retainedBytes = 0;
  private readonly retainLimitBytes: number;
  private pumping = false;
  private pumpLoop: Promise<void> | null = null;
  /** 最近一次客户端回执的未播水位 + 此后已下发的音频时长 */
  private reportedUnplayedMs = 0;
  private sentSinceReportMs = 0;
  private budgetHold = false;
  private readonly budgetWaiters: Array<() => void> = [];

  constructor(private readonly deps: SegmentSynthesizerDeps) {
    this.log = deps.log;
    // 单条回复最多保留 5 分钟 24k PCM16（约 14 MB）用于留档
    this.retainLimitBytes = REALTIME_OUTPUT_SAMPLE_RATE * 2 * 300;
  }

  /** 估算的客户端未播水位（ms）：客户端回执 + 回执之后新下发的音频 */
  get unplayedMs(): number {
    return this.reportedUnplayedMs + this.sentSinceReportMs;
  }

  /** 客户端回执的未播水位：重新从零累计此后下发的音频，并唤醒等预算的调用方 */
  noteUnplayedLevel(unplayedMs: number): void {
    this.reportedUnplayedMs = unplayedMs;
    this.sentSinceReportMs = 0;
    this.notifyBudget();
  }

  /** 一段音频已下发（等待音等不经本调度器的路径）：计入未播水位 */
  noteSentAudio(durationMs: number): void {
    this.sentSinceReportMs += durationMs;
  }

  /**
   * 一段已下发的音频离开了"未播"集合（播完、播放失败、被舍弃，或等不到回执记为 unknown）：
   * 从未播水位里扣除。客户端只回终态、不常发 progress 时，水位也不会只增不减——
   * 否则累计超过高水位后合成会永久停住。
   */
  noteConsumed(durationMs: number): void {
    if (!(durationMs > 0)) return;
    const fromReported = Math.min(this.reportedUnplayedMs, durationMs);
    this.reportedUnplayedMs -= fromReported;
    this.sentSinceReportMs = Math.max(0, this.sentSinceReportMs - (durationMs - fromReported));
    this.notifyBudget();
  }

  requestPump(): void {
    this.pump();
  }

  /** 等待预算释放（输出引擎限制待合成片段积压时使用） */
  waitForBudget(): Promise<void> {
    return new Promise((resolve) => this.budgetWaiters.push(resolve));
  }

  /** 唤醒等待预算的调用方（如明确舍弃释放了待合成片段积压） */
  wakeBudget(): void {
    this.notifyBudget();
  }

  /** 回复音频留档完成后释放该回复的临时 PCM，避免长通话 5 分钟后停止留档 */
  evictReplyFrames(segmentIds: string[]): void {
    for (const segmentId of segmentIds) {
      const frames = this.replyFrames.get(segmentId);
      if (!frames) continue;
      for (const frame of frames) this.retainedBytes = Math.max(0, this.retainedBytes - frame.length);
      this.replyFrames.delete(segmentId);
    }
  }

  /** 明确舍弃：取消该片段排队中/运行中的合成 */
  abortSegment(segmentId: string): void {
    this.cancels.get(segmentId)?.abort();
  }

  /** 通话终结：取消本电话排队中和运行中的合成 */
  dispose(): void {
    for (const controller of this.cancels.values()) controller.abort();
    this.notifyBudget();
  }

  /** 等在途的合成调度真正退出（取消已传入 provider；推理槽在那之前不释放） */
  async settled(): Promise<void> {
    while (this.pumpLoop) {
      try {
        await this.pumpLoop;
      } catch {
        // 泵内错误已记日志；继续等下一次循环
      }
    }
  }

  // -------------------------------------------------------------------------
  // 合成调度（按 plan 顺序，一次一个片段）
  // -------------------------------------------------------------------------

  private pump(): void {
    if (this.pumping || !this.deps.isActive()) return;
    this.pumping = true;
    const loop = (async () => {
      try {
        while (this.deps.isActive()) {
          const plan = this.deps.queue.nextWithWork();
          plan?.promotePending(this.deps.maxPending);
          const segment = plan?.nextPending();
          if (!plan || !segment) return;
          while (this.deps.isActive() && !this.admissionAllowed()) await this.waitForBudget();
          if (!this.deps.isActive()) return;
          if (plan.state === 'terminal' || segment.state !== 'pending') continue;
          await this.synthesizeSegment(plan, segment);
        }
      } catch (error) {
        this.log.error('output_pump_failed', errorFields(error));
      } finally {
        this.pumping = false;
        // 等待预算期间可能又有新片段/新回复进入
        const nextPlan = this.deps.queue.nextWithWork();
        nextPlan?.promotePending(this.deps.maxPending);
        if (this.deps.isActive() && nextPlan?.nextPending()) void this.pump();
      }
    })();
    this.pumpLoop = loop;
    const release = (): void => {
      if (this.pumpLoop === loop) this.pumpLoop = null;
    };
    void loop.then(release, release);
  }

  /** 准入：客户端未播水位达到高水位后不再启动新的合成，回落到低水位才恢复 */
  private admissionAllowed(): boolean {
    const { pcmHighWaterMs, pcmLowWaterMs } = this.deps.output;
    if (this.budgetHold) {
      if (this.unplayedMs > pcmLowWaterMs) return false;
      this.budgetHold = false;
    }
    if (this.unplayedMs >= pcmHighWaterMs) {
      if (!this.budgetHold) this.log.info('output_backpressure', { unplayed_ms: this.unplayedMs, high_water_ms: pcmHighWaterMs });
      this.budgetHold = true;
      return false;
    }
    return true;
  }

  private notifyBudget(): void {
    for (const waiter of this.budgetWaiters.splice(0)) waiter();
  }

  private async synthesizeSegment(plan: ResponsePlan, segment: OutputSegment): Promise<void> {
    segment.attempts += 1;
    const attemptId = newAttemptId();
    const controller = new AbortController();
    this.cancels.set(segment.segmentId, controller);
    segment.state = 'synthesizing';
    segment.attemptId = attemptId;
    // 同 provider 的有限重试：首次走流式，未出声即失败时第二次走整段合成
    const mode = segment.attempts === 1 ? 'stream' : 'batch';
    let sequence = 0;
    let framesEmitted = 0;
    let finish: TtsCompleteness | null = null;
    // 网络块边界不等于音频帧：攒够 20ms 再发，尾量最后补齐。
    // 采样率全链路保留（P0-7）：pcm 头带每块音频的真实采样率，游标单位是该采样率下的采样帧
    const framer = new Pcm16Framer(20, REALTIME_OUTPUT_SAMPLE_RATE, (frame, rate) => {
      const firstFrame = framesEmitted++ === 0;
      this.emitFrame(plan, segment, { response_id: plan.responseId, segment_id: segment.segmentId, sequence: sequence++, attempt_id: attemptId, rate, bytes: frame.length }, frame, firstFrame);
    });
    try {
      await this.runAttempt(mode, plan, segment, controller.signal, framer, (completeness) => {
        finish = completeness;
      });
      this.markSent(plan, segment, attemptId, framer, finish);
    } catch (error) {
      this.markFailed(plan, segment, attemptId, framer, controller.signal.aborted, error);
    } finally {
      this.cancels.delete(segment.segmentId);
      plan.promotePending(this.deps.maxPending);
      this.deps.port.onSegmentSettled(plan);
    }
  }

  /** 一次合成尝试：把 provider 的输出交给分帧器，结束后补齐尾量；严格执行 segmentMaxAudioMs 预算 */
  private async runAttempt(mode: 'stream' | 'batch', plan: ResponsePlan, segment: OutputSegment, signal: AbortSignal, framer: Pcm16Framer, onFinish: (completeness: TtsCompleteness) => void): Promise<void> {
    const request: TtsRequest = {
      text: segment.text,
      ...(segment.ttsScript !== null && segment.ttsScript !== segment.text ? { ttsScript: segment.ttsScript } : {}),
      profile: this.deps.profile,
      style: segment.direction ? { ...this.deps.style, direction: segment.direction } : this.deps.style,
      format: 'pcm',
      sampleRate: REALTIME_OUTPUT_SAMPLE_RATE,
      language: this.deps.profile.language
    };
    const maxAudioMs = this.deps.output.segmentMaxAudioMs;
    await this.deps.synthesize(this.deps.callId, signal, async (runSignal) => {
      const attemptController = new AbortController();
      const forwardAbort = (): void => attemptController.abort(runSignal.reason);
      if (runSignal.aborted) attemptController.abort(runSignal.reason);
      else runSignal.addEventListener('abort', forwardAbort, { once: true });
      let truncatedByBudget = false;
      const pushWithinBudget = (audio: Buffer, sampleRate: number): boolean => {
        if (!(maxAudioMs > 0)) {
          framer.push(audio, sampleRate);
          return false;
        }
        const maxSamples = Math.max(1, Math.floor((sampleRate * maxAudioMs) / 1000));
        const remainingSamples = maxSamples - framer.emittedSamples;
        if (remainingSamples <= 0) {
          truncatedByBudget = true;
          return true;
        }
        const maxBytes = remainingSamples * 2;
        if (audio.length > maxBytes) {
          framer.push(audio.subarray(0, maxBytes), sampleRate);
          truncatedByBudget = true;
          return true;
        }
        framer.push(audio, sampleRate);
        return false;
      };
      try {
        if (mode === 'stream') {
          for await (const chunk of this.deps.tts.synthesizeStream(request, attemptController.signal)) {
            if (chunk.finish) onFinish(chunk.finish.completeness);
            this.deps.metricsOf(plan.responseId)?.mark('tts_first_chunk');
            if (pushWithinBudget(chunk.audio, chunk.sampleRate)) {
              onFinish('truncated');
              this.log.warn('segment_audio_budget_truncated', { segment_id: segment.segmentId, max_audio_ms: maxAudioMs });
              attemptController.abort();
              break;
            }
          }
        } else {
          const result = await this.deps.tts.synthesize(request, attemptController.signal);
          onFinish(result.completeness ?? 'unconfirmed');
          if (pushWithinBudget(result.audio, result.sampleRate)) {
            onFinish('truncated');
            this.log.warn('segment_audio_budget_truncated', { segment_id: segment.segmentId, max_audio_ms: maxAudioMs });
          }
        }
        framer.flush();
      } catch (error) {
        if (truncatedByBudget && !runSignal.aborted) {
          framer.flush();
          return;
        }
        // R08：异常断流（排除明确舍弃、真挂断与已终止计划）先交出分帧器里已收到的完整有效采样再报部分失败
        if (!runSignal.aborted && !signal.aborted && this.deps.isActive() && plan.state !== 'terminal') {
          framer.flush();
        }
        throw error;
      } finally {
        runSignal.removeEventListener('abort', forwardAbort);
      }
    });
  }

  private emitFrame(plan: ResponsePlan, segment: OutputSegment, header: PcmFrameHeader, frame: Buffer, firstFrame: boolean): void {
    this.deps.port.sendPcm(header, frame);
    if (firstFrame) {
      const metrics = this.deps.metricsOf(plan.responseId);
      metrics?.mark('content_audio_play_request');
      metrics?.mark('audio_play_request');
    }
    // B6：正文首音到达 = 取消挂起的等待音（不是正文文本到达——等待音要盖的正是首音延迟）
    this.deps.port.onContentAudio(plan.responseId);
    this.retain(segment.segmentId, frame);
  }

  /** provider 正常结束：片段收口为已下发；没有任何音频则按失败处理 */
  private markSent(plan: ResponsePlan, segment: OutputSegment, attemptId: string, framer: Pcm16Framer, finish: TtsCompleteness | null): void {
    const samples = framer.emittedSamples;
    segment.sentSamples = samples;
    if (!this.deps.isActive() || plan.state === 'terminal') {
      segment.state = 'cancelled';
      segment.playback.state = 'cancelled';
      return;
    }
    if (samples === 0) throw new ProviderError('tts_failed', 'output-engine', 'tts produced no audio');
    segment.state = 'sent';
    segment.totalSamples = samples;
    segment.sampleRate = framer.sampleRate;
    segment.completeness = finish ?? 'unconfirmed';
    segment.playback.attemptId = attemptId;
    segment.playback.state = 'sent';
    this.sentSinceReportMs += pcmDurationMs(samples * 2, framer.sampleRate);
    this.deps.port.sendJson({
      t: 'segment_end',
      response_id: plan.responseId,
      segment_id: segment.segmentId,
      attempt_id: attemptId,
      total_samples: samples,
      completeness: segment.completeness
    });
    this.deps.port.onSegmentDelivered(plan, segment);
  }

  /** provider 失败/取消/无音频：按是否已出声、是否真取消、是否可重试迁移片段状态 */
  private markFailed(plan: ResponsePlan, segment: OutputSegment, attemptId: string, framer: Pcm16Framer, aborted: boolean, error: unknown): void {
    const samples = framer.emittedSamples;
    const rate = framer.sampleRate;
    if (aborted || !this.deps.isActive()) {
      segment.state = 'cancelled';
      segment.playback.state = 'cancelled';
    } else if (samples === 0 && segment.attempts < 2) {
      // 未出声的片段：换 attempt 重试一次，只播一份
      this.log.warn('tts_attempt_failed_retry', { ...errorFields(error), segment_id: segment.segmentId, attempt: segment.attempts });
      segment.state = 'pending';
      segment.attemptId = null;
    } else {
      segment.state = 'failed';
      segment.failure = { code: errorCode(error), prefixValid: samples > 0 };
      segment.sentSamples = samples;
      segment.totalSamples = samples > 0 ? samples : null;
      segment.sampleRate = samples > 0 ? rate : null;
      segment.playback.attemptId = samples > 0 ? attemptId : null;
      segment.playback.state = samples > 0 ? 'sent' : 'failed';
      if (samples > 0) this.sentSinceReportMs += pcmDurationMs(samples * 2, rate);
      this.deps.port.sendJson({
        t: 'segment_failed',
        response_id: plan.responseId,
        segment_id: segment.segmentId,
        attempt_id: samples > 0 ? attemptId : null,
        code: segment.failure.code,
        played_prefix_valid: samples > 0
      });
      if (samples > 0) this.deps.port.onSegmentDelivered(plan, segment);
      this.log.warn('tts_segment_failed', { ...errorFields(error), segment_id: segment.segmentId, sent_samples: samples });
    }
  }

  private retain(segmentId: string, audio: Buffer): void {
    if (this.retainedBytes >= this.retainLimitBytes) return;
    let frames = this.replyFrames.get(segmentId);
    if (!frames) {
      frames = [];
      this.replyFrames.set(segmentId, frames);
    }
    frames.push(audio);
    this.retainedBytes += audio.length;
  }
}

function errorCode(error: unknown): string {
  if (error instanceof ProviderError) return error.code;
  if (error instanceof CoreBridgeError) return error.code;
  return 'tts_failed';
}
