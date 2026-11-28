/**
 * 输出引擎（协议 v3）：Core 流 → 文本分段 → 输出计划 → TTS 统一调度 → PCM 下发 → 播放投影。
 *
 * 与旧 ReplyPipeline 的区别：
 * - core reader 永远排空模型流：播放慢或暂停只限制后续 TTS 启动，不让读流等播放器 drain；
 * - 待合成的是对已提交片段的引用（文本片段 + 输出计划里的 sequence），不是无限内存字符串；
 * - 一条回复一个 ResponsePlan；同一通话所有回复在 CallOutputQueue 里按提交顺序排队，
 *   新回复永远排在旧回复未播内容之后；
 * - 普通插话不经过这里取消任何东西；只有明确舍弃、挂断、不可恢复故障才真取消；
 * - "模型完成 / TTS 流结束 / 片段实际播完 / 回复全部应播片段终结 / 电话结束"分别记录。
 */
import type { CoreBridge, CoreCallTrigger, CorePlaybackReport, CoreTurnInput } from '@siren/core-bridge';
import { CoreBridgeError } from '@siren/core-bridge';
import type { CallSegmentPlayback, ModelExecState, ServerWsMessage, TtsCompleteness, TtsProvider, VoiceProfile, VoiceStyle } from '@siren/contracts';
import { ProviderError, REALTIME_OUTPUT_SAMPLE_RATE } from '@siren/contracts';
import { chunkPcm16, pcmDurationMs, samplesForDuration } from '@siren/audio';
import { errorFields, LatencyTracker, type Logger } from '@siren/telemetry';
import type { SirenConfig } from './config.ts';
import { resolveStyle } from './emotion.ts';
import { emotionToFillerCategory } from './emotion.ts';
import type { FillerManager } from './filler-manager.ts';
import { CallOutputQueue, isTerminalPlayback, newAttemptId, ResponsePlan, type OutputSegment } from './output-plan.ts';
import { SentenceSplitter } from './sentence-splitter.ts';
import { normalizeTtsScript } from './tts-script.ts';

export interface OutputEnginePort {
  sendJson(message: ServerWsMessage): void;
  /** 返回 false=连接已不可写（会话将按背压故障收口） */
  sendPcm(header: { response_id: string; segment_id: string; sequence: number; attempt_id: string; rate: number; bytes: number }, audio: Buffer): boolean;
  /** 用户当前是否有未结束的回合（filler 门禁：发言权不在char时不插等待音） */
  userInputOpen(): boolean;
  onModelState(state: ModelExecState, responseId?: string): void;
  /** 输出队列可能从"有未结算音频"变为空（主动发言门禁据此重新计时） */
  onQueueMaybeEmpty(): void;
  /** 宿主确认接纳一条话轮（含宿主话轮标识，供排队中的机会话轮按真实终态取消） */
  onAdmitted?: (turnId: string, estTurnId: string, replayed: boolean) => void;
  /** 一条回复的合成全部收口：生成侧事实（回复音频在此留档，不等播放回执） */
  onResponseSynthesized?: (plan: ResponsePlan) => void;
  /** 一条回复的输出终态已确定（话轮落库、metrics） */
  onResponseSettled?: (plan: ResponsePlan) => void;
}

export interface OutputEngineDeps {
  callId: string;
  conversationId: string | null;
  profile: VoiceProfile;
  tts: TtsProvider;
  core: CoreBridge;
  /** 本通话片段的合成入口：由宿主传入（内部走统一 TTS 调度与推理槽） */
  synthesize: (callId: string, signal: AbortSignal, run: (signal: AbortSignal) => Promise<void>) => Promise<void>;
  fillers: FillerManager;
  fillerDelayMs: number;
  realtime: SirenConfig['realtime'];
  logger: Logger;
  port: OutputEnginePort;
}

interface Reader {
  controller: AbortController;
  settlePromise: Promise<unknown>;
}

/** 挂断后等待模型流读取器退出的上限（取消已发出；对端不配合时不再无限等） */
const READER_SHUTDOWN_BOUND_MS = 2000;

