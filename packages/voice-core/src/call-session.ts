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
 * 回合的开启到派发（InputCoordinator）、话轮落库（CallTurnLedger）、模型软结束（SoftHangup）、
 * 程序触发话轮的登记/取消（TriggeredTurns）、媒体就绪（MediaReadiness）与通话事件内容
 * （CallEventSource）各自成模块。
 */
import { randomUUID } from 'node:crypto';
import type {
  CallEvent,
  ClientWsCapabilities,
  ClientWsMessage,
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
import { CallEventSource } from './call-event-source.ts';
import { CallTurnLedger, type CallUserAudioDeps } from './call-turn-ledger.ts';
import { CaptureGuard } from './capture-guard.ts';
import { EnvironmentObserver } from './environment-observer.ts';
import type { HandoffController } from './handoff-controller.ts';
import { InputCoordinator } from './input-coordinator.ts';
import { MediaReadiness } from './media-readiness.ts';
import { OutputEngine } from './output-engine.ts';
import type { ResponsePlan } from './output-plan.ts';
import { ProactiveGate } from './proactive-gate.ts';
import { SoftHangup } from './soft-hangup.ts';
import { TriggeredTurns } from './triggered-turns.ts';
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
  userAudio?: CallUserAudioDeps;
  send: (data: string, binary?: Buffer) => void;
  bufferedAmount: () => number;
  close: (code: number, reason: string) => void;
  onDestroyed?: (session: CallSession) => void;
}

export class CallSession {
  readonly stateMachine: CallStateMachine;
  private readonly log: Logger;
  private readonly eventSource: CallEventSource;
  private readonly ledger: CallTurnLedger;
  private readonly guard: CaptureGuard;
  private readonly media: MediaReadiness;
  private readonly output: OutputEngine;
  private readonly input: InputCoordinator;
  private readonly triggered: TriggeredTurns;
  private readonly hangup = new SoftHangup();
  private readonly proactive: ProactiveGate;
  private readonly pendingWork = new Set<Promise<unknown>>();
  private muted = false;
  private closing = false;
  private closed = false;

