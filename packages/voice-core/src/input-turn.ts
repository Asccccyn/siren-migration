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
import { SpeakerAdmission } from './speaker-admission.ts';
import type { SpeakerVerifier } from './oido-speaker-verifier.ts';
import { detectExplicitWait } from './handoff-controller.ts';
import { PauseEvidence } from './pause-evidence.ts';
import type { EndpointJudgeContext, EndpointJudgeInput, EndpointVerdict, HandoffController } from './handoff-controller.ts';
import { PositionedAudio } from './positioned-audio.ts';
import { TranscriptDraft } from './transcript-draft.ts';

export type InputCancelReason = 'no_speech' | 'muted_empty' | 'call_ended' | 'capture_lost' | 'bystander_speech' | 'speaker_unverified' | 'speaker_no_enrollment';
export type InputFailCode = 'asr_failed' | 'asr_timeout' | 'audio_budget_exceeded' | 'input_unavailable';

export type InputOutcome =
  | {
      kind: 'committed';
      inputId: string;
      turnId: string;
      text: string;
      degraded: boolean;
      degradedReason?: string;
      /** 该回合采纳的原声；开启归属核验时只含通过的采样区间。 */
      pcm: Buffer[];
      audioFromPos: number;
      endPos: number;
      speechFrom: number;
      speechTo: number;
      handoffSilenceMs: number | null;
      asrCloseMs: number;
    }
  | { kind: 'cancelled'; inputId: string; reason: InputCancelReason; pcm: Buffer[]; audioFromPos: number }
  | { kind: 'failed'; inputId: string; code: InputFailCode; pcm: Buffer[]; audioFromPos: number };

export interface InputTurnHooks {
  own?(work: Promise<unknown>): void;
  onEndpointStatus?(degraded: boolean): void;
  onDraft(text: string, revision: number): void;
  /** 最后一段有声结束（声学事实，用于延迟口径） */
  onVoiceOff?(): void;
  /** 复审 D03：在声纹核验未决期间她重新起声续说，通知协调器中止旧核验并继续同一回合 */
  onVerifyRevoked?(): void;
  verifySpeaker?: SpeakerVerifier;
  onBystander?(): void;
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
  fedBytes: number;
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
  private captureVoiced = true;
  /** 当前这段无声的起点（采样位置） */
  private unvoicedFromPos: number | null = null;
  /** C11：本回合最后一次起声/有声的采样位置，用于交叉回执期间防止重复起声 */
  private lastVoicedStartPos = 0;
  private readonly speaker: SpeakerAdmission | null;
  private muteCutoff: number | null = null;
  /** C06：异步语义端点判定缓存与取消句柄 */
  private readonly predictions: PauseEvidence;
  private firstSpeechPos = 0;
  private semanticHold: { pause: number; retryAt: number } | null = null;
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
    this.predictions = new PauseEvidence(work => deps.hooks.own?.(work));
    this.speaker = deps.hooks.verifySpeaker ? new SpeakerAdmission(
      deps.params.sampleRate, deps.hooks.verifySpeaker,
      (from, to) => {
        const slice = this.audio.sliceRange(from, to);
        return slice.missingSamples || !slice.audio.length ? [] : [slice.audio];
      },
      bystander => this.onSpeakerProgress(bystander), work => deps.hooks.own?.(work)
    ) : null;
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

  get hasOwnerEvidence(): boolean { return this.speaker?.hasOwner ?? false; }
  get omittedUnverifiedAudio(): boolean { return this.speaker?.omittedUnverified ?? false; }

  /** Interrupted capture retains pending audio as an interrupted asset. A committed
   * voice attachment uses only the exact adopted intervals in collectPcm(). */
  snapshotPcm(): Buffer[] {
    if (!this.speaker) return this.collectPcm();
    const through = Math.max(this.audioFromPos, this.speaker.through);
    const pending = this.audio.sliceFrom(through).audio;
    return [...this.acceptedAudio(this.audioFromPos, through), ...(pending.length ? [pending] : [])];
  }

