/**
 * oído 环境观察适配器（S → O，复审 D12 加固）：
 * - 窗口 16k mono PCM16 以 retention=temporary 经 /v1/audio:ingest 写入 O 的 siren 短期资产；
 * - POST /v1/analyses 携带稳定 idempotency_key 与按 (callId, captureId) 隔离的 scope_key；
 * - 挂断/静音触发 signal.abort 时，即使尚未收到 analysis_id，也立即调用 /v1/analyses:cancel-by-key
 *   （带 purge_temporary=true）贯穿 O 真实任务并清理临时原音与解码变体，且等待清理完成；
 * - 正常消费完结果（或异常/超时）后立即发起清理；只有正本可核实的终态才报告已清理，
 *   未确认结果沿原键补查并由 O 的短期资产恢复/清扫机制收口。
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

interface OidoIngestResponse {
  audio_id?: string;
}

type TemporaryAudioState = 'purged' | 'cancelled_before_ingest' | 'pending_cleanup' | 'retained' | 'not_temporary' | 'unknown' | 'unsupported';

interface OidoEnvironmentResponse {
  analysis_id?: string;
  state?: string;
  environment?: {
    method?: string;
    model_version?: string;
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
  return raw.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 48) || 'call';
}

export function createOidoEnvironmentAnalyzer(cfg: OidoEnvironmentAdapterConfig): EnvironmentAnalyzer {
  const baseUrl = cfg.baseUrl.replace(/\/$/, '');
  const principal = cfg.principal ?? 'siren';
  const waitMs = cfg.waitMs ?? 4000;
  const timeoutMs = cfg.timeoutMs ?? 8000;
  const doFetch = cfg.fetchImpl ?? fetch;

  return async ({ pcm, meta }, signal): Promise<EnvironmentAnalysisResult> => {
    signal.throwIfAborted();
    const callPart = sanitizeIdPart(meta.callId);
    const capPart = sanitizeIdPart(meta.captureId ?? 'cap0');
    const audioRef = `${principal}:env_${callPart}_${capPart}_${meta.windowIndex}`;
    const idempotencyKey = `env:${callPart}:${capPart}:${meta.windowIndex}`;
    const scopeKey = `call:${callPart}:cap:${capPart}`;
    const wav = buildWav(pcm, 16000);
    const mergedSignal = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);

    let ingestedAudioId: string | null = null;
    let createdAnalysisId: string | null = null;
    let cancelPromise: Promise<TemporaryAudioState> | null = null;

    const deleteTempAudio = async (): Promise<boolean> => {
      if (!ingestedAudioId) return false;
      const response = await doFetch(`${baseUrl}/v1/audio/${encodeURIComponent(ingestedAudioId)}`, {
        method: 'DELETE',
        headers: { authorization: `Bearer ${cfg.token}` },
        signal: AbortSignal.timeout(2000)
      }).catch(() => null);
      if (!response?.ok) return false;
      const receipt = await response.json().catch(() => null) as {audio_id?: string; lifecycle?: string} | null;
      return receipt?.audio_id === ingestedAudioId && (receipt.lifecycle === 'tombstoned' || receipt.lifecycle === 'already_gone');
    };

    const cancelByKey = async (): Promise<TemporaryAudioState> => {
      // The original reference also covers an upload whose response (or final
      // metadata commit) has not arrived. The O owner persists that fact.
      const byKeyRes = await doFetch(`${baseUrl}/v1/analyses:cancel-by-key`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${cfg.token}`,
            'content-type': 'application/json'
          },
          body: JSON.stringify({
            idempotency_key: idempotencyKey,
            scope_key: scopeKey,
            audio_ref: audioRef,
            purge_temporary: true
          }),
          signal: AbortSignal.timeout(2500)
      }).catch(() => null);
      if (byKeyRes?.status === 404) return 'unsupported';
      if (!byKeyRes?.ok) return 'unknown';
      const receipt = await byKeyRes.json().catch(() => null) as {temporary_audio_state?: TemporaryAudioState} | null;
      const state = receipt?.temporary_audio_state;
      return state && ['purged','cancelled_before_ingest','pending_cleanup','retained','not_temporary'].includes(state) ? state : 'unknown';
    };

    const cancelAndPurge = (): Promise<TemporaryAudioState> => {
      if (cancelPromise) return cancelPromise;
      cancelPromise = (async () => {
        let state = await cancelByKey();
        // A lost acknowledgement or pending cleanup is not a terminal
        // success. Reconfirm once using exactly the original operation/ref.
        if (state === 'unknown' || state === 'pending_cleanup') state = await cancelByKey();
        // Only an explicit old-route response permits the legacy fallback;
        // don't turn an unknown key cancellation into whole-asset deletion.
        if (state === 'unsupported') {
          if (createdAnalysisId) {
            await doFetch(`${baseUrl}/v1/analyses/${encodeURIComponent(createdAnalysisId)}/cancel`, {
              method: 'POST',
              headers: { authorization: `Bearer ${cfg.token}` },
              signal: AbortSignal.timeout(2000)
            }).catch(() => undefined);
          }
          return await deleteTempAudio() ? 'purged' : 'unknown';
        }
        return state;
      })();
      return cancelPromise;
    };

    const onAbort = (): void => {
      void cancelAndPurge();
    };
    signal.addEventListener('abort', onAbort, { once: true });

    try {
      const ingestRes = await doFetch(`${baseUrl}/v1/audio:ingest`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${cfg.token}`,
          'x-oido-audio-ref': audioRef,
          'x-oido-mime': 'audio/wav',
          'x-oido-retention': 'temporary',
          'content-type': 'audio/wav'
        },
        body: new Uint8Array(wav),
        signal: mergedSignal
      });
      if (!ingestRes.ok) {
        throw new Error(`oido ingest failed (${ingestRes.status})`);
      }
      const ingestBody = (await ingestRes.json().catch(() => ({}))) as OidoIngestResponse;
      ingestedAudioId = typeof ingestBody.audio_id === 'string' ? ingestBody.audio_id : null;
      if (signal.aborted) {
        await cancelAndPurge();
        throw new Error('environment analysis aborted');
      }

      const analyzeRes = await doFetch(`${baseUrl}/v1/analyses`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${cfg.token}`,
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          audio_ref: audioRef,
          profile: 'environment',
          idempotency_key: idempotencyKey,
          scope_key: scopeKey,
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
        await cancelAndPurge();
        throw new Error('environment analysis aborted');
      }
      if (!createdAnalysisId || body.state !== 'ready' || !body.environment) {
        await cancelAndPurge();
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
      // 正常消费完结果：立即删除短期环境资产与解码变体，绝不落成长期资产；
      // O 侧独立保留 TTL 内的无原音证据摘要，同时把方法/模型版本完整交付给 S/E（R09）
      const rawAudioPurged = await deleteTempAudio() || await cancelAndPurge() === 'purged';
      return {
        analysisId: createdAnalysisId,
        events,
        ...(typeof body.environment.method === 'string' && body.environment.method ? { method: body.environment.method } : {}),
        ...(typeof body.environment.model_version === 'string' && body.environment.model_version ? { modelVersion: body.environment.model_version } : {}),
        // False means the purge was not confirmed; O's persisted deletion
        // intent/temporary retention sweeper owns recovery of any remainder.
        rawAudioPurged
      };
    } catch (error) {
      await cancelAndPurge();
      throw error;
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  };
}
