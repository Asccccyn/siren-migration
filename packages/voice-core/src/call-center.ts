/**
 * CallCenter：实时通话的创建 / 鉴权 / 会话注册。
 * - POST /v1/calls 在这里发短生命周期 token，并冻结 conversation / voice profile / 热词（P0-5）
 * - WebSocket 握手只校验 callId + token，上下文一律从 reservation 恢复
 * - 会话注册表保证 close 后不残留任务、同 call_id 不允许双连接
 * - 通话事件（接通/结束）经全局唯一的 CallEventNotifier 送到宿主；没有并行的生命周期通知通道
 * - 活动通话数在这里维护（活动通话内不启动长时间占槽的声音设计/编码）
 */
import { randomUUID } from 'node:crypto';
import { ProviderError } from '@siren/contracts';
import { DEFAULT_LOCAL_EOU_URL, LocalAudioEndpointJudge } from './local-audio-endpoint.ts';
import type { CallTurnAudio, RealtimeVoiceProvider, StreamAsrProvider, TtsProvider } from '@siren/contracts';
import type { CoreBridge } from '@siren/core-bridge';
import type { CallSessionsRepository, CallTurnsRepository } from '@siren/storage';
import type { Logger } from '@siren/telemetry';
import { CallSession } from './call-session.ts';
import { CallTokenStore, type VerifiedCallToken } from './call-token.ts';
import type { CallEventNotifier } from './call-events.ts';
import type { SirenConfig } from './config.ts';
import { EnvironmentObserver, type EnvironmentAnalyzer } from './environment-observer.ts';
import type { SpeakerVerifier } from './oido-speaker-verifier.ts';
import { HandoffController, HttpSemanticEndpointJudge, RulesEndpointJudge, TimingOnlyEndpointJudge } from './handoff-controller.ts';
import type { FillerManager } from './filler-manager.ts';
import { CascadeRealtimeProvider } from './realtime-provider.ts';
import type { TtsScheduler } from './tts-scheduler.ts';
import type { VoiceProfileRegistry } from './voice-profile.ts';
import { assertTtsProfileCompatible } from './voice-profile.ts';

export interface CallCenterDeps {
  config: SirenConfig;
  logger: Logger;
  realtimeAsr: StreamAsrProvider;
  realtimeTts: TtsProvider;
  core: CoreBridge;
  /** TTS 统一调度（通话片段经它进入推理槽） */
  ttsScheduler: TtsScheduler;
  fillers: FillerManager;
  profiles: VoiceProfileRegistry;
  sessionsRepo?: CallSessionsRepository;
  turnsRepo?: CallTurnsRepository;
  /** 全局唯一的通话事件通知器（未装配事件存储时为空：不产生事件） */
  eventNotifier: CallEventNotifier | null;
  /** 宿主的机会取消入口（未配置宿主时为空） */
  cancelOpportunity?: (opportunityId: string) => Promise<boolean>;
  /** 环境观察的 O 分析入口（未启用/未配置 O 时为空） */
  environmentAnalyzer?: EnvironmentAnalyzer | null;
  /** 裁定 1：本地声纹核验入口（未启用/未配置 O 时为空） */
  speakerVerifier?: SpeakerVerifier | null;
  /** 协议②（2026-10-24）：用户原声资产化（透传 CallSession） */
  userAudio?: {
    assetsRepo: import('@siren/storage').VoiceAssetsRepository;
    store: { put(key: string, bytes: Buffer, contentType: string): Promise<unknown>; delete?(key: string): Promise<void> };
  };
  /** 元数据用：实际生效的 provider 名（写入 call_sessions） */
  asrName?: string;
  ttsName?: string;
}

export interface CreateCallResult {
  callId: string;
  wsUrl: string;
  token: string;
  expiresAt: string;
  /** 冻结绑定的会话上下文（客户端不可改写） */
  conversationId: string | null;
  voiceProfileId: string;
}

/** 建呼时可冻结的热词上限（只是识别提示；超过的不收） */
export const MAX_CALL_HOTWORDS = 16;
export const MAX_HOTWORD_CHARS = 16;

export function sanitizeHotwords(input: unknown): string[] | undefined {
  if (!Array.isArray(input)) return undefined;
  const out: string[] = [];
  for (const item of input) {
    if (typeof item !== 'string') continue;
    const word = item.trim();
    if (!word || word.length > MAX_HOTWORD_CHARS) continue;
    if (out.includes(word)) continue;
    if (out.length >= MAX_CALL_HOTWORDS) break;
    out.push(word);
  }
  return out.length > 0 ? out : undefined;
}

