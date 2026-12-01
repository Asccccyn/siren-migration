/**
 * Fastify 应用装配（buildApp 可注入依赖，供测试复用）。
 * 单进程统一挂载：REST / MCP / WebSocket / Health / Web（规范第 3 节）。
 */
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import fastifyCors from '@fastify/cors';
import fastifyMultipart from '@fastify/multipart';
import fastifyStatic from '@fastify/static';
import fastifyWebsocket from '@fastify/websocket';
import Fastify, { type FastifyInstance } from 'fastify';
import type { SqliteDatabase } from '@siren/storage';
import { deriveFieldCipher, FieldDecryptionError, CallEventsRepository, CallInvitesRepository } from '@siren/storage';
import {
  CallSessionsRepository,
  CallTurnsRepository,
  LocalObjectStore,
  VoiceAssetsRepository,
  openDatabase
} from '@siren/storage';
import {
  AsyncVoicePipeline,
  localEndpointReady,
  CallCenter,
  CallEventNotifier,
  FillerManager,
  VoiceDesignService,
  VoiceProfileRegistry,
  VoiceService,
  buildProviders,
  createOidoEnvironmentAnalyzer,
  createOidoSpeakerVerifier,
  type ProviderBundle,
  type SirenConfig,
  loadConfig
} from '@siren/voice-core';
import type { CallEvent } from '@siren/contracts';
import type { Logger } from '@siren/telemetry';
import { createLogger } from '@siren/telemetry';
import { registerAuthHook, normalizeRequestPath } from './auth.ts';
import { createOAuth } from './oauth/index.ts';
import { registerHealthRoute } from './routes/health.ts';
import { registerVoiceMessageRoutes } from './routes/voice-message.ts';
import { registerVoiceProfileRoutes } from './routes/voice-profiles.ts';
import { registerCallSessionRoutes } from './routes/call-session.ts';
import { registerCallInviteRoutes, startInviteExpirySweeper } from './routes/call-invites.ts';
import { registerVoiceAssetAudioRoute } from './routes/voice-asset-audio.ts';
import { registerAssetsRoute } from './routes/assets.ts';
import { registerWebAuthRoute } from './routes/web-auth.ts';
import { registerCallWebSocket } from './websocket/call-handler.ts';
import { registerMcpRoute } from './mcp/server.ts';

export const SIREN_VERSION = '1.2.0';

export interface BuildAppOptions {
  config?: SirenConfig;
  logger?: Logger;
  db?: SqliteDatabase;
  providers?: ProviderBundle;
  profiles?: VoiceProfileRegistry;
  fillers?: FillerManager;
}

export interface SirenApp {
  app: FastifyInstance;
  config: SirenConfig;
  logger: Logger;
  voice: VoiceService;
  callCenter: CallCenter;
  providers: ProviderBundle;
  callEvents: CallEventNotifier;
  dispose(): Promise<void>;
}

