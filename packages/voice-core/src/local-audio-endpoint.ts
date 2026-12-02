import { detectExplicitWait, detectIncomplete, type EndpointJudge, type EndpointJudgeInput, type EndpointVerdict } from './handoff-controller.ts';

export const LIVEKIT_MINI_MODEL = 'livekit/turn-detector-v1.1-mini';
export const TEXT_EOU_MODEL = 'FireRedTeam/FireRedChat-turn-detector@1a53b214-multilingual';
export const DEFAULT_LOCAL_EOU_URL = 'http://127.0.0.1:8795/v1/end-of-turn';

function localEndpointUrl(value: string): URL {
  const url = new URL(value);
  if (url.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(url.hostname) ||
      url.username || url.password || url.search || url.hash) {
    throw new Error('Local acoustic endpoint requires a loopback HTTP URL');
  }
  return url;
}

/** Inspect the loaded model without running inference or warming it as a side effect. */
export async function localEndpointReady(value = DEFAULT_LOCAL_EOU_URL): Promise<boolean> {
  try {
    const url = new URL('/health/ready', localEndpointUrl(value));
    const res = await fetch(url, { signal: AbortSignal.timeout(400), redirect: 'error' });
    if (!res.ok) return false;
    const state = await res.json() as Record<string, unknown>;
    return state.ready === true && state.model === LIVEKIT_MINI_MODEL && state.runtime === '0.3.0' &&
      state.text_model === TEXT_EOU_MODEL && state.rate === 16_000 && state.max_samples === 32_000;
  } catch {
    return false;
  }
}

/** Audio evidence only. The worker has no turn state and never sees a transcript. */
export class LocalAudioEndpointJudge implements EndpointJudge {
  readonly audioWindowSamples = 32_000;
  degraded = true;
  private readonly url: URL;

  constructor(url: string, private readonly timeoutMs: number) {
    this.url = localEndpointUrl(url);
  }

  judge(input: EndpointJudgeInput): EndpointVerdict {
    if (detectExplicitWait(input.text)) return 'explicit_wait';
    return detectIncomplete(input.text) ? 'incomplete' : 'uncertain';
  }

  async finalText(input: EndpointJudgeInput, language: string, signal: AbortSignal): Promise<EndpointVerdict> {
    if (!/^(zh|en)(-|$)/i.test(language)) return 'complete';
    try {
      const response = await fetch(new URL('/v1/end-of-turn/text', this.url), {
        method: 'POST', redirect: 'error', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: input.text.slice(-4096) }),
        signal: AbortSignal.any([signal, AbortSignal.timeout(this.timeoutMs)])
      });
      if (!response.ok) throw new Error('text_eou_unavailable');
      const { model, probability, threshold } = await response.json() as Record<string, unknown>;
      if (model !== TEXT_EOU_MODEL || typeof probability !== 'number' || !Number.isFinite(probability) ||
          probability < 0 || probability > 1 || typeof threshold !== 'number' || !(threshold > 0 && threshold < 1)) {
        throw new Error('invalid_text_eou_evidence');
      }
      this.degraded = false;
      return probability > threshold ? 'complete' : 'incomplete';
    } catch {
      if (!signal.aborted) this.degraded = true;
      return 'uncertain';
    }
  }

  async judgeAsync(input: EndpointJudgeInput, signal?: AbortSignal): Promise<EndpointVerdict> {
    const audio = input.audio;
    if (!audio || audio.pcm.length === 0 || signal?.aborted) return 'uncertain';
    try {
      const timeout = AbortSignal.timeout(this.timeoutMs);
      const response = await fetch(this.url, {
        method: 'POST', redirect: 'error',
        headers: {
          'content-type': 'application/octet-stream',
          'x-turn-samples': String(audio.turnSamples), 'x-language': audio.language
        },
        body: new Uint8Array(audio.pcm),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout
      });
      if (!response.ok) throw new Error('local_eou_unavailable');
      const { model, probability, threshold } = await response.json() as Record<string, unknown>;
      if (model !== LIVEKIT_MINI_MODEL || typeof probability !== 'number' || typeof threshold !== 'number' ||
          !Number.isFinite(probability) || !Number.isFinite(threshold) || probability < 0 || probability > 1 || threshold <= 0 || threshold > 1) {
        throw new Error('invalid_local_eou_evidence');
      }
      if (signal?.aborted) return 'uncertain';
      this.degraded = false;
      return probability >= threshold ? 'complete' : 'incomplete';
    } catch {
      if (!signal?.aborted) this.degraded = true;
      return 'uncertain';
    }
  }
}
