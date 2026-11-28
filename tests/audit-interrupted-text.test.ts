// 独立审计回归（协议 v3 重新表达）：已生成的原文在任何收口路径下都不丢——
// - 她插话：旧回复不被取消，原文完整下发（新语义：只暂停播放）；
// - 她挂断：已生成原文随话轮按 interrupted 落库。
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ScriptedTts, destroyRigSessions, framesOf, say, setup, tick, until } from './v3-helpers.ts';

afterEach(() => destroyRigSessions());

const GENERATED = '这是已经生成的完整正文。还有没形成句子的后缀';

describe('已生成原文在打断/挂断下不丢失', () => {
  it('她插话：旧回复的模型执行不被取消，原文完整下发并留在回复帧里', async () => {
    const tts = new ScriptedTts();
    tts.gate(1);
    const { client, h, core } = setup({ tts, reply: GENERATED });
    await client.connect();
    const aId = await say(client, 'in_a');
    await until(() => tts.calls.length === 1, 4000, 'first segment in flight');
    await say(client, 'in_b'); // 她在 A 出声期间插话
    const cancel = vi.spyOn(core, 'cancel');
    await until(() => framesOf(h, 'reply').some((frame) => frame.response_id === aId), 4000, 'model text complete');
    expect(cancel).not.toHaveBeenCalled();
    expect(framesOf(h, 'reply').find((frame) => frame.response_id === aId)!.text).toBe(GENERATED);
  });

  it('她挂断：已生成原文随话轮按 interrupted 落库（不冒充用户已听完）', async () => {
    const tts = new ScriptedTts();
    tts.gate(1);
    const { client, h } = setup({ tts, reply: GENERATED });
    await client.connect();
    const aId = await say(client, 'in_a');
    await until(() => framesOf(h, 'reply').some((frame) => frame.response_id === aId), 4000, 'model text complete');
    h.session.handleMessage({ t: 'hangup' });
    await h.session.settled();
    await tick();
    const rows = client.userTurnRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: aId, assistant_text: GENERATED, outcome: 'interrupted', interrupted: 1 });
    // 一个字都还没出声：播放证据不是"已听"
    expect(JSON.parse(rows[0]!.playback_json!)).toEqual({ basis: 'unknown' });
  });
});
