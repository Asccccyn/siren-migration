/**
 * Siren 全量配置（环境变量驱动，规范第 34 节）。
 * 所有 VAD / buffer / 超时参数都必须配置化（规范第 47 节第 14 条）。
 */
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';

export type EnvSource = Record<string, string | undefined>;

export interface SirenConfig {
  env: 'development' | 'production' | 'test';
  host: string;
  port: number;
  publicUrl: string;
  internalToken: string | null;
  /** DB 正文字段加密密钥（S1011-013；缺省从签名密钥派生） */
  dataKey: string | null;
  /** 网页登录密码（人类可记，由部署者自行设置；web 登录成功后换取 internal token） */
  webPassword: string | null;
  corsOrigins: string[];
  logLevel: 'debug' | 'info' | 'warn' | 'error';
  logTranscripts: boolean;

  dataDir: string;
  databasePath: string;
  tmpDir: string;
  fillersDir: string;
  logsDir: string;
  voicesDir: string;
  defaultVoiceProfileId?: string;
  webDir: string;

  providers: {
    asr: string;
    /** 录音（语音条）转写用的 provider；缺省跟随 ASR_PROVIDER 的同族批量实现 */
    asrBatch: string | null;
    asyncTts: string;
    realtimeTts: string;
  };
  volc: {
    appId: string;
    accessToken: string;
    /** 新版控制台单一 API Key（X-Api-Key 单头鉴权，优先于双件套） */
    apiKey: string;
    asrCluster: string;
    asrBatchResourceId: string;
    asrWsUrl: string;
    asrBatchUrl: string;
    ttsCluster: string;
    ttsUrl: string;
    /** 双向流式 TTS（v3 bidirection） */
    ttsWsUrl: string;
    ttsResourceId: string;
    voiceId: string;
    httpTimeoutMs: number;
  };
  localAsrUrl: string;
  /** 腾讯云语音识别（显式选用时接入实时 WS 与极速版文件转写） */
  tencent: {
    appId: string;
    secretId: string;
    secretKey: string;
    wsUrl: string;
    /** 录音文件识别极速版（普通语音条）地址 */
    batchUrl: string;
    /** 热词表 id（腾讯控制台创建）；为空=不使用表级热词 */
    hotwordId: string;
    engineModelType: string;
    /** 语音条文件转写引擎型号；缺省复用 engineModelType */
    batchEngineType: string;
    connectTimeoutMs: number;
    httpTimeoutMs: number;
  };
  elevenlabs: {
    apiKey: string;
    voiceId: string;
    modelId: string;
    baseUrl: string;
    timeoutMs: number;
  };
  /** 本机推理 TTS 服务（独立进程；只经 127.0.0.1） */
  localTts: {
    baseUrl: string;
    /** WebSocket 合成入口（同一服务的正式事件接口；只经本机回环地址） */
    wsUrl: string;
    /** 服务实现的代码 commit 与模型 revision（写入声音档案 recipe 与资产来源） */
    serverRevision: string;
    modelRevision: string;
    connectTimeoutMs: number;
    /** 本地推理槽总数（语音条、电话片段、声音设计、试音共用） */
    slots: number;
  };
  r2: {
    accountId: string;
    accessKeyId: string;
    secretAccessKey: string;
    bucket: string;
  };
  localObjectDir: string;

  coreBridge: 'mock' | 'http';
  coreBaseUrl: string;
  coreApiToken: string;
  coreTimeoutMs: number;
  mockCoreReply: string;
  peerName: string;
  mailboxName: string;

