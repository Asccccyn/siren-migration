// 语音升级（2026-11-27，协议 v3）：通话生命周期——真取消、挂断、模型软结束、
// 通话内主动发言门禁与等待音。
// 替代旧 reply-pipeline-hardening / soft-hangup / jv01 / core-response-lifecycle 里的旧断言：
// "TTS 失败后 core 被取消""打断时立即按 interrupted 收尾""挂断等 linger"等，按新语义重新表达——
// 取消必须到达工作本身、用户挂断是硬终结、只有模型主动结束保留"播完后短暂等待"。
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { connectV3 } from './helpers.ts';
import { HttpCoreBridge, type CoreBridge, type CoreTurnInput } from '@siren/core-bridge';
import { FillerManager, ProactiveGate } from '@siren/voice-core';
import {
  MultiAsr,
  ScriptedTts,
  deferred,
  destroyRigSessions,
  framesOf,
  pcmOf,
  say,
  setup,
  tick,
  until
} from './v3-helpers.ts';

afterEach(() => destroyRigSessions());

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
  it('静默提醒按 1、5、10、15、20 分钟递延，同一机会只发一次', () => {
    vi.useFakeTimers();
    const gate = new ProactiveGate();
    const ids: string[] = [];
    gate.onOpportunity = (id) => ids.push(id);
    const quiet = { callActive: true, userInputOpen: false, modelBusy: false, outputEmpty: true, muted: false, ending: false };
    try {
      for (const minutes of [1, 5, 10, 15, 20]) {
        const before = ids.length;
        gate.update(quiet);
        vi.advanceTimersByTime(minutes * 60_000 - 1);
        gate.update(quiet);
        expect(ids).toHaveLength(before);
        vi.advanceTimersByTime(1);
        expect(ids).toHaveLength(before + 1);
        gate.update(quiet);
        vi.advanceTimersByTime(60_000);
        expect(ids).toHaveLength(before + 1);
        gate.settleOpportunity(ids[before], true);
      }
      expect(new Set(ids).size).toBe(ids.length);
      gate.update(quiet);
      vi.advanceTimersByTime(25 * 60_000);
      const outstanding = ids.at(-1)!;
      gate.noteSpeech();
      gate.settleOpportunity(outstanding, true); // 她开口后才返回的旧决定
      gate.update(quiet);
      vi.advanceTimersByTime(59_999);
      expect(ids).toHaveLength(6);
      vi.advanceTimersByTime(1);
      expect(ids).toHaveLength(7);
    } finally {
      gate.destroy();
      vi.useRealTimers();
    }
  });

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

  it('静默提醒从开场结束后计时，char的回复播完或乔乔说话都恢复一分钟', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const archive = deferred<void>();
    const { client, core, h } = setup({
      withEvents: false,
      asr: new MultiAsr(['我说完了。'], [['我说完了。']]),
      tts: new ScriptedTts(),
      userAudioStore: { put: async (key) => { if (key.endsWith('/audio.wav')) await archive.promise; } },
      config: { PLAYBACK_NO_PROGRESS_MS: '600000' }
    });
    const reminders = () => core.inputs.filter((input) => input.trigger?.kind === 'proactive_opportunity');
    core.replyFor = (input) => input.trigger?.kind === 'proactive_opportunity' && reminders().length === 2 ? '我在。' : '';
    try {
      await connectV3(h);
      await vi.advanceTimersByTimeAsync(59_999);
      expect(core.inputs.map((input) => input.trigger?.kind)).toEqual(['call_opening']);
      await vi.advanceTimersByTimeAsync(1);
      expect(reminders()).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(299_999);
      expect(reminders()).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(reminders()).toHaveLength(2);

      // 第二次他开口。客户端尚未确认播完，即使超过一分钟也不提问。
      await vi.advanceTimersByTimeAsync(65_000);
      expect(reminders()).toHaveLength(2);
      const segment = framesOf(h, 'segment_end').find((f) => f.response_id === reminders()[1].turnId)!;
      client.drain(String(segment.response_id), String(segment.segment_id), String(segment.attempt_id), Number(segment.total_samples));
      await vi.advanceTimersByTimeAsync(59_999);
      expect(reminders()).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(reminders()).toHaveLength(3);

      // 第三次他选择安静，她在五分钟等待期中说话，这轮即使没有有声回复也会重置。
      await vi.advanceTimersByTimeAsync(299_000);
      client.startInput('in_again');
      await vi.advanceTimersByTimeAsync(2_000);
      expect(reminders()).toHaveLength(3);
      await client.speak();
      await client.feed(1300);
      await vi.advanceTimersByTimeAsync(0);
      expect(framesOf(h, 'input_committed')).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(reminders()).toHaveLength(3); // 她的输入已提交，仍在等语音归档后派给宿主
      archive.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(core.inputs.filter((input) => !input.trigger).map((input) => input.text)).toEqual(['我说完了。']);
      await vi.advanceTimersByTimeAsync(59_999);
      expect(reminders()).toHaveLength(3);
      await vi.advanceTimersByTimeAsync(1);
      expect(reminders()).toHaveLength(4);

      h.session.handleMessage({ t: 'hangup' });
      await vi.advanceTimersByTimeAsync(30 * 60_000);
      expect(reminders()).toHaveLength(4);
    } finally {
      archive.resolve();
      h.session.destroy('test-cleanup');
      vi.useRealTimers();
    }
  });

  it('静默提醒遇到取消、中断、重放或错误时保留当前间隔', async () => {
    vi.useFakeTimers();
    const script = [
      { minutes: 1, result: { type: 'done' } },
      { minutes: 5, result: { type: 'done', cancelled: true } },
      { minutes: 5, result: { type: 'done', interrupted: true } },
      { minutes: 5, result: { type: 'done', replayed: true } },
      { minutes: 5, result: { type: 'error', message: 'test' } },
      { minutes: 5, result: { type: 'done' } },
      { minutes: 10, result: { type: 'done' } }
    ];
    let reminderCount = 0;
    vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init: RequestInit) => {
      const { trigger } = JSON.parse(String(init.body));
      const result = trigger.kind === 'proactive_opportunity' ? script[reminderCount++].result : { type: 'done' };
      return new Response(JSON.stringify(result) + '\n');
    }));
    const { h } = setup({ core: new HttpCoreBridge({ baseUrl: 'https://never-called.invalid' }), withEvents: false });
    try {
      await connectV3(h);
      for (const [i, step] of script.entries()) {
        await vi.advanceTimersByTimeAsync(step.minutes * 60_000 - 1);
        expect(reminderCount).toBe(i);
        await vi.advanceTimersByTimeAsync(1);
        expect(reminderCount).toBe(i + 1);
      }
    } finally {
      h.session.destroy('test-cleanup');
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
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
