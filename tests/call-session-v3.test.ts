// 语音升级（2026-11-27，协议 v3）：正式入口 CallSession 的握手、交棒与用户回合。
// 替代旧 call-session.test.ts 里"半双工/前端发 end/打断=取消"的部分；
// 原有风险（ASR 失败不进模型、空转写落库、挂断不丢已识别文字）在这里按新语义重新表达。
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WS_PROTOCOL_VERSION } from '@siren/contracts';
import { MockAsrProvider } from '@siren/provider-mock';
import { detectExplicitWait, detectIncomplete, detectOutputIntent, RulesEndpointJudge } from '@siren/voice-core';
import {
  MultiAsr,
  RecordingAsr,
  ScriptedTts,
  audioFrames,
  destroyRigSessions,
  framesOf,
  say,
  setup,
  tick,
  until
} from './v3-helpers.ts';

afterEach(() => destroyRigSessions());

describe('协议 v3 握手与媒体就绪', () => {
  it('旧协议客户端被明确拒绝（4008 + error 帧），不悄悄按旧取消语义接入', () => {
    const { h } = setup({ withEvents: false });
    h.session.handleMessage({ t: 'ready', protocol: 2, capabilities: {} as never });
    expect(h.texts().some((frame) => frame.t === 'error' && frame.code === 'unsupported_protocol')).toBe(true);
    expect(h.closeCalls).toContainEqual({ code: 4008, reason: 'unsupported client protocol' });
    expect(framesOf(h, 'ready')).toHaveLength(0);
  });

  it('v3 客户端拿到协议版本、音频约定、声学起声参数，以及"交棒处于退化模式"的事实', () => {
    const { h } = setup({ withEvents: false });
    h.session.handleMessage({ t: 'ready', protocol: 3, capabilities: { continuous_capture: true, playback_cursor: true } });
    const ready = framesOf(h, 'ready')[0]!;
    expect(ready.protocol).toBe(WS_PROTOCOL_VERSION);
    expect(ready.audio).toEqual({ input_rate: 16000, output_rate: 24000, format: 'pcm16' });
    expect(ready.vad).toEqual({ confirm_ms: 200, short_burst_ms: 80, unvoiced_after_ms: 300 });
    expect(ready.capabilities).toEqual({ server_handoff: true, segment_playback: true, server_floor_control: true });
    expect(ready.handoff_degraded).toBe(true); // 没有语义判定组件：界面必须如实显示
    expect(ready.playback_no_progress_ms).toBeGreaterThan(0); // 播放无进展看门狗由服务端统一下发，前端不自带常量
    expect(ready.vad).not.toHaveProperty('end_silence_ms');
  });

  it('媒体就绪=接通：发一次 connected 事实，并给宿主一次开场机会（程序触发话轮，没有用户发言）', async () => {
    const { client, core, posted } = setup();
    await client.connect();
    await until(() => framesOf(client.h, 'output_end').length >= 1, 4000, 'opening turn settled');
    expect(posted.filter((event) => event.type === 'connected')).toEqual([
      expect.objectContaining({ call_id: 'call-test-1', conversation_id: 'conv-test', output_ready: true, state_version: 1, initiator: 'assistant' })
    ]);
    const openings = core.inputs.filter((input) => input.trigger?.kind === 'call_opening');
    expect(openings).toHaveLength(1);
    expect(openings[0]!.text).toBe('');
    expect(framesOf(client.h, 'pcm')).toHaveLength(0); // 开场机会只是机会：宿主可以说不说
  });

  it('浏览器限制导致输出不可用：接通事实如实 output_ready=false', async () => {
    const { client, posted } = setup();
    await client.connect('blocked');
    expect(posted.find((event) => event.type === 'connected')?.output_ready).toBe(false);
  });

  it('没有宿主会话上下文的通话不产生事件、没有开场机会', async () => {
    const { client, core, posted } = setup({ conversationId: null });
    await client.connect();
    expect(posted).toHaveLength(0);
    expect(core.inputs.some((input) => input.trigger)).toBe(false);
  });
});

