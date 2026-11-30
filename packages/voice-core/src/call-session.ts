/**
 * CallSession（协议 v3）：实时通话的协议入口与各状态维度的协调者。
 *
 * 这里不再用 listening/speaking 一个枚举推导所有资源；各状态维度各有自己的模块：
 * - CaptureGuard：采集保护（已采到的声音先保住）
 * - MediaReadiness：采集实例登记、接通事实、就绪超时
 * - InputTurn + HandoffController + InputCoordinator：用户回合与唯一交棒判定，从起声到派发
 * - OutputEngine（含 SegmentSynthesizer / PlaybackReceipts / FillerGate）：
 *   模型流读取、输出计划、合成调度、播放投影、等待音
 * - CallTurnLedger：话轮落库与音频留档
 * - ProactiveTurns：接通开场与通话内主动发言机会
 * - SoftHangup：模型主动结束的意图、代次与 linger 计时
 * - CallEventSource + CallEventNotifier：通话事件（接通/结束/拒接/未接）到宿主
 * - EnvironmentObserver：环境观察的来源窗口与生命周期
 * - CallDownlink：发帧出口、WS 背压保护、在途工作登记
 * 本类只做：消息分发、维度间的协调、生命周期收口。
 */
import type {
  CallEvent,
  ClientWsCapabilities,
  ClientWsMessage,
  ModelExecState,
  RealtimeVoiceProvider,
  VoiceProfile,
  WsAudioContract
} from '@siren/contracts';
import { WS_PROTOCOL_VERSION, WS_CLOSE_CODES } from '@siren/contracts';
import type { CoreBridge } from '@siren/core-bridge';
import type { CallSessionsRepository, CallTurnsRepository } from '@siren/storage';
import type { Logger } from '@siren/telemetry';
import type { SirenConfig } from './config.ts';
import { CallStateMachine } from './call-state-machine.ts';
import { CallDownlink } from './call-downlink.ts';
import { CallEventNotifier } from './call-events.ts';
import { CallEventSource } from './call-event-source.ts';
import { CallTurnLedger, type CallUserAudioDeps } from './call-turn-ledger.ts';
import { CaptureGuard } from './capture-guard.ts';
import { EnvironmentObserver } from './environment-observer.ts';
import type { HandoffController } from './handoff-controller.ts';
import { InputCoordinator } from './input-coordinator.ts';
import type { SpeakerVerifier } from './oido-speaker-verifier.ts';
import { MediaReadiness } from './media-readiness.ts';
import { OutputEngine } from './output-engine.ts';
import type { ResponsePlan } from './output-plan.ts';
import { ProactiveTurns } from './proactive-turns.ts';
import { SoftHangup } from './soft-hangup.ts';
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
  /** 裁定 1：可选本地声纹核验（经 oído 区分本人发言与旁边人声） */
  speakerVerifier?: SpeakerVerifier | null;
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
  private readonly downlink: CallDownlink;
  private readonly eventSource: CallEventSource;
  private readonly ledger: CallTurnLedger;
  private readonly guard: CaptureGuard;
  private readonly media: MediaReadiness;
  private readonly output: OutputEngine;
  private readonly input: InputCoordinator;
  private readonly proactive: ProactiveTurns;
  private readonly hangup = new SoftHangup();
  private muted = false;
  private closing = false;
  private closed = false;
  /** D16：输出端受阻（output='blocked'）时暂存待发开场的接通事件 ID，待输出可用且发言权允许后再开场 */
  private pendingOpeningEventId: string | null = null;

  constructor(private readonly deps: CallSessionDeps) {
    this.log = deps.logger.child({ call_id: deps.callId, conversation_id: deps.conversationId });
    this.stateMachine = new CallStateMachine((from, to, at) => {
      this.log.info('call_state', { from, to, at });
    });
    this.downlink = new CallDownlink(this.log, {
      send: deps.send,
      bufferedAmount: deps.bufferedAmount,
      maxBufferedBytes: deps.config.ws.maxBufferedBytes,
      isEnded: () => this.closed,
      isClosing: () => this.closed || this.closing,
      onBackpressureOverflow: () => this.destroy('backpressure_overflow', { code: WS_CLOSE_CODES.BACKPRESSURE_OVERFLOW, reason: 'backpressure overflow' })
    });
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
      track: (work) => this.downlink.own(work)
    });
    this.guard = new CaptureGuard(deps.voice.inputSampleRate, deps.config.realtime.capturePreRollMs);
    this.media = new MediaReadiness({
      guard: this.guard,
      events: this.eventSource,
      timeoutMs: deps.config.mediaReadyTimeoutMs,
      sendJson: (message) => this.downlink.sendJson(message),
      log: this.log,
      onTimeout: () => this.destroy('media_failed', { code: 1000, reason: 'media not ready' })
    });
    this.output = this.buildOutputEngine();
    this.input = this.buildInputCoordinator();
    this.proactive = new ProactiveTurns({
      idleMs: deps.config.realtime.proactiveIdleMs,
      log: this.log,
      ledger: this.ledger,
      canStart: () => !this.closed && !this.closing && !this.muted && this.media.isOutputReady && !this.input.isOpen,
      start: (turnId, trigger, metrics) => {
        this.output.startResponse({ turnId, userText: '', trigger, metrics });
      },
      ...(deps.cancelOpportunity ? { cancelOpportunity: deps.cancelOpportunity } : {})
    });
    void deps.fillers.preload();
    deps.sessionsRepo?.markStarted(deps.callId, Date.now());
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

  /** 等在途工作（存盘、合成退出）真正结束 */
  settled(): Promise<void> {
    return this.downlink.settled();
  }

  // -------------------------------------------------------------------------
  // 装配：把各维度接到一起
  // -------------------------------------------------------------------------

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
        sendJson: (message) => this.downlink.sendJson(message),
        sendPcm: (header, audio) => this.downlink.sendPcm(header, audio),
        userInputOpen: () => this.input.isOpen,
        onModelState: (state, responseId) => this.onModelState(state, responseId),
        onQueueMaybeEmpty: () => this.onOutputMaybeEmpty(),
        onResponseSynthesized: (plan) => {
          // 回复音频是生成侧事实：合成收口即留档，不等客户端的播放回执；留档后释放该回复的临时 PCM 缓冲
          this.ledger.archiveReply(plan, this.output.replyFrames, () => this.output.evictReplyFrames(plan));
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
      floorMode: realtime.floorMode,
      sendJson: (message) => this.downlink.sendJson(message),
      isEnded: () => this.closed || this.closing,
      track: (work) => this.downlink.own(work),
      output: {
        hasUnsettledAudio: () => this.output.hasUnsettledAudio,
        lastAssistantText: () => this.output.lastAssistantText,
        interruptedTarget: () => this.output.interruptedTarget(),
        discardResponse: (responseId, reason) => this.output.discardResponse(responseId, reason),
        startResponse: (params) => this.output.startResponse(params)
      },
      onStateChanged: () => {
        this.updateProactive();
        this.maybeStartHangupLinger();
      },
      onSpeechStarted: () => {
        this.pendingOpeningEventId = null;
        this.cancelHangup('new_input'); // 她又开口了：取消模型挂断的 linger
        this.proactive.speechStarted(); // 用户先开口：取消尚未执行的机会，优先用户输入
      },
      onUserCommitted: () => {
        this.pendingOpeningEventId = null;
        this.proactive.noteUserActivity();
        this.updateProactive();
      },
      ...(deps.speakerVerifier
        ? {
            verifySpeaker: deps.speakerVerifier,
            // D10：绝不再凭声纹拒绝捏造假 analysis_id / epoch version 的 EnvironmentObservation；
            // 仅通知真实 EnvironmentObserver 提前把当前真实窗口提交给 O 做完整分析与污染计算。
            onBystanderDetected: () => {
              this.deps.environment?.triggerEarly('bystander_detected');
            }
          }
        : {})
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
        if (message.event === 'started') {
          if (this.guard.hasCapture && this.guard.currentCaptureId !== message.capture_id) {
            // 更换采集实例（位置归零）：先隔离旧输入回合与环境窗口，防止单调位置冲突
            this.input.onCaptureRestarted();
          }
          this.deps.environment?.setCaptureId(message.capture_id);
        }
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
        if (this.muted) break;
        this.input.start(message.input_id, message.onset_pos);
        break;
      case 'voice':
        this.input.onVoice(message.input_id, message.voiced, message.pos);
        break;
      case 'mute':
        this.setMuted(message.muted, message.pos);
        break;
      case 'playback':
        this.output.onPlaybackState(message.state);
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
        this.downlink.sendJson({ t: 'pong' });
        break;
    }
  }

  /** 上行二进制帧：通话期间持续到达（char播放期间也到达）；静音期间忽略在途残帧 */
  handleBinary(pcm: Buffer): void {
    if (this.closed || this.closing || this.muted || !this.guard.hasCapture) return;
    const range = this.guard.append(pcm);
    this.deps.environment?.onAudio(pcm, range);
    this.input.onAudio(pcm, range);
  }

  // -------------------------------------------------------------------------
  // 生命周期
  // -------------------------------------------------------------------------

  /** A11：模型提出挂断——立即回执；真正结束等应播内容收口后 linger，期间她开口则取消。 */
  requestHangup(lingerMs?: number): { accepted: boolean; state: string } {
    if (this.closed || this.closing) return { accepted: false, state: 'ended' };
    const linger = lingerMs ?? this.deps.config.hangupLingerMs ?? 15_000;
    this.hangup.request(linger);
    this.downlink.sendJson({ t: 'notice', code: 'hangup_pending', message: `他想挂电话了：等这段说完（约 ${Math.round(linger / 1000)} 秒内不开口就结束），你要是想再说就开口。` });
    this.log.info('hangup_requested', { linger_ms: linger, state: this.state });
    if (this.stateMachine.is('active')) {
      this.stateMachine.transition('ending');
      this.downlink.sendJson({ t: 'state', state: 'ending' });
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
      this.input.endForShutdown();
      this.deps.environment?.shutdown();
      if (this.deps.environment) {
        this.downlink.own(this.deps.environment.settled());
      }
      this.downlink.own(this.output.shutdown().then(() => this.ledger.flushCommitted()));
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

  private handleReady(clientProtocol: number | undefined, capabilities: Partial<ClientWsCapabilities> | undefined): void {
    const missingCaps = capabilities !== undefined && (capabilities.continuous_capture === false || capabilities.playback_cursor === false);
    if (clientProtocol !== WS_PROTOCOL_VERSION || missingCaps) {
      // 旧客户端或缺少必需能力按旧取消语义接入会破坏续播链：明确拒绝并要求刷新，不悄悄放行
      this.log.warn('ws_protocol_version_mismatch', { client_protocol: clientProtocol ?? null, server_protocol: WS_PROTOCOL_VERSION, missing_caps: missingCaps });
      this.downlink.sendJson({ t: 'error', code: 'unsupported_protocol', message: `client protocol ${clientProtocol ?? 'unknown'} is not supported; refresh the page` });
      this.deps.close(WS_CLOSE_CODES.UNSUPPORTED_PROTOCOL, 'unsupported client protocol');
      return;
    }
    const audio: WsAudioContract = {
      input_rate: this.deps.voice.inputSampleRate,
      output_rate: this.deps.voice.outputSampleRate,
      format: 'pcm16'
    };
    const { vad } = this.deps.config.realtime;
    this.downlink.sendJson({
      t: 'ready',
      protocol: WS_PROTOCOL_VERSION,
      audio,
      capabilities: { server_handoff: true, segment_playback: true, server_floor_control: true },
      vad: {
        confirm_ms: vad.confirmMs,
        short_burst_ms: vad.shortBurstMs,
        unvoiced_after_ms: vad.unvoicedAfterMs
      },
      handoff_degraded: this.deps.handoff.degraded,
      playback_no_progress_ms: this.deps.config.realtime.playbackNoProgressMs,
      ...(this.deps.config.realtime.floorMode === 'duck' ? { floor_mode: 'duck' as const } : {})
    });
    this.downlink.sendJson({ t: 'state', state: this.state });
  }

  private handleMediaReady(message: Extract<ClientWsMessage, { t: 'media_ready' }>): void {
    const status = this.media.markReady(message.capture_id, message.output, message.detail);
    if (status === 'invalid') return;
    if (status === 'confirmed') {
      if (this.stateMachine.is('idle')) this.stateMachine.transition('active');
      this.downlink.sendJson({ t: 'state', state: 'active' });
      // D16：输出端真正就绪且当前发言权允许时才发起有声开场；若浏览器报告 output=blocked，
      // 仅保留接通事实，待后续输出解锁（media_ready output=ready）且她尚未先开口时再开场。
      if (this.deps.conversationId) {
        if (this.media.isOutputReady && !this.input.isOpen && !this.muted) {
          this.proactive.openCall(this.media.connectedEventId);
        } else {
          this.pendingOpeningEventId = this.media.connectedEventId;
        }
      }
    } else if (status === 'updated' && this.media.isOutputReady && this.pendingOpeningEventId !== null) {
      const eventId = this.pendingOpeningEventId;
      this.pendingOpeningEventId = null;
      if (this.deps.conversationId && !this.input.isOpen && !this.muted && !this.output.hasUnsettledAudio && this.stateMachine.is('active')) {
        this.proactive.openCall(eventId);
      }
    }
    this.updateProactive();
  }

  // -------------------------------------------------------------------------
  // 维度间的协调
  // -------------------------------------------------------------------------

  private setMuted(muted: boolean, pos: number): void {
    if (this.muted === muted) return;
    this.muted = muted;
    if (muted) {
      // 主动静音停止用户及环境采集。截止位置前的本人发言收齐后提交，明确要求等待时保留回合。
      // 解除静音从新边界开始，不补发静音期间的音频
      this.deps.environment?.setPaused(true);
      void this.input.finalizeNow({ respectExplicitWait: true, cutoffPos: pos }).catch(() => undefined);
    } else {
      // 客户端采样位置在静音期间继续前进：记为缺口并按客户端位置重新对齐
      if (pos > this.guard.position) this.guard.markGap(pos);
      this.deps.environment?.setPaused(false);
    }
    this.updateProactive();
  }

  private onModelState(state: ModelExecState, responseId?: string): void {
    this.downlink.sendJson({ t: 'model_state', state, ...(responseId ? { response_id: responseId } : {}) });
    this.updateProactive();
    if (state === 'idle') this.maybeStartHangupLinger();
  }

  private onOutputMaybeEmpty(): void {
    this.updateProactive();
    this.maybeStartHangupLinger();
  }

  /** 一条回复的输出终态已确定（正常收口、失败，或通话终结）：对应的话轮在此落库 */
  private onResponseSettled(plan: ResponsePlan): void {
    if (!this.proactive.responseSettled(plan)) {
      const metrics = this.ledger.settleResponse(plan);
      if (metrics) this.downlink.sendJson({ t: 'metrics', metrics });
    }
    this.updateProactive();
    this.maybeStartHangupLinger();
  }

  /** 主动发言门禁的六个条件全部来自各维度的当前状态；任何一维变化都在这里重算 */
  private updateProactive(): void {
    this.proactive.refresh({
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
      this.downlink.sendJson({ t: 'state', state: 'active' });
    }
    this.log.info('hangup_cancelled', { reason, generation });
  }

  /** 待应播内容与模型流全部真实收口后才进入 linger，且到期瞬间再次重评（R06）；用户硬挂断不经过这里 */
  private maybeStartHangupLinger(): void {
    if (this.closed || this.closing) return;
    const isSettledNow = (): boolean => !this.closed && !this.closing && !this.input.isOpen && !this.hasUnsettledWork;
    const started = this.hangup.startLingerIfSettled(
      isSettledNow(),
      (generation) => {
        if (!isSettledNow()) return;
        this.log.info('call_hangup_linger_elapsed', { generation });
        this.destroy('model_hangup', { code: 1000, reason: 'linger elapsed without new speech' });
      },
      isSettledNow
    );
    if (started) this.downlink.sendJson({ t: 'notice', code: 'hangup_linger', message: `${Math.round(started.lingerMs / 1000)} 秒内不开口就挂断。` });
  }

  // -------------------------------------------------------------------------
  // 环境观察
  // -------------------------------------------------------------------------

  /** 环境观察（O 的正式结果的投递投影）→ 宿主上下文映射 */
  emitEnvironmentObservation(observation: CallEvent['observation']): void {
    this.eventSource.environment(observation);
  }
}
