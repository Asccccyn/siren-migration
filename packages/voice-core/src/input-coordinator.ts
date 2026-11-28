/**
 * 输入回合协调（协议 v3）：一个用户回合从起声到派发。
 *
 * - 开回合：从起声位置之前的引导音起保留音频并开第一条识别流（InputTurn）；input_id 不可复用；
 * - 转发协议事实：草稿修订（替换语义）、有声/无声、回合状态；
 * - 收口：交棒后先应用明确的舍弃意图、登记话轮、落原声，再把唯一的一次提交交给输出引擎。
 *   误触发只作废回合（不创建空用户消息、不调模型）；识别失败如实报错；
 * - 通话终结：未提交回合的草稿留档，之后静默作废。
 *
 * 交棒本身只由 HandoffController 判定，这里不做任何静音计时。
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
  /** 裁定 1：可选本地声纹核验；判定为旁人声时不作为用户发言派发模型，转记为背景音 */
  verifySpeaker?: SpeakerVerifier;
  onBystanderSpeech?: (verdict: SpeakerVerifyResult) => void;
}

export class InputCoordinator {
  /** host.logger 已带 call_id/conversation_id 作用域（与原会话日志字段一致） */
  private readonly log: Logger;
  private turn: InputTurn | null = null;
  private record: TurnRecord | null = null;
  private readonly knownInputIds = new Set<string>();
  private lastState: InputState | null = null;
  private lastDraftRevision = -1;

  constructor(private readonly host: InputCoordinatorHost) {
    this.log = host.logger;
  }

  /** 她有未结束的回合（在说/在想/等终稿） */
  get isOpen(): boolean {
    return this.turn?.isActive === true;
  }

