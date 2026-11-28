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

const TERMINAL_EVENT_TYPES = new Set<CallEvent['type']>(['ended', 'rejected', 'missed', 'cancelled_by_caller', 'dial_declined']);

interface QueuedEvent {
  event: CallEvent;
  attempt: number;
  readyAt: number;
}

export class CallEventNotifier {
  private readonly log: Logger;
  private readonly pending: QueuedEvent[] = [];
  private readonly pendingIds = new Set<string>();
  private readonly terminalCalls = new Set<string>();
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  private draining: Promise<void> | null = null;
  private idleResolvers: Array<() => void> = [];
  private stopped = false;

  constructor(private readonly deps: CallEventNotifierDeps) {
    this.log = deps.logger.child({ component: 'call-events' });
  }

  get enabled(): boolean {
    return this.deps.store !== null;
  }

  /** 生成并持久化一个事件，然后按终态优先异步投递 */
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
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    this.pending.length = 0;
    this.pendingIds.clear();
    this.resolveIdle();
  }

  settled(): Promise<void> {
    if (!this.draining && this.pending.length === 0 && this.timers.size === 0) return Promise.resolve();
    return new Promise((resolve) => this.idleResolvers.push(resolve));
  }

  private enqueue(event: CallEvent): void {
    if (this.stopped || !this.deps.post || this.pendingIds.has(event.event_id)) return;
    const isTerminal = TERMINAL_EVENT_TYPES.has(event.type);
    const callKey = event.call_id;
    if (callKey !== null) {
      if (isTerminal) {
        this.terminalCalls.add(callKey);
        // 终态优先：丢弃同 call_id 尚未送达的非终态排队事件（如迟到的 connected / environment_observation）
        this.dropSupersededForCall(callKey);
      } else if (this.terminalCalls.has(callKey)) {
        // 该通话已进入终态：不再投递迟到的非终态事件
        this.deps.store?.markDelivered(event.event_id, Date.now());
        return;
      }
    }
    this.pendingIds.add(event.event_id);
    this.pending.push({ event, attempt: 1, readyAt: Date.now() });
    this.pump();
  }

  private dropSupersededForCall(callId: string): void {
    const store = this.deps.store;
    for (let i = this.pending.length - 1; i >= 0; i--) {
      const item = this.pending[i]!;
      if (item.event.call_id === callId && !TERMINAL_EVENT_TYPES.has(item.event.type)) {
        this.pending.splice(i, 1);
        this.pendingIds.delete(item.event.event_id);
        store?.markDelivered(item.event.event_id, Date.now());
      }
    }
  }

  private isExpired(event: CallEvent, now: number): boolean {
    if (event.type !== 'environment_observation') return false;
    const expiresAt = event.observation?.expires_at;
    if (!expiresAt) return false;
    const parsed = Date.parse(expiresAt);
    return Number.isFinite(parsed) && parsed <= now;
  }

  private pump(): void {
    if (this.draining || this.stopped) return;
    this.draining = (async () => {
      try {
        while (!this.stopped) {
          const next = this.pickNextReady();
          if (!next) return;
          await this.deliverOnce(next);
        }
      } finally {
        this.draining = null;
        if (!this.stopped && this.hasReadyItem()) {
          this.pump();
        } else if (this.pending.length === 0 && this.timers.size === 0) {
          this.resolveIdle();
        }
      }
    })();
  }

  private pickNextReady(): QueuedEvent | null {
    const now = Date.now();
    let bestIdx = -1;
    for (let i = 0; i < this.pending.length; i++) {
      const item = this.pending[i]!;
      if (item.readyAt > now) continue;
      if (bestIdx < 0) {
        bestIdx = i;
        continue;
      }
      const best = this.pending[bestIdx]!;
      const itemTerminal = TERMINAL_EVENT_TYPES.has(item.event.type);
      const bestTerminal = TERMINAL_EVENT_TYPES.has(best.event.type);
      if (itemTerminal && !bestTerminal) bestIdx = i;
    }
    if (bestIdx < 0) return null;
    const [picked] = this.pending.splice(bestIdx, 1);
    return picked ?? null;
  }

  private hasReadyItem(): boolean {
    const now = Date.now();
    return this.pending.some((item) => item.readyAt <= now);
  }

  private async deliverOnce(item: QueuedEvent): Promise<void> {
    const post = this.deps.post;
    const store = this.deps.store;
    const { event } = item;
    if (!post || !store) {
      this.pendingIds.delete(event.event_id);
      return;
    }
    const now = Date.now();
    const superseded = event.call_id !== null && !TERMINAL_EVENT_TYPES.has(event.type) && this.terminalCalls.has(event.call_id);
    if (superseded || this.isExpired(event, now)) {
      this.pendingIds.delete(event.event_id);
      store.markDelivered(event.event_id, now);
      return;
    }
    let outcome: 'ok' | 'rejected' | 'unreachable';
    try {
      outcome = await post(event);
    } catch (error) {
      this.log.warn('call_event_delivery_failed', { ...errorFields(error), event_id: event.event_id, attempt: item.attempt });
      outcome = 'unreachable';
    }
    if (this.stopped) {
      this.pendingIds.delete(event.event_id);
      return;
    }
    if (outcome === 'ok' || outcome === 'rejected') {
      if (outcome === 'rejected') this.log.error('call_event_rejected', { event_id: event.event_id, type: event.type });
      this.pendingIds.delete(event.event_id);
      store.markDelivered(event.event_id, Date.now());
      return;
    }
    // 不可达：非阻塞退避重排（绝不卡住其他通话或本通话后续 ended 事件的投递）
    const base = this.deps.retryBaseMs ?? 500;
    const max = this.deps.maxRetryMs ?? 30000;
    const waitMs = Math.min(max, base * 2 ** Math.min(item.attempt - 1, 6));
    const nextItem: QueuedEvent = { event, attempt: item.attempt + 1, readyAt: Date.now() + waitMs };
    this.pending.push(nextItem);
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      if (!this.stopped) this.pump();
    }, waitMs);
    timer.unref?.();
    this.timers.add(timer);
  }

  private resolveIdle(): void {
    for (const resolve of this.idleResolvers.splice(0)) resolve();
  }
}