  private onSpeakerProgress(bystander: boolean): void {
    const gate = this.speaker;
    if (!gate || this.state === 'done') return;
    if (bystander) this.deps.hooks.onBystander?.();
    if (this.current?.state === 'open') this.feedVerifiedTo(this.current, gate.through);
    else if (!this.current && this.state !== 'verifying' && (gate.ownerEnd ?? 0) > this.streamBoundaryPos) {
      // Identity can change without another browser VAD edge after an idle ASR roll.
      this.resumeStream(this.streamBoundaryPos, Date.now());
    }
    if (!gate.hasOwner && !gate.waiting && this.state === 'open') {
      this.cancel(gate.rejectionReason);
      return;
    }
    this.syncSpeakerClock();
    if (this.state === 'open' && this.muteCutoff === null) this.evaluateHandoff();
  }

  private syncSpeakerClock(): void {
    if (!this.speaker?.hasOwner) return;
    const silence = this.speaker.ownerSpeaking ? null : this.speaker.ownerEnd;
    if (silence !== null && silence !== this.unvoicedFromPos) this.deps.hooks.onVoiceOff?.();
    this.voiced = silence === null;
    this.unvoicedFromPos = silence;
  }

  /** 协调器越过声纹/归属不可撤销点后正式封口本回合 */
  completeCommit(): boolean {
    if (this.state !== 'verifying') return false;
    this.state = 'done';
    this.speaker?.stop();
    this.deps.hooks.onState('committed');
    return true;
  }

  /** 协调器在早核验或终稿核验拒绝（旁人/未验证）时关闭本回合 */
  completeCancelled(): boolean {
    if (this.state === 'done') return false;
    this.state = 'done';
    this.finalizeGeneration += 1;
    this.predictions.invalidate();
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
    this.firstSpeechPos = onsetPos;
    this.lastVoicedStartPos = onsetPos;
    if (slice.missingSamples > 0) {
      // 环形缓存没能保住全部引导音：如实记录（不补静音冒充完整）
      this.log.warn('capture_preroll_missed', { input_id: this.inputId, missing_samples: slice.missingSamples });
    }
    if (slice.audio.length > 0) this.audio.append(slice.audio, slice.actualFromPos);
    this.openStream(slice.actualFromPos, this.speaker ? null : slice.audio, this.speaker ? slice.actualFromPos : slice.toPos, now);
    this.speaker?.begin(slice.actualFromPos);
    this.speaker?.observe(slice.toPos);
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
    if (this.speaker) this.speaker.observe(range.toPos);
    else if (this.current?.state === 'open') {
      this.current.session.feed(pcm);
      this.current.fedToPos = range.toPos;
      this.current.fedBytes += pcm.length;
    }
    this.considerRoll();
    if (this.state === 'open') this.evaluateHandoff();
    return true;
  }

  /** 客户端 VAD 的有声/无声转换。voiced=true 时 pos 是这段有声的起点 */
  onVoice(voiced: boolean, pos: number, now: number): void {
    if (this.state === 'done') return;
    this.captureVoiced = voiced;
    if (voiced) {
      this.semanticHold = null;
      this.predictions.invalidate();
      this.everVoiced = true;
      this.lastVoicedStartPos = Math.max(this.lastVoicedStartPos, pos);
      if (this.state === 'finalizing' || this.state === 'verifying') {
        const wasVerifying = this.state === 'verifying';
        this.revokeFinalize();
        if (wasVerifying) this.deps.hooks.onVerifyRevoked?.();
      }
      this.muteCutoff = null;
      if (this.speaker) {
        this.speaker.begin(pos);
        this.speaker.observe(this.currentAudioPosition);
      } else {
        this.voiced = true;
        this.unvoicedFromPos = null;
      }
      if (this.state === 'open' && this.current?.state !== 'open') this.resumeStream(pos, now);
      if (this.state === 'open') this.deps.hooks.onState('speech');
      return;
    }
    if (this.speaker) {
      this.speaker.end(pos);
      this.onSpeakerProgress(false);
      return;
    }
    if (!this.voiced) return;
    this.voiced = false;
    this.unvoicedFromPos = pos;
    this.deps.hooks.onVoiceOff?.();
    if (this.state === 'finalizing' || this.state === 'verifying') return;
    if (this.current?.state === 'open' && this.wantsRoll) this.rollCurrent();
  }