export class OutputEngine {
  private readonly log: Logger;
  private readonly queue = new CallOutputQueue();
  private readonly readers = new Map<string, Reader>();
  private readonly segmentCancels = new Map<string, AbortController>();
  private readonly receiptTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly work = new Set<Promise<unknown>>();
  /** 已下发片段的 PCM（回复音频留档用；有界，超过上限后停止保留并标记留档不完整） */
  readonly replyFrames = new Map<string, Buffer[]>();
  /** 各回复的延迟打点器（规范第 39 节口径：等待音与正文首音分开计） */
  private readonly metrics = new Map<string, LatencyTracker>();
  private retainedBytes = 0;
  private readonly retainLimitBytes: number;
  private readonly style: VoiceStyle;
  private pumping = false;
  private active = true;
  /** 最近一次客户端回执的未播水位 + 此后已下发的音频时长 */
  private reportedUnplayedMs = 0;
  private sentSinceReportMs = 0;
  private budgetHold = false;
  private budgetWaiters: Array<() => void> = [];

  constructor(private readonly deps: OutputEngineDeps) {
    this.log = deps.logger.child({ component: 'output-engine', call_id: deps.callId });
    this.style = resolveStyle(deps.profile);
    // 单条回复最多保留 5 分钟 24k PCM16（约 14 MB）用于留档
    this.retainLimitBytes = REALTIME_OUTPUT_SAMPLE_RATE * 2 * 300;
  }

  /** 本通话发起的模型执行是否仍在进行 */
  get modelBusy(): boolean {
    return this.readers.size > 0;
  }

  /** 是否还有未结算的音频（待合成/合成中/已下发未播完） */
  get hasUnsettledAudio(): boolean {
    return !this.queue.isEmpty;
  }

  /** 估算的客户端未播水位（ms）：客户端回执 + 回执之后新下发的音频 */
  get unplayedMs(): number {
    return this.reportedUnplayedMs + this.sentSinceReportMs;
  }

  /** 最近一条仍有未播内容的回复（明确舍弃的默认目标） */
  interruptedTarget(): ResponsePlan | null {
    return this.queue.interruptedTarget();
  }

  /** 本通话此前回复的"已生成 vs 已播"事实（片段粒度），随下一次用户话轮上报宿主 */
  playbackReports(limit = 5): CorePlaybackReport[] {
    const out: CorePlaybackReport[] = [];
    for (const plan of [...this.queue.all()].reverse().slice(0, limit)) {
      const discarded = plan.termination === 'discarded';
      const summary = plan.unheardSummary();
      if (!discarded && summary.drained === summary.total && summary.unplayedFrom === null && summary.partial === null) continue;
      const partialSegment = plan.segments.find((segment) => segment.playback.state === 'partial');
      out.push({
        responseId: plan.responseId,
        segmentsTotal: summary.total,
        segmentsDrained: summary.drained,
        ...(partialSegment
          ? { partial: { sequence: partialSegment.sequence, playedSamples: partialSegment.playback.playedSamples, totalSamples: partialSegment.totalSamples } }
          : {}),
        unplayedFrom: summary.unplayedFrom,
        discarded
      });
    }
    return out;
  }

  segmentPlaybackFacts(): CallSegmentPlayback[] {
    return this.queue.all().flatMap((plan) => plan.playbackFacts());
  }

  // -------------------------------------------------------------------------
  // 模型执行
  // -------------------------------------------------------------------------

  /**
   * 为一次已提交的用户话轮（或程序触发的通话话轮）读取模型流并生成输出计划。
   * 模型流结束（或失败）即返回，不等待合成与播放。
   */
  startResponse(params: { turnId: string; userText: string; audioRef?: string; trigger?: CoreCallTrigger; metrics: LatencyTracker }): ResponsePlan {
    const plan = new ResponsePlan(params.turnId);
    this.queue.add(plan);
    this.metrics.set(params.turnId, params.metrics);
    const reader: Reader = { controller: new AbortController(), settlePromise: Promise.resolve() };
    this.readers.set(params.turnId, reader);
    const run = this.readModelStream(plan, params.turnId, params);
    reader.settlePromise = run;
    this.track(run);
    this.scheduleFiller(plan.responseId);
    return plan;
  }

