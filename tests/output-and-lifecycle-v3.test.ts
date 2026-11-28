// 语音升级（2026-11-27，协议 v3）：输出引擎——片段化输出与失败收口、播放回执、PCM 水位准入、
// 表达归一化。替代旧 reply-pipeline-hardening / core-response-lifecycle 里"读模型流要等播放"
// "失败整轮作废"的旧断言：模型流读取与播放解耦、失败以片段为单位。
// 通话生命周期（取消/挂断/软结束/主动发言/等待音）见 call-lifecycle-v3.test.ts，
// 统一 TTS 调度见 tts-scheduler.test.ts。
import { afterEach, describe, expect, it } from 'vitest';
import { ProviderError, type TtsProvider } from '@siren/contracts';
import { CoreBridgeError, type CoreBridge, type CoreTurnInput } from '@siren/core-bridge';
import { normalizeTtsScript, isUnspeakableSegment } from '@siren/voice-core';
import { ScriptedTts, destroyRigSessions, framesOf, pcmOf, say, setup, until } from './v3-helpers.ts';

afterEach(() => destroyRigSessions());

describe('片段化输出与失败收口（A07、A09）', () => {
  it('回复按句成片段：每个片段独立 attempt，pcm 头与二进制帧一一对应，每帧 20ms', async () => {
    const { client, h } = setup({ reply: '第一句。第二句。' });
    await client.connect();
    const id = await say(client, 'in_1');
    await until(() => framesOf(h, 'segment_end').filter((frame) => frame.response_id === id).length === 2, 4000, 'two segments');
    const frames = pcmOf(h, id);
    // 每句 4 个字 × 60ms = 240ms = 12 帧；两段共 24 帧
    expect(frames).toHaveLength(24);
    expect(frames.every((frame) => frame.bytes === 960 && frame.rate === 24000)).toBe(true);
    const first = frames.filter((frame) => frame.segment_id === `${id}:1`);
    expect(first.map((frame) => frame.sequence)).toEqual(Array.from({ length: 12 }, (_, i) => i));
    expect(new Set(first.map((frame) => frame.attempt_id)).size).toBe(1);
    expect(new Set(frames.map((frame) => frame.attempt_id)).size).toBe(2);
    expect(framesOf(h, 'segment_end').filter((frame) => frame.response_id === id).map((frame) => [frame.segment_id, frame.total_samples, frame.completeness]))
      .toEqual([[`${id}:1`, 5760, 'complete'], [`${id}:2`, 5760, 'complete']]);
  });

  it('pcm 头携带 provider 的真实采样率（P0-7 不回归）', async () => {
    const tts: TtsProvider = {
      synthesize: () => Promise.reject(new Error('batch not used')),
      async *synthesizeStream(request) {
        // 16k：每字 60ms = 960 采样；一次给整块，验证按 20ms 重新分帧
        const samples = Math.round(request.text.length * 960);
        yield { audio: Buffer.alloc(samples * 2), sampleRate: 16000, finish: { completeness: 'complete' } };
      }
    };
    const { client, h } = setup({ tts, reply: '一句。' });
    await client.connect();
    const id = await say(client, 'in_1');
    await until(() => framesOf(h, 'segment_end').some((frame) => frame.response_id === id), 4000, 'segment sent');
    const frames = pcmOf(h, id);
    // 16k 下 20ms = 320 采样 = 640 字节；3 个字 × 60ms = 9 帧
    expect(frames.every((frame) => frame.rate === 16000 && frame.bytes === 640)).toBe(true);
    expect(frames).toHaveLength(9);
  });

  it('未出声的片段流式失败：同 provider 的整段合成有限重试一次，只播一份', async () => {
    let streams = 0;
    let batches = 0;
    const tts: TtsProvider = {
      synthesize: async (request) => {
        batches++;
        return { audio: Buffer.alloc(request.text.length * 2880), format: 'pcm', sampleRate: 24000, durationMs: request.text.length * 60, completeness: 'complete' };
      },
      // eslint-disable-next-line require-yield -- 流式入口直接失败，不出任何音频
      async *synthesizeStream() {
        streams++;
        throw new ProviderError('tts_failed', 'fake', 'stream endpoint down');
      }
    };
    const { client, h } = setup({ tts, reply: '一句。' });
    await client.connect();
    const id = await say(client, 'in_1');
    await until(() => framesOf(h, 'segment_end').some((frame) => frame.response_id === id), 4000, 'segment sent via retry');
    expect(streams).toBe(1);
    expect(batches).toBe(1);
    expect(pcmOf(h, id)).toHaveLength(9); // 一份音频
    expect(new Set(pcmOf(h, id).map((frame) => frame.attempt_id)).size).toBe(1);
    expect(framesOf(h, 'segment_failed').filter((frame) => frame.response_id === id)).toHaveLength(0);
  });

  it('已下发部分音频后断流：不重播整句，保留有效前缀，如实 segment_failed(前缀有效)，后续片段继续', async () => {
    const tts = new ScriptedTts();
    tts.breakAfterFrames.set(1, 5);
    const { client, h, db } = setup({ tts, reply: '第一句。第二句。' });
    await client.connect();
    const id = await say(client, 'in_1');
    await until(() => framesOf(h, 'segment_end').some((frame) => frame.response_id === id && frame.segment_id === `${id}:2`), 4000, 'second segment still delivered');
    const failed = framesOf(h, 'segment_failed').find((frame) => frame.segment_id === `${id}:1`)!;
    expect(failed).toMatchObject({ played_prefix_valid: true, code: 'tts_failed' });
    expect(failed.attempt_id).not.toBeNull();
    expect(pcmOf(h, id).filter((frame) => frame.segment_id === `${id}:1`)).toHaveLength(5);
    // 有效前缀被消费完：这一段记 partial；第 2 段正常播完
    client.drain(id, `${id}:1`, String(failed.attempt_id), 5 * 480);
    await client.drainResponse(id);
    await until(() => framesOf(h, 'output_end').some((frame) => frame.response_id === id), 4000, 'output_end');
    expect(framesOf(h, 'output_end').find((frame) => frame.response_id === id)!.state).toBe('partial_failed');
    // 前缀被消费完：记为 partial（不是 drained），回复终态 tts_failed
    await until(() => client.turnRows().some((row) => row.id === id), 4000, 'turn recorded');
    expect(client.turnRows().find((row) => row.id === id)!.outcome).toBe('tts_failed');
    expect(client.segmentRows(id).map((fact) => [fact.sequence, fact.state])).toEqual([[1, 'partial'], [2, 'drained']]);
    void db;
  });

  it('六句长回复 + TTS 全部失败：读流与合成都不死锁，逐段失败收口', async () => {
    const tts = new ScriptedTts();
    tts.breakAfterFrames.set(1, 2); // 第一段出了 2 帧后断流：不重试
    tts.failFrom = 2; // 之后全部零输出失败：每段流式 + 整段各试一次
    const { client, h } = setup({ tts, reply: '一。二。三。四。五。六。' });
    await client.connect();
    const id = await say(client, 'in_1');
    await until(() => framesOf(h, 'segment_failed').filter((frame) => frame.response_id === id).length === 6, 6000, 'all segments failed');
    for (const failed of framesOf(h, 'segment_failed').filter((frame) => frame.response_id === id && frame.played_prefix_valid === true)) {
      client.drain(id, String(failed.segment_id), String(failed.attempt_id), 2 * 480);
    }
    await until(() => framesOf(h, 'output_end').some((frame) => frame.response_id === id), 4000, 'output_end after failures');
    expect(tts.calls.filter((call) => call.text === '一。')).toHaveLength(1); // 已出声的片段不重试
    expect(tts.calls.filter((call) => call.text === '二。')).toHaveLength(2); // 未出声的片段同 provider 重试一次
    expect(framesOf(h, 'output_end').find((frame) => frame.response_id === id)!.state).toBe('partial_failed');
  });

  it('宿主流非正常中断：已收文字保真下发，未成句的尾部不合成，回复如实标记截断', async () => {
    const core: CoreBridge = {
      async *streamReply(input) {
        if (input.trigger) return;
        yield { text: '第一句。第二句。第三句的前半' };
        throw new CoreBridgeError('core_stream_incomplete', 'core stream ended before done');
      },
      cancel: async () => undefined
    };
    const tts = new ScriptedTts();
    const { client, h } = setup({ core, tts });
    await client.connect();
    const id = await say(client, 'in_1');
    expect(framesOf(h, 'reply').find((frame) => frame.response_id === id)!.text).toBe('第一句。第二句。第三句的前半');
    expect(tts.calls.map((call) => call.text)).toEqual(['第一句。', '第二句。']);
    await until(() => framesOf(h, 'segment_end').filter((frame) => frame.response_id === id).length === 2, 4000, 'complete sentences sent');
    await client.drainResponse(id);
    await until(() => framesOf(h, 'output_end').some((frame) => frame.response_id === id), 4000, 'output_end');
    expect(framesOf(h, 'output_end').find((frame) => frame.response_id === id)!.state).toBe('partial_failed');
    expect(framesOf(h, 'error').some((frame) => frame.code === 'core_failed')).toBe(true);
    await until(() => client.turnRows().some((row) => row.id === id), 4000, 'turn recorded');
    const row = client.turnRows().find((item) => item.id === id)!;
    expect(row.outcome).toBe('core_failed');
    expect(row.assistant_text).toBe('第一句。第二句。第三句的前半');
  });

  it('请求没到宿主（连接失败）：按同一幂等键重试，不换新话轮；仍失败才如实报错', async () => {
    const seen: CoreTurnInput[] = [];
    const core: CoreBridge = {
      // eslint-disable-next-line require-yield -- 请求在拿到任何文字前就失败
      async *streamReply(input) {
        if (input.trigger) return;
        seen.push(input);
        throw new CoreBridgeError('core_unreachable', 'fetch failed');
      },
      cancel: async () => undefined
    };
    const { client, h } = setup({ core });
    await client.connect();
    await say(client, 'in_1');
    await until(() => framesOf(h, 'error').some((frame) => frame.code === 'core_failed'), 6000, 'core error surfaced');
    expect(seen).toHaveLength(3);
    expect(new Set(seen.map((input) => input.turnId)).size).toBe(1);
    expect(new Set(seen.map((input) => input.text)).size).toBe(1);
    expect(framesOf(h, 'input_committed')).toHaveLength(1);
  });

  it('播放暂停（TTS 慢）不阻断模型流：合成停着的时候宿主的整段文字已经读完', async () => {
    const tts = new ScriptedTts();
    tts.gate(1);
    const { client, h } = setup({ tts, reply: '第一句。第二句。第三句。第四句。' });
    await client.connect();
    const id = await say(client, 'in_1');
    await until(() => framesOf(h, 'reply').some((frame) => frame.response_id === id), 4000, 'model stream fully read');
    expect(framesOf(h, 'reply').find((frame) => frame.response_id === id)!.text).toBe('第一句。第二句。第三句。第四句。');
    expect(pcmOf(h, id)).toHaveLength(0); // 音频一个字都还没出
    expect(framesOf(h, 'model_state').filter((frame) => frame.state === 'idle').length).toBeGreaterThanOrEqual(2);
  });
});

