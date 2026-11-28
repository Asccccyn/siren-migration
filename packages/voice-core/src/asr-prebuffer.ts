/**
 * ASR 建连 prebuffer：建连期间到达的音频先缓冲，就绪后按顺序补发，再实时转发。
 *
 * 缓冲满时不再"丢最旧的数据"：静默覆盖开头会让首词消失而看起来像识别错。
 * 这里改为显式溢出——保留已缓冲的开头并失败上抛；调用方（InputTurn）持有该回合
 * 自己的完整音频，可以按明确边界重开一条识别流接续。
 */
import { ProviderError, type AsrStream, type AsrStreamHandlers, type StreamAsrOptions, type StreamAsrProvider } from '@siren/contracts';

export class AsrPrebufferOverflowError extends ProviderError {
  constructor(provider: string, bufferedBytes: number) {
    super('asr_failed', provider, `asr prebuffer overflow (${bufferedBytes} bytes)`, undefined);
    this.name = 'AsrPrebufferOverflowError';
  }
}

export class PrebufferedAsrSession implements AsrStream {
  private pending: Buffer[] = [];
  private pendingBytes = 0;
  private session: AsrStream | null = null;
  private sessionError: unknown = null;
  private overflowed = false;
  private aborted = false;
  private readyPromise: Promise<void> | null = null;
  /** 已喂入本会话的总 PCM 字节数（含 pre-buffer 部分）——空转写诊断用 */
  private fedBytesTotal = 0;
  /** 已真正交给 provider 流的字节数 */
  private sentBytesTotal = 0;

  constructor(
    private readonly provider: StreamAsrProvider,
    private readonly options: StreamAsrOptions,
    private readonly handlers: AsrStreamHandlers,
    private readonly maxBufferBytes: number,
    /** end() 时等待建连就绪的超时：超时按失败上抛，禁止"无声无息变空文本" */
    private readonly readyTimeoutMs = 2500
  ) {}

  /** 触发建连（幂等，受 readyTimeoutMs 限时保护——建连挂死不再无声无息变空文本） */
  connect(): Promise<void> {
    if (this.readyPromise) return this.readyPromise;
    this.readyPromise = (async () => {
      let timer: NodeJS.Timeout | undefined;
      let timedOut = false;
      try {
        const timeoutPromise = new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            timedOut = true;
            reject(new ProviderError('provider_timeout', 'asr', `asr connect not ready within ${this.readyTimeoutMs}ms`));
          }, this.readyTimeoutMs);
          timer.unref?.();
        });
        const createPromise = this.provider.createStream(this.options, {
          onResult: (update) => this.handlers.onResult?.(update),
          onError: (error) => {
            this.sessionError = this.sessionError ?? error;
            this.handlers.onError?.(error);
          }
        });
        // 建连超时后若迟到成功，必须立刻关闭，不留孤儿连接（未超时分支由下方主路径单次关闭）
        void createPromise.then((lateSession) => {
          if (timedOut) {
            try { lateSession.abort(); } catch { /* 已关闭 */ }
          }
        }, () => undefined);
        const session = await Promise.race([createPromise, timeoutPromise]);
        if (this.aborted) {
          try { session.abort(); } catch { /* 已关闭 */ }
          return;
        }
        if (this.overflowed) {
          // 建连期间预缓冲已溢出：绝不带着中间空洞继续喂音频，立即关闭并显式报错
          try { session.abort(); } catch { /* 已关闭 */ }
          this.sessionError = new AsrPrebufferOverflowError('asr', this.fedBytesTotal);
          this.handlers.onError?.(this.sessionError);
          return;
        }
        this.session = session;
      } catch (error) {
        this.sessionError = error;
        this.handlers.onError?.(error);
        return;
      } finally {
        if (timer) clearTimeout(timer);
      }
      this.flushPrebuffer();
    })();
    return this.readyPromise;
  }

  get isReady(): boolean {
    return this.session !== null;
  }

  get error(): unknown {
    return this.sessionError;
  }

  get fedBytes(): number {
    return this.fedBytesTotal;
  }

  get sentBytes(): number {
    return this.sentBytesTotal;
  }

  /** 已缓冲且尚未发送的字节数 */
  get bufferedBytes(): number {
    return this.pendingBytes;
  }

  get didOverflow(): boolean {
    return this.overflowed;
  }

  feed(pcm: Buffer): void {
    if (this.aborted) return;
    this.fedBytesTotal += pcm.length;
    if (this.sessionError || this.overflowed) return; // 建连失败/已溢出：绝不继续喂入带空洞的音频
    if (this.session) {
      this.session.feed(pcm);
      this.sentBytesTotal += pcm.length;
      return;
    }
    if (this.pendingBytes + pcm.length > this.maxBufferBytes) {
      this.overflowed = true;
      this.sessionError = new AsrPrebufferOverflowError('asr', this.fedBytesTotal);
      this.handlers.onError?.(this.sessionError);
      return;
    }
    this.pending.push(pcm);
    this.pendingBytes += pcm.length;
  }

  async ready(): Promise<void> {
    await this.connect();
  }

  /** 建连完成后补发缓冲的 PCM（保证句头不丢） */
  private flushPrebuffer(): void {
    const session = this.session;
    if (!session) return;
    const pending = this.pending;
    this.pending = [];
    const bytes = this.pendingBytes;
    this.pendingBytes = 0;
    for (const chunk of pending) {
      session.feed(chunk);
    }
    this.sentBytesTotal += bytes;
  }

  async end(): Promise<import('@siren/contracts').TranscriptResult> {
    // 建连就绪限时：防止 connect 永不落定导致上层拿不到任何明确结果。
    // 所有失败路径先终态化（abort）——迟到落定的建连立即丢弃，不得接管会话成为孤儿连接
    const timeout = new Promise<'timeout'>((resolve) => {
      setTimeout(() => resolve('timeout'), this.readyTimeoutMs).unref?.();
    });
    const ready = await Promise.race([this.ready().then(() => 'ready' as const), timeout]);
    if (ready === 'timeout' && !this.session) {
      this.abort();
      throw new ProviderError('provider_timeout', 'asr', `asr connect not ready within ${this.readyTimeoutMs}ms`);
    }
    if (this.overflowed) {
      const error = new AsrPrebufferOverflowError('asr', this.fedBytesTotal);
      this.abort();
      throw error;
    }
    if (this.sessionError) {
      this.abort();
      throw this.sessionError;
    }
    if (!this.session) {
      this.abort();
      throw new ProviderError('asr_failed', 'asr', 'asr session unavailable');
    }
    return this.session.end();
  }

  abort(): void {
    if (this.aborted) return;
    this.aborted = true;
    this.pending = [];
    this.pendingBytes = 0;
    try {
      this.session?.abort();
    } catch {
      // 已关闭
    }
  }
}
