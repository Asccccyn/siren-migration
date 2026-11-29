/**
 * 用户回合（协议 v3）：一次最终交棒的完整生命周期。
 *
 * 一个 InputTurn = 一个 input_id。多次停顿、多条识别流可以同属一个回合。
 * - 采集保完整：回合自己的音频从起声前的引导音开始连续保存（受单回合预算约束）；
 * - 识别流按需滚动：长静音释放连接、长发言在无声处换流，边界按采样位置对账；
 * - 交棒只由 HandoffController 判定；在音频帧上按静音时长评估，不用独立计时器
 *   与前端竞相提交；
 * - 最终提交是一次受控步骤：记录音频截止位置 → 收齐该范围的合法 final → 等待期间
 *   重新起声则撤销并继续同一回合 → 不可撤销点之后再来的发言属于下一回合。
 */
import { randomUUID } from 'node:crypto';
import type { AsrStreamHandlers, InputState, StreamAsrOptions, StreamAsrProvider, TranscriptResult, VoiceProfile } from '@siren/contracts';
import { errorFields, type Logger } from '@siren/telemetry';
import { AsrPrebufferOverflowError, PrebufferedAsrSession } from './asr-prebuffer.ts';
import type { CaptureGuard } from './capture-guard.ts';
import type { EndpointJudgeContext, EndpointVerdict, HandoffController } from './handoff-controller.ts';
import { PositionedAudio } from './positioned-audio.ts';
import { TranscriptDraft } from './transcript-draft.ts';

export type InputCancelReason = 'no_speech' | 'muted_empty' | 'call_ended' | 'capture_lost';
export type InputFailCode = 'asr_failed' | 'asr_timeout' | 'audio_budget_exceeded' | 'input_unavailable';

export type InputOutcome =
  | {
      kind: 'committed';
      inputId: string;
      turnId: string;
      text: string;
      degraded: boolean;
      degradedReason?: string;
      /** 该回合的完整上行音频（含起声引导音），供原声留档 */
      pcm: Buffer[];
      audioFromPos: number;
      endPos: number;
    }
  | { kind: 'cancelled'; inputId: string; reason: InputCancelReason; pcm: Buffer[]; audioFromPos: number }
  | { kind: 'failed'; inputId: string; code: InputFailCode; pcm: Buffer[]; audioFromPos: number };

export interface InputTurnHooks {
  onDraft(text: string, revision: number): void;
  /** 最后一段有声结束（声学事实，用于延迟口径） */
  onVoiceOff?(): void;
  /** 复审 D03：在声纹核验未决期间她重新起声续说，通知协调器中止旧核验并继续同一回合 */
  onVerifyRevoked?(): void;
  /** C12：早窗已确认本人后再次出现有声，是否先进入有界核验而不直接清零本人静音时钟 */
  shouldDeferResumeVerification?(): boolean;
  /** C12：进入有界核验的新有声起点 */
  onProvisionalResume?(startPos: number): void;
  /** C12：有界核验中的新有声段已转无声（如短续说），可立即核验该区间 */
  onProvisionalResumeEnded?(startPos: number, endPos: number): void;
  /** C06：提供当前对话上下文给语义端点控制器 */
  getHandoffContext?(): EndpointJudgeContext | undefined;
  onState(state: InputState, reason?: string): void;
  onDone(outcome: InputOutcome): void;
}

interface StreamSlot {
  index: number;
  session: PrebufferedAsrSession;
  fromPos: number;
  fedToPos: number;
  state: 'open' | 'ending' | 'ended' | 'failed' | 'cancelled';
  endPromise: Promise<void> | null;
  error: unknown;
  /** 在有声处被硬换流：边界可能切到词 */
  boundaryRisk: boolean;
}

export interface InputTurnParams {
  sampleRate: number;
  onsetLeadInMs: number;
  inputMaxAudioBytes: number;
  prebufferMaxBytes: number;
  asr: { connectTimeoutMs: number; finalWaitMs: number; idleRollMs: number; streamSoftMaxMs: number; streamHardMaxMs: number };
  hotwords?: string[];
}