  /** Latch the media cutoff even while final ASR or identity evidence is in flight. */
  async finalizeNow(options?: { respectExplicitWait?: boolean; cutoffPos?: number }): Promise<void> {
    if (this.state === 'done') return;
    if (options?.respectExplicitWait) {
      this.captureVoiced = false;
      this.muteCutoff = Math.min(options.cutoffPos ?? this.currentAudioPosition, this.currentAudioPosition);
      this.predictions.invalidate();
      this.speaker?.end(this.muteCutoff);
    }
    if (this.state === 'open') await this.beginFinalize({ forced: !options?.respectExplicitWait });
  }

  cancel(reason: InputCancelReason): void {
    if (this.state === 'done') return;
    this.state = 'done';
    this.finalizeGeneration += 1;
    this.predictions.invalidate();
    this.abortStreams();
    this.deps.hooks.onDone({ kind: 'cancelled', inputId: this.inputId, reason, pcm: this.collectPcm(), audioFromPos: this.audioFromPos });
  }

  /** 通话终结：静默作废，不再产生任何回调 */
  destroy(): void {
    this.state = 'done';
    this.finalizeGeneration += 1;
    this.predictions.invalidate();
    this.abortStreams();
  }

  // -------------------------------------------------------------------------

  private openStream(fromPos: number, initial: Buffer | null, fedToPos: number, now: number, attempt = 1): void {
    const slot: StreamSlot = {
      index: this.streams.length,
      session: null as unknown as PrebufferedAsrSession,
      fromPos,
      fedToPos,
      fedBytes: initial?.length ?? 0,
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
          const bytes = Buffer.concat(this.acceptedAudio(fromPos, slot.fedToPos));
          this.openStream(fromPos, bytes, slot.fedToPos, now, attempt + 1);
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
    const toPos = Math.max(fromPos, this.speaker ? this.speaker.through : this.currentAudioPosition);
    this.openStream(fromPos, Buffer.concat(this.acceptedAudio(fromPos, toPos)), toPos, now);
  }

  private considerRoll(): void {
    const slot = this.current;
    if (!slot || slot.state !== 'open') return;
    const ageMs = this.msFor(slot.fedToPos - slot.fromPos);
    const { streamSoftMaxMs, streamHardMaxMs, idleRollMs } = this.deps.params.asr;
    if (!this.speaker?.waiting && !this.voiced && this.unvoicedFromPos !== null && this.msFor(this.currentAudioPosition - this.unvoicedFromPos) >= idleRollMs) {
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
    if (this.speaker && !slot.fedBytes) {
      slot.state = 'cancelled';
      slot.session.abort();
      return;
    }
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
    if (this.muteCutoff !== null || this.speaker?.waiting || this.unvoicedFromPos === null || this.state !== 'open') return;
    const { handoff, guard, hooks } = this.deps;
    const position = guard.position;
    if (this.semanticHold?.pause === this.unvoicedFromPos && position < this.semanticHold.retryAt) return;
    const silenceMs = this.msFor(position - this.unvoicedFromPos);
    const input: EndpointJudgeInput = {
      text: this.draft.text,
      definiteText: this.draft.definiteText,
      context: hooks.getHandoffContext?.()
    };
    const window = handoff.audioWindowSamples;
    let evidence: EndpointVerdict | undefined;
    if (handoff.hasAsyncJudge && (window || input.text.trim())) {
      // Once the context is all silence the model has no new prosody to score. Keep the last
      // observation and wait for real speech; replace rejected bystander ranges with silence so
      // nearby chatter neither leaks into the model nor starves the owner's trailing silence.
      const at = window ? Math.min(position, this.unvoicedFromPos + this.samplesFor(1_500)) : this.unvoicedFromPos;
      const key = `${this.unvoicedFromPos}:${this.draft.revision}`;
      evidence = this.predictions.observe(key, at, this.samplesFor(200), signal => {
        if (window) {
          const audio = this.endpointAudioAt(at, window);
          if (!audio) return Promise.resolve({ verdict: 'uncertain', unavailable: false });
          input.audio = audio;
        }
        return this.predict(input, signal).then(verdict => ({ verdict, unavailable: verdict === 'uncertain' && handoff.degraded }));
      }, () => this.evaluateHandoff(), position, this.samplesFor(1_000));
      if (evidence === undefined) {
        hooks.onState('thinking_wait');
        return;
      }
    }
    const evaluation = handoff.evaluate(input, silenceMs, evidence);
    hooks.onState(evaluation.state);
    if (evaluation.action === 'cancel_empty') {
      if (this.current?.state === 'open') void this.beginFinalize({ fromEmptyCancel: true });
      else this.cancel('no_speech');
    } else if (evaluation.action === 'handoff') {
      void this.beginFinalize({ acousticComplete: !!window && evidence === 'complete' });
    }
  }

  private endpointAudioAt(at: number, window: number): EndpointJudgeInput['audio'] | null {
    if (this.deps.params.sampleRate !== 16_000) return null;
    const from = Math.max(this.firstSpeechPos, at - window);
    if (at <= from || at <= this.firstSpeechPos) return null;
    const pcm = this.buildEndpointAudio(from, at);
    if (!pcm || pcm.length === 0) return null;
    return { pcm, turnSamples: at - this.firstSpeechPos, language: this.deps.language };
  }

  private buildEndpointAudio(from: number, to: number): Buffer | null {
    if (to <= from) return null;
    const contiguous = this.audio.contiguousTail(from, to);
    if (contiguous.missingSamples > 0 || contiguous.audio.length === 0) return null;
    const start = contiguous.actualFromPos;
    const end = contiguous.toPos;
    if (end <= start) return null;
    if (!this.speaker) return contiguous.audio;
    const masked = Buffer.alloc(contiguous.audio.length);
    for (const region of this.speaker.covered(start, end)) {
      const offset = (region.from - start) * 2;
      contiguous.audio.copy(masked, offset, offset, (region.to - start) * 2);
    }
    return masked;
  }

  private async predict(input: EndpointJudgeInput, signal: AbortSignal): Promise<EndpointVerdict> {
    const { handoff, hooks } = this.deps;
    const previous = handoff.degraded;
    const verdict = await handoff.judgeVerdictAsync(input, signal);
    if (!signal.aborted && previous !== handoff.degraded) hooks.onEndpointStatus?.(handoff.degraded);
    return verdict;
  }

  private async beginFinalize(opts?: { forced?: boolean; acousticComplete?: boolean; fromEmptyCancel?: boolean }): Promise<void> {
    if (this.state !== 'open') return;
    this.state = 'finalizing';
    const generation = ++this.finalizeGeneration;
    this.pendingTurnId = randomUUID();
    this.deps.hooks.onState('finalizing');
    // 候选音频截止位置：此后到达的发言若在不可撤销点之前，撤销本次交棒
    const cutoffPos = this.muteCutoff ?? this.deps.guard.position;
    if (this.speaker) {
      const judgedEnd = this.speaker.ownerEnd;
      await this.speaker.drain(cutoffPos);
      if (generation !== this.finalizeGeneration || this.state !== 'finalizing') return;
      if (!this.speaker.hasOwner) { this.cancel(this.speaker.rejectionReason); return; }
      this.syncSpeakerClock();
      if (this.current?.state === 'open') this.feedVerifiedTo(this.current, cutoffPos);
      // A previously unresolved tail can contain more of the owner's speech. The
      // natural verdict scored an earlier pause and must see the new endpoint.
      if (!opts?.forced && this.muteCutoff === null && this.speaker.ownerEnd !== judgedEnd) {
        this.predictions.invalidate();
        this.reopenAfterCutoff(cutoffPos);
        this.evaluateHandoff();
        return;
      }
    }
    const handoffSilenceMs = this.unvoicedFromPos === null ? null : this.msFor(cutoffPos - this.unvoicedFromPos);
    const closeStart = performance.now();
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
    const asrCloseMs = Math.round(performance.now() - closeStart);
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
    if (!opts?.forced) {
      const context = this.deps.hooks.getHandoffContext?.();
      const input: EndpointJudgeInput = { text, definiteText: this.draft.definiteText, context };
      const handoff = this.deps.handoff;
      let verdict: EndpointVerdict | undefined;
      if (this.muteCutoff !== null) {
        // 主动静音提交截止位置前的已说内容，终稿里的明确等待另行保留。
        verdict = undefined;
      } else if (handoff.audioWindowSamples) {
        if (opts?.acousticComplete) {
          // Re-read the final transcript for explicit waits; the audio range already scored is unchanged.
          verdict = 'complete';
        } else if (opts?.fromEmptyCancel) {
          // Empty-cancel flushed late ASR text after the stream closed: score the final causal tail once.
          const at = this.unvoicedFromPos === null
            ? cutoffPos
            : Math.min(cutoffPos, this.unvoicedFromPos + this.samplesFor(1_500));
          const audio = this.endpointAudioAt(at, handoff.audioWindowSamples);
          if (audio) {
            input.audio = audio;
            verdict = await this.predictions.final(signal => this.predict(input, signal));
          } else {
            verdict = 'uncertain';
          }
        } else {
          verdict = 'uncertain';
        }
      } else if (handoff.hasAsyncJudge) {
        verdict = await this.predictions.final(signal => this.predict(input, signal));
      }
      if (generation !== this.finalizeGeneration || this.state !== 'finalizing') return;
      if (this.muteCutoff === null && handoff.audioWindowSamples && verdict === 'complete') {
        const previous = handoff.degraded;
        verdict = await this.predictions.final(signal => handoff.confirmFinalText(input, this.deps.language, signal));
        if (generation !== this.finalizeGeneration || this.state !== 'finalizing') return;
        if (previous !== handoff.degraded) this.deps.hooks.onEndpointStatus?.(handoff.degraded);
        if (this.unvoicedFromPos !== null && verdict !== 'complete') {
          this.semanticHold = { pause: this.unvoicedFromPos,
            retryAt: verdict === 'uncertain' ? this.currentAudioPosition + this.samplesFor(1000) : Infinity };
        }
      }
      const postEval = handoff.evaluate(input, 0, verdict);
      // Read the latch after every await. Mute during finalization has the same
      // meaning as mute before it. Only an explicit request to wait survives mute.
      const hold = this.muteCutoff !== null ? detectExplicitWait(text) :
        postEval.verdict === 'explicit_wait' || postEval.verdict === 'incomplete' ||
        (handoff.audioWindowSamples !== undefined && postEval.action !== 'handoff') ||
        (handoff.hasAsyncJudge && handoff.degraded && postEval.verdict === 'uncertain');
      if (hold) {
        this.reopenAfterCutoff(cutoffPos);
        this.unvoicedFromPos ??= this.deps.guard.position;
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
      pcm: this.collectPcm(cutoffPos),
      audioFromPos: this.audioFromPos,
      speechFrom: this.firstSpeechPos, speechTo: Math.min(this.unvoicedFromPos ?? cutoffPos, cutoffPos),
      endPos: cutoffPos, handoffSilenceMs, asrCloseMs
    });
  }

  private reopenAfterCutoff(cutoff: number): void {
    this.state = 'open';
    if (this.speaker && this.captureVoiced && this.muteCutoff === null) {
      this.speaker.begin(cutoff);
      this.speaker.observe(this.currentAudioPosition);
    }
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
    this.predictions.invalidate();
    this.abortStreams();
    this.deps.hooks.onState('failed', code);
    this.deps.hooks.onDone({ kind: 'failed', inputId: this.inputId, code, pcm: this.collectPcm(), audioFromPos: this.audioFromPos });
  }

  private abortStreams(): void {
    this.speaker?.stop();
    for (const slot of this.streams) {
      if (slot.state === 'ended' || slot.state === 'failed' || slot.state === 'cancelled') continue;
      slot.state = 'cancelled';
      slot.session.abort();
    }
    this.current = null;
  }

  private collectPcm(end = this.muteCutoff ?? this.currentAudioPosition): Buffer[] {
    return this.acceptedAudio(this.audioFromPos, end);
  }

  private acceptedAudio(from: number, to: number): Buffer[] {
    if (to <= from) return [];
    const covered = this.speaker?.covered(from, to) ?? [{ from, to }];
    return covered.map(r => this.audio.sliceRange(r.from, r.to).audio).filter(bytes => bytes.length > 0);
  }

  private feedVerifiedTo(slot: StreamSlot, to: number): void {
    if (to <= slot.fedToPos) return;
    for (const pcm of this.acceptedAudio(slot.fedToPos, to)) {
      slot.session.feed(pcm);
      slot.fedBytes += pcm.length;
    }
    slot.fedToPos = to;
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
