/**
 * 本地 TTS provider（Breeze TTS 2 · MLX 适配服务）。
 *
 * 运行方式：独立推理进程，只经本机回环地址访问。它不拥有 conversation/call/聊天记录/用户回合/
 * 播放器——那些都在 Siren。这里只有两个入口：
 * - 合成：同一服务的正式 WebSocket 事件接口（start → end → speaking/二进制 PCM/piece_end/done）。
 *   选它而不是 HTTP POST，是因为 POST 只有"正常终结/异常中断"两种结果，客户端拿不到
 *   "EOS 自然结束"还是"撞到帧上限"的完成状态；WS 事件按序投递且取消有明确回执。
 *   `piece_end` 由受控补丁 server/0001-piece-end-event.patch 提供。
 * - 音色登记 / 健康：同服务的 HTTP（POST /v1/voices、DELETE /v1/voices/:id、GET /health）。
 *
 * 约束：
 * - 推理槽由 Siren 的统一调度持有（本类不自带等待队列，也不在内部重试）；
 * - 任何失败（busy/loading/GPU 不可用/未知音色/断流/预算截断）都如实上抛，不跨 provider 回退；
 * - 真取消：发 cancel 并等服务端确认（cancelled 事件或连接关闭）后才让迭代结束；
 * - 普通播放暂停不经过这里，合成流总是尽快读完（服务端对慢读有下限）。
 */
import { buildWav, pcmDurationMs } from '@siren/audio';
import {
  ProviderError,
  REALTIME_OUTPUT_SAMPLE_RATE,
  type PcmChunk,
  type TtsAudioResult,
  type TtsCompleteness,
  type TtsProvider,
  type TtsRequest,
  type VoiceCapabilities,
  type VoiceDesignProvider,
  type VoiceDesignRequest,
  type VoiceDesignResult,
  type VoiceEncodeRequest
} from '@siren/contracts';
import WebSocket from 'ws';
import { breezeSpeechText, buildInstruction } from './instruction.ts';
import { adjustTempo } from './tempo.ts';

export interface LocalTtsConfig {
  /** HTTP 入口（health / voices），如 http://127.0.0.1:8793 */
  baseUrl: string;
  /** WebSocket 合成入口，如 ws://127.0.0.1:8794 */
  wsUrl: string;
  /** 服务实现的模型 revision（写入档案 recipe 与资产来源） */
  modelRevision: string;
  /** 服务实现的代码 commit */
  serverRevision: string;
  connectTimeoutMs: number;
  /** 取消后等待服务端确认退出的上限 */
  cancelTimeoutMs?: number;
}

/** 一个片段在服务端的完成方式 */
export type LocalPieceFinish = 'eos' | 'frame_limit';

type WsItem =
  | { kind: 'event'; event: Record<string, unknown> }
  | { kind: 'audio'; audio: Buffer }
  | { kind: 'closed'; code: number; reason: string };

const ABORTED = (): ProviderError => new ProviderError('tts_failed', 'local-tts', 'local tts aborted');

function abortError(signal: AbortSignal | undefined): ProviderError {
  if (signal?.reason instanceof ProviderError) return signal.reason;
  return ABORTED();
}

export class LocalTtsProvider implements TtsProvider, VoiceDesignProvider {
  constructor(private readonly config: LocalTtsConfig) {}

  capabilities(): VoiceCapabilities {
    return { voiceDesign: true, voiceClone: true, direction: true, taggedDirection: true };
  }

  async health(): Promise<{ ok: boolean; state: 'ready' | 'loading' | 'error' | 'unreachable'; sampleRate?: number; wsPort?: number; serverVersion?: string }> {
    try {
      const response = await fetch(`${this.config.baseUrl}/health`, { signal: AbortSignal.timeout(this.config.connectTimeoutMs) });
      const body = (await response.json().catch(() => ({}))) as { status?: string; sample_rate?: number; ws_port?: number };
      return {
        ok: response.ok && body.status === 'ok',
        state: response.ok ? 'ready' : body.status === 'loading' ? 'loading' : 'error',
        sampleRate: body.sample_rate,
        wsPort: body.ws_port,
        serverVersion: response.headers.get('x-breeze-version') ?? undefined
      };
    } catch {
      return { ok: false, state: 'unreachable' };
    }
  }

