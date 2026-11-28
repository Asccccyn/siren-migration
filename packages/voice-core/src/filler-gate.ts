/**
 * 等待音门禁（filler）：与正文同一下行路径、同一发言权门禁，不另开输出通道。
 *
 * 回复开始等待首音时安排一次延迟播放；正文首音到达、用户开口或收尾时取消。
 * 她在说话或在想的时候不插等待音；本电话已有任何音频出声后也不再插。
 */
import type { ServerWsMessage, SirenEmotion } from '@siren/contracts';
import { REALTIME_OUTPUT_SAMPLE_RATE } from '@siren/contracts';
import { pcmDurationMs } from '@siren/audio';
import type { Logger } from '@siren/telemetry';
import { emotionToFillerCategory } from './emotion.ts';
import type { FillerManager } from './filler-manager.ts';
import { newAttemptId, type CallOutputQueue, type OutputSegment, type PcmFrameHeader, type ResponsePlan } from './output-plan.ts';

export interface FillerGatePort {
  /** 输出引擎是否仍在工作（挂断后不再插） */
  isActive(): boolean;
  /** 她当前有未结束的回合（发言权不在char时不插） */
  userInputOpen(): boolean;
  sendJson(message: ServerWsMessage): void;
  sendPcm(header: PcmFrameHeader, audio: Buffer): boolean;
  /** 等待音已出声：只计历史首音口径（audio_play_request），不占正文首音 */
  onPlayed(responseId: string): void;
  /** 一段音频已下发：计入客户端未播水位，并挂回执看门狗 */
  onSegmentSent(plan: ResponsePlan, segment: OutputSegment, audioMs: number): void;
}

export class FillerGate {
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(
    private readonly log: Logger,
    private readonly fillers: FillerManager,
    private readonly delayMs: number,
    private readonly queue: CallOutputQueue,
    private readonly profileId: string,
    private readonly emotion: SirenEmotion,
    private readonly port: FillerGatePort
  ) {}

  /** 回复开始等待首音时安排一次延迟 filler */
  schedule(responseId: string): void {
    if (!this.fillers.available || this.timers.has(responseId)) return;
    const timer = setTimeout(() => {
      this.timers.delete(responseId);
      this.playIfAllowed(responseId);
    }, this.delayMs);
    timer.unref?.();
    this.timers.set(responseId, timer);
  }

  cancel(responseId: string): void {
    const timer = this.timers.get(responseId);
    if (timer) {
      clearTimeout(timer);
      this.timers.delete(responseId);
    }
  }

  /** 通话终结：清掉全部挂起的等待音 */
  dispose(): void {
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }

  private playIfAllowed(responseId: string): void {
    const plan = this.queue.get(responseId);
    if (!plan || !this.port.isActive() || plan.state === 'terminal') return;
    // 发言权不在char（她在说/在想），或已经有任何音频出声：不插。
    // 注意不能要求"队列为空"——等待音正是在首段合成期间才需要
    if (this.port.userInputOpen() || this.queue.hasSentAudio) return;
    if (plan.segments.some((segment) => segment.sentSamples > 0)) return;
    const frames = this.fillers.pickFrames(this.profileId, emotionToFillerCategory(this.emotion));
    if (!frames || frames.length === 0) return;
    const filler = plan.insertFiller({ ttsScript: '', direction: null });
    const attemptId = newAttemptId();
    filler.state = 'sent';
    filler.attempts = 1;
    filler.attemptId = attemptId;
    filler.completeness = 'complete';
    let sequence = 0;
    let samples = 0;
    for (const frame of frames) {
      this.port.sendPcm(
        { response_id: responseId, segment_id: filler.segmentId, sequence: sequence++, attempt_id: attemptId, rate: REALTIME_OUTPUT_SAMPLE_RATE, bytes: frame.length },
        frame
      );
      samples += frame.length >> 1;
    }
    filler.sentSamples = samples;
    filler.totalSamples = samples;
    filler.sampleRate = REALTIME_OUTPUT_SAMPLE_RATE;
    filler.playback.attemptId = attemptId;
    filler.playback.state = 'sent';
    this.port.onPlayed(responseId);
    const audioMs = pcmDurationMs(samples * 2, REALTIME_OUTPUT_SAMPLE_RATE);
    this.port.sendJson({
      t: 'segment_end',
      response_id: responseId,
      segment_id: filler.segmentId,
      attempt_id: attemptId,
      total_samples: samples,
      completeness: 'complete'
    });
    this.port.onSegmentSent(plan, filler, audioMs);
    this.log.info('filler_played', { response_id: responseId });
  }
}
