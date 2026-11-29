/**
 * 输入回合协调（协议 v3 + 复审 D02/D03 + 第二轮 R02/R03/R04/R05）：
 * 一个用户回合从候选起声、身份核验、正式发言权授予到唯一提交。
 *
 * - 拆分四个动作：候选起声（保采样+开 ASR） → 正式发言权授予（floor:pause 或 duck 模式下 floor:duck）
 *   → 本人交棒计时 → 唯一用户提交；
 * - 身份与接话意图分开判定（R02）：
 *   - 偶发附和（如「嗯。」「哦。」）在对方播放期间不触发暂停也不误交棒；明确短词（如「不对。」「停。」）可获发言权；
 *   - 开启声纹核验时，早窗若因有效语音暂不足（too_short / active_speech_too_short）返回 unknown，
 *     随新增有效语音做有界续核（最多 4 次，每增 400ms 复核），不永久卡在 unknown 错失发言权；
 * - 提交顺序与并行存音解耦（R04）：在不可撤销交棒点登记稳定顺序并立刻并行归档原声，
 *   按交棒顺序依次进入 output.startResponse（A 先于 B，即便 A 的原声写入晚于 B 完成）；
 * - 核验中续说后挂断（R05）：续说撤销核验即清旧快照，终结留档一律按当前代次最新完整区间冻结。
 */
import { randomUUID } from 'node:crypto';
import type { InputState, RealtimeVoiceProvider, ServerWsMessage, VoiceProfile } from '@siren/contracts';
import { errorFields, type LatencyTracker, type Logger } from '@siren/telemetry';
import type { CaptureFrameRange, CaptureGuard } from './capture-guard.ts';
import type { CallTurnLedger } from './call-turn-ledger.ts';
import { detectExplicitPause, type HandoffController } from './handoff-controller.ts';
import { InputTurn, type InputOutcome, type InputTurnParams } from './input-turn.ts';
import { detectOutputIntent } from './output-intent.ts';
import type { ResponsePlan } from './output-plan.ts';
import type { TurnOutcome, TurnRecord } from './call-recorder.ts';
import type { SpeakerVerifier, SpeakerVerifyResult } from './oido-speaker-verifier.ts';

const MEANINGFUL_TEXT_RE = /[\p{L}\p{N}]/u;
const STRIP_PUNCT_RE = /[\p{P}\p{S}\s]+/gu;
/** 纯附和/叹词/清嗓：对方播放期间不据此抢占发言权或提交独立打断轮（R02/C06） */
const BACKCHANNEL_ONLY_RE = /^(嗯+|嗯哼|啊+|哦+|喔+|呃+|额+|唉+|诶+|哎+|唔+|咳+|嘶+|噢+|um+|uh+|mm+|hm+)$/iu;
/** 播放期间无提问上下文时的纯应和短词（C06：对方陈述中随口说「好。」「对。」按附和处理，问句/安静时仍保留为正式短回答） */
const PLAYBACK_ACK_ONLY_RE = /^(好|好的|好呀|好啊|行|对|对的|是的|没错|明白|知道了|了解|懂了|收到)$/u;
/** 对方上一句在提问：此时「好。」「对。」是有意短回答，不是附和 */
const ASSISTANT_QUESTION_RE = /[？?]\s*$|吗[。！？!?]?$|呢[。！？!?]?$|好不好|行不行|是不是|对不对|要不要|可以吗/;

/** 触发早核验的最短已采音频（ms） */
const EARLY_VERIFY_MIN_AUDIO_MS = 440;
/** 早核验因有效语音不足返回 too_short 后的增量续核步长（ms） */
const EARLY_VERIFY_STEP_MS = 400;
/** 单回合早核验有界上限（避免长讲话无限请求 O） */
const MAX_EARLY_VERIFY_ATTEMPTS = 4;
/** C12：本人已确认后的新声音有界复核上限 */
const MAX_PROVISIONAL_VERIFY_ATTEMPTS = 3;

export function isBackchannelOnly(text: string): boolean {
  const cleaned = text.replace(STRIP_PUNCT_RE, '').trim();
  if (!cleaned) return false;
  return BACKCHANNEL_ONLY_RE.test(cleaned);
}

