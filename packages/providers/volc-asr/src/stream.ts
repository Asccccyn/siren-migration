/**
 * 火山引擎大模型流式 ASR v3（sauc/bigmodel，2026-09 按官方文档重写）。
 *
 * 与 v2 的差异：
 * - 鉴权改 HTTP header（X-Api-App-Key / X-Api-Access-Key / X-Api-Resource-Id / X-Api-Connect-Id），
 *   不再把 token 放进 URL query
 * - 二进制帧 4B header + gzip payload；末帧 = audio only + last packet flag
 * - 服务端 full response 带 sequence（负值=末包）；error 帧带 code + message
 *
 * 每次 talk 创建新 session（Siren 的 PrebufferedAsrSession 负责句首保护）。
 * 音频按 100ms 聚批上行（官方建议 100-200ms/包）。
 *
 * 结果上报（协议 v3）：每一帧服务端结果整理成一次**分句快照**——
 * - `utterances[].definite=true` 的分句已固定，以 start_time 为分句身份（服务端跨帧重发同一条时
 *   身份相同，不会重复拼接；真实重复说出的话 start_time 不同，都会保留）；
 * - 本帧 `result.text` 减去本帧固定分句文本，余下的是未固定尾部（替换语义）。
 *   这个算法与 result_type 无关：`single`（现网在用）每帧只带回新分句，`full` 每帧带回全部分句。
 */
import { randomUUID } from 'node:crypto';
import {
  ProviderError,
  type AsrSegment,
  type AsrStream,
  type AsrStreamHandlers,
  type StreamAsrOptions,
  type StreamAsrProvider,
  type TranscriptResult
} from '@siren/contracts';
import type { Logger } from '@siren/telemetry';
import WebSocket from 'ws';
import {
  buildFullRequest,
  decodeServerFrame,
  encodeAudioFrame,
  encodeLastAudioFrame,
  type VolcAsrStreamConfig
} from './protocol.ts';

/** 100ms @16k PCM16 = 3200 字节 */
const FEED_BATCH_BYTES = 3200;
/** end() 后等待 final 的兜底超时；超时采用最后稳定结果并如实标记 degraded */
const FINAL_TIMEOUT_MS = 5000;

interface PendingFinal {
  resolve: (result: TranscriptResult) => void;
  reject: (error: unknown) => void;
  timer: NodeJS.Timeout;
}

export class VolcStreamAsrProvider implements StreamAsrProvider {
  constructor(
    private readonly config: VolcAsrStreamConfig,
    private readonly logger?: Logger
  ) {}

  async createStream(options: StreamAsrOptions, handlers: AsrStreamHandlers): Promise<AsrStream> {
    const requestId = randomUUID();
    const connectId = randomUUID();
    const socket = await this.connect(connectId);
    const session = new VolcAsrSession(socket, this.config, requestId, options, handlers, this.logger);
    socket.on('message', (data) => {
      try {
        session.handleServerFrame(decodeServerFrame(Buffer.from(data as Buffer)));
      } catch (error) {
        session.handleError(error);
      }
    });
    socket.once('error', (error) => session.handleError(error));
    socket.once('close', () => session.handleClose());
    // 首帧 full client request（options 的 language / profile uid / 热词进入请求）
    socket.send(
      buildFullRequest(this.config, requestId, {
        language: options.language,
        uid: options.profile ? `siren:${options.profile.id}` : 'siren',
        hotwords: options.hotwords
      })
    );
    return session;
  }

  private async connect(connectId: string): Promise<WebSocket> {
    return new Promise((resolve, reject) => {
      // 新版控制台单一 API Key -> X-Api-Key 单头；旧版双件套 -> App-Key + Access-Key
      const authHeaders: Record<string, string> = this.config.apiKey
        ? { 'X-Api-Key': this.config.apiKey }
        : {
            'X-Api-App-Key': this.config.appId,
            'X-Api-Access-Key': this.config.accessToken
          };
      const socket = new WebSocket(this.config.wsUrl, {
        handshakeTimeout: this.config.connectTimeoutMs,
        headers: {
          ...authHeaders,
          'X-Api-Resource-Id': this.config.resourceId,
          'X-Api-Connect-Id': connectId
        }
      });
      socket.once('open', () => resolve(socket));
      socket.once('error', (error) =>
        reject(new ProviderError('provider_unavailable', 'volc-asr', 'asr websocket connect failed', error))
      );
    });
  }
}

