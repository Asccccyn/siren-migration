/**
 * P0-4.5：电话与网页文字共享同一 Conversation（协议 v3 下重新表达）。
 *
 * callId 是一通电话，conversationId 是长期对话上下文；电话内每次交棒的最终转写作为一条
 * 用户话轮进入宿主的同一个 conversation。Siren 只需保证：conversation 绑定在建呼时冻结、
 * 不创建第二 conversation、不丢消息、不重复提交；换一通电话上下文仍连续。
 */
import { afterEach, describe, expect, it } from 'vitest';
import { deferred, destroyRigSessions, framesOf, say, setup, tick, until, type TestRig } from './v3-helpers.ts';

afterEach(() => destroyRigSessions());

async function settledReply(rig: TestRig, turnId: string): Promise<void> {
  await rig.client.settleResponse(turnId);
  await until(() => rig.client.turnRows().some((row) => row.id === turnId), 4000, 'turn recorded');
}

describe('Conversation 连续性', () => {
  it('每次交棒进入建呼时绑定的 conversation：话轮元数据与上桥请求指向同一 conversation', async () => {
    const rig = setup();
    await rig.client.connect();
    const first = await say(rig.client, 'in_1');
    await settledReply(rig, first);
    const second = await say(rig.client, 'in_2');
    await settledReply(rig, second);
    const userTurns = rig.core.inputs.filter((input) => !input.trigger);
    expect(userTurns.map((input) => [input.conversationId, input.callId])).toEqual([
      ['conv-test', 'call-test-1'], ['conv-test', 'call-test-1']
    ]);
    const rows = rig.client.userTurnRows();
    expect(rows.map((row) => [row.call_id, row.outcome])).toEqual([['call-test-1', 'completed'], ['call-test-1', 'completed']]);
  });

  it('挂断再拨：callId 变、conversationId 不变——上下文连续，且是不同的话轮身份', async () => {
    const first = setup({ callId: 'call-old' });
    await first.client.connect();
    const oldTurn = await say(first.client, 'in_1');
    await settledReply(first, oldTurn);
    first.h.session.handleMessage({ t: 'hangup' });

    const second = setup({ callId: 'call-new' });
    await second.client.connect();
    const newTurn = await say(second.client, 'in_1'); // 同一个 input_id 在新通话里是新的回合
    await settledReply(second, newTurn);
    const turns = [...first.core.inputs, ...second.core.inputs].filter((input) => !input.trigger);
    expect(turns.map((input) => [input.conversationId, input.callId])).toEqual([
      ['conv-test', 'call-old'], ['conv-test', 'call-new']
    ]);
    expect(newTurn).not.toBe(oldTurn);
  });

  it('不同 conversation 之间不串话', async () => {
    const a = setup({ conversationId: 'conv-a' });
    const b = setup({ conversationId: 'conv-b' });
    await a.client.connect();
    await b.client.connect();
    await tick(); // 事件投递是异步的
    const aTurn = await say(a.client, 'in_1');
    const bTurn = await say(b.client, 'in_1');
    expect(a.core.inputs.filter((input) => !input.trigger).map((input) => [input.conversationId, input.turnId])).toEqual([['conv-a', aTurn]]);
    expect(b.core.inputs.filter((input) => !input.trigger).map((input) => [input.conversationId, input.turnId])).toEqual([['conv-b', bTurn]]);
    expect(a.posted.map((event) => [event.type, event.conversation_id])).toEqual([['connected', 'conv-a']]);
    expect(b.posted.map((event) => [event.type, event.conversation_id])).toEqual([['connected', 'conv-b']]);
  });

  it('一个用户回合只提交一次：input_id 不能复用，重复的起声提示不产生第二条消息', async () => {
    const rig = setup();
    await rig.client.connect();
    const turnId = await say(rig.client, 'in_once');
    rig.client.startInput('in_once'); // 重放同一个 input_id
    expect(rig.h.texts().some((frame) => frame.t === 'error' && frame.code === 'retired_input')).toBe(true);
    await rig.client.feed(1500);
    expect(framesOf(rig.h, 'input_committed')).toHaveLength(1);
    expect(rig.core.inputs.filter((input) => !input.trigger).map((input) => input.turnId)).toEqual([turnId]);
  });

  it('回复中途挂断：助手话轮保留实际已生成的原文，并如实记 interrupted（不声称用户已听）', async () => {
    const hold = deferred<void>();
    const generated: string[] = [];
    const rig = setup({
      core: {
        async *streamReply(input) {
          if (input.trigger) return;
          yield { text: '第一句。' };
          await hold.promise;
          yield { text: '第二句。' };
        },
        // 真实宿主桥收到取消会中止请求；这里同样让挂起的读取随取消退出
        cancel: async () => {
          hold.resolve();
        }
      }
    });
    await rig.client.connect();
    const turnId = await say(rig.client, 'in_1');
    await until(() => framesOf(rig.h, 'segment_end').some((frame) => frame.response_id === turnId), 4000, 'first sentence audio');
    generated.push('第一句。');
    rig.h.session.handleMessage({ t: 'hangup' });
    await rig.h.session.settled();
    await tick();
    const row = rig.client.turnRows().find((item) => item.id === turnId)!;
    expect(row).toMatchObject({ outcome: 'interrupted', interrupted: 1, assistant_text: generated[0] });
  });
});