/** 装配唯一交棒控制器。配置选路与实际模型就绪分别检查。 */
export function buildHandoffController(realtime: SirenConfig['realtime']): HandoffController {
  const judge = realtime.handoff.judge === 'local'
    ? new LocalAudioEndpointJudge(realtime.handoff.endpointUrl ?? DEFAULT_LOCAL_EOU_URL, realtime.handoff.endpointTimeoutMs ?? 400)
    : realtime.handoff.judge === 'none'
    ? new TimingOnlyEndpointJudge()
    : realtime.handoff.judge === 'http' && realtime.handoff.endpointUrl
      ? new HttpSemanticEndpointJudge({
          url: realtime.handoff.endpointUrl,
          mode: realtime.handoff.endpointMode,
          model: realtime.handoff.endpointModel,
          token: realtime.handoff.endpointToken,
          timeoutMs: realtime.handoff.endpointTimeoutMs,
          completeThreshold: realtime.handoff.eouCompleteThreshold,
          incompleteThreshold: realtime.handoff.eouIncompleteThreshold
        })
      : new RulesEndpointJudge();
  return new HandoffController(judge, {
    completeSilenceMs: realtime.handoff.completeSilenceMs,
    uncertainSilenceMs: realtime.handoff.uncertainSilenceMs,
    emptyCancelMs: realtime.handoff.emptyCancelMs,
    timingOnly: realtime.handoff.judge === 'none'
  });
}

export class CallCenter {
  private readonly tokens: CallTokenStore;
  private readonly sessions = new Map<string, CallSession>();
  private readonly retiring = new Map<string, Promise<void>>();
  private stopping = false;
  /** P1-1：会话装配的唯一 Realtime Provider 出口（当前为 cascade 组合） */
  readonly voice: RealtimeVoiceProvider;

  constructor(private readonly deps: CallCenterDeps) {
    // token 到期（周期清扫或握手时发现过期）= 预留结束：与取消预留同一条路，由正本写权威 ended
    this.tokens = new CallTokenStore(deps.config.callTokenTtlS, (callId) => {
      try {
        this.terminateReservation(callId);
        return true;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code ?? 'UNKNOWN';
        this.deps.logger.warn('call_reservation_expiry_failed', { call_id: callId, code });
        return false;
      }
    });
    this.voice = new CascadeRealtimeProvider({
      name: `cascade(${deps.asrName ?? 'asr'}+${deps.ttsName ?? 'tts'})`,
      asr: deps.realtimeAsr,
      tts: deps.realtimeTts
    });
    // 审计修复（P2）：进程启动瞬间不可能有活跃通话，
    // 残留的 active 行（创建了 call 但从未连 WS / 上次进程崩溃）统一收尾
    const cleaned = deps.sessionsRepo?.endAllActive(Date.now()) ?? 0;
    if (cleaned > 0) {
      deps.logger.info('call_sessions_stale_cleaned', { rows: cleaned });
    }
    deps.ttsScheduler.setActiveCalls([]);
  }

  get activeCount(): number {
    return this.sessions.size;
  }

  async createCall(params: { conversationId?: string; voiceProfileId?: string; hotwords?: string[] }): Promise<CreateCallResult> {
    if (this.stopping) throw new Error('call_service_stopping');
    if (this.deps.asrName === 'disabled') {
      throw new ProviderError('provider_unavailable', 'disabled', '语音识别已暂停。');
    }
    // S1011-025：全局并发通话上限——实时 ASR/TTS 是计费资源，超限拒绝新通话
    if (this.sessions.size >= this.deps.config.maxConcurrentCalls) {
      throw new Error('call_capacity_reached');
    }
    const callId = randomUUID();
    const fallback = this.deps.profiles.defaultProfileId() ?? 'main';
    const profile = this.deps.profiles.get(params.voiceProfileId ?? undefined, fallback);
    assertTtsProfileCompatible(profile, this.deps.ttsName);
    const conversationId = params.conversationId ?? null;
    // 上下文在签发时刻冻结：token 属于哪个 conversation / profile 由服务端唯一决定
    const { token, expiresAt } = this.tokens.issue(callId, conversationId, profile.id, params.hotwords, params.voiceProfileId === undefined);
    this.deps.sessionsRepo?.insert({
      id: callId,
      conversation_id: conversationId,
      voice_profile: profile.id,
      started_at: null,
      ended_at: null,
      status: 'active',
      asr_provider: this.deps.asrName ?? null,
      tts_provider: this.deps.ttsName ?? null,
      created_at: Date.now()
    });
    const wsBase = this.deps.config.publicUrl.replace(/^http/, 'ws');
    this.deps.logger.info('call_created', { call_id: callId, voice_profile: profile.id });
    return {
      callId,
      wsUrl: `${wsBase}/ws/call/${callId}`,
      token,
      expiresAt,
      conversationId,
      voiceProfileId: profile.id
    };
  }

