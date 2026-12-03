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
 *
 * 本文件负责模型流读取与回复计划的收口；片段合成调度、播放回执投影、等待音门禁
 * 分别在 SegmentSynthesizer、PlaybackReceipts、FillerGate。
 */
import { setTimeout as delay } from 'node:timers/promises';
import type { CoreBridge, CoreCallTrigger, CorePlaybackReport, CoreTurnInput } from '@siren/core-bridge';
import { CoreBridgeError } from '@siren/core-bridge';
import type { CallSegmentPlayback, ModelExecState, ServerWsMessage, VoiceProfile } from '@siren/contracts';
import type { TtsProvider } from '@siren/contracts';
import { errorFields, LatencyTracker, type Logger } from '@siren/telemetry';
import type { SirenConfig } from './config.ts';
import type { FillerManager } from './filler-manager.ts';
import { FillerGate } from './filler-gate.ts';
import { CallOutputQueue, ResponsePlan, segmentAudioMs, type PcmFrameHeader } from './output-plan.ts';
import { PlaybackReceipts, type PlaybackReceiptMessage } from './playback-receipts.ts';
import { SegmentSynthesizer } from './segment-synthesizer.ts';
import { SentenceSplitter } from './sentence-splitter.ts';
import { normalizeTtsScript } from './tts-script.ts';
import { breezeSpeechText } from '@siren/provider-local-tts';

export interface OutputEnginePort {
  sendJson(message: ServerWsMessage): void;
  /** 返回 false=连接已不可写（会话将按背压故障收口） */
  sendPcm(header: PcmFrameHeader, audio: Buffer): boolean;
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
  replyProfile: () => VoiceProfile;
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
  /** 各回复的延迟打点器（规范第 39 节口径：等待音与正文首音分开计；D08 单条结算后即释放） */
  private readonly metrics = new Map<string, LatencyTracker>();
  /** D08：单条回复释放后仅保留有界未听摘要（最多 8 条），不保留整份 ResponsePlan 与全文 */
  private readonly settledReports: CorePlaybackReport[] = [];
  /** 记录已上报给宿主的播放摘要指纹（仅在状态变化时上报，避免重复注入同一旧状态） */
  private readonly lastReportedPlaybackSig = new Map<string, string>();
  private active = true;
  private readonly receipts: PlaybackReceipts;
  private readonly synth: SegmentSynthesizer;
  private readonly fillerGate: FillerGate;

  constructor(private readonly deps: OutputEngineDeps) {
    this.log = deps.logger.child({ component: 'output-engine', call_id: deps.callId });
    this.receipts = new PlaybackReceipts(this.log, this.queue, deps.realtime.playbackNoProgressMs, (segment, remainingMs) => {
      if (segment.kind === 'content' && segment.playback.state === 'drained') this.lastDrainedText = segment.text;
      // 片段已有播放终态：把该片段剩余未播时长从未播水位里扣除（不与 progress 重复扣减）
      this.synth.noteConsumed(remainingMs);
    }, (plan) => this.settlePlan(plan));
    this.synth = new SegmentSynthesizer({
      callId: deps.callId,
      tts: deps.tts,
      synthesize: deps.synthesize,
      output: deps.realtime.output,
      maxPending: deps.realtime.segments.maxPending,
      log: this.log,
      queue: this.queue,
      isActive: () => this.active,
      metricsOf: (responseId) => this.metrics.get(responseId),
      port: {
        sendJson: (message) => deps.port.sendJson(message),
        sendPcm: (header, audio) => deps.port.sendPcm(header, audio),
        onContentAudio: (responseId) => this.fillerGate.cancel(responseId),
        onSegmentDelivered: (plan, segment) => this.receipts.arm(plan, segment),
        onSegmentSettled: (plan) => this.settlePlan(plan)
      }
    });
    this.fillerGate = new FillerGate(this.log, deps.fillers, deps.fillerDelayMs, this.queue, {
      isActive: () => this.active,
      userInputOpen: () => deps.port.userInputOpen(),
      sendJson: (message) => deps.port.sendJson(message),
      sendPcm: (header, audio) => deps.port.sendPcm(header, audio),
      onPlayed: (responseId) => {
        const metrics = this.metrics.get(responseId);
        metrics?.mark('audio_play_request');
        metrics?.setFillerPlayed();
      },
      onSegmentSent: (plan, segment, audioMs) => {
        this.synth.noteSentAudio(audioMs);
        this.receipts.arm(plan, segment);
      }
    });
  }

