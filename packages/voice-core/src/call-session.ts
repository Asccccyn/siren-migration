/**
 * CallSession（协议 v3）：实时通话的协议入口与各状态维度的协调者。
 *
 * 这里不再用 listening/speaking 一个枚举推导所有资源；职责分别落在：
 * - CaptureGuard：采集保护（已采到的声音先保住）
 * - InputTurn + HandoffController：用户回合与唯一交棒判定
 * - OutputEngine：模型流读取、输出计划、合成调度、播放投影
 * - CallEventNotifier：通话事件（接通/结束/拒接/未接）到宿主
 * - ProactiveGate：通话内主动发言机会
 * - EnvironmentObserver：环境观察的来源窗口与生命周期
 * 本类只做：消息分发、维度间的协调、生命周期收口、协议帧组装与背压保护。
 */
import { randomUUID } from 'node:crypto';
import type {
  CallEvent,
  ClientWsCapabilities,
  ClientWsMessage,
  InputState,
  ModelExecState,
  RealtimeVoiceProvider,
  ServerWsMessage,
  VoiceProfile,
  WsAudioContract
} from '@siren/contracts';
import { WS_PROTOCOL_VERSION, WS_CLOSE_CODES } from '@siren/contracts';
import type { CoreBridge, CoreCallTrigger } from '@siren/core-bridge';
import type { CallSessionsRepository, CallTurnsRepository } from '@siren/storage';
import { errorFields, type Logger } from '@siren/telemetry';
import type { SirenConfig } from './config.ts';
import { CallStateMachine } from './call-state-machine.ts';
import { CallEventNotifier } from './call-events.ts';
import { CallTurnRecorder, newTurnRecord, type TurnOutcome, type TurnRecord } from './call-recorder.ts';
import { CaptureGuard } from './capture-guard.ts';
import { EnvironmentObserver } from './environment-observer.ts';
import type { HandoffController } from './handoff-controller.ts';
import { InputTurn, type InputOutcome } from './input-turn.ts';
import { OutputEngine } from './output-engine.ts';
import { detectOutputIntent } from './output-intent.ts';
import type { ResponsePlan } from './output-plan.ts';
import { ProactiveGate } from './proactive-gate.ts';
import type { FillerManager } from './filler-manager.ts';

export interface CallSessionDeps {
  config: SirenConfig;
  logger: Logger;
  callId: string;
  conversationId: string | null;
  profile: VoiceProfile;
  voice: RealtimeVoiceProvider;
  core: CoreBridge;
  /** 本通话片段的合成入口（经统一 TTS 调度与推理槽） */
  synthesize: (callId: string, signal: AbortSignal, run: (signal: AbortSignal) => Promise<void>) => Promise<void>;
  fillers: FillerManager;
  handoff: HandoffController;
  hotwords?: string[];
  turnsRepo?: CallTurnsRepository;
  sessionsRepo?: CallSessionsRepository;
  events?: CallEventNotifier | null;
  environment?: EnvironmentObserver | null;
  /** 请求宿主取消一次尚未执行的机会话轮；返回 true=已取消 */
  cancelOpportunity?: (opportunityId: string) => Promise<boolean>;
  userAudio?: {
    assetsRepo: import('@siren/storage').VoiceAssetsRepository;
    store: { put(key: string, bytes: Buffer, contentType: string): Promise<unknown>; delete?(key: string): Promise<void> };
  };
  send: (data: string, binary?: Buffer) => void;
  bufferedAmount: () => number;
  close: (code: number, reason: string) => void;
  onDestroyed?: (session: CallSession) => void;
}

interface TriggeredTurn {
  opportunityId: string;
  eventId: string | null;
  estTurnId: string | null;
}

