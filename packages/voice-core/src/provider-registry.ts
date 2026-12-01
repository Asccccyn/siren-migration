/**
 * Provider 注册中心：按环境变量装配 ASR / TTS Provider 与统一 TTS 调度。
 * - 选中什么 provider 就用什么：本地 provider 缺配置、报错、busy 一律明确失败，不跨 provider 回退；
 * - 火山 / ElevenLabs 在**非生产**环境缺少凭据时回退 mock 并给出警告（开发便利，行为沿用）；
 * - 生产环境缺少凭据直接抛错（不允许 Mock 混入，规范第 47 节第 15/21 条）；
 * - TTS 推理容量统一由 TtsScheduler 持有：本地 provider 一个全局推理槽（语音条、电话片段、
 *   声音设计、试音共用）；云端 provider 没有本地槽约束，直接透传。
 * 火山 ASR 与 TTS 共用同一组凭据判定（volcAsrReady）：隔离火山 TTS 不会停掉仍在用的火山 ASR。
 */
import type {
  AsrProvider,
  BatchAsrProvider,
  BatchTtsProvider,
  TtsProvider,
  VoiceDesignProvider
} from '@siren/contracts';
import { ProviderError } from '@siren/contracts';
import { HttpCoreBridge, MockCoreBridge } from '@siren/core-bridge';
import type { CoreBridge } from '@siren/core-bridge';
import { ElevenLabsTtsProvider } from '@siren/provider-elevenlabs';
import { LocalAsrProvider } from '@siren/provider-local-asr';
import { LocalTtsProvider } from '@siren/provider-local-tts';
import { MockAsrProvider, MockTtsProvider } from '@siren/provider-mock';
import { TencentBatchAsrProvider, TencentStreamAsrProvider } from '@siren/provider-tencent-asr';
import { VolcBatchAsrProvider, VolcStreamAsrProvider } from '@siren/provider-volc-asr';
import { VolcBatchTtsProvider, VolcBidirectionalTtsProvider } from '@siren/provider-volc-tts';
import { buildWav, pcmDurationMs } from '@siren/audio';
import type { ObjectStore } from '@siren/storage';
import { LocalObjectStore, MemoryObjectStore, R2ObjectStore } from '@siren/storage';
import type { Logger } from '@siren/telemetry';
import type { SirenConfig } from './config.ts';
import { localTtsConfigurationIssues, r2ConfigurationState, tencentAsrConfigurationIssues } from './config.ts';
import { TtsScheduler } from './tts-scheduler.ts';

export interface ProviderBundle {
  asr: AsrProvider;
  realtimeAsr: AsrProvider;
  /** 录音/语音条转写用的批量 provider（显式配置；腾讯候选未提供时如实失败） */
  asrBatch: BatchAsrProvider;
  asyncTts: BatchTtsProvider;
  realtimeTts: TtsProvider;
  /** 选了本地 provider 时存在：声音设计 / 克隆 / 删除音色能力 */
  voiceDesign: VoiceDesignProvider | null;
  /** 本地 provider 的健康探测（未选本地=null） */
  localTtsHealth: (() => Promise<{ ok: boolean; state: string }>) | null;
  localAsrHealth?: () => Promise<boolean>;
  /** TTS 统一调度（本地一个全局推理槽；云端无限并发） */
  ttsScheduler: TtsScheduler;
  core: CoreBridge;
  store: ObjectStore;
  warnings: string[];
  /** 实际生效的 provider 名（写入 call_sessions 元数据） */
  active: {
    asr: string;
    asrBatch: string | null;
    asrEngineModel: string | null;
    asyncTts: string;
    realtimeTts: string;
    coreBridge: string;
    storage: string;
  };
  /** 长生命周期资源清理（如火山双向流式 WebSocket 共享连接），app 关停时调用 */
  dispose?: () => void;
}