export class InputTurn {
  readonly inputId: string;
  private readonly log: Logger;
  private state: 'open' | 'finalizing' | 'verifying' | 'done' = 'open';
  private readonly audio = new PositionedAudio();
  private audioFromPos: number;
  private readonly draft = new TranscriptDraft();
  private readonly streams: StreamSlot[] = [];
  private current: StreamSlot | null = null;
  /** 最近一条已结束识别流覆盖到的位置（换流边界） */
  private streamBoundaryPos: number;
  private everVoiced = false;
  private voiced = true;
  /** 当前这段无声的起点（采样位置） */
  private unvoicedFromPos: number | null = null;
  /** C11：本回合最后一次起声/有声的采样位置，用于交叉回执期间防止重复起声 */
  private lastVoicedStartPos = 0;
  /** C12：早窗已认过本人后新起声的暂存区（有界核验期间暂缓交棒，非本人则回退原静音时钟） */
  private provisionalResume: { startPos: number; priorUnvoicedFromPos: number; endedPos: number | null } | null = null;
  /** C12：当前持续声已核验为非本人背景，在其转无声前不重置本人静音时钟 */
  private ignoredBgActive = false;
  /** C12：已确认本人的有效音频截止位置（剔除末尾被拒的背景测试音） */
  private ownerAudioCutoffPos: number | null = null;
  /** C06：异步语义端点判定缓存与取消句柄 */
  private semanticCache: { key: string; verdict: EndpointVerdict } | null = null;
  private semanticPendingKey: string | null = null;
  private semanticAbort: AbortController | null = null;
  private wantsRoll = false;
  private finalizeGeneration = 0;
  private pendingTurnId: string | null = null;

  constructor(
    private readonly deps: {
      inputId: string;
      callId: string;
      asr: StreamAsrProvider;
      language: string;
      profile?: VoiceProfile;
      logger: Logger;
      guard: CaptureGuard;
      handoff: HandoffController;
      params: InputTurnParams;
      hooks: InputTurnHooks;
    }
  ) {
    this.inputId = deps.inputId;
    this.log = deps.logger.child({ component: 'input-turn', call_id: deps.callId, input_id: deps.inputId });
    this.audioFromPos = 0;
    this.streamBoundaryPos = 0;
  }

  get isActive(): boolean {
    return this.state !== 'done';
  }

  get isFinalizing(): boolean {
    return this.state === 'finalizing' || this.state === 'verifying';
  }

  get isVerifying(): boolean {
    return this.state === 'verifying';
  }

  get capturedDurationMs(): number {
    return this.msFor(this.audio.byteLength >> 1);
  }

  get lastVoicedPos(): number {
    return this.lastVoicedStartPos;
  }

  get currentAudioPosition(): number {
    return this.audio.endPosition ?? this.deps.guard.position;
  }

  get provisionalResumeInfo(): { startPos: number; priorUnvoicedFromPos: number; endedPos: number | null } | null {
    return this.provisionalResume;
  }

  /** D03：随时读取当前已采到的原声快照，供早核验、采集换代与挂断留档 */
  snapshotPcm(): Buffer[] {
    return this.collectPcm();
  }

  /** C12：只截取指定采样范围的音频（用于独立核验新增声音区间） */
  slicePcmRange(fromPos: number, toPos?: number): Buffer[] {
    const end = toPos ?? this.audio.endPosition ?? this.deps.guard.position;
    const slice = this.audio.sliceRange(fromPos, end);
    return slice.audio.length > 0 ? [slice.audio] : [];
  }

  /** C12：新增区间经 O 核验为本人，正式接纳续说并恢复正常时钟 */
  acceptProvisionalResume(): void {
    const pending = this.provisionalResume;
    if (!pending || this.state === 'done') return;
    this.provisionalResume = null;
    this.ignoredBgActive = false;
    this.ownerAudioCutoffPos = null;
    if (pending.endedPos !== null) {
      this.voiced = false;
      this.unvoicedFromPos = pending.endedPos;
      if (this.state === 'open') this.evaluateHandoff();
    } else {
      this.voiced = true;
      this.unvoicedFromPos = null;
      if (this.state === 'open') this.deps.hooks.onState('speech');
    }
  }

