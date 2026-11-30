/**
 * 腾讯云录音文件识别极速版（POST https://asr.cloud.tencent.com/asr/flash/v1/<appid>）。
 * 用于普通语音条（BatchAsrProvider）转写，使电话实时识别与语音条文件转写统一走腾讯 ASR，
 * 失败时绝不静默回退火山 ASR。
 *
 * 官方协议要点：
 * - POST 音频二进制直传（Body = 原始音频字节），Authorization = Base64(HmacSHA1(POST<host><path>?<sortedQuery>, SecretKey))
 * - 支持 voice_format：wav / pcm / ogg-opus / speex / silk / mp3 / m4a / aac / amr
 * - 浏览器 MediaRecorder 产出的 webm 容器自动经本机 ffmpeg 无临时文件转码为 16k mono WAV 再上传
 * - 响应 JSON：{ code: 0, message, request_id, audio_duration, flash_result: [{ text, channel_id, sentence_list: [...] }] }
 */
import { spawn } from 'node:child_process';
import {
  ProviderError,
  type AsrSegment,
  type BatchAsrProvider,
  type BatchAudioInput,
  type TranscriptResult
} from '@siren/contracts';
import type { Logger } from '@siren/telemetry';
import { buildFlashSignedRequest } from './signature.ts';

export interface TencentBatchAsrConfig {
  appId: string;
  secretId: string;
  secretKey: string;
  /** 形如 https://asr.cloud.tencent.com/asr/flash/v1 */
  endpointUrl: string;
  engineType: string;
  hotwordId?: string;
  timeoutMs: number;
  /** 可选自定义 ffmpeg 路径（默认 ffmpeg，找不到时回退 /opt/homebrew/bin/ffmpeg） */
  ffmpegPath?: string;
  fetchImpl?: typeof fetch;
}

interface TencentFlashSentence {
  text?: string;
  start_time?: number;
  end_time?: number;
  speaker_id?: number;
}

interface TencentFlashChannelResult {
  text?: string;
  channel_id?: number;
  sentence_list?: TencentFlashSentence[];
}

interface TencentFlashResponse {
  code?: number;
  message?: string;
  request_id?: string;
  audio_duration?: number;
  flash_result?: TencentFlashChannelResult[];
}

const DIRECT_TENCENT_FORMATS = new Set([
  'wav',
  'pcm',
  'ogg-opus',
  'speex',
  'silk',
  'mp3',
  'm4a',
  'aac',
  'amr'
]);