  async synthesize(request: TtsRequest, signal?: AbortSignal): Promise<TtsAudioResult> {
    const parts: Buffer[] = [];
    let sampleRate = REALTIME_OUTPUT_SAMPLE_RATE;
    let completeness: TtsCompleteness = 'unconfirmed';
    for await (const chunk of this.synthesizeStream(request, signal)) {
      if (chunk.finish) completeness = chunk.finish.completeness;
      parts.push(chunk.audio);
      sampleRate = chunk.sampleRate;
    }
    const pcm = Buffer.concat(parts);
    const durationMs = pcmDurationMs(pcm.length, sampleRate);
    if (request.format === 'pcm') {
      return { audio: pcm, format: 'pcm', sampleRate, durationMs, completeness };
    }
    return { audio: buildWav(pcm, sampleRate), format: 'wav', sampleRate, durationMs, completeness };
  }

  async *synthesizeStream(request: TtsRequest, signal?: AbortSignal): AsyncGenerator<PcmChunk> {
    const profile = request.profile;
    if (!profile.voiceId) {
      throw new ProviderError('provider_unavailable', 'local-tts', `voice profile ${profile.id} has no local voice id (rebuild it from the profile recipe)`);
    }
    const text = breezeSpeechText((request.ttsScript ?? request.text).trim(), request.style.direction || profile.defaultDirection);
    if (!text) throw new ProviderError('tts_failed', 'local-tts', 'empty text');
    const params = {
      voiceId: profile.voiceId,
      instruction: buildInstruction(request.style, profile.defaultDirection),
      seed: profile.recipe?.kind === 'design' ? profile.recipe.seed : 42,
      text
    };
    const speed = request.style.speed ?? profile.defaultSpeed;
    if (speed === 1) {
      yield* this.runSession(params, signal);
      return;
    }
    try {
      yield* adjustTempo(active => this.runSession(params, active), speed, signal);
    } catch (error) {
      if (signal?.aborted) throw abortError(signal);
      if (error instanceof ProviderError) throw error;
      throw new ProviderError('tts_failed', 'local-tts', 'could not adjust speech tempo', error);
    }
  }

  /** 声音设计：只用描述生成一段朗读样例文本的音频（不需要先有克隆素材）；D14 消费真实 completeness */
  async designVoice(request: VoiceDesignRequest, signal?: AbortSignal): Promise<VoiceDesignResult> {
    const seed = request.seed ?? 42;
    const parts: Buffer[] = [];
    let sampleRate = REALTIME_OUTPUT_SAMPLE_RATE;
    let completeness: TtsCompleteness = 'unconfirmed';
    const referenceText = breezeSpeechText(request.sampleText, request.description);
    for await (const chunk of this.runSession({ instruction: `音色要求：${request.description}`, seed, text: referenceText }, signal)) {
      if (chunk.finish) completeness = chunk.finish.completeness;
      parts.push(chunk.audio);
      sampleRate = chunk.sampleRate;
    }
    return {
      audio: Buffer.concat(parts),
      sampleRate,
      sampleText: referenceText,
      seed,
      description: request.description,
      modelRevision: this.config.modelRevision,
      completeness
    };
  }

  /** 用参考音频 + 准确参考文本在服务侧登记音色（provider 音色 id 只是可重建的缓存） */
  async encodeVoice(request: VoiceEncodeRequest, signal?: AbortSignal): Promise<{ providerVoiceId: string }> {
    const form = new FormData();
    form.append('ref_audio', new Blob([toArrayBuffer(buildWav(request.audio, request.sampleRate))], { type: 'audio/wav' }), 'reference.wav');
    form.append('ref_text', request.referenceText);
    let response: Response | null;
    try {
      response = await fetch(`${this.config.baseUrl}/v1/voices`, { method: 'POST', body: form, signal });
    } catch {
      if (signal?.aborted) throw ABORTED();
      response = null;
    }
    if (!response) throw new ProviderError('provider_unavailable', 'local-tts', 'local tts unreachable');
    const body = (await response.json().catch(() => null)) as { id?: unknown; code?: unknown } | null;
    if (!response.ok) throw this.httpError(response.status, body?.code);
    if (typeof body?.id !== 'string' || !body.id) throw new ProviderError('tts_failed', 'local-tts', 'voice registration returned no id');
    return { providerVoiceId: body.id };
  }