  /** C12：新增区间经 O 核验非本人（背景/旁人），回退到上一次有效本人静音边界继续交棒 */
  rejectProvisionalResume(): void {
    const pending = this.provisionalResume;
    if (!pending || this.state === 'done') return;
    this.provisionalResume = null;
    this.unvoicedFromPos = pending.priorUnvoicedFromPos;
    this.ownerAudioCutoffPos = this.ownerAudioCutoffPos ?? pending.priorUnvoicedFromPos;
    this.ignoredBgActive = pending.endedPos === null;
    this.voiced = false;
    if (this.state === 'open') this.evaluateHandoff();
  }

  /** 协调器越过声纹/归属不可撤销点后正式封口本回合 */
  completeCommit(): boolean {
    if (this.state !== 'verifying') return false;
    this.state = 'done';
    this.deps.hooks.onState('committed');
    return true;
  }

  /** 协调器在早核验或终稿核验拒绝（旁人/未验证）时关闭本回合 */
  completeCancelled(): boolean {
    if (this.state === 'done') return false;
    this.state = 'done';
    this.finalizeGeneration += 1;
    this.abortStreams();
    return true;
  }

  get currentText(): string {
    return this.draft.text.trim();
  }

  get currentRevision(): number {
    return this.draft.revision;
  }

  get handoffDegraded(): boolean {
    return this.deps.handoff.degraded;
  }

  get openStreamCount(): number {
    return this.streams.filter((slot) => slot.state === 'open' || slot.state === 'ending').length;
  }

  /** 起声：从起声前的引导音开始保留音频，并开第一条识别流；minFromPos 防止跨回执边界重叠前句 */
  start(onsetPos: number, now: number, minFromPos = 0): void {
    const guard = this.deps.guard;
    const requestedFrom = Math.max(minFromPos, onsetPos - this.samplesFor(this.deps.params.onsetLeadInMs));
    const slice = guard.sliceFrom(requestedFrom);
    this.audioFromPos = slice.actualFromPos;
    this.streamBoundaryPos = slice.actualFromPos;
    this.lastVoicedStartPos = onsetPos;
    if (slice.missingSamples > 0) {
      // 环形缓存没能保住全部引导音：如实记录（不补静音冒充完整）
      this.log.warn('capture_preroll_missed', { input_id: this.inputId, missing_samples: slice.missingSamples });
    }
    if (slice.audio.length > 0) this.audio.append(slice.audio, slice.actualFromPos);
    this.openStream(slice.actualFromPos, slice.audio, slice.toPos, now);
    this.deps.hooks.onState('speech');
  }

  /** 新的上行帧。返回 false=该帧不属于本回合（已终结） */
  onAudio(pcm: Buffer, range: { fromPos: number; toPos: number }): boolean {
    if (this.state === 'done') return false;
    if (this.audio.byteLength + pcm.length > this.deps.params.inputMaxAudioBytes) {
      this.fail('audio_budget_exceeded');
      return false;
    }
    this.audio.append(pcm, range.fromPos);
    if (this.current?.state === 'open' && !this.ignoredBgActive) {
      this.current.session.feed(pcm);
      this.current.fedToPos = range.toPos;
      this.considerRoll();
    }
    if (this.state === 'open') this.evaluateHandoff();
    return true;
  }