  /** 握手校验：成功返回冻结的上下文 reservation，失败返回 null（调用方关 4001） */
  verifyToken(callId: string, token: string): VerifiedCallToken | null {
    const result = this.tokens.verify(callId, token);
    if (!result.ok) return null;
    return {
      callId: result.payload.callId,
      conversationId: result.payload.conversationId,
      voiceProfileId: result.payload.voiceProfileId,
      ...(result.payload.followDefaultVoice ? { followDefaultVoice: true } : {}),
      ...(result.payload.hotwords ? { hotwords: result.payload.hotwords } : {}),
      expiresAt: new Date(result.payload.expiresAtMs).toISOString()
    };
  }

  /** WS 握手成功后装配会话；同 call_id 已有活跃会话时返回 null（调用方关闭 4002） */
  createSession(params: {
    callId: string;
    /** verifyToken 返回的冻结上下文；conversationId / voiceProfileId 以此为准 */
    reservation: Omit<VerifiedCallToken, 'callId' | 'expiresAt'>;
    send: (data: string, binary?: Buffer) => void;
    bufferedAmount: () => number;
    close: (code: number, reason: string) => void;
  }): CallSession | null {
    if (this.stopping) return null;
    if (this.sessions.has(params.callId)) return null;
    // Tokens are reservations, not resource permits. Enforce capacity at the
    // synchronous registration point so pre-issued tokens cannot bypass it.
    if (this.sessions.size >= this.deps.config.maxConcurrentCalls) {
      throw new Error('call_capacity_reached');
    }
    const fallback = this.deps.profiles.defaultProfileId() ?? 'main';
    const baseProfile = this.deps.profiles.get(params.reservation.voiceProfileId, fallback);
    assertTtsProfileCompatible(baseProfile, this.deps.ttsName);
    // 显式指定的档案固定到挂断，默认音色按回复冻结。
    const profile = { ...baseProfile, voiceId: this.deps.profiles.resolveVoiceId(baseProfile) };
    const { realtime } = this.deps.config;
    const session = new CallSession({
      config: this.deps.config,
      logger: this.deps.logger,
      callId: params.callId,
      conversationId: params.reservation.conversationId,
      profile,
      replyProfile: () => {
        if (!params.reservation.followDefaultVoice) return profile;
        const selected = this.deps.profiles.get(undefined, this.deps.profiles.defaultProfileId() ?? 'main');
        if (selected.provider !== profile.provider) return profile;
        return { ...selected, voiceId: this.deps.profiles.resolveVoiceId(selected) };
      },
      voice: this.voice,
      core: this.deps.core,
      synthesize: (callId, signal, run) => this.deps.ttsScheduler.run({ source: 'call_segment', callId }, signal, run),
      fillers: this.deps.fillers,
      handoff: buildHandoffController(realtime),
      ...(params.reservation.hotwords ? { hotwords: params.reservation.hotwords } : {}),
      turnsRepo: this.deps.turnsRepo,
      sessionsRepo: this.deps.sessionsRepo,
      events: this.deps.eventNotifier,
      ...(this.deps.environmentAnalyzer && realtime.environment.enabled
        ? {
            environment: new EnvironmentObserver({
              callId: params.callId,
              conversationId: params.reservation.conversationId,
              sampleRate: this.voice.inputSampleRate,
              params: { windowS: realtime.environment.windowS, maxWindowS: realtime.environment.maxWindowS, ttlS: realtime.environment.ttlS },
              logger: this.deps.logger,
              analyze: this.deps.environmentAnalyzer
            })
          }
        : {}),
      ...(this.deps.speakerVerifier ? { speakerVerifier: this.deps.speakerVerifier } : {}),
      ...(this.deps.cancelOpportunity ? { cancelOpportunity: this.deps.cancelOpportunity } : {}),
      userAudio: this.deps.userAudio,
      send: params.send,
      bufferedAmount: params.bufferedAmount,
      close: params.close,
      onDestroyed: (destroyed) => {
        this.sessions.delete(destroyed.callId);
        this.tokens.revokeByCall(destroyed.callId);
        this.deps.ttsScheduler.setActiveCalls(this.sessions.keys());
        const settled = destroyed.settled();
        this.retiring.set(destroyed.callId, settled);
        void settled.then(() => this.retiring.delete(destroyed.callId));
      }
    });
    this.sessions.set(params.callId, session);
    this.deps.ttsScheduler.setActiveCalls(this.sessions.keys());
    return session;
  }

