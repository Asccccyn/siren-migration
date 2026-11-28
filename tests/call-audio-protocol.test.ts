// 协议②（2026-10-24）：通话用户原声资产化 + audioRef 上桥——协议 v3 下的离线合同。
// ① 起声前引导音 + 发言 + 交棒前静音 → voice_assets 落 user 方向资产（WAV、transcript=采纳转写）；
// ② CoreTurnInput.audioRef='siren:<asset_id>' 随桥上送宿主；
// ③ 未装配 userAudio / 没有 PCM：audioRef 缺省（纯文本轮），通话不受影响。
import { afterEach, describe, expect, it } from 'vitest';
import { MockAsrProvider } from '@siren/provider-mock';
import type { CoreBridge, CoreTurnInput } from '@siren/core-bridge';
import { destroyRigSessions, say, setup, until } from './v3-helpers.ts';

afterEach(() => destroyRigSessions());

function recordingCore(inputs: CoreTurnInput[], reply = '合成回复。'): CoreBridge {
  return {
    async *streamReply(input) {
      if (input.trigger) return;
      inputs.push(input);
      yield { text: reply };
    },
    cancel: async () => undefined
  };
}

describe('通话用户原声资产化（协议②）', () => {
  it('交棒后落 WAV 原声资产（含起声引导音），话轮带 siren: audioRef 上桥；回复音频另存 reply.wav', async () => {
    const puts: Array<{ key: string; bytes: number; contentType: string }> = [];
    const inputs: CoreTurnInput[] = [];
    const rig = setup({
      core: recordingCore(inputs),
      asr: new MockAsrProvider({ final: '今天天气怎么样？', finalDelayMs: 5 }),
      userAudioStore: { put: async (key, bytes, contentType) => { puts.push({ key, bytes: bytes.length, contentType }); } }
    });
    await rig.client.connect();
    const turnId = await say(rig.client, 'in_1');
    await until(() => inputs.length === 1 && puts.some((put) => put.key.endsWith('/audio.wav')), 4000, 'user audio stored');
    const asset = rig.assets.list({ direction: 'user' })[0]!;
    expect(asset).toMatchObject({ direction: 'user', audioFormat: 'wav', transcript: '今天天气怎么样？', turnId, callId: 'call-test-1' });
    expect(asset.durationMs).toBeGreaterThan(0);
    const userPut = puts.find((put) => put.key.endsWith('/audio.wav'))!;
    expect(userPut.contentType).toBe('audio/wav');
    expect(Math.abs(userPut.bytes - 44 - asset.durationMs * 32)).toBeLessThanOrEqual(32); // WAV 头 + PCM（时长按毫秒取整）
    expect(inputs[0]!.audioRef).toBe(`siren:${asset.id}`);
    expect(inputs[0]!.text).toBe('今天天气怎么样？');
    // 回复音频留档（direction=assistant）：与原声同一存储、不同对象
    await rig.client.settleResponse(turnId);
    await until(() => puts.some((put) => put.key.endsWith('/reply.wav')), 4000, 'reply archived');
    const reply = rig.assets.list({ direction: 'assistant' })[0]!;
    expect(reply).toMatchObject({ turnId, completeness: 'complete', text: '合成回复。' });
  });

  it('未装配 userAudio：无资产无 audioRef，通话正常（缺省=纯文本轮）', async () => {
    const inputs: CoreTurnInput[] = [];
    const rig = setup({ core: recordingCore(inputs), withEvents: false });
    await rig.client.connect();
    await say(rig.client, 'in_1');
    expect(inputs[0]!.audioRef).toBeUndefined();
    expect(rig.assets.list({})).toHaveLength(0);
  });
});