  /** 客户端 VAD 的有声/无声转换。voiced=true 时 pos 是这段有声的起点 */
  onVoice(voiced: boolean, pos: number, now: number): void {
    if (this.state === 'done') return;
    if (voiced) {
      this.everVoiced = true;
      this.lastVoicedStartPos = Math.max(this.lastVoicedStartPos, pos);
      // C12：早窗已确认本人后，在静音期间再次出现声音不立即清零本人静音时钟；
      // 先在有界核验区间暂缓交棒，由协调器独立核验该新区间。
      if (
        this.state === 'open' &&
        !this.voiced &&
        this.unvoicedFromPos !== null &&
        this.provisionalResume === null &&
        this.deps.hooks.shouldDeferResumeVerification?.()
      ) {
        this.provisionalResume = {
          startPos: pos,
          priorUnvoicedFromPos: this.unvoicedFromPos,
          endedPos: null
        };
        this.ignoredBgActive = false;
        this.voiced = true;
        if (this.current?.state !== 'open') this.resumeStream(pos, now);
        this.deps.hooks.onProvisionalResume?.(pos);
        return;
      }
      this.voiced = true;
      this.ignoredBgActive = false;
      this.provisionalResume = null;
      this.ownerAudioCutoffPos = null;
      this.unvoicedFromPos = null;
      this.abortSemanticJudge();
      if (this.state === 'finalizing') {
        this.revokeFinalize();
      } else if (this.state === 'verifying') {
        // D03：声纹核验尚未落定期间她再次起声——立即撤销待提交状态、中止旧核验并续开新流，
        // 中间已到达的 PCM 全部保留在 this.audio 中，按边界零漏音续接同一回合
        this.revokeFinalize();
        this.deps.hooks.onVerifyRevoked?.();
      }
      if (this.state === 'open' && this.current?.state !== 'open') this.resumeStream(pos, now);
      if (this.state === 'open') this.deps.hooks.onState('speech');
      return;
    }
    if (this.ignoredBgActive) {
      // 已被拒的持续背景音结束：保持原有效本人静音边界不变
      this.ignoredBgActive = false;
      this.voiced = false;
      if (this.state === 'open') this.evaluateHandoff();
      return;
    }
    if (this.provisionalResume !== null) {
      if (this.provisionalResume.endedPos === null) {
        this.provisionalResume.endedPos = pos;
        this.voiced = false;
        this.deps.hooks.onProvisionalResumeEnded?.(this.provisionalResume.startPos, pos);
      }
      return;
    }
    if (!this.voiced) return;
    this.voiced = false;
    this.unvoicedFromPos = pos;
    this.deps.hooks.onVoiceOff?.();
    if (this.state === 'finalizing' || this.state === 'verifying') return;
    if (this.current?.state === 'open' && this.wantsRoll) this.rollCurrent();
  }

  /** 当前草稿是否属于明确等待或明显未完成（静音时不强行提交给模型） */
  get isWaitingForContinuation(): boolean {
    const text = this.draft.text.trim();
    if (!text) return false;
    const evaluation = this.deps.handoff.evaluate({ text, definiteText: this.draft.definiteText }, 0);
    return evaluation.verdict === 'explicit_wait' || evaluation.verdict === 'incomplete';
  }

  /** 静音/挂断前的显式收口：有话就交棒，没话就作废；respectExplicitWait=true 时终稿若首次出现等待/未完成仍保留回合（R03） */
  async finalizeNow(options?: { respectExplicitWait?: boolean }): Promise<void> {
    if (this.state !== 'open') return;
    await this.beginFinalize({ forced: !options?.respectExplicitWait, respectExplicitWait: options?.respectExplicitWait });
  }

  cancel(reason: InputCancelReason): void {
    if (this.state === 'done') return;
    this.state = 'done';
    this.finalizeGeneration += 1;
    this.abortSemanticJudge();
    this.abortStreams();
    this.deps.hooks.onDone({ kind: 'cancelled', inputId: this.inputId, reason, pcm: this.collectPcm(), audioFromPos: this.audioFromPos });
  }

  /** 通话终结：静默作废，不再产生任何回调 */
  destroy(): void {
    this.state = 'done';
    this.finalizeGeneration += 1;
    this.abortSemanticJudge();
    this.abortStreams();
  }

  // -------------------------------------------------------------------------

