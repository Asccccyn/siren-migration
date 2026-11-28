// Phase 0.5 最小跨仓合同回归（协议 v3，2026-11-27 重写）：手写 est CallClient 的帧序列
// （与 estómago tests/unit/phase05-call-client.test.ts 驱动真实客户端得到的帧序列一致）
// 喂给真实 Siren CallSession——证明这些帧能被真实服务端接受并完成一轮。
// 时序：ready(3) → capture → media_ready → input_start → 持续上行 → voice(有声/无声) →
// （服务端判定交棒）→ playback_progress / playback_drained → hangup。
// 客户端不再发 end / interrupt / abort：这些帧在 v3 一律被拒绝。
import { afterEach, describe, expect, it } from 'vitest';
import { WS_PROTOCOL_VERSION, parseClientWsMessage } from '@siren/contracts';
import { MockAsrProvider } from '@siren/provider-mock';
import { audioFrames, destroyRigSessions, framesOf, setup, until } from './v3-helpers.ts';

afterEach(() => destroyRigSessions());

describe('est 正式客户端帧序列 × 真实 CallSession（跨仓合同，协议 v3）', () => {
  it('旧版客户端的控制帧全部被拒绝：end / interrupt / abort / start', () => {
    expect(parseClientWsMessage({ t: 'end', input_id: 'in_a' })).toBeNull();
    expect(parseClientWsMessage({ t: 'interrupt', target_input_id: 'in_a', new_input_id: 'in_b' })).toBeNull();
    expect(parseClientWsMessage({ t: 'abort', input_id: 'in_a' })).toBeNull();
    expect(parseClientWsMessage({ t: 'start', input_id: 'in_a' })).toBeNull();
    // v3 帧的身份与范围校验：缺字段 / 负位置 / 非法回执一律 null
    expect(parseClientWsMessage({ t: 'input_start', input_id: 'in_a' })).toBeNull();
    expect(parseClientWsMessage({ t: 'voice', input_id: null, voiced: true, pos: -1 })).toBeNull();
    expect(parseClientWsMessage({ t: 'playback_drained', response_id: 'r', segment_id: 's', attempt_id: 'a', played_samples: Number.NaN })).toBeNull();
    expect(parseClientWsMessage({ t: 'capture', event: 'gap', capture_id: 'c', from_pos: 0, to_pos: 160 })).not.toBeNull();
  });

  it('完整一轮：交棒由服务端判定，片段级播放回执，用户挂断硬终结', async () => {
    const rig = setup({ asr: new MockAsrProvider({ final: '第一轮的话', finalDelayMs: 1 }) });
    const { client, h, posted } = rig;
    await client.connect();
    // 接通事实先入队即返回：宿主拿到开场机会
    await until(() => framesOf(h, 'output_end').length >= 1, 4000, 'opening settled');
    expect(posted[0]!.type).toBe('connected');

    client.startInput('in_a');
    expect(framesOf(h, 'input_opened').some((frame) => frame.input_id === 'in_a')).toBe(true);
    await client.speak();
    await client.feed(1300);
    await until(() => framesOf(h, 'input_committed').some((frame) => frame.input_id === 'in_a'), 4000, 'committed');

    // 下行：pcm 头 + 二进制；逐片段播放进度与真正播完的回执
    await until(() => framesOf(h, 'segment_end').length >= 1, 4000, 'audio arriving');
    const id = String(framesOf(h, 'input_committed')[0]!.turn_id);
    const frames = audioFrames(h).filter((frame) => frame.response_id === id);
    expect(frames.length).toBeGreaterThan(0);
    await until(() => framesOf(h, 'reply').some((frame) => frame.response_id === id), 4000, 'model done');
    await client.settleResponse(id);
    await until(() => framesOf(h, 'output_end').some((frame) => frame.response_id === id && frame.state === 'completed'), 4000, 'output_end');
    // 客户端用片段级进度回执（游标单调）；服务端只保存投影
    const first = framesOf(h, 'segment_end').find((frame) => frame.response_id === id)!;
    client.progress(id, String(first.segment_id), 'att_unknown', 10, 0); // 未知尝试：忽略，不影响已收口的事实
    expect(client.turnRows().find((row) => row.id === id)!.outcome).toBe('completed');

    // 用户挂断：硬终结，通话事件只发一次
    h.session.handleMessage({ t: 'hangup' });
    await h.session.settled();
    await until(() => posted.filter((event) => event.type === 'ended').length === 1, 2000, 'ended event');
    expect(posted.filter((event) => event.type === 'ended')[0]).toMatchObject({ reason: 'user_hangup', initiator: 'user' });
    expect(h.session.state).toBe('ended');
  });

  it('未声明持续采集能力 / 协议版本不符的客户端：明确拒绝', () => {
    const { h } = setup({ withEvents: false });
    h.session.handleMessage({ t: 'ready', protocol: WS_PROTOCOL_VERSION + 1, capabilities: { continuous_capture: true, playback_cursor: true } });
    expect(h.texts().some((frame) => frame.t === 'error' && frame.code === 'unsupported_protocol')).toBe(true);
  });
});