class VolcAsrSession implements AsrStream {
  private ended = false;
  private aborted = false;
  private pendingFinal: PendingFinal | null = null;
  /** 已固定分句（按到达顺序），key=start_time */
  private readonly definite: AsrSegment[] = [];
  private readonly definiteKeys = new Set<string>();
  /** 最近一帧里超出固定分句的未固定文本 */
  private lastTail = '';
  private lastSnapshotText = '';
  /** 是否收到过服务端的末包（负序号）结果：没收到就断开，终稿只是最后稳定结果 */
  private sawFinalFrame = false;
  private feedBatch: Buffer[] = [];
  private feedBatchBytes = 0;

  constructor(
    private readonly socket: WebSocket,
    private readonly config: VolcAsrStreamConfig,
    private readonly requestId: string,
    private readonly options: StreamAsrOptions,
    private readonly handlers: AsrStreamHandlers,
    private readonly logger?: Logger
  ) {}

  feed(pcm: Buffer): void {
    if (this.ended || this.aborted || pcm.length === 0) return;
    this.feedBatch.push(pcm);
    this.feedBatchBytes += pcm.length;
    if (this.feedBatchBytes >= FEED_BATCH_BYTES) {
      this.flushFeed();
    }
  }

  end(): Promise<TranscriptResult> {
    if (this.ended) {
      return Promise.resolve(this.buildResult('final'));
    }
    this.ended = true;
    this.flushFeed();
    // 末包：audio only + last packet flag
    try {
      this.socket.send(encodeLastAudioFrame());
    } catch (error) {
      return Promise.reject(new ProviderError('asr_failed', 'volc-asr', 'asr last frame send failed', error));
    }
    return new Promise<TranscriptResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        // 等终稿超时：采用最后稳定结果，但如实标记 degraded + final_timeout
        this.pendingFinal = null;
        this.cleanup();
        resolve(this.buildResult('degraded', 'final_timeout'));
      }, FINAL_TIMEOUT_MS);
      this.pendingFinal = { resolve, reject, timer };
    });
  }

  abort(): void {
    if (this.aborted) return;
    this.aborted = true;
    if (this.pendingFinal) {
      clearTimeout(this.pendingFinal.timer);
      this.pendingFinal.reject(new ProviderError('asr_failed', 'volc-asr', 'asr session aborted'));
      this.pendingFinal = null;
    }
    this.cleanup();
  }

  handleServerFrame(frame: {
    kind: 'result';
    sequence: number;
    payload: {
      result?: {
        text?: string;
        utterances?: { text?: string; definite?: boolean; start_time?: number; end_time?: number }[];
      };
    };
    isLast: boolean;
  } | { kind: 'error'; code: number; message: string }): void {
    if (this.aborted) return;
    if (frame.kind === 'error') {
      const error = new ProviderError('asr_failed', 'volc-asr', `asr error code=${frame.code} ${frame.message}`);
      this.handlers.onError?.(error);
      this.failPending(error);
      this.cleanup();
      return;
    }
    const result = frame.payload.result;
    // 本帧出现的全部固定分句文本（含被识别为重发的）
    const frameDefiniteAll: string[] = [];
    // 固定分句：按 start_time 身份去重（服务端跨帧重发同一条分句时身份相同）
    for (const utterance of result?.utterances ?? []) {
      if (!utterance.definite || !utterance.text) continue;
      frameDefiniteAll.push(utterance.text);
      // 没有 start_time 的分句没有稳定身份：只能识别"紧邻的重发"（与上一条已固定分句完全相同）
      const key = typeof utterance.start_time === 'number' ? `s${utterance.start_time}` : `n${this.definite.length}`;
      if (typeof utterance.start_time !== 'number' && this.definite.at(-1)?.text === utterance.text) continue;
      if (this.definiteKeys.has(key)) {
        const existing = this.definite.find((segment) => segment.key === key);
        if (existing && existing.text !== utterance.text) existing.text = utterance.text; // 同身份的修正
        continue;
      }
      this.definiteKeys.add(key);
      this.definite.push({
        key,
        text: utterance.text,
        definite: true,
        ...(typeof utterance.start_time === 'number' ? { startMs: utterance.start_time } : {}),
        ...(typeof utterance.end_time === 'number' ? { endMs: utterance.end_time } : {})
      });
    }
    this.lastTail = tailOf(result?.text ?? '', this.definite.map((segment) => segment.text).join(''), frameDefiniteAll.join(''));
    this.emitSnapshot();
    if (frame.isLast) this.sawFinalFrame = true;
    if (this.ended && frame.isLast) {
      this.settlePending();
    }
  }

  handleError(error: unknown): void {
    if (this.aborted) return;
    this.handlers.onError?.(error);
    this.failPending(new ProviderError('asr_failed', 'volc-asr', 'asr websocket error', error));
    this.cleanup();
  }

  handleClose(): void {
    if (this.aborted) return;
    // 没等到末包就断开：已有的文字可用，但不是 provider 给出的终稿
    if (this.pendingFinal && !this.sawFinalFrame) {
      const pending = this.pendingFinal;
      this.pendingFinal = null;
      clearTimeout(pending.timer);
      this.cleanup();
      pending.resolve(this.buildResult('degraded', 'stream_closed_without_final'));
      return;
    }
    this.settlePending();
  }

  /** 一次结果快照：已固定分句 + 未固定尾部（纳入稳定性，同文本转为 definite 时不吞更新） */
  private emitSnapshot(): void {
    const definiteText = this.definite.map((segment) => segment.text).join('');
    const tail = this.lastTail;
    const snapshotText = definiteText + tail;
    const segments: AsrSegment[] = [...this.definite.map((segment) => ({ ...segment }))];
    if (tail) segments.push({ key: 'tail', text: tail, definite: false });
    const snapshotKey = segments.map((segment) => `${segment.key}:${segment.definite ? '1' : '0'}:${segment.text}`).join('\u0000');
    if (snapshotKey === this.lastSnapshotText) return;
    this.lastSnapshotText = snapshotKey;
    this.handlers.onResult?.({ segments, text: snapshotText });
  }

  private flushFeed(): void {
    if (this.feedBatchBytes === 0) return;
    const merged = Buffer.concat(this.feedBatch);
    this.feedBatch = [];
    this.feedBatchBytes = 0;
    try {
      this.socket.send(encodeAudioFrame(merged), { binary: true });
    } catch (error) {
      this.handleError(error);
    }
  }

  private settlePending(): void {
    if (!this.pendingFinal) return;
    clearTimeout(this.pendingFinal.timer);
    const pending = this.pendingFinal;
    this.pendingFinal = null;
    this.cleanup();
    pending.resolve(this.buildResult('final'));
  }

  private failPending(error: unknown): void {
    if (!this.pendingFinal) return;
    clearTimeout(this.pendingFinal.timer);
    const pending = this.pendingFinal;
    this.pendingFinal = null;
    pending.reject(error);
  }

  private buildResult(finality: 'final' | 'degraded', degradedReason?: string): TranscriptResult {
    const tail = this.lastTail;
    const segments: AsrSegment[] = [...this.definite.map((segment) => ({ ...segment }))];
    if (tail) segments.push({ key: 'tail', text: tail, definite: finality === 'final' });
    return {
      text: (this.definite.map((segment) => segment.text).join('') + tail).trim(),
      language: this.options.language ?? 'zh-CN',
      durationMs: 0,
      finality,
      ...(finality === 'degraded' && degradedReason ? { degradedReason } : {}),
      segments
    };
  }

  private cleanup(): void {
    try {
      if (
        this.socket.readyState === WebSocket.OPEN ||
        this.socket.readyState === WebSocket.CONNECTING
      ) {
        this.socket.close(1000, 'siren-done');
      }
    } catch {
      // socket 可能已关闭
    }
    this.logger?.debug('volc_asr_session_closed', { reqid: this.requestId });
  }
}

/**
 * 本帧 text 里超出固定分句的部分（未固定尾部）。
 * 先按"全部固定分句"剥离（全量模式，或重发已固定内容的帧），再按"本帧固定分句"剥离
 * （增量模式：text 只含本帧新内容）。都对不上时整段视为未固定内容——宁可多报草稿，不丢字。
 */
function tailOf(text: string, allDefinite: string, frameDefinite: string): string {
  if (!text) return '';
  if (allDefinite && text.startsWith(allDefinite)) return text.slice(allDefinite.length);
  if (frameDefinite && text.startsWith(frameDefinite)) return text.slice(frameDefinite.length);
  return text;
}