/** C06：按起声时对话上下文判断是否为播放期附和（不依赖提交时是否已 drain 或是否启用声纹） */
export function isPlaybackBackchannel(
  text: string,
  context: { startedDuringPlayback: boolean; lastAssistantText?: string }
): boolean {
  if (!context.startedDuringPlayback) return false;
  const cleaned = text.replace(STRIP_PUNCT_RE, '').trim();
  const canAnswer = /^(嗯+|嗯哼)$/u.test(cleaned) || PLAYBACK_ACK_ONLY_RE.test(cleaned);
  if (canAnswer) return !ASSISTANT_QUESTION_RE.test(context.lastAssistantText ?? '');
  return isBackchannelOnly(text);
}

export function hasFloorIntent(
  text: string,
  context?: { startedDuringPlayback: boolean; lastAssistantText?: string }
): boolean {
  if (!MEANINGFUL_TEXT_RE.test(text)) return false;
  if (context) return !isPlaybackBackchannel(text, context);
  return !isBackchannelOnly(text);
}

function isRetryableShortReason(reason: string | undefined): boolean {
  return reason === 'too_short' || reason === 'active_speech_too_short' || reason === 'silent_or_empty';
}

export interface InputCoordinatorHost {
  callId: string;
  logger: Logger;
  profile: VoiceProfile;
  voice: RealtimeVoiceProvider;
  guard: CaptureGuard;
  handoff: HandoffController;
  params: InputTurnParams;
  ledger: CallTurnLedger;
  /** 前台发言权模式：默认 pause（兼容复审基线）；duck=普通开口平滑降音续播 */
  floorMode?: 'pause' | 'duck';
  sendJson(message: ServerWsMessage): void;
  /** 通话正在收口或已终结：不再开新回合、不再派发模型 */
  isEnded(): boolean;
  /** D03：登记在途核验/归档工作，确保 session.settled() 等到它们真实退出 */
  track?(work: Promise<unknown>): void;
  output: {
    hasUnsettledAudio?: () => boolean;
    lastAssistantText?: () => string;
    interruptedTarget(): ResponsePlan | null;
    discardResponse(responseId: string, reason: string): ResponsePlan | null;
    startResponse(params: {
      turnId: string;
      userText: string;
      audioRef?: string;
      audioDurationMs?: number;
      degradedAsr?: boolean;
      degradedAsrReason?: string;
      metrics: LatencyTracker;
    }): ResponsePlan;
  };
  /** 回合状态变化（主动发言门禁与软结束据此重算） */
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
  /** C11：记录上一句不可撤销提交边界，用于在回执交叉窗内接管新起声且防止重复提交 */
  private lastCommitted: { inputId: string; endPos: number } | null = null;
  /** C11：旧 input_id 或客户端补发 input_id 到当前权威回合 input_id 的别名映射 */
  private readonly aliasedInputIds = new Map<string, string>();
  private lastState: InputState | null = null;
  private lastDraftRevision = -1;
  private floorState: 'none' | 'paused' | 'ducked' = 'none';
  /** C06：冻结起声瞬间的播放状态与助手回复上下文，避免交棒前旧音频 drain 改变附和判定 */
  private turnStartedDuringPlayback = false;
  private turnLastAssistantText = '';
  private earlyVerifyState: 'none' | 'pending' | 'retry_wait' | 'owner' | 'bystander' | 'unknown' = 'none';
  private earlyVerifyAttempts = 0;
  private lastEarlyVerifyDurationMs = 0;
  private verifyAbort: AbortController | null = null;
  private verifyGeneration = 0;
  /** C12：早窗已确认本人后，对新声音区间的有界独立核验状态 */
  private provisionalVerifyState: 'none' | 'pending' | 'retry_wait' = 'none';
  private provisionalVerifyStartPos: number | null = null;
  private provisionalVerifyLastEndPos = 0;
  private provisionalVerifyAttempts = 0;
  private provisionalVerifyAbort: AbortController | null = null;
  private provisionalVerifyGen = 0;
  private noEnrollmentNoticed = false;
  /** R04：按不可撤销交棒顺序严格串行派发到 E（同时允许原声归档并行执行） */
  private dispatchChain: Promise<void> = Promise.resolve();

