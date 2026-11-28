// 语音升级（2026-11-27，协议 v3）：输出引擎与生命周期。
// 替代旧 reply-pipeline-hardening / soft-hangup / jv01 / core-response-lifecycle 里的旧断言：
// "TTS 失败后 core 被取消""打断时立即按 interrupted 收尾""挂断等 linger"等，按新语义重新表达——
// 模型流读取与播放解耦、失败以片段为单位、取消必须到达工作本身、用户挂断是硬终结。
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProviderError, type TtsProvider } from '@siren/contracts';
import { CoreBridgeError, type CoreBridge, type CoreTurnInput } from '@siren/core-bridge';
import {
  FillerManager,
  TtsQueueTimeoutError,
  TtsRunTimeoutError,
  normalizeTtsScript,
  isUnspeakableSegment
} from '@siren/voice-core';
import {
  ScriptedTts,
  audioFrames,
  deferred,
  destroyRigSessions,
  framesOf,
  say,
  setup,
  tick,
  until
} from './v3-helpers.ts';
import { singleSlotScheduler } from './helpers.ts';

afterEach(() => destroyRigSessions());

function pcmOf(h: ReturnType<typeof setup>['h'], responseId: string) {
  return audioFrames(h).filter((frame) => frame.response_id === responseId);
}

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

