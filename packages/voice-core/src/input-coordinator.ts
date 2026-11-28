/**
 * 输入回合协调（协议 v3 + 复审 D02/D03）：一个用户回合从候选起声、身份核验、正式发言权授予到唯一提交。
 *
 * - 拆分四个动作：候选起声（保采样+开 ASR） → 正式发言权授予（发送 floor:pause 指令前端暂停）
 *   → 本人交棒计时 → 唯一用户提交；
 * - 未配置声纹核验时：仅在 ASR 产出有效语音文本后才发送 floor:pause（消除 100ms 脉冲误暂停）；
 * - 配置声纹核验时：仅在 oído 确认 owner 且有语音证据后才授予 floor:pause 与跨过提交边界；
 *   bystander 与 unknown（no_enrollment/too_short/unavailable/timeout）绝不默认归属为本人消息；
 * - 核验未决期间（InputTurn.state === 'verifying'）本协调器继续持有 turn、record 与取消信号，
 *   isOpen 保持 true；期间她重新开口立即中止旧核验并按原边界续接同一回合（零漏音），
 *   采集换代或挂断立即中止核验并保留完整已采原声快照。
 */
import type { InputState, RealtimeVoiceProvider, ServerWsMessage, VoiceProfile } from '@siren/contracts';
import type { LatencyTracker, Logger } from '@siren/telemetry';
import type { CaptureFrameRange, CaptureGuard } from './capture-guard.ts';
import type { CallTurnLedger } from './call-turn-ledger.ts';
import type { HandoffController } from './handoff-controller.ts';
import { InputTurn, type InputOutcome, type InputTurnParams } from './input-turn.ts';
import { detectOutputIntent } from './output-intent.ts';
import type { ResponsePlan } from './output-plan.ts';
import type { TurnOutcome, TurnRecord } from './call-recorder.ts';
import type { SpeakerVerifier, SpeakerVerifyResult } from './oido-speaker-verifier.ts';

const MEANINGFUL_TEXT_RE = /[\p{L}\p{N}]/u;
/** 触发早核验的最短已采音频（ms，对应 oído 400ms 有效语音下限并留余量） */
const EARLY_VERIFY_MIN_AUDIO_MS = 440;

export interface InputCoordinatorHost {
  callId: string;
  logger: Logger;
  profile: VoiceProfile;
  voice: RealtimeVoiceProvider;
  guard: CaptureGuard;
  handoff: HandoffController;
  params: InputTurnParams;
  ledger: CallTurnLedger;
  sendJson(message: ServerWsMessage): void;
  /** 通话正在收口或已终结：不再开新回合、不再派发模型 */
  isEnded(): boolean;
  /** D03：登记在途核验/归档工作，确保 session.settled() 等到它们真实退出 */
  track?(work: Promise<unknown>): void;
  output: {
    interruptedTarget(): ResponsePlan | null;
    discardResponse(responseId: string, reason: string): ResponsePlan | null;
    startResponse(params: { turnId: string; userText: string; audioRef?: string; metrics: LatencyTracker }): ResponsePlan;
  };
  /** 回合状态变化（主动发言门禁据此重新计时） */
  onStateChanged(): void;
  /** 她开口：撤销模型挂断的等待、取消尚未执行的机会话轮 */
  onSpeechStarted(): void;
  /** 一个用户回合被提交：重新开放主动发言机会并重算门禁 */
  onUserCommitted(): void;
  /** 裁定 1 + 复审 D02/D03：可选本地声纹核验；仅 owner 可授予发言权与提交为用户消息 */
  verifySpeaker?: SpeakerVerifier;
  /** 复审 D10：检出旁人说话时仅通知真实环境观察提前跑 O 窗口，绝不伪造假 EnvironmentObservation */
  onBystanderDetected?: () => void;
}

