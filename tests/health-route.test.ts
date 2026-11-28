// GET /health：本地 TTS 探测不能拖住健康检查本身（交接单 §4.0 第 4 条）。
// 本地服务挂起时，探测自己的超时是秒级；/health 必须在有界时间内如实返回。
import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { registerHealthRoute, type HealthDeps } from '../apps/server/src/routes/health.ts';

function appWith(localTts: HealthDeps['localTts']) {
  const app = Fastify({ logger: false });
  registerHealthRoute(app, {
    version: 'test',
    providers: { asr: 'mock', asyncTts: 'mock', realtimeTts: 'mock', coreBridge: 'mock', storage: 'local' },
    fillerEnabled: false,
    activeCalls: () => 0,
    uptimeStart: Date.now(),
    ttsQueue: () => [],
    localTts
  });
  return app;
}

describe('GET /health 的本地 TTS 探测', () => {
  it('本地服务挂起（探测永不返回）：有界等待后按 probe_timeout 如实返回，不冒充 ready 也不拖死 /health', async () => {
    const app = appWith(() => new Promise(() => {}));
    try {
      const started = Date.now();
      const res = await app.inject({ method: 'GET', url: '/health' });
      expect(res.statusCode).toBe(200);
      expect(Date.now() - started).toBeLessThan(4000);
      const body = res.json() as { status: string; local_tts: unknown };
      expect(body.status).toBe('ok');
      expect(body.local_tts).toEqual({ configured: true, state: 'probe_timeout', ok: false });
    } finally {
      await app.close();
    }
  });

  it('探测有结果时如实透传；未选本地 provider 时 configured=false', async () => {
    const ready = appWith(async () => ({ ok: true, state: 'ready' }));
    const down = appWith(async () => ({ ok: false, state: 'unreachable' }));
    const none = appWith(null);
    try {
      const localTts = async (app: ReturnType<typeof appWith>): Promise<unknown> => {
        const res = await app.inject({ method: 'GET', url: '/health' });
        return (res.json() as { local_tts: unknown }).local_tts;
      };
      expect(await localTts(ready)).toEqual({ configured: true, state: 'ready', ok: true });
      expect(await localTts(down)).toEqual({ configured: true, state: 'unreachable', ok: false });
      expect(await localTts(none)).toEqual({ configured: false });
    } finally {
      await ready.close();
      await down.close();
      await none.close();
    }
  });
});