  private openStream(fromPos: number, initial: Buffer | null, fedToPos: number, now: number, attempt = 1): void {
    const slot: StreamSlot = {
      index: this.streams.length,
      session: null as unknown as PrebufferedAsrSession,
      fromPos,
      fedToPos,
      state: 'open',
      endPromise: null,
      error: null,
      boundaryRisk: false
    };
    const handlers: AsrStreamHandlers = {
      onResult: (update) => {
        if (slot.state !== 'open' && slot.state !== 'ending') return; // 已作废流的迟到结果
        this.draft.applyResult(slot.index, update.segments);
        this.deps.hooks.onDraft(this.draft.text, this.draft.revision);
      },
      onError: (error) => {
        this.log.warn('asr_stream_error', errorFields(error));
      }
    };
    const options: StreamAsrOptions = {
      language: this.deps.language,
      ...(this.deps.profile ? { profile: this.deps.profile } : {}),
      ...(this.deps.params.hotwords?.length ? { hotwords: this.deps.params.hotwords } : {})
    };
    slot.session = new PrebufferedAsrSession(
      this.deps.asr,
      options,
      handlers,
      this.deps.params.prebufferMaxBytes,
      this.deps.params.asr.connectTimeoutMs
    );
    if (initial && initial.length > 0) slot.session.feed(initial);
    const connectStartedAt = Date.now();
    void slot.session
      .connect()
      .then(() => {
        if (!slot.session.isReady) {
          // 建连失败/超时/预缓冲溢出：本流没有任何结果。用回合自己保留的音频按同一边界重开一条（至多一次），
          // 仍失败则明确报 asr_timeout / asr_failed——不让用户对着一条死连接说完一整句。
          if (slot.state !== 'open') return;
          const connectErr = slot.session.error;
          const isTimeout = connectErr instanceof Error && 'code' in connectErr && (connectErr as { code?: unknown }).code === 'provider_timeout';
          slot.state = 'cancelled';
          slot.session.abort();
          if (attempt >= 2 || slot.session.didOverflow) {
            this.fail(isTimeout ? 'asr_timeout' : 'asr_failed');
            return;
          }
          this.log.warn('asr_connect_failed_retry', { stream_index: slot.index, ms: Date.now() - connectStartedAt, timeout: isTimeout });
          const slice = this.audio.sliceFrom(fromPos);
          this.openStream(slice.actualFromPos, slice.audio, slice.toPos, now, attempt + 1);
          return;
        }
        this.log.info('asr_session_ready', {
          stream_index: slot.index,
          ms: Date.now() - connectStartedAt,
          ready: true,
          buffered_bytes: slot.session.bufferedBytes
        });
      })
      .catch((error: unknown) => {
        // 建连/补发阶段的异常不能被吞：否则回合会在没有任何结果的情况下走到空草稿作废
        this.log.error('asr_session_setup_failed', errorFields(error));
      });
    this.streams.push(slot);
    this.current = slot;
    this.wantsRoll = false;
  }

  /** 无声期间连接已释放，重新起声：从这段起声的引导音处开新流接续 */
  private resumeStream(onsetPos: number, now: number): void {
    const fromPos = Math.max(this.streamBoundaryPos, onsetPos - this.samplesFor(this.deps.params.onsetLeadInMs));
    const slice = this.audio.sliceFrom(fromPos);
    this.openStream(slice.actualFromPos, slice.audio, slice.toPos, now);
  }

  private considerRoll(): void {
    const slot = this.current;
    if (!slot || slot.state !== 'open') return;
    const ageMs = this.msFor(slot.fedToPos - slot.fromPos);
    const { streamSoftMaxMs, streamHardMaxMs, idleRollMs } = this.deps.params.asr;
    if (!this.voiced && this.unvoicedFromPos !== null && this.msFor(slot.fedToPos - this.unvoicedFromPos) >= idleRollMs) {
      this.rollCurrent(); // 长静音：释放云连接，回合继续存在
      return;
    }
    if (ageMs >= streamHardMaxMs) {
      slot.boundaryRisk = true;
      this.rollCurrent();
      // 持续讲话越过硬上限时必须立即按边界续开下一条流，不能停在 current=null 丢弃后半段语音（§6.6）
      if (this.voiced && this.state === 'open') {
        this.openStream(this.streamBoundaryPos, null, this.streamBoundaryPos, Date.now());
      }
      return;
    }
    if (ageMs >= streamSoftMaxMs) this.wantsRoll = true;
  }

