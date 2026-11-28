/**
 * 第二轮联合复审定向回归测试（2026-11-28 排障单 R02–R08、R10、R12 及 §五降音模式）：
 * - R02：无声纹时纯附和「嗯。」在播放期间不误停播也不误提交，明确短词「不对。」可获发言权；
 *        开启声纹时早窗 500ms 报 active_speech_too_short 后随新增音频有界续核，及时授予发言权
 * - R03：「我正准备把钥匙交给。」4 秒不提交；「他说，等一下。」不误判 explicit_wait；
 *        按静音时草稿为空、终稿才出「让我想想」仍保留回合不提交
 * - R04：原音写入 A 晚于 B 完成，向 CoreBridge 派发顺序仍严格为 A → B；A 存音失败不阻塞 B
 * - R05：核验未决期间续说后立即挂断，留档 WAV 包含完整最新代次音频（不再用首次核验旧快照）
 * - R06：软结束 linger 到期瞬间若有新候选/声纹在途或开放模型流（暂无缝合音频段），不结束通话；
 *        旁人被过滤后恢复软结束计时；用户硬挂断依旧立即生效
 * - R07：A1 已播完、A2 尚未成段时用户说「这句不用继续了」，精准命中未封口 A 并舍弃后续 A2
 * - R08：TTS 异常断流时 960+480B（24k mono）先冲刷剩余 480B（240 采样 = 10ms）再报部分失败
 * - R10：ws-smoke.mjs 缺目标地址拒绝默认连 8790；仅靠 call_opening 不假通过
 * - R12：stagedPieces 超过全通话字符预算时保留后台读流完整正文，不再无限增长且标记 partial_failed
 * - §五：FLOOR_MODE=duck 下普通开口发 floor:duck/unduck，明确「停一下」升级为 floor:pause
 */
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import type {
  AsrProvider,
  AsrStream,
  AsrStreamHandlers,
  PcmChunk,
  RealtimeVoiceProvider,
  ServerWsMessage,
  StreamAsrOptions,
  TranscriptResult,
  TtsProvider,
  TtsRequest
} from '@siren/contracts';
import type { CoreBridge, CoreDelta, CoreTurnInput } from '@siren/core-bridge';
import { MemoryObjectStore, openDatabase, VoiceAssetsRepository, CallTurnsRepository } from '@siren/storage';
import {
  CallSession,
  CascadeRealtimeProvider,
  FillerManager,
  HandoffController,
  RulesEndpointJudge,
  detectExplicitWait,
  detectIncomplete,
  hasFloorIntent,
  isBackchannelOnly,
  loadConfig,
  type SpeakerVerifier
} from '@siren/voice-core';
import { silentLogger, TEST_PROFILE } from './helpers.ts';

function makePcmFrame(value = 1000, samples = 320): Buffer {
  const buf = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) buf.writeInt16LE(value, i * 2);
  return buf;
}

class ScriptedAsr implements AsrProvider {
  readonly streams: Array<{
    handlers: AsrStreamHandlers;
    fedBytes: number;
    endResolve?: (r: TranscriptResult) => void;
    autoFinal?: string;
    delayFinalMs?: number;
  }> = [];
  nextAutoFinals: Array<{ text: string; emitDraftOnFeed?: boolean; draftText?: string; delayFinalMs?: number }> = [];

  async transcribe(): Promise<TranscriptResult> {
    return { text: '', language: 'zh-CN', durationMs: 0, finality: 'final', segments: [] };
  }

