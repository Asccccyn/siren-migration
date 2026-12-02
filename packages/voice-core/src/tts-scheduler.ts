/**
 * TTS 统一调度（协议 v3）：语音条、电话片段、声音设计、试音共用同一份推理容量。
 *
 * - 本地 provider 只有一个模型实例、一个全局推理槽；asyncTts 与 realtimeTts 不再各造一份
 *   "并发为 1" 的独立池。
 * - 推理槽覆盖实际合成与当前流接收/清理，结束即释放，不等音频播完——所以前一段播放时
 *   就能合成下一段。
 * - 通话中待合成片段优先于尚未启动的普通语音和声音试做；已启动的有限片段正常完成。
 * - 本通电话请求的声音设计或编码可在槽空闲时启动，已排队的电话音频优先；无关长任务等通话结束。
 * - 排队等待期限与推理执行期限分别计量：任务尚未运行不会报"推理超时"。
 * - 取消传入任务本身：排队中的直接出队；运行中的经 signal 传给 provider，
 *   槽位在 provider 确认退出后才释放。
 */
import { ProviderError } from '@siren/contracts';
import type { Logger } from '@siren/telemetry';

export type TtsJobSource = 'call_segment' | 'voice_message' | 'preview' | 'voice_encode' | 'voice_design';

/** 数值越小越先启动 */
const PRIORITY: Record<TtsJobSource, number> = {
  call_segment: 0,
  voice_message: 1,
  preview: 2,
  voice_encode: 3,
  voice_design: 4
};

/** 活动通话期间暂不启动的长任务 */
const LONG_RUNNING = new Set<TtsJobSource>(['voice_encode', 'voice_design']);

export interface TtsJobOptions {
  source: TtsJobSource;
  callId?: string;
  queueTimeoutMs?: number;
  runTimeoutMs?: number;
}

export interface PendingTtsJobView {
  id: string;
  source: TtsJobSource;
  callId: string | null;
  waitedMs: number;
  running: boolean;
}

interface Job {
  id: string;
  options: TtsJobOptions;
  enqueuedAt: number;
  signal: AbortSignal | undefined;
  fn: (signal: AbortSignal) => Promise<unknown>;
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
  onQueuedAbort: (() => void) | null;
}

export class TtsCancelledError extends ProviderError {
  constructor(stage: 'queued' | 'running') {
    super('tts_failed', 'tts-scheduler', `tts job cancelled while ${stage}`);
    this.name = 'TtsCancelledError';
  }
}

export class TtsQueueTimeoutError extends ProviderError {
  constructor(source: TtsJobSource, waitedMs: number) {
    super('provider_busy', 'tts-scheduler', `tts ${source} waited ${waitedMs}ms without an inference slot`);
    this.name = 'TtsQueueTimeoutError';
  }
}

export class TtsRunTimeoutError extends ProviderError {
  constructor(source: TtsJobSource, ranMs: number) {
    super('provider_timeout', 'tts-scheduler', `tts ${source} exceeded its inference deadline after ${ranMs}ms`);
    this.name = 'TtsRunTimeoutError';
  }
}

export class TtsScheduler {
  private readonly queue: Job[] = [];
  private readonly executing = new Set<Job>();
  private seq = 0;
  private activeCalls = new Set<string>();

  /** slots=Infinity 表示云端 provider：没有本地推理槽约束，直接透传 */
  constructor(
    readonly slots: number,
    private readonly defaults: { queueTimeoutMs: number; runTimeoutMs: number; longJobQueueTimeoutMs: number },
    private readonly logger?: Logger
  ) {}

  get isUnlimited(): boolean {
    return !Number.isFinite(this.slots);
  }

  get activeCount(): number {
    return this.executing.size;
  }

  get queuedCount(): number {
    return this.queue.length;
  }

  /** 宿主当前活动通话数（活动通话内长任务保持等待） */
  setActiveCalls(callIds: Iterable<string>): void {
    this.activeCalls = new Set(callIds);
    this.pump();
  }

  /** 当前排队/运行中的任务（健康与可见等待状态用） */
  pending(): PendingTtsJobView[] {
    const now = Date.now();
    return [
      ...[...this.executing].map((job) => ({ id: job.id, source: job.options.source, callId: job.options.callId ?? null, waitedMs: now - job.enqueuedAt, running: true })),
      ...this.queue.map((job) => ({ id: job.id, source: job.options.source, callId: job.options.callId ?? null, waitedMs: now - job.enqueuedAt, running: false }))
    ];
  }