  constructor(private readonly deps: CallSessionDeps) {
    this.log = deps.logger.child({ call_id: deps.callId, conversation_id: deps.conversationId });
    this.stateMachine = new CallStateMachine((from, to, at) => {
      this.log.info('call_state', { from, to, at });
    });
    const { realtime } = deps.config;
    this.eventSource = new CallEventSource(deps.events, deps.callId, deps.conversationId);
    this.ledger = new CallTurnLedger({
      turnsRepo: deps.turnsRepo,
      userAudio: deps.userAudio,
      callId: deps.callId,
      conversationId: deps.conversationId,
      profile: deps.profile,
      modelRevision: deps.config.localTts.modelRevision || null,
      inputSampleRate: deps.voice.inputSampleRate,
      outputSampleRate: deps.voice.outputSampleRate,
      logger: deps.logger,
      track: (work) => this.own(work)
    });
    this.guard = new CaptureGuard(deps.voice.inputSampleRate, realtime.capturePreRollMs);
    this.media = new MediaReadiness({
      guard: this.guard,
      events: this.eventSource,
      timeoutMs: deps.config.mediaReadyTimeoutMs,
      sendJson: (message) => this.sendJson(message),
      log: this.log,
      onTimeout: () => this.destroy('media_failed', { code: 1000, reason: 'media not ready' })
    });
    this.output = this.buildOutputEngine();
    this.input = this.buildInputCoordinator();
    this.triggered = new TriggeredTurns(this.log, deps.cancelOpportunity);
    this.proactive = new ProactiveGate(realtime.proactiveIdleMs);
    this.proactive.onOpportunity = (opportunityId) => this.startTriggeredTurn('proactive_opportunity', opportunityId, null);
    void this.deps.fillers.preload();
    this.deps.sessionsRepo?.markStarted(deps.callId, Date.now());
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

  /** 输出引擎及其与其它维度的协调：协议帧下发、模型状态、回复留档与收口 */
  private buildOutputEngine(): OutputEngine {
    const { deps } = this;
    return new OutputEngine({
      callId: deps.callId,
      conversationId: deps.conversationId,
      profile: deps.profile,
      tts: deps.voice.tts,
      core: deps.core,
      synthesize: deps.synthesize,
      fillers: deps.fillers,
      fillerDelayMs: deps.config.fillerDelayMs,
      realtime: deps.config.realtime,
      logger: deps.logger,
      port: {
        sendJson: (message) => this.sendJson(message),
        sendPcm: (header, audio) => this.sendPcm(header, audio),
        userInputOpen: () => this.input.isOpen,
        onModelState: (state, responseId) => this.onModelState(state, responseId),
        onQueueMaybeEmpty: () => this.onOutputMaybeEmpty(),
        onAdmitted: (turnId, estTurnId) => this.triggered.noteAdmitted(turnId, estTurnId),
        onResponseSynthesized: (plan) => {
          // 回复音频是生成侧事实：合成收口即留档，不等客户端的播放回执
          this.ledger.archiveReply(plan, this.output.replyFrames);
        },
        onResponseSettled: (plan) => this.onResponseSettled(plan)
      }
    });
  }

  /** 输入回合协调器及其跨维度影响：回合状态 → 主动发言门禁；她开口 → 撤销软结束、取消机会话轮 */
  private buildInputCoordinator(): InputCoordinator {
    const { deps } = this;
    const { realtime } = deps.config;
    return new InputCoordinator({
      callId: deps.callId,
      logger: this.log,
      profile: deps.profile,
      voice: deps.voice,
      guard: this.guard,
      handoff: deps.handoff,
      params: {
        sampleRate: deps.voice.inputSampleRate,
        onsetLeadInMs: realtime.onsetLeadInMs,
        inputMaxAudioBytes: realtime.inputMaxAudioBytes,
        prebufferMaxBytes: deps.config.prebufferMaxBytes,
        asr: realtime.asr,
        ...(deps.hotwords?.length ? { hotwords: deps.hotwords } : {})
      },
      ledger: this.ledger,
      sendJson: (message) => this.sendJson(message),
      isEnded: () => this.closed || this.closing,
      output: {
        interruptedTarget: () => this.output.interruptedTarget(),
        discardResponse: (responseId, reason) => this.output.discardResponse(responseId, reason),
        startResponse: (params) => this.output.startResponse(params)
      },
      onStateChanged: () => this.updateProactive(),
      onSpeechStarted: () => {
        this.cancelHangup('new_input'); // 她又开口了：取消模型挂断的 linger
        this.triggered.cancelAll(); // 用户先开口：取消尚未执行的机会，优先用户输入
      },
      onUserCommitted: () => {
        this.proactive.noteUserActivity();
        this.updateProactive();
      }
    });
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
      case 'capture': {
        const endReason = this.media.onCapture(message);
        if (!endReason) break;
        this.guard.reset();
        this.destroy(endReason, endReason === 'device_lost' ? { code: WS_CLOSE_CODES.DEVICE_LOST, reason: 'capture device lost' } : undefined);
        break;
      }
      case 'media_ready':
        this.handleMediaReady(message);
        break;
      case 'input_start':
        this.input.start(message.input_id, message.onset_pos);
        break;
      case 'voice':
        this.input.onVoice(message.input_id, message.voiced, message.pos);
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
    this.input.onAudio(pcm, range);
  }

  /** A11：模型提出挂断——立即回执；真正结束等应播内容收口后 linger，期间她开口则取消。 */
  requestHangup(lingerMs?: number): { accepted: boolean; state: string } {
    if (this.closed || this.closing) return { accepted: false, state: 'ended' };
    const linger = lingerMs ?? this.deps.config.hangupLingerMs ?? 15_000;
    this.hangup.request(linger);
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
      this.media.dispose();
      this.hangup.dispose();
      this.proactive.destroy();
      this.triggered.cancelAll();
      this.input.endForShutdown();
      this.deps.environment?.shutdown();
      this.own(this.output.shutdown().then(() => this.ledger.flushCommitted()));
      this.stateMachine.forceEnded();
      this.deps.sessionsRepo?.markEnded(this.deps.callId, Date.now(), reason === 'media_failed' || reason === 'backpressure_overflow' ? 'error' : 'ended');
      this.eventSource.ended(reason);
      this.log.info('call_ended', { reason });
      this.deps.onDestroyed?.(this);
      if (closeInfo) this.deps.close(closeInfo.code, closeInfo.reason);
    } finally {
      this.closing = false;
      this.closed = true;
    }
  }

