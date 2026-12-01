/** GET /health（规范第 14 节） */
import type { FastifyInstance } from 'fastify';
import type { PendingTtsJobView } from '@siren/voice-core';

export interface HealthDeps {
  version: string;
  providers: {
    asr: string;
    asrBatch?: string | null;
    asrEngineModel?: string | null;
    asyncTts: string;
    realtimeTts: string;
    coreBridge: string;
    storage: string;
  };
  fillerEnabled: boolean;
  endpointMode?: string;
  localEndpoint?: () => Promise<boolean>;
  activeCalls: () => number;
  uptimeStart: number;
  /** TTS 统一调度里排队/运行中的任务（可见等待状态） */
  ttsQueue: () => PendingTtsJobView[];
  /** 本地 TTS 健康探测（未选本地 provider 时为 null） */
  localTts: (() => Promise<{ ok: boolean; state: string }>) | null;
  localAsr?: () => Promise<boolean>;
}

/**
 * 健康检查等待本地 TTS 探测的上限。探测自己的超时（LOCAL_TTS_CONNECT_TIMEOUT_MS）更长，
 * 本地服务挂起时 /health 不能跟着一起等——那会让依赖它的监控与编排误判 Siren 本身失联。
 */
const LOCAL_TTS_PROBE_BOUND_MS = 1000;

export function registerHealthRoute(app: FastifyInstance, deps: HealthDeps): void {
  app.get('/health', async () => {
    const endpointReady = deps.localEndpoint?.();
    const asrReady = deps.localAsr?.();
    let localTts: { configured: false } | { configured: true; state: string; ok: boolean };
    if (deps.localTts) {
      const health = await bounded(deps.localTts(), LOCAL_TTS_PROBE_BOUND_MS);
      localTts = health ? { configured: true, state: health.state, ok: health.ok } : { configured: true, state: 'probe_timeout', ok: false };
    } else {
      localTts = { configured: false };
    }
    return {
      status: 'ok',
      service: 'siren',
      version: deps.version,
      uptime_s: Math.round((Date.now() - deps.uptimeStart) / 1000),
      providers: deps.providers,
      filler_enabled: deps.fillerEnabled,
      active_calls: deps.activeCalls(),
      // 本地推理服务的就绪状态可区分：ready / loading / error / unreachable / probe_timeout / 未选用
      local_tts: localTts,
      ...(asrReady ? { local_asr: { ready: await asrReady } } : {}),
      handoff: { mode: deps.endpointMode, ...(endpointReady ? { ready: await endpointReady } : {}) },
      tts_queue: deps.ttsQueue()
    };
  });
}

/** 超过 boundMs 仍未返回则按 null 处理（迟到的结果丢弃，不影响本次响应） */
async function bounded<T>(work: Promise<T>, boundMs: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), boundMs);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}