describe('真取消与挂断（A10、A11）', () => {
  function heldCore(hold: { promise: Promise<void>; resolve: () => void }, cancelled: string[], inputs: CoreTurnInput[]): CoreBridge {
    return {
      async *streamReply(input) {
        inputs.push(input);
        if (input.trigger) return;
        yield { text: '第一句。' };
        await hold.promise;
        yield { text: '第二句。' };
      },
      cancel: async (turnId) => {
        cancelled.push(turnId);
        hold.resolve();
      }
    };
  }

  it('模型与 TTS 都在途时她挂断：取消到达宿主执行与合成本身，迟到结果不再出声，结束事实只发一次', async () => {
    const hold = deferred<void>();
    const cancelled: string[] = [];
    const inputs: CoreTurnInput[] = [];
    const tts = new ScriptedTts();
    tts.gate(1);
    const { client, h, posted } = setup({ core: heldCore(hold, cancelled, inputs), tts });
    await client.connect();
    const id = await say(client, 'in_1');
    await until(() => tts.calls.length === 1, 4000, 'synthesis in flight');
    const before = h.frames.length;
    h.session.handleMessage({ t: 'hangup' });
    expect(h.session.destroyed).toBe(true);
    expect(h.closeCalls).toContainEqual({ code: 1000, reason: 'user hangup' });
    await h.session.settled();
    expect(cancelled).toEqual([id]);
    expect(tts.calls[0]!.signal.aborted).toBe(true);
    expect(h.frames.length).toBe(before);
    hold.resolve();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(h.frames.length).toBe(before); // 迟到的第二句、TTS 尾音都不会再下发
    expect(posted.filter((event) => event.type === 'ended')).toEqual([
      expect.objectContaining({ call_id: 'call-test-1', reason: 'user_hangup', initiator: 'user', had_session: true, state_version: 2 })
    ]);
    // 在途话轮落库为 interrupted，不冒充完成
    const row = client.turnRows().find((item) => item.id === id);
    expect(row).toMatchObject({ outcome: 'interrupted', interrupted: 1 });
    // 重复挂断幂等：不会再有帧或事件
    h.session.handleMessage({ t: 'hangup' });
    expect(posted.filter((event) => event.type === 'ended')).toHaveLength(1);
  });

  it('WS 背压超限：完整收口（4005），不留僵尸会话', async () => {
    let buffered = 0;
    const { client, h, posted } = setup({ reply: '第一句。第二句。', bufferedAmount: () => buffered });
    await client.connect();
    buffered = 9 * 1024 * 1024;
    const id = await say(client, 'in_1');
    await until(() => h.session.destroyed, 4000, 'destroyed by backpressure');
    expect(h.closeCalls).toContainEqual({ code: 4005, reason: 'backpressure overflow' });
    expect(posted.filter((event) => event.type === 'ended')).toHaveLength(1);
    expect(client.turnRows().find((row) => row.id === id)!.outcome).toBe('interrupted');
  });

  it('模型主动结束：应播内容真实收口后才开始短暂等待；等待期内她开口则撤销', async () => {
    const tts = new ScriptedTts();
    const gate = tts.gate(2);
    const { client, h } = setup({ tts, reply: '第一句。第二句。', config: { HANGUP_LINGER_MS: '150' } });
    await client.connect();
    const id = await say(client, 'in_1');
    await until(() => tts.calls.length === 2, 4000, 'second segment in flight');
    h.session.requestHangup();
    expect(h.texts().some((frame) => frame.t === 'notice' && frame.code === 'hangup_pending')).toBe(true);
    expect(framesOf(h, 'state').some((frame) => frame.state === 'ending')).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(h.texts().some((frame) => frame.t === 'notice' && frame.code === 'hangup_linger')).toBe(false); // 音频没收口，不进等待
    expect(h.session.destroyed).toBe(false);
    gate.resolve();
    await until(() => framesOf(h, 'segment_end').filter((frame) => frame.response_id === id).length === 2, 4000, 'segments sent');
    await client.drainResponse(id);
    await until(() => h.texts().some((frame) => frame.t === 'notice' && frame.code === 'hangup_linger'), 4000, 'linger starts after drain');
    // 她在等待窗口里开口：撤销软结束
    client.startInput('in_again');
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(h.session.destroyed).toBe(false);
    expect(framesOf(h, 'state').some((frame) => frame.state === 'active')).toBe(true);
    // 她说完后正常走一轮，之后再提出才结束
    await say(client, 'in_again');
  });

  it('软结束等到期：以 model_hangup 正常结束（1000）；等待期内她硬挂断则立即结束', async () => {
    const first = setup({ reply: '一句。', config: { HANGUP_LINGER_MS: '120' } });
    await first.client.connect();
    const id = await say(first.client, 'in_1');
    await until(() => framesOf(first.h, 'segment_end').some((frame) => frame.response_id === id), 4000, 'segment sent');
    await first.client.drainResponse(id);
    first.h.session.requestHangup();
    await until(() => first.h.session.destroyed, 4000, 'linger elapsed');
    expect(first.posted.filter((event) => event.type === 'ended')[0]).toMatchObject({ reason: 'model_hangup', initiator: 'assistant' });
    expect(first.h.closeCalls).toContainEqual({ code: 1000, reason: 'linger elapsed without new speech' });

    const second = setup({ reply: '一句。', config: { HANGUP_LINGER_MS: '100000' } });
    await second.client.connect();
    const id2 = await say(second.client, 'in_1');
    await until(() => framesOf(second.h, 'segment_end').some((frame) => frame.response_id === id2), 4000, 'segment sent');
    await second.client.drainResponse(id2);
    second.h.session.requestHangup();
    await until(() => framesOf(second.h, 'state').some((frame) => frame.state === 'ending'), 2000, 'ending');
    second.h.session.handleMessage({ t: 'hangup' });
    expect(second.h.session.destroyed).toBe(true);
    await tick();
    expect(second.posted.filter((event) => event.type === 'ended')[0]).toMatchObject({ reason: 'user_hangup', initiator: 'user' });
  });
});