  fillerEnabled: boolean;
  /** filler 延迟阈值 ms——正文首音在阈值内到达则不插（默认 2000） */
  fillerDelayMs: number;
  callTokenTtlS: number;
  /** A11 柔性挂断 linger（2026-10-24）：模型挂断意图→正文 drain 后的等待窗口，
   *  新用户输入取消；0 = drain 后立即结束。默认 15s 为产品试验值。只用于模型主动结束；
   *  用户挂断是硬终结，不经过 linger。 */
  hangupLingerMs: number;
  /** 客户端 playback_drained ACK 超时（0 = 不等待）；仅模型软结束的 drain 判定使用 */
  playbackDrainTimeoutMs: number;
  /** WS 握手后等待客户端报告媒体就绪的上限；超时=媒体未能建立，通话失败收口 */
  mediaReadyTimeoutMs: number;
  signedUrlTtlS: number;
  maxUploadBytes: number;
  wsMaxPayloadBytes: number;
  prebufferMaxBytes: number;
  maxConcurrentCalls: number;
  /**
   * 语音升级统一预算（单位见各字段）。S/E/O 之间共享的数值由 S 在 ready 帧下发，
   * 宿主与前端不再各自硬编码。
   */
  realtime: {
    /** 采集保护：前置环形缓存（ms）。覆盖"客户端起声确认窗 + 信令时延 + 起声前的引导音" */
    capturePreRollMs: number;
    /** 交到 ASR 的音频从起声点之前多少 ms 开始（补回软起音的音头） */
    onsetLeadInMs: number;
    /** 一个用户回合的最大音频（字节；16k PCM16）。沿用原单轮 5 分钟预算 */
    inputMaxAudioBytes: number;
    /** 客户端起声参数（声学判定，不是发送定时器） */
    vad: { confirmMs: number; shortBurstMs: number; unvoicedAfterMs: number };
    /** ASR：建连超时 / 等终稿上限 / 静音多久释放识别流 / 单条识别流软硬上限（ms） */
    asr: { connectTimeoutMs: number; finalWaitMs: number; idleRollMs: number; streamSoftMaxMs: number; streamHardMaxMs: number };
    /** local=本机 LiveKit 声学证据；http=显式文字服务；rules/none=兼容退化模式。 */
    handoff: {
      judge: 'none' | 'rules' | 'http' | 'local';
      completeSilenceMs: number;
      uncertainSilenceMs: number;
      emptyCancelMs: number;
      /** 语义判定不可用时的界面状态（如实显示退化） */
      degraded: boolean;
      /** 显式 HTTP 服务地址或本机声学工作进程的回环地址。 */
      endpointUrl?: string;
      endpointMode?: 'auto' | 'eou' | 'openai';
      endpointModel?: string;
      endpointToken?: string;
      endpointTimeoutMs?: number;
      eouCompleteThreshold?: number;
      eouIncompleteThreshold?: number;
    };
    /** 文本分段：软目标/硬上限（字符）、待合成片段积压上限、全通话暂存字符总预算（R12） */
    segments: { softChars: number; maxChars: number; maxPending: number; maxStagedChars: number };
    /** 前台发言权模式：pause=显式兼容暂停；duck=默认普通开口平滑降音续播 */
    floorMode: 'pause' | 'duck';
    /** 输出预算：单段最大音频、客户端未播 PCM 高/低水位、单段最大输入字符（ms / 字符） */
    output: { segmentMaxAudioMs: number; pcmHighWaterMs: number; pcmLowWaterMs: number; segmentMaxInputChars: number };
    /** TTS 调度：排队等待期限、推理执行期限（ms；分别计量） */
    tts: { queueTimeoutMs: number; runTimeoutMs: number };
    /** 播放：无进展看门狗（ms；暂停期间冻结，仅客户端使用） */
    playbackNoProgressMs: number;
    /** 环境观察：汇总窗口/最大窗口（秒）、观察有效期（秒） */
    environment: { enabled: boolean; windowS: number; maxWindowS: number; ttlS: number };
    /** 通话内主动发言：合格空闲多久开放一次机会（ms） */
    proactiveIdleMs: number;
  };
  /** oído 环境观察与本地声纹核验服务（可选） */
  oido: {
    baseUrl: string;
    token: string;
    principal: string;
    waitMs: number;
    /** 裁定 1：开启后回合提交前经 oído 本地声纹区分本人 vs 旁边人声（未注册声纹时自动 fail-open） */
    speakerVerifyEnabled: boolean;
    speakerVerifyThreshold: number;
    speakerVerifyWaitMs: number;
  };
  ws: {
    heartbeatIntervalMs: number;
    maxBufferedBytes: number;
  };

