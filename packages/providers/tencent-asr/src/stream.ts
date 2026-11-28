/**
 * 腾讯云实时语音识别（ASR）WebSocket 流式 provider——候选 ASR，按官方协议独立适配。
 *
 * 协议（官方文档《实时语音识别 WebSocket 接口》）：
 * - 地址：`wss://asr.cloud.tencent.com/asr/v2/<appid>?secretid&timestamp&expired&nonce&
 *   engine_model_type&voice_id&voice_format=1&needvad=1&filter_modal=0[&hotword_list]&signature`
 * - 上行：二进制 PCM16/16k/mono，建议 200ms 一包（6400 字节）；结束发文本帧 `{"type":"end"}`
 * - 下行 JSON：握手 `{"code":0,"message":"success","voice_id":…}`；识别结果
 *   `{"code":0,"result":{"slice_type":0|1|2,"index":n,"start_time","end_time","voice_text_str"},…}`；
 *   全部结束 `{"code":0,…,"final":1}`
 * - slice_type：0=一段话开始，1=识别中（非稳态），2=该句结束且为稳态
 *
 * 与交棒的关系：slice_type=2 只是 provider 的分句固定，不是用户回合结束；结束判定在 Siren 的
 * 交棒控制器。vad_silence_time / max_speak_time 是 provider 的分句参数，用默认值，不当发送阈值。
 *
 * 数据间隔限制：文档写明"音频数据包之间发送间隔超过 6 秒可能导致引擎出错"、超过 15 秒未发送
 * 返回 4008。用户长思考时上行仍在持续（真实静音也是音频）；万一上游没有帧到达，这里按合法方式
 * 补发静音，而不是让连接空等。
 */
import {
  ProviderError,
  type AsrProvider,
  type AsrSegment,
  type AsrStream,
  type AsrStreamHandlers,
  type StreamAsrOptions,
  type StreamAsrProvider,
  type TranscriptResult
} from '@siren/contracts';
import type { Logger } from '@siren/telemetry';
import WebSocket from 'ws';
import { buildSignedUrl, newVoiceId } from './signature.ts';

export interface TencentAsrConfig {
  appId: string;
  secretId: string;
  secretKey: string;
  /** 形如 asr.cloud.tencent.com/asr/v2（不含协议） */
  endpoint: string;
  engineModelType: string;
  hotwordId?: string;
  hotwordWeight?: number;
  connectTimeoutMs: number;
  /** 签名有效期（秒），默认 1 小时（官方要求小于 90 天） */
  signatureTtlS?: number;
  /** 多久没有音频就补一包静音（ms），默认 4000（文档：间隔超过 6 秒可能出错） */
  keepAliveIntervalMs?: number;
}

/** 200ms @16k PCM16 = 6400 字节（官方建议） */
const PACKET_BYTES = 6400;
/** end() 后等待 final=1 的上限；超时采用最后稳定结果并标记 degraded */
const FINAL_TIMEOUT_MS = 5000;
/** 补静音的累计上限（约 10 分钟），之后不再补：不让一条空闲连接无限续命 */
const MAX_KEEP_ALIVES = 3000;

export class TencentStreamAsrProvider implements StreamAsrProvider {
  constructor(
    private readonly config: TencentAsrConfig,
    private readonly logger?: Logger
  ) {}

  async createStream(options: StreamAsrOptions, handlers: AsrStreamHandlers): Promise<AsrStream> {
    const voiceId = newVoiceId();
    const url = buildSignedUrl(
      {
        appId: this.config.appId,
        secretId: this.config.secretId,
        secretKey: this.config.secretKey,
        endpoint: this.config.endpoint,
        engineModelType: this.config.engineModelType,
        ttlS: this.config.signatureTtlS ?? 3600,
        hotwordId: this.config.hotwordId,
        hotwords: options.hotwords,
        hotwordWeight: this.config.hotwordWeight
      },
      voiceId
    );
    const socket = await new Promise<WebSocket>((resolve, reject) => {
      const ws = new WebSocket(url, { handshakeTimeout: this.config.connectTimeoutMs });
      ws.once('open', () => resolve(ws));
      ws.once('unexpected-response', (_request, response) => {
        try { ws.terminate(); } catch { /* 已关闭 */ }
        reject(new ProviderError('asr_failed', 'tencent-asr', `tencent asr handshake rejected (${response.statusCode})`));
      });
      ws.once('error', (error) => reject(new ProviderError('provider_unavailable', 'tencent-asr', 'tencent asr websocket connect failed', error)));
    });
    this.logger?.info('tencent_asr_session_opened', {
      voice_id: voiceId,
      engine_model_type: this.config.engineModelType,
      has_hotwords: Boolean(options.hotwords && options.hotwords.length > 0),
      has_hotword_id: Boolean(this.config.hotwordId)
    });
    return new TencentAsrSession(socket, this.config, voiceId, options, handlers, this.logger);
  }
}