describe('通话内主动发言门禁（A13）', () => {
  it('接通开场话轮同样落 call_turns：没有用户原话（user_text 为 NULL），宿主可按 turn_id 关联它的回复音频', async () => {
    const { client, core, h } = setup({ reply: '一句。' });
    await client.connect();
    await until(() => framesOf(h, 'output_end').length >= 1, 4000, 'opening settled');
    const opening = core.inputs.find((input) => input.trigger?.kind === 'call_opening')!;
    await until(() => client.turnRows().some((row) => row.id === opening.turnId), 4000, 'opening turn recorded');
    const row = client.turnRows().find((record) => record.id === opening.turnId)!;
    expect(opening.turnId.startsWith('trigger-')).toBe(true);
    expect(row.user_text).toBeNull();
    expect(row.outcome).toBe('completed');
  });

  it('接通开场占用初始机会；她在说话/旧音频未播完时没有机会；一轮结束后合格空闲才给一次，且不自聊循环', async () => {
    const { client, core, h } = setup({ reply: '一句。', config: { PROACTIVE_IDLE_MS: '150' } });
    await client.connect();
    await until(() => framesOf(h, 'output_end').length >= 1, 4000, 'opening settled');
    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(core.inputs.filter((input) => input.trigger?.kind === 'proactive_opportunity')).toHaveLength(0);
    const id = await say(client, 'in_1');
    await until(() => framesOf(h, 'segment_end').some((frame) => frame.response_id === id), 4000, 'reply sent');
    // 回复还没播完：没有机会
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(core.inputs.filter((input) => input.trigger?.kind === 'proactive_opportunity')).toHaveLength(0);
    await client.drainResponse(id);
    await until(() => core.inputs.some((input) => input.trigger?.kind === 'proactive_opportunity'), 4000, 'one opportunity after qualified idle');
    // 模型自己说完（这里开场式机会不带正文）之后：不会再给第二次
    await until(() => framesOf(h, 'output_end').length >= 2, 4000, 'proactive turn settled');
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(core.inputs.filter((input) => input.trigger?.kind === 'proactive_opportunity')).toHaveLength(1);
  });

  it('机会排队时她先开口：取消尚未执行的机会，优先用户输入', async () => {
    const opening = deferred<void>();
    const inputs: CoreTurnInput[] = [];
    const core: CoreBridge = {
      async *streamReply(input) {
        inputs.push(input);
        if (input.trigger) {
          await opening.promise;
          return;
        }
        yield { text: '好。' };
      },
      cancel: async () => undefined
    };
    const cancelOpportunity = vi.fn(async (_opportunityId: string) => true);
    const { client } = setup({ core, cancelOpportunity });
    await client.connect();
    await until(() => inputs.some((input) => input.trigger), 2000, 'opening queued');
    client.startInput('in_first');
    expect(cancelOpportunity).toHaveBeenCalledTimes(1);
    expect(cancelOpportunity.mock.calls[0]![0]).toMatch(/^opp_open_/);
    opening.resolve();
  });
});

describe('等待音（filler）：同一下行路径、同一发言权门禁（L09）', () => {
  async function fillerManager(): Promise<FillerManager> {
    const root = await mkdtemp(join(tmpdir(), 'siren-v3-fillers-'));
    // 三种情绪分类目录都放一段 200ms 等待音（档案默认情绪 warm → positive）
    for (const category of ['neutral', 'positive', 'low']) {
      await mkdir(join(root, 'main', category), { recursive: true });
      await writeFile(join(root, 'main', category, 'a.pcm'), Buffer.alloc(24000 * 2 * 0.2));
    }
    return new FillerManager(root, true);
  }

  it('首音迟迟不来：经同一下行通道插入等待音（sequence 0），正文随后到达', async () => {
    const tts = new ScriptedTts();
    tts.gate(1); // 正文合成迟迟不出声
    const fillers = await fillerManager();
    await fillers.preload();
    const { client, h } = setup({ tts, reply: '一句。', config: { FILLER_DELAY_MS: '30' }, fillers, withEvents: false });
    await client.connect();
    const id = await say(client, 'in_1');
    await until(() => framesOf(h, 'segment_end').some((frame) => frame.segment_id === `${id}:0`), 4000, 'filler inserted');
    // 等待音与正文走同一个片段通道：同一个 response、sequence 0、每帧 20ms
    expect(pcmOf(h, id).filter((frame) => frame.segment_id === `${id}:0`).length).toBe(10);
    await client.drainResponse(id);
  });

  it('正文在阈值内出声：不插等待音', async () => {
    const fillers = await fillerManager();
    await fillers.preload();
    const { client, h } = setup({ reply: '一句。', config: { FILLER_DELAY_MS: '200' }, fillers, withEvents: false });
    await client.connect();
    const id = await say(client, 'in_1');
    await until(() => framesOf(h, 'segment_end').some((frame) => frame.segment_id === `${id}:1`), 4000, 'content sent');
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(framesOf(h, 'segment_end').some((frame) => frame.segment_id === `${id}:0`)).toBe(false);
  });

  it('发言权不在char（她正在说）：不插等待音', async () => {
    const core: CoreBridge = {
      // 模型第一个字要等 120ms 才出来——超过 filler 延迟阈值
      async *streamReply(input) {
        if (input.trigger) return;
        await new Promise((resolve) => setTimeout(resolve, 120));
        yield { text: '好。' };
      },
      cancel: async () => undefined
    };
    const fillers = await fillerManager();
    await fillers.preload();
    const { client, h } = setup({ core, config: { FILLER_DELAY_MS: '30' }, fillers, withEvents: false });
    await client.connect();
    client.startInput('in_1');
    await client.speak();
    await client.feed(1300);
    await until(() => framesOf(h, 'input_committed').length === 1, 4000, 'commit');
    // 她紧接着又开口（B），此时 A 的正文还没出来
    client.startInput('in_2');
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(framesOf(h, 'segment_end').some((frame) => String(frame.segment_id).endsWith(':0'))).toBe(false);
  });
});

