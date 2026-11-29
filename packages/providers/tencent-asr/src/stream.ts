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
/** 单包对应的音频时长（ms） */
const PACKET_DURATION_MS = 200;
/** 建连/握手后立即允许突发的音频时长上限（ms；官方限制 1 秒内最多 3 秒音频，这里保守取 1.6 秒） */
const MAX_BURST_AUDIO_MS = 1600;
/** 突发之后的发送倍率（相对实时音频时长；2x 远低于官方 3x 上限，避免触发 4000） */
const MAX_SEND_RATE = 2;
/** end() 后等待 final=1 的上限；超时采用最后可用结果并标记 degraded */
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
    // C03：必须同时完成 WS 建连与腾讯应用层握手（收到首帧 code=0）才交出可用流，
    // 确保应用握手确认前绝不向云端发送任何二进制 PCM 帧（建连+握手期间的音频由上层 prebuffer 完整保序缓存）。
    const { socket, initialMessage } = await new Promise<{ socket: WebSocket; initialMessage: TencentMessage | null }>((resolve, reject) => {
      const ws = new WebSocket(url, { handshakeTimeout: this.config.connectTimeoutMs });
      let settled = false;
      const finishReject = (error: ProviderError) => {
        if (settled) return;
        settled = true;
        clearTimeout(ackTimer);
        ws.removeAllListeners();
        try { ws.terminate(); } catch { /* 已关闭 */ }
        reject(error);
      };
      const ackTimer = setTimeout(() => {
        finishReject(new ProviderError('provider_timeout', 'tencent-asr', `tencent asr application handshake timeout (${this.config.connectTimeoutMs}ms)`));
      }, this.config.connectTimeoutMs);
      ackTimer.unref?.();

      const onMessage = (data: WebSocket.RawData, isBinary: boolean) => {
        if (isBinary || settled) return;
        let message: TencentMessage;
        try {
          message = JSON.parse(String(data)) as TencentMessage;
        } catch {
          finishReject(new ProviderError('asr_failed', 'tencent-asr', 'tencent asr sent malformed handshake JSON'));
          return;
        }
        if (typeof message.code === 'number' && message.code !== 0) {
          finishReject(new ProviderError('asr_failed', 'tencent-asr', `tencent asr handshake error ${message.code}: ${String(message.message ?? '')}`));
          return;
        }
        settled = true;
        clearTimeout(ackTimer);
        ws.off('message', onMessage);
        ws.off('unexpected-response', onUnexpected);
        ws.off('error', onError);
        ws.off('close', onClose);
        resolve({ socket: ws, initialMessage: message });
      };
      const onUnexpected = (_request: unknown, response: { statusCode?: number }) => {
        finishReject(new ProviderError('asr_failed', 'tencent-asr', `tencent asr handshake rejected (${response.statusCode})`));
      };
      const onError = (error: unknown) => {
        finishReject(new ProviderError('provider_unavailable', 'tencent-asr', 'tencent asr websocket connect failed', error));
      };
      const onClose = (code: number, reason: Buffer) => {
        finishReject(new ProviderError('asr_failed', 'tencent-asr', `tencent asr closed before handshake ack (${code}) ${String(reason)}`));
      };

      ws.on('message', onMessage);
      ws.once('unexpected-response', onUnexpected);
      ws.once('error', onError);
      ws.once('close', onClose);
    });
    this.logger?.info('tencent_asr_session_opened', {
      voice_id: voiceId,
      engine_model_type: this.config.engineModelType,
      has_hotwords: Boolean(options.hotwords && options.hotwords.length > 0),
      has_hotword_id: Boolean(this.config.hotwordId)
    });
    return new TencentAsrSession(socket, this.config, voiceId, options, handlers, initialMessage, this.logger);
  }
}

/** 本 provider 只实现实时流；录音文件识别由 TencentBatchAsrProvider 独立提供 */
export const tencentBatchUnavailable: Pick<AsrProvider, 'transcribe'> = {
  transcribe: () => Promise.reject(new ProviderError('asr_failed', 'tencent-asr', 'tencent batch transcription is not configured: set ASR_BATCH_PROVIDER explicitly'))
};