  /** 本通话发起的模型执行是否仍在进行 */
  get modelBusy(): boolean {
    return this.readers.size > 0;
  }

  /** 是否还有未结算的音频（待合成/合成中/已下发未播完） */
  get hasUnsettledAudio(): boolean {
    return !this.queue.isEmpty;
  }

  /** 最近一轮助手回复文本（供起声时附和/语义交棒上下文判断，不改变输出顺序） */
  get lastAssistantText(): string {
    const head = this.queue.interruptedTarget();
    const active = head?.segments.find(segment => segment.kind === 'content' &&
      segment.playback.state === 'sent' && segment.playback.playedSamples > 0);
    return active?.text ?? this.lastDrainedText;
  }

  private lastDrainedText = '';

  /** 估算的客户端未播水位（ms）：客户端回执 + 回执之后新下发的音频 */
  get unplayedMs(): number {
    return this.synth.unplayedMs;
  }

  /** 已下发片段的 PCM（回复音频留档用） */
  get replyFrames(): Map<string, Buffer[]> {
    return this.synth.replyFrames;
  }

  /** 释放已留档回复的临时 PCM 帧缓冲 */
  evictReplyFrames(plan: ResponsePlan): void {
    this.synth.evictReplyFrames(plan.segments.map((segment) => segment.segmentId));
  }

  /** 客户端播放状态变化（暂停时冻结服务端看门狗，恢复时重新计时） */
  onPlaybackState(state: 'playing' | 'paused' | 'idle'): void {
    this.receipts.setPaused(state === 'paused');
  }

  /** 最近一条仍有未播内容的回复（明确舍弃的默认目标） */
  interruptedTarget(): ResponsePlan | null {
    return this.queue.interruptedTarget();
  }

  /** 本通话此前回复的"已生成 vs 已播"事实（片段粒度），随下一次用户话轮上报宿主 */
  playbackReports(limit = 5): CorePlaybackReport[] {
    const out: CorePlaybackReport[] = [];
    const seen = new Set<string>();
    for (const plan of [...this.queue.all()].reverse()) {
      const report = this.buildPlaybackReport(plan);
      if (report && !seen.has(report.responseId)) {
        seen.add(report.responseId);
        out.push(report);
        if (out.length >= limit) return out;
      }
    }
    for (let i = this.settledReports.length - 1; i >= 0 && out.length < limit; i--) {
      const report = this.settledReports[i]!;
      if (!seen.has(report.responseId)) {
        seen.add(report.responseId);
        out.push(report);
      }
    }
    return out;
  }

  private buildPlaybackReport(plan: ResponsePlan): CorePlaybackReport | null {
    const discarded = plan.termination === 'discarded';
    const summary = plan.unheardSummary();
    if (!discarded && summary.drained === summary.total && summary.unplayedFrom === null && summary.partial === null) return null;
    const partialSegment = plan.segments.find(
      (segment) => segment.playback.state === 'partial' || (segment.playback.state === 'sent' && segment.playback.playedSamples > 0)
    );
    const segments = plan.segments.map((segment) => ({
      sequence: segment.sequence,
      state: segment.playback.state,
      playedSamples: segment.playback.playedSamples,
      totalSamples: segment.totalSamples
    }));
    return {
      responseId: plan.responseId,
      segmentsTotal: summary.total,
      segmentsDrained: summary.drained,
      ...(partialSegment
        ? { partial: { sequence: partialSegment.sequence, playedSamples: partialSegment.playback.playedSamples, totalSamples: partialSegment.totalSamples } }
        : {}),
      unplayedFrom: summary.unplayedFrom,
      discarded,
      segments
    };
  }