export class CallSession {
  readonly stateMachine: CallStateMachine;
  private readonly log: Logger;
  private readonly recorder: CallTurnRecorder;
  private readonly guard: CaptureGuard;
  private readonly output: OutputEngine;
  private readonly proactive: ProactiveGate;
  private readonly pendingWork = new Set<Promise<unknown>>();
  private readonly knownInputIds = new Set<string>();
  private readonly triggeredTurns = new Map<string, TriggeredTurn>();
  private readonly committedRecords = new Map<string, TurnRecord>();
  private turnIndex = 0;
  private input: InputTurn | null = null;
  private inputRecord: TurnRecord | null = null;
  private lastInputState: InputState | null = null;
  private lastDraftRevision = -1;
  private closing = false;
  private closed = false;
  private muted = false;
  private outputReady = false;
  private connectedEventId: string | null = null;
  private mediaReadyTimer: ReturnType<typeof setTimeout> | null = null;
  /** A11 柔性挂断：模型结束意图——等应播内容真实收口→linger→期间无新有效输入才结束 */
  private hangupRequest: { lingerMs: number; generation: number } | null = null;
  private hangupGeneration = 0;
  private hangupTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly deps: CallSessionDeps) {
    this.log = deps.logger.child({ call_id: deps.callId, conversation_id: deps.conversationId });
    this.stateMachine = new CallStateMachine((from, to, at) => {
      this.log.info('call_state', { from, to, at });
    });
    const { realtime } = deps.config;
    this.recorder = new CallTurnRecorder(deps.turnsRepo, this.log, deps.userAudio
      ? { ...deps.userAudio, callId: deps.callId, conversationId: deps.conversationId, profile: deps.profile, modelRevision: deps.config.localTts.modelRevision || null }
      : undefined);
    this.guard = new CaptureGuard(deps.voice.inputSampleRate, realtime.capturePreRollMs);
    this.output = new OutputEngine({
      callId: deps.callId,
      conversationId: deps.conversationId,
      profile: deps.profile,
      tts: deps.voice.tts,
      core: deps.core,
      synthesize: deps.synthesize,
      fillers: deps.fillers,
      fillerDelayMs: deps.config.fillerDelayMs,
      realtime,
      logger: deps.logger,
      port: {
        sendJson: (message) => this.sendJson(message),
        sendPcm: (header, audio) => this.sendPcm(header, audio),
        userInputOpen: () => this.userInputOpen(),
        onModelState: (state, responseId) => this.onModelState(state, responseId),
        onQueueMaybeEmpty: () => this.onOutputMaybeEmpty(),
        onAdmitted: (turnId, estTurnId) => {
          const triggered = this.triggeredTurns.get(turnId);
          if (triggered) triggered.estTurnId = estTurnId;
        },
        onResponseSynthesized: (plan) => {
          // 回复音频是生成侧事实：合成收口即留档，不等客户端的播放回执
          void this.own(this.recorder.archiveReply(plan, this.output.replyFrames, this.deps.voice.outputSampleRate, plan.text));
        },
        onResponseSettled: (plan) => this.onResponseSettled(plan)
      }
    });
    this.proactive = new ProactiveGate(realtime.proactiveIdleMs);
    this.proactive.onOpportunity = (opportunityId) => this.startTriggeredTurn('proactive_opportunity', opportunityId, null);
    void this.deps.fillers.preload();
    this.deps.sessionsRepo?.markStarted(deps.callId, Date.now());
    this.mediaReadyTimer = setTimeout(() => {
      this.log.warn('media_ready_timeout', {});
      this.sendJson({ t: 'error', code: 'media_not_ready', message: '麦克风或音频未能就绪，通话结束' });
      this.destroy('media_failed', { code: 1000, reason: 'media not ready' });
    }, deps.config.mediaReadyTimeoutMs);
    this.mediaReadyTimer.unref?.();
    this.log.info('call_started', { voice_profile: deps.profile.id, handoff_degraded: deps.handoff.degraded });
  }

  get callId(): string {
    return this.deps.callId;
  }

  /** 冻结绑定的会话上下文（来自 call token reservation，客户端不可改写） */
  get conversationId(): string | null {
    return this.deps.conversationId;
  }

  get state() {
    return this.stateMachine.state;
  }

  get destroyed(): boolean {
    return this.closed;
  }

  /** 本通话是否有未结算的模型执行/音频（A11 软结束与对账用） */
  get hasUnsettledWork(): boolean {
    return this.output.modelBusy || this.output.hasUnsettledAudio;
  }

  // -------------------------------------------------------------------------
  // 入口
  // -------------------------------------------------------------------------

  handleMessage(message: ClientWsMessage): void {
    if (this.closed || this.closing) return;
    switch (message.t) {
      case 'ready':
        this.handleReady(message.protocol, message.capabilities);
        break;
      case 'capture':
        this.handleCapture(message);
        break;
      case 'media_ready':
        this.handleMediaReady(message);
        break;
      case 'input_start':
        this.handleInputStart(message.input_id, message.onset_pos);
        break;
      case 'voice':
        if (this.input && message.input_id === this.input.inputId) this.input.onVoice(message.voiced, message.pos, Date.now());
        break;
      case 'mute':
        this.setMuted(message.muted, message.pos);
        break;
      case 'playback':
        this.deps.environment?.onPlaybackState(message.state === 'playing');
        break;
      case 'playback_progress':
        this.output.onPlaybackProgress(message);
        break;
      case 'playback_drained':
        this.output.onPlaybackDrained(message);
        break;
      case 'playback_failed':
        this.output.onPlaybackFailed(message);
        break;
      case 'hangup':
        this.destroy('user_hangup', { code: 1000, reason: 'user hangup' });
        break;
      case 'ping':
        this.sendJson({ t: 'pong' });
        break;
    }
  }

  /** 上行二进制帧：通话期间持续到达（char播放期间也到达） */
  handleBinary(pcm: Buffer): void {
    if (this.closed || this.closing || !this.guard.hasCapture) return;
    const range = this.guard.append(pcm);
    this.deps.environment?.onAudio(pcm, range);
    if (this.input) this.input.onAudio(pcm, range);
  }

  /** A11：模型提出挂断——立即回执；真正结束等应播内容收口后 linger，期间她开口则取消。 */
  requestHangup(lingerMs?: number): { accepted: boolean; state: string } {
    if (this.closed || this.closing) return { accepted: false, state: 'ended' };
    const linger = lingerMs ?? this.deps.config.hangupLingerMs ?? 15_000;
    this.hangupRequest = { lingerMs: linger, generation: ++this.hangupGeneration };
    this.sendJson({ t: 'notice', code: 'hangup_pending', message: `他想挂电话了：等这段说完（约 ${Math.round(linger / 1000)} 秒内不开口就结束），你要是想再说就开口。` });
    this.log.info('hangup_requested', { linger_ms: linger, state: this.state });
    if (this.stateMachine.is('active')) {
      this.stateMachine.transition('ending');
      this.sendJson({ t: 'state', state: 'ending' });
    }
    this.updateProactive();
    this.maybeStartHangupLinger();
    return { accepted: true, state: this.state };
  }

  /** 用户挂断/媒体故障/关停：真正收口，幂等。 */
  destroy(reason = 'closed', closeInfo?: { code: number; reason: string }): void {
    if (this.closed || this.closing) return;
    this.closing = true;
    try {
      if (this.mediaReadyTimer) { clearTimeout(this.mediaReadyTimer); this.mediaReadyTimer = null; }
      if (this.hangupTimer) { clearTimeout(this.hangupTimer); this.hangupTimer = null; }
      this.hangupRequest = null;
      this.proactive.destroy();
      this.cancelTriggeredTurns();
      // 未提交的用户回合：已识别/已产出内容的回合如实落库（不丢文字）
      if (this.inputRecord && !this.inputRecord.written) {
        // 未提交的回合：已识别出的草稿文字不丢（不冒充已提交的原话）
        if (!this.inputRecord.userText) this.inputRecord.userText = this.inputRecord.draftText;
        this.writeTurn(this.inputRecord, 'interrupted');
        void this.ensureUserAudio(this.inputRecord);
      }
      this.input?.destroy();
      this.input = null;
      this.deps.environment?.shutdown();
      this.own(this.output.shutdown().then(() => {
        // 回复还没开始就挂断的已提交话轮：用户原话仍要留档（interrupted），不能随连接消失
        for (const record of this.committedRecords.values()) {
          if (!record.written) this.writeTurn(record, 'interrupted');
        }
        this.committedRecords.clear();
      }));
      this.stateMachine.forceEnded();
      this.deps.sessionsRepo?.markEnded(this.deps.callId, Date.now(), reason === 'media_failed' || reason === 'backpressure_overflow' ? 'error' : 'ended');
      this.emitEnded(reason);
      this.log.info('call_ended', { reason });
      this.deps.onDestroyed?.(this);
      if (closeInfo) this.deps.close(closeInfo.code, closeInfo.reason);
    } finally {
      this.closing = false;
      this.closed = true;
    }
  }

  // -------------------------------------------------------------------------
  // 媒体就绪与生命周期
  // -------------------------------------------------------------------------

  private handleReady(clientProtocol: number | undefined, _capabilities: Partial<ClientWsCapabilities> | undefined): void {
    if (clientProtocol !== WS_PROTOCOL_VERSION) {
      // 旧客户端按旧取消语义接入会破坏续播链：明确拒绝并要求刷新，不悄悄放行
      this.log.warn('ws_protocol_version_mismatch', { client_protocol: clientProtocol ?? null, server_protocol: WS_PROTOCOL_VERSION });
      this.sendJson({ t: 'error', code: 'unsupported_protocol', message: `client protocol ${clientProtocol ?? 'unknown'} is not supported; refresh the page` });
      this.deps.close(WS_CLOSE_CODES.UNSUPPORTED_PROTOCOL, 'unsupported client protocol');
      return;
    }
    const audio: WsAudioContract = {
      input_rate: this.deps.voice.inputSampleRate,
      output_rate: this.deps.voice.outputSampleRate,
      format: 'pcm16'
    };
    this.sendJson({
      t: 'ready',
      protocol: WS_PROTOCOL_VERSION,
      audio,
      capabilities: { server_handoff: true, segment_playback: true },
      vad: {
        confirm_ms: this.deps.config.realtime.vad.confirmMs,
        short_burst_ms: this.deps.config.realtime.vad.shortBurstMs,
        unvoiced_after_ms: this.deps.config.realtime.vad.unvoicedAfterMs
      },
      handoff_degraded: this.deps.handoff.degraded
    });
    this.sendJson({ t: 'state', state: this.state });
  }

  private handleCapture(message: Extract<ClientWsMessage, { t: 'capture' }>): void {
    if (message.event === 'started') {
      this.guard.startCapture(message.capture_id);
      return;
    }
    if (message.event === 'gap' && message.to_pos !== undefined) {
      // 客户端本地丢弃了 [from, to) 的音频（如静音期间不采集）：记为缺口，不补静音冒充完整
      if (message.to_pos > this.guard.position) this.guard.markGap(message.to_pos);
      return;
    }
    // ended / lost：采集停止，当前回合不能再续。与现网挂断语义一致——未提交的转写只落本地
    // 话轮记录（interrupted），不派发模型；通话按原因收口
    const reason = message.event === 'lost' ? 'device_lost' : 'client_closed';
    this.guard.reset();
    this.destroy(reason, message.event === 'lost' ? { code: WS_CLOSE_CODES.DEVICE_LOST, reason: 'capture device lost' } : undefined);
  }

  private handleMediaReady(message: Extract<ClientWsMessage, { t: 'media_ready' }>): void {
    if (!this.guard.hasCapture || this.guard.currentCaptureId !== message.capture_id) {
      this.sendJson({ t: 'error', code: 'capture_not_started', message: 'media_ready 之前必须先开始采集' });
      return;
    }
    if (this.mediaReadyTimer) { clearTimeout(this.mediaReadyTimer); this.mediaReadyTimer = null; }
    this.outputReady = message.output === 'ready';
    if (!this.outputReady) this.log.info('output_blocked', { detail: message.detail ?? null });
    if (this.stateMachine.is('idle')) this.stateMachine.transition('active');
    this.sendJson({ t: 'state', state: 'active' });
    // 接通=媒体与必要会话真正就绪（不是"点击接听"的意图）。事件先入队即返回，由宿主队列调度开场
    // 宿主按 conversation_id 立册：没有宿主会话上下文的通话如实不产生事件
    const event = this.deps.conversationId
      ? this.emitEvent({
          type: 'connected',
          call_id: this.deps.callId,
          conversation_id: this.deps.conversationId,
          at: new Date().toISOString(),
          state_version: 1,
          initiator: 'assistant',
          output_ready: this.outputReady
        })
      : null;
    this.connectedEventId = event?.event_id ?? null;
    // 接通开场占用初始静默段的机会（没有宿主会话上下文的通话没有开场机会）
    this.proactive.markOpeningConsumed();
    if (this.deps.conversationId) this.startTriggeredTurn('call_opening', `opp_open_${randomUUID().slice(0, 8)}`, this.connectedEventId);
    this.updateProactive();
  }

  // -------------------------------------------------------------------------
  // 用户回合
  // -------------------------------------------------------------------------

  /** 用户是否有未结束的回合（她在说/在想/等终稿） */
  private userInputOpen(): boolean {
    return this.input?.isActive === true;
  }

  private handleInputStart(inputId: string, onsetPos: number): void {
    if (this.userInputOpen()) {
      // 客户端在回合未收口时不应另起 input_start；按"续说"处理并回显当前回合让其重新对齐
      this.log.warn('input_start_while_open', { input_id: inputId, open_input_id: this.input!.inputId });
      this.input!.onVoice(true, onsetPos, Date.now());
      this.sendJson({ t: 'input_opened', input_id: this.input!.inputId });
      return;
    }
    // 软结束的等待窗口（ending）仍然收她的新话轮——她开口即撤销；硬终结后 closed 会挡住一切
    if (this.knownInputIds.has(inputId) || this.stateMachine.is('ended')) {
      this.sendJson({ t: 'error', code: 'retired_input', message: 'input_id cannot be reused', input_id: inputId });
      return;
    }
    this.knownInputIds.add(inputId);
    this.cancelHangup('new_input'); // 她又开口了：取消模型挂断的 linger
    this.cancelTriggeredTurns(); // 用户先开口：取消尚未执行的机会，优先用户输入
    const record = newTurnRecord({ index: ++this.turnIndex, inputId, startedAt: Date.now() });
    const turn: InputTurn = new InputTurn({
      inputId,
      callId: this.deps.callId,
      asr: this.deps.voice,
      language: this.deps.profile.language,
      profile: this.deps.profile,
      logger: this.deps.logger,
      guard: this.guard,
      handoff: this.deps.handoff,
      params: {
        sampleRate: this.deps.voice.inputSampleRate,
        onsetLeadInMs: this.deps.config.realtime.onsetLeadInMs,
        inputMaxAudioBytes: this.deps.config.realtime.inputMaxAudioBytes,
        prebufferMaxBytes: this.deps.config.prebufferMaxBytes,
        asr: this.deps.config.realtime.asr,
        ...(this.deps.hotwords?.length ? { hotwords: this.deps.hotwords } : {})
      },
      hooks: {
        onDraft: (text, revision) => {
          if (this.input !== turn || revision <= this.lastDraftRevision) return;
          this.lastDraftRevision = revision;
          record.draftText = text;
          this.sendJson({ t: 'draft', input_id: inputId, revision, text });
        },
        onVoiceOff: () => {
          if (this.input === turn) record.metrics.mark('speech_end');
        },
        onState: (state, reason) => {
          if (this.input !== turn || this.closed) return;
          if (state !== this.lastInputState) {
            this.lastInputState = state;
            this.sendJson({ t: 'input_state', input_id: inputId, state, ...(reason ? { reason } : {}) });
          }
          this.updateProactive();
        },
        onDone: (outcome) => void this.onInputDone(turn, record, outcome)
      }
    });
    this.input = turn;
    this.inputRecord = record;
    this.lastInputState = null;
    this.lastDraftRevision = -1;
    turn.start(onsetPos, Date.now());
    this.sendJson({ t: 'input_opened', input_id: inputId });
    this.log.info('input_started', { input_id: inputId, onset_pos: onsetPos, turn_index: record.index });
    this.updateProactive();
  }

  private async onInputDone(turn: InputTurn, record: TurnRecord, outcome: InputOutcome): Promise<void> {
    if (this.input === turn) {
      this.input = null;
      this.inputRecord = null;
    }
    record.pcm = outcome.pcm;
    if (outcome.kind === 'committed') {
      record.turnId = outcome.turnId;
      record.userText = outcome.text;
      record.transcriptAdopted = true;
      // 提交即登记：落盘期间通话若被挂断，这句已发生的话仍要留档
      this.committedRecords.set(outcome.turnId, record);
      record.metrics.mark('asr_final');
      // 明确舍弃先于释放旧播放：避免刚说"不要继续"又先播出旧尾句
      const target = this.output.interruptedTarget();
      const action = detectOutputIntent(outcome.text, { hasInterruptedResponse: target !== null }) === 'discard' ? 'discard' : 'resume';
      if (action === 'discard' && target) {
        this.output.discardResponse(target.responseId, 'user_discard');
      }
      this.sendJson({ t: 'input_committed', input_id: outcome.inputId, turn_id: outcome.turnId, text: outcome.text, action });
      this.log.info('input_committed', {
        input_id: outcome.inputId,
        turn_id: outcome.turnId,
        text_len: outcome.text.length,
        action,
        degraded_asr: outcome.degraded,
        handoff_degraded: this.deps.handoff.degraded
      });
      this.proactive.noteUserActivity();
      this.updateProactive();
      // 7.7 不可撤销点：此后再来的发言属于下一回合。先落原声（宿主按 audio_ref 取回），
      // 落盘期间若通话已结束则不再派发模型
      await this.ensureUserAudio(record);
      if (this.closed || this.closing) return;
      this.output.startResponse({ turnId: outcome.turnId, userText: outcome.text, audioRef: record.audioRef ?? undefined, metrics: record.metrics });
      return;
    }
    if (outcome.kind === 'cancelled') {
      // 误触发/无有效发言：只恢复旧播放，不创建空用户消息或新模型调用。
      // 客户端靠这条 cancelled 状态释放它本地因她起声而暂停的旧播放
      this.sendJson({ t: 'input_state', input_id: outcome.inputId, state: 'cancelled', reason: outcome.reason });
      this.writeTurn(record, 'asr_empty');
      void this.ensureUserAudio(record);
      this.log.info('input_cancelled', { input_id: outcome.inputId, reason: outcome.reason });
    } else {
      const outcomeKind: TurnOutcome = outcome.code === 'asr_timeout' ? 'asr_timeout' : outcome.code === 'audio_budget_exceeded' ? 'interrupted' : 'asr_failed';
      if (outcomeKind === 'interrupted' && !record.userText) record.userText = record.draftText; // 预算截断前已识别的草稿留档
      this.writeTurn(record, outcomeKind);
      void this.ensureUserAudio(record);
      this.sendJson({
        t: 'error',
        code: outcome.code,
        input_id: outcome.inputId,
        message: outcome.code === 'audio_budget_exceeded' ? '本轮语音过长，已停止识别' : outcome.code === 'asr_timeout' ? '没听清，请再说一遍' : '没听清，请再说一遍'
      });
      this.log.warn('input_failed', { input_id: outcome.inputId, code: outcome.code });
    }
    this.updateProactive();
  }

  private setMuted(muted: boolean, pos: number): void {
    if (this.muted === muted) return;
    this.muted = muted;
    if (muted) {
      // 静音同时作用于用户输入与环境采集：有话就按已说的交棒，没话就作废；解除静音从新边界开始，
      // 不补发静音期间的音频
      this.deps.environment?.setPaused(true);
      if (this.input) void this.input.finalizeNow().catch(() => undefined);
    } else {
      // 客户端采样位置在静音期间继续前进：记为缺口并按客户端位置重新对齐
      if (pos > this.guard.position) this.guard.markGap(pos);
      this.deps.environment?.setPaused(false);
    }
    this.updateProactive();
  }

  // -------------------------------------------------------------------------
  // 回复收口
  // -------------------------------------------------------------------------

  private onModelState(state: ModelExecState, responseId?: string): void {
    this.sendJson({ t: 'model_state', state, ...(responseId ? { response_id: responseId } : {}) });
    this.updateProactive();
  }

  private onOutputMaybeEmpty(): void {
    this.updateProactive();
    this.maybeStartHangupLinger();
  }

  /** 一条回复的输出终态已确定（正常收口、失败，或通话终结）：用户话轮在此落库 */
  private onResponseSettled(plan: ResponsePlan): void {
    const triggered = this.triggeredTurns.get(plan.responseId);
    if (!triggered) {
      const record = this.committedRecords.get(plan.responseId);
      this.committedRecords.delete(plan.responseId);
      if (record && !record.written) {
        record.assistantText = plan.text;
        record.sentAudioMs = sumMs(plan, 'content', this.deps.voice.outputSampleRate);
        record.fillerAudioMs = sumMs(plan, 'filler', this.deps.voice.outputSampleRate);
        record.segments = plan.playbackFacts();
        record.playback = playbackEvidence(plan, this.deps.voice.outputSampleRate);
        const failedSegment = plan.segments.some((segment) => segment.state === 'failed');
        // 通话终结（挂断/故障）打断的回复如实记 interrupted；其余按回复自身的收口结果
        const outcome: TurnOutcome = plan.termination === 'cancelled'
          ? 'interrupted'
          : plan.truncated ? 'core_failed' : failedSegment ? 'tts_failed' : 'completed';
        this.writeTurn(record, outcome);
        record.metrics.markEnd();
        this.sendJson({ t: 'metrics', metrics: record.metrics.compute() });
      }
    }
    this.triggeredTurns.delete(plan.responseId);
    this.recorder.updateSegmentPlayback(this.deps.callId, plan.playbackFacts());
    this.updateProactive();
    this.maybeStartHangupLinger();
  }

  private writeTurn(record: TurnRecord, outcome: TurnOutcome): void {
    this.recorder.write(this.deps.callId, record, outcome);
  }

  private ensureUserAudio(record: TurnRecord): Promise<string | null> {
    if (!record.userAudioSave) {
      record.userAudioSave = this.own(this.recorder.archiveUser(record, this.deps.voice.inputSampleRate).then((id) => {
        if (id) record.audioRef = 'siren:' + id;
        return id;
      }));
    }
    return record.userAudioSave;
  }

  // -------------------------------------------------------------------------
  // 程序触发的通话话轮（开场机会 / 主动发言机会）：同一事件入口与输出队列
  // -------------------------------------------------------------------------

  private startTriggeredTurn(kind: CoreCallTrigger['kind'], opportunityId: string, eventId: string | null): void {
    if (this.closed || this.closing || this.muted) return;
    const turnId = `trigger-${opportunityId}`;
    if (this.triggeredTurns.has(turnId)) return;
    this.triggeredTurns.set(turnId, { opportunityId, eventId, estTurnId: null });
    const record = newTurnRecord({ index: ++this.turnIndex, inputId: null, startedAt: Date.now() });
    const trigger: CoreCallTrigger = { kind, eventId: eventId ?? '', opportunityId };
    this.output.startResponse({ turnId, userText: '', trigger, metrics: record.metrics });
    this.log.info('proactive_opportunity', { kind, opportunity_id: opportunityId, turn_id: turnId });
  }

  /** 用户先开口或通话结束：取消尚未执行的机会话轮（宿主按真实终态回答是否已取消） */
  private cancelTriggeredTurns(): void {
    if (!this.deps.cancelOpportunity || this.triggeredTurns.size === 0) return;
    for (const [turnId, triggered] of [...this.triggeredTurns]) {
      void this.deps.cancelOpportunity(triggered.opportunityId).then(
        (cancelled) => {
          if (cancelled) {
            this.triggeredTurns.delete(turnId);
            this.log.info('proactive_opportunity_cancelled', { opportunity_id: triggered.opportunityId });
          }
        },
        (error: unknown) => this.log.warn('opportunity_cancel_failed', errorFields(error))
      );
    }
  }

  private updateProactive(): void {
    this.proactive.update({
      callActive: this.stateMachine.is('active') && this.outputReady,
      userInputOpen: this.userInputOpen(),
      modelBusy: this.output.modelBusy,
      outputEmpty: this.output.hasUnsettledAudio === false,
      muted: this.muted,
      ending: this.stateMachine.is('ending', 'ended')
    });
  }

  // -------------------------------------------------------------------------
  // 软结束（模型主动）
  // -------------------------------------------------------------------------

  private cancelHangup(reason: string): void {
    if (!this.hangupRequest) return;
    this.hangupRequest = null;
    if (this.hangupTimer) { clearTimeout(this.hangupTimer); this.hangupTimer = null; }
    if (this.stateMachine.is('ending')) {
      this.stateMachine.transition('active');
      this.sendJson({ t: 'state', state: 'active' });
    }
    this.log.info('hangup_cancelled', { reason, generation: this.hangupGeneration });
  }

  /** 待应播内容真实收口后才进入 linger；用户硬挂断不经过这里 */
  private maybeStartHangupLinger(): void {
    if (!this.hangupRequest || this.hangupTimer || this.closed) return;
    if (this.userInputOpen() || this.output.hasUnsettledAudio) return;
    const req = this.hangupRequest;
    const gen = req.generation;
    this.sendJson({ t: 'notice', code: 'hangup_linger', message: `${Math.round(req.lingerMs / 1000)} 秒内不开口就挂断。` });
    this.hangupTimer = setTimeout(() => {
      this.hangupTimer = null;
      if (!this.hangupRequest || this.hangupRequest.generation !== gen) return;
      this.hangupRequest = null;
      this.log.info('call_hangup_linger_elapsed', { generation: gen });
      this.destroy('model_hangup', { code: 1000, reason: 'linger elapsed without new speech' });
    }, req.lingerMs);
    this.hangupTimer.unref?.();
  }

  // -------------------------------------------------------------------------
  // 通话事件
  // -------------------------------------------------------------------------

  private emitEvent(input: Omit<CallEvent, 'event_id'>): CallEvent | null {
    const events = this.deps.events;
    if (!events || !events.enabled) return null;
    return events.emit(input);
  }

  private emitEnded(reason: string): void {
    if (!this.deps.conversationId) return; // 宿主立册需要 conversation_id；无上下文通话如实不通知
    const initiator: CallEvent['initiator'] = reason === 'user_hangup' ? 'user' : reason === 'model_hangup' ? 'assistant' : 'server';
    this.emitEvent({
      type: 'ended',
      call_id: this.deps.callId,
      conversation_id: this.deps.conversationId,
      at: new Date().toISOString(),
      state_version: 2,
      initiator,
      reason,
      had_session: true
    });
  }

  /** 环境观察（O 的正式结果的投递投影）→ 宿主上下文映射 */
  emitEnvironmentObservation(observation: CallEvent['observation']): void {
    if (!this.deps.conversationId || !observation) return;
    this.emitEvent({
      type: 'environment_observation',
      call_id: this.deps.callId,
      conversation_id: this.deps.conversationId,
      at: new Date().toISOString(),
      state_version: 0,
      initiator: 'server',
      observation
    });
  }

  // -------------------------------------------------------------------------
  // 输出
  // -------------------------------------------------------------------------

  private sendPcm(header: { response_id: string; segment_id: string; sequence: number; attempt_id: string; rate: number; bytes: number }, audio: Buffer): boolean {
    if (this.closed || this.closing) return false;
    if (this.deps.bufferedAmount() > this.deps.config.ws.maxBufferedBytes) {
      this.log.error('ws_backpressure_overflow', { buffered: this.deps.bufferedAmount() });
      // 网络停滞：完整 teardown（取消/落库/吊销 token/移除注册），不留 zombie session
      this.destroy('backpressure_overflow', { code: WS_CLOSE_CODES.BACKPRESSURE_OVERFLOW, reason: 'backpressure overflow' });
      return false;
    }
    this.sendJson({ t: 'pcm', ...header });
    this.deps.send('binary', audio);
    return true;
  }

  private sendJson(message: ServerWsMessage): void {
    if (this.closed) return;
    this.deps.send(JSON.stringify(message));
  }

  private own<T>(work: Promise<T>): Promise<T> {
    this.pendingWork.add(work);
    void work.then(
      () => { this.pendingWork.delete(work); },
      (error) => { this.pendingWork.delete(work); this.log.warn('call_work_failed', errorFields(error)); }
    );
    return work;
  }

  async settled(): Promise<void> {
    // 关闭后不再接纳新输入；结束处理可能继续登记音频保存/TTS 退出任务
    while (this.pendingWork.size > 0) await Promise.allSettled([...this.pendingWork]);
  }
}

function sumMs(plan: ResponsePlan, kind: 'content' | 'filler', sampleRate: number): number {
  return plan.segments
    .filter((segment) => segment.kind === kind)
    .reduce((sum, segment) => sum + (segment.sentSamples / (segment.sampleRate ?? sampleRate)) * 1000, 0);
}

/** 整轮播放证据（历史口径）；逐片段事实另存 call_segment_playback */
function playbackEvidence(plan: ResponsePlan, sampleRate: number): TurnRecord['playback'] {
  const content = plan.segments.filter((segment) => segment.kind === 'content');
  if (content.length === 0) return { basis: 'unknown' };
  if (content.every((segment) => segment.playback.state === 'drained')) return { basis: 'client_drained' };
  const playedMs = content.reduce((sum, segment) => sum + (segment.playback.playedSamples / (segment.sampleRate ?? sampleRate)) * 1000, 0);
  return playedMs > 0 ? { basis: 'client_reported', played_ms: Math.round(playedMs) } : { basis: 'unknown' };
}