  /**
   * 在推理槽内执行 fn。signal=调用方取消（挂断/舍弃/请求断开）；
   * fn 收到的是合并了"调用方取消 + 推理期限"的信号。
   */
  run<T>(options: TtsJobOptions, signal: AbortSignal | undefined, fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.isUnlimited) {
      return fn(signal ?? new AbortController().signal);
    }
    if (signal?.aborted) return Promise.reject(new TtsCancelledError('queued'));
    return new Promise<T>((resolve, reject) => {
      const job: Job = {
        id: `tts_${++this.seq}`,
        options,
        enqueuedAt: Date.now(),
        signal,
        fn: fn as (signal: AbortSignal) => Promise<unknown>,
        resolve: resolve as (value: unknown) => void,
        reject,
        onQueuedAbort: null
      };
      let waitTimer: NodeJS.Timeout | undefined = undefined;
      const stopWaiting = (): void => {
        if (waitTimer) clearTimeout(waitTimer);
        if (job.onQueuedAbort) signal?.removeEventListener('abort', job.onQueuedAbort);
        job.onQueuedAbort = null;
      };
      const leaveQueue = (): boolean => {
        const index = this.queue.indexOf(job);
        if (index < 0) return false;
        this.queue.splice(index, 1);
        return true;
      };
      job.onQueuedAbort = (): void => {
        if (leaveQueue()) {
          stopWaiting();
          reject(new TtsCancelledError('queued'));
        }
        // 已在运行：取消经运行信号传入 provider，槽位等 provider 退出后才释放
      };
      signal?.addEventListener('abort', job.onQueuedAbort, { once: true });
      this.queue.push(job);
      this.pump();
      // 若 pump 已同步启动该任务，无需再挂排队超时计时器
      if (!this.queue.includes(job)) return;
      const long = LONG_RUNNING.has(options.source);
      const queueTimeoutMs = options.queueTimeoutMs ?? (long ? this.defaults.longJobQueueTimeoutMs : this.defaults.queueTimeoutMs);
      waitTimer = setTimeout(() => {
        if (!leaveQueue()) return;
        stopWaiting();
        this.logger?.warn('tts_slot_wait_timeout', {
          source: options.source,
          waited_ms: queueTimeoutMs,
          queued: this.queue.length,
          running: this.executing.size
        });
        reject(new TtsQueueTimeoutError(options.source, queueTimeoutMs));
      }, queueTimeoutMs);
      waitTimer.unref?.();
    });
  }

  /** 同优先级先来先服务；不同来源按优先级；活动通话内不启动长任务 */
  private pump(): void {
    while (this.executing.size < this.slots) {
      let best = -1;
      for (let i = 0; i < this.queue.length; i++) {
        const candidate = this.queue[i]!;
        if (this.activeCalls.size > 0 && LONG_RUNNING.has(candidate.options.source)
          && (!candidate.options.callId || !this.activeCalls.has(candidate.options.callId))) continue;
        if (best < 0 || PRIORITY[candidate.options.source] < PRIORITY[this.queue[best]!.options.source]) best = i;
      }
      if (best < 0) return;
      const [job] = this.queue.splice(best, 1);
      if (job.signal?.aborted) {
        if (job.onQueuedAbort) job.signal.removeEventListener('abort', job.onQueuedAbort);
        job.onQueuedAbort = null;
        job.reject(new TtsCancelledError('queued'));
        continue;
      }
      if (job.onQueuedAbort) job.signal?.removeEventListener('abort', job.onQueuedAbort);
      job.onQueuedAbort = null;
      this.execute(job);
    }
  }

  private execute(job: Job): void {
    const controller = new AbortController();
    const startedAt = Date.now();
    const runTimeoutMs = job.options.runTimeoutMs ?? this.defaults.runTimeoutMs;
    const onAbort = (): void => controller.abort(job.signal?.reason);
    job.signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => {
      controller.abort(new TtsRunTimeoutError(job.options.source, Date.now() - startedAt));
    }, runTimeoutMs);
    timer.unref?.();
    this.executing.add(job);
    const finish = (): void => {
      clearTimeout(timer);
      job.signal?.removeEventListener('abort', onAbort);
      this.executing.delete(job);
      this.pump();
    };
    job.fn(controller.signal).then(
      (value) => {
        finish();
        job.resolve(value);
      },
      (error: unknown) => {
        finish();
        // 推理期限触发的超时优先向上传递 TtsRunTimeoutError（provider_timeout），不被 provider 改写成泛化 tts_failed
        if (controller.signal.aborted && controller.signal.reason instanceof TtsRunTimeoutError) {
          job.reject(controller.signal.reason);
          return;
        }
        job.reject(error);
      }
    );
  }
}

export { PRIORITY as TTS_JOB_PRIORITY };
