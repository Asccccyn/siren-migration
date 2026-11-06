/**
 * CallCenter：实时通话的创建 / 鉴权 / 会话注册。
 * - POST /v1/calls 在这里发短生命周期 token，并冻结 conversation / voice profile（P0-5）
 * - WebSocket 握手只校验 callId + token，上下文一律从 reservation 恢复
 * - 会话注册表保证 close 后不残留任务、同 call_id 不允许双连接
 */
import { randomUUID } from 'node:crypto';
import type { AsrProvider, CallTurnAudio, RealtimeVoiceProvider, TtsProvider } from '@siren/contracts';
import type { CoreBridge } from '@siren/core-bridge';
import type { CallSessionsRepository, CallTurnsRepository } from '@siren/storage';
import type { Logger } from '@siren/telemetry';
import { CallSession } from './call-session.ts';
import { CallTokenStore, type VerifiedCallToken } from './call-token.ts';
import type { SirenConfig } from './config.ts';
import type { FillerManager } from './filler-manager.ts';
import { CascadeRealtimeProvider } from './realtime-provider.ts';
import type { VoiceProfileRegistry } from './voice-profile.ts';
import { assertTtsProfileCompatible } from './voice-profile.ts';

export interface CallCenterDeps {
  config: SirenConfig;
  logger: Logger;
  realtimeAsr: AsrProvider;
  realtimeTts: TtsProvider;
  core: CoreBridge;
  fillers: FillerManager;
  profiles: VoiceProfileRegistry;
  sessionsRepo?: CallSessionsRepository;
  turnsRepo?: CallTurnsRepository;
  /** 协议②（2026-10-24）：用户原声资产化（透传 CallSession） */
  userAudio?: {
    assetsRepo: import('@siren/storage').VoiceAssetsRepository;
    store: { put(key: string, bytes: Buffer, contentType: string): Promise<unknown>; delete?(key: string): Promise<void> };
  };
  /** 元数据用：实际生效的 provider 名（写入 call_sessions） */
  asrName?: string;
  ttsName?: string;
  /** F-04（跨仓预审 2026-10-25）：est 通话策略投影的生命周期回调——会话注册/
   *  结束时通知宿主（POST/DELETE /v1/calls，幂等）。fire-and-forget：通知失败
   *  不影响 Siren 自身会话生死（Siren 是通话正本，est 只是策略投影消费方）。
   *  复用 core 桥同源配置（同 peer 同凭据），不新增第二套地址/密钥。
   *  RV02（复审 20261106）：end 携带 hadSession——该 call 是否真实建立过 WS 会话的
   *  正本事实（onDestroyed=true；预留终止=call_sessions.started_at）。宿主以此判定
   *  是否产生"真实通话结束"事实，不得再把任何 end 通知当真实会话证据。 */
  callLifecycle?: {
    register(callId: string, conversationId: string | null): void;
    end(callId: string, conversationId: string | null, hadSession: boolean): void;
  };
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

export class CallCenter {
  private readonly tokens: CallTokenStore;
  private readonly sessions = new Map<string, CallSession>();
  private readonly retiring = new Map<string, Promise<void>>();
  private stopping = false;
  /** P1-1：会话装配的唯一 Realtime Provider 出口（当前为 cascade 组合） */
  readonly voice: RealtimeVoiceProvider;

  constructor(private readonly deps: CallCenterDeps) {
    this.tokens = new CallTokenStore(deps.config.callTokenTtlS);
    this.voice = new CascadeRealtimeProvider({
      name: `cascade(${deps.asrName ?? 'asr'}+${deps.ttsName ?? 'tts'})`,
      asr: deps.realtimeAsr,
      tts: deps.realtimeTts
    });
    // 审计修复（P2）：进程启动瞬间不可能有活跃通话，
    // 残留的 active 行（创建了 call 但从未连 WS / 上次进程崩溃）统一收尾
    const cleaned = this.deps.sessionsRepo?.endAllActive(Date.now()) ?? 0;
    if (cleaned > 0) {
      deps.logger.info('call_sessions_stale_cleaned', { rows: cleaned });
    }
  }

  get activeCount(): number {
    return this.sessions.size;
  }

  async createCall(params: { conversationId?: string; voiceProfileId?: string }): Promise<CreateCallResult> {
    if (this.stopping) throw new Error('call_service_stopping');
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
    const { token, expiresAt } = this.tokens.issue(callId, conversationId, profile.id);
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
    const profile = { ...baseProfile, voiceId: this.deps.profiles.resolveVoiceId(baseProfile) };
    const session = new CallSession({
      config: this.deps.config,
      logger: this.deps.logger,
      callId: params.callId,
      conversationId: params.reservation.conversationId,
      profile,
      voice: this.voice,
      core: this.deps.core,
      fillers: this.deps.fillers,
      turnsRepo: this.deps.turnsRepo,
      sessionsRepo: this.deps.sessionsRepo,
      userAudio: this.deps.userAudio,
      send: params.send,
      bufferedAmount: params.bufferedAmount,
      close: params.close,
      onDestroyed: (s) => {
        this.sessions.delete(s.callId);
        this.tokens.revokeByCall(s.callId);
        const settled = s.settled();
        this.retiring.set(s.callId, settled);
        void settled.then(() => this.retiring.delete(s.callId));
        this.deps.callLifecycle?.end(s.callId, s.conversationId, true);
      }
    });
    this.sessions.set(params.callId, session);
    this.deps.callLifecycle?.register(params.callId, params.reservation.conversationId);
    return session;
  }

  getSession(callId: string): CallSession | undefined {
    return this.sessions.get(callId);
  }

  /** P3（四仓审计 20261106，V03）：终止预留——准备期挂断（已建 call 但尚未连 WS、
   *  无 CallSession，只有 token 预留与 active 行）也由正本承接：撤握手资格、写
   *  权威 ended、通知宿主生命周期。迟到握手因 token 已撤被拒（4001），不复活已
   *  终止的预约。已建会话的挂断语义不变（柔性 drain/linger 归 CallSession.requestHangup）。
   *  RV02（复审 20261106）：通知携带 hadSession（=started_at 持久事实）——从未连接的
   *  预留取消不冒充真实通话结束。 */
  terminateReservation(callId: string): 'terminated' | 'session_active' | 'not_found' {
    if (this.sessions.has(callId)) return 'session_active';
    const row = this.deps.sessionsRepo?.findById(callId);
    if (!row || row.status !== 'active') return 'not_found';
    this.tokens.revokeByCall(callId);
    this.deps.sessionsRepo?.markEnded(callId, Date.now(), 'ended');
    this.deps.callLifecycle?.end(callId, row.conversation_id ?? null, row.started_at != null);
    this.deps.logger.info('call_reservation_terminated', { call_id: callId });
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
      // 生命周期重构（复核 20261104 R3）：started_at=WS 会话真实建立的持久事实
      // （createSession 时 markStarted 写入；建呼预留为 null）。est 不再用
      // "是否收到 register 通知"猜测"是否建立过通话"——直接查询本权威事实。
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
  }
}