/** 本 provider 只实现实时流；录音文件识别不在候选范围内（由装配处显式处理，不静默换 provider） */
export const tencentBatchUnavailable: Pick<AsrProvider, 'transcribe'> = {
  transcribe: () => Promise.reject(new ProviderError('asr_failed', 'tencent-asr', 'tencent batch transcription is not configured: set ASR_BATCH_PROVIDER explicitly'))
};

class TencentAsrSession implements AsrStream {
  private ended = false;
  private aborted = false;
  private ready = false;
  private pendingFinal: { resolve: (result: TranscriptResult) => void; reject: (error: unknown) => void; timer: NodeJS.Timeout } | null = null;
  /** 按分句序号保存的分句（index → 文本），index 是 provider 的分句身份 */
  private readonly slices = new Map<number, { text: string; definite: boolean; startMs?: number; endMs?: number }>();
  private feedBuffer: Buffer[] = [];
  private feedBytes = 0;
  private keepAlives = 0;
  private keepAliveTimer: NodeJS.Timeout | null = null;
  private lastSnapshot = '';

  constructor(
    private readonly socket: WebSocket,
    private readonly config: TencentAsrConfig,
    private readonly voiceId: string,
    private readonly options: StreamAsrOptions,
    private readonly handlers: AsrStreamHandlers,
    private readonly logger?: Logger
  ) {
    socket.on('message', (data, isBinary) => {
      if (isBinary) return;
      let message: TencentMessage;
      try {
        message = JSON.parse(String(data)) as TencentMessage;
      } catch {
        this.fail(new ProviderError('asr_failed', 'tencent-asr', 'tencent asr sent malformed JSON'));
        return;
      }
      this.handleMessage(message);
    });
    socket.once('error', (error) => this.fail(new ProviderError('asr_failed', 'tencent-asr', 'tencent asr websocket error', error)));
    socket.once('close', (code, reason) => {
      if (!this.aborted && !this.ended) this.fail(new ProviderError('asr_failed', 'tencent-asr', `tencent asr closed (${code}) ${String(reason)}`));
      else if (this.pendingFinal) this.settle();
    });
    this.armKeepAlive();
  }

  feed(pcm: Buffer): void {
    if (this.ended || this.aborted || pcm.length === 0) return;
    this.armKeepAlive();
    this.feedBuffer.push(pcm);
    this.feedBytes += pcm.length;
    // 200ms 一包。建连期间积压的音频会以连续的 200ms 包补发：积压量不超过建连超时对应的
    // 音频时长（<3 秒），在官方"1 秒内最多 3 秒音频"的范围内，不会触发 4000
    while (this.feedBytes >= PACKET_BYTES) {
      const packet = Buffer.alloc(PACKET_BYTES);
      let offset = 0;
      while (offset < PACKET_BYTES) {
        const head = this.feedBuffer[0]!;
        const take = Math.min(head.length - this.consumed, PACKET_BYTES - offset);
        head.copy(packet, offset, this.consumed, this.consumed + take);
        offset += take;
        this.consumed += take;
        if (this.consumed >= head.length) {
          this.feedBuffer.shift();
          this.consumed = 0;
        }
      }
      this.feedBytes -= PACKET_BYTES;
      this.sendAudio(packet);
    }
  }

  private consumed = 0;