  /** 起声：开一个新回合；回合未收口时的再次 input_start 按"续说"处理 */
  start(inputId: string, onsetPos: number): void {
    const open = this.turn;
    if (open?.isActive) {
      // 客户端在回合未收口时不应另起 input_start；按"续说"处理并回显当前回合让其重新对齐
      this.log.warn('input_start_while_open', { input_id: inputId, open_input_id: open.inputId });
      open.onVoice(true, onsetPos, Date.now());
      this.host.sendJson({ t: 'input_opened', input_id: open.inputId });
      return;
    }
    // 软结束的等待窗口（ending）仍然收她的新话轮——她开口即撤销；硬终结后 isEnded 挡住一切
    if (this.knownInputIds.has(inputId) || this.host.isEnded()) {
      this.host.sendJson({ t: 'error', code: 'retired_input', message: 'input_id cannot be reused', input_id: inputId });
      return;
    }
    this.knownInputIds.add(inputId);
    this.host.onSpeechStarted();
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
        },
        onVoiceOff: () => {
          if (this.turn === turn) record.metrics.mark('speech_end');
        },
        onState: (state, reason) => {
          if (this.turn !== turn || this.host.isEnded()) return;
          if (state !== this.lastState) {
            this.lastState = state;
            this.host.sendJson({ t: 'input_state', input_id: inputId, state, ...(reason ? { reason } : {}) });
          }
          this.host.onStateChanged();
        },
        onDone: (outcome) => void this.finish(turn, record, outcome)
      }
    });
    this.turn = turn;
    this.record = record;
    this.lastState = null;
    this.lastDraftRevision = -1;
    turn.start(onsetPos, Date.now());
    this.host.sendJson({ t: 'input_opened', input_id: inputId });
    this.log.info('input_started', { input_id: inputId, onset_pos: onsetPos, turn_index: record.index });
    this.host.onStateChanged();
  }

  /** 客户端 VAD 的有声/无声转换（只对当前回合生效） */
  onVoice(inputId: string | null, voiced: boolean, pos: number): void {
    if (this.turn && inputId === this.turn.inputId) this.turn.onVoice(voiced, pos, Date.now());
  }

  /** 新的上行帧交给当前回合 */
  onAudio(pcm: Buffer, range: CaptureFrameRange): void {
    if (this.turn) this.turn.onAudio(pcm, range);
  }

  /** 静音前的显式收口：明确等待/未完成时不强行交棒，其余有话就交棒、没话就作废 */
  async finalizeNow(options?: { respectExplicitWait?: boolean }): Promise<void> {
    if (!this.turn?.isActive) return;
    if (options?.respectExplicitWait && this.turn.isWaitingForContinuation) return;
    await this.turn.finalizeNow();
  }

  /** 客户端更换采集实例（capture_id 切换）：旧回合不能跨 0 起点继续追加，先收口再开启新采集坐标 */
  onCaptureRestarted(): void {
    const record = this.record;
    if (record && !record.written) {
      if (!record.userText) record.userText = record.draftText;
      this.host.ledger.write(record, 'interrupted');
      void this.host.ledger.archiveUserAudio(record);
    }
    this.turn?.destroy();
    this.turn = null;
    this.record = null;
    this.host.onStateChanged();
  }

  /** 通话终结：未提交回合的已识别草稿留档（不冒充已提交的原话），之后静默作废 */
  endForShutdown(): void {
    const record = this.record;
    if (record && !record.written) {
      if (!record.userText) record.userText = record.draftText;
      this.host.ledger.write(record, 'interrupted');
      void this.host.ledger.archiveUserAudio(record);
    }
    this.turn?.destroy();
    this.turn = null;
    this.record = null;
  }

  private async finish(turn: InputTurn, record: TurnRecord, outcome: InputOutcome): Promise<void> {
    if (this.turn === turn) {
      this.turn = null;
      this.record = null;
    }
    record.pcm = outcome.pcm;
    const { ledger, output } = this.host;
    if (outcome.kind === 'committed') {
      // 裁定 1：若接入本地声纹核验且明确判定为旁人说话，不作为用户发言送模型，
      // 改为取消本回合（前端恢复旧播放）并上报一条“旁边有人在说话”的背景环境观察
      if (this.host.verifySpeaker && outcome.pcm.length > 0) {
        const verdict = await this.host.verifySpeaker(outcome.pcm, this.host.voice.inputSampleRate).catch(
          (): SpeakerVerifyResult => ({ status: 'unknown' })
        );
        if (this.host.isEnded()) return;
        if (verdict.status === 'bystander') {
          this.host.sendJson({ t: 'input_state', input_id: outcome.inputId, state: 'cancelled', reason: 'bystander_speech' });
          ledger.write(record, 'asr_empty');
          this.host.onBystanderSpeech?.(verdict);
          this.log.info('bystander_speech_filtered', { input_id: outcome.inputId, score: verdict.score ?? null });
          this.host.onStateChanged();
          return;
        }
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
    if (outcome.kind === 'cancelled') {
      // 误触发/无有效发言：只恢复旧播放，不创建空用户消息或新模型调用。
      // 客户端靠这条 cancelled 状态释放它本地因她起声而暂停的旧播放
      this.host.sendJson({ t: 'input_state', input_id: outcome.inputId, state: 'cancelled', reason: outcome.reason });
      ledger.write(record, 'asr_empty');
      void ledger.archiveUserAudio(record);
      this.log.info('input_cancelled', { input_id: outcome.inputId, reason: outcome.reason });
    } else {
      const outcomeKind: TurnOutcome = outcome.code === 'asr_timeout' ? 'asr_timeout' : outcome.code === 'audio_budget_exceeded' ? 'interrupted' : 'asr_failed';
      if (outcomeKind === 'interrupted' && !record.userText) record.userText = record.draftText; // 预算截断前已识别的草稿留档
      ledger.write(record, outcomeKind);
      void ledger.archiveUserAudio(record);
      this.host.sendJson({
        t: 'error',
        code: outcome.code,
        input_id: outcome.inputId,
        message: outcome.code === 'audio_budget_exceeded' ? '本轮语音过长，已停止识别' : '没听清，请再说一遍'
      });
      this.log.warn('input_failed', { input_id: outcome.inputId, code: outcome.code });
    }
    this.host.onStateChanged();
  }
}
