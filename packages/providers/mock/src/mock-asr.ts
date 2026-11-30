/**
 * Mock ASR：开发与测试使用，可脚本化结果快照/final 行为。
 * 生产环境禁止启用（config 层有守卫）。
 */
import {
  ProviderError,
  type AsrProvider,
  type AsrSegment,
  type AsrStream,
  type AsrStreamHandlers,
  type BatchAudioInput,
  type StreamAsrOptions,
  type TranscriptResult
} from '@siren/contracts';
import { pcmDurationMs, wavDurationMs } from '@siren/audio';

export interface MockAsrScript {
  /** 尾部未固定分句的连续快照（替换语义） */
  partials?: string[];
  final?: string;
  /** 终稿分句（多分句测试用）；缺省由 final 生成单条 definite 分句 */
  finalSegments?: AsrSegment[];
  /** end() 后延迟多久给出 final（ms） */
  finalDelayMs?: number;
  /** 让 transcribe / end() 抛错（测试 ASR 失败降级用） */
  failEnd?: boolean;
  /** 建连耗时（ms） */
  connectDelayMs?: number;
  /** 前几次 createStream 建连失败 */
  connectFailures?: number;
  finality?: 'final' | 'degraded';
  /** 每收到多少字节推进一次 partial 快照（默认 640） */
  partialEveryBytes?: number;
  /** 中间结果的分句是否已固定（模拟 provider 已输出 definite 分句） */
  partialsDefinite?: boolean;
  /** 各草稿快照出现的字节阈值（覆盖 partialEveryBytes；用于续说后才出现新草稿的场景） */
  partialAtBytes?: number[];
}

export class MockAsrProvider implements AsrProvider {
  readonly calls: { transcribeCount: number; streamsCreated: number } = {
    transcribeCount: 0,
    streamsCreated: 0
  };
  /** 测试可观察：每次 createStream 的 options（热词等） */
  readonly streamOptions: StreamAsrOptions[] = [];

  /** 可变脚本（测试可注入故障） */
  readonly script: MockAsrScript;

  constructor(script: MockAsrScript = {}) {
    this.script = {
      partials: ['嗯，', '嗯，我在'],
      final: '嗯，我在听，请讲。',
      finalDelayMs: 10,
      ...script
    };
  }

  transcribe(input: BatchAudioInput, signal?: AbortSignal): Promise<TranscriptResult> {
    signal?.throwIfAborted();
    this.calls.transcribeCount++;
    if (this.script.failEnd) {
      return Promise.reject(new ProviderError('asr_failed', 'mock-asr', 'mock asr failure'));
    }
    const duration = wavDurationMs(input.audio) ?? pcmDurationMs(input.audio.length, 16000);
    const text = this.script.final ?? '这是 Mock ASR 的识别结果。';
    return Promise.resolve({ text, language: input.language ?? 'zh-CN', durationMs: duration, finality: 'final', segments: [{ key: '0', text, definite: true }] });
  }

  async createStream(options: StreamAsrOptions, handlers: AsrStreamHandlers): Promise<AsrStream> {
    this.calls.streamsCreated++;
    this.streamOptions.push(options);
    if (this.script.connectDelayMs) await sleep(this.script.connectDelayMs);
    const failures = this.script.connectFailures ?? 0;
    if (failures > 0) {
      this.script.connectFailures = failures - 1;
      handlers.onError?.(new ProviderError('provider_unavailable', 'mock-asr', 'mock asr connect failure'));
      throw new ProviderError('provider_unavailable', 'mock-asr', 'mock asr connect failure');
    }
    return new MockAsrStream(this.script, handlers);
  }
}

export class MockAsrStream implements AsrStream {
  private partialIndex = 0;
  private ended = false;
  private aborted = false;
  private fedBytes = 0;
  /** 其中有信号的音频字节（静音帧不计）：草稿快照只应由语音推进，和真实识别一致 */
  private voicedBytes = 0;
  private pending: { timer: NodeJS.Timeout; reject: (error: unknown) => void } | null = null;

  constructor(
    private readonly script: MockAsrScript,
    private readonly handlers: AsrStreamHandlers
  ) {}

  get receivedBytes(): number {
    return this.fedBytes;
  }

  feed(pcm: Buffer): void {
    if (this.ended || this.aborted) return;
    this.fedBytes += pcm.length;
    if (hasSignal(pcm)) this.voicedBytes += pcm.length;
    const thresholds = this.thresholds();
    while (this.partialIndex < thresholds.length && this.voicedBytes >= thresholds[this.partialIndex]!) {
      this.emit([{ key: '0', text: this.script.partials![this.partialIndex]!, definite: this.script.partialsDefinite === true }]);
      this.partialIndex++;
    }
  }

  end(): Promise<TranscriptResult> {
    if (this.ended) {
      return Promise.resolve(this.buildResult());
    }
    this.ended = true;
    const partials = this.script.partials ?? [];
    while (this.partialIndex < partials.length) {
      this.emit([{ key: '0', text: partials[this.partialIndex]!, definite: false }]);
      this.partialIndex++;
    }
    return new Promise<TranscriptResult>((resolve, reject) => {
      if (this.script.failEnd) {
        const error = new ProviderError('asr_failed', 'mock-asr', 'mock asr stream failure');
        this.handlers.onError?.(error);
        reject(error);
        return;
      }
      const timer = setTimeout(() => {
        this.pending = null;
        resolve(this.buildResult());
      }, this.script.finalDelayMs ?? 20);
      this.pending = { timer, reject };
    });
  }

  abort(): void {
    if (this.aborted) return;
    this.aborted = true;
    if (this.pending) {
      clearTimeout(this.pending.timer);
      this.pending.reject(new ProviderError('asr_failed', 'mock-asr', 'mock asr aborted'));
      this.pending = null;
    }
  }

  private thresholds(): number[] {
    const partials = this.script.partials ?? [];
    if (this.script.partialAtBytes) return this.script.partialAtBytes;
    const every = this.script.partialEveryBytes ?? 640;
    return partials.map((_, index) => (index + 1) * every);
  }

  private emit(segments: AsrSegment[]): void {
    this.handlers.onResult?.({ segments, text: segments.map((segment) => segment.text).join('') });
  }

  private buildResult(): TranscriptResult {
    const partials = this.script.partials ?? [];
    const text = (this.script.final ?? partials[partials.length - 1] ?? '').trim();
    const segments = this.script.finalSegments ?? (text ? [{ key: '0', text, definite: true }] : []);
    return {
      text: segments.map((segment) => segment.text).join('').trim() || text,
      language: 'zh-CN',
      durationMs: Math.round((this.fedBytes / 32000) * 1000),
      finality: this.script.finality ?? 'final',
      segments
    };
  }
}

/** 帧里是否有非零采样（测试夹具的静音帧全为 0） */
export function hasSignal(pcm: Buffer): boolean {
  const samples = pcm.length >> 1;
  for (let i = 0; i < samples; i += 8) {
    if (pcm.readInt16LE(i * 2) !== 0) return true;
  }
  return samples > 0 && pcm.readInt16LE((samples - 1) * 2) !== 0;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
