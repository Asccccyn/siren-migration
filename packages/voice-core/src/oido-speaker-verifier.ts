/**
 * S → O 本地声纹核验适配器（裁定 1 + 复审 D02/D03/D17）：
 * - 返回带来源/模型/有效语音时长/原因的只读身份证据，支持传入通话/回合取消信号；
 * - 绝不在适配器内把 unknown 偷换成 owner，由 InputCoordinator 统一决策发言权与提交门禁。
 */
import { buildWav } from '@siren/audio';

export interface SpeakerRange {
  from: number;
  to: number;
  status: 'owner' | 'bystander' | 'unknown' | 'quiet';
  speechEnd?: number;
  reason?: string;
}

/** Offsets are mono samples relative to this exact verify request. */
function readRanges(body: Record<string, unknown>, samples: number, rate: number): SpeakerRange[] | null {
  if (body.sample_rate_hz !== rate || body.sample_count !== samples || !Array.isArray(body.ranges)) return null;
  const ranges: SpeakerRange[] = [];
  let cursor = 0;
  for (const row of body.ranges) {
    if (!row || row.from !== cursor || !Number.isSafeInteger(row.to) || row.to <= cursor || row.to > samples) return null;
    if (!['matched', 'bystander', 'unknown', 'quiet'].includes(row.status)) return null;
    const status = row.status === 'matched' ? 'owner' : row.status;
    if (row.speech_end !== undefined && (!Number.isSafeInteger(row.speech_end) || row.speech_end < cursor || row.speech_end > row.to)) return null;
    ranges.push({ from: cursor, to: row.to, status, speechEnd: row.speech_end,
      reason: typeof row.reason === 'string' ? row.reason : undefined });
    cursor = row.to;
  }
  return cursor === samples && samples > 0 ? ranges : null;
}

export interface SpeakerVerifyResult {
  ranges?: SpeakerRange[];
  lookaheadSamples?: number;
  status: 'owner' | 'bystander' | 'unknown' | 'cancelled';
  score?: number;
  reason?: string;
  modelId?: string;
  effectiveSpeechMs?: number;
  audioDurationMs?: number;
}

export type SpeakerVerifier = (
  pcm: Buffer[],
  sampleRate: number,
  signal?: AbortSignal,
  purpose?: 'range' | 'final'
) => Promise<SpeakerVerifyResult>;

export interface OidoSpeakerVerifierConfig {
  baseUrl: string;
  token: string;
  speakerId?: string;
  threshold?: number;
  waitMs?: number;
  fetchImpl?: typeof fetch;
}

export function createOidoSpeakerVerifier(config: OidoSpeakerVerifierConfig): SpeakerVerifier {
  const baseUrl = config.baseUrl.replace(/\/$/, '');
  const fetchFn = config.fetchImpl ?? fetch;
  const speakerId = config.speakerId ?? 'owner';
  const threshold = config.threshold ?? 0.42;
  const waitMs = config.waitMs ?? 800;

  return async (pcm: Buffer[], sampleRate: number, signal?: AbortSignal, purpose?: 'range' | 'final'): Promise<SpeakerVerifyResult> => {
    if (signal?.aborted) return { status: 'cancelled', reason: 'aborted' };
    const joined = Buffer.concat(pcm);
    if (joined.length === 0) return { status: 'unknown', reason: 'empty_audio' };
    const wav = buildWav(joined, sampleRate);
    const timeoutSignal = AbortSignal.timeout(waitMs);
    const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
    try {
      const qs = new URLSearchParams({ speaker_id: speakerId, threshold: String(threshold) });
      const ranged = purpose === 'range';
      if (ranged) qs.set('range_evidence', '1');
      const res = await fetchFn(`${baseUrl}/v1/speakers/verify?${qs.toString()}`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${config.token}`,
          'Content-Type': 'audio/wav'
        },
        body: new Uint8Array(wav),
        signal: combinedSignal
      });
      if (signal?.aborted) return { status: 'cancelled', reason: 'aborted' };
      if (!res.ok) return { status: 'unknown', reason: `http_${res.status}` };
      const body = (await res.json()) as {
        status?: unknown;
        score?: unknown;
        reason?: unknown;
        model_id?: unknown;
        effective_speech_ms?: unknown;
        audio_duration_ms?: unknown;
      };
      const score = typeof body.score === 'number' && Number.isFinite(body.score) ? body.score : undefined;
      const reason = typeof body.reason === 'string' && body.reason ? body.reason : (typeof body.status === 'string' ? body.status : undefined);
      const modelId = typeof body.model_id === 'string' && body.model_id ? body.model_id : undefined;
      const effectiveSpeechMs = typeof body.effective_speech_ms === 'number' && Number.isFinite(body.effective_speech_ms) ? body.effective_speech_ms : undefined;
      const audioDurationMs = typeof body.audio_duration_ms === 'number' && Number.isFinite(body.audio_duration_ms) ? body.audio_duration_ms : undefined;
      const meta = {
        ...(score !== undefined ? { score } : {}),
        ...(reason !== undefined ? { reason } : {}),
        ...(modelId !== undefined ? { modelId } : {}),
        ...(effectiveSpeechMs !== undefined ? { effectiveSpeechMs } : {}),
        ...(audioDurationMs !== undefined ? { audioDurationMs } : {})
      };
      if (ranged && body.status === 'attributed') {
        const ranges = readRanges(body, joined.length / 2, sampleRate);
        if (!ranges) return { status: 'unknown', reason: 'invalid_range_evidence' };
        const voiced = ranges.filter(r => r.status !== 'quiet');
        const first = voiced[0]?.status;
        const status = first && first !== 'quiet' && voiced.every(r => r.status === first) ? first : 'unknown';
        const lookahead = (body as Record<string, unknown>).lookahead_samples;
        if (typeof lookahead !== 'number' || !Number.isSafeInteger(lookahead) || lookahead < 0 || lookahead > sampleRate) {
          return { status: 'unknown', reason: 'invalid_range_evidence' };
        }
        return { ...meta, status, ranges, lookaheadSamples: lookahead, reason: voiced.length ? (voiced[0]?.reason ?? status) : 'silent_or_empty' };
      }
      if (ranged && body.status === 'matched') return { status: 'unknown', reason: 'missing_range_evidence' };
      if (body.status === 'cancelled') return { status: 'cancelled', ...meta };
      if (body.status === 'bystander') return { status: 'bystander', ...meta };
      if (body.status === 'matched') return { status: 'owner', ...meta };
      return { status: 'unknown', ...meta };
    } catch {
      if (signal?.aborted) return { status: 'cancelled', reason: 'aborted' };
      return { status: 'unknown', reason: timeoutSignal.aborted ? 'timeout' : 'unreachable' };
    }
  };
}
