import { buildWav, transcodeToWav16k } from '@siren/audio';
import {
  ProviderError, type AsrProvider, type AsrStream, type AsrStreamHandlers,
  type BatchAudioInput, type StreamAsrOptions, type TranscriptResult
} from '@siren/contracts';
import WebSocket from 'ws';

const MODEL = 'Qwen3-ASR-1.7B';

function failed(message: string): ProviderError {
  return new ProviderError('asr_failed', 'local-asr', message);
}

function transcript(text: string, durationMs: number, language: string, final: boolean): TranscriptResult {
  // The model revises the complete hypothesis for this physical stream. The caller owns cross-stream assembly.
  return {
    text, language, durationMs, finality: final ? 'final' : undefined,
    segments: text ? [{ key: 'utterance', text, definite: final }] : []
  };
}

export class LocalAsrProvider implements AsrProvider {
  readonly model = MODEL;
  private readonly origin: string;

  constructor(baseUrl: string, private readonly connectTimeoutMs: number, private readonly useHotwords = false) {
    const url = new URL(baseUrl);
    if (url.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(url.hostname) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
      throw new Error('LOCAL_ASR_URL 必须是本机回环 HTTP 服务地址');
    }
    this.origin = url.origin;
  }

  async ready(): Promise<boolean> {
    try {
      const response = await fetch(this.origin + '/health', { signal: AbortSignal.timeout(1000), redirect: 'error' });
      if (!response.ok) return false;
      const data = await response.json() as { ready?: boolean; model?: string; speech_gate?: string };
      return data.ready === true && data.model === MODEL && data.speech_gate === 'silero-v6.2.1';
    } catch { return false; }
  }

  async transcribe(input: BatchAudioInput, signal?: AbortSignal): Promise<TranscriptResult> {
    signal?.throwIfAborted();
    if (!input.audio.length) throw new ProviderError('invalid_audio', 'local-asr', '语音文件为空');
    const language = input.language || 'zh-CN';
    let wav: Buffer;
    try {
      wav = /^(audio\/)?(pcm|s16le)(;|$)/i.test(input.format)
        ? buildWav(input.audio, 16000)
        : await transcodeToWav16k(input.audio, undefined, 15000, signal);
    } catch (error) {
      signal?.throwIfAborted();
      throw new ProviderError('invalid_audio', 'local-asr', '语音文件解码失败', error);
    }
    const timeout = AbortSignal.timeout(120000);
    const url = new URL('/transcribe', this.origin);
    url.searchParams.set('language', language);
    try {
      const response = await fetch(url, {
        method: 'POST', headers: { 'content-type': 'audio/wav' }, body: new Uint8Array(wav),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout, redirect: 'error'
      });
      if (!response.ok) throw failed('本地语音识别未完成');
      const data = await response.json() as { text?: string; duration_ms?: number };
      if (typeof data.text !== 'string' || typeof data.duration_ms !== 'number' || !Number.isFinite(data.duration_ms) || data.duration_ms < 0) {
        throw failed('本地语音识别未返回有效终稿');
      }
      return transcript(data.text, data.duration_ms, language, true);
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof ProviderError) throw error;
      throw new ProviderError(timeout.aborted ? 'provider_timeout' : 'provider_unavailable', 'local-asr', '本地语音识别服务暂不可用', error);
    }
  }

  createStream(options: StreamAsrOptions, handlers: AsrStreamHandlers): Promise<AsrStream> {
    const url = new URL('/stream', this.origin);
    url.protocol = 'ws:';
    const socket = new WebSocket(url, { handshakeTimeout: this.connectTimeoutMs, maxPayload: 256 * 1024 });
    const language = options.language || 'zh-CN';
    return new Promise((resolve, reject) => {
      let ready = false;
      let ending = false;
      let closed = false;
      let audioBytes = 0;
      let resolveFinal!: (value: TranscriptResult) => void;
      let rejectFinal!: (reason: ProviderError) => void;
      const final = new Promise<TranscriptResult>((resolve, reject) => { resolveFinal = resolve; rejectFinal = reject; });
      // A disconnect can precede the call owner's end(). Keep the rejection for that later caller.
      void final.catch(() => {});
      const stop = (error: ProviderError, notify = true): void => {
        if (closed) return;
        closed = true;
        clearTimeout(timer);
        socket.terminate();
        if (ready && notify) handlers.onError?.(error);
        reject(error);
        rejectFinal(error);
      };
      const timer = setTimeout(() => stop(new ProviderError('provider_timeout', 'local-asr', '本地识别握手超时')), this.connectTimeoutMs);
      timer.unref();
      const stream: AsrStream = {
        feed(pcm) {
          if (!closed && !ending && pcm.length) {
            audioBytes += pcm.length;
            socket.send(pcm);
          }
        },
        end() {
          if (!closed && !ending) {
            ending = true;
            socket.send(JSON.stringify({ type: 'end' }));
          }
          return final;
        },
        abort() { stop(failed('已取消本地识别'), false); }
      };
      socket.once('open', () => socket.send(JSON.stringify({ language, hotwords: this.useHotwords ? options.hotwords ?? [] : [] })));
      socket.on('error', () => stop(new ProviderError('provider_unavailable', 'local-asr', '本地识别连接失败')));
      socket.once('close', () => stop(failed('本地识别连接提前结束')));
      socket.on('message', (raw, binary) => {
        if (closed) return;
        try {
          if (binary) throw failed('响应类型错误');
          const frame = JSON.parse(raw.toString());
          if (!ready && frame?.type === 'ready' && frame.model === MODEL) {
            ready = true;
            clearTimeout(timer);
            resolve(stream);
            return;
          }
          if (!ready || typeof frame?.text !== 'string') throw failed('本地识别响应无效');
          const isFinal = frame.type === 'final' && ending;
          if (!isFinal && frame.type !== 'partial') throw failed('本地识别响应顺序无效');
          const value = transcript(frame.text, Math.round(audioBytes / 32), language, isFinal);
          handlers.onResult?.({ text: value.text, segments: value.segments });
          if (isFinal) {
            closed = true;
            resolveFinal(value);
            socket.close();
          }
        } catch { stop(failed('本地识别未返回有效结果')); }
      });
    });
  }
}
