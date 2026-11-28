// 独立审计回归（协议 v3 重新表达）：回复失败不能同时算完成。
// - 宿主失败：一个 error 帧、一个 reply 帧（已收文字）、一个 metrics 帧；话轮终态 core_failed
// - 合成失败：按片段如实 segment_failed、回复终态 partial_failed；话轮终态 tts_failed
// 两种情况都只有一份 metrics、没有 turn_completed 日志。
import { afterEach, describe, expect, it } from 'vitest';
import { createLogger } from '@siren/telemetry';
import { CoreBridgeError, type CoreBridge } from '@siren/core-bridge';
import { MockTtsProvider } from '@siren/provider-mock';
import { destroyRigSessions, framesOf, say, setup, until } from './v3-helpers.ts';

afterEach(() => destroyRigSessions());

describe('回复失败不能同时算完成', () => {
  it('宿主流失败：一个 error 帧 + 一个 reply 帧 + 一个 metrics 帧，话轮终态 core_failed', async () => {
    const logs: Record<string, unknown>[] = [];
    const logger = createLogger({ level: 'info', sink: (line) => logs.push(JSON.parse(line)) });
    const core: CoreBridge = {
      async *streamReply(input) {
        if (input.trigger) return;
        yield { text: '已经生成的半句' };
        throw new CoreBridgeError('core_stream_error', 'controlled Core failure');
      },
      cancel: async () => undefined
    };
    const { client, h } = setup({ logger, core });
    await client.connect();
    const id = await say(client, 'in_1');
    await until(() => framesOf(h, 'metrics').length >= 1, 4000, 'metrics');
    expect(h.texts().filter((message) => message.t === 'error' && message.input_id === undefined)).toEqual([
      expect.objectContaining({ code: 'core_failed' })
    ]);
    expect(framesOf(h, 'metrics')).toHaveLength(1);
    expect(framesOf(h, 'reply').filter((frame) => frame.response_id === id)).toEqual([expect.objectContaining({ text: '已经生成的半句' })]);
    expect(logs.filter((event) => event.event === 'turn_completed')).toEqual([]);
    expect(client.turnRows().find((row) => row.id === id)!.outcome).toBe('core_failed');
    // 半句没有成句：不合成（不留未知音频）
    expect(framesOf(h, 'pcm')).toHaveLength(0);
  });

  it('合成失败：逐片段 segment_failed、回复终态 partial_failed、话轮终态 tts_failed，只有一个 metrics', async () => {
    const logs: Record<string, unknown>[] = [];
    const logger = createLogger({ level: 'info', sink: (line) => logs.push(JSON.parse(line)) });
    const tts = new MockTtsProvider();
    tts.faults = { failStream: true, failBatch: true };
    const { client, h } = setup({ logger, tts, reply: '第一句。第二句。' });
    await client.connect();
    const id = await say(client, 'in_1');
    await until(() => framesOf(h, 'metrics').length >= 1, 4000, 'metrics');
    expect(framesOf(h, 'segment_failed').filter((frame) => frame.response_id === id)).toHaveLength(2);
    expect(framesOf(h, 'output_end').find((frame) => frame.response_id === id)!.state).toBe('partial_failed');
    expect(framesOf(h, 'reply').filter((frame) => frame.response_id === id)).toHaveLength(1); // 文字永远不丢
    expect(framesOf(h, 'pcm')).toHaveLength(0); // 不发未知音频
    expect(framesOf(h, 'metrics')).toHaveLength(1);
    expect(logs.filter((event) => event.event === 'turn_completed')).toEqual([]);
    expect(client.turnRows().find((row) => row.id === id)!.outcome).toBe('tts_failed');
  });
});