// An explicitly suspended recognizer never opens a provider connection or returns a fake transcript.
const asrDisabled = async (): Promise<never> => {
  throw new ProviderError('provider_unavailable', 'disabled', '语音识别已暂停。');
};
const disabledRecognizer: AsrProvider = { createStream: asrDisabled, transcribe: asrDisabled };

export function buildProviders(config: SirenConfig, logger?: Logger): ProviderBundle {
  const warnings: string[] = [];
  const isProd = config.env === 'production' && !config.allowMockInProduction;
  if (config.env === 'production' && Object.values(config.providers).includes('volc')) {
    throw new Error('火山已退出生产语音链。合成请选择 local，识别可选 local、tencent 或 disabled。');
  }
  const productionTts = (p: string) => p === 'local' || (p === 'mock' && config.allowMockInProduction);
  if (config.env === 'production' && ![config.providers.asyncTts, config.providers.realtimeTts].every(productionTts)) {
    throw new Error('生产语音条与实时合成都使用本地 Breeze（local）');
  }
  const disposeHooks: (() => void)[] = [];

  // --- ASR（实时流） ---
  let asr: AsrProvider;
  let asrName = config.providers.asr;
  const localAsr = asrName === 'local' || config.providers.asrBatch === 'local'
    ? new LocalAsrProvider(config.localAsrUrl, config.realtime.asr.connectTimeoutMs)
    : null;
  let asrEngineModel: string | null = null;
  let tencentBatch: TencentBatchAsrProvider | null = null;
  const getTencentBatch = (): TencentBatchAsrProvider => {
    if (!tencentBatch) {
      const issues = tencentAsrConfigurationIssues(config);
      if (issues.length > 0) throw new Error(`腾讯 ASR 配置不全：${issues.join('；')}`);
      tencentBatch = new TencentBatchAsrProvider({
        appId: config.tencent.appId,
        secretId: config.tencent.secretId,
        secretKey: config.tencent.secretKey,
        endpointUrl: config.tencent.batchUrl,
        engineType: config.tencent.batchEngineType,
        hotwordId: config.tencent.hotwordId || undefined,
        timeoutMs: config.tencent.httpTimeoutMs
      }, logger);
    }
    return tencentBatch;
  };
  const volcAsrReady = Boolean((config.volc.appId && config.volc.accessToken) || config.volc.apiKey);
  if (asrName === 'local') {
    asr = localAsr!;
    asrEngineModel = localAsr!.model;
  } else if (asrName === 'disabled') {
    asr = disabledRecognizer;
  } else if (asrName === 'mock') {
    assertMockAllowed(isProd, 'ASR_PROVIDER');
    asr = new MockAsrProvider();
  } else if (asrName === 'volc' && volcAsrReady) {
    asr = compositeVolcAsr(config);
    asrEngineModel = config.volc.asrCluster;
  } else if (asrName === 'volc' && !volcAsrReady) {
    if (isProd) throw new Error('VOLC_API_KEY 或 VOLC_APP_ID/VOLC_ACCESS_TOKEN 未配置，生产环境禁止回退 mock');
    warnings.push('火山 ASR 凭据缺失，开发环境回退 MockAsrProvider');
    asrName = 'mock(dev-fallback)';
    asr = new MockAsrProvider();
  } else if (asrName === 'tencent') {
    // 显式选择腾讯时仍验证凭据。
    const issues = tencentAsrConfigurationIssues(config);
    if (issues.length > 0) throw new Error(`ASR_PROVIDER=tencent 配置不全：${issues.join('；')}`);
    const stream = new TencentStreamAsrProvider({
      appId: config.tencent.appId,
      secretId: config.tencent.secretId,
      secretKey: config.tencent.secretKey,
      endpoint: tencentEndpoint(config.tencent.wsUrl),
      engineModelType: config.tencent.engineModelType,
      hotwordId: config.tencent.hotwordId || undefined,
      connectTimeoutMs: config.tencent.connectTimeoutMs
    }, logger);
    const batch = getTencentBatch();
    asrEngineModel = config.tencent.engineModelType;
    asr = {
      transcribe: (input, signal) => batch.transcribe(input, signal),
      createStream: (options, handlers) => stream.createStream(options, handlers)
    };
  } else {
    throw new Error(`不支持的 ASR_PROVIDER: ${asrName}`);
  }

  // --- ASR（录音/语音条转写）：显式配置优先；否则严格跟随 ASR_PROVIDER 同提供方（腾讯实时 → 腾讯极速版，绝不回落火山） ---
  let asrBatch: BatchAsrProvider;
  let asrBatchName: string | null;
  if (config.providers.asrBatch) {
    if (config.providers.asrBatch === 'local') {
      asrBatch = localAsr!;
      asrBatchName = 'local';
    } else if (config.providers.asrBatch === 'disabled') {
      asrBatch = disabledRecognizer;
      asrBatchName = 'disabled';
    } else if (config.providers.asrBatch === 'tencent') {
      asrBatch = getTencentBatch();
      asrBatchName = 'tencent';
    } else if (config.providers.asrBatch === 'volc') {
      if (!volcAsrReady) {
        throw new Error('ASR_BATCH_PROVIDER=volc 需要配置 VOLC_API_KEY 或 VOLC_APP_ID/VOLC_ACCESS_TOKEN');
      }
      asrBatch = volcBatchProvider(config);
      asrBatchName = 'volc';
    } else if (config.providers.asrBatch === 'mock') {
      assertMockAllowed(isProd, 'ASR_BATCH_PROVIDER');
      asrBatch = new MockAsrProvider();
      asrBatchName = 'mock';
    } else {
      throw new Error(`不支持的 ASR_BATCH_PROVIDER: ${config.providers.asrBatch}（可选 local | tencent | disabled | mock，volc 仅历史测试）`);
    }
  } else if (asrName === 'local' || asrName === 'tencent') {
    asrBatch = asr;
    asrBatchName = asrName;
  } else if (asrName === 'disabled') {
    asrBatch = disabledRecognizer;
    asrBatchName = 'disabled';
  } else if (asrName.startsWith('mock')) {
    asrBatch = asr;
    asrBatchName = 'mock';
  } else {
    asrBatch = volcBatchProvider(config);
    asrBatchName = 'volc';
  }

  // --- TTS ---
  const localIssues = localTtsConfigurationIssues(config);
  if (localIssues.length > 0) throw new Error(`本地 TTS 配置不全：${localIssues.join('；')}`);
  const local = (config.providers.asyncTts === 'local' || config.providers.realtimeTts === 'local')
    ? new LocalTtsProvider({
        baseUrl: config.localTts.baseUrl,
        wsUrl: config.localTts.wsUrl,
        modelRevision: config.localTts.modelRevision,
        serverRevision: config.localTts.serverRevision,
        connectTimeoutMs: config.localTts.connectTimeoutMs
      })
    : null;

  // forRealtime=true 返回完整 TtsProvider（真流式）；false 返回纯 BatchTtsProvider
  const buildTts = (configured: string, forRealtime: boolean): { tts: TtsProvider | BatchTtsProvider; name: string } => {
    if (configured === 'mock') {
      assertMockAllowed(isProd, 'TTS provider');
      return { tts: new MockTtsProvider(), name: 'mock' };
    }
    if (configured === 'local') {
      // 同一个实例、同一份音色登记；没有内置等待队列，也没有任何回退
      return { tts: local!, name: 'local' };
    }
    if (configured === 'elevenlabs') {
      if (!config.elevenlabs.apiKey) {
        if (isProd) throw new Error('ELEVENLABS_API_KEY 未配置，生产环境禁止回退 mock');
        warnings.push('ElevenLabs 凭据缺失，开发环境回退 MockTtsProvider');
        return { tts: new MockTtsProvider(), name: 'mock(dev-fallback)' };
      }
      return {
        tts: new ElevenLabsTtsProvider({
          apiKey: config.elevenlabs.apiKey,
          modelId: config.elevenlabs.modelId,
          baseUrl: config.elevenlabs.baseUrl,
          timeoutMs: config.elevenlabs.timeoutMs
        }),
        name: 'elevenlabs'
      };
    }
    if (configured === 'volc') {
      if (!volcAsrReady) {
        if (isProd) throw new Error('火山 TTS 凭据缺失，生产环境禁止回退 mock');
        warnings.push('火山 TTS 凭据缺失，开发环境回退 MockTtsProvider');
        return { tts: new MockTtsProvider(), name: 'mock(dev-fallback)' };
      }
      const makeBatch = (): VolcBatchTtsProvider =>
        new VolcBatchTtsProvider({
          appId: config.volc.appId,
          accessToken: config.volc.accessToken,
          cluster: config.volc.ttsCluster,
          endpointUrl: config.volc.ttsUrl,
          timeoutMs: config.volc.httpTimeoutMs
        });
      const makeBidirectional = (): VolcBidirectionalTtsProvider =>
        new VolcBidirectionalTtsProvider(
          {
            appId: config.volc.appId,
            accessToken: config.volc.accessToken,
            apiKey: config.volc.apiKey || undefined,
            resourceId: config.volc.ttsResourceId,
            wsUrl: config.volc.ttsWsUrl,
            connectTimeoutMs: config.volc.httpTimeoutMs,
            sessionTimeoutMs: 20000
          },
          logger
        );
      if (forRealtime) {
        // 实时链路：v3 双向流式为主，同 provider 的整段合成作为零输出时的有限重试路径
        const bidirectional = makeBidirectional();
        disposeHooks.push(() => bidirectional.dispose());
        let fallback: BatchTtsProvider;
        if (config.volc.apiKey) {
          const fallbackBidi = makeBidirectional();
          disposeHooks.push(() => fallbackBidi.dispose());
          fallback = aggregateBidiAsBatch(fallbackBidi);
        } else {
          fallback = makeBatch();
        }
        const realtime: TtsProvider = {
          // 批量重试同样透传 AbortSignal——流式零输出转 batch 后取消仍继续合成的问题不再出现
          synthesize: (request, signal) => fallback.synthesize(request, signal),
          synthesizeStream: (request, signal) => bidirectional.synthesizeStream(request, signal)
        };
        return { tts: realtime, name: 'volc' };
      }
      if (config.volc.apiKey) {
        // 新版 API Key 账号无 v1 批量端点权限：异步链路聚合双向流式实现 synthesize
        const bidi = makeBidirectional();
        disposeHooks.push(() => bidi.dispose());
        return { tts: aggregateBidiAsBatch(bidi), name: 'volc(seed-2.0-bidi)' };
      }
      // 旧版双件套：纯批量（异步语音只用 synthesize）
      return { tts: makeBatch(), name: 'volc' };
    }
    throw new Error(`不支持的 TTS provider: ${configured}`);
  };

  const asyncTtsBundle = buildTts(config.providers.asyncTts, false);
  const realtimeTtsBundle = buildTts(config.providers.realtimeTts, true);
  const realtimeTts: TtsProvider = realtimeTtsBundle.tts as TtsProvider;

  // --- TTS 统一调度：本地 provider 一个全局推理槽；云端无限并发 ---
  const usesLocal = local !== null;
  const ttsScheduler = new TtsScheduler(
    usesLocal ? config.localTts.slots : Number.POSITIVE_INFINITY,
    {
      queueTimeoutMs: config.realtime.tts.queueTimeoutMs,
      runTimeoutMs: config.realtime.tts.runTimeoutMs,
      longJobQueueTimeoutMs: 600_000
    },
    logger?.child({ component: 'tts-scheduler' })
  );

  // --- Core Bridge ---
  let core: CoreBridge;
  let coreName: string = config.coreBridge;
  if (config.coreBridge === 'mock') {
    assertMockAllowed(isProd, 'SIREN_CORE_BRIDGE');
    core = new MockCoreBridge({ reply: config.mockCoreReply });
  } else {
    if (!config.coreBaseUrl) {
      if (isProd) throw new Error('CORE_BASE_URL 未配置，生产环境禁止回退 MockCoreBridge');
      warnings.push('CORE_BASE_URL 未配置，开发环境回退 MockCoreBridge');
      coreName = 'mock(dev-fallback)';
      core = new MockCoreBridge({ reply: config.mockCoreReply });
    } else {
      core = new HttpCoreBridge({
        baseUrl: config.coreBaseUrl,
        apiToken: config.coreApiToken || undefined,
        timeoutMs: config.coreTimeoutMs,
        logger
      });
    }
  }

  // --- Object Store ---
  // S1011-023：与 assertProductionReadiness 同一判定——bucket 显式为空即不启用 R2
  const r2Ready = r2ConfigurationState(config.r2) === 'ready';
  let store: ObjectStore;
  let storageName: string;
  if (r2Ready) {
    store = new R2ObjectStore({
      accountId: config.r2.accountId,
      accessKeyId: config.r2.accessKeyId,
      secretAccessKey: config.r2.secretAccessKey,
      bucket: config.r2.bucket
    });
    storageName = `r2:${config.r2.bucket}`;
  } else {
    if (config.env === 'production') {
      warnings.push('R2 未配置，生产环境回退本地对象存储（请尽快配置 R2_*）');
    } else {
      warnings.push('R2 未配置，使用本地对象存储');
    }
    store = new LocalObjectStore({
      rootDir: config.localObjectDir,
      publicBaseUrl: config.publicUrl,
      signingSecret: config.signingSecret
    });
    storageName = 'local';
  }

  return {
    asr,
    realtimeAsr: asr,
    asrBatch,
    asyncTts: asyncTtsBundle.tts as BatchTtsProvider,
    realtimeTts,
    voiceDesign: local,
    localTtsHealth: local ? () => local.health() : null,
    localAsrHealth: localAsr ? () => localAsr.ready() : undefined,
    ttsScheduler,
    core,
    store,
    warnings,
    active: {
      asr: asrName,
      asrBatch: asrBatchName,
      asrEngineModel,
      asyncTts: asyncTtsBundle.name,
      realtimeTts: realtimeTtsBundle.name,
      coreBridge: coreName,
      storage: storageName
    },
    // 长生命周期资源：火山双向流式共享连接在关停时释放
    dispose: () => disposeHooks.forEach((hook) => hook())
  };
}