  getSession(callId: string): CallSession | undefined {
    return this.sessions.get(callId);
  }

  /**
   * 用户挂断（硬终结）：宿主转来的挂断命令立即收口该通电话及其在途任务，幂等。
   * 与模型主动结束（requestHangup：应播内容收口→linger）不同，这里不等任何播放。
   */
  hangup(callId: string, reason = 'user_hangup'): 'ended' | 'not_found' {
    const session = this.sessions.get(callId);
    if (session) {
      session.destroy(reason, { code: 1000, reason: 'user hangup' });
      return 'ended';
    }
    if (this.retiring.has(callId)) return 'ended'; // 收尾中：重复挂断幂等
    // 已结束的通话由持久终态回答：重复挂断仍是"已结束"，不是"不存在"
    const row = this.deps.sessionsRepo?.findById(callId);
    if (row && row.status !== 'active') return 'ended';
    return this.terminateReservation(callId, reason) === 'not_found' ? 'not_found' : 'ended';
  }

  /** P3（四仓审计 20261106，V03）：结束预留——准备期挂断（已建 call 但尚未连 WS、无 CallSession，
   *  只有 token 预留与 active 行）与 token 到期都由正本承接：撤握手资格、写权威 ended。
   *  迟到握手因 token 已撤被拒（4001），不复活已终止的预约。已建会话的结束走 CallSession。 */
  terminateReservation(callId: string, reason = 'reservation_terminated'): 'terminated' | 'session_active' | 'not_found' {
    if (this.sessions.has(callId)) return 'session_active';
    const row = this.deps.sessionsRepo?.findById(callId);
    if (!row || row.status !== 'active') return 'not_found';
    this.deps.sessionsRepo?.markEnded(callId, Date.now(), 'ended');
    this.tokens.revokeByCall(callId);
    this.deps.logger.info('call_reservation_terminated', { call_id: callId, reason });
    // 从未连接的预留结束不是"真实通话结束"：宿主按 had_session=false 只收口投影
    if (row.conversation_id) {
      this.deps.eventNotifier?.emit({
        type: 'ended',
        call_id: row.id,
        conversation_id: row.conversation_id,
        at: new Date().toISOString(),
        state_version: 2,
        initiator: reason === 'user_hangup' ? 'user' : 'server',
        reason,
        had_session: row.started_at != null
      });
    }
    return 'terminated';
  }

  /** JV-04（联合审计 2026-10-26）：会话事实查询——est 对账用（只读）。
   *  Siren 是通话生死正本：db_status 来自 call_sessions 持久行（destroy/断线/
   *  重启 endAllActive 都收敛为 ended），session_active 表示 WS 会话仍在。
   *  只报事实，不替 est 判定"预约是否值得保留"。 */
  describeCall(callId: string): { call_id: string; db_status: 'active' | 'ended' | 'unknown'; session_active: boolean; audio_finalized: boolean; ended_at: number | null; started_at: number | null } | null {
    const row = this.deps.sessionsRepo?.findById(callId);
    const ended = row?.status === 'ended' || row?.status === 'error';
    const sessionActive = this.sessions.has(callId);
    return {
      call_id: callId,
      db_status: row ? (ended ? 'ended' : 'active') : 'unknown',
      session_active: sessionActive,
      // started_at=WS 会话真实建立的持久事实（createSession 时 markStarted 写入；建呼预留为 null）
      started_at: row?.started_at ?? null,
      // WS 关闭会先记 ended；取消回收和音频保存仍由现有 settled 工作持有。
      audio_finalized: ended && !sessionActive && !this.retiring.has(callId),
      ended_at: row?.ended_at ?? null
    };
  }

  /** R2-02（复审二）：按 call 交付留档音频清单（服务间只读；双方）。 */
  listTurnAudio(callId: string): CallTurnAudio[] {
    return this.deps.turnsRepo?.listAudioByCall(callId) ?? [];
  }

  async shutdown(): Promise<void> {
    this.stopping = true;
    this.destroyAll();
    await Promise.all(this.retiring.values());
  }

  /** 服务关停：终止全部通话（规范第 47 节第 25 条） */
  destroyAll(reason = 'server_shutdown'): void {
    for (const session of [...this.sessions.values()]) {
      session.destroy(reason);
    }
    this.sessions.clear();
    this.deps.ttsScheduler.setActiveCalls([]);
  }
}