  private async readModelStream(plan: ResponsePlan, turnId: string, params: { userText: string; audioRef?: string; trigger?: CoreCallTrigger; metrics: LatencyTracker }): Promise<void> {
    const { realtime } = this.deps;
    const splitter = new SentenceSplitter({ softChars: realtime.segments.softChars, maxChars: realtime.segments.maxChars });
    const input: CoreTurnInput = {
      conversationId: this.deps.conversationId ?? undefined,
      callId: this.deps.callId,
      turnId: turnId,
      text: params.userText,
      modality: 'voice_call',
      ...(params.audioRef ? { audioRef: params.audioRef } : {}),
      playbackReport: params.trigger ? [] : this.playbackReports(),
      ...(params.trigger ? { trigger: params.trigger } : {})
    };
    const cancelled = (): boolean => !this.active || this.readers.get(turnId)?.controller.signal.aborted === true;
    this.deps.port.onModelState('queued', turnId);
    let received = '';
    try {
      await this.readWithRetry(input, turnId, async (deltaText) => {
        if (cancelled()) return;
        params.metrics.mark('llm_first_token');
        received += deltaText;
        for (const sentence of splitter.push(deltaText)) {
          await this.addContentSegment(plan, turnId, sentence, params.metrics);
        }
      });
      if (cancelled()) return;
      const rest = splitter.flush();
      if (rest) await this.addContentSegment(plan, turnId, rest, params.metrics);
      // 模型文字结束不取消等待音：等待音要盖的是之后的首音延迟，由正文首音取消
      plan.close(received);
      this.deps.port.onModelState('finalizing', turnId);
      this.deps.port.sendJson({ t: 'reply', response_id: turnId, text: received, emotion: this.style.emotion });
    } catch (error) {
      if (cancelled()) return;
      // Core 中途失败：已收到的原文保真保留并下发；未成句的尾部不再合成，回复如实标记为截断
      plan.markTruncated(received, error instanceof CoreBridgeError ? error.code : 'core_failed');
      this.deps.port.sendJson({ t: 'reply', response_id: turnId, text: received });
      this.deps.port.sendJson({
        t: 'error',
        code: error instanceof CoreBridgeError && error.code === 'core_timeout' ? 'core_timeout' : 'core_failed',
        message: 'core reply failed; text preserved'
      });
      this.log.warn('reply_generation_failed', { ...errorFields(error), stage: 'core', turn_id: turnId, received_len: received.length });
      this.cancelFiller(turnId); // 模型流出错：不会再有正文首音
    } finally {
      // 被取消的读取：已收到的原文仍要留在计划里（通话终结时话轮按 interrupted 落库，文字不丢）
      if (!plan.textClosed && received && !plan.text) plan.text = received;
      this.readers.delete(turnId);
      if (this.readers.size === 0) this.deps.port.onModelState('idle');
      this.settlePlan(plan);
      this.pump();
    }
  }

  /** 请求可能根本没到宿主（连接失败）时按同一幂等键（turn_id）重试，不换新话轮 */
  private async readWithRetry(input: CoreTurnInput, turnId: string, onDelta: (text: string) => Promise<void>): Promise<void> {
    let receivedAny = false;
    for (let attempt = 1; ; attempt++) {
      try {
        for await (const delta of this.deps.core.streamReply(input, (admission) => {
          this.deps.port.onModelState('running', turnId);
          this.deps.port.onAdmitted?.(turnId, admission.estTurnId, admission.replayed);
        })) {
          receivedAny = true;
          await onDelta(delta.text);
        }
        return;
      } catch (error) {
        if (!this.active || this.readers.get(turnId)?.controller.signal.aborted) return;
        const retryable = error instanceof CoreBridgeError && error.code === 'core_unreachable' && !receivedAny;
        if (retryable && attempt < 3) {
          this.log.warn('core_unreachable_retry', { turn_id: turnId, attempt });
          await delay(attempt * 400);
          continue;
        }
        throw error;
      }
    }
  }