  async deleteVoice(providerVoiceId: string): Promise<void> {
    const response = await fetch(`${this.config.baseUrl}/v1/voices/${encodeURIComponent(providerVoiceId)}`, {
      method: 'DELETE',
      signal: AbortSignal.timeout(this.config.connectTimeoutMs)
    }).catch(() => null);
    if (!response) throw new ProviderError('provider_unavailable', 'local-tts', 'local tts unreachable');
    if (response.status === 404) return; // 已不存在=目标状态
    if (!response.ok) throw new ProviderError('tts_failed', 'local-tts', `delete voice failed (${response.status})`);
  }

  // -------------------------------------------------------------------------

  /**
   * 一次合成会话：连接 → ready → start + end → 按序消费 speaking/PCM/piece_end/done。
   * 迭代结束前连接一定已关闭；取消时先发 cancel 并等服务端确认推理停止。
   */
  private async *runSession(params: { voiceId?: string; instruction?: string; seed: number; text: string }, signal?: AbortSignal): AsyncGenerator<PcmChunk> {
    signal?.throwIfAborted();
    const socket = new WebSocket(this.config.wsUrl, { handshakeTimeout: this.config.connectTimeoutMs });
    const queue = new ItemQueue<WsItem>();
    let closed = false;
    let sawCancelled = false;
    let handshakeStatus: number | null = null;
    socket.on('message', (data, isBinary) => {
      if (isBinary) {
        queue.push({ kind: 'audio', audio: Buffer.from(data as Buffer) });
        return;
      }
      let event: Record<string, unknown>;
      try {
        event = JSON.parse(String(data)) as Record<string, unknown>;
      } catch {
        event = { type: 'error', code: 'invalid_json', message: 'malformed event' };
      }
      if (event.type === 'cancelled') sawCancelled = true;
      queue.push({ kind: 'event', event });
    });
    socket.on('close', (code, reason) => {
      closed = true;
      queue.push({ kind: 'closed', code, reason: String(reason) });
      queue.close();
    });
    socket.on('error', () => {
      if (!closed && handshakeStatus === null) {
        // 握手阶段的网络错误：当作一次失败的结果送达，由主循环上抛
        queue.push({ kind: 'closed', code: 1006, reason: 'connect failed' });
        queue.close();
      }
    });
    socket.on('unexpected-response', (_request, response) => {
      handshakeStatus = response.statusCode ?? 0;
    });
    const sendCancel = (): void => {
      if (closed || socket.readyState !== WebSocket.OPEN) return;
      try {
        socket.send(JSON.stringify({ type: 'cancel' }));
      } catch {
        // 已断
      }
    };
    signal?.addEventListener('abort', sendCancel, { once: true });

    try {
      await new Promise<void>((resolve, reject) => {
        if (signal?.aborted) {
          try { socket.terminate(); } catch { /* 已关闭 */ }
          reject(abortError(signal));
          return;
        }
        const onOpen = (): void => { cleanup(); resolve(); };
        const onError = (error: Error): void => {
          cleanup();
          reject(new ProviderError('provider_unavailable', 'local-tts', `local tts connect failed: ${error.message}`, error));
        };
        const onAbort = (): void => {
          cleanup();
          try { socket.terminate(); } catch { /* 已关闭 */ }
          reject(abortError(signal));
        };
        const cleanup = (): void => {
          socket.off('open', onOpen);
          socket.off('error', onError);
          signal?.removeEventListener('abort', onAbort);
        };
        socket.once('open', onOpen);
        socket.once('error', onError);
        signal?.addEventListener('abort', onAbort, { once: true });
      });
      if (handshakeStatus !== null) throw this.handshakeError(handshakeStatus);

      const ready = await this.next(queue, signal, socket);
      if (ready.kind !== 'event' || ready.event.type !== 'ready') {
        throw new ProviderError('provider_unavailable', 'local-tts', 'local tts did not send ready');
      }
      const rate = Number(ready.event.sample_rate);
      const sampleRate = Number.isFinite(rate) && rate > 0 ? rate : REALTIME_OUTPUT_SAMPLE_RATE;
      socket.send(JSON.stringify({
        type: 'start',
        ...(params.voiceId ? { voice_id: params.voiceId } : {}),
        ...(params.instruction ? { instruction: params.instruction } : {}),
        seed: params.seed,
        // 片段已由 Siren 切好：服务端不再按长度二次切分，一个片段就是一个 piece
        split_chars: 0
      }));
      socket.send(JSON.stringify({ type: 'end', text: params.text }));

      const finishes: LocalPieceFinish[] = [];
      let sawDone = false;
      let failure: ProviderError | null = null;
      // 一块前瞻：只有确认后面没有音频时，最后一块才带完成状态
      let pending: Buffer | null = null;
      // 网络块边界不等于采样边界：半个采样点留到下一块
      let odd: Buffer = Buffer.alloc(0);
      for (;;) {
        const item = await this.next(queue, signal, socket);
        if (item.kind === 'audio') {
          const joined = odd.length > 0 ? Buffer.concat([odd, item.audio]) : item.audio;
          const even = joined.length - (joined.length % 2);
          odd = joined.subarray(even);
          if (even === 0) continue;
          if (pending) yield { audio: pending, sampleRate };
          pending = joined.subarray(0, even);
          continue;
        }
        if (item.kind === 'closed') {
          if (signal?.aborted) throw ABORTED();
          if (sawDone) break;
          // D09：异常断流前先交完所有已收到的完整有效采样（pending），绝不丢掉最后一块有效 PCM
          if (pending) {
            yield { audio: pending, sampleRate };
            pending = null;
          }
          throw this.closeError(item.code, item.reason);
        }
        const event = item.event;
        switch (event.type) {
          case 'piece_end':
            finishes.push(event.finish === 'frame_limit' ? 'frame_limit' : 'eos');
            break;
          case 'done':
            sawDone = true;
            break;
          case 'cancelled':
            throw new ProviderError('tts_failed', 'local-tts', 'local tts cancelled');
          case 'error':
            failure = this.eventError(String(event.code ?? 'generation_failed'), String(event.message ?? ''));
            break;
          default:
            break; // started / queued / speaking
        }
        if (sawDone) break;
      }
      if (signal?.aborted) throw ABORTED();
      if (failure) {
        if (pending) {
          yield { audio: pending, sampleRate };
          pending = null;
        }
        throw failure;
      }
      const completeness: TtsCompleteness = finishes.includes('frame_limit')
        ? 'truncated'
        : finishes.length > 0
          ? 'complete'
          : 'unconfirmed';
      if (odd.length > 0 && pending) pending = Buffer.concat([pending, odd, Buffer.alloc(1)]);
      if (pending) yield { audio: pending, sampleRate, finish: { completeness } };
    } finally {
      signal?.removeEventListener('abort', sendCancel);
      if (signal?.aborted) sendCancel();
      // 连接确实关闭（服务端已停止本会话的生成）之后迭代才结束；只有取消路径才需要等 cancelled 回执
      await this.closeAndWait(socket, () => closed, () => sawCancelled, Boolean(signal?.aborted));
    }
  }