describe('统一 TTS 调度：一个全局推理槽（A18）', () => {
  it('语音条与电话片段共用一个槽：任何时刻最多一个在推理，通话片段优先，取消分排队/运行两种', async () => {
    const scheduler = singleSlotScheduler({ queueTimeoutMs: 2000, runTimeoutMs: 60000, longJobQueueTimeoutMs: 600000 });
    scheduler.setActiveCalls(0);
    let running = 0;
    let peak = 0;
    const order: string[] = [];
    const job = (name: string, source: 'voice_message' | 'call_segment' | 'voice_design', ms: number) =>
      scheduler.run({ source }, undefined, async () => {
        running += 1;
        peak = Math.max(peak, running);
        order.push(name);
        await new Promise((resolve) => setTimeout(resolve, ms));
        running -= 1;
      });
    const a = job('voice_message', 'voice_message', 30);
    await tick(); // a 已占槽
    const b = job('call_segment', 'call_segment', 20);
    const c = job('voice_design', 'voice_design', 5);
    await Promise.all([a, b]);
    expect(peak).toBe(1);
    expect(order.slice(0, 2)).toEqual(['voice_message', 'call_segment']); // 活动通话数为 0 时长任务也不会被永久扣住
    await c;
    expect(order).toEqual(['voice_message', 'call_segment', 'voice_design']);
    expect(peak).toBe(1);
    // 排队中的任务被取消：直接出队，不占槽
    const controller = new AbortController();
    const d = job('hold', 'voice_message', 40);
    await tick();
    const queued = scheduler.run({ source: 'call_segment' }, controller.signal, async () => { order.push('queued'); });
    controller.abort();
    await expect(queued).rejects.toMatchObject({ name: 'TtsCancelledError' });
    await d;
    expect(order).not.toContain('queued');
  });

  it('活动通话内不启动声音设计：保持等待，通话结束后继续', async () => {
    const scheduler = singleSlotScheduler({ queueTimeoutMs: 3000, runTimeoutMs: 60000, longJobQueueTimeoutMs: 600000 });
    scheduler.setActiveCalls(1);
    const started: string[] = [];
    const design = scheduler.run({ source: 'voice_design' }, undefined, async () => { started.push('design'); });
    const segment = scheduler.run({ source: 'call_segment' }, undefined, async () => { started.push('segment'); });
    await segment;
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(started).toEqual(['segment']);
    expect(scheduler.pending().map((job) => job.source)).toEqual(['voice_design']); // 等待是可见的
    scheduler.setActiveCalls(0);
    await design;
    expect(started).toEqual(['segment', 'design']);
  });

  it('排队等待期限与推理执行期限分别计量：未运行报排队超时，运行中超时是推理超时', async () => {
    const scheduler = singleSlotScheduler({ queueTimeoutMs: 60, runTimeoutMs: 60000, longJobQueueTimeoutMs: 600000 });
    const hold = scheduler.run({ source: 'voice_message' }, undefined, () => new Promise<void>((resolve) => setTimeout(resolve, 200)));
    await tick();
    await expect(scheduler.run({ source: 'voice_message' }, undefined, async () => undefined)).rejects.toBeInstanceOf(TtsQueueTimeoutError);
    await hold;
    const runner = singleSlotScheduler({ queueTimeoutMs: 2000, runTimeoutMs: 40, longJobQueueTimeoutMs: 600000 });
    await expect(runner.run({ source: 'call_segment' }, undefined, (signal) => new Promise<void>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))))
      .rejects.toBeInstanceOf(TtsRunTimeoutError);
    expect(runner.activeCount).toBe(0); // 槽位在任务真正结束后才释放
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

