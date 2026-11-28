/**
 * 通话事件（S → 宿主）：S 是通话真实状态的正本；宿主记录投影并送入既有程序事实/会话队列。
 *
 * - 每个事件有稳定 event_id：宿主以它为唯一消费标识（同一真实事件至多调度一次模型任务）；
 * - 至少一次投递：事件先持久化，再异步 POST；失败退避重试，重启后补投；
 * - 终态优先：事件带状态版本与发生时间，宿主不得用晚到的旧事件复活通话；
 * - 投递只确认入队，不在回调里等宿主开场（防 S↔E 互等）。
 */
import { randomUUID } from 'node:crypto';
import type { CallEvent } from '@siren/contracts';
import { errorFields, type Logger } from '@siren/telemetry';

/** 事件持久化端口（storage 的 CallEventsRepository 实现） */
export interface CallEventStore {
  /** 返回 false=同一 event_id 已存在（幂等） */
  insert(event: CallEvent): boolean;
  markDelivered(eventId: string, at: number): void;
  listUndelivered(limit: number): CallEvent[];
}

export interface CallEventNotifierDeps {
  store: CallEventStore | null;
  logger: Logger;
  /** 宿主通话事件入口；未配置宿主时事件只落库 */
  post: ((event: CallEvent) => Promise<'ok' | 'rejected' | 'unreachable'>) | null;
  retryBaseMs?: number;
  maxRetryMs?: number;
}

export class CallEventNotifier {
  private readonly log: Logger;
  private chain: Promise<void> = Promise.resolve();
  private stopped = false;

  constructor(private readonly deps: CallEventNotifierDeps) {
    this.log = deps.logger.child({ component: 'call-events' });
  }

  get enabled(): boolean {
    return this.deps.store !== null;
  }

  /** 生成并持久化一个事件，然后异步投递 */
  emit(input: Omit<CallEvent, 'event_id'> & { event_id?: string }): CallEvent | null {
    const store = this.deps.store;
    if (!store) return null;
    const event: CallEvent = { ...input, event_id: input.event_id ?? `cevt_${randomUUID().replace(/-/g, '').slice(0, 24)}` };
    if (!store.insert(event)) return event;
    this.log.info('call_event_emitted', { event_id: event.event_id, type: event.type, call_id: event.call_id, state_version: event.state_version, reason: event.reason ?? null });
    this.enqueue(event);
    return event;
  }

  /** 启动/重连后补投未送达事件 */
  flushUndelivered(limit = 200): void {
    const store = this.deps.store;
    if (!store || !this.deps.post) return;
    for (const event of store.listUndelivered(limit)) this.enqueue(event);
  }

  stop(): void {
    this.stopped = true;
  }

  settled(): Promise<void> {
    return this.chain;
  }

  private enqueue(event: CallEvent): void {
    this.chain = this.chain.then(() => this.deliver(event)).catch((error: unknown) => {
      this.log.warn('call_event_delivery_failed', { ...errorFields(error), event_id: event.event_id });
    });
  }

  private async deliver(event: CallEvent): Promise<void> {
    const post = this.deps.post;
    const store = this.deps.store;
    if (!post || !store) return;
    const base = this.deps.retryBaseMs ?? 500;
    const max = this.deps.maxRetryMs ?? 30000;
    for (let attempt = 1; ; attempt++) {
      if (this.stopped) return; // 进程关停：事件仍在库里，下次启动补投
      let outcome: 'ok' | 'rejected' | 'unreachable';
      try {
        outcome = await post(event);
      } catch (error) {
        this.log.warn('call_event_delivery_failed', { ...errorFields(error), event_id: event.event_id, attempt });
        outcome = 'unreachable';
      }
      if (outcome === 'ok') {
        store.markDelivered(event.event_id, Date.now());
        return;
      }
      if (outcome === 'rejected') {
        // 宿主明确拒绝（合同不符）：不能永远堵住队列。保留事件与日志，停止重投该事件。
        this.log.error('call_event_rejected', { event_id: event.event_id, type: event.type });
        store.markDelivered(event.event_id, Date.now());
        return;
      }
      await delay(Math.min(max, base * 2 ** Math.min(attempt - 1, 6)));
    }
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