export class InputCoordinator {
  /** host.logger 已带 call_id/conversation_id 作用域（与原会话日志字段一致） */
  private readonly log: Logger;
  private turn: InputTurn | null = null;
  private record: TurnRecord | null = null;
  private readonly knownInputIds = new Set<string>();
  private lastState: InputState | null = null;
  private lastDraftRevision = -1;
  private floorGranted = false;
  private earlyVerifyState: 'none' | 'pending' | 'owner' | 'bystander' | 'unknown' = 'none';
  private verifyAbort: AbortController | null = null;
  private verifyGeneration = 0;
  private noEnrollmentNoticed = false;

  constructor(private readonly host: InputCoordinatorHost) {
    this.log = host.logger;
  }

  /** 她有未结束的回合（含候选、思考等待、收终稿与声纹核验未决） */
  get isOpen(): boolean {
    return this.turn?.isActive === true;
  }

  /** 是否已正式授予本人发言权 */
  get hasFloor(): boolean {
    return this.floorGranted && this.turn?.isActive === true;
  }

  /** 起声：开一个新候选回合；回合未收口（含核验未决）时的再次 input_start 按"续说"处理 */
  start(inputId: string, onsetPos: number): void {
    const open = this.turn;
    if (open?.isActive) {
      this.log.warn('input_start_while_open', { input_id: inputId, open_input_id: open.inputId });
      open.onVoice(true, onsetPos, Date.now());
      this.host.sendJson({ t: 'input_opened', input_id: open.inputId });
      return;
    }
    if (this.knownInputIds.has(inputId) || this.host.isEnded()) {
      this.host.sendJson({ t: 'error', code: 'retired_input', message: 'input_id cannot be reused', input_id: inputId });
      return;
    }
    this.knownInputIds.add(inputId);
    this.resetPerTurnState();
    // 未开启声纹核验时保持“候选即撤销软结束/未执行机会”；开启声纹核验时等确认本人后再取消机会，
    // 防止旁人声音误撤销char即将开始的机会话轮（D16/D02）。
    if (!this.host.verifySpeaker) {
      this.host.onSpeechStarted();
    }
    const record = this.host.ledger.open(inputId);
    const turn = new InputTurn({
      inputId,
      callId: this.host.callId,
      asr: this.host.voice,
      language: this.host.profile.language,
      profile: this.host.profile,
      logger: this.host.logger,
      guard: this.host.guard,
      handoff: this.host.handoff,
      params: this.host.params,
      hooks: {
        onDraft: (text, revision) => {
          if (this.turn !== turn || revision <= this.lastDraftRevision) return;
          this.lastDraftRevision = revision;
          record.draftText = text;
          this.host.sendJson({ t: 'draft', input_id: inputId, revision, text });
          if (MEANINGFUL_TEXT_RE.test(text)) {
            if (!this.host.verifySpeaker) {
              this.grantFloor(turn);
            } else if (this.earlyVerifyState === 'owner') {
              this.grantFloor(turn);
            } else if (this.earlyVerifyState === 'none' && turn.capturedDurationMs >= EARLY_VERIFY_MIN_AUDIO_MS) {
              this.triggerEarlyVerify(turn, record);
            }
          }
        },
        onVoiceOff: () => {
          if (this.turn === turn) record.metrics.mark('speech_end');
        },
        onVerifyRevoked: () => {
          if (this.turn !== turn) return;
          // D03：核验未决期间她又开口了——立即中止在途核验并递增代次，让迟到结果失效
          this.abortInflightVerify();
          if (this.earlyVerifyState === 'unknown') this.earlyVerifyState = 'none';
          this.log.info('verify_revoked_by_continuation', { input_id: inputId });
        },
        onState: (state, reason) => {
          if (this.turn !== turn || this.host.isEnded()) return;
          if (state !== this.lastState) {
            this.lastState = state;
            this.host.sendJson({ t: 'input_state', input_id: inputId, state, ...(reason ? { reason } : {}) });
          }
          this.host.onStateChanged();
        },
        onDone: (outcome) => {
          const work = this.finish(turn, record, outcome);
          this.host.track?.(work);
          void work;
        }
      }
    });
    this.turn = turn;
    this.record = record;
    turn.start(onsetPos, Date.now());
    this.host.sendJson({ t: 'input_opened', input_id: inputId });
    this.log.info('input_started', { input_id: inputId, onset_pos: onsetPos, turn_index: record.index });
    this.host.onStateChanged();
  }

