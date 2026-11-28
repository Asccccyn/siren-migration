/**
 * S → O 本地声纹核验适配器（裁定 1）：
 * - 用户回合提交前，将本次上行 PCM 打包为 16k WAV 交给 oído `/v1/speakers/verify` 与本地声纹比对；
 * - 若 oído 确认与本人声纹不符（status === 'bystander'），Siren 不将其作为本人发言送入主模型，
 *   而是作废本回合（恢复暂停的播放）并产生一条 `nearby_speech` 环境观察（“旁边有人在说话”）；
 * - 若 oído 不可达、超时、未注册本地声纹（no_enrollment）或语音过短（too_short），一律 fail-open
 *   放行（绝不误拦用户正常说话）。
 */
import { buildWav } from '@siren/audio';

export interface SpeakerVerifyResult {
  status: 'owner' | 'bystander' | 'unknown';
  score?: number;
}

export type SpeakerVerifier = (pcm: Buffer[], sampleRate: number) => Promise<SpeakerVerifyResult>;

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

  return async (pcm: Buffer[], sampleRate: number): Promise<SpeakerVerifyResult> => {
    const joined = Buffer.concat(pcm);
    if (joined.length === 0) return { status: 'unknown' };
    const wav = buildWav(joined, sampleRate);
    try {
      const qs = new URLSearchParams({ speaker_id: speakerId, threshold: String(threshold) });
      const res = await fetchFn(`${baseUrl}/v1/speakers/verify?${qs.toString()}`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${config.token}`,
          'Content-Type': 'audio/wav'
        },
        body: new Uint8Array(wav),
        signal: AbortSignal.timeout(waitMs)
      });
      if (!res.ok) return { status: 'unknown' };
      const body = (await res.json()) as { status?: unknown; score?: unknown };
      const score = typeof body.score === 'number' && Number.isFinite(body.score) ? body.score : undefined;
      if (body.status === 'bystander') return { status: 'bystander', ...(score !== undefined ? { score } : {}) };
      if (body.status === 'matched') return { status: 'owner', ...(score !== undefined ? { score } : {}) };
      return { status: 'unknown', ...(score !== undefined ? { score } : {}) };
    } catch {
      return { status: 'unknown' }; // fail-open：绝不因 oído 不可达阻断通话
    }
  };
}
