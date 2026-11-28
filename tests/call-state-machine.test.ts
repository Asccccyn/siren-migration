import { describe, expect, it } from 'vitest';
import { CALL_TRANSITIONS, CallStateMachine, InvalidTransitionError } from '@siren/voice-core';

// 协议 v3：状态机只管整通电话的生死。用户回合、模型执行、输出计划、播放各有自己的状态，
// 不再由 listening/speaking 一个枚举推导——这里只验证生命周期本身。
describe('CallStateMachine（通话生命周期）', () => {
  it('主链路：idle → active → ended', () => {
    const machine = new CallStateMachine();
    expect(machine.state).toBe('idle');
    machine.transition('active');
    machine.transition('ended');
    expect(machine.state).toBe('ended');
  });

  it('模型主动结束是可撤销的等待窗口：active → ending → active；到期才 ended', () => {
    const machine = new CallStateMachine();
    machine.transition('active');
    machine.transition('ending');
    machine.transition('active');
    machine.transition('ending');
    machine.transition('ended');
    expect(machine.state).toBe('ended');
  });

  it('从未接通就直接结束（媒体没建立、握手后被挂断）', () => {
    const machine = new CallStateMachine();
    machine.transition('ending');
    machine.transition('ended');
    const direct = new CallStateMachine();
    direct.transition('ended');
    expect(direct.state).toBe('ended');
  });

  it('非法迁移抛错；ended 是真正的终态，不能再回到任何状态', () => {
    const machine = new CallStateMachine();
    expect(() => machine.transition('listening' as never)).toThrow(InvalidTransitionError); // 旧枚举值不再是生命周期状态
    machine.transition('active');
    expect(() => machine.transition('idle')).toThrow(InvalidTransitionError);
    machine.transition('error'); // 不可恢复的媒体故障可以从活动态进入 error
    machine.transition('ended'); // error 只能收口到 ended
    expect(machine.state).toBe('ended');
    expect(() => machine.transition('active')).toThrow(InvalidTransitionError);
    expect(CALL_TRANSITIONS.ended).toEqual([]);
  });

  it('forceEnded 可从任意非终态进入 ended（断线/关停/故障的统一收口），重复调用幂等', () => {
    const seen: string[] = [];
    const machine = new CallStateMachine((from, to) => seen.push(`${from}>${to}`));
    machine.transition('active');
    machine.forceEnded();
    machine.forceEnded();
    expect(seen).toEqual(['idle>active', 'active>ended']);
    expect(machine.state).toBe('ended');
  });

  it('迁移回调记录 from/to/at（供日志与审计）', () => {
    const transitions: Array<[string, string, number]> = [];
    const machine = new CallStateMachine((from, to, at) => transitions.push([from, to, at]));
    machine.transition('active', 1234);
    machine.transition('ended', 5678);
    expect(transitions).toEqual([['idle', 'active', 1234], ['active', 'ended', 5678]]);
  });
});