  // -------------------------------------------------------------------------
  // 协议握手与接通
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
    const { vad } = this.deps.config.realtime;
    this.sendJson({
      t: 'ready',
      protocol: WS_PROTOCOL_VERSION,
      audio,
      capabilities: { server_handoff: true, segment_playback: true },
      vad: {
        confirm_ms: vad.confirmMs,
        short_burst_ms: vad.shortBurstMs,
        unvoiced_after_ms: vad.unvoicedAfterMs
      },
      handoff_degraded: this.deps.handoff.degraded
    });
    this.sendJson({ t: 'state', state: this.state });
  }

  private handleMediaReady(message: Extract<ClientWsMessage, { t: 'media_ready' }>): void {
    if (!this.media.markReady(message.capture_id, message.output, message.detail)) return;
    if (this.stateMachine.is('idle')) this.stateMachine.transition('active');
    this.sendJson({ t: 'state', state: 'active' });
    // 接通开场占用初始静默段的机会（没有宿主会话上下文的通话没有开场机会）；
    // 事件先入队即返回，开场话轮由宿主队列调度
    this.proactive.markOpeningConsumed();
    if (this.deps.conversationId) this.startTriggeredTurn('call_opening', `opp_open_${randomUUID().slice(0, 8)}`, this.media.connectedEventId);
    this.updateProactive();
  }

  // -------------------------------------------------------------------------
  // 用户回合
  // -------------------------------------------------------------------------

  private setMuted(muted: boolean, pos: number): void {
    if (this.muted === muted) return;
    this.muted = muted;
    if (muted) {
      // 静音同时作用于用户输入与环境采集：有话就按已说的交棒，没话就作废；解除静音从新边界开始，
      // 不补发静音期间的音频
      this.deps.environment?.setPaused(true);
      void this.input.finalizeNow().catch(() => undefined);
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

  /** 一条回复的输出终态已确定（正常收口、失败，或通话终结） */
  private onResponseSettled(plan: ResponsePlan): void {
    if (!this.triggered.isTriggered(plan.responseId)) {
      const metrics = this.ledger.settleResponse(plan);
      if (metrics) this.sendJson({ t: 'metrics', metrics });
    }
    this.triggered.forget(plan.responseId);
    this.updateProactive();
    this.maybeStartHangupLinger();
  }

  // -------------------------------------------------------------------------
  // 程序触发的通话话轮（开场机会 / 主动发言机会）：同一事件入口与输出队列
  // -------------------------------------------------------------------------

  private startTriggeredTurn(kind: CoreCallTrigger['kind'], opportunityId: string, eventId: string | null): void {
    if (this.closed || this.closing || this.muted) return;
    this.triggered.begin(kind, opportunityId, eventId, (turnId, trigger) => {
      const record = this.ledger.open(null);
      this.output.startResponse({ turnId, userText: '', trigger, metrics: record.metrics });
    });
  }

  private updateProactive(): void {
    this.proactive.update({
      callActive: this.stateMachine.is('active') && this.media.isOutputReady,
      userInputOpen: this.input.isOpen,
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
    const generation = this.hangup.cancel();
    if (generation === null) return;
    if (this.stateMachine.is('ending')) {
      this.stateMachine.transition('active');
      this.sendJson({ t: 'state', state: 'active' });
    }
    this.log.info('hangup_cancelled', { reason, generation });
  }

  /** 待应播内容真实收口后才进入 linger；用户硬挂断不经过这里 */
  private maybeStartHangupLinger(): void {
    if (this.closed) return;
    const settled = !this.input.isOpen && !this.output.hasUnsettledAudio;
    const started = this.hangup.startLingerIfSettled(settled, (generation) => {
      this.log.info('call_hangup_linger_elapsed', { generation });
      this.destroy('model_hangup', { code: 1000, reason: 'linger elapsed without new speech' });
    });
    if (started) this.sendJson({ t: 'notice', code: 'hangup_linger', message: `${Math.round(started.lingerMs / 1000)} 秒内不开口就挂断。` });
  }

  // -------------------------------------------------------------------------
  // 输出
  // -------------------------------------------------------------------------

  /** 环境观察（O 的正式结果的投递投影）→ 宿主上下文映射 */
  emitEnvironmentObservation(observation: CallEvent['observation']): void {
    this.eventSource.environment(observation);
  }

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