/** 把常见 MIME / 扩展名归一化为腾讯极速版支持的 voice_format；不支持的容器（如 webm）标为 needsTranscode */
export function normalizeTencentVoiceFormat(format: string): { voiceFormat: string; needsTranscode: boolean } {
  const cleaned = format.toLowerCase().split(';')[0]!.trim().replace(/^audio\//, '');
  if (cleaned === 'mpeg') return { voiceFormat: 'mp3', needsTranscode: false };
  if (cleaned === 'mp4' || cleaned === 'x-m4a') return { voiceFormat: 'm4a', needsTranscode: false };
  if (cleaned === 'wave' || cleaned === 'x-wav') return { voiceFormat: 'wav', needsTranscode: false };
  if (cleaned === 'ogg' || cleaned === 'opus' || cleaned === 'ogg-opus') return { voiceFormat: 'ogg-opus', needsTranscode: false };
  if (DIRECT_TENCENT_FORMATS.has(cleaned)) return { voiceFormat: cleaned, needsTranscode: false };
  if (cleaned === 'webm' || cleaned === 'x-matroska' || cleaned === 'mkv' || cleaned === 'flac') {
    return { voiceFormat: 'wav', needsTranscode: true };
  }
  return { voiceFormat: cleaned || 'wav', needsTranscode: false };
}

export class TencentBatchAsrProvider implements BatchAsrProvider {
  private readonly doFetch: typeof fetch;

  constructor(
    private readonly config: TencentBatchAsrConfig,
    private readonly logger?: Logger
  ) {
    this.doFetch = config.fetchImpl ?? fetch;
  }

  async transcribe(input: BatchAudioInput, signal?: AbortSignal): Promise<TranscriptResult> {
    if (input.audio.length === 0) {
      throw new ProviderError('invalid_audio', 'tencent-asr', 'empty audio input');
    }
    signal?.throwIfAborted();
    const normalized = normalizeTencentVoiceFormat(input.format);
    let payloadAudio = input.audio;
    const voiceFormat = normalized.voiceFormat;
    if (normalized.needsTranscode) {
      payloadAudio = await transcodeToWav16k(input.audio, this.config.ffmpegPath, Math.min(this.config.timeoutMs, 15000), signal);
    }

    const signed = buildFlashSignedRequest({
      appId: this.config.appId,
      secretId: this.config.secretId,
      secretKey: this.config.secretKey,
      endpointUrl: this.config.endpointUrl,
      engineType: this.config.engineType,
      voiceFormat,
      hotwordId: this.config.hotwordId || undefined
    });

    let response: Response;
    try {
      response = await this.doFetch(signed.url, {
        method: 'POST',
        headers: {
          Authorization: signed.authorization,
          'Content-Type': 'application/octet-stream'
        },
        body: new Uint8Array(payloadAudio),
        signal: signal
          ? AbortSignal.any([signal, AbortSignal.timeout(this.config.timeoutMs)])
          : AbortSignal.timeout(this.config.timeoutMs)
      });
    } catch (error) {
      signal?.throwIfAborted();
      const isTimeout = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
      throw new ProviderError(
        isTimeout ? 'provider_timeout' : 'provider_unavailable',
        'tencent-asr',
        isTimeout ? 'tencent flash asr request timed out' : 'tencent flash asr request failed',
        error
      );
    }

    if (!response.ok) {
      throw new ProviderError('asr_failed', 'tencent-asr', `tencent flash asr http ${response.status}`);
    }

    const payload = (await response.json().catch(() => null)) as TencentFlashResponse | null;
    signal?.throwIfAborted();
    if (!payload || typeof payload !== 'object') {
      throw new ProviderError('asr_failed', 'tencent-asr', 'tencent flash asr returned malformed JSON');
    }
    if (payload.code !== 0) {
      throw new ProviderError(
        'asr_failed',
        'tencent-asr',
        `tencent flash asr error ${payload.code ?? 'missing'}: ${String(payload.message ?? '')}`.trim()
      );
    }

    const channels = Array.isArray(payload.flash_result) ? payload.flash_result : [];
    const segments: AsrSegment[] = [];
    const textParts: string[] = [];
    let maxEndMs = 0;

    for (let chIndex = 0; chIndex < channels.length; chIndex++) {
      const ch = channels[chIndex]!;
      const sentences = Array.isArray(ch.sentence_list) ? ch.sentence_list : [];
      if (sentences.length > 0) {
        for (let sIndex = 0; sIndex < sentences.length; sIndex++) {
          const s = sentences[sIndex]!;
          const sText = typeof s.text === 'string' ? s.text : '';
          const startMs = typeof s.start_time === 'number' && Number.isFinite(s.start_time) ? s.start_time : undefined;
          const endMs = typeof s.end_time === 'number' && Number.isFinite(s.end_time) ? s.end_time : undefined;
          if (endMs !== undefined) maxEndMs = Math.max(maxEndMs, endMs);
          segments.push({
            key: `ch${ch.channel_id ?? chIndex}_s${sIndex}`,
            text: sText,
            definite: true,
            ...(startMs !== undefined ? { startMs } : {}),
            ...(endMs !== undefined ? { endMs } : {})
          });
        }
      }
      const chText = typeof ch.text === 'string' && ch.text.length > 0
        ? ch.text
        : sentences.map((s) => s.text ?? '').join('');
      if (chText) textParts.push(chText);
    }

    const text = textParts.join('').trim();
    const durationMs =
      typeof payload.audio_duration === 'number' && Number.isFinite(payload.audio_duration) && payload.audio_duration >= 0
        ? Math.round(payload.audio_duration)
        : Math.round(maxEndMs);

    this.logger?.info('tencent_asr_batch_completed', {
      engine_type: signed.engineType,
      voice_format: voiceFormat,
      transcoded: normalized.needsTranscode,
      request_id: payload.request_id ?? null,
      duration_ms: durationMs
    });

    return {
      text,
      language: input.language ?? 'zh-CN',
      durationMs,
      finality: 'final',
      segments
    };
  }
}

async function transcodeToWav16k(audio: Buffer, ffmpegPath: string | undefined, timeoutMs: number, signal?: AbortSignal): Promise<Buffer> {
  const candidates = ffmpegPath ? [ffmpegPath] : ['ffmpeg', '/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg'];
  let lastError: unknown;
  for (const bin of candidates) {
    try {
      return await runFfmpegPipe(bin, audio, timeoutMs, signal);
    } catch (error) {
      signal?.throwIfAborted();
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
        lastError = error;
        continue;
      }
      throw new ProviderError('invalid_audio', 'tencent-asr', 'failed to transcode audio to wav for tencent flash asr', error);
    }
  }
  throw new ProviderError('invalid_audio', 'tencent-asr', 'ffmpeg not available to transcode audio for tencent flash asr', lastError);
}

function runFfmpegPipe(bin: string, input: Buffer, timeoutMs: number, signal?: AbortSignal): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const child = spawn(bin, ['-hide_banner', '-loglevel', 'error', '-i', 'pipe:0', '-ar', '16000', '-ac', '1', '-f', 'wav', 'pipe:1'], {
      stdio: ['pipe', 'pipe', 'pipe']
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let stop: { reason: unknown } | undefined;
    let childError: Error | undefined;
    const requestStop = (reason: unknown) => {
      if (stop) return;
      stop = { reason };
      clearTimeout(timer);
      child.kill('SIGKILL');
    };
    const timer = setTimeout(() => requestStop(new Error('ffmpeg transcode timed out')), timeoutMs);
    timer.unref?.();
    const onAbort = () => requestStop(signal?.reason);

    child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
    child.once('error', (err) => { childError = err; });
    child.once('close', (code) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      // 发出停止信号后等子进程与管道实际关闭，再确认转码生命周期结束。
      if (stop) { reject(stop.reason); return; }
      if (childError) { reject(childError); return; }
      const out = Buffer.concat(stdout);
      if (code === 0 && out.length > 44) {
        resolve(out);
      } else {
        reject(new Error(`ffmpeg exited ${code}: ${Buffer.concat(stderr).toString('utf8').slice(0, 200)}`));
      }
    });
    child.stdin.on('error', () => { /* ignore EPIPE if ffmpeg exits early */ });
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();
    child.stdin.end(input);
  });
}