class TencentAsrSession implements AsrStream {
  private ended = false;
  private endRequested = false;
  private endSent = false;
  private sawFinal = false;
  private aborted = false;
  private endPromise: Promise<TranscriptResult> | null = null;
  private pendingFinal: { resolve: (result: TranscriptResult) => void; reject: (error: unknown) => void; timer: NodeJS.Timeout } | null = null;
  /** 按分句序号保存的分句（index → 文本与稳定性），index 是 provider 的分句身份 */
  private readonly slices = new Map<number, { text: string; definite: boolean; startMs?: number; endMs?: number }>();
  private feedBuffer: Buffer[] = [];
  private feedBytes = 0;
  private consumed = 0;
  /** 按音频时间限速发送的待发数据包队列（每包 ≤ 6400 字节） */
  private readonly sendQueue: Buffer[] = [];
  private paceAnchorMs = Date.now();
  private pacedAudioMs = 0;
  private paceTimer: NodeJS.Timeout | null = null;
  private keepAlives = 0;
  private keepAliveTimer: NodeJS.Timeout | null = null;
  private lastSnapshotKey = '';

  constructor(
    private readonly socket: WebSocket,
    private readonly config: TencentAsrConfig,
    private readonly voiceId: string,
    private readonly options: StreamAsrOptions,
    private readonly handlers: AsrStreamHandlers,
    initialMessage: TencentMessage | null,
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
      this.clearPaceTimer();
      if (this.aborted) return;
      if (!this.endRequested && !this.sawFinal) {
        this.fail(new ProviderError('asr_failed', 'tencent-asr', `tencent asr closed (${code}) ${String(reason)}`));
        return;
      }
      if (this.pendingFinal) {
        if (this.sawFinal) {
          this.settle('final');
        } else if (this.hasAnyText()) {
          // C03：收到 end 后未发 final=1 即关闭连接（如 1011）绝不能冒充完整 final，
          // 按有证据的 degraded 收口并透传原因给上层与 E。
          this.settle('degraded', 'stream_closed_without_final');
        } else {
          this.fail(new ProviderError('asr_failed', 'tencent-asr', `tencent asr closed without final (${code}) ${String(reason)}`));
        }
      }
    });
    this.armKeepAlive();
    if (initialMessage && (initialMessage.result || initialMessage.final === 1)) {
      this.handleMessage(initialMessage);
    }
  }

  feed(pcm: Buffer): void {
    if (this.endRequested || this.ended || this.aborted || pcm.length === 0) return;
    this.armKeepAlive();
    this.feedBuffer.push(pcm);
    this.feedBytes += pcm.length;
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
      this.enqueuePacket(packet);
    }
    this.pumpSendQueue();
  }

  end(): Promise<TranscriptResult> {
    if (this.endPromise) return this.endPromise;
    if (this.sawFinal) {
      this.ended = true;
      this.endRequested = true;
      const result = this.buildResult('final');
      this.endPromise = Promise.resolve(result);
      return this.endPromise;
    }
    if (this.aborted || this.socket.readyState !== WebSocket.OPEN) {
      return Promise.reject(new ProviderError('asr_failed', 'tencent-asr', 'tencent asr socket is not open'));
    }
    this.endRequested = true;
    this.disarmKeepAlive();
    const rest = this.takeBuffered();
    if (rest.length > 0) this.enqueuePacket(rest);

    this.endPromise = new Promise<TranscriptResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        // 等终稿超时：采用最后可用结果并如实标记 degraded + final_timeout
        this.pendingFinal = null;
        this.ended = true;
        this.cleanup();
        resolve(this.buildResult('degraded', 'final_timeout'));
      }, FINAL_TIMEOUT_MS);
      timer.unref?.();
      this.pendingFinal = { resolve, reject, timer };
      this.pumpSendQueue();
    });
    return this.endPromise;
  }

  abort(): void {
    if (this.aborted) return;
    this.aborted = true;
    this.disarmKeepAlive();
    this.clearPaceTimer();
    this.sendQueue.length = 0;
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
      this.sawFinal = true;
      this.ended = true;
      this.settle('final');
    }
  }

  /** 一次结果快照：按 index 顺序的全部分句；去重纳入分句身份与稳定性，避免同字 slice_type 1→2 被吞（C03） */
  private emitSnapshot(): void {
    const segments = this.snapshotSegments();
    const text = segments.map((segment) => segment.text).join('');
    const key = JSON.stringify(segments.map(s => [s.key, s.definite, s.startMs, s.endMs, s.text]));
    if (key === this.lastSnapshotKey) return;
    this.lastSnapshotKey = key;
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

  private hasAnyText(): boolean {
    for (const slice of this.slices.values()) {
      if (slice.text.trim().length > 0) return true;
    }
    return false;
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

  private enqueuePacket(packet: Buffer): void {
    if (packet.length === 0) return;
    // 若长时间空闲后重新发送，重置限速基准，避免历史空闲把突发窗口无限拉大
    const now = Date.now();
    if (this.sendQueue.length === 0 && !this.paceTimer) {
      const elapsed = now - this.paceAnchorMs;
      if (elapsed * MAX_SEND_RATE > this.pacedAudioMs) {
        this.paceAnchorMs = now;
        this.pacedAudioMs = 0;
      }
    }
    this.sendQueue.push(packet);
  }

  private pumpSendQueue(): void {
    if (this.aborted || this.socket.readyState !== WebSocket.OPEN) return;
    this.clearPaceTimer();
    while (this.sendQueue.length > 0) {
      const next = this.sendQueue[0]!;
      const packetMs = Math.max(1, (next.length / PACKET_BYTES) * PACKET_DURATION_MS);
      const now = Date.now();
      const allowedAudioMs = MAX_BURST_AUDIO_MS + (now - this.paceAnchorMs) * MAX_SEND_RATE;
      if (this.pacedAudioMs + packetMs > allowedAudioMs) {
        const waitMs = Math.max(5, Math.ceil((this.pacedAudioMs + packetMs - allowedAudioMs) / MAX_SEND_RATE));
        this.paceTimer = setTimeout(() => {
          this.paceTimer = null;
          this.pumpSendQueue();
        }, waitMs);
        this.paceTimer.unref?.();
        return;
      }
      this.sendQueue.shift();
      this.pacedAudioMs += packetMs;
      this.sendAudio(next);
      if (this.aborted || this.socket.readyState !== WebSocket.OPEN) return;
    }
    if (this.endRequested && !this.endSent && this.socket.readyState === WebSocket.OPEN) {
      this.endSent = true;
      try {
        this.socket.send(JSON.stringify({ type: 'end' }));
      } catch (error) {
        this.fail(new ProviderError('asr_failed', 'tencent-asr', 'tencent asr end signal failed', error));
      }
    }
  }

  private clearPaceTimer(): void {
    if (this.paceTimer) {
      clearTimeout(this.paceTimer);
      this.paceTimer = null;
    }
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
      if (this.endRequested || this.ended || this.aborted || this.keepAlives >= MAX_KEEP_ALIVES) return;
      this.keepAlives += 1;
      this.enqueuePacket(Buffer.alloc(PACKET_BYTES));
      this.pumpSendQueue();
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

  private settle(finality: 'final' | 'degraded', degradedReason?: string): void {
    if (!this.pendingFinal) return;
    clearTimeout(this.pendingFinal.timer);
    const pending = this.pendingFinal;
    this.pendingFinal = null;
    this.ended = true;
    this.cleanup();
    pending.resolve(this.buildResult(finality, degradedReason));
  }

  private fail(error: unknown): void {
    if (this.aborted) return;
    this.disarmKeepAlive();
    this.clearPaceTimer();
    this.handlers.onError?.(error);
    if (this.pendingFinal) {
      clearTimeout(this.pendingFinal.timer);
      this.pendingFinal.reject(error);
      this.pendingFinal = null;
    }
    this.cleanup();
  }

  private buildResult(finality: 'final' | 'degraded', degradedReason?: string): TranscriptResult {
    const snapshot = this.snapshotSegments();
    const segments = finality === 'final' ? snapshot.map(segment => ({ ...segment, definite: true })) : snapshot;
    return {
      text: segments.map((segment) => segment.text).join('').trim(),
      language: this.options.language ?? 'zh-CN',
      durationMs: 0,
      finality,
      ...(finality === 'degraded' && degradedReason ? { degradedReason } : {}),
      segments
    };
  }

  private cleanup(): void {
    this.disarmKeepAlive();
    this.clearPaceTimer();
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
