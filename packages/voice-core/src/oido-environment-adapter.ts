/**
 * oído 环境观察适配器（S → O）：
 * - S 负责来源窗口与生命周期，O 负责唯一音频分析（profile="environment"）；
 * - 窗口 16k mono PCM16 打包为 WAV 经 /v1/audio:ingest 提交到 O 的 siren 命名空间，
 *   再调 POST /v1/analyses（profile="environment"）取得信号级检测结果；
 * - 挂断/静音触发 signal.abort 时，向 O 发起 /v1/analyses/{id}/cancel，确保取消传到 O；
 * - 失败/超时/503 上抛给 EnvironmentObserver，由它如实记为覆盖缺口，绝不阻塞主通话。
 */
import { buildWav } from '@siren/audio';
import type { EnvironmentAnalysisEvent, EnvironmentAnalysisResult, EnvironmentAnalyzer } from './environment-observer.ts';

export interface OidoEnvironmentAdapterConfig {
  baseUrl: string;
  token: string;
  /** O 侧主体的命名空间前缀（默认 siren，与 OIDO_SIREN_AUTH_TOKEN 绑定） */
  principal?: string;
  /** POST /v1/analyses 的单次等待上限（ms），默认 4000 */
  waitMs?: number;
  /** HTTP 总超时（ms），默认 8000 */
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

interface OidoEnvironmentResponse {
  analysis_id?: string;
  state?: string;
  environment?: {
    events?: Array<{
      cls?: string;
      start_ms?: number;
      end_ms?: number;
      duration?: string;
      uncertainty?: string;
    }>;
  };
}

function sanitizeIdPart(raw: string): string {
  return raw.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64) || 'call';
}

export function createOidoEnvironmentAnalyzer(cfg: OidoEnvironmentAdapterConfig): EnvironmentAnalyzer {
  const baseUrl = cfg.baseUrl.replace(/\/$/, '');
  const principal = cfg.principal ?? 'siren';
  const waitMs = cfg.waitMs ?? 4000;
  const timeoutMs = cfg.timeoutMs ?? 8000;
  const doFetch = cfg.fetchImpl ?? fetch;

  return async ({ pcm, meta }, signal): Promise<EnvironmentAnalysisResult> => {
    signal.throwIfAborted();
    const audioRef = `${principal}:env_${sanitizeIdPart(meta.callId)}_${meta.windowIndex}`;
    const wav = buildWav(pcm, 16000);
    const mergedSignal = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);

    const ingestRes = await doFetch(`${baseUrl}/v1/audio:ingest`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${cfg.token}`,
        'x-oido-audio-ref': audioRef,
        'x-oido-mime': 'audio/wav',
        'content-type': 'audio/wav'
      },
      body: new Uint8Array(wav),
      signal: mergedSignal
    });
    if (!ingestRes.ok) {
      throw new Error(`oido ingest failed (${ingestRes.status})`);
    }
    signal.throwIfAborted();

    let createdAnalysisId: string | null = null;
    const cancelOnAbort = (): void => {
      if (!createdAnalysisId) return;
      void doFetch(`${baseUrl}/v1/analyses/${encodeURIComponent(createdAnalysisId)}/cancel`, {
        method: 'POST',
        headers: { authorization: `Bearer ${cfg.token}` },
        signal: AbortSignal.timeout(2000)
      }).catch(() => undefined);
    };
    signal.addEventListener('abort', cancelOnAbort, { once: true });

    try {
      const analyzeRes = await doFetch(`${baseUrl}/v1/analyses`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${cfg.token}`,
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          audio_ref: audioRef,
          profile: 'environment',
          idempotency_key: `env:${meta.callId}:${meta.windowIndex}`,
          wait_ms: waitMs
        }),
        signal: mergedSignal
      });
      if (!analyzeRes.ok) {
        throw new Error(`oido environment analyze failed (${analyzeRes.status})`);
      }
      const body = (await analyzeRes.json()) as OidoEnvironmentResponse;
      createdAnalysisId = typeof body.analysis_id === 'string' ? body.analysis_id : null;
      if (signal.aborted) {
        cancelOnAbort();
        throw new Error('environment analysis aborted');
      }
      if (!createdAnalysisId || body.state !== 'ready' || !body.environment) {
        // 到限未完成：主动取消尚未完成的后台任务，本窗口如实记覆盖缺口，不拖住主通话
        cancelOnAbort();
        throw new Error(`oido environment analysis not ready (${body.state ?? 'unknown'})`);
      }
      const rawEvents = Array.isArray(body.environment.events) ? body.environment.events : [];
      const events: EnvironmentAnalysisEvent[] = [];
      for (const item of rawEvents) {
        if (typeof item.cls !== 'string' || !item.cls) continue;
        const duration = item.duration === 'continuous' ? 'continuous' : 'short';
        const uncertainty = item.uncertainty === 'low' || item.uncertainty === 'medium' || item.uncertainty === 'high'
          ? item.uncertainty
          : 'high';
        events.push({
          cls: item.cls,
          startMs: typeof item.start_ms === 'number' && Number.isFinite(item.start_ms) ? item.start_ms : 0,
          endMs: typeof item.end_ms === 'number' && Number.isFinite(item.end_ms) ? item.end_ms : 0,
          duration,
          uncertainty
        });
      }
      return { analysisId: createdAnalysisId, events };
    } finally {
      signal.removeEventListener('abort', cancelOnAbort);
    }
  };
}