  /** 只向宿主上报相对上次有变化的播放实况（避免旧回复无变化的播放说明在后续多轮重复注入） */
  private changedPlaybackReports(limit = 5): CorePlaybackReport[] {
    const all = this.playbackReports(limit);
    const changed: CorePlaybackReport[] = [];
    for (const report of all) {
      const sig = JSON.stringify(report);
      if (this.lastReportedPlaybackSig.get(report.responseId) === sig) continue;
      this.lastReportedPlaybackSig.set(report.responseId, sig);
      changed.push(report);
    }
    if (this.lastReportedPlaybackSig.size > 32) {
      const oldest = this.lastReportedPlaybackSig.keys().next().value;
      if (oldest) this.lastReportedPlaybackSig.delete(oldest);
    }
    return changed;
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
  startResponse(params: { turnId: string; userText: string; audioRef?: string; audioDurationMs?: number; environment?: CoreTurnInput['environment']; degradedAsr?: boolean; degradedAsrReason?: string; trigger?: CoreCallTrigger; metrics: LatencyTracker }): ResponsePlan {
    const plan = new ResponsePlan(params.turnId, this.deps.replyProfile);
    this.queue.add(plan);
    this.metrics.set(params.turnId, params.metrics);
    const reader: Reader = { controller: new AbortController(), settlePromise: Promise.resolve() };
    this.readers.set(params.turnId, reader);
    const run = this.readModelStream(plan, params.turnId, params);
    reader.settlePromise = run;
    // 读取器自身不向调用方返回结果；finally 里的收口若抛出只记日志，不留未处理的拒绝
    void run.catch((error) => this.log.warn('reply_reader_crashed', errorFields(error)));
    this.fillerGate.schedule(plan.responseId);
    return plan;
  }

  private async readModelStream(plan: ResponsePlan, turnId: string, params: { userText: string; audioRef?: string; audioDurationMs?: number; environment?: CoreTurnInput['environment']; degradedAsr?: boolean; degradedAsrReason?: string; trigger?: CoreCallTrigger; metrics: LatencyTracker }): Promise<void> {
    const { realtime } = this.deps;
    const splitter = new SentenceSplitter({ softChars: realtime.segments.softChars, maxChars: realtime.segments.maxChars });
    const input: CoreTurnInput = {
      conversationId: this.deps.conversationId ?? undefined,
      callId: this.deps.callId,
      turnId: turnId,
      text: params.userText,
      modality: 'voice_call',
      ...(params.environment ? { environment: params.environment } : {}),
      ...(params.audioRef ? { audioRef: params.audioRef } : {}),
      ...(typeof params.audioDurationMs === 'number' && Number.isFinite(params.audioDurationMs) ? { audioDurationMs: Math.round(params.audioDurationMs) } : {}),
      ...(params.degradedAsr ? { degradedAsr: true } : {}),
      ...(params.degradedAsr && params.degradedAsrReason ? { degradedAsrReason: params.degradedAsrReason } : {}),
      playbackReport: params.trigger ? [] : this.changedPlaybackReports(),
      ...(params.trigger ? { trigger: params.trigger } : {})
    };
    const cancelled = (): boolean => !this.active || this.readers.get(turnId)?.controller.signal.aborted === true;
    this.deps.port.onModelState('queued', turnId);
    let received = '';
    try {
      await this.readWithRetry(input, plan, async (deltaText) => {
        if (cancelled()) return;
        params.metrics.mark('llm_first_token');
        received += deltaText;
        plan.text = received;
        for (const sentence of splitter.push(deltaText)) {
          this.addContentSegment(plan, sentence, params.metrics);
        }
      });
      if (cancelled()) return;
      const rest = splitter.flush();
      if (rest) this.addContentSegment(plan, rest, params.metrics);
      // 模型文字结束不取消等待音：等待音要盖的是之后的首音延迟，由正文首音取消
      plan.close(received);
      this.deps.port.onModelState('finalizing', turnId);
      this.deps.port.sendJson({ t: 'reply', response_id: turnId, text: received, emotion: plan.profile.defaultEmotion });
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
      this.fillerGate.cancel(turnId); // 模型流出错：不会再有正文首音
    } finally {
      // 被取消的读取：已收到的原文仍要留在计划里（通话终结时话轮按 interrupted 落库，文字不丢）
      if (!plan.textClosed && received && !plan.text) plan.text = received;
      this.readers.delete(turnId);
      if (this.readers.size === 0) this.deps.port.onModelState('idle');
      if (plan.termination === 'discarded' && !plan.ledgerSettled) {
        // D06：音频早已被用户明确舍弃，但现在模型完整正文才真正封口——此时落账保证 assistant_text 完整非空
        this.finalizeDiscardedLedger(plan);
      } else {
        this.settlePlan(plan);
      }
      this.synth.requestPump();
    }
  }

  /** 请求可能根本没到宿主（连接失败）时按同一幂等键（turn_id）重试，不换新话轮 */
  private async readWithRetry(input: CoreTurnInput, plan: ResponsePlan, onDelta: (text: string) => Promise<void>): Promise<void> {
    const { turnId } = input;
    const signal = this.readers.get(turnId)?.controller.signal;
    let receivedAny = false;
    for (let attempt = 1; this.active && !signal?.aborted; attempt++) {
      try {
        for await (const delta of this.deps.core.streamReply(input, (admission) => {
          this.deps.port.onModelState('running', turnId);
          this.deps.port.onAdmitted?.(turnId, admission.estTurnId, admission.replayed);
        }, () => {
          plan.coreDecisionUnavailable = true;
        })) {
          receivedAny = true;
          await onDelta(delta.text);
        }
        return;
      } catch (error) {
        if (!this.active || signal?.aborted) return;
        const retryable = error instanceof CoreBridgeError && error.code === 'core_unreachable' && !receivedAny;
        if (retryable && attempt < 3) {
          this.log.warn('core_unreachable_retry', { turn_id: turnId, attempt });
          try {
            await delay(attempt * 400, undefined, { signal });
          } catch (delayError) {
            if (signal?.aborted) return;
            throw delayError;
          }
          continue;
        }
        throw error;
      }
    }
  }

  /**
   * 复审 D07：把读取 E 模型流与合成准入彻底解耦——永远非阻塞地把切好的短句放入有界待准入队列，
   * 绝不在 HTTP reader 里 await 播放/合成水位，避免长答暂停拖超时或悬挂 reader。
   */
  private addContentSegment(plan: ResponsePlan, text: string, metrics: LatencyTracker): void {
    if (!this.active || plan.state === 'terminal') return;
    const limit = Math.max(1, this.deps.realtime.output.segmentMaxInputChars);
    // 超出单段最大输入字符上限时安全拆分（不静默丢弃正文）
    const pieces = text.length > limit ? splitOverlongSegment(text, limit) : [text];
    for (const piece of pieces) {
      if (!this.active) return;
      const profile = plan.profile;
      const spoken = profile.provider === 'local' ? breezeSpeechText(piece, profile.defaultDirection) : piece;
      const script = normalizeTtsScript(spoken);
      if (!script.ttsScript || (profile.provider === 'local' && !/[\p{L}\p{N}]/u.test(script.ttsScript))) {
        this.log.info('segment_unspeakable_skipped', { response_id: plan.responseId, len: piece.length });
        continue;
      }
      plan.bindVoice(profile);
      const maxStagedChars = this.deps.realtime.segments.maxStagedChars ?? 120_000;
      const remainingChars = Math.max(0, maxStagedChars - this.queue.totalStagedChars);
      const wasOverflow = plan.stagedOverflow;
      const accepted = plan.stageContent(
        { text: piece, ttsScript: script.ttsScript, direction: script.direction },
        this.deps.realtime.segments.maxPending,
        { remainingChars }
      );
      if (!accepted) {
        if (!wasOverflow && plan.stagedOverflow) {
          this.log.warn('output_staged_budget_exceeded', {
            response_id: plan.responseId,
            staged_chars: this.queue.totalStagedChars,
            max_staged_chars: maxStagedChars
          });
          this.deps.port.sendJson({
            t: 'notice',
            code: 'output_staged_budget_exceeded',
            message: '本条回复待播文本超过音频暂存上限，正文已完整保留，超出部分不再排队合成。'
          });
        }
        continue;
      }
      if (script.unknownTags.length > 0) {
        this.log.info('tts_tags_unsupported', { response_id: plan.responseId, tags: script.unknownTags.length });
      }
      metrics.mark('first_sentence_ready');
      this.synth.requestPump();
    }
  }

  // -------------------------------------------------------------------------
  // 播放回执（客户端持有真实设备事实；这里只保存投影：单调、幂等、按尝试归属）
  // -------------------------------------------------------------------------

  onPlaybackProgress(message: PlaybackReceiptMessage & { unplayed_ms: number }): void {
    this.synth.noteUnplayedLevel(message.unplayed_ms);
    this.receipts.progress(message);
  }

  onPlaybackDrained(message: PlaybackReceiptMessage): void {
    this.receipts.drained(message);
  }

  onPlaybackFailed(message: PlaybackReceiptMessage): void {
    this.receipts.failed(message);
  }

  /** 明确舍弃：只终结目标回复的音频输出计划，不取消模型执行、不影响其他回复 */
  discardResponse(responseId: string, reason: string): ResponsePlan | null {
    const plan = this.queue.get(responseId);
    if (!plan || plan.state === 'terminal') return null;
    for (const segment of plan.terminate('discarded')) this.synth.abortSegment(segment.segmentId);
    this.receipts.clearFor(plan);
    // 被舍弃的已下发音频同样离开了"未播"集合：客户端丢掉这些缓冲，水位要跟着降
    for (const segment of plan.segments) {
      if (segment.sentSamples > 0 && segment.playback.state === 'cancelled') this.synth.noteConsumed(segmentAudioMs(segment));
    }
    this.fillerGate.cancel(responseId);
    this.synth.wakeBudget();
    this.synth.requestPump();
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
    // D06：如果模型流已封口（或已无活动 reader），立即落账释放；若模型流仍在读字，
    // 等 readModelStream 读完完整正文再落账，绝不把空 plan.text 写成最终助手回复！
    if (plan.textClosed || !this.readers.has(responseId)) {
      this.finalizeDiscardedLedger(plan);
    }
    return plan;
  }

  private finalizeDiscardedLedger(plan: ResponsePlan): void {
    if (plan.ledgerSettled) return;
    plan.ledgerSettled = true;
    this.notifySynthesized(plan);
    this.deps.port.onResponseSettled?.(plan);
    this.releaseSettledPlan(plan);
  }

  /** 通话终结：取消本电话的模型执行与排队/运行中的合成（取消传入 provider），等实际退出 */
  async shutdown(): Promise<void> {
    this.active = false;
    for (const [turnId, reader] of this.readers) {
      reader.controller.abort();
      void this.deps.core.cancel(turnId).catch(() => undefined);
    }
    for (const plan of this.queue.all()) plan.terminate('cancelled');
    this.fillerGate.dispose();
    this.receipts.clearAll();
    this.metrics.clear();
    this.synth.dispose();
    // 模型流读取已取消：正常情况下宿主请求随之中止。收敛为有界等待——对端若不响应取消，
    // 通话收尾不能被它无限拖住（读取器已被标记取消，迟到的文字不会再推进任何状态）
    const readers = [...this.readers.values()].map((reader) => reader.settlePromise);
    await Promise.race([Promise.allSettled(readers), new Promise((resolve) => setTimeout(resolve, READER_SHUTDOWN_BOUND_MS))]);
    // 合成与音频保存必须等到真正退出（推理槽在那之前不释放）
    await this.synth.settled();
    // 通话终结时仍未收口的回复：把它们的终态交给会话（已提交的话轮要落库，不能随连接消失）
    for (const plan of [...this.queue.all()]) {
      // 通话终结：已下发的音频（哪怕只合成了一部分）照常留档
      plan.textClosed = plan.textClosed || plan.state === 'terminal';
      this.notifySynthesized(plan);
      if (plan.ledgerSettled) continue;
      plan.endAnnounced = true;
      plan.ledgerSettled = true;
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
    plan.ledgerSettled = true;
    this.deps.port.sendJson({
      t: 'output_end',
      response_id: plan.responseId,
      state: termination,
      unplayed_segments: plan.segments.filter((segment) => segment.playback.state !== 'drained').length
    });
    this.deps.port.onQueueMaybeEmpty();
    this.deps.port.onResponseSettled?.(plan);
    this.releaseSettledPlan(plan);
  }

  /** D08：单条回复归档并结算完毕后释放整份全文计划与 metrics，仅保留有界未听摘要 */
  private releaseSettledPlan(plan: ResponsePlan): void {
    const report = this.buildPlaybackReport(plan);
    if (report) {
      this.settledReports.push(report);
      if (this.settledReports.length > 8) this.settledReports.shift();
    }
    this.queue.remove(plan.responseId);
    this.metrics.delete(plan.responseId);
  }
}

function splitOverlongSegment(text: string, limit: number): string[] {
  const out: string[] = [];
  let rest = text.trim();
  while (rest.length > limit) {
    let cut = limit;
    const window = rest.slice(0, limit);
    for (let i = window.length - 1; i >= Math.floor(limit / 3); i--) {
      if ('。！？；，、：,.!?;: \n'.includes(window[i]!)) {
        cut = i + 1;
        break;
      }
    }
    const piece = rest.slice(0, cut).trim();
    if (piece) out.push(piece);
    rest = rest.slice(cut).trim();
  }
  if (rest) out.push(rest);
  return out;
}

export { isTerminalPlayback } from './output-plan.ts';
