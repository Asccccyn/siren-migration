// 回复音频、已发送和已播放是不同事实（协议 v3 下重新表达；原 P03 离线合同）：
// - 音频资产记"生成了多少"（completeness），播放证据另存；drain 才证明客户端播完；
// - 流断了：保存部分 PCM，全文不能冒充部分音频的转写；
// - 发完但尚未播完时她挂断：音频仍完整，但话轮不是完成、播放不是 drained；
// - 空草稿（误触发）仍保留原声；挂断要等正在进行的保存结束后才算收尾。
import { afterEach, describe, expect, it } from 'vitest';
import { ProviderError, type TtsProvider, type TtsRequest } from '@siren/contracts';
import { MockAsrProvider } from '@siren/provider-mock';
import { deferred, destroyRigSessions, framesOf, say, setup, tick, until } from './v3-helpers.ts';

afterEach(() => destroyRigSessions());

function memoryStore(beforePut?: (key: string) => Promise<void>) {
  const stored = new Map<string, Buffer>();
  return {
    stored,
    store: {
      put: async (key: string, bytes: Buffer) => {
        await beforePut?.(key);
        stored.set(key, bytes);
      }
    }
  };
}

/** 每句一帧；可指定第 N 句在出声后断流 */
function scriptedTts(breakAtSegment: number | null = null): TtsProvider {
  let index = 0;
  return {
    synthesize: () => Promise.reject(new Error('unexpected batch')),
    async *synthesizeStream(request: TtsRequest) {
      index += 1;
      yield { audio: Buffer.alloc(960, request.text.length), sampleRate: 24000 };
      if (index === breakAtSegment) throw new ProviderError('tts_failed', 'controlled', 'stream broke after prefix');
      yield { audio: Buffer.alloc(960, 9), sampleRate: 24000, finish: { completeness: 'complete' } };
    }
  };
}

describe('回复音频、已发送和已播放是不同事实', () => {
  it('正常完成：音频完整落库、按句顺序；drain 之前不写"已播完"', async () => {
    const audio = memoryStore();
    const rig = setup({ tts: scriptedTts(), reply: '我在。你慢慢说。', userAudioStore: audio.store });
    await rig.client.connect();
    const id = await say(rig.client, 'in_1');
    await until(() => framesOf(rig.h, 'segment_end').filter((frame) => frame.response_id === id).length === 2, 4000, 'both segments');
    await until(() => rig.assets.list({ direction: 'assistant' }).length === 1, 4000, 'reply archived');
    const reply = rig.assets.list({ direction: 'assistant' })[0]!;
    expect(reply).toMatchObject({ turnId: id, completeness: 'complete', text: '我在。你慢慢说。', transcript: '我在。你慢慢说。', audioFormat: 'wav' });
    // 两句各两个 960 字节的块（480 采样 × 2）= 1920 采样 + WAV 头
    expect(audio.stored.get(reply.objectKey)!.length).toBe(44 + 1920 * 2);
    expect(rig.client.turnRows().some((row) => row.id === id)).toBe(false); // 播完之前不落终态
    await rig.client.drainResponse(id);
    await until(() => rig.client.turnRows().some((row) => row.id === id), 4000, 'turn recorded');
    const row = rig.client.turnRows().find((item) => item.id === id)!;
    expect(row.outcome).toBe('completed');
    expect(JSON.parse(row.playback_json!)).toEqual({ basis: 'client_drained' });
  });

  it('合成中断：保存部分 PCM（completeness=partial），全文不能冒充部分音频的转写', async () => {
    const rig = setup({ tts: scriptedTts(2), reply: '我在。你慢慢说。', userAudioStore: memoryStore().store });
    await rig.client.connect();
    await say(rig.client, 'in_1');
    await until(() => rig.assets.list({ direction: 'assistant' }).length === 1, 4000, 'reply archived');
    const reply = rig.assets.list({ direction: 'assistant' })[0]!;
    expect(reply.completeness).toBe('partial');
    expect(reply.text).toBe('我在。你慢慢说。'); // 生成侧的全文仍在
    expect(reply.transcript).toBeNull(); // 不能冒充这段音频完整地念了全文
  });

  it('发完但尚未播完时她挂断：音频仍完整，话轮如实 interrupted、播放证据不是 drained', async () => {
    const rig = setup({ tts: scriptedTts(), reply: '我在。你慢慢说。', userAudioStore: memoryStore().store });
    await rig.client.connect();
    const id = await say(rig.client, 'in_1');
    await until(() => framesOf(rig.h, 'segment_end').filter((frame) => frame.response_id === id).length === 2, 4000, 'both segments sent');
    await until(() => rig.assets.list({ direction: 'assistant' }).length === 1, 4000, 'reply archived');
    rig.h.session.handleMessage({ t: 'hangup' });
    await rig.h.session.settled();
    await tick();
    expect(rig.assets.list({ direction: 'assistant' })[0]!.completeness).toBe('complete'); // 生成完整
    const row = rig.client.turnRows().find((item) => item.id === id)!;
    expect(row.outcome).toBe('interrupted');
    expect(JSON.parse(row.playback_json!)).toEqual({ basis: 'unknown' }); // 不知道她听到了多少
  });

  it('误触发（空草稿）仍保留原声：只有原声资产，transcript 为空', async () => {
    const rig = setup({ asr: new MockAsrProvider({ partials: [], final: '', finalDelayMs: 1 }), userAudioStore: memoryStore().store });
    await rig.client.connect();
    rig.client.startInput('in_noise');
    rig.client.feed(200, 0.05);
    rig.client.voice(false);
    await rig.client.feed(600);
    await until(() => rig.assets.list({ direction: 'user' }).length === 1, 4000, 'user audio archived');
    const user = rig.assets.list({ direction: 'user' })[0]!;
    expect(user.direction).toBe('user');
    expect(user.transcript).toBeNull(); // 没有采纳的转写，不伪造
    expect(rig.assets.list({ direction: 'assistant' })).toHaveLength(0);
  });

  it('挂断等待正在进行的保存：保存未返回前收尾不落定，返回后资产在', async () => {
    const gate = deferred<void>();
    const audio = memoryStore(async (key) => {
      if (key.endsWith('/audio.wav')) await gate.promise;
    });
    const rig = setup({ userAudioStore: audio.store });
    await rig.client.connect();
    rig.client.startInput('in_1');
    await rig.client.speak();
    rig.client.voice(false);
    rig.client.startInput('in_cancel'); // 作废当前回合（协议上不合法的二次起声按续说处理，这里直接静音收口）
    rig.h.session.handleMessage({ t: 'mute', muted: true, pos: rig.client.pos });
    await until(() => framesOf(rig.h, 'input_committed').length === 1, 4000, 'commit on mute');
    rig.h.session.handleMessage({ t: 'hangup' });
    let settled = false;
    const settledPromise = rig.h.session.settled().then(() => { settled = true; });
    await tick();
    expect(settled).toBe(false); // 保存还挂着
    gate.resolve();
    await settledPromise;
    expect(rig.assets.list({ direction: 'user' })).toHaveLength(1);
  });
});