  constructor(private readonly host: InputCoordinatorHost) {
    this.log = host.logger;
  }

  /** 她有未结束的回合（含候选、思考等待、收终稿与声纹核验未决） */
  get isOpen(): boolean {
    return this.turn?.isActive === true;
  }

  /** 是否已正式授予本人发言权（暂停或降音） */
  get hasFloor(): boolean {
    return this.floorState !== 'none' && this.turn?.isActive === true;
  }

  /** 起声：开一个新候选回合；回合未收口（含核验未决）时的再次 input_start 按"续说/接管合并"处理 */
  start(inputId: string, onsetPos: number): void {
    const open = this.turn;
    if (open?.isActive) {
      this.log.warn('input_start_while_open', { input_id: inputId, open_input_id: open.inputId });
      this.aliasedInputIds.set(inputId, open.inputId);
      if (onsetPos > open.lastVoicedPos) {
        open.onVoice(true, onsetPos, Date.now());
      }
      this.host.sendJson({ t: 'input_opened', input_id: open.inputId });
      return;
    }
    if (this.knownInputIds.has(inputId) || this.host.isEnded()) {
      this.host.sendJson({ t: 'error', code: 'retired_input', message: 'input_id cannot be reused', input_id: inputId });
      return;
    }
    // C11：若该起声位置已完全落在上一句不可撤销边界之内（例如服务端已先行接管并提交），不重复开回合
    if (this.lastCommitted && onsetPos < this.lastCommitted.endPos && this.host.guard.position <= this.lastCommitted.endPos) {
      this.knownInputIds.add(inputId);
      this.host.sendJson({ t: 'input_state', input_id: inputId, state: 'cancelled', reason: 'already_committed' });
      return;
    }
    const minFromPos = this.lastCommitted ? this.lastCommitted.endPos : 0;
    const effectiveOnsetPos = Math.max(onsetPos, minFromPos);
    this.openNewTurn(inputId, effectiveOnsetPos, minFromPos);
  }