  private rollCurrent(): void {
    const slot = this.current;
    if (!slot || slot.state !== 'open') return;
    this.streamBoundaryPos = slot.fedToPos;
    this.endSlot(slot);
    this.current = null;
    this.wantsRoll = false;
    if (slot.boundaryRisk) {
      this.log.warn('asr_stream_hard_roll', { stream_index: slot.index, boundary_pos: slot.fedToPos });
    }
  }

  private endSlot(slot: StreamSlot): void {
    slot.state = 'ending';
    slot.endPromise = slot.session.end().then(
      (result) => {
        if (slot.state !== 'ending') return;
        slot.state = 'ended';
        this.draft.sealStream(slot.index, result);
        this.deps.hooks.onDraft(this.draft.text, this.draft.revision);
      },
      (error: unknown) => {
        if (slot.state !== 'ending') return;
        slot.state = 'failed';
        slot.error = error;
      }
    );
  }

  private evaluateHandoff(): void {
    if (this.provisionalResume !== null) return;
    if (this.unvoicedFromPos === null) return;
    const position = this.deps.guard.position;
    const silenceMs = this.msFor(position - this.unvoicedFromPos);
    const text = this.draft.text;
    const definiteText = this.draft.definiteText;
    const context = this.deps.hooks.getHandoffContext?.();

    let overrideVerdict: EndpointVerdict | undefined;
    if (this.deps.handoff.hasAsyncJudge && text.trim().length > 0) {
      const cacheKey = `${this.draft.revision}:${definiteText}`;
      if (this.semanticCache?.key === cacheKey) {
        overrideVerdict = this.semanticCache.verdict;
      } else {
        this.requestAsyncSemanticJudge(cacheKey, text, definiteText, context);
        this.deps.hooks.onState('thinking_wait');
        return;
      }
    }

    const evaluation = this.deps.handoff.evaluate({ text, definiteText, context }, silenceMs, overrideVerdict);
    this.deps.hooks.onState(evaluation.state);
    if (evaluation.action === 'cancel_empty') {
      // 有在途识别流时必须先 end() 收齐终稿，避免"嗯/好/对"等短词尚未出 partial 就被误判成空噪声；
      // 终稿仍为空或连接超时会在 beginFinalize 里如实按 no_speech / asr_timeout 收口
      if (this.current?.state === 'open') void this.beginFinalize();
      else this.cancel('no_speech');
    } else if (evaluation.action === 'handoff') {
      void this.beginFinalize();
    }
  }

  private requestAsyncSemanticJudge(
    cacheKey: string,
    text: string,
    definiteText: string,
    context: EndpointJudgeContext | undefined
  ): void {
    if (this.semanticPendingKey === cacheKey) return;
    this.abortSemanticJudge();
    const controller = new AbortController();
    this.semanticAbort = controller;
    this.semanticPendingKey = cacheKey;
    void this.deps.handoff
      .judgeVerdictAsync({ text, definiteText, context }, controller.signal)
      .then((verdict) => {
        if (controller.signal.aborted || this.state !== 'open') return;
        if (this.semanticPendingKey !== cacheKey) return;
        this.semanticPendingKey = null;
        this.semanticAbort = null;
        this.semanticCache = { key: cacheKey, verdict };
        if (this.state === 'open' && this.unvoicedFromPos !== null) {
          this.evaluateHandoff();
        }
      })
      .catch(() => {
        if (this.semanticPendingKey === cacheKey) {
          this.semanticPendingKey = null;
          this.semanticAbort = null;
        }
      });
  }

  private abortSemanticJudge(): void {
    this.semanticAbort?.abort();
    this.semanticAbort = null;
    this.semanticPendingKey = null;
  }

