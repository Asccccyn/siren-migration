// 语音升级架构审计补丁回归测试（覆盖 Siren 侧 P0/P1 架构缺口修复）
import { afterEach, describe, expect, it } from 'vitest';
import type { AsrStream, AsrStreamHandlers, CallEvent, StreamAsrOptions, StreamAsrProvider, TtsProvider } from '@siren/contracts';
import { MockAsrProvider } from '@siren/provider-mock';
import { createLogger } from '@siren/telemetry';
import {
  CallEventNotifier,
  CallTurnRecorder,
  PrebufferedAsrSession,
  ResponsePlan,
  SentenceSplitter,
  TtsRunTimeoutError,
  TtsScheduler,
  createOidoSpeakerVerifier,
  detectExplicitWait
} from '@siren/voice-core';
import { MultiAsr, RecordingAsr, ScriptedTts, destroyRigSessions, framesOf, say, setup, tick, until } from './v3-helpers.ts';

afterEach(() => destroyRigSessions());

describe('Siren P0 架构缺口回归', () => {
  it('P0-1：播放暂停时冻结服务端播放看门狗，恢复后正常 drained，不误判 unknown', async () => {
    const { client, h } = setup({ reply: '一句。', config: { PLAYBACK_NO_PROGRESS_MS: '40' } });
    await client.connect();
    const id = await say(client, 'in_pause_wd');
    await until(() => framesOf(h, 'segment_end').some((frame) => frame.response_id === id), 4000, 'segment sent');
    // 她起声暂停了播放
    h.session.handleMessage({ t: 'playback', state: 'paused', reason: 'user_speaking', pos: client.pos });
    // 暂停超过 segmentAudioMs(180) + noProgressMs*2(80) = 260ms
    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(framesOf(h, 'output_end').some((frame) => frame.response_id === id)).toBe(false);
    // 恢复播放并正常播完
    h.session.handleMessage({ t: 'playback', state: 'playing', pos: client.pos });
    await client.drainResponse(id);
    await until(() => framesOf(h, 'output_end').some((frame) => frame.response_id === id), 4000, 'output_end after resume');
    expect(client.segmentRows(id).map((row) => row.state)).toEqual(['drained']);
  });

  it('P0-2：TTS 截断（completeness=truncated）的片段播完后记为 partial，绝不冒充 drained', async () => {
    const tts: TtsProvider = {
      synthesize: () => Promise.reject(new Error('unused')),
      async *synthesizeStream() {
        yield { audio: Buffer.alloc(24000 * 2 * 0.2), sampleRate: 24000, finish: { completeness: 'truncated' } };
      }
    };
    const { client, h } = setup({ tts, reply: '被截断的一句。' });
    await client.connect();
    const id = await say(client, 'in_trunc');
    await until(() => framesOf(h, 'segment_end').some((frame) => frame.response_id === id), 4000, 'truncated segment sent');
    expect(framesOf(h, 'segment_end').find((frame) => frame.response_id === id)!.completeness).toBe('truncated');
    await client.drainResponse(id);
    await until(() => framesOf(h, 'output_end').some((frame) => frame.response_id === id), 4000, 'output_end');
    expect(framesOf(h, 'output_end').find((frame) => frame.response_id === id)!.state).toBe('partial_failed');
    expect(client.segmentRows(id).map((row) => row.state)).toEqual(['partial']);
  });

  it('P0-3：持续讲话超过 streamHardMaxMs 时硬换流立即续开下一条识别流，不丢后半段语音', async () => {
    const asr = new RecordingAsr({ partials: ['前半句'], final: '一句', finalDelayMs: 5 });
    const { client, core } = setup({
      asr,
      config: { ASR_STREAM_SOFT_MAX_MS: '200', ASR_STREAM_HARD_MAX_MS: '400', ASR_IDLE_ROLL_MS: '60000' }
    });
    await client.connect();
    client.startInput('in_hard_roll');
    // 持续有声 900ms，越过 400ms 硬上限
    await client.feed(900, 0.2);
    expect(asr.streams.length).toBeGreaterThanOrEqual(2);
    expect(asr.streams[1]!.fedBytes).toBeGreaterThan(0);
    client.voice(false);
    await client.feed(1300);
    await until(() => framesOf(client.h, 'input_committed').length === 1, 4000, 'commit after hard roll');
    expect(core.inputs.filter((input) => !input.trigger)).toHaveLength(1);
  });

  it('P0-4：ASR 建连挂死按 connectTimeoutMs 报 asr_timeout（而非静默空作废）；短词无 partial 经 end 拿到 final', async () => {
    let created = 0;
    const hungAsr: StreamAsrProvider = {
      createStream(): Promise<AsrStream> {
        created += 1;
        return new Promise<AsrStream>(() => {
          // 永不就绪
        });
      }
    };
    const rigHung = setup({
      asr: hungAsr as never,
      config: { ASR_CONNECT_TIMEOUT_MS: '50', HANDOFF_EMPTY_CANCEL_MS: '500' }
    });
    await rigHung.client.connect();
    rigHung.client.startInput('in_hung');
    await rigHung.client.feed(200, 0.2);
    await until(() => framesOf(rigHung.h, 'error').some((frame) => frame.code === 'asr_timeout'), 3000, 'asr_timeout surfaced');
    expect(created).toBe(2); // 首次 + 至多一次重开

    // 短词没有 partial，但在 end() 返回 final="嗯"：不能被 emptyCancelMs 直接取消掉
    const shortAsr = new MockAsrProvider({ partials: [], final: '嗯', finalDelayMs: 5 });
    const rigShort = setup({ asr: shortAsr, config: { HANDOFF_EMPTY_CANCEL_MS: '200' } });
    await rigShort.client.connect();
    rigShort.client.startInput('in_short');
    await rigShort.client.feed(120, 0.2);
    rigShort.client.voice(false);
    await rigShort.client.feed(300);
    await until(() => framesOf(rigShort.h, 'input_committed').length === 1, 3000, 'short word committed');
    expect(framesOf(rigShort.h, 'input_committed')[0]!.text).toBe('嗯');
  });

  it('P0-4b：ASR prebuffer 溢出后即使迟到建连成功也绝不带着空洞继续喂音频', async () => {
    let resolveStream!: (stream: AsrStream) => void;
    let fedAfterConnect = 0;
    let aborted = 0;
    const provider: StreamAsrProvider = {
      createStream: (_o: StreamAsrOptions, _h: AsrStreamHandlers) => new Promise<AsrStream>((r) => { resolveStream = r; })
    };
    const prebuf = new PrebufferedAsrSession(provider, { language: 'zh-CN' }, {}, 100, 5000);
    const connectPromise = prebuf.connect();
    prebuf.feed(Buffer.alloc(80));
    prebuf.feed(Buffer.alloc(80)); // 触发溢出
    expect(prebuf.didOverflow).toBe(true);
    resolveStream({
      feed: () => { fedAfterConnect += 1; },
      end: async () => ({ text: '', language: 'zh-CN', durationMs: 0, segments: [] }),
      abort: () => { aborted += 1; }
    });
    await connectPromise;
    prebuf.feed(Buffer.alloc(40));
    expect(fedAfterConnect).toBe(0);
    expect(aborted).toBe(1);
    expect(prebuf.isReady).toBe(false);
  });

  it('P0-5：明确舍弃（discardResponse）立即结算话轮落库，保留真实回复正文与播放事实', async () => {
    const tts = new ScriptedTts();
    const gate = tts.gate(2);
    const rig = setup({
      tts,
      reply: '第一句。第二句。第三句。',
      asr: new MultiAsr(['今天天气怎么样？', '别说了'], [['今天'], ['别说了']])
    });
    await rig.client.connect();
    const idA = await say(rig.client, 'in_discard_a');
    await until(() => tts.calls.length === 2, 4000, 'A:2 synthesizing');
    await say(rig.client, 'in_discard_b');
    gate.resolve();
    await until(() => rig.client.turnRows().some((row) => row.id === idA), 4000, 'discarded turn settled immediately');
    const rowA = rig.client.turnRows().find((row) => row.id === idA)!;
    expect(rowA.assistant_text).toBe('第一句。第二句。第三句。');
    expect(rowA.sent_audio_ms).toBeGreaterThan(0);
  });
});