describe('交棒控制器：退化规则四档（A02）', () => {
  it('明确等待只看最后一个分句：引用别人的"等一下"不是她本人的等待', () => {
    const judge = new RulesEndpointJudge();
    expect(judge.degraded).toBe(true);
    expect(detectExplicitWait('等一下，我想想')).toBe(true);
    expect(detectExplicitWait('嗯你先别说，让我理一理')).toBe(true);
    expect(detectExplicitWait('他让我等一下')).toBe(false);
    expect(detectExplicitWait('她说先别急，然后再说')).toBe(false);
    expect(detectExplicitWait('我跟他说"等一下"')).toBe(false);
    expect(detectExplicitWait('等一下我想想……好了，你说吧')).toBe(false);
    expect(detectIncomplete('我想说的是因为')).toBe(true);
    expect(detectIncomplete('我想说的是')).toBe(true);
    expect(detectIncomplete('今天天气不错。')).toBe(false);
    expect(judge.judge({ text: '今天天气怎么样？', definiteText: '今天天气怎么样？' })).toBe('complete');
    expect(judge.judge({ text: '今天天气怎么样？', definiteText: '' })).toBe('uncertain');
  });

  it('明确等待：静音再久也不交棒；她继续说完后交棒一次、全文一条', async () => {
    const { client, core, h } = setup({
      // 第二个草稿要等她续说够一秒才出现：停顿期间草稿一直停在「等一下，我想想」。
      // 夹具里每条识别流的终稿相同，所以关掉空闲换流，避免把同一段终稿拼两遍
      config: { ASR_IDLE_ROLL_MS: '60000' },
      asr: new MockAsrProvider({ partials: ['等一下，我想想', '等一下，我想想……好了，你说吧'], partialAtBytes: [8000, 60000], final: '等一下，我想想……好了，你说吧。', finalDelayMs: 5 })
    });
    await client.connect();
    client.startInput('in_wait');
    await client.feed(1000, 0.2); // "等一下，我想想"
    client.voice(false);
    await client.feed(6000); // 远超任何普通静音阈值
    expect(framesOf(h, 'input_committed')).toHaveLength(0);
    expect(core.inputs.filter((input) => !input.trigger)).toHaveLength(0);
    expect(framesOf(h, 'input_state').some((frame) => frame.state === 'explicit_wait')).toBe(true);
    client.voice(true);
    await client.feed(1000, 0.2); // "……好了，你说吧。"
    client.voice(false);
    await client.feed(1300);
    await until(() => framesOf(h, 'input_committed').length === 1, 4000, 'commit after wait ends');
    const commits = framesOf(h, 'input_committed');
    expect(commits).toHaveLength(1);
    expect(commits[0]).toMatchObject({ input_id: 'in_wait', action: 'resume' });
    expect(core.inputs.filter((input) => !input.trigger).map((input) => input.text)).toEqual(['等一下，我想想……好了，你说吧。']);
  });

  it('明显没说完的半句话：到点只重新评估，继续保留同一回合', async () => {
    const { client, core, h } = setup({ asr: new MockAsrProvider({ partials: ['我想说的是因为'], final: '我想说的是因为', finalDelayMs: 5 }) });
    await client.connect();
    client.startInput('in_half');
    await client.speak();
    await client.feed(9000);
    expect(framesOf(h, 'input_committed')).toHaveLength(0);
    expect(core.inputs.filter((input) => !input.trigger)).toHaveLength(0);
    expect(framesOf(h, 'input_state').some((frame) => frame.state === 'thinking_wait')).toBe(true);
  });

  it('半句停 2 / 4 / 6 秒再续说：仍是一条输入，只交棒一次（真实阈值：未知草稿 8 秒档）', async () => {
    const { client, core, h, asr } = setup({
      config: { HANDOFF_UNCERTAIN_SILENCE_MS: '8000', HANDOFF_COMPLETE_SILENCE_MS: '3000', HANDOFF_EMPTY_CANCEL_MS: '2000', ASR_IDLE_ROLL_MS: '60000' }
    });
    await client.connect();
    client.startInput('in_pause');
    await client.speak();
    for (const pause of [2000, 4000, 6000]) {
      await client.feed(pause);
      expect(framesOf(h, 'input_committed')).toHaveLength(0);
      client.voice(true); // 续说
      await client.feed(400, 0.2);
      client.voice(false);
    }
    await client.feed(8300); // 说完了：超过未知草稿的 8 秒档
    await until(() => framesOf(h, 'input_committed').length === 1, 4000, 'single commit after pauses');
    expect(framesOf(h, 'input_committed')[0]).toMatchObject({ input_id: 'in_pause' });
    expect(core.inputs.filter((input) => !input.trigger)).toHaveLength(1);
    expect((asr as MockAsrProvider).calls.streamsCreated).toBe(1); // 同一条识别流贯穿整轮
  });

  it('较强完整证据（末句已固定且以句末标点收尾）走约 3 秒档；同样文字但未固定仍走 8 秒档', async () => {
    const definite = setup({ asr: new MockAsrProvider({ partials: ['今天天气怎么样？'], partialsDefinite: true, final: '今天天气怎么样？', finalDelayMs: 5 }) });
    await definite.client.connect();
    definite.client.startInput('in_def');
    await definite.client.speak(400);
    await definite.client.feed(350);
    await until(() => framesOf(definite.h, 'input_committed').length === 1, 2000, 'commit on the 300ms tier');

    const tentative = setup({ asr: new MockAsrProvider({ partials: ['今天天气怎么样？'], final: '今天天气怎么样？', finalDelayMs: 5 }) });
    await tentative.client.connect();
    tentative.client.startInput('in_tent');
    await tentative.client.speak(400);
    await tentative.client.feed(700);
    await tick();
    expect(framesOf(tentative.h, 'input_committed')).toHaveLength(0);
    await tentative.client.feed(300);
    await until(() => framesOf(tentative.h, 'input_committed').length === 1, 2000, 'commit on the 800ms tier');
  });

  it('未知草稿（无固定分句、无句末标点）等到约 8 秒档才交棒', async () => {
    const { client, h } = setup({ asr: new MockAsrProvider({ partials: ['今天天气'], final: '今天天气', finalDelayMs: 5 }) });
    await client.connect();
    client.startInput('in_unknown');
    await client.speak(400);
    await client.feed(700);
    await tick();
    expect(framesOf(h, 'input_committed')).toHaveLength(0);
    await client.feed(300);
    await until(() => framesOf(h, 'input_committed').length === 1, 2000, 'unknown-draft commit');
  });
});

