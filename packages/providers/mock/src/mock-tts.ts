/**
 * Mock TTS：生成确定性的 PCM/WAV 音频，开发与测试使用。
 * 可注入故障用于验证降级链路（规范第 40 节）。
 */
import {
  ProviderError,
  REALTIME_OUTPUT_SAMPLE_RATE,
  type BatchTtsProvider,
  type PcmChunk,
  type StreamTtsProvider,
  type TtsAudioResult,
  type TtsRequest
} from '@siren/contracts';
import { buildWav, chunkPcm16, pcmDurationMs, samplesForDuration } from '@siren/audio';

export interface MockTtsFaults {
  failStream?: boolean;
  failBatch?: boolean;
  /** 流式产出多少个 chunk 后再失败（0 = 立刻） */
  failStreamAfterChunks?: number;
  /** 模拟预算终止：流正常结束但标记 truncated */
  truncated?: boolean;
  /** 合成耗时（ms；模拟推理延迟） */
  delayMs?: number;
  /** 首个 chunk 之前的延迟（ms；模拟首音延迟） */
  firstChunkDelayMs?: number;
}

/** 按文本长度生成低幅正弦“语音”PCM（约 60ms/字） */
export function generateMockPcm(text: string, sampleRate: number, freq = 220, amplitude = 0.18): Buffer {
  const samples = samplesForDuration(sampleRate, Math.max(text.length, 1) * 60);
  const out = Buffer.allocUnsafe(samples * 2);
  for (let i = 0; i < samples; i++) {
    const envelope = amplitude * Math.min(i / (sampleRate * 0.02), 1);
    const value = Math.sin((2 * Math.PI * freq * i) / sampleRate) * envelope;
    out.writeInt16LE(Math.round(value * 0x7fff * 0.5), i * 2);
  }
  return out;
}

export class MockTtsProvider implements BatchTtsProvider, StreamTtsProvider {
  readonly calls: { batchCount: number; streamCount: number } = { batchCount: 0, streamCount: 0 };
  readonly synthesizedTexts: string[] = [];
  faults: MockTtsFaults = {};

  async synthesize(request: TtsRequest, signal?: AbortSignal): Promise<TtsAudioResult> {
    signal?.throwIfAborted();
    this.calls.batchCount++;
    if (this.faults.failBatch) {
      throw new ProviderError('tts_failed', 'mock-tts', 'mock batch tts failure');
    }
    const sampleRate = request.sampleRate ?? REALTIME_OUTPUT_SAMPLE_RATE;
    const text = request.ttsScript ?? request.text;
    this.synthesizedTexts.push(text);
    if (this.faults.delayMs) await sleep(this.faults.delayMs);
    const completeness = this.faults.truncated ? 'truncated' : 'complete';
    const pcm = generateMockPcm(text, sampleRate);
    if (request.format === 'pcm') {
      return { audio: pcm, format: 'pcm', sampleRate, durationMs: pcmDurationMs(pcm.length, sampleRate), completeness };
    }
    // Mock 无 MP3 编码器：以 WAV 容器承载 PCM，content-type 如实标注
    return { audio: buildWav(pcm, sampleRate), format: 'wav', sampleRate, durationMs: pcmDurationMs(pcm.length, sampleRate), completeness };
  }

  async *synthesizeStream(request: TtsRequest, signal?: AbortSignal): AsyncGenerator<PcmChunk> {
    this.calls.streamCount++;
    const sampleRate = request.sampleRate ?? REALTIME_OUTPUT_SAMPLE_RATE;
    const text = request.ttsScript ?? request.text;
    this.synthesizedTexts.push(text);
    const pcm = generateMockPcm(text, sampleRate);
    const frames = chunkPcm16(pcm, samplesForDuration(sampleRate, 20));
    let sent = 0;
    if (this.faults.firstChunkDelayMs) await sleep(this.faults.firstChunkDelayMs);
    for (const frame of frames) {
      if (signal?.aborted) {
        // 模拟真 streaming provider 的取消：立即停止产出
        throw new ProviderError('tts_failed', 'mock-tts', 'mock stream tts aborted');
      }
      if (this.faults.failStream && sent >= (this.faults.failStreamAfterChunks ?? 0)) {
        throw new ProviderError('tts_failed', 'mock-tts', 'mock stream tts failure');
      }
      sent++;
      yield {
        audio: frame,
        sampleRate,
        ...(sent === frames.length && !this.faults.truncated
          ? { finish: { completeness: 'complete' as const } }
          : sent === frames.length
            ? { finish: { completeness: 'truncated' as const, reason: 'mock_frame_limit' } }
            : {})
      };
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