describe('播放回执：单调、幂等、按尝试归属（A08）', () => {
  it('完整消费=drained；消费一部分=partial；重复/倒退/旧尝试的回执不覆盖新事实', async () => {
    const { client, h } = setup({ reply: '第一句。第二句。第三句。' });
    await client.connect();
    const id = await say(client, 'in_1');
    await until(() => framesOf(h, 'segment_end').filter((frame) => frame.response_id === id).length === 3, 4000, 'three segments sent');
    const [s1, s2, s3] = framesOf(h, 'segment_end').filter((frame) => frame.response_id === id);
    // 第 1 段：中途进度 → 完整播完 → 重复回执
    client.progress(id, String(s1!.segment_id), String(s1!.attempt_id), 1000, 100);
    client.progress(id, String(s1!.segment_id), String(s1!.attempt_id), 500, 100); // 倒退：忽略
    client.drain(id, String(s1!.segment_id), String(s1!.attempt_id), Number(s1!.total_samples));
    client.drain(id, String(s1!.segment_id), 'att_stale', Number(s1!.total_samples)); // 旧尝试：忽略
    // 第 2 段：只听了一半（人工停止，不是 drained）
    client.drain(id, String(s2!.segment_id), String(s2!.attempt_id), Math.floor(Number(s2!.total_samples) / 2));
    // 第 3 段：真正播完
    client.drain(id, String(s3!.segment_id), String(s3!.attempt_id), Number(s3!.total_samples));
    await until(() => framesOf(h, 'output_end').some((frame) => frame.response_id === id), 4000, 'output_end');
    const rows = client.segmentRows(id);
    expect(rows.map((fact) => [fact.sequence, fact.state])).toEqual([[1, 'drained'], [2, 'partial'], [3, 'drained']]);
    expect(rows[0]!.played_samples).toBe(Number(s1!.total_samples));
    expect(rows[1]!.played_samples).toBe(Math.floor(Number(s2!.total_samples) / 2));
    // 真正播完只是其中一个事实：它不代表模型完成之外的任何事，这里只验证没有伪 drained
    expect(rows.every((fact) => fact.state !== 'unknown')).toBe(true);
    await until(() => client.turnRows().some((row) => row.id === id), 4000, 'turn recorded');
    expect(JSON.parse(client.turnRows().find((row) => row.id === id)!.playback_json!)).toEqual({ basis: 'client_reported', played_ms: expect.any(Number) });
  });

  it('客户端始终不回执：超过"音频时长 + 无进展期限"后记为 unknown，输出队列不会被永久占住', async () => {
    const { client, h } = setup({ reply: '一句。', config: { PLAYBACK_NO_PROGRESS_MS: '40' } });
    await client.connect();
    const id = await say(client, 'in_1');
    await until(() => framesOf(h, 'output_end').some((frame) => frame.response_id === id), 4000, 'output_end without receipts');
    expect(client.segmentRows(id).map((fact) => fact.state)).toEqual(['unknown']);
  });
});