function tencentEndpoint(wsUrl: string): string {
  try {
    const url = new URL(wsUrl);
    const prefix = url.protocol === 'ws:' ? 'ws://' : '';
    return `${prefix}${url.host}${url.pathname.replace(/\/$/, '')}`;
  } catch {
    return wsUrl.replace(/^wss:\/\//, '').replace(/\/$/, '');
  }
}

function volcBatchProvider(config: SirenConfig): VolcBatchAsrProvider {
  return new VolcBatchAsrProvider({
    appId: config.volc.appId,
    accessToken: config.volc.accessToken,
    apiKey: config.volc.apiKey || undefined,
    resourceId: config.volc.asrBatchResourceId,
    endpointUrl: config.volc.asrBatchUrl,
    timeoutMs: config.volc.httpTimeoutMs
  });
}

/**
 * 把双向流式 TTS 聚合成批量接口。
 * 新版 API Key 账号没有 v1 批量端点权限，异步语音链路（语音消息合成）以
 * 一次完整的双向流式会话等价实现 synthesize。
 */
function aggregateBidiAsBatch(bidi: VolcBidirectionalTtsProvider): BatchTtsProvider {
  return {
    synthesize: async (request, signal) => {
      const parts: Buffer[] = [];
      let sampleRate = request.sampleRate ?? 24000;
      let completeness: 'complete' | 'truncated' | 'unconfirmed' = 'unconfirmed';
      for await (const chunk of bidi.synthesizeStream(request, signal)) {
        if (chunk.finish) completeness = chunk.finish.completeness;
        parts.push(chunk.audio);
        sampleRate = chunk.sampleRate;
      }
      return { ...packageBidirectionalPcmForBatch(Buffer.concat(parts), sampleRate, request.format), completeness };
    }
  };
}

/**
 * 火山双向 TTS 的 session 输出固定是 PCM16 mono。
 * 异步语音链路不能把这些字节“按请求格式”伪装成 mp3；否则文件扩展名、MIME、
 * duration 都会一起错误，Safari/iOS 会直接判定媒体不可播放。
 *
 * - 请求 pcm：如实返回裸 PCM
 * - 请求 wav / mp3 / 其他容器：封装成标准 WAV 并如实标记 format=wav
 *
 * 这里宁可发生“mp3 请求降级为 wav”，也绝不能返回伪 mp3。
 */
export function packageBidirectionalPcmForBatch(
  pcm: Buffer,
  sampleRate: number,
  requestedFormat: string
): { audio: Buffer; format: 'pcm' | 'wav'; sampleRate: number; durationMs: number } {
  const durationMs = pcmDurationMs(pcm.length, sampleRate);
  if (requestedFormat === 'pcm') {
    return { audio: pcm, format: 'pcm', sampleRate, durationMs };
  }
  return {
    audio: buildWav(pcm, sampleRate),
    format: 'wav',
    sampleRate,
    durationMs
  };
}

function compositeVolcAsr(config: SirenConfig): AsrProvider {
  const batch = volcBatchProvider(config);
  const stream = new VolcStreamAsrProvider({
    appId: config.volc.appId,
    accessToken: config.volc.accessToken,
    apiKey: config.volc.apiKey || undefined,
    resourceId: config.volc.asrCluster,
    wsUrl: config.volc.asrWsUrl,
    sampleRate: 16000,
    connectTimeoutMs: 5000
  });
  return { transcribe: (input, signal) => batch.transcribe(input, signal), createStream: (options, handlers) => stream.createStream(options, handlers) };
}

function assertMockAllowed(isProd: boolean, what: string): void {
  if (isProd) {
    throw new Error(`${what}=mock 在生产环境被拒绝（如确需调试请设置 SIREN_ALLOW_MOCK_IN_PRODUCTION=true）`);
  }
}

/** 测试辅助：全套内存化 Provider */
export function buildMemoryProviders(): ProviderBundle {
  const mockTts = new MockTtsProvider();
  const scheduler = new TtsScheduler(Number.POSITIVE_INFINITY, { queueTimeoutMs: 30000, runTimeoutMs: 60000, longJobQueueTimeoutMs: 600000 });
  const mockAsr = new MockAsrProvider();
  return {
    asr: mockAsr,
    realtimeAsr: mockAsr,
    asrBatch: mockAsr,
    asyncTts: mockTts,
    realtimeTts: mockTts,
    voiceDesign: null,
    localTtsHealth: null,
    ttsScheduler: scheduler,
    core: new MockCoreBridge({ reply: '嗯，我在听。你说，我慢慢回。', intervalMs: 1, charsPerDelta: 2 }),
    store: new MemoryObjectStore(),
    warnings: [],
    active: {
      asr: 'mock',
      asrBatch: 'mock',
      asrEngineModel: null,
      asyncTts: 'mock',
      realtimeTts: 'mock',
      coreBridge: 'mock',
      storage: 'memory'
    }
  };
}