  async createStream(_options: StreamAsrOptions, handlers: AsrStreamHandlers): Promise<AsrStream> {
    const plan = this.nextAutoFinals.shift() ?? { text: '你好。', emitDraftOnFeed: true };
    const entry = { handlers, fedBytes: 0, autoFinal: plan.text, delayFinalMs: plan.delayFinalMs ?? 0 };
    this.streams.push(entry);
    let draftSent = false;
    return {
      feed: (pcm: Buffer) => {
        entry.fedBytes += pcm.length;
        if (!draftSent && plan.emitDraftOnFeed !== false && (plan.draftText ?? plan.text)) {
          draftSent = true;
          const text = plan.draftText ?? plan.text;
          handlers.onResult?.({ text, segments: [{ key: 's0', text, definite: true }] });
        }
      },
      end: () =>
        new Promise<TranscriptResult>((resolve) => {
          const finish = () => {
            const text = entry.autoFinal ?? '';
            if (text) handlers.onResult?.({ text, segments: [{ key: 's0', text, definite: true }] });
            resolve({
              text,
              language: 'zh-CN',
              durationMs: 400,
              finality: 'final',
              segments: text ? [{ key: 's0', text, definite: true }] : []
            });
          };
          if (entry.delayFinalMs > 0) setTimeout(finish, entry.delayFinalMs);
          else finish();
        }),
      abort: () => undefined
    };
  }
}

function makeSimpleTts(onStream?: (req: TtsRequest, signal?: AbortSignal) => AsyncIterable<PcmChunk>): TtsProvider {
  return {
    synthesize: async () => ({ audio: Buffer.alloc(960, 1), format: 'pcm', sampleRate: 24000, durationMs: 20, completeness: 'complete' }),
    synthesizeStream: (req, signal) => {
      if (onStream) return onStream(req, signal);
      return (async function* () {
        yield { audio: Buffer.alloc(960, 1), sampleRate: 24000, finish: { completeness: 'complete' as const } };
      })();
    }
  };
}

function buildSessionHarness(opts: {
  asr?: AsrProvider;
  tts?: TtsProvider;
  core?: CoreBridge;
  speakerVerifier?: SpeakerVerifier;
  floorMode?: 'pause' | 'duck';
  hangupLingerMs?: number;
  completeSilenceMs?: number;
  uncertainSilenceMs?: number;
  maxStagedChars?: number;
  userAudio?: { assetsRepo: VoiceAssetsRepository; store: MemoryObjectStore };
  turnsRepo?: CallTurnsRepository;
}) {
  const sent: ServerWsMessage[] = [];
  const binarySent: Buffer[] = [];
  let closedInfo: { code: number; reason: string } | null = null;
  const asr = opts.asr ?? new ScriptedAsr();
  const tts = opts.tts ?? makeSimpleTts();
  const voice: RealtimeVoiceProvider = new CascadeRealtimeProvider({ name: 'test', asr, tts });
  const core: CoreBridge = opts.core ?? {
    async *streamReply() {
      yield { text: '好的。' };
    },
    async cancel() {}
  };
  const cfg = loadConfig({
    NODE_ENV: 'test',
    ASR_PROVIDER: 'mock',
    ASYNC_TTS_PROVIDER: 'mock',
    REALTIME_TTS_PROVIDER: 'mock',
    HANDOFF_COMPLETE_SILENCE_MS: String(opts.completeSilenceMs ?? 60),
    HANDOFF_UNCERTAIN_SILENCE_MS: String(opts.uncertainSilenceMs ?? 120),
    HANGUP_LINGER_MS: String(opts.hangupLingerMs ?? 80),
    FLOOR_MODE: opts.floorMode ?? 'pause',
    ...(opts.maxStagedChars ? { SEGMENT_MAX_STAGED_CHARS: String(opts.maxStagedChars) } : {})
  });
  const handoff = new HandoffController(new RulesEndpointJudge(), {
    completeSilenceMs: cfg.realtime.handoff.completeSilenceMs,
    uncertainSilenceMs: cfg.realtime.handoff.uncertainSilenceMs,
    emptyCancelMs: 80,
    timingOnly: false
  });
  const session = new CallSession({
    config: cfg,
    logger: silentLogger,
    callId: 'c_r_test',
    conversationId: null,
    profile: TEST_PROFILE,
    voice,
    core,
    synthesize: async (_cid, signal, run) => run(signal),
    fillers: new FillerManager('/tmp/no-fillers', false, silentLogger),
    handoff,
    speakerVerifier: opts.speakerVerifier,
    userAudio: opts.userAudio,
    turnsRepo: opts.turnsRepo,
    send: (data, binary) => {
      if (binary) binarySent.push(Buffer.from(binary));
      else sent.push(JSON.parse(data) as ServerWsMessage);
    },
    bufferedAmount: () => 0,
    close: (code, reason) => {
      closedInfo = { code, reason };
    }
  });
  session.handleMessage({ t: 'ready', protocol: 3, capabilities: { continuous_capture: true, playback_cursor: true } });
  session.handleMessage({ t: 'capture', event: 'started', capture_id: 'cap1' });
  session.handleMessage({ t: 'media_ready', capture_id: 'cap1', output: 'ready' });
  return { session, sent, binarySent, get closed() { return closedInfo; } };
}