describe('有界缓冲：PCM 水位控制合成准入（A07）', () => {
  it('客户端未播水位到高水位后不再启动新的合成；回落到低水位后继续；待合成文本不丢', async () => {
    const tts = new ScriptedTts();
    const gate = tts.gate(1);
    const { client, h } = setup({ tts, reply: '第一句。第二句。第三句。' });
    await client.connect();
    const id = await say(client, 'in_1');
    await until(() => tts.calls.length === 1, 4000, 'first segment in flight');
    // 她暂停了播放，且本地已缓冲到高水位：在第 1 段还在合成时就报告
    client.progress(id, `${id}:1`, 'att_not_yet_known', 0, 15000);
    gate.resolve();
    await until(() => framesOf(h, 'segment_end').some((frame) => frame.response_id === id), 4000, 'first segment sent');
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(tts.calls).toHaveLength(1); // 第 2 句没有启动
    expect(framesOf(h, 'segment_end').filter((frame) => frame.response_id === id)).toHaveLength(1);
    // 播放恢复，水位降下来
    client.progress(id, `${id}:1`, String(framesOf(h, 'segment_end').find((frame) => frame.segment_id === `${id}:1`)!.attempt_id), 0, 1000);
    await until(() => framesOf(h, 'segment_end').filter((frame) => frame.response_id === id).length === 3, 4000, 'remaining segments');
    expect(tts.calls.map((call) => call.text)).toEqual(['第一句。', '第二句。', '第三句。']);
  });

  it('客户端只回终态、从不发 progress：已收口的片段从未播水位里扣除，合成不会在累计越过高水位后永久停住', async () => {
    const tts = new ScriptedTts();
    // 每句 240ms：发满 3 句 = 720ms，越过 500ms 高水位
    const { client, h } = setup({ tts, reply: '第一句。第二句。第三句。第四句。第五句。第六句。', config: { PCM_HIGH_WATER_MS: '500', PCM_LOW_WATER_MS: '100' } });
    await client.connect();
    const id = await say(client, 'in_1');
    const sent = () => framesOf(h, 'segment_end').filter((frame) => frame.response_id === id);
    await until(() => sent().length === 3, 4000, 'three segments sent');
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(tts.calls).toHaveLength(3); // 第 4 句没有启动：估算未播水位 720ms ≥ 高水位
    // 她一路听到底：只回 playback_drained，从不发 playback_progress
    client.drain(id, `${id}:1`, String(sent()[0]!.attempt_id), Number(sent()[0]!.total_samples));
    client.drain(id, `${id}:2`, String(sent()[1]!.attempt_id), Number(sent()[1]!.total_samples));
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(tts.calls).toHaveLength(3); // 第 3 句还没播完（240ms > 100ms 低水位）：仍不放行
    client.drain(id, `${id}:3`, String(sent()[2]!.attempt_id), Number(sent()[2]!.total_samples));
    await until(() => sent().length === 6, 4000, 'remaining segments after terminal receipts only');
    expect(tts.calls.map((call) => call.text)).toEqual(['第一句。', '第二句。', '第三句。', '第四句。', '第五句。', '第六句。']);
  });
});


describe('表达归一化', () => {
  it('标签转成表达指示、不进语音；未知标签不朗读；整段都是动作的片段不合成', () => {
    expect(normalizeTtsScript('[笑]今天不错。')).toMatchObject({ ttsScript: '今天不错。', direction: '带一点笑意' });
    expect(normalizeTtsScript('我听过（轻声）这首歌。')).toMatchObject({ ttsScript: '我听过这首歌。', direction: '轻声说' });
    const unknown = normalizeTtsScript('好[抱住你]。');
    expect(unknown.ttsScript).toBe('好。');
    expect(unknown.unknownTags).toEqual(['[抱住你]']);
    expect(isUnspeakableSegment('[轻轻抱住你]')).toBe(true);
    expect(isUnspeakableSegment('我在。')).toBe(false);
  });
});