  /** 客户端 VAD 的有声/无声转换（对当前回合及核验未决态均生效） */
  onVoice(inputId: string | null, voiced: boolean, pos: number): void {
    if (this.turn && inputId === this.turn.inputId) this.turn.onVoice(voiced, pos, Date.now());
  }

  /** 新的上行帧交给当前回合，并在满足最短音频窗时触发早声纹核验 */
  onAudio(pcm: Buffer, range: CaptureFrameRange): void {
    const turn = this.turn;
    const record = this.record;
    if (!turn || !record) return;
    turn.onAudio(pcm, range);
    if (
      this.host.verifySpeaker &&
      this.turn === turn &&
      turn.isActive &&
      !turn.isVerifying &&
      this.earlyVerifyState === 'none' &&
      turn.capturedDurationMs >= EARLY_VERIFY_MIN_AUDIO_MS
    ) {
      this.triggerEarlyVerify(turn, record);
    }
  }

  /** 静音前的显式收口：明确等待/未完成时不强行交棒，其余有话就交棒、没话就作废 */
  async finalizeNow(options?: { respectExplicitWait?: boolean }): Promise<void> {
    if (!this.turn?.isActive) return;
    if (options?.respectExplicitWait && this.turn.isWaitingForContinuation) return;
    await this.turn.finalizeNow();
  }

  /** 客户端更换采集实例（capture_id 切换）：中止未决核验、保留原声快照并隔离旧回合 */
  onCaptureRestarted(): void {
    this.abortInflightVerify();
    this.snapshotAndArchiveActive('interrupted');
    this.turn?.destroy();
    this.clearActiveTurn();
    this.host.onStateChanged();
  }

  /** 通话终结：中止未决核验、未提交回合保留完整已采原声与草稿，之后静默作废 */
  endForShutdown(): void {
    this.abortInflightVerify();
    this.snapshotAndArchiveActive('interrupted');
    this.turn?.destroy();
    this.clearActiveTurn();
  }

  // -------------------------------------------------------------------------

  private resetPerTurnState(): void {
    this.abortInflightVerify();
    this.lastState = null;
    this.lastDraftRevision = -1;
    this.floorGranted = false;
    this.earlyVerifyState = 'none';
  }

  private clearActiveTurn(): void {
    this.turn = null;
    this.record = null;
    this.floorGranted = false;
    this.earlyVerifyState = 'none';
  }

  private abortInflightVerify(): void {
    this.verifyGeneration += 1;
    this.verifyAbort?.abort();
    this.verifyAbort = null;
  }

  private snapshotAndArchiveActive(outcome: TurnOutcome): void {
    const record = this.record;
    const turn = this.turn;
    if (!record || record.written) return;
    if (turn && record.pcm.length === 0) {
      record.pcm = turn.snapshotPcm();
    }
    if (!record.userText) record.userText = record.draftText;
    this.host.ledger.write(record, outcome);
    void this.host.ledger.archiveUserAudio(record);
  }

  /** D02：正式授予本人发言权并通知前端暂停播放（幂等，每回合至多一次） */
  private grantFloor(turn: InputTurn): void {
    if (this.turn !== turn || this.floorGranted || this.host.isEnded()) return;
    this.floorGranted = true;
    if (this.host.verifySpeaker) {
      this.host.onSpeechStarted();
    }
    this.host.sendJson({ t: 'floor', action: 'pause', input_id: turn.inputId });
    this.host.onStateChanged();
  }