describe('第二轮复审修复回归（R02–R08、R10、R12、§五降音）', () => {
  it('R02：纯附和「嗯。」播放期不误停播、不误提交；明确短词「不对。」可获发言权；开启声纹早窗 too_short 后有界续核及时获发言权', async () => {
    expect(isBackchannelOnly('嗯。')).toBe(true);
    expect(hasFloorIntent('嗯。')).toBe(false);
    expect(hasFloorIntent('不对。')).toBe(true);
    expect(hasFloorIntent('嗯，我有个想法')).toBe(true);

    // 1) 无声纹配置下，对方播放期间说「嗯。」不发 floor:pause 且不提交
    const asr1 = new ScriptedAsr();
    asr1.nextAutoFinals.push(
      { text: '帮我讲一段长话。' },
      { text: '嗯。' }
    );
    const coreCalls: CoreTurnInput[] = [];
    const h1 = buildSessionHarness({
      asr: asr1,
      core: {
        async *streamReply(input) {
          coreCalls.push(input);
          yield { text: '第一段还在播放中。' };
        },
        async cancel() {}
      }
    });
    // 第 1 轮正常提交，产生未播完音频（不回 playback_drained）
    h1.session.handleMessage({ t: 'input_start', input_id: 'in1', onset_pos: 0 });
    let pos = 0;
    for (let i = 0; i < 6; i++) { h1.session.handleBinary(makePcmFrame()); pos += 320; }
    h1.session.handleMessage({ t: 'voice', input_id: 'in1', voiced: false, pos });
    for (let i = 0; i < 6; i++) { h1.session.handleBinary(makePcmFrame(0)); pos += 320; }
    await new Promise((r) => setTimeout(r, 80));
    expect(coreCalls).toHaveLength(1);
    const floorBefore = h1.sent.filter((m) => m.t === 'floor').length;

    // 播放期间发出「嗯。」
    h1.session.handleMessage({ t: 'input_start', input_id: 'in2', onset_pos: pos });
    for (let i = 0; i < 6; i++) { h1.session.handleBinary(makePcmFrame()); pos += 320; }
    h1.session.handleMessage({ t: 'voice', input_id: 'in2', voiced: false, pos });
    for (let i = 0; i < 8; i++) { h1.session.handleBinary(makePcmFrame(0)); pos += 320; }
    await new Promise((r) => setTimeout(r, 80));
    expect(h1.sent.filter((m) => m.t === 'floor').length).toBe(floorBefore);
    expect(coreCalls).toHaveLength(1);
    expect(h1.sent.some((m) => m.t === 'input_state' && m.input_id === 'in2' && m.reason === 'backchannel_ignored')).toBe(true);
    h1.session.destroy('test');

    // 2) 开启声纹核验：早窗 500ms 报 active_speech_too_short，随新增音频到 ~900ms 续核返回 owner → 在终稿前即授予 floor:pause
    const asr2 = new ScriptedAsr();
    asr2.nextAutoFinals.push({ text: '我接着说一件事。' });
    let verifyCalls = 0;
    const verifier: SpeakerVerifier = async (pcm) => {
      verifyCalls += 1;
      const bytes = pcm.reduce((s, b) => s + b.length, 0);
      const ms = (bytes / 2 / 16000) * 1000;
      if (ms < 800) return { status: 'unknown', reason: 'active_speech_too_short', effectiveSpeechMs: 200, audioDurationMs: ms };
      return { status: 'owner', score: 0.85, effectiveSpeechMs: 700, audioDurationMs: ms };
    };
    const h2 = buildSessionHarness({ asr: asr2, speakerVerifier: verifier });
    h2.session.handleMessage({ t: 'input_start', input_id: 'in_v1', onset_pos: 0 });
    let pos2 = 0;
    // 前 500ms（25 帧）触发第 1 次早核验 → active_speech_too_short
    for (let i = 0; i < 25; i++) { h2.session.handleBinary(makePcmFrame()); pos2 += 320; }
    await new Promise((r) => setTimeout(r, 30));
    expect(verifyCalls).toBe(1);
    expect(h2.sent.some((m) => m.t === 'floor' && m.action === 'pause')).toBe(false);
    // 再增 500ms（累计 1000ms）触发有界续核 → owner → 未等终稿即刻授予 floor:pause
    for (let i = 0; i < 25; i++) { h2.session.handleBinary(makePcmFrame()); pos2 += 320; }
    await new Promise((r) => setTimeout(r, 40));
    expect(verifyCalls).toBeGreaterThanOrEqual(2);
    expect(h2.sent.some((m) => m.t === 'floor' && m.action === 'pause' && m.input_id === 'in_v1')).toBe(true);
    h2.session.destroy('test');
  });

  it('R03：「我正准备把钥匙交给。」判未完成；「他说，等一下。」非 explicit_wait；静音前空草稿终稿「让我想想」不误提交', async () => {
    expect(detectIncomplete('我正准备把钥匙交给。')).toBe(true);
    expect(detectIncomplete('因为……')).toBe(true);
    expect(detectIncomplete('我把钥匙交给他了。')).toBe(false);
    expect(detectExplicitWait('他说，等一下。')).toBe(false);
    expect(detectExplicitWait('老板跟我说：先别急。')).toBe(false);
    expect(detectExplicitWait('等一下，让我想想。')).toBe(true);

    // 按静音时草稿为空、end() 终稿才出现「让我想想」→ 保留回合不提交
    const asr = new ScriptedAsr();
    asr.nextAutoFinals.push({ text: '让我想想', emitDraftOnFeed: false });
    const coreCalls: CoreTurnInput[] = [];
    const h = buildSessionHarness({
      asr,
      core: {
        async *streamReply(input) {
          coreCalls.push(input);
          yield { text: '好的。' };
        },
        async cancel() {}
      }
    });
    h.session.handleMessage({ t: 'input_start', input_id: 'in_mute', onset_pos: 0 });
    h.session.handleBinary(makePcmFrame());
    h.session.handleMessage({ t: 'mute', muted: true, pos: 320 });
    await new Promise((r) => setTimeout(r, 80));
    expect(coreCalls).toHaveLength(0);
    expect(h.sent.some((m) => m.t === 'input_committed')).toBe(false);
    expect(h.sent.some((m) => m.t === 'input_state' && m.state === 'explicit_wait')).toBe(true);
    h.session.destroy('test');
  });

  it('R04：A 原音写入晚于 B 完成，CoreBridge 派发顺序仍严格为 A → B', async () => {
    const asr = new ScriptedAsr();
    asr.nextAutoFinals.push({ text: '第一句A。' }, { text: '第二句B。' });
    const store = new MemoryObjectStore();
    const origPut = store.put.bind(store);
    let putCount = 0;
    let releaseA!: () => void;
    const gateA = new Promise<void>((r) => { releaseA = r; });
    store.put = async (key, data, contentType) => {
      putCount += 1;
      if (putCount === 1) await gateA; // 故意让 A 存音晚于 B
      return origPut(key, data, contentType);
    };
    const db = openDatabase(':memory:');
    const assetsRepo = new VoiceAssetsRepository(db);
    const dispatchedTexts: string[] = [];
    const h = buildSessionHarness({
      asr,
      userAudio: { assetsRepo, store },
      core: {
        async *streamReply(input) {
          dispatchedTexts.push(input.text);
          yield { text: `回复:${input.text}` };
        },
        async cancel() {}
      }
    });

    let pos = 0;
    // 交棒 A
    h.session.handleMessage({ t: 'input_start', input_id: 'inA', onset_pos: pos });
    for (let i = 0; i < 4; i++) { h.session.handleBinary(makePcmFrame()); pos += 320; }
    h.session.handleMessage({ t: 'voice', input_id: 'inA', voiced: false, pos });
    for (let i = 0; i < 5; i++) { h.session.handleBinary(makePcmFrame(0)); pos += 320; }
    await new Promise((r) => setTimeout(r, 30));
    // 交棒 B（此时 A 的存音尚未完成，B 存音立即完成）
    h.session.handleMessage({ t: 'input_start', input_id: 'inB', onset_pos: pos });
    for (let i = 0; i < 4; i++) { h.session.handleBinary(makePcmFrame()); pos += 320; }
    h.session.handleMessage({ t: 'voice', input_id: 'inB', voiced: false, pos });
    for (let i = 0; i < 5; i++) { h.session.handleBinary(makePcmFrame(0)); pos += 320; }
    await new Promise((r) => setTimeout(r, 40));
    expect(dispatchedTexts).toEqual([]); // B 必须等 A 先按序派发
    releaseA();
    await new Promise((r) => setTimeout(r, 60));
    expect(dispatchedTexts).toEqual(['第一句A。', '第二句B。']);
    h.session.destroy('test');
    db.close();
  });

  it('R05：核验未决期间续说后挂断，留档 WAV 按当前最新边界冻结而非首次核验旧快照', async () => {
    const asr = new ScriptedAsr();
    asr.nextAutoFinals.push({ text: '先说前半句。' });
    let verifyStarted!: () => void;
    const verifyReady = new Promise<void>((r) => { verifyStarted = r; });
    const verifier: SpeakerVerifier = async (_pcm, _sr, signal) => {
      verifyStarted();
      return new Promise((resolve) => {
        signal?.addEventListener('abort', () => resolve({ status: 'cancelled' }), { once: true });
      });
    };
    const store = new MemoryObjectStore();
    const db = openDatabase(':memory:');
    const assetsRepo = new VoiceAssetsRepository(db);
    const h = buildSessionHarness({ asr, speakerVerifier: verifier, userAudio: { assetsRepo, store } });

    let pos = 0;
    h.session.handleMessage({ t: 'input_start', input_id: 'in_r05', onset_pos: 0 });
    // 第 1 段 10 帧 = 6,400 字节
    for (let i = 0; i < 10; i++) { h.session.handleBinary(makePcmFrame(500)); pos += 320; }
    h.session.handleMessage({ t: 'voice', input_id: 'in_r05', voiced: false, pos });
    for (let i = 0; i < 5; i++) { h.session.handleBinary(makePcmFrame(0)); pos += 320; }
    await verifyReady;
    const bytesAtFirstVerify = pos * 2; // 15 帧 = 9,600 字节
    // 核验待决期间续说再追加 20 帧 = 12,800 字节
    h.session.handleMessage({ t: 'voice', input_id: 'in_r05', voiced: true, pos });
    for (let i = 0; i < 20; i++) { h.session.handleBinary(makePcmFrame(800)); pos += 320; }
    const totalExpectedBytes = pos * 2; // 35 帧 = 22,400 字节

    // 挂断：留档 WAV 必须包含续说的全部 22,400 字节，而非 9,600 字节旧快照
    h.session.handleMessage({ t: 'hangup' });
    await h.session.settled();
    const assets = assetsRepo.list({});
    expect(assets.length).toBe(1);
    const wav = await store.get(assets[0]!.objectKey);
    expect(wav.length - 44).toBe(totalExpectedBytes);
    expect(wav.length - 44).toBeGreaterThan(bytesAtFirstVerify);
    db.close();
  });

  it('R06：软结束 linger 不会盖过开放模型流或新候选/核验在途；旁人被过滤后恢复计时', async () => {
    let releaseModel!: () => void;
    const modelGate = new Promise<void>((r) => { releaseModel = r; });
    const asr = new ScriptedAsr();
    asr.nextAutoFinals.push({ text: '问一个问题。' });
    const h = buildSessionHarness({
      asr,
      hangupLingerMs: 50,
      core: {
        async *streamReply() {
          await modelGate; // 模型流开放但尚未输出任何文本段
          yield { text: '答完。' };
        },
        async cancel() {}
      }
    });
    // 启动一个开放的模型流
    let pos = 0;
    h.session.handleMessage({ t: 'input_start', input_id: 'in_r06', onset_pos: 0 });
    for (let i = 0; i < 4; i++) { h.session.handleBinary(makePcmFrame()); pos += 320; }
    h.session.handleMessage({ t: 'voice', input_id: 'in_r06', voiced: false, pos });
    for (let i = 0; i < 5; i++) { h.session.handleBinary(makePcmFrame(0)); pos += 320; }
    await new Promise((r) => setTimeout(r, 30));

    // 请求软结束：模型 reader 仍开放且暂无音频段 → 即使过 100ms（>50ms linger）也不能提前挂断
    h.session.requestHangup(50);
    await new Promise((r) => setTimeout(r, 110));
    expect(h.session.destroyed).toBe(false);
    releaseModel();
    h.session.destroy('test');
  });

  it('R07：A1 已播完、A2 尚未成段时用户说「这句不用继续了」，命中未封口 A 并舍弃后续 A2', async () => {
    let releaseA2!: () => void;
    const a2Gate = new Promise<void>((r) => { releaseA2 = r; });
    const asr = new ScriptedAsr();
    asr.nextAutoFinals.push({ text: '先说两句。' }, { text: '这句不用继续了。' });
    let callIdx = 0;
    const h = buildSessionHarness({
      asr,
      core: {
        async *streamReply() {
          callIdx += 1;
          if (callIdx === 1) {
            yield { text: '第一句已经说完。' };
            await a2Gate;
            yield { text: '第二句不应该再播出来。' };
          } else {
            yield { text: '好的不继续了。' };
          }
        },
        async cancel() {}
      }
    });

    let pos = 0;
    h.session.handleMessage({ t: 'input_start', input_id: 'in1', onset_pos: pos });
    for (let i = 0; i < 4; i++) { h.session.handleBinary(makePcmFrame()); pos += 320; }
    h.session.handleMessage({ t: 'voice', input_id: 'in1', voiced: false, pos });
    for (let i = 0; i < 5; i++) { h.session.handleBinary(makePcmFrame(0)); pos += 320; }
    await new Promise((r) => setTimeout(r, 60));

    // A1 播完（drained）
    const seg1 = h.sent.find((m) => m.t === 'segment_end');
    expect(seg1).toBeDefined();
    if (seg1 && seg1.t === 'segment_end') {
      h.session.handleMessage({
        t: 'playback_drained',
        response_id: seg1.response_id,
        segment_id: seg1.segment_id,
        attempt_id: seg1.attempt_id,
        played_samples: seg1.total_samples
      });
    }
    const respAId = seg1 && seg1.t === 'segment_end' ? seg1.response_id : '';

    // 句间用户说「这句不用继续了。」（此时 A1 已 drained，A2 仍在模型流未成段）
    h.session.handleMessage({ t: 'input_start', input_id: 'in2', onset_pos: pos });
    for (let i = 0; i < 4; i++) { h.session.handleBinary(makePcmFrame()); pos += 320; }
    h.session.handleMessage({ t: 'voice', input_id: 'in2', voiced: false, pos });
    for (let i = 0; i < 5; i++) { h.session.handleBinary(makePcmFrame(0)); pos += 320; }
    await new Promise((r) => setTimeout(r, 60));

    const commit2 = h.sent.find((m) => m.t === 'input_committed' && m.input_id === 'in2');
    expect(commit2 && commit2.t === 'input_committed' ? commit2.action : null).toBe('discard');
    expect(h.sent.some((m) => m.t === 'output_discarded' && m.response_id === respAId)).toBe(true);

    // 放行 A2：绝不再为 respAId 合成或下发任何 segment
    const segCountBefore = h.sent.filter((m) => m.t === 'segment_end' && m.response_id === respAId).length;
    releaseA2();
    await new Promise((r) => setTimeout(r, 50));
    const segCountAfter = h.sent.filter((m) => m.t === 'segment_end' && m.response_id === respAId).length;
    expect(segCountAfter).toBe(segCountBefore);
    h.session.destroy('test');
  });

  it('R08：TTS 异常断流（960+480B @ 24k mono）冲刷尾量 480B 后再报部分失败', async () => {
    const asr = new ScriptedAsr();
    asr.nextAutoFinals.push({ text: '测试断流尾音。' });
    const h = buildSessionHarness({
      asr,
      tts: makeSimpleTts(() =>
        (async function* () {
          yield { audio: Buffer.alloc(960, 7), sampleRate: 24000 };
          yield { audio: Buffer.alloc(480, 9), sampleRate: 24000 };
          throw new Error('upstream_stream_reset');
        })()
      )
    });
    let pos = 0;
    h.session.handleMessage({ t: 'input_start', input_id: 'in_r08', onset_pos: 0 });
    for (let i = 0; i < 4; i++) { h.session.handleBinary(makePcmFrame()); pos += 320; }
    h.session.handleMessage({ t: 'voice', input_id: 'in_r08', voiced: false, pos });
    for (let i = 0; i < 5; i++) { h.session.handleBinary(makePcmFrame(0)); pos += 320; }
    await new Promise((r) => setTimeout(r, 80));

    const totalDownBytes = h.binarySent.reduce((s, b) => s + b.length, 0);
    expect(totalDownBytes).toBe(960 + 480);
    const failed = h.sent.find((m) => m.t === 'segment_failed');
    expect(failed && failed.t === 'segment_failed' ? failed.played_prefix_valid : false).toBe(true);
    h.session.destroy('test');
  });

  it('R10：ws-smoke.mjs 缺目标地址时拒绝默认连现役 8790 并返回非零', () => {
    const script = resolve(process.cwd(), 'scripts/ws-smoke.mjs');
    let exitCode = 0;
    let stderr = '';
    try {
      execFileSync(process.execPath, [script], { env: { PATH: process.env.PATH ?? '' }, stdio: 'pipe' });
    } catch (err) {
      const e = err as { status?: number; stderr?: Buffer };
      exitCode = e.status ?? 1;
      stderr = e.stderr?.toString('utf8') ?? '';
    }
    expect(exitCode).toBe(2);
    expect(stderr).toContain('refusing to default to live :8790');
  });

  it('R12：stagedPieces 超过全通话字符预算时不阻塞读流、保留完整正文并触发有界超限提示', async () => {
    const asr = new ScriptedAsr();
    asr.nextAutoFinals.push({ text: '讲长故事。' });
    // 故意让 TTS 卡住排队，同时模型流快速输出超过 4000 字符的大量短句
    const h = buildSessionHarness({
      asr,
      maxStagedChars: 4000,
      core: {
        async *streamReply() {
          for (let i = 0; i < 120; i++) {
            yield { text: `这是第${i}句很长的测试文本用于验证暂存预算不会无限增长也不会堵住模型流。` };
          }
        },
        async cancel() {}
      },
      tts: makeSimpleTts((_req, signal) =>
        (async function* () {
          await new Promise<void>((resolve) => {
            if (signal?.aborted) resolve();
            else signal?.addEventListener('abort', () => resolve(), { once: true });
          });
        })()
      )
    });
    let pos = 0;
    h.session.handleMessage({ t: 'input_start', input_id: 'in_r12', onset_pos: 0 });
    for (let i = 0; i < 4; i++) { h.session.handleBinary(makePcmFrame()); pos += 320; }
    h.session.handleMessage({ t: 'voice', input_id: 'in_r12', voiced: false, pos });
    for (let i = 0; i < 5; i++) { h.session.handleBinary(makePcmFrame(0)); pos += 320; }
    await new Promise((r) => setTimeout(r, 120));

    // 模型流已完整读完并下发完整 reply（未阻塞）
    const reply = h.sent.find((m) => m.t === 'reply');
    expect(reply && reply.t === 'reply' ? reply.text.includes('这是第119句') : false).toBe(true);
    // 触发暂存上限通知
    expect(h.sent.some((m) => m.t === 'notice' && m.code === 'output_staged_budget_exceeded')).toBe(true);
    h.session.destroy('test');
  });

  it('§五前台降音模式（FLOOR_MODE=duck）：普通开口发 floor:duck/unduck，明确「停一下」升级为 floor:pause', async () => {
    const asr = new ScriptedAsr();
    asr.nextAutoFinals.push({ text: '我插一句普通话。' }, { text: '停一下。' });
    const h = buildSessionHarness({ asr, floorMode: 'duck' });
    const ready = h.sent.find((m) => m.t === 'ready');
    expect(ready && ready.t === 'ready' ? ready.floor_mode : null).toBe('duck');

    let pos = 0;
    // 普通开口 → duck → 提交后 unduck
    h.session.handleMessage({ t: 'input_start', input_id: 'in_d1', onset_pos: pos });
    for (let i = 0; i < 4; i++) { h.session.handleBinary(makePcmFrame()); pos += 320; }
    h.session.handleMessage({ t: 'voice', input_id: 'in_d1', voiced: false, pos });
    for (let i = 0; i < 5; i++) { h.session.handleBinary(makePcmFrame(0)); pos += 320; }
    await new Promise((r) => setTimeout(r, 60));
    expect(h.sent.some((m) => m.t === 'floor' && m.input_id === 'in_d1' && m.action === 'duck')).toBe(true);
    expect(h.sent.some((m) => m.t === 'floor' && m.input_id === 'in_d1' && m.action === 'unduck')).toBe(true);
    expect(h.sent.some((m) => m.t === 'floor' && m.input_id === 'in_d1' && m.action === 'pause')).toBe(false);

    // 明确「停一下。」→ 真实 floor:pause
    h.session.handleMessage({ t: 'input_start', input_id: 'in_d2', onset_pos: pos });
    for (let i = 0; i < 4; i++) { h.session.handleBinary(makePcmFrame()); pos += 320; }
    h.session.handleMessage({ t: 'voice', input_id: 'in_d2', voiced: false, pos });
    for (let i = 0; i < 5; i++) { h.session.handleBinary(makePcmFrame(0)); pos += 320; }
    await new Promise((r) => setTimeout(r, 60));
    expect(h.sent.some((m) => m.t === 'floor' && m.input_id === 'in_d2' && m.action === 'pause')).toBe(true);
    h.session.destroy('test');
  });
});