  private async addContentSegment(plan: ResponsePlan, turnId: string, text: string, metrics: LatencyTracker): Promise<void> {
    // 有界：待合成片段积压到上限时才暂停读流（正常回复远达不到，这是资源边界不是播放背压）
    while (this.active && plan.segments.filter((segment) => segment.state === 'pending' || segment.state === 'synthesizing').length >= this.deps.realtime.segments.maxPending) {
      await this.waitForBudget();
    }
    if (!this.active || plan.state === 'terminal') return;
    if (text.length > this.deps.realtime.output.segmentMaxInputChars) {
      this.log.warn('segment_too_long_skipped', { response_id: plan.responseId, len: text.length, limit: this.deps.realtime.output.segmentMaxInputChars });
      return;
    }
    const script = normalizeTtsScript(text);
    if (script.ttsScript.length === 0) {
      // 整段都是动作/控制标签：不朗读，不进合成
      this.log.info('segment_unspeakable_skipped', { response_id: plan.responseId, len: text.length });
      return;
    }
    plan.addSegment(text, 'content', { ttsScript: script.ttsScript, direction: script.direction });
    if (script.unknownTags.length > 0) {
      this.log.info('tts_tags_unsupported', { response_id: plan.responseId, tags: script.unknownTags.length });
    }
    metrics.mark('first_sentence_ready');
    this.pump();
  }

  // -------------------------------------------------------------------------
  // 合成调度（按 plan 顺序，一次一个片段）
  // -------------------------------------------------------------------------

  requestPump(): void {
    this.pump();
  }

  private pump(): void {
    if (this.pumping || !this.active) return;
    this.pumping = true;
    this.track(
      (async () => {
        try {
          while (this.active) {
            const plan = this.queue.nextWithWork();
            const segment = plan?.nextPending();
            if (!plan || !segment) return;
            while (this.active && !this.admissionAllowed()) await this.waitForBudget();
            if (!this.active) return;
            await this.synthesizeSegment(plan, segment);
          }
        } catch (error) {
          this.log.error('output_pump_failed', errorFields(error));
        } finally {
          this.pumping = false;
          // 等待预算期间可能又有新片段/新回复进入
          if (this.active && this.queue.nextWithWork()?.nextPending()) void this.pump();
        }
      })()
    );
  }