export async function buildApp(options: BuildAppOptions = {}): Promise<SirenApp> {
  const config = options.config ?? loadConfig();
  const logger =
    options.logger ??
    createLogger({
      level: config.logLevel,
      logFile: `${config.logsDir.replace(/[\\/]+$/, '')}/siren.log`,
      logTranscripts: config.logTranscripts
    });

  // Validate key syntax before acquiring the database. Old plaintext is read-only compatibility, not a migration.
  const fieldCipher = deriveFieldCipher({ dataKey: config.dataKey, signingSecret: config.signingSecret });
  const db = options.db ?? openDatabase(config.databasePath);
  const providers = options.providers ?? buildProviders(config, logger);
  for (const warning of providers.warnings) {
    logger.warn('config_warning', { message: warning });
  }

  const profiles = options.profiles ?? new VoiceProfileRegistry({
    volc: config.volc.voiceId,
    elevenlabs: config.elevenlabs.voiceId
  }, config.defaultVoiceProfileId);
  if (!options.profiles) {
    const loaded = await profiles.loadFromDir(config.voicesDir);
    for (const warning of loaded.warnings) {
      logger.warn('config_warning', { message: warning });
    }
    if (loaded.loaded === 0) {
      // 无配置文件时兜底一个内存 profile：provider 取**实际选中的** TTS provider，不回落到火山。
      // 本地 provider 的音色必须来自持久的声音档案（recipe），没有档案就明确不可用。
      const family = providers.active.realtimeTts.split('(')[0].trim();
      const builtinProvider = family === 'elevenlabs' ? 'elevenlabs' : family === 'mock' ? 'mock' : family === 'volc' ? 'volc' : null;
      if (builtinProvider) {
        profiles.loadSync([
          { id: 'main', displayName: '他', language: 'zh-CN', provider: builtinProvider, voiceId: '', defaultEmotion: 'warm', defaultSpeed: 1.0 }
        ]);
        logger.warn('config_warning', { message: `config/voices 下无可用 profile，使用内置默认（provider=${builtinProvider}，音色取环境变量）` });
      } else {
        logger.error('voice_profile_missing', { message: `config/voices 下无可用 profile：${family} provider 需要带 recipe 的声音档案，不会回落到其他 provider` });
      }
    }
  }

  // Each TTS operation validates its selected profile against that exact provider.
  // An unused profile may belong to another supported chain; ASR membership cannot validate a TTS voice.

  const fillers =
    options.fillers ??
    new FillerManager(config.fillersDir, config.fillerEnabled, logger.child({ component: 'filler' }));

  const assetsRepo = new VoiceAssetsRepository(db, fieldCipher);
  const sessionsRepo = new CallSessionsRepository(db);
  const turnsRepo = new CallTurnsRepository(db, fieldCipher);

  const voice = new VoiceService({
    config,
    logger,
    // 录音转写走显式配置的批量 provider（不隐式回落到别的 provider）
    asr: { transcribe: (input, signal) => providers.asrBatch.transcribe(input, signal), createStream: (options, handlers) => providers.asr.createStream(options, handlers) },
    asyncTts: providers.asyncTts,
    // 语音条与通话片段共用同一份推理容量（本地 provider 一个全局槽）
    ttsScheduler: providers.ttsScheduler,
    core: providers.core,
    store: providers.store,
    assetsRepo,
    sessionsRepo,
    turnsRepo,
    profiles,
    asrName: providers.active.asrBatch ?? providers.active.asr,
    asyncTtsName: providers.active.asyncTts
  });
  const pipeline = new AsyncVoicePipeline(voice);

  // 通话事件（接通/拒接/未接/结束）经全局唯一的投递链送到宿主：复用 core 桥同源地址/凭据。
  // 宿主未配置（没有 CORE_BASE_URL）时事件只落库不投递；通知失败只记日志，不影响 Siren 自身通话状态。
  const hostBaseUrl = config.coreBridge === 'http' && config.coreBaseUrl ? config.coreBaseUrl.replace(/\/$/, '') : null;
  const hostHeaders = (body?: unknown): Record<string, string> => ({
    ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    ...(config.coreApiToken ? { authorization: `Bearer ${config.coreApiToken}` } : {})
  });
  const callEvents = new CallEventNotifier({
    store: new CallEventsRepository(db),
    logger,
    post: hostBaseUrl
      ? async (event: CallEvent): Promise<'ok' | 'rejected' | 'unreachable'> => {
          try {
            const response = await fetch(`${hostBaseUrl}/v1/call-events`, {
              method: 'POST',
              headers: hostHeaders(event),
              body: JSON.stringify(event),
              signal: AbortSignal.timeout(5000)
            });
            if (response.ok) return 'ok';
            // 4xx=宿主明确拒绝（合同不符）；5xx=宿主暂不可用，稍后重投
            return response.status >= 500 ? 'unreachable' : 'rejected';
          } catch (err) {
            logger.warn('est_call_event_unreachable', { event_id: event.event_id, error: err instanceof Error ? err.message : 'unknown' });
            return 'unreachable';
          }
        }
      : null
  });

  const environmentAnalyzer = config.realtime.environment.enabled && config.oido.baseUrl && config.oido.token
    ? createOidoEnvironmentAnalyzer({
        baseUrl: config.oido.baseUrl,
        token: config.oido.token,
        principal: config.oido.principal,
        waitMs: config.oido.waitMs
      })
    : undefined;

  const speakerVerifier = config.oido.speakerVerifyEnabled && config.oido.baseUrl && config.oido.token
    ? createOidoSpeakerVerifier({
        baseUrl: config.oido.baseUrl,
        token: config.oido.token,
        threshold: config.oido.speakerVerifyThreshold,
        waitMs: config.oido.speakerVerifyWaitMs
      })
    : undefined;

  const callCenter = new CallCenter({
    config,
    logger,
    realtimeAsr: providers.realtimeAsr,
    realtimeTts: providers.realtimeTts,
    core: providers.core,
    ttsScheduler: providers.ttsScheduler,
    fillers,
    profiles,
    sessionsRepo,
    turnsRepo,
    eventNotifier: callEvents,
    environmentAnalyzer,
    speakerVerifier,
    // 宿主的机会取消入口：用户先开口时取消尚未执行的开场/主动发言机会
    cancelOpportunity: hostBaseUrl
      ? async (opportunityId: string): Promise<boolean> => {
          try {
            const response = await fetch(`${hostBaseUrl}/v1/call-events/opportunities/${encodeURIComponent(opportunityId)}/cancel`, {
              method: 'POST',
              headers: hostHeaders(),
              signal: AbortSignal.timeout(5000)
            });
            if (!response.ok) return false;
            const body = (await response.json().catch(() => null)) as { cancelled?: unknown } | null;
            return body?.cancelled === true;
          } catch {
            return false; // 取消未确认：机会话轮按普通串行规则继续
          }
        }
      : undefined,
    // 协议②（2026-10-24）：通话用户原声资产化（失败不阻断通话，audio_ref 缺省=纯文本轮）
    userAudio: { assetsRepo, store: providers.store },
    asrName: providers.active.asr,
    ttsName: providers.active.realtimeTts
  });

  const app = Fastify({
    logger: false,
    bodyLimit: 1024 * 1024
  });
  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof FieldDecryptionError) {
      logger.error('stored_data_unreadable', { code: error.code });
      void reply.code(503).send({ error: error.code });
      return;
    }
    void reply.send(error);
  });

  await app.register(fastifyCors, {
    origin: config.corsOrigins.length > 0 ? config.corsOrigins : false,
    methods: ['GET', 'POST']
  });
  await app.register(fastifyMultipart, {
    limits: { fileSize: config.maxUploadBytes, files: 1, fields: 10 }
  });
  await app.register(fastifyWebsocket, {
    options: { maxPayload: config.wsMaxPayloadBytes }
  });

  const oauth = createOAuth(config, logger);
  registerAuthHook(app, config, oauth.acceptBearer);
  registerHealthRoute(app, {
    version: SIREN_VERSION,
    providers: {
      asr: providers.active.asr,
      asrBatch: providers.active.asrBatch,
      asrEngineModel: providers.active.asrEngineModel,
      asyncTts: providers.active.asyncTts,
      realtimeTts: providers.active.realtimeTts,
      coreBridge: providers.active.coreBridge,
      storage: providers.active.storage
    },
    fillerEnabled: fillers.available,
    activeCalls: () => callCenter.activeCount,
    uptimeStart: Date.now(),
    ttsQueue: () => providers.ttsScheduler.pending(),
    localTts: providers.localTtsHealth,
    localAsr: providers.localAsrHealth,
    endpointMode: config.realtime.handoff.judge,
    localEndpoint: config.realtime.handoff.judge === 'local' ? () => localEndpointReady(config.realtime.handoff.endpointUrl) : undefined
  });
  const voiceDesignUseRealtime = providers.active.realtimeTts === 'local' && providers.active.asyncTts !== 'local';
  const voiceDesign = new VoiceDesignService({
    voiceDesign: providers.voiceDesign,
    tts: voiceDesignUseRealtime ? providers.realtimeTts : providers.asyncTts,
    activeTtsName: voiceDesignUseRealtime ? providers.active.realtimeTts : providers.active.asyncTts,
    ttsScheduler: providers.ttsScheduler,
    profiles,
    assetsRepo,
    store: providers.store,
    logger
  });
  registerVoiceMessageRoutes(app, { config, logger, voice, pipeline });
  registerVoiceProfileRoutes(app, { voiceDesign, ttsScheduler: providers.ttsScheduler, activeTts: providers.active.realtimeTts });
  registerCallSessionRoutes(app, { callCenter });
  // B5/P1（2026-10-24）：来电邀请持久状态 + 服务端过期回收（重启即恢复扫描）
  const invites = new CallInvitesRepository(db);
  registerCallInviteRoutes(app, { invites, callEvents });
  const stopInviteSweeper = startInviteExpirySweeper(invites, callEvents);
  app.addHook('onClose', async () => stopInviteSweeper());
  // 协议②（2026-10-24）：通话用户原声字节（est 服务间取回；只读）
  // JV-13（联合审计 2026-10-26）：服务间 GET 依赖 ObjectStore.get 本身——
  // 非 Local 实现（如 R2）同样可读；下方浏览器本地签名/Range 路由保留 Local 专属职责。
  registerVoiceAssetAudioRoute(app, { assetsRepo, store: providers.store });
  registerAssetsRoute(app, {
    config,
    store: providers.store instanceof LocalObjectStore ? providers.store : null
  });
  registerWebAuthRoute(app, { config });
  await oauth.registerRoutes(app);
  registerCallWebSocket(app, { config, logger, callCenter });
  registerMcpRoute(app, {
    voice,
    store: providers.store,
    logger,
    version: SIREN_VERSION,
    corsOrigins: config.corsOrigins
  });

  // 启动补投：上次进程里未送达宿主的通话事件
  callEvents.flushUndelivered();

  // 根路径 = 唯一入口（一个网址，页内两个标签：语音信箱、异步语音）：注入显示名（身份映射，真实称呼在 .env）
  // 实时通话的正式入口在宿主页面（estómago），本服务不再自带第二套通话客户端
  const voiceboxHtml = join(config.webDir, 'voicebox.html');
  app.get('/', async (_request, reply) => {
    if (existsSync(voiceboxHtml)) {
      const html = (await readFile(voiceboxHtml, 'utf8'))
        .replaceAll('__PEER_NAME__', config.peerName)
        .replaceAll('__MAILBOX_NAME__', config.mailboxName);
      // 唯一入口页禁缓存：手机浏览器对旧 JS 的粘性缓存会让她跑旧版客户端逻辑
      await reply.header('content-type', 'text/html; charset=utf-8').header('cache-control', 'no-cache').send(html);
      return;
    }
    await reply.code(404).send({ error: 'web_not_built', hint: 'apps/web/public/voicebox.html 缺失' });
  });

  // 唯一入口页的静态资源（css / 客户端 js），无独立页面。
  // S1011-009：fastifyStatic 的 setHeaders 会被插件自身回复头逻辑覆盖——
  // 缓存策略在 onSend（最终响应头层）统一落实，并用真实响应断言
  if (existsSync(config.webDir)) {
    app.addHook('onRequest', async (request, reply) => {
      const path = normalizeRequestPath(request.url);
      if (path.startsWith('/assets/') && /\.html?$/i.test(path)) {
        await reply.code(404).send({ error: 'not_found' });
      }
    });
    await app.register(fastifyStatic, {
      root: config.webDir,
      prefix: '/assets/',
      index: false
    });
    app.addHook('onSend', async (request, reply, payload) => {
      if (normalizeRequestPath(request.url).startsWith('/assets/')) {
        reply.header('cache-control', 'no-cache');
      }
      return payload;
    });
  }

  return {
    app,
    config,
    logger,
    voice,
    callCenter,
    providers,
    callEvents,
    dispose: async () => {
      callEvents.stop();
      const settled = callCenter.shutdown();
      try {
        await app.close();
      } finally {
        await settled;
        await callEvents.settled();
        providers.dispose?.();
        if (db.open) db.close();
      }
    }
  };
}
