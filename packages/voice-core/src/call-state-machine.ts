/**
 * 通话生命周期状态机（协议 v3）。
 *
 * 这里只管**整通电话**的生死；用户回合、模型执行、输出计划、播放各有自己的状态，
 * 不再由一个 listening/speaking 枚举推导所有资源是否应该工作。
 * 所有生命周期迁移必须走这里。
 */
import type { CallLifecycle } from '@siren/contracts';

const TRANSITIONS: Record<CallLifecycle, readonly CallLifecycle[]> = {
  idle: ['active', 'ending', 'ended', 'error'],
  active: ['ending', 'ended', 'error'],
  ending: ['active', 'ended', 'error'],
  ended: [],
  error: ['ended']
};

export class InvalidTransitionError extends Error {
  constructor(from: CallLifecycle, to: CallLifecycle) {
    super(`illegal call lifecycle transition: ${from} -> ${to}`);
    this.name = 'InvalidTransitionError';
  }
}

export class CallStateMachine {
  private current: CallLifecycle = 'idle';

  constructor(private readonly onTransition?: (from: CallLifecycle, to: CallLifecycle, at: number) => void) {}

  get state(): CallLifecycle {
    return this.current;
  }

  is(...states: CallLifecycle[]): boolean {
    return states.includes(this.current);
  }

  can(next: CallLifecycle): boolean {
    return TRANSITIONS[this.current].includes(next);
  }

  transition(next: CallLifecycle, at: number = Date.now()): void {
    if (!this.can(next)) {
      throw new InvalidTransitionError(this.current, next);
    }
    const from = this.current;
    this.current = next;
    this.onTransition?.(from, next, at);
  }

  /** 连接断开、服务关停、媒体故障等终态清理：允许从任意非终态进入 ended */
  forceEnded(at: number = Date.now()): void {
    const from = this.current;
    if (from === 'ended') return;
    this.current = 'ended';
    this.onTransition?.(from, 'ended', at);
  }
}

export { TRANSITIONS as CALL_TRANSITIONS };