  private openNewTurn(inputId: string, onsetPos: number, minFromPos: number): void {
    this.knownInputIds.add(inputId);
    this.resetPerTurnState();
    this.turnStartedDuringPlayback = Boolean(this.host.output.hasUnsettledAudio?.());
    this.turnLastAssistantText = this.host.output.lastAssistantText?.() ?? '';
    // 未开启声纹核验时保持“候选即撤销软结束/未执行机会”；开启声纹核验时等确认本人后再取消机会，
    // 防止旁人声音误撤销char即将开始的机会话轮（D16/D02）。
    if (!this.host.verifySpeaker) {
      this.host.onSpeechStarted();
    }
    const record = this.host.ledger.open(inputId);
    const turn: InputTurn = new InputTurn({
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
        own: work => this.host.track?.(work),
        onEndpointStatus: degraded => this.host.sendJson({ t: 'handoff_status', degraded }),
        onDraft: (text, revision) => {
          if (this.turn !== turn || revision <= this.lastDraftRevision) return;
          this.lastDraftRevision = revision;
          record.draftText = text;
          this.host.sendJson({ t: 'draft', input_id: inputId, revision, text });
          const ctx = { startedDuringPlayback: this.turnStartedDuringPlayback, lastAssistantText: this.turnLastAssistantText };
          if (hasFloorIntent(text, ctx)) {
            if (!this.host.verifySpeaker) {
              this.grantFloor(turn, text);
            } else if (this.earlyVerifyState === 'owner') {
              this.grantFloor(turn, text);
            } else if (
              (this.earlyVerifyState === 'none' || this.earlyVerifyState === 'retry_wait') &&
              this.canTriggerEarlyVerify(turn)
            ) {
              this.triggerEarlyVerify(turn, record);
            }
          }
        },
        onVoiceOff: () => {
          if (this.turn === turn) record.metrics.markSpeechEnd();
        },
        onVerifyRevoked: () => {
          if (this.turn !== turn) return;
          // D03 + R05：核验未决期间她又开口了——立即中止在途核验、递增代次并清空旧快照，
          // 确保后续挂断或最终提交一定按最新代次的完整区间重新冻结 PCM。
          this.abortInflightVerify();
          this.abortProvisionalVerify();
          record.pcm = [];
          if (this.earlyVerifyState === 'unknown' || this.earlyVerifyState === 'retry_wait') {
            this.earlyVerifyState = 'none';
          }
          this.log.info('verify_revoked_by_continuation', { input_id: inputId });
        },
        shouldDeferResumeVerification: (): boolean => {
          return this.turn === turn && Boolean(this.host.verifySpeaker) && this.earlyVerifyState === 'owner';
        },
        onProvisionalResume: (startPos) => {
          if (this.turn !== turn) return;
          this.abortProvisionalVerify();
          this.provisionalVerifyState = 'retry_wait';
          this.provisionalVerifyStartPos = startPos;
          this.provisionalVerifyLastEndPos = startPos;
          this.provisionalVerifyAttempts = 0;
        },
        onProvisionalResumeEnded: (startPos, endPos) => {
          if (this.turn !== turn || !this.host.verifySpeaker) return;
          if (this.provisionalVerifyState === 'pending') return;
          this.triggerProvisionalVerify(turn, startPos, endPos, true);
        },
        getHandoffContext: () => ({
          startedDuringPlayback: this.turnStartedDuringPlayback,
          lastAssistantText: this.turnLastAssistantText || undefined
        }),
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
    turn.start(onsetPos, Date.now(), minFromPos);
    this.host.sendJson({ t: 'input_opened', input_id: inputId });
    this.log.info('input_started', { input_id: inputId, onset_pos: onsetPos, turn_index: record.index });
    this.host.onStateChanged();
  }

  /** 客户端 VAD 的有声/无声转换（对当前回合、别名接管与回执交叉窗内新起声均生效，C11） */
  onVoice(inputId: string | null, voiced: boolean, pos: number): void {
    const resolvedId = inputId ? (this.aliasedInputIds.get(inputId) ?? inputId) : null;
    if (this.turn && resolvedId === this.turn.inputId) {
      this.turn.onVoice(voiced, pos, Date.now());
      return;
    }
    // C11：服务端刚提交前句（input_committed 仍在下行途中），手机仍持旧 input_id 报再次起声：
    // 以权威提交边界为起点立即开新回合接管，避免 240ms 短句在交叉窗内整句消失。
    if (
      !this.turn &&
      voiced &&
      inputId &&
      this.lastCommitted &&
      inputId === this.lastCommitted.inputId &&
      !this.host.isEnded()
    ) {
      const minFromPos = this.lastCommitted.endPos;
      const effectiveOnsetPos = Math.max(pos, minFromPos);
      const adoptedId = `in_srv_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
      this.aliasedInputIds.set(inputId, adoptedId);
      this.log.info('input_adopted_after_commit_race', {
        prior_input_id: inputId,
        adopted_input_id: adoptedId,
        onset_pos: effectiveOnsetPos,
        prior_end_pos: minFromPos
      });
      this.openNewTurn(adoptedId, effectiveOnsetPos, minFromPos);
    }
  }

  /** 新的上行帧交给当前回合，并在满足最短窗或新增有效音频步长时触发有界早/续说声纹核验（R02/C12） */
  onAudio(pcm: Buffer, range: CaptureFrameRange): void {
    const turn = this.turn;
    const record = this.record;
    if (!turn || !record) return;
    turn.onAudio(pcm, range);
    if (
      this.host.verifySpeaker &&
      this.turn === turn &&
      turn.isActive &&
      !turn.isVerifying
    ) {
      if (this.provisionalVerifyStartPos !== null && this.provisionalVerifyState === 'retry_wait') {
        const startPos = this.provisionalVerifyStartPos;
        const needMs = this.provisionalVerifyAttempts === 0
          ? EARLY_VERIFY_MIN_AUDIO_MS
          : Math.round(((this.provisionalVerifyLastEndPos - startPos) / this.host.voice.inputSampleRate) * 1000) + EARLY_VERIFY_STEP_MS;
        const haveMs = ((range.toPos - startPos) / this.host.voice.inputSampleRate) * 1000;
        if (haveMs >= needMs) {
          this.triggerProvisionalVerify(turn, startPos, range.toPos, false);
        }
      } else if (this.canTriggerEarlyVerify(turn)) {
        this.triggerEarlyVerify(turn, record);
      }
    }
  }

  /** 静音前的显式收口：明确等待/未完成时不强行交棒，并在收终稿后再次重评实际终稿（R03） */
  async finalizeNow(options?: { respectExplicitWait?: boolean }): Promise<void> {
    if (!this.turn?.isActive) return;
    if (options?.respectExplicitWait && this.turn.isWaitingForContinuation) return;
    await this.turn.finalizeNow(options);
  }

  /** 客户端更换采集实例（capture_id 切换）：中止未决核验、保留最新原声快照并隔离旧回合 */
  onCaptureRestarted(): void {
    this.abortInflightVerify();
    this.abortProvisionalVerify();
    this.lastCommitted = null;
    this.aliasedInputIds.clear();
    this.snapshotAndArchiveActive('interrupted');
    this.turn?.destroy();
    this.clearActiveTurn();
    this.host.onStateChanged();
  }

  /** 通话终结：中止未决核验、未提交回合按当前代次最新边界保留完整已采原声与草稿，之后静默作废 */
  endForShutdown(): void {
    this.abortInflightVerify();
    this.abortProvisionalVerify();
    this.lastCommitted = null;
    this.aliasedInputIds.clear();
    this.snapshotAndArchiveActive('interrupted');
    this.turn?.destroy();
    this.clearActiveTurn();
  }

  // -------------------------------------------------------------------------

  private canTriggerEarlyVerify(turn: InputTurn): boolean {
    if (this.earlyVerifyAttempts >= MAX_EARLY_VERIFY_ATTEMPTS) return false;
    if (this.earlyVerifyState === 'none') {
      return turn.capturedDurationMs >= EARLY_VERIFY_MIN_AUDIO_MS;
    }
    if (this.earlyVerifyState === 'retry_wait') {
      return turn.capturedDurationMs >= this.lastEarlyVerifyDurationMs + EARLY_VERIFY_STEP_MS;
    }
    return false;
  }

  private resetPerTurnState(): void {
    this.abortInflightVerify();
    this.abortProvisionalVerify();
    this.lastState = null;
    this.lastDraftRevision = -1;
    this.floorState = 'none';
    this.turnStartedDuringPlayback = false;
    this.turnLastAssistantText = '';
    this.earlyVerifyState = 'none';
    this.earlyVerifyAttempts = 0;
    this.lastEarlyVerifyDurationMs = 0;
  }

  private clearActiveTurn(): void {
    this.abortProvisionalVerify();
    this.turn = null;
    this.record = null;
    this.floorState = 'none';
    this.turnStartedDuringPlayback = false;
    this.turnLastAssistantText = '';
    this.earlyVerifyState = 'none';
    this.earlyVerifyAttempts = 0;
    this.lastEarlyVerifyDurationMs = 0;
  }

  private abortInflightVerify(): void {
    this.verifyGeneration += 1;
    this.verifyAbort?.abort();
    this.verifyAbort = null;
  }

  private abortProvisionalVerify(): void {
    this.provisionalVerifyGen += 1;
    this.provisionalVerifyAbort?.abort();
    this.provisionalVerifyAbort = null;
    this.provisionalVerifyState = 'none';
    this.provisionalVerifyStartPos = null;
    this.provisionalVerifyLastEndPos = 0;
    this.provisionalVerifyAttempts = 0;
  }

  /** C12：对早窗已确认本人后的新有声区间做独立有界核验，非本人时立刻回退本人静音边界 */
  private triggerProvisionalVerify(turn: InputTurn, startPos: number, endPos: number, finalSlice: boolean): void {
    if (!this.host.verifySpeaker || this.turn !== turn || !turn.isActive || this.host.isEnded()) return;
    const pcm = turn.slicePcmRange(startPos, endPos);
    if (pcm.length === 0) {
      if (finalSlice) {
        this.abortProvisionalVerify();
        turn.rejectProvisionalResume();
      }
      return;
    }
    this.provisionalVerifyState = 'pending';
    this.provisionalVerifyAttempts += 1;
    this.provisionalVerifyLastEndPos = endPos;
    const controller = new AbortController();
    this.provisionalVerifyAbort = controller;
    const gen = ++this.provisionalVerifyGen;

    const work = (async () => {
      const verdict = await this.host.verifySpeaker!(pcm, this.host.voice.inputSampleRate, controller.signal).catch(
        (): SpeakerVerifyResult => ({ status: 'unknown', reason: 'verify_error' })
      );
      if (gen !== this.provisionalVerifyGen || this.turn !== turn || !turn.isActive || this.host.isEnded()) return;
      if (this.provisionalVerifyAbort === controller) this.provisionalVerifyAbort = null;
      if (verdict.status === 'cancelled') return;
      if (verdict.status === 'owner') {
        this.abortProvisionalVerify();
        turn.acceptProvisionalResume();
        return;
      }
      if (verdict.status === 'bystander') {
        this.abortProvisionalVerify();
        turn.rejectProvisionalResume();
        this.host.onBystanderDetected?.();
        this.log.info('bystander_background_rejected_in_owner_turn', { input_id: turn.inputId, score: verdict.score ?? null });
        return;
      }
      const info = turn.provisionalResumeInfo;
      const stillActive = info !== null && info.endedPos === null;
      if (!finalSlice && stillActive && isRetryableShortReason(verdict.reason) && this.provisionalVerifyAttempts < MAX_PROVISIONAL_VERIFY_ATTEMPTS) {
        this.provisionalVerifyState = 'retry_wait';
        return;
      }
      // 有界核验未确认本人（含短噪/不可识别持续声）：不让背景重置整段本人静音时钟
      this.abortProvisionalVerify();
      turn.rejectProvisionalResume();
    })();
    this.host.track?.(work);
    void work;
  }

  /** R05：终结时一律按当前活动回合最新边界重新冻结 PCM，绝不被首次核验旧快照抢占 */
  private snapshotAndArchiveActive(outcome: TurnOutcome): void {
    const record = this.record;
    const turn = this.turn;
    if (!record || record.written) return;
    if (turn) {
      const latestPcm = turn.snapshotPcm();
      if (latestPcm.length > 0) record.pcm = latestPcm;
    }
    const latestText = turn?.currentText || record.draftText;
    if (latestText) record.userText = latestText;
    this.host.ledger.write(record, outcome);
    void this.host.ledger.archiveUserAudio(record);
  }

  /** D02 + §五 + C05：正式授予本人发言权（pause 模式发 pause；duck 模式普通开口发 duck、仅明确无否定/非转述/非时间副词停播指令升级为 pause） */
  private grantFloor(turn: InputTurn, text: string): void {
    if (this.turn !== turn || this.host.isEnded()) return;
    const mode = this.host.floorMode ?? 'pause';
    const wantPause = mode === 'pause' || detectExplicitPause(text);
    if (this.floorState === 'paused') return;
    if (!wantPause && this.floorState === 'ducked') return;
    const firstGrant = this.floorState === 'none';
    if (firstGrant && this.host.verifySpeaker) {
      this.host.onSpeechStarted();
    }
    if (wantPause) {
      this.floorState = 'paused';
      this.host.sendJson({ t: 'floor', action: 'pause', input_id: turn.inputId });
    } else {
      this.floorState = 'ducked';
      this.host.sendJson({ t: 'floor', action: 'duck', input_id: turn.inputId, gain: 0.22 });
    }
    this.host.onStateChanged();
  }

  private releaseFloor(inputId: string, prevFloor: 'none' | 'paused' | 'ducked', reason: string): void {
    if (prevFloor === 'paused') {
      this.host.sendJson({ t: 'floor', action: 'resume', input_id: inputId, reason });
    } else if (prevFloor === 'ducked') {
      this.host.sendJson({ t: 'floor', action: 'unduck', input_id: inputId, reason });
    }
  }

  /** D02 + R02：早声纹核验；若早窗因有效语音暂不足返回 too_short，记为 retry_wait 随新增音频有界续核 */
  private triggerEarlyVerify(turn: InputTurn, record: TurnRecord): void {
    if (!this.host.verifySpeaker || (this.earlyVerifyState !== 'none' && this.earlyVerifyState !== 'retry_wait')) return;
    const pcm = turn.snapshotPcm();
    if (pcm.length === 0) return;
    const capturedAtStartMs = turn.capturedDurationMs;
    this.earlyVerifyState = 'pending';
    this.earlyVerifyAttempts += 1;
    this.lastEarlyVerifyDurationMs = capturedAtStartMs;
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
        const ctx = { startedDuringPlayback: this.turnStartedDuringPlayback, lastAssistantText: this.turnLastAssistantText };
        if (hasFloorIntent(turn.currentText, ctx)) {
          this.grantFloor(turn, turn.currentText);
        }
        return;
      }
      if (verdict.status === 'bystander') {
        this.earlyVerifyState = 'bystander';
        // 明确旁人：在不曾暂停播放的情况下直接终止候选，并通知真实环境观察
        if (!turn.completeCancelled()) return;
        const prevFloor = this.floorState;
        this.clearActiveTurn();
        this.host.sendJson({ t: 'input_state', input_id: turn.inputId, state: 'cancelled', reason: 'bystander_speech' });
        this.releaseFloor(turn.inputId, prevFloor, 'bystander_speech');
        this.host.ledger.write(record, 'asr_empty');
        this.host.onBystanderDetected?.();
        this.log.info('bystander_speech_filtered_early', { input_id: turn.inputId, score: verdict.score ?? null });
        this.host.onStateChanged();
        return;
      }
      // R02：有效语音尚不足（如早窗 500ms 里仅 200ms 有效音）→ 有界续核，不永久放弃早窗发言权
      if (isRetryableShortReason(verdict.reason) && this.earlyVerifyAttempts < MAX_EARLY_VERIFY_ATTEMPTS) {
        this.earlyVerifyState = 'retry_wait';
        // 若在途核验期间已有足够新音频到达，立刻发起下一跳续核
        if (this.canTriggerEarlyVerify(turn)) {
          this.triggerEarlyVerify(turn, record);
        }
        return;
      }
      this.earlyVerifyState = 'unknown';
    })();
    this.host.track?.(work);
    void work;
  }

  private async finish(turn: InputTurn, record: TurnRecord, outcome: InputOutcome): Promise<void> {
    const { ledger, output } = this.host;
    if (outcome.kind === 'committed') {
      record.metrics.mark('asr_final');
      const verifyStarted = performance.now();
      // R02 + C06：按起声瞬间冻结的播放与对话上下文判定纯附和（不受交棒前是否已 drain 或是否启用声纹影响）
      const turnCtx = { startedDuringPlayback: this.turnStartedDuringPlayback, lastAssistantText: this.turnLastAssistantText };
      if (isPlaybackBackchannel(outcome.text, turnCtx)) {
        const prevFloor = this.floorState;
        if (!turn.completeCancelled()) return;
        this.clearActiveTurn();
        this.host.sendJson({ t: 'input_state', input_id: outcome.inputId, state: 'cancelled', reason: 'backchannel_ignored' });
        this.releaseFloor(outcome.inputId, prevFloor, 'backchannel_ignored');
        ledger.write(record, 'asr_empty');
        this.log.info('backchannel_ignored_during_playback', { input_id: outcome.inputId });
        this.host.onStateChanged();
        return;
      }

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
          const prevFloor = this.floorState;
          turn.completeCancelled();
          this.clearActiveTurn();
          const reason = verdict.status === 'bystander'
            ? 'bystander_speech'
            : verdict.reason === 'no_enrollment'
              ? 'speaker_no_enrollment'
              : 'speaker_unverified';
          this.host.sendJson({ t: 'input_state', input_id: outcome.inputId, state: 'cancelled', reason });
          this.releaseFloor(outcome.inputId, prevFloor, reason);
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
      const hadFloor = this.floorState !== 'none';
      const prevFloor = this.floorState;
      // C11：记录不可撤销提交边界，供下行 input_committed 抵达前的新起声接管与去重
      this.lastCommitted = { inputId: outcome.inputId, endPos: outcome.endPos };
      for (const [alias, targetId] of this.aliasedInputIds.entries()) {
        if (targetId === outcome.inputId) this.aliasedInputIds.delete(alias);
      }
      this.clearActiveTurn();
      if (!hadFloor && this.host.verifySpeaker) {
        this.host.onSpeechStarted();
      }
      record.turnId = outcome.turnId;
      record.userText = outcome.text;
      record.transcriptAdopted = true;
      // 提交即登记：落盘期间通话若被挂断，这句已发生的话仍要留档
      ledger.noteCommitted(record);
      const finalSpeakerMs = this.host.verifySpeaker ? Math.round(performance.now() - verifyStarted) : null;
      // 明确舍弃先于释放旧播放：避免刚说"不要继续"又先播出旧尾句
      const target = output.interruptedTarget();
      const action = detectOutputIntent(outcome.text, { hasInterruptedResponse: target !== null }) === 'discard' ? 'discard' : 'resume';
      if (action === 'discard' && target) output.discardResponse(target.responseId, 'user_discard');
      if (prevFloor === 'ducked') {
        this.host.sendJson({ t: 'floor', action: 'unduck', input_id: outcome.inputId, reason: 'committed' });
      }
      this.host.sendJson({ t: 'input_committed', input_id: outcome.inputId, turn_id: outcome.turnId, text: outcome.text, action, end_pos: outcome.endPos });
      this.log.info('input_committed', {
        input_id: outcome.inputId,
        turn_id: outcome.turnId,
        text_len: outcome.text.length,
        action,
        degraded_asr: outcome.degraded,
        handoff_degraded: this.host.handoff.degraded
      });
      this.host.onUserCommitted();

      // R04：按不可撤销交棒顺序登记稳定派发链，允许原声写入并行进行，但向 E 派发严格遵守 A → B 顺序；
      // 存音失败不阻塞后续回合（如实降级无 audioRef），挂断显式收口。
      const pcmBytes = outcome.pcm.reduce((sum, buf) => sum + buf.length, 0);
      const audioDurationMs = pcmBytes > 0 ? Math.round((pcmBytes / 2 / this.host.voice.inputSampleRate) * 1000) : undefined;
      const committedAt = performance.now();
      let archiveMs = 0;
      const archiveWork = ledger.archiveUserAudio(record).catch((err) => {
        this.log.warn('user_audio_archive_failed', { ...errorFields(err), turn_id: outcome.turnId });
      }).finally(() => { archiveMs = Math.round(performance.now() - committedAt); });
      const prevDispatch = this.dispatchChain;
      const orderedDispatch = (async () => {
        await prevDispatch;
        const priorWaitMs = Math.round(performance.now() - committedAt);
        await archiveWork;
        if (this.host.isEnded()) return;
        this.log.info('input_dispatch_timing', {
          input_id: outcome.inputId, turn_id: outcome.turnId, handoff_silence_ms: outcome.handoffSilenceMs,
          asr_close_ms: outcome.asrCloseMs, final_speaker_ms: finalSpeakerMs, user_archive_ms: archiveMs,
          prior_dispatch_wait_ms: priorWaitMs, committed_to_dispatch_ms: Math.round(performance.now() - committedAt)
        });
        output.startResponse({
          turnId: outcome.turnId,
          userText: outcome.text,
          audioRef: record.audioRef ?? undefined,
          audioDurationMs,
          degradedAsr: outcome.degraded,
          ...(outcome.degraded && outcome.degradedReason ? { degradedAsrReason: outcome.degradedReason } : {}),
          metrics: record.metrics
        });
      })();
      this.dispatchChain = orderedDispatch.catch(() => undefined);
      this.host.track?.(this.dispatchChain);
      await orderedDispatch;
      return;
    }

    const prevFloor = this.floorState;
    if (this.turn === turn) {
      this.abortInflightVerify();
      this.clearActiveTurn();
    }
    record.pcm = outcome.pcm;
    if (outcome.kind === 'cancelled') {
      this.host.sendJson({ t: 'input_state', input_id: outcome.inputId, state: 'cancelled', reason: outcome.reason });
      this.releaseFloor(outcome.inputId, prevFloor, outcome.reason);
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
      this.releaseFloor(outcome.inputId, prevFloor, outcome.code);
      this.log.warn('input_failed', { input_id: outcome.inputId, code: outcome.code });
    }
    this.host.onStateChanged();
  }
}
