// JV-01（联合审计 2026-10-26，P0）在协议 v3 下的重新表达：原声落盘是外部 I/O——
// await 期间通话被挂断，或她又开口（新语义下插话不取消旧回复），落盘返回后都不得让进程崩溃，
// 也不得把已挂断的通话继续推进。
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type CoreBridge } from '@siren/core-bridge';
import { MockAsrProvider } from '@siren/provider-mock';
import { destroyRigSessions, setup, tick, until } from './v3-helpers.ts';

afterEach(() => destroyRigSessions());

/** 只挂起用户原声的落盘；回复音频留档照常——这样挂起队列里只有原声，顺序确定 */
function heldStore() {
  const pending: Array<() => void> = [];
  return {
    pending,
    store: {
      put: async (key: string) => {
        if (!key.endsWith('/audio.wav')) return;
        await new Promise<void>((resolve) => { pending.push(resolve); });
      }
    },
    releaseOne: (): void => { pending.shift()?.(); }
  };
}

describe('JV-01 原声落盘期间的挂断与插话：进程不退出、已挂断的通话不推进', () => {
  it('场景1 挂断：落盘 await 中挂断 → 落盘返回后不派模型；已提交的原话留档为 interrupted', async () => {
    const inputs: unknown[] = [];
    const core: CoreBridge = {
      async *streamReply(input) {
        if (input.trigger) return;
        inputs.push(input);
        yield { text: '回复。' };
      },
      cancel: async () => undefined
    };
    const audio = heldStore();
    const rig = setup({ core, userAudioStore: audio.store, asr: new MockAsrProvider({ final: '这轮的话', finalDelayMs: 1 }) });
    await rig.client.connect();
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      rig.client.startInput('in_a');
      await rig.client.speak();
      await rig.client.feed(1300);
      await until(() => audio.pending.length === 1 && rig.client.frame('input_committed').length === 1, 4000, 'audio save pending');
      rig.h.session.handleMessage({ t: 'hangup' });
      audio.releaseOne(); // 落盘此刻才返回
      await rig.h.session.settled();
      await tick();
      expect(rig.h.session.destroyed).toBe(true);
      expect(inputs).toHaveLength(0); // 旧轮不派模型
      expect(rig.client.frame('model_state').filter((frame) => frame.response_id && !String(frame.response_id).startsWith('trigger-'))).toHaveLength(0);
      expect(unhandled).not.toHaveBeenCalled();
      const rows = rig.client.userTurnRows();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ outcome: 'interrupted', user_text: '这轮的话' });
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });

  it('场景2 她再次开口：A 的落盘等待期间 B 起声——A 照常派模型（插话不取消旧回复），B 排在其后', async () => {
    const inputs: Array<{ turnId: string; text: string; audioRef?: string }> = [];
    const core: CoreBridge = {
      async *streamReply(input) {
        if (input.trigger) return;
        inputs.push(input);
        yield { text: '回复。' };
      },
      cancel: async () => undefined
    };
    const audio = heldStore();
    const rig = setup({ core, userAudioStore: audio.store, asr: new MockAsrProvider({ final: '这轮的话', finalDelayMs: 1 }) });
    await rig.client.connect();
    rig.client.startInput('in_a');
    await rig.client.speak();
    await rig.client.feed(1300);
    await until(() => audio.pending.length === 1, 4000, 'A audio save pending');
    rig.client.startInput('in_b');
    await rig.client.speak();
    await rig.client.feed(1300);
    audio.releaseOne(); // A 的落盘返回
    await until(() => inputs.length === 1, 4000, 'A dispatched');
    expect(inputs[0]!.audioRef).toMatch(/^siren:/); // 原声引用随话轮上桥
    // B 的落盘与派发
    await until(() => audio.pending.length >= 1, 4000, 'B audio save pending');
    audio.releaseOne();
    await until(() => inputs.length === 2, 4000, 'B dispatched');
    expect(inputs.map((input) => input.turnId)).toEqual([
      rig.client.frame('input_committed')[0]!.turn_id, rig.client.frame('input_committed')[1]!.turn_id
    ]);
    expect(rig.assets.list({}).filter((asset) => asset.direction === 'user')).toHaveLength(2);
  });
});