describe('用户回合：提交边界与原声保护', () => {
  it('完整一轮：起声→草稿替换→交棒一次→宿主收到一条用户话轮→片段播完后话轮落库', async () => {
    const { client, core, h } = setup();
    await client.connect();
    const turnId = await say(client, 'in_1');
    const userTurns = core.inputs.filter((input) => !input.trigger);
    expect(userTurns).toHaveLength(1);
    expect(userTurns[0]).toMatchObject({ callId: 'call-test-1', conversationId: 'conv-test', turnId, text: '今天天气怎么样？', modality: 'voice_call' });
    expect(framesOf(h, 'input_committed')[0]).toMatchObject({ input_id: 'in_1', turn_id: turnId, action: 'resume' });
    // 草稿是替换语义的快照：修订号单调递增
    const revisions = framesOf(h, 'draft').map((frame) => Number(frame.revision));
    expect(revisions.length).toBeGreaterThan(0);
    expect([...revisions].sort((a, b) => a - b)).toEqual(revisions);
    // 回复按句成片段；全部真正播完后话轮落库 completed，逐片段播放事实为 drained
    await until(() => framesOf(h, 'segment_end').filter((frame) => frame.response_id === turnId).length >= 2, 4000, 'both segments sent');
    expect(client.turnRows().some((row) => row.id === turnId)).toBe(false); // 播完之前不落终态
    await client.drainResponse(turnId);
    await until(() => client.turnRows().some((row) => row.id === turnId && row.outcome === 'completed'), 4000, 'turn recorded');
    const row = client.turnRows().find((item) => item.id === turnId)!;
    expect(row.interrupted).toBe(0);
    expect(row.user_text).toBe('今天天气怎么样？');
    expect(JSON.parse(row.playback_json!)).toEqual({ basis: 'client_drained' });
    expect(client.segmentRows(turnId).map((fact) => [fact.sequence, fact.state])).toEqual([[1, 'drained'], [2, 'drained']]);
    await until(() => framesOf(h, 'output_end').some((frame) => frame.response_id === turnId && frame.state === 'completed'), 4000, 'output_end');
  });

  it('等 ASR 终稿时她又开口：撤销本次交棒，继续同一 input_id，仍然只提交一次', async () => {
    const { client, core, h } = setup({ asr: new MockAsrProvider({ partials: ['今天'], final: '今天天气', finalDelayMs: 120 }) });
    await client.connect();
    client.startInput('in_revoke');
    await client.speak();
    await client.feed(900); // 触发 finalizing（开始等终稿）
    await until(() => framesOf(h, 'input_state').some((frame) => frame.state === 'finalizing'), 2000, 'finalizing');
    client.voice(true); // 终稿还没回来就重新开口
    await client.feed(600, 0.2);
    client.voice(false);
    await client.feed(1300);
    await until(() => framesOf(h, 'input_committed').length === 1, 4000, 'single commit after revoke');
    await client.feed(2000);
    expect(framesOf(h, 'input_committed')).toHaveLength(1);
    expect(framesOf(h, 'input_committed')[0]!.input_id).toBe('in_revoke');
    expect(core.inputs.filter((input) => !input.trigger)).toHaveLength(1);
  });

  it('误触发/噪声：空草稿作废——不创建用户消息、不调用模型，话轮如实落库 asr_empty', async () => {
    const { client, core, h } = setup({ asr: new MockAsrProvider({ partials: [], final: '', finalDelayMs: 1 }) });
    await client.connect();
    client.startInput('in_noise');
    client.voice(false);
    await client.feed(600);
    await until(() => framesOf(h, 'input_state').some((frame) => frame.state === 'cancelled'), 2000, 'cancelled');
    expect(core.inputs.filter((input) => !input.trigger)).toHaveLength(0);
    expect(framesOf(h, 'input_committed')).toHaveLength(0);
    const rows = client.userTurnRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.outcome).toBe('asr_empty');
    expect(rows[0]!.user_text).toBeNull();
  });

  it('ASR 失败：明确 error 帧，不提交、不进模型，话轮落库 asr_failed', async () => {
    const put = vi.fn(async () => undefined);
    const { client, core, h, db } = setup({ asr: new MockAsrProvider({ failEnd: true }), userAudioStore: { put } });
    await client.connect();
    client.startInput('in_fail');
    await client.speak();
    await client.feed(1500);
    await until(() => h.texts().some((frame) => frame.t === 'error' && frame.code === 'asr_failed'), 2000, 'asr error frame');
    expect(core.inputs.filter((input) => !input.trigger)).toHaveLength(0);
    expect(client.userTurnRows()[0]?.outcome).toBe('asr_failed');
    expect(put).not.toHaveBeenCalled();
    expect(db.prepare("SELECT id FROM voice_assets WHERE direction='user'").all()).toEqual([]);
  });

  it('ASR 建连失败：用回合自己保留的音频按同一边界重开一条（至多一次），仍然完成提交', async () => {
    const asr = new MockAsrProvider({ connectFailures: 1, finalDelayMs: 5 });
    const { client, core } = setup({ asr });
    await client.connect();
    await say(client, 'in_retry');
    expect((asr as MockAsrProvider).calls.streamsCreated).toBe(2);
    expect(core.inputs.filter((input) => !input.trigger)).toHaveLength(1);
  });

  it('ASR 连续两次建连失败：立即如实报 asr_failed，不让她对着死连接说完一整句', async () => {
    const { client, core, h } = setup({ asr: new MockAsrProvider({ connectFailures: 2 }) });
    await client.connect();
    client.startInput('in_dead');
    await client.feed(300, 0.2);
    await until(() => h.texts().some((frame) => frame.t === 'error' && frame.code === 'asr_failed'), 2000, 'asr failure surfaced');
    expect(core.inputs.filter((input) => !input.trigger)).toHaveLength(0);
  });

  it('长静音释放识别连接、重新开口换流接续：回合仍是同一个，真实重复的内容不会被去重掉', async () => {
    const { client, core, asr } = setup({
      config: { ASR_IDLE_ROLL_MS: '1000', HANDOFF_UNCERTAIN_SILENCE_MS: '5000', HANDOFF_COMPLETE_SILENCE_MS: '3000', HANDOFF_EMPTY_CANCEL_MS: '2000' }
    });
    await client.connect();
    client.startInput('in_roll');
    await client.speak();
    await client.feed(1200); // 无声超过 idle roll：第一条识别流被收口
    expect((asr as MockAsrProvider).calls.streamsCreated).toBe(1);
    expect(framesOf(client.h, 'input_committed')).toHaveLength(0);
    client.voice(true);
    await client.speak();
    await client.feed(5200);
    await until(() => framesOf(client.h, 'input_committed').length === 1, 4000, 'commit after stream roll');
    expect((asr as MockAsrProvider).calls.streamsCreated).toBe(2);
    expect(framesOf(client.h, 'input_committed')[0]!.input_id).toBe('in_roll');
    // 两条流各自的终稿都保留（夹具里两句话相同——字符串去重会把它错删成一句）
    expect(core.inputs.filter((input) => !input.trigger).map((input) => input.text)).toEqual(['今天天气怎么样？今天天气怎么样？']);
  });

  it('起声前的音频恰好补发一次，之后实时续接：不重首词、边界不漏帧（A01 服务端侧）', async () => {
    const asr = new RecordingAsr({ final: '你好。', partials: ['你', '你好'] });
    const { client } = setup({ asr });
    await client.connect();
    await client.feed(500, 0.2); // 起声之前已经在说的音头
    client.startInput('in_pre', 60);
    await client.speak(400);
    await client.feed(1200);
    await until(() => framesOf(client.h, 'input_committed').length === 1, 4000, 'commit');
    const feeds = asr.streams[0]!.feeds;
    // 起声点前 300ms 引导 + 起声前 60ms 音头 = 360ms = 11520 字节，一次补发
    expect(feeds[0]!.length).toBe(11520);
    expect(feeds[0]!.some((byte) => byte !== 0)).toBe(true);
    // 之后每帧 640 字节实时续接；400ms 有声音频全部送到（第 2~21 帧）
    expect(feeds.slice(1).every((feed) => feed.length === 640)).toBe(true);
    expect(feeds.length).toBeGreaterThan(21);
    // 静音到约 800ms 就交棒，之后的静音不再送往识别：总量 = 补发 + 有声 + 交棒前的静音
    const fedSilenceMs = (asr.streams[0]!.fedBytes - 11520 - 400 * 32) / 32;
    expect(fedSilenceMs).toBeGreaterThanOrEqual(800);
    expect(fedSilenceMs).toBeLessThan(1200);
  });

  it('热词（来自宿主既有个人词源的识别提示）进入每一条识别流', async () => {
    const asr = new MockAsrProvider({ finalDelayMs: 5 });
    const { client } = setup({ asr, hotwords: ['宿主用户', 'char'] });
    await client.connect();
    await say(client, 'in_hot');
    expect(asr.streamOptions[0]!.hotwords).toEqual(['宿主用户', 'char']);
  });

  it('静音：有话就按已说的交棒一次；解除静音不补发静音期间的音频', async () => {
    const { client, core } = setup();
    await client.connect();
    client.startInput('in_mute');
    await client.speak();
    client.h.session.handleMessage({ t: 'mute', muted: true, pos: client.pos });
    await until(() => framesOf(client.h, 'input_committed').length === 1, 4000, 'commit on mute');
    client.pos += 16000 * 2; // 静音 2 秒：客户端位置照常前进，但没有音频上行
    client.h.session.handleMessage({ t: 'mute', muted: false, pos: client.pos });
    await client.feed(600);
    expect(core.inputs.filter((input) => !input.trigger)).toHaveLength(1);
  });

  it('采集丢失：通话按 device_lost 收口（4007），未提交回合的已识别文字留档为 interrupted，之后不再有任何帧', async () => {
    const { client, h, posted } = setup();
    await client.connect();
    client.startInput('in_lost');
    await client.speak();
    const before = h.frames.length;
    h.session.handleMessage({ t: 'capture', event: 'lost', capture_id: client.captureId, detail: 'track ended' });
    expect(h.closeCalls).toContainEqual({ code: 4007, reason: 'capture device lost' });
    await client.feed(500, 0.2);
    client.voice(true);
    h.session.handleMessage({ t: 'hangup' });
    expect(h.frames.length).toBe(before);
    const rows = client.userTurnRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ outcome: 'interrupted', interrupted: 1 });
    expect(rows[0]!.user_text).toBe('今天天气'); // 未提交的草稿留档，不冒充已提交原话
    expect(posted.filter((event) => event.type === 'ended')).toEqual([
      expect.objectContaining({ call_id: 'call-test-1', reason: 'device_lost', initiator: 'server', had_session: true })
    ]);
  });
});