  /** D02：在候选音频刚满 440ms 时尽早向 O 请求只读声纹证据，不等整轮静音才发现旁人 */
  private triggerEarlyVerify(turn: InputTurn, record: TurnRecord): void {
    if (!this.host.verifySpeaker || this.earlyVerifyState !== 'none') return;
    const pcm = turn.snapshotPcm();
    if (pcm.length === 0) return;
    this.earlyVerifyState = 'pending';
    const controller = new AbortController();
    this.verifyAbort = controller;
    const gen = ++this.verifyGeneration;

    const work = (async () => {
      const verdict = await this.host.verifySpeaker!(pcm, this.host.voice.inputSampleRate, controller.signal).catch(
        (): SpeakerVerifyResult => ({ status: 'unknown', reason: 'verify_error' })
      );
      if (gen !== this.verifyGeneration || this.turn !== turn || !turn.isActive || this.host.isEnded()) return;
      if (this.verifyAbort === controller) this.verifyAbort = null;
      if (verdict.status === 'cancelled') {
        this.earlyVerifyState = 'none';
        return;
      }
      if (verdict.status === 'owner') {
        this.earlyVerifyState = 'owner';
        if (MEANINGFUL_TEXT_RE.test(turn.currentText)) {
          this.grantFloor(turn);
        }
        return;
      }
      if (verdict.status === 'bystander') {
        this.earlyVerifyState = 'bystander';
        // 明确旁人：在不曾暂停播放的情况下直接终止候选，并通知真实环境观察
        if (!turn.completeCancelled()) return;
        const wasPaused = this.floorGranted;
        this.clearActiveTurn();
        this.host.sendJson({ t: 'input_state', input_id: turn.inputId, state: 'cancelled', reason: 'bystander_speech' });
        if (wasPaused) {
          this.host.sendJson({ t: 'floor', action: 'resume', input_id: turn.inputId, reason: 'bystander_speech' });
        }
        this.host.ledger.write(record, 'asr_empty');
        this.host.onBystanderDetected?.();
        this.log.info('bystander_speech_filtered_early', { input_id: turn.inputId, score: verdict.score ?? null });
        this.host.onStateChanged();
        return;
      }
      // unknown（too_short / no_enrollment / unavailable）：暂不授予发言权，留到终稿统一门禁判定
      this.earlyVerifyState = 'unknown';
    })();
    this.host.track?.(work);
    void work;
  }