  private async beginFinalize(opts?: { forced?: boolean; respectExplicitWait?: boolean }): Promise<void> {
    if (this.state !== 'open') return;
    this.state = 'finalizing';
    const generation = ++this.finalizeGeneration;
    this.pendingTurnId = randomUUID();
    this.deps.hooks.onState('finalizing');
    // 候选音频截止位置：此后到达的发言若在不可撤销点之前，撤销本次交棒
    const cutoffPos = this.deps.guard.position;
    if (this.current?.state === 'open') {
      this.streamBoundaryPos = this.current.fedToPos;
      this.endSlot(this.current);
      this.current = null;
    }
    const pending = this.streams.filter((slot) => slot.state === 'ending');
    let timer: NodeJS.Timeout | undefined;
    const settled = Promise.all(pending.map((slot) => slot.endPromise));
    const timedOut = await Promise.race([
      settled.then(() => false),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(true), this.deps.params.asr.finalWaitMs);
        timer.unref?.();
      })
    ]);
    if (timer) clearTimeout(timer);
    if (generation !== this.finalizeGeneration || this.state !== 'finalizing') return; // 已被重新起声撤销
    if (timedOut) {
      this.fail('asr_timeout');
      return;
    }
    const failed = this.streams.find((slot) => slot.state === 'failed' || slot.state === 'ending');
    if (failed) {
      this.fail('asr_failed');
      return;
    }
    const text = this.draft.text.trim();
    if (!text) {
      this.cancel('no_speech');
      return;
    }
    // 复审 D01 + R03 + C06：ASR 终稿可能首次给出「让我想想」或自然半句；
    // 静音触发收终稿时（respectExplicitWait=true）同样必须在不可撤销边界重评实际终稿！
    if (!opts?.forced || opts?.respectExplicitWait) {
      const context = this.deps.hooks.getHandoffContext?.();
      const postEval = this.deps.handoff.hasAsyncJudge
        ? await this.deps.handoff.evaluateAsync({ text, definiteText: this.draft.definiteText, context }, 0)
        : this.deps.handoff.evaluate({ text, definiteText: this.draft.definiteText, context }, 0);
      if (generation !== this.finalizeGeneration || this.state !== 'finalizing') return;
      if (postEval.verdict === 'explicit_wait' || postEval.verdict === 'incomplete') {
        this.state = 'open';
        this.unvoicedFromPos = this.deps.guard.position;
        this.deps.hooks.onState(postEval.state);
        return;
      }
    }
    // 复审 D03：进入 verifying 等待协调器完成声纹归属核验；未越过不可撤销点前不置 done、不提前发 committed
    this.state = 'verifying';
    this.deps.hooks.onDone({
      kind: 'committed',
      inputId: this.inputId,
      turnId: this.pendingTurnId,
      text,
      degraded: this.draft.degraded,
      ...(this.draft.degraded && this.draft.degradedReason ? { degradedReason: this.draft.degradedReason } : {}),
      pcm: this.collectPcm(),
      audioFromPos: this.audioFromPos,
      endPos: cutoffPos
    });
  }

  /** 等终稿期间重新起声：撤销本次交棒，继续同一回合 */
  private revokeFinalize(): void {
    this.finalizeGeneration += 1;
    this.state = 'open';
  }

  private fail(code: InputFailCode): void {
    if (this.state === 'done') return;
    this.state = 'done';
    this.finalizeGeneration += 1;
    this.abortStreams();
    this.deps.hooks.onState('failed', code);
    this.deps.hooks.onDone({ kind: 'failed', inputId: this.inputId, code, pcm: this.collectPcm(), audioFromPos: this.audioFromPos });
  }

  private abortStreams(): void {
    for (const slot of this.streams) {
      if (slot.state === 'ended' || slot.state === 'failed' || slot.state === 'cancelled') continue;
      slot.state = 'cancelled';
      slot.session.abort();
    }
    this.current = null;
  }

  private collectPcm(): Buffer[] {
    const slice =
      this.ownerAudioCutoffPos !== null && this.ownerAudioCutoffPos > this.audioFromPos
        ? this.audio.sliceRange(this.audioFromPos, this.ownerAudioCutoffPos)
        : this.audio.sliceFrom(this.audioFromPos);
    return slice.audio.length > 0 ? [slice.audio] : [];
  }

  private samplesFor(ms: number): number {
    return Math.round((this.deps.params.sampleRate * ms) / 1000);
  }

  private msFor(samples: number): number {
    return (samples / this.deps.params.sampleRate) * 1000;
  }
}

export { AsrPrebufferOverflowError };
export type { TranscriptResult };