describe('只暂停不取消：插话保留旧回复并排队（A05、A06）', () => {
  it('A 播放中她说 B：A 的模型与 TTS 都不被取消，A 的剩余片段照常下发，B 的音频排在 A 之后', async () => {
    const tts = new ScriptedTts();
    const gate = tts.gate(2); // A 的第二句停在合成中途
    const { client, core, h } = setup({ tts, reply: '第一句。第二句。第三句。' });
    await client.connect();
    const cancel = vi.spyOn(core, 'cancel');
    const aId = await say(client, 'in_A');
    await until(() => tts.calls.length === 2, 4000, 'A:2 in flight');
    const aFramesBefore = audioFrames(h).filter((frame) => frame.response_id === aId).length;
    const bId = await say(client, 'in_B');
    expect(cancel).not.toHaveBeenCalled();
    expect(framesOf(h, 'output_discarded')).toHaveLength(0);
    expect(audioFrames(h).filter((frame) => frame.response_id === aId).length).toBe(aFramesBefore);
    expect(audioFrames(h).some((frame) => frame.response_id === bId)).toBe(false); // FIFO：B 不插队
    gate.resolve();
    await until(() => framesOf(h, 'segment_end').filter((frame) => frame.response_id === bId).length >= 1, 4000, 'B audio follows A');
    await until(() => framesOf(h, 'segment_end').filter((frame) => frame.response_id === aId).length === 3, 4000, 'A fully delivered');
    const order = audioFrames(h).filter((frame) => frame.response_id === aId || frame.response_id === bId).map((frame) => frame.response_id);
    const firstB = order.indexOf(bId);
    expect(order.slice(0, firstB).every((id) => id === aId)).toBe(true);
    expect(order.slice(firstB).every((id) => id === bId)).toBe(true);
    expect(cancel).not.toHaveBeenCalled();
  });

  it('连续多次插话：回复按提交顺序排队，每次的旧内容都保留', async () => {
    const { client, core, h } = setup({ reply: '一。二。' });
    await client.connect();
    const ids: string[] = [];
    for (const inputId of ['in_A', 'in_B', 'in_C', 'in_D']) {
      ids.push(await say(client, inputId));
      await until(() => framesOf(h, 'segment_end').filter((frame) => frame.response_id === ids[ids.length - 1]).length >= 2, 4000, 'reply delivered');
      await client.drainResponse(ids[ids.length - 1]!);
    }
    expect(core.inputs.filter((input) => !input.trigger).map((input) => input.turnId)).toEqual(ids);
    const delivered = audioFrames(h).filter((frame) => ids.includes(frame.response_id)).map((frame) => frame.response_id);
    const firstSeen: string[] = [];
    for (const id of delivered) if (!firstSeen.includes(id)) firstSeen.push(id);
    expect(firstSeen).toEqual(ids);
    for (const id of ids) expect(delivered.filter((item) => item === id).length).toBeGreaterThan(0);
  });

  it('下一次用户话轮带上"已生成 vs 实际听到"的事实（片段粒度，不伪造已听字数）', async () => {
    const { client, core, h } = setup({ reply: '第一句。第二句。第三句。' });
    await client.connect();
    const aId = await say(client, 'in_A');
    await until(() => framesOf(h, 'segment_end').filter((frame) => frame.response_id === aId).length === 3, 4000, 'A fully sent');
    await client.drainResponse(aId, 1); // 只听完第一句
    const second = framesOf(h, 'segment_end').find((frame) => frame.response_id === aId && frame.segment_id === `${aId}:2`)!;
    client.drain(aId, String(second.segment_id), String(second.attempt_id), Math.floor(Number(second.total_samples) / 2)); // 第二句听了一半
    await say(client, 'in_B');
    const report = core.inputs.filter((input) => !input.trigger)[1]!.playbackReport!;
    expect(report).toEqual([
      {
        responseId: aId,
        segmentsTotal: 3,
        segmentsDrained: 1,
        partial: { sequence: 2, playedSamples: expect.any(Number), totalSamples: Number(second.total_samples) },
        unplayedFrom: 3,
        discarded: false,
        segments: [
          { sequence: 1, state: 'drained', playedSamples: expect.any(Number), totalSamples: expect.any(Number) },
          { sequence: 2, state: 'partial', playedSamples: expect.any(Number), totalSamples: Number(second.total_samples) },
          { sequence: 3, state: 'sent', playedSamples: 0, totalSamples: expect.any(Number) }
        ]
      }
    ]);
    expect(report[0]!.partial!.playedSamples).toBe(Number(second.total_samples) / 2);
  });

  it('明确舍弃："别说了"只终结被打断那条回复的音频——取消它的 TTS、不再合成其余片段、不取消模型执行', async () => {
    const tts = new ScriptedTts();
    const gate = tts.gate(2);
    const { client, core, h } = setup({ tts, reply: '第一句。第二句。第三句。', asr: new MultiAsr(['今天天气怎么样？', '别说了'], [['今天'], ['别说了']]) });
    await client.connect();
    const cancel = vi.spyOn(core, 'cancel');
    const aId = await say(client, 'in_A');
    await until(() => tts.calls.length === 2, 4000, 'A:2 in flight');
    const bId = await say(client, 'in_B');
    expect(framesOf(h, 'input_committed').find((frame) => frame.input_id === 'in_B')!.action).toBe('discard');
    expect(framesOf(h, 'output_discarded').map((frame) => frame.response_id)).toEqual([aId]);
    expect(framesOf(h, 'output_end').find((frame) => frame.response_id === aId)!.state).toBe('discarded');
    await until(() => tts.calls[1]!.aborted, 4000, 'A:2 synthesis cancelled');
    gate.resolve();
    await until(() => framesOf(h, 'segment_end').filter((frame) => frame.response_id === bId).length >= 2, 4000, 'B reply audio');
    await client.drainResponse(bId);
    await until(() => framesOf(h, 'output_end').some((frame) => frame.response_id === bId), 4000, 'B settled');
    // 被打断的回复：第二句的合成被取消、第三句从未启动；B 自己的回复照常
    expect(tts.calls.filter((call) => call.text.startsWith('第二句') || call.text.startsWith('第三句'))).toHaveLength(1);
    expect(cancel).not.toHaveBeenCalled();
    // 该回复后续没有再出声
    expect([...new Set(audioFrames(h).filter((frame) => frame.response_id === aId).map((frame) => frame.segment_id))]).toEqual([`${aId}:1`]);
  });

  it('引用同一句话（"他说别说了"）不清队列，旧回复照常继续', async () => {
    const tts = new ScriptedTts();
    const gate = tts.gate(2);
    const { client, h } = setup({ tts, reply: '第一句。第二句。第三句。', asr: new MultiAsr(['今天天气怎么样？', '他说别说了'], [['今天'], ['他说别说了']]) });
    await client.connect();
    const aId = await say(client, 'in_A');
    await until(() => tts.calls.length === 2, 4000, 'A:2 in flight');
    await say(client, 'in_B');
    expect(framesOf(h, 'input_committed').find((frame) => frame.input_id === 'in_B')!.action).toBe('resume');
    expect(framesOf(h, 'output_discarded')).toHaveLength(0);
    gate.resolve();
    await until(() => framesOf(h, 'segment_end').filter((frame) => frame.response_id === aId).length === 3, 4000, 'A continues');
    expect(tts.calls.every((call) => !call.aborted)).toBe(true);
  });

  it('舍弃意图的判定：否定、转述、讨论、长句都不删', () => {
    expect(detectOutputIntent('别说了', { hasInterruptedResponse: true })).toBe('discard');
    expect(detectOutputIntent('你先别说完', { hasInterruptedResponse: true })).toBe('discard');
    // D06：临时「停一下」按暂停处理，不永久舍弃旧回复
    expect(detectOutputIntent('停一下', { hasInterruptedResponse: true })).toBe('none');
    expect(detectOutputIntent('先停一下', { hasInterruptedResponse: true })).toBe('none');
    expect(detectOutputIntent('停掉', { hasInterruptedResponse: true })).toBe('discard');
    expect(detectOutputIntent('他说别说了', { hasInterruptedResponse: true })).toBe('none');
    expect(detectOutputIntent('不是让你别说', { hasInterruptedResponse: true })).toBe('none');
    expect(detectOutputIntent('别说了是什么意思', { hasInterruptedResponse: true })).toBe('none');
    expect(detectOutputIntent('别说了', { hasInterruptedResponse: false })).toBe('none');
  });
});