  private async finish(turn: InputTurn, record: TurnRecord, outcome: InputOutcome): Promise<void> {
    const { ledger, output } = this.host;
    if (outcome.kind === 'committed') {
      record.pcm = outcome.pcm;
      // 裁定 1 + 复审 D02/D03：声纹核验门禁在 turn 仍处于 verifying（isOpen=true）时执行；
      // 期间若她重新起声续说，onVerifyRevoked 会中止本次核验并重开同一回合。
      if (this.host.verifySpeaker) {
        this.abortInflightVerify();
        const controller = new AbortController();
        this.verifyAbort = controller;
        const gen = ++this.verifyGeneration;
        const verdict = await this.host.verifySpeaker(outcome.pcm, this.host.voice.inputSampleRate, controller.signal).catch(
          (): SpeakerVerifyResult => ({ status: 'unknown', reason: 'verify_error' })
        );
        if (this.verifyAbort === controller) this.verifyAbort = null;
        if (gen !== this.verifyGeneration || this.turn !== turn || !turn.isVerifying || this.host.isEnded()) {
          return; // 已被续说撤销、采集换代或挂断终结
        }
        if (verdict.status === 'cancelled') return;
        if (verdict.status !== 'owner') {
          // D02：启用声纹门禁时，bystander 与 unknown（未登记/过短/模型不可用）均不得默认冒充本人提交
          const wasPaused = this.floorGranted;
          turn.completeCancelled();
          this.clearActiveTurn();
          const reason = verdict.status === 'bystander'
            ? 'bystander_speech'
            : verdict.reason === 'no_enrollment'
              ? 'speaker_no_enrollment'
              : 'speaker_unverified';
          this.host.sendJson({ t: 'input_state', input_id: outcome.inputId, state: 'cancelled', reason });
          if (wasPaused) {
            this.host.sendJson({ t: 'floor', action: 'resume', input_id: outcome.inputId, reason });
          }
          if (verdict.reason === 'no_enrollment' && !this.noEnrollmentNoticed) {
            this.noEnrollmentNoticed = true;
            this.host.sendJson({
              t: 'notice',
              code: 'speaker_no_enrollment',
              message: '本地声纹门禁已开启但尚未登记本人声纹，本次语音未作为本人发言提交。'
            });
          }
          ledger.write(record, 'asr_empty');
          if (verdict.status === 'bystander') {
            this.host.onBystanderDetected?.();
          }
          this.log.info('speaker_gate_rejected', {
            input_id: outcome.inputId,
            status: verdict.status,
            reason: verdict.reason ?? null,
            score: verdict.score ?? null
          });
          this.host.onStateChanged();
          return;
        }
      }
      // 跨过不可撤销点：正式封口回合
      if (this.turn !== turn || !turn.completeCommit() || this.host.isEnded()) return;
      const hadFloor = this.floorGranted;
      this.clearActiveTurn();
      if (!hadFloor && this.host.verifySpeaker) {
        this.host.onSpeechStarted();
      }
      record.turnId = outcome.turnId;
      record.userText = outcome.text;
      record.transcriptAdopted = true;
      // 提交即登记：落盘期间通话若被挂断，这句已发生的话仍要留档
      ledger.noteCommitted(record);
      record.metrics.mark('asr_final');
      // 明确舍弃先于释放旧播放：避免刚说"不要继续"又先播出旧尾句
      const target = output.interruptedTarget();
      const action = detectOutputIntent(outcome.text, { hasInterruptedResponse: target !== null }) === 'discard' ? 'discard' : 'resume';
      if (action === 'discard' && target) output.discardResponse(target.responseId, 'user_discard');
      this.host.sendJson({ t: 'input_committed', input_id: outcome.inputId, turn_id: outcome.turnId, text: outcome.text, action });
      this.log.info('input_committed', {
        input_id: outcome.inputId,
        turn_id: outcome.turnId,
        text_len: outcome.text.length,
        action,
        degraded_asr: outcome.degraded,
        handoff_degraded: this.host.handoff.degraded
      });
      this.host.onUserCommitted();
      // 7.7 不可撤销点：此后再来的发言属于下一回合。先落原声（宿主按 audio_ref 取回），
      // 落盘期间若通话已结束则不再派发模型
      await ledger.archiveUserAudio(record);
      if (this.host.isEnded()) return;
      output.startResponse({ turnId: outcome.turnId, userText: outcome.text, audioRef: record.audioRef ?? undefined, metrics: record.metrics });
      return;
    }

    const wasPaused = this.floorGranted;
    if (this.turn === turn) {
      this.abortInflightVerify();
      this.clearActiveTurn();
    }
    record.pcm = outcome.pcm;
    if (outcome.kind === 'cancelled') {
      this.host.sendJson({ t: 'input_state', input_id: outcome.inputId, state: 'cancelled', reason: outcome.reason });
      if (wasPaused) {
        this.host.sendJson({ t: 'floor', action: 'resume', input_id: outcome.inputId, reason: outcome.reason });
      }
      ledger.write(record, 'asr_empty');
      void ledger.archiveUserAudio(record);
      this.log.info('input_cancelled', { input_id: outcome.inputId, reason: outcome.reason });
    } else {
      const outcomeKind: TurnOutcome = outcome.code === 'asr_timeout' ? 'asr_timeout' : outcome.code === 'audio_budget_exceeded' ? 'interrupted' : 'asr_failed';
      if (outcomeKind === 'interrupted' && !record.userText) record.userText = record.draftText;
      ledger.write(record, outcomeKind);
      void ledger.archiveUserAudio(record);
      this.host.sendJson({
        t: 'error',
        code: outcome.code,
        input_id: outcome.inputId,
        message: outcome.code === 'audio_budget_exceeded' ? '本轮语音过长，已停止识别' : '没听清，请再说一遍'
      });
      if (wasPaused) {
        this.host.sendJson({ t: 'floor', action: 'resume', input_id: outcome.inputId, reason: outcome.code });
      }
      this.log.warn('input_failed', { input_id: outcome.inputId, code: outcome.code });
    }
    this.host.onStateChanged();
  }
}