  /** 准入：客户端未播水位达到高水位后不再启动新的合成，回落到低水位才恢复 */
  private admissionAllowed(): boolean {
    const { pcmHighWaterMs, pcmLowWaterMs } = this.deps.realtime.output;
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

  private waitForBudget(): Promise<void> {
    return new Promise((resolve) => this.budgetWaiters.push(resolve));
  }

  private notifyBudget(): void {
    for (const waiter of this.budgetWaiters.splice(0)) waiter();
  }

  private async synthesizeSegment(plan: ResponsePlan, segment: OutputSegment): Promise<void> {
    segment.attempts += 1;
    const attemptId = newAttemptId();
    const controller = new AbortController();
    this.segmentCancels.set(segment.segmentId, controller);
    segment.state = 'synthesizing';
    segment.attemptId = attemptId;
    // 同 provider 的有限重试：首次走流式，未出声即失败时第二次走整段合成
    const mode = segment.attempts === 1 ? 'stream' : 'batch';
    const request = {
      text: segment.text,
      ...(segment.ttsScript !== null && segment.ttsScript !== segment.text ? { ttsScript: segment.ttsScript } : {}),
      profile: this.deps.profile,
      style: segment.direction ? { ...this.style, direction: segment.direction } : this.style,
      format: 'pcm' as const,
      sampleRate: REALTIME_OUTPUT_SAMPLE_RATE,
      language: this.deps.profile.language
    };
    let sentSamples = 0;
    let sequence = 0;
    let finish: TtsCompleteness | null = null;
    // 采样率全链路保留（P0-7）：pcm 头带每块音频的真实采样率，游标单位是该采样率下的采样帧
    let rate = REALTIME_OUTPUT_SAMPLE_RATE;
    let frameBytes = samplesForDuration(rate, 20) * 2;
    let carry: Buffer = Buffer.alloc(0);
    const emit = (audio: Buffer): void => {
      if (audio.length === 0) return;
      this.deps.port.sendPcm(
        { response_id: plan.responseId, segment_id: segment.segmentId, sequence: sequence++, attempt_id: attemptId, rate, bytes: audio.length },
        audio
      );
      const metrics = this.metrics.get(plan.responseId);
      if (segment.kind === 'filler') {
        // 等待音只计历史首音口径（audio_play_request），不占正文首音
        metrics?.mark('audio_play_request');
        metrics?.setFillerPlayed();
      } else if (sentSamples === 0) {
        metrics?.mark('content_audio_play_request');
        metrics?.mark('audio_play_request');
      }
      sentSamples += audio.length >> 1;
      // B6：正文首音到达 = 取消挂起的等待音（不是正文文本到达——等待音要盖的正是首音延迟）
      if (segment.kind === 'content') this.cancelFiller(plan.responseId);
      this.retain(plan.responseId, segment.segmentId, audio);
    };
    // 网络块边界不等于音频帧：攒够 20ms 再发，尾量最后补齐
    const push = (audio: Buffer): void => {
      if (audio.length === 0) return;
      carry = carry.length === 0 ? audio : Buffer.concat([carry, audio]);
      while (carry.length >= frameBytes) {
        emit(carry.subarray(0, frameBytes));
        carry = carry.subarray(frameBytes);
      }
    };
    const setRate = (nextRate: number): void => {
      if (nextRate === rate || !(nextRate > 0)) return;
      emit(carry); // 换采样率：先把上一采样率的尾量发完
      carry = Buffer.alloc(0);
      rate = nextRate;
      frameBytes = samplesForDuration(rate, 20) * 2;
    };
    try {
      await this.deps.synthesize(this.deps.callId, controller.signal, async (signal) => {
        const metrics = this.metrics.get(plan.responseId);
        if (mode === 'stream') {
          for await (const chunk of this.deps.tts.synthesizeStream(request, signal)) {
            if (chunk.finish) finish = chunk.finish.completeness;
            metrics?.mark('tts_first_chunk');
            setRate(chunk.sampleRate);
            push(chunk.audio);
          }
        } else {
          const result = await this.deps.tts.synthesize(request, signal);
          finish = result.completeness ?? 'unconfirmed';
          setRate(result.sampleRate);
          for (const frame of chunkPcm16(result.audio, samplesForDuration(result.sampleRate, 20))) push(frame);
        }
        emit(carry);
      });
      segment.sentSamples = sentSamples;
      if (!this.active || plan.state === 'terminal') {
        segment.state = 'cancelled';
        segment.playback.state = 'cancelled';
        return;
      }
      if (sentSamples === 0) throw new ProviderError('tts_failed', 'output-engine', 'tts produced no audio');
      segment.state = 'sent';
      segment.totalSamples = sentSamples;
      segment.sampleRate = rate;
      segment.completeness = finish ?? 'unconfirmed';
      segment.playback.attemptId = attemptId;
      segment.playback.state = 'sent';
      this.sentSinceReportMs += pcmDurationMs(sentSamples * 2, rate);
      this.deps.port.sendJson({
        t: 'segment_end',
        response_id: plan.responseId,
        segment_id: segment.segmentId,
        attempt_id: attemptId,
        total_samples: sentSamples,
        completeness: segment.completeness
      });
      this.armReceiptWatchdog(plan, segment);
    } catch (error) {
      if (controller.signal.aborted || !this.active) {
        segment.state = 'cancelled';
        segment.playback.state = 'cancelled';
      } else if (sentSamples === 0 && segment.attempts < 2) {
        // 未出声的片段：换 attempt 重试一次，只播一份
        this.log.warn('tts_attempt_failed_retry', { ...errorFields(error), segment_id: segment.segmentId, attempt: segment.attempts });
        segment.state = 'pending';
        segment.attemptId = null;
      } else {
        segment.state = 'failed';
        segment.failure = { code: errorCode(error), prefixValid: sentSamples > 0 };
        segment.sentSamples = sentSamples;
        segment.totalSamples = sentSamples > 0 ? sentSamples : null;
        segment.sampleRate = sentSamples > 0 ? rate : null;
        segment.playback.attemptId = sentSamples > 0 ? attemptId : null;
        segment.playback.state = sentSamples > 0 ? 'sent' : 'failed';
        if (sentSamples > 0) this.sentSinceReportMs += pcmDurationMs(sentSamples * 2, rate);
        this.deps.port.sendJson({
          t: 'segment_failed',
          response_id: plan.responseId,
          segment_id: segment.segmentId,
          attempt_id: sentSamples > 0 ? attemptId : null,
          code: segment.failure.code,
          played_prefix_valid: sentSamples > 0
        });
        if (sentSamples > 0) this.armReceiptWatchdog(plan, segment);
        this.log.warn('tts_segment_failed', { ...errorFields(error), segment_id: segment.segmentId, sent_samples: sentSamples });
      }
    } finally {
      this.segmentCancels.delete(segment.segmentId);
      this.settlePlan(plan);
    }
  }

  /** 客户端始终不回执时不能永远占着输出队列：超过"音频时长 + 无进展期限"后记为 unknown */
  private armReceiptWatchdog(plan: ResponsePlan, segment: OutputSegment): void {
    const audioMs = pcmDurationMs(segment.sentSamples * 2, segment.sampleRate ?? REALTIME_OUTPUT_SAMPLE_RATE);
    const timer = setTimeout(() => {
      this.receiptTimers.delete(segment.segmentId);
      if (segment.playback.state === 'sent') {
        segment.playback.state = 'unknown';
        this.log.warn('playback_receipt_missing', { segment_id: segment.segmentId });
        this.settlePlan(plan);
      }
    }, audioMs + this.deps.realtime.playbackNoProgressMs * 2);
    timer.unref?.();
    this.receiptTimers.set(segment.segmentId, timer);
  }

  // -------------------------------------------------------------------------
  // 播放回执（客户端持有真实设备事实；这里只保存投影：单调、幂等、按尝试归属）
  // -------------------------------------------------------------------------

  onPlaybackProgress(message: { response_id: string; segment_id: string; attempt_id: string; played_samples: number; unplayed_ms: number }): void {
    this.reportedUnplayedMs = message.unplayed_ms;
    this.sentSinceReportMs = 0;
    this.notifyBudget();
    const segment = this.findSegment(message.response_id, message.segment_id);
    if (!segment || segment.attemptId !== message.attempt_id || isTerminalPlayback(segment.playback.state)) return;
    if (message.played_samples <= segment.playback.playedSamples) return; // 倒退/重复回执不覆盖新事实
    segment.playback.playedSamples = Math.min(message.played_samples, segment.totalSamples ?? message.played_samples);
  }

  /** 已下发、可以接收播放回执的片段：正常下发的，或失败但前缀有效的 */
  private playableSegment(responseId: string, segmentId: string): { plan: ResponsePlan; segment: OutputSegment } | null {
    const plan = this.queue.get(responseId);
    const segment = this.findSegment(responseId, segmentId);
    if (!plan || !segment) return null;
    const playable = segment.state === 'sent' || (segment.state === 'failed' && segment.failure?.prefixValid === true);
    return playable && isTerminalPlayback(segment.playback.state) === false ? { plan, segment } : null;
  }

  onPlaybackDrained(message: { response_id: string; segment_id: string; attempt_id: string; played_samples: number }): void {
    const located = this.playableSegment(message.response_id, message.segment_id);
    if (!located || located.segment.attemptId !== message.attempt_id) return;
    const { plan, segment } = located;
    this.clearReceiptWatchdog(segment.segmentId);
    segment.playback.playedSamples = Math.max(segment.playback.playedSamples, message.played_samples);
    // 真正播完：片段完整结束且应有采样帧全部被实际消费者消费。
    // 失败片段的有效前缀被消费完只是"听了一部分"（人工 stop / 截断 / 提前结束都不是 drained）
    segment.playback.state =
      segment.state === 'sent' && segment.totalSamples !== null && message.played_samples >= segment.totalSamples ? 'drained' : 'partial';
    this.settlePlan(plan);
  }

  onPlaybackFailed(message: { response_id: string; segment_id: string; attempt_id: string | null; played_samples: number }): void {
    const located = this.playableSegment(message.response_id, message.segment_id);
    if (!located) return;
    const { plan, segment } = located;
    if (message.attempt_id !== null && segment.attemptId !== message.attempt_id) return;
    this.clearReceiptWatchdog(segment.segmentId);
    segment.playback.playedSamples = Math.max(segment.playback.playedSamples, message.played_samples);
    segment.playback.state = 'failed';
    this.settlePlan(plan);
  }

  /** 明确舍弃：只终结目标回复的音频输出计划，不取消模型执行、不影响其他回复 */
  discardResponse(responseId: string, reason: string): ResponsePlan | null {
    const plan = this.queue.get(responseId);
    if (!plan || plan.state === 'terminal') return null;
    for (const segment of plan.terminate('discarded')) {
      this.segmentCancels.get(segment.segmentId)?.abort();
    }
    for (const segment of plan.segments) this.clearReceiptWatchdog(segment.segmentId);
    this.cancelFiller(responseId);
    plan.endAnnounced = true;
    this.deps.port.sendJson({ t: 'output_discarded', response_id: responseId, reason });
    this.deps.port.sendJson({
      t: 'output_end',
      response_id: responseId,
      state: 'discarded',
      unplayed_segments: plan.segments.filter((segment) => segment.playback.state !== 'drained').length
    });
    this.log.info('output_discarded', { response_id: responseId, reason, segments: plan.segments.length });
    this.deps.port.onQueueMaybeEmpty();
    return plan;
  }

  /** 通话终结：取消本电话的模型执行与排队/运行中的合成（取消传入 provider），等实际退出 */
  async shutdown(): Promise<void> {
    this.active = false;
    for (const [turnId, reader] of this.readers) {
      reader.controller.abort();
      void this.deps.core.cancel(turnId).catch(() => undefined);
    }
    for (const plan of this.queue.all()) {
      plan.terminate('cancelled');
      this.cancelFiller(plan.responseId);
    }
    for (const controller of this.segmentCancels.values()) controller.abort();
    for (const timer of this.receiptTimers.values()) clearTimeout(timer);
    this.receiptTimers.clear();
    this.metrics.clear();
    this.notifyBudget();
    // 模型流读取已取消：正常情况下宿主请求随之中止。收敛为有界等待——对端若不响应取消，
    // 通话收尾不能被它无限拖住（读取器已被标记取消，迟到的文字不会再推进任何状态）
    const readers = [...this.readers.values()].map((reader) => reader.settlePromise);
    await Promise.race([Promise.allSettled(readers), new Promise((resolve) => setTimeout(resolve, READER_SHUTDOWN_BOUND_MS))]);
    // 合成与音频保存必须等到真正退出（推理槽在那之前不释放）
    await Promise.allSettled([...this.work].filter((work) => !readers.includes(work)));
    // 通话终结时仍未收口的回复：把它们的终态交给会话（已提交的话轮要落库，不能随连接消失）
    for (const plan of this.queue.all()) {
      // 通话终结：已下发的音频（哪怕只合成了一部分）照常留档
      plan.textClosed = plan.textClosed || plan.state === 'terminal';
      this.notifySynthesized(plan);
      if (plan.endAnnounced) continue;
      plan.endAnnounced = true;
      this.deps.port.onResponseSettled?.(plan);
    }
  }

  /** 合成全部收口：生成侧事实先通知会话（留档不等客户端的播放回执） */
  private notifySynthesized(plan: ResponsePlan): void {
    if (plan.synthesisNotified || !plan.synthesisTerminal) return;
    plan.synthesisNotified = true;
    this.deps.port.onResponseSynthesized?.(plan);
  }

  /** 合成与播放全部收口（或音频计划被终结）时，向客户端宣告这条回复的输出终态 */
  private settlePlan(plan: ResponsePlan): void {
    this.notifySynthesized(plan);
    if (plan.endAnnounced) return;
    const termination = plan.settle();
    if (termination === null) return;
    plan.endAnnounced = true;
    const state = termination;
    this.deps.port.sendJson({
      t: 'output_end',
      response_id: plan.responseId,
      state,
      unplayed_segments: plan.segments.filter((segment) => segment.playback.state !== 'drained').length
    });
    this.deps.port.onQueueMaybeEmpty();
    this.deps.port.onResponseSettled?.(plan);
  }

  private retain(responseId: string, segmentId: string, audio: Buffer): void {
    if (this.retainedBytes >= this.retainLimitBytes) return;
    let frames = this.replyFrames.get(segmentId);
    if (!frames) {
      frames = [];
      this.replyFrames.set(segmentId, frames);
    }
    frames.push(audio);
    this.retainedBytes += audio.length;
  }

  // -------------------------------------------------------------------------
  // filler（等待音）：同一下行路径、同一发言权门禁，不另开输出通道
  // -------------------------------------------------------------------------

  private readonly fillerTimers = new Map<string, ReturnType<typeof setTimeout>>();

  /** 回复开始等待首音时安排一次延迟 filler；正文首音、用户开口或收尾时取消 */
  scheduleFiller(responseId: string): void {
    if (!this.deps.fillers.available || this.fillerTimers.has(responseId)) return;
    const timer = setTimeout(() => {
      this.fillerTimers.delete(responseId);
      this.playFiller(responseId);
    }, this.deps.fillerDelayMs);
    timer.unref?.();
    this.fillerTimers.set(responseId, timer);
  }

  cancelFiller(responseId: string): void {
    const timer = this.fillerTimers.get(responseId);
    if (timer) {
      clearTimeout(timer);
      this.fillerTimers.delete(responseId);
    }
  }

  private playFiller(responseId: string): void {
    const plan = this.queue.get(responseId);
    if (!plan || !this.active || plan.state === 'terminal') return;
    // 发言权不在char（她在说/在想），或已经有任何音频出声：不插。
    // 注意不能要求"队列为空"——等待音正是在首段合成期间才需要
    if (this.deps.port.userInputOpen() || this.queue.hasSentAudio) return;
    if (plan.segments.some((segment) => segment.sentSamples > 0)) return;
    const frames = this.deps.fillers.pickFrames(this.deps.profile.id, emotionToFillerCategory(this.style.emotion));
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
      this.deps.port.sendPcm(
        { response_id: responseId, segment_id: filler.segmentId, sequence: sequence++, attempt_id: attemptId, rate: REALTIME_OUTPUT_SAMPLE_RATE, bytes: frame.length },
        frame
      );
      samples += frame.length >> 1;
    }
    // 等待音只计历史首音口径（audio_play_request），不占正文首音
    this.metrics.get(responseId)?.mark('audio_play_request');
    this.metrics.get(responseId)?.setFillerPlayed();
    filler.sentSamples = samples;
    filler.totalSamples = samples;
    filler.sampleRate = REALTIME_OUTPUT_SAMPLE_RATE;
    filler.playback.attemptId = attemptId;
    filler.playback.state = 'sent';
    this.sentSinceReportMs += pcmDurationMs(samples * 2, REALTIME_OUTPUT_SAMPLE_RATE);
    this.deps.port.sendJson({
      t: 'segment_end',
      response_id: responseId,
      segment_id: filler.segmentId,
      attempt_id: attemptId,
      total_samples: samples,
      completeness: 'complete'
    });
    this.armReceiptWatchdog(plan, filler);
    this.log.info('filler_played', { response_id: responseId });
  }

  // -------------------------------------------------------------------------

  private findSegment(responseId: string, segmentId: string): OutputSegment | undefined {
    return this.queue.get(responseId)?.segments.find((segment) => segment.segmentId === segmentId);
  }

  private clearReceiptWatchdog(segmentId: string): void {
    const timer = this.receiptTimers.get(segmentId);
    if (timer) clearTimeout(timer);
    this.receiptTimers.delete(segmentId);
  }

  private track(work: Promise<unknown>): void {
    this.work.add(work);
    void work.then(
      () => this.work.delete(work),
      () => this.work.delete(work)
    );
  }
}

function errorCode(error: unknown): string {
  if (error instanceof ProviderError) return error.code;
  if (error instanceof CoreBridgeError) return error.code;
  return 'tts_failed';
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export { isTerminalPlayback };