  allowMockInProduction: boolean;
  /** 本地对象存储 / 资源签名的 HMAC 密钥 */
  signingSecret: string;
  /** SIREN_SIGNING_SECRET 是否显式配置（生产 fail-closed 检查用，P1-4） */
  signingSecretExplicit: boolean;
}

function num(env: EnvSource, key: string, fallback: number): number {
  const raw = env[key];
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function bool(env: EnvSource, key: string, fallback: boolean): boolean {
  const raw = env[key];
  if (raw === undefined || raw === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(raw.toLowerCase());
}

export function loadConfig(env: EnvSource = process.env, cwd = process.cwd()): SirenConfig {
  const nodeEnvRaw = (env.NODE_ENV ?? 'development').toLowerCase();
  const envName: SirenConfig['env'] =
    nodeEnvRaw === 'production' ? 'production' : nodeEnvRaw === 'test' ? 'test' : 'development';

  const dataDir = resolve(cwd, env.DATA_ROOT ?? './data');
  const internalToken = env.SIREN_INTERNAL_TOKEN?.trim() || null;
  const signingSecretExplicit = Boolean(env.SIREN_SIGNING_SECRET?.trim());
  const signingSecret =
    env.SIREN_SIGNING_SECRET?.trim() ||
    createHash('sha256')
      .update(`siren-signing:${internalToken ?? 'dev'}`)
      .digest('hex');

  return {
    env: envName,
    host: env.SIREN_HOST ?? '127.0.0.1',
    port: num(env, 'SIREN_PORT', 8790),
    publicUrl: (env.SIREN_PUBLIC_URL ?? 'http://127.0.0.1:8790').replace(/\/$/, ''),
    internalToken,
    dataKey: env.SIREN_DATA_KEY?.trim() || null,
    webPassword: env.SIREN_WEB_PASSWORD?.trim() || null,
    corsOrigins: parseCorsOrigins(env.CORS_ORIGINS, envName),
    logLevel: (env.SIREN_LOG_LEVEL as SirenConfig['logLevel']) ?? 'info',
    logTranscripts: bool(env, 'LOG_TRANSCRIPTS', false),

    defaultVoiceProfileId: env.VOICE_DEFAULT_PROFILE?.trim() || undefined,
    ...resolvePaths(env, cwd, dataDir),
    ...resolveProviderSections(env),
    ...resolveCoreSection(env),
    ...resolveRealtimeTunables(env),

    allowMockInProduction: bool(env, 'SIREN_ALLOW_MOCK_IN_PRODUCTION', false),
    signingSecret,
    signingSecretExplicit
  };
}

/** 文件系统路径段 */
function resolvePaths(env: EnvSource, cwd: string, dataDir: string) {
  return {
    dataDir,
    databasePath: resolve(cwd, env.DATABASE_PATH ?? './data/siren.db'),
    tmpDir: resolve(dataDir, 'tmp'),
    fillersDir: resolve(dataDir, 'fillers'),
    logsDir: resolve(dataDir, 'logs'),
    voicesDir: resolve(cwd, './data/voices'),
    webDir: resolve(cwd, './apps/web/public'),
    localObjectDir: resolve(cwd, env.LOCAL_OBJECT_DIR ?? './data/objects')
  };
}

/** Provider / 存储配置段 */
function resolveProviderSections(env: EnvSource) {
  return {
    providers: {
      asr: env.ASR_PROVIDER?.trim() || 'local',
      asrBatch: env.ASR_BATCH_PROVIDER?.trim() || null,
      asyncTts: env.ASYNC_TTS_PROVIDER?.trim() || 'local',
      realtimeTts: env.REALTIME_TTS_PROVIDER?.trim() || 'local'
    },
    volc: {
      appId: env.VOLC_APP_ID ?? '',
      accessToken: env.VOLC_ACCESS_TOKEN ?? '',
      /** 新版控制台（2.0）单一 API Key：设置后 v3 接口走 X-Api-Key 单头鉴权，
       * 优先级高于 appId/accessToken 双件套（旧版控制台） */
      apiKey: env.VOLC_API_KEY ?? '',
      asrCluster: env.VOLC_ASR_RESOURCE_ID ?? 'volc.bigasr.sauc.duration',
      // 极速版资源 ID（F06：v3 flash 协议要求，v1 的 auc.duration 资源不适用）
      asrBatchResourceId: env.VOLC_ASR_BATCH_RESOURCE_ID ?? 'volc.bigasr.auc_turbo',
      // 大模型流式 ASR v3（P0-8）：bigmodel=双向流式（实时出字）；可用 bigmodel_async / bigmodel_nostream 覆盖
      asrWsUrl: env.VOLC_ASR_WS_URL ?? 'wss://openspeech.bytedance.com/api/v3/sauc/bigmodel',
      // 大模型录音文件识别·极速版 v3（F06：one-shot flash，成功码在响应头 X-Api-Status-Code）
      asrBatchUrl:
        env.VOLC_ASR_BATCH_URL ?? 'https://openspeech.bytedance.com/api/v3/auc/bigmodel/recognize/flash',
      ttsCluster: env.VOLC_TTS_CLUSTER ?? 'volcano_icl',
      ttsUrl: env.VOLC_TTS_URL ?? 'https://openspeech.bytedance.com/api/v1/tts',
      // 双向流式 TTS v3（P0-9）
      ttsWsUrl: env.VOLC_TTS_WS_URL ?? 'wss://openspeech.bytedance.com/api/v3/tts/bidirection',
      ttsResourceId: env.VOLC_TTS_RESOURCE_ID ?? 'volc.service_type.10029',
      voiceId: env.VOLC_VOICE_ID ?? '',
      httpTimeoutMs: num(env, 'VOLC_HTTP_TIMEOUT_MS', 15000)
    },
    localAsrUrl: env.LOCAL_ASR_URL?.trim() || 'http://127.0.0.1:8796',
    tencent: {
      appId: (env.TENCENT_ASR_APP_ID ?? '').trim(),
      secretId: (env.TENCENT_ASR_SECRET_ID ?? '').trim(),
      secretKey: (env.TENCENT_ASR_SECRET_KEY ?? '').trim(),
      wsUrl: env.TENCENT_ASR_WS_URL ?? 'wss://asr.cloud.tencent.com/asr/v2',
      batchUrl: env.TENCENT_ASR_BATCH_URL ?? 'https://asr.cloud.tencent.com/asr/flash/v1',
      hotwordId: (env.TENCENT_ASR_HOTWORD_ID ?? '').trim(),
      // 16k_zh=中文普通话 16k 引擎模型（实时语音识别）
      engineModelType: (env.TENCENT_ASR_ENGINE_MODEL ?? '16k_zh').trim() || '16k_zh',
      batchEngineType: (env.TENCENT_ASR_BATCH_ENGINE_MODEL ?? env.TENCENT_ASR_ENGINE_MODEL ?? '16k_zh').trim() || '16k_zh',
      connectTimeoutMs: num(env, 'TENCENT_ASR_CONNECT_TIMEOUT_MS', 5000),
      httpTimeoutMs: num(env, 'TENCENT_ASR_HTTP_TIMEOUT_MS', 30000)
    },
    elevenlabs: {
      apiKey: env.ELEVENLABS_API_KEY ?? '',
      voiceId: env.ELEVENLABS_VOICE_ID ?? '',
      modelId: env.ELEVENLABS_MODEL_ID ?? 'eleven_multilingual_v2',
      baseUrl: env.ELEVENLABS_BASE_URL ?? 'https://api.elevenlabs.io',
      timeoutMs: num(env, 'ELEVENLABS_TIMEOUT_MS', 30000)
    },
    localTts: {
      baseUrl: (env.LOCAL_TTS_URL ?? 'http://127.0.0.1:8793').replace(/\/$/, ''),
      wsUrl: (env.LOCAL_TTS_WS_URL ?? 'ws://127.0.0.1:8794').replace(/\/$/, ''),
      serverRevision: (env.LOCAL_TTS_SERVER_REVISION ?? '').trim(),
      modelRevision: (env.LOCAL_TTS_MODEL_REVISION ?? '').trim(),
      connectTimeoutMs: num(env, 'LOCAL_TTS_CONNECT_TIMEOUT_MS', 5000),
      // 一个模型实例、一个全局推理槽；调大前必须先证明服务端真有并发能力
      slots: Math.max(1, num(env, 'LOCAL_TTS_SLOTS', 1))
    },
    r2: {
      accountId: env.R2_ACCOUNT_ID?.trim() ?? '',
      accessKeyId: env.R2_ACCESS_KEY_ID?.trim() ?? '',
      secretAccessKey: env.R2_SECRET_ACCESS_KEY?.trim() ?? '',
      // S1011-023：未设用默认；显式设为空白=明确的不完整配置（生产阻断，readiness 不放行）
      bucket: env.R2_BUCKET !== undefined ? env.R2_BUCKET.trim() : 'siren-voice'
    }
  };
}

/** Core Bridge 配置段 */
function resolveCoreSection(env: EnvSource) {
  return {
    coreBridge: (env.SIREN_CORE_BRIDGE as 'mock' | 'http') ?? 'mock',
    coreBaseUrl: env.CORE_BASE_URL ?? '',
    coreApiToken: env.CORE_API_TOKEN ?? '',
    coreTimeoutMs: num(env, 'CORE_TIMEOUT_MS', 60000),
    mockCoreReply: env.MOCK_CORE_REPLY ?? '嗯，我在听。你说，我慢慢回。',
    /** 通话接线方的显示名（身份映射：大脑换人只改这里，页面不改） */
    peerName: env.SIREN_PEER_NAME ?? '他',
    /** 信箱侧显示名（同 peerName：真实称呼留在部署方 .env，仓库与页面默认中性） */
    mailboxName: env.SIREN_MAILBOX_NAME ?? '他'
  };
}

/** 实时链路可调参数段（规范第 47 节第 14 条：全部配置化） */
function resolveRealtimeTunables(env: EnvSource) {
  const endpointUrl = (env.HANDOFF_ENDPOINT_URL ?? '').trim();
  const rawJudge = (env.HANDOFF_JUDGE ?? (endpointUrl ? 'http' : 'local')).trim().toLowerCase();
  const judge: SirenConfig['realtime']['handoff']['judge'] =
    rawJudge === 'local' ? 'local' : rawJudge === 'none' ? 'none' : rawJudge === 'http' && endpointUrl ? 'http' : 'rules';
  const rawEndpointMode = (env.HANDOFF_ENDPOINT_MODE ?? 'auto').trim().toLowerCase();
  const endpointMode: 'auto' | 'eou' | 'openai' =
    rawEndpointMode === 'eou' || rawEndpointMode === 'openai' ? rawEndpointMode : 'auto';
  return {
    fillerEnabled: bool(env, 'FILLER_ENABLED', false),
    fillerDelayMs: Math.max(0, num(env, 'FILLER_DELAY_MS', 2000)),
    callTokenTtlS: num(env, 'CALL_TOKEN_TTL_S', 120),
    playbackDrainTimeoutMs: num(env, 'PLAYBACK_DRAIN_TIMEOUT_MS', 4000),
    mediaReadyTimeoutMs: num(env, 'MEDIA_READY_TIMEOUT_MS', 20000),
    hangupLingerMs: num(env, 'HANGUP_LINGER_MS', 15_000),
    signedUrlTtlS: num(env, 'SIGNED_URL_TTL_S', 3600),
    maxUploadBytes: num(env, 'MAX_UPLOAD_MB', 25) * 1024 * 1024,
    wsMaxPayloadBytes: num(env, 'WS_MAX_PAYLOAD_MB', 2) * 1024 * 1024,
    prebufferMaxBytes: num(env, 'PREBUFFER_MAX_BYTES', 1024 * 1024),
    maxConcurrentCalls: num(env, 'MAX_CONCURRENT_CALLS', 8),
    realtime: {
      // 500ms 是执行稿初值；这里取 1200ms：要同时盖住客户端 200ms 起声确认窗与手机经隧道的信令时延，
      // 否则"起声确认 + input_start 在途"期间的音头会被环形缓存淘汰。
      capturePreRollMs: num(env, 'CAPTURE_PREROLL_MS', 1200),
      onsetLeadInMs: num(env, 'CAPTURE_ONSET_LEADIN_MS', 300),
      inputMaxAudioBytes: Math.round(num(env, 'MAX_TURN_AUDIO_MB', 9.152) * 1024 * 1024),
      vad: {
        confirmMs: num(env, 'VAD_CONFIRM_MS', 200),
        shortBurstMs: num(env, 'VAD_SHORT_BURST_MS', 80),
        unvoicedAfterMs: num(env, 'VAD_UNVOICED_AFTER_MS', 300)
      },
      asr: {
        connectTimeoutMs: num(env, 'ASR_CONNECT_TIMEOUT_MS', 2500),
        finalWaitMs: num(env, 'ASR_FINAL_WAIT_MS', 5500),
        idleRollMs: num(env, 'ASR_IDLE_ROLL_MS', 12000),
        streamSoftMaxMs: num(env, 'ASR_STREAM_SOFT_MAX_MS', 55000),
        streamHardMaxMs: num(env, 'ASR_STREAM_HARD_MAX_MS', 110000)
      },
      handoff: {
        // local=固定版本本机声学模型；http=显式选择的文字端点，故障保持等待。
        // rules=耐心退化规则；none=只按静音阈值计时。
        judge,
        completeSilenceMs: num(env, 'HANDOFF_COMPLETE_SILENCE_MS', 3000),
        uncertainSilenceMs: num(env, 'HANDOFF_UNCERTAIN_SILENCE_MS', 8000),
        emptyCancelMs: num(env, 'HANDOFF_EMPTY_CANCEL_MS', 2000),
        degraded: true, // handshake availability is established by the actual per-call judge
        ...(endpointUrl ? { endpointUrl } : {}),
        endpointMode,
        ...(env.HANDOFF_ENDPOINT_MODEL?.trim() ? { endpointModel: env.HANDOFF_ENDPOINT_MODEL.trim() } : {}),
        ...(env.HANDOFF_ENDPOINT_TOKEN?.trim() ? { endpointToken: env.HANDOFF_ENDPOINT_TOKEN.trim() } : {}),
        endpointTimeoutMs: num(env, 'HANDOFF_ENDPOINT_TIMEOUT_MS', 400),
        eouCompleteThreshold: num(env, 'HANDOFF_EOU_COMPLETE_THRESHOLD', 0.65),
        eouIncompleteThreshold: num(env, 'HANDOFF_EOU_INCOMPLETE_THRESHOLD', 0.25)
      },
      segments: {
        softChars: num(env, 'SEGMENT_SOFT_CHARS', 40),
        maxChars: num(env, 'SEGMENT_MAX_CHARS', 120),
        maxPending: num(env, 'SEGMENT_MAX_PENDING', 60),
        maxStagedChars: Math.max(4000, num(env, 'SEGMENT_MAX_STAGED_CHARS', 120_000))
      },
      floorMode: ((env.FLOOR_MODE ?? 'duck').trim().toLowerCase() === 'duck' ? 'duck' : 'pause') as 'pause' | 'duck',
      output: {
        segmentMaxAudioMs: num(env, 'SEGMENT_MAX_AUDIO_MS', 30000),
        pcmHighWaterMs: num(env, 'PCM_HIGH_WATER_MS', 15000),
        pcmLowWaterMs: num(env, 'PCM_LOW_WATER_MS', 5000),
        segmentMaxInputChars: num(env, 'SEGMENT_MAX_INPUT_CHARS', 400)
      },
      tts: {
        queueTimeoutMs: num(env, 'TTS_QUEUE_TIMEOUT_MS', 30000),
        runTimeoutMs: num(env, 'TTS_RUN_TIMEOUT_MS', 60000)
      },
      playbackNoProgressMs: num(env, 'PLAYBACK_NO_PROGRESS_MS', 15000),
      environment: {
        enabled: bool(env, 'ENVIRONMENT_ENABLED', false),
        windowS: num(env, 'ENVIRONMENT_WINDOW_S', 20),
        maxWindowS: num(env, 'ENVIRONMENT_MAX_WINDOW_S', 40),
        ttlS: num(env, 'ENVIRONMENT_TTL_S', 60)
      },
      proactiveIdleMs: num(env, 'PROACTIVE_IDLE_MS', 20000)
    },
    oido: {
      baseUrl: (env.OIDO_BASE_URL ?? '').trim(),
      token: (env.OIDO_SIREN_AUTH_TOKEN ?? '').trim(),
      principal: (env.OIDO_PRINCIPAL ?? 'siren').trim() || 'siren',
      waitMs: num(env, 'OIDO_ENV_WAIT_MS', 4000),
      speakerVerifyEnabled: bool(env, 'OIDO_SPEAKER_VERIFY_ENABLED', false),
      speakerVerifyThreshold: num(env, 'OIDO_SPEAKER_VERIFY_THRESHOLD', 0.42),
      speakerVerifyWaitMs: num(env, 'OIDO_SPEAKER_VERIFY_WAIT_MS', 800)
    },
    ws: {
      heartbeatIntervalMs: 30000,
      maxBufferedBytes: 8 * 1024 * 1024
    }
  };
}

function parseCorsOrigins(raw: string | undefined, envName: SirenConfig['env']): string[] {
  const list = (raw ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (list.length > 0) return list;
  // 开发环境默认放行本机；生产环境留空表示必须显式配置
  if (envName === 'production') return [];
  return ['http://localhost:3000', 'http://127.0.0.1:3000', 'http://localhost:5173', 'http://127.0.0.1:5173'];
}

export interface ProductionReadiness {
  /**
   * 安全项（P1-4 fail closed）：生产环境一律阻断启动，
   * SIREN_ALLOW_MOCK_IN_PRODUCTION 只放宽 mock provider，不得跳过这些检查。
   */
  security: string[];
  /** mock 链路项：SIREN_ALLOW_MOCK_IN_PRODUCTION=true 时允许放行（仅限调试） */
  mock: string[];
}

/** Shared by startup validation and provider assembly after configuration normalization. */
export function r2ConfigurationState(r2: SirenConfig['r2']): 'disabled' | 'ready' | 'incomplete' {
  const { accountId, accessKeyId, secretAccessKey, bucket } = r2;
  if ([accountId, accessKeyId, secretAccessKey, bucket].every((value) => value.trim().length > 0)) {
    return 'ready';
  }
  return accountId || accessKeyId || secretAccessKey || bucket !== 'siren-voice' ? 'incomplete' : 'disabled';
}

/**
 * 生产配置校验（P1-4：security 与 mock readiness 拆开，fail closed）。
 * - security：SIREN_INTERNAL_TOKEN / SIREN_SIGNING_SECRET 必须显式配置；
 *   R2 要么不配（整组缺失仅提示），要么配齐（account/key/secret/bucket 缺一即阻断）
 * - mock：Mock Core / Provider 禁入生产（allowMock 豁免的只有这一组）
 */
export function assertProductionReadiness(config: SirenConfig): ProductionReadiness {
  const security: string[] = [];
  const mock: string[] = [];
  if (config.env !== 'production') return { security, mock };

  if (!config.internalToken) {
    security.push('SIREN_INTERNAL_TOKEN 未配置：内部 API 与 MCP 将不鉴权，生产禁止');
  }
  if (!config.signingSecretExplicit) {
    security.push('SIREN_SIGNING_SECRET 未显式配置：资源签名密钥将由内部 token 派生，生产禁止');
  }
  if (r2ConfigurationState(config.r2) === 'incomplete') {
    security.push('R2 配置不完整：account id / access key / secret key / bucket 必须配齐（bucket 不允许显式留空），不允许半配置');
  }

  if (config.allowMockInProduction) return { security, mock };

  if (config.coreBridge === 'mock') {
    mock.push('SIREN_CORE_BRIDGE=mock 不允许出现在生产环境（设置 SIREN_CORE_BRIDGE=http + CORE_BASE_URL）');
  }
  if (config.providers.asr === 'mock' || config.providers.asrBatch === 'mock') {
    mock.push('ASR_PROVIDER=mock / ASR_BATCH_PROVIDER=mock 不允许出现在生产环境');
  }
  if (config.providers.asyncTts === 'mock' || config.providers.realtimeTts === 'mock') {
    mock.push('TTS provider=mock 不允许出现在生产环境');
  }
  return { security, mock };
}

/**
 * 本地 TTS 配置校验：选了 local 就必须配置完整，缺项明确失败——不得回落到默认 provider。
 * 返回空数组=配置可用。
 */
export function localTtsConfigurationIssues(config: SirenConfig): string[] {
  if (config.providers.asyncTts !== 'local' && config.providers.realtimeTts !== 'local') return [];
  const issues: string[] = [];
  const { localTts } = config;
  let host = '';
  try {
    host = new URL(localTts.baseUrl).hostname;
  } catch {
    issues.push('LOCAL_TTS_URL 不是合法 URL');
  }
  if (host && !['127.0.0.1', 'localhost', '[::1]', '::1'].includes(host)) {
    issues.push(`LOCAL_TTS_URL 必须绑定本机回环地址（当前 ${host}）：浏览器与手机不直接连接本地模型`);
  }
  try {
    const wsHost = new URL(localTts.wsUrl).hostname;
    if (!['127.0.0.1', 'localhost', '[::1]', '::1'].includes(wsHost)) {
      issues.push(`LOCAL_TTS_WS_URL 必须绑定本机回环地址（当前 ${wsHost}）`);
    }
  } catch {
    issues.push('LOCAL_TTS_WS_URL 不是合法 URL');
  }
  if (!localTts.serverRevision) issues.push('LOCAL_TTS_SERVER_REVISION 未配置：本地服务代码 commit 必须显式锁定');
  if (!localTts.modelRevision) issues.push('LOCAL_TTS_MODEL_REVISION 未配置：模型 revision 必须显式锁定');
  return issues;
}

/** 腾讯 ASR 配置校验（实时或语音条批量任一选用 tencent 即检查；缺项明确报出，绝不静默换 provider）。 */
export function tencentAsrConfigurationIssues(config: SirenConfig): string[] {
  const usesTencent =
    config.providers.asr === 'tencent' ||
    config.providers.asrBatch === 'tencent' ||
    (config.providers.asrBatch === null && config.providers.asr === 'tencent');
  if (!usesTencent) return [];
  const issues: string[] = [];
  if (!config.tencent.appId) issues.push('TENCENT_ASR_APP_ID 未配置');
  if (!config.tencent.secretId) issues.push('TENCENT_ASR_SECRET_ID 未配置');
  if (!config.tencent.secretKey) issues.push('TENCENT_ASR_SECRET_KEY 未配置');
  return issues;
}