describe('Siren P1 架构缺口回归', () => {
  it('P1-1：segmentMaxAudioMs 硬限截断失控 TTS；孤立 * 不锁死 SentenceSplitter；超长段拆分不静默丢弃', async () => {
    const splitter = new SentenceSplitter({ softChars: 20, maxChars: 40 });
    const parts = [...splitter.push('这里有一个孤立的*星号。后面还有第二句。'), splitter.flush()].filter(Boolean);
    expect(parts).toEqual(['这里有一个孤立的*星号。', '后面还有第二句。']);

    // 失控 TTS 输出 2 秒音频，受 segmentMaxAudioMs=100ms 截断为 truncated
    const runawayTts: TtsProvider = {
      synthesize: () => Promise.reject(new Error('unused')),
      async *synthesizeStream() {
        yield { audio: Buffer.alloc(24000 * 2 * 2), sampleRate: 24000, finish: { completeness: 'complete' } };
      }
    };
    const { client, h } = setup({
      tts: runawayTts,
      reply: '短句。',
      config: { SEGMENT_MAX_AUDIO_MS: '100', SEGMENT_MAX_INPUT_CHARS: '10' }
    });
    await client.connect();
    const id = await say(client, 'in_budget');
    await until(() => framesOf(h, 'segment_end').some((frame) => frame.response_id === id), 4000, 'truncated by budget');
    const end = framesOf(h, 'segment_end').find((frame) => frame.response_id === id)!;
    expect(end.completeness).toBe('truncated');
    expect(Number(end.total_samples)).toBeLessThanOrEqual(2400); // 100ms @ 24kHz
  });

  it('P1-2：CallEventNotifier 终态 ended 优先且作废未达的 connected 与过期环境观察，不队头阻塞', async () => {
    const delivered: CallEvent[] = [];
    let allowConnected = false;
    const storeEvents = new Map<string, CallEvent>();
    const notifier = new CallEventNotifier({
      store: {
        insert: (e) => {
          if (storeEvents.has(e.event_id)) return false;
          storeEvents.set(e.event_id, e);
          return true;
        },
        markDelivered: (id) => { storeEvents.delete(id); },
        listUndelivered: () => [...storeEvents.values()]
      },
      logger: createLogger({ level: 'error' }),
      retryBaseMs: 30,
      maxRetryMs: 60,
      post: async (event) => {
        if (event.type === 'connected' && !allowConnected) return 'unreachable';
        delivered.push(event);
        return 'ok';
      }
    });
    notifier.emit({ type: 'connected', call_id: 'call_1', conversation_id: 'conv', at: new Date().toISOString(), state_version: 1, initiator: 'assistant', output_ready: true });
    // 已过期的环境观察
    notifier.emit({
      type: 'environment_observation',
      call_id: 'call_2',
      conversation_id: 'conv',
      at: new Date().toISOString(),
      state_version: 1,
      initiator: 'server',
      observation: {
        observation_id: 'obs_old', analysis_id: 'a1', version: 1,
        window: { from: '2020-01-01T00:00:00Z', to: '2020-01-01T00:00:10Z' },
        events: [], coverage: { analyzed_s: 10, gaps: [] }, possibly_contaminated: false,
        expires_at: '2020-01-01T00:01:00Z'
      }
    });
    await tick();
    // call_1 结束：ended 必须立刻投递并作废排队重投中的 connected
    notifier.emit({ type: 'ended', call_id: 'call_1', conversation_id: 'conv', at: new Date().toISOString(), state_version: 2, initiator: 'user', reason: 'user_hangup', had_session: true });
    allowConnected = true;
    await notifier.settled();
    expect(delivered.map((e) => `${e.call_id}:${e.type}`)).toEqual(['call_1:ended']);
    notifier.stop();
  });

  it('P1-3：静音不强交 explicit_wait、拦截在途残帧；capture_id 切换不抛 non-monotonic', async () => {
    const { client, core, h } = setup({
      asr: new MockAsrProvider({ partials: ['等一下，我想想'], final: '等一下，我想想', finalDelayMs: 5 })
    });
    await client.connect();
    client.startInput('in_mute_wait');
    await client.feed(400, 0.2);
    // 静音：明确等待不能被强行提交给模型
    h.session.handleMessage({ t: 'mute', muted: true, pos: client.pos });
    await tick();
    expect(core.inputs.filter((input) => !input.trigger)).toHaveLength(0);
    // 静音期间发残帧和 input_start 被拦截
    h.session.handleBinary(Buffer.alloc(640));
    h.session.handleMessage({ t: 'input_start', input_id: 'in_while_muted', onset_pos: client.pos });
    expect(framesOf(h, 'input_opened').some((frame) => frame.input_id === 'in_while_muted')).toBe(false);
    // 解除静音后更换 capture_id（位置重新归 0）：不能崩 4004
    h.session.handleMessage({ t: 'mute', muted: false, pos: client.pos + 3200 });
    h.session.handleMessage({ t: 'capture', event: 'started', capture_id: 'cap_new_device' });
    expect(() => h.session.handleBinary(Buffer.alloc(640))).not.toThrow();
    expect(h.closeCalls).toHaveLength(0);
  });

  it('P1-4 & P1-5：archiveReply 零帧失败段不冒充 complete；TtsRunTimeoutError 保留 provider_timeout；filler 不跳正文序号；引号正则修正', async () => {
    const plan = new ResponsePlan('resp_1');
    plan.insertFiller({ ttsScript: '嗯', direction: null });
    const s1 = plan.addSegment('第一句。', 'content', { ttsScript: '第一句。', direction: null });
    const s2 = plan.addSegment('第二句。', 'content', { ttsScript: '第二句。', direction: null });
    expect(plan.segments.map((s) => s.sequence)).toEqual([0, 1, 2]);
    s1.state = 'sent';
    s1.completeness = 'complete';
    s2.state = 'failed';
    plan.close('第一句。第二句。');

    let savedCompleteness: string | undefined;
    const recorder = new CallTurnRecorder(undefined, createLogger({ level: 'error' }), {
      callId: 'c1',
      conversationId: 'conv',
      profile: { id: 'p1', displayName: 'p1', language: 'zh-CN', provider: 'local', voiceId: 'v1', defaultEmotion: 'warm', defaultSpeed: 1 },
      modelRevision: null,
      assetsRepo: {
        findByMessageId: () => null,
        insert: (rec: { completeness?: string }) => { savedCompleteness = rec.completeness; return { inserted: true, existing: rec }; }
      } as never,
      store: { put: async () => undefined }
    });
    const frames = new Map<string, Buffer[]>([[s1.segmentId, [Buffer.alloc(960)]]]);
    await recorder.archiveReply(plan, frames, 24000, '第一句。第二句。');
    expect(savedCompleteness).toBe('partial');

    // TtsScheduler 保留 TtsRunTimeoutError（即使 provider 抛的是泛化错误）
    const scheduler = new TtsScheduler(1, { queueTimeoutMs: 1000, runTimeoutMs: 30, longJobQueueTimeoutMs: 1000 });
    await expect(
      scheduler.run({ source: 'call_segment' }, undefined, (signal) => new Promise((_, reject) => {
        signal.addEventListener('abort', () => reject(new Error('generic provider abort')), { once: true });
      }))
    ).rejects.toBeInstanceOf(TtsRunTimeoutError);

    // detectExplicitWait 英文撇号与双引号修正
    expect(detectExplicitWait("I'm fine，等一下，我想想")).toBe(true);
    expect(detectExplicitWait('他说"等一下，我想想"')).toBe(false);
  });

  it('裁定 1：旁人声经本地声纹核验后不送模型，作废回合恢复播放，并转报 nearby_speech 背景音事件', async () => {
    const verifier = createOidoSpeakerVerifier({
      baseUrl: 'http://127.0.0.1:8791',
      token: 'siren-tok',
      fetchImpl: async () => new Response(JSON.stringify({ status: 'bystander', matched: false, score: 0.18, threshold: 0.42 }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      })
    });
    const { client, core, h, posted } = setup({ speakerVerifier: verifier });
    await client.connect();
    client.startInput('in_bystander');
    await client.speak();
    await client.feed(1300);
    await until(() => framesOf(h, 'input_state').some((f) => f.state === 'cancelled' && f.reason === 'bystander_speech'), 4000, 'bystander cancelled');
    expect(framesOf(h, 'input_committed')).toHaveLength(0);
    expect(core.inputs.filter((input) => !input.trigger)).toHaveLength(0);
    await until(() => posted.some((ev) => ev.type === 'environment_observation'), 4000, 'nearby_speech emitted');
    const envEv = posted.find((ev) => ev.type === 'environment_observation')!;
    expect(envEv.observation?.events.some((e) => e.class === 'nearby_speech')).toBe(true);

    // fail-open 验证：oído 不可达时返回 unknown，不误拦用户正常说话
    const failOpen = createOidoSpeakerVerifier({
      baseUrl: 'http://127.0.0.1:1',
      token: 'siren-tok',
      fetchImpl: async () => { throw new Error('ECONNREFUSED'); }
    });
    expect(await failOpen([Buffer.alloc(3200)], 16000)).toEqual({ status: 'unknown' });
  });
});