  end(): Promise<TranscriptResult> {
    if (this.ended) return Promise.resolve(this.buildResult('final'));
    if (this.aborted || this.socket.readyState !== WebSocket.OPEN) {
      return Promise.reject(new ProviderError('asr_failed', 'tencent-asr', 'tencent asr socket is not open'));
    }
    this.ended = true;
    this.disarmKeepAlive();
    try {
      this.flushRemainder();
      this.socket.send(JSON.stringify({ type: 'end' }));
    } catch (error) {
      return Promise.reject(new ProviderError('asr_failed', 'tencent-asr', 'tencent asr end signal failed', error));
    }
    return new Promise<TranscriptResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        // 等终稿超时：采用最后稳定结果并如实标记 degraded
        this.pendingFinal = null;
        this.cleanup();
        resolve(this.buildResult('degraded'));
      }, FINAL_TIMEOUT_MS);
      this.pendingFinal = { resolve, reject, timer };
    });
  }

  abort(): void {
    if (this.aborted) return;
    this.aborted = true;
    this.disarmKeepAlive();
    if (this.pendingFinal) {
      clearTimeout(this.pendingFinal.timer);
      this.pendingFinal.reject(new ProviderError('asr_failed', 'tencent-asr', 'tencent asr session aborted'));
      this.pendingFinal = null;
    }
    this.cleanup();
  }

  // -------------------------------------------------------------------------

  private handleMessage(message: TencentMessage): void {
    if (this.aborted) return;
    if (typeof message.code === 'number' && message.code !== 0) {
      this.fail(new ProviderError('asr_failed', 'tencent-asr', `tencent asr error ${message.code}: ${String(message.message ?? '')}`));
      return;
    }
    if (!this.ready) {
      this.ready = true;
      // 握手成功回执不含 result；若回执在 listener 挂载前已到，带 result 的帧必须正常处理，不能吞掉首帧
      if (!message.result && message.final !== 1) return;
    }
    const result = message.result;
    if (result && typeof result.index === 'number' && typeof result.voice_text_str === 'string') {
      const definite = result.slice_type === 2;
      this.slices.set(result.index, {
        text: result.voice_text_str,
        definite,
        ...(typeof result.start_time === 'number' ? { startMs: result.start_time } : {}),
        ...(typeof result.end_time === 'number' ? { endMs: result.end_time } : {})
      });
      this.emitSnapshot();
    }
    if (message.final === 1) {
      this.ended = true;
      this.settle();
    }
  }

  /** 一次结果快照：按 index 顺序的全部分句（已固定 + 仍在修订的） */
  private emitSnapshot(): void {
    const segments = this.snapshotSegments();
    const text = segments.map((segment) => segment.text).join('');
    if (text === this.lastSnapshot) return;
    this.lastSnapshot = text;
    this.handlers.onResult?.({ segments, text });
  }

  private snapshotSegments(): AsrSegment[] {
    return [...this.slices.keys()].sort((a, b) => a - b).map((index) => {
      const slice = this.slices.get(index)!;
      return {
        key: `slice_${index}`,
        text: slice.text,
        definite: slice.definite,
        ...(slice.startMs !== undefined ? { startMs: slice.startMs } : {}),
        ...(slice.endMs !== undefined ? { endMs: slice.endMs } : {})
      };
    });
  }

  private takeBuffered(): Buffer {
    if (this.feedBuffer.length === 0) return Buffer.alloc(0);
    const joined = this.consumed > 0 ? this.feedBuffer[0]!.subarray(this.consumed) : this.feedBuffer[0]!;
    const rest = this.feedBuffer.slice(1);
    const out = Buffer.concat([joined, ...rest]);
    this.feedBuffer = [];
    this.consumed = 0;
    this.feedBytes = 0;
    return out;
  }

  private flushRemainder(): void {
    const rest = this.takeBuffered();
    if (rest.length > 0) this.socket.send(rest, { binary: true });
  }

  private sendAudio(packet: Buffer): void {
    if (this.socket.readyState !== WebSocket.OPEN || packet.length === 0) return;
    try {
      this.socket.send(packet, { binary: true });
    } catch (error) {
      this.fail(new ProviderError('asr_failed', 'tencent-asr', 'tencent asr send failed', error));
    }
  }

  /** 没有音频时补静音，满足 provider 的数据间隔限制；补到上限后不再补 */
  private armKeepAlive(): void {
    this.disarmKeepAlive();
    const interval = this.config.keepAliveIntervalMs ?? 4000;
    this.keepAliveTimer = setTimeout(() => {
      this.keepAliveTimer = null;
      if (this.ended || this.aborted || this.keepAlives >= MAX_KEEP_ALIVES) return;
      this.keepAlives += 1;
      this.sendAudio(Buffer.alloc(PACKET_BYTES));
      this.armKeepAlive();
    }, interval);
    this.keepAliveTimer.unref?.();
  }

  private disarmKeepAlive(): void {
    if (this.keepAliveTimer) {
      clearTimeout(this.keepAliveTimer);
      this.keepAliveTimer = null;
    }
  }

  private settle(): void {
    if (!this.pendingFinal) return;
    clearTimeout(this.pendingFinal.timer);
    const pending = this.pendingFinal;
    this.pendingFinal = null;
    this.cleanup();
    pending.resolve(this.buildResult('final'));
  }

  private fail(error: unknown): void {
    if (this.aborted) return;
    this.disarmKeepAlive();
    this.handlers.onError?.(error);
    if (this.pendingFinal) {
      clearTimeout(this.pendingFinal.timer);
      this.pendingFinal.reject(error);
      this.pendingFinal = null;
    }
    this.cleanup();
  }

  private buildResult(finality: 'final' | 'degraded'): TranscriptResult {
    const segments = this.snapshotSegments().map((segment) => ({ ...segment, definite: true }));
    return {
      text: segments.map((segment) => segment.text).join('').trim(),
      language: this.options.language ?? 'zh-CN',
      durationMs: 0,
      finality,
      segments
    };
  }

  private cleanup(): void {
    this.disarmKeepAlive();
    try {
      if (this.socket.readyState === WebSocket.OPEN || this.socket.readyState === WebSocket.CONNECTING) {
        this.socket.close(1000, 'siren-done');
      }
    } catch {
      // 已关闭
    }
    this.logger?.debug('tencent_asr_session_closed', { voice_id: this.voiceId });
  }
}

interface TencentMessage {
  code?: number;
  message?: string;
  voice_id?: string;
  message_id?: string;
  final?: number;
  result?: {
    slice_type?: number;
    index?: number;
    start_time?: number;
    end_time?: number;
    voice_text_str?: string;
    word_size?: number;
  };
}