  private async next(queue: ItemQueue<WsItem>, signal: AbortSignal | undefined, socket: WebSocket): Promise<WsItem> {
    if (signal?.aborted) {
      try { socket.close(); } catch { /* 已关闭 */ }
      throw abortError(signal);
    }
    const iterator = queue.iterate();
    let onAbort: (() => void) | undefined;
    try {
      const result = await Promise.race([
        iterator.next(),
        new Promise<never>((_, reject) => {
          if (!signal) return;
          onAbort = (): void => reject(abortError(signal));
          signal.addEventListener('abort', onAbort, { once: true });
        })
      ]);
      if (result.done) throw new ProviderError('provider_unavailable', 'local-tts', 'local tts stream ended unexpectedly');
      return result.value;
    } finally {
      if (onAbort) signal?.removeEventListener('abort', onAbort);
    }
  }

  private async closeAndWait(socket: WebSocket, isClosed: () => boolean, sawCancelled: () => boolean, awaitCancel: boolean): Promise<void> {
    const timeoutMs = this.config.cancelTimeoutMs ?? 3000;
    const started = Date.now();
    // 仅在取消路径等待服务端的 cancelled 回执（推理已停止）；正常 done 直接关闭连接，不空等 3 秒
    while (awaitCancel && !isClosed() && !sawCancelled() && socket.readyState === WebSocket.OPEN && Date.now() - started < timeoutMs) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await new Promise<void>((resolve) => {
      if (isClosed() || socket.readyState === WebSocket.CLOSED) return resolve();
      const timer = setTimeout(() => { socket.terminate(); resolve(); }, Math.max(200, timeoutMs - (Date.now() - started)));
      socket.once('close', () => { clearTimeout(timer); resolve(); });
      try { socket.close(1000, 'siren-done'); } catch { clearTimeout(timer); resolve(); }
    });
  }

