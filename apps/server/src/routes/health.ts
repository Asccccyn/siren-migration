/** GET /health（规范第 14 节） */
import type { FastifyInstance } from 'fastify';
import type { PendingTtsJobView } from '@siren/voice-core';

export interface HealthDeps {
  version: string;
  providers: { asr: string; asyncTts: string; realtimeTts: string; coreBridge: string; storage: string };
  fillerEnabled: boolean;
  activeCalls: () => number;
  uptimeStart: number;
  /** TTS 统一调度里排队/运行中的任务（可见等待状态） */
  ttsQueue: () => PendingTtsJobView[];
  /** 本地 TTS 健康探测（未选本地 provider 时为 null） */
  localTts: (() => Promise<{ ok: boolean; state: string }>) | null;
}

export function registerHealthRoute(app: FastifyInstance, deps: HealthDeps): void {
  app.get('/health', async () => {
    let localTts: { configured: false } | { configured: true; state: string; ok: boolean };
    if (deps.localTts) {
      const health = await deps.localTts();
      localTts = { configured: true, state: health.state, ok: health.ok };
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
      // 本地推理服务的就绪状态可区分：ready / loading / error / unreachable / 未选用
      local_tts: localTts,
      tts_queue: deps.ttsQueue()
    };
  });
}