  private handshakeError(status: number): ProviderError {
    if (status === 503) return new ProviderError('provider_not_ready', 'local-tts', 'local tts is loading or its gpu is unavailable');
    if (status === 403) return new ProviderError('provider_unavailable', 'local-tts', 'local tts refused the connection origin');
    return new ProviderError('provider_unavailable', 'local-tts', `local tts handshake rejected (${status})`);
  }

  private closeError(code: number, reason: string): ProviderError {
    if (code === 1011) return new ProviderError('provider_unavailable', 'local-tts', `local tts internal error${reason ? `: ${reason}` : ''}`);
    if (code === 1008) return new ProviderError('provider_unavailable', 'local-tts', 'local tts considered this client too slow');
    return new ProviderError('tts_failed', 'local-tts', `local tts closed (${code})${reason ? `: ${reason}` : ''}`);
  }

  private eventError(code: string, message: string): ProviderError {
    if (code === 'unknown_voice') return new ProviderError('provider_unavailable', 'local-tts', `voice unknown on local tts: ${message}`);
    return new ProviderError('tts_failed', 'local-tts', `local tts error ${code}: ${message}`.slice(0, 200));
  }

  private httpError(status: number, code: unknown): ProviderError {
    const name = typeof code === 'string' ? code : '';
    if (status === 503 || name === 'loading') return new ProviderError('provider_not_ready', 'local-tts', 'local tts is loading');
    if (status === 409 || name === 'busy') return new ProviderError('provider_busy', 'local-tts', 'local tts busy');
    if (name === 'gpu_unavailable' || name === 'gpu_out_of_memory') return new ProviderError('provider_unavailable', 'local-tts', name);
    return new ProviderError('tts_failed', 'local-tts', `local tts request failed (${status}${name ? ` ${name}` : ''})`);
  }
}

/** Buffer → 独立的 ArrayBuffer（FormData/Blob 只接受 ArrayBuffer 视图） */
function toArrayBuffer(buffer: Buffer): ArrayBuffer {
  return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength) as ArrayBuffer;
}

/** 极简单消费者异步队列（provider 不依赖 voice-core 的队列实现） */
class ItemQueue<T> {
  private items: T[] = [];
  private waiters: Array<(result: IteratorResult<T>) => void> = [];
  private closed = false;

  push(item: T): void {
    const waiter = this.waiters.shift();
    if (waiter) waiter({ value: item, done: false });
    else this.items.push(item);
  }

  close(): void {
    this.closed = true;
    for (const waiter of this.waiters.splice(0)) waiter({ value: undefined as never, done: true });
  }

  /** 每次调用返回共享同一状态的迭代器 */
  iterate(): AsyncIterator<T> {
    return {
      next: (): Promise<IteratorResult<T>> => {
        if (this.items.length > 0) return Promise.resolve({ value: this.items.shift() as T, done: false });
        if (this.closed) return Promise.resolve({ value: undefined as never, done: true });
        return new Promise((resolve) => this.waiters.push(resolve));
      }
    };
  }
}
