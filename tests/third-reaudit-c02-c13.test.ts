/**
 * 第三轮联合复审（2026-11-29）定向反例回归测试（Siren 仓：C02/C03/C05/C06/C08/C09/C11/C12/C13）。
 */
import { createHmac } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import http from 'node:http';

const execFileAsync = promisify(execFile);
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocketServer } from 'ws';
import type {
  AsrProvider,
  AsrStream,
  AsrStreamHandlers,
  EnvironmentObservation,
  PcmChunk,
  RealtimeVoiceProvider,
  ServerWsMessage,
  StreamAsrOptions,
  TranscriptResult,
  TtsProvider,
  TtsRequest
} from '@siren/contracts';
import type { CoreBridge, CoreTurnInput } from '@siren/core-bridge';
import { TencentStreamAsrProvider, buildSignedUrl } from '@siren/provider-tencent-asr';
import { CallTurnsRepository, MemoryObjectStore, VoiceAssetsRepository, openDatabase } from '@siren/storage';
import {
  CallSession,
  CascadeRealtimeProvider,
  EnvironmentObserver,
  FillerManager,
  HandoffController,
  HttpSemanticEndpointJudge,
  RulesEndpointJudge,
  detectExplicitPause,
  detectExplicitWait,
  detectIncomplete,
  isPlaybackBackchannel,
  loadConfig,
  type SpeakerVerifier
} from '@siren/voice-core';
import { silentLogger, TEST_PROFILE } from './helpers.ts';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn().catch(() => undefined);
  }
});

function makePcmFrame(value = 1000, samples = 320): Buffer {
  const buf = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) buf.writeInt16LE(value, i * 2);
  return buf;
}

async function startWsServer(onConnection: (ws: import('ws').WebSocket, req: http.IncomingMessage) => void): Promise<{ port: number; close: () => Promise<void> }> {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  wss.on('connection', onConnection);
  await new Promise<void>((resolveReady) => wss.once('listening', resolveReady));
  const addr = wss.address() as { port: number };
  const close = () => new Promise<void>((resolveClose) => wss.close(() => resolveClose()));
  cleanups.push(close);
  return { port: addr.port, close };
}

async function startHttpServer(handler: http.RequestListener): Promise<{ url: string; port: number; close: () => Promise<void> }> {
  const server = http.createServer(handler);
  await new Promise<void>((resolveReady) => server.listen(0, '127.0.0.1', resolveReady));
  const addr = server.address() as { port: number };
  const close = () => new Promise<void>((resolveClose) => {
    server.closeAllConnections?.();
    server.close(() => resolveClose());
  });
  cleanups.push(close);
  return { url: `http://127.0.0.1:${addr.port}`, port: addr.port, close };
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

class ScriptedAsr implements AsrProvider {
  readonly streams: Array<{ fedBytes: number; fedNonZeroSamples: number; autoFinal: string }> = [];
  nextPlans: Array<{ text: string; definite?: boolean; emitDraftOnFeed?: boolean }> = [];

  async transcribe(): Promise<TranscriptResult> {
    return { text: '', language: 'zh-CN', durationMs: 0, finality: 'final', segments: [] };
  }

  async createStream(_options: StreamAsrOptions, handlers: AsrStreamHandlers): Promise<AsrStream> {
    const plan = this.nextPlans.shift() ?? { text: '你好。', definite: true, emitDraftOnFeed: true };
    const entry = { fedBytes: 0, fedNonZeroSamples: 0, autoFinal: plan.text };
    this.streams.push(entry);
    let draftSent = false;
    return {
      feed: (pcm: Buffer) => {
        entry.fedBytes += pcm.length;
        for (let i = 0; i + 1 < pcm.length; i += 2) {
          if (pcm.readInt16LE(i) !== 0) entry.fedNonZeroSamples += 1;
        }
        if (!draftSent && plan.emitDraftOnFeed !== false && plan.text) {
          draftSent = true;
          handlers.onResult?.({ text: plan.text, segments: [{ key: 's0', text: plan.text, definite: plan.definite !== false }] });
        }
      },
      end: async () => {
        const text = entry.autoFinal;
        if (text) handlers.onResult?.({ text, segments: [{ key: 's0', text, definite: true }] });
        return {
          text,
          language: 'zh-CN',
          durationMs: Math.round((entry.fedBytes / 2 / 16000) * 1000),
          finality: 'final',
          segments: text ? [{ key: 's0', text, definite: true }] : []
        };
      },
      abort: () => undefined
    };
  }
}

function buildHarness(opts: {
  asr?: AsrProvider;
  tts?: TtsProvider;
  core?: CoreBridge;
  handoff?: HandoffController;
  speakerVerifier?: SpeakerVerifier;
  floorMode?: 'pause' | 'duck';
  completeSilenceMs?: number;
  uncertainSilenceMs?: number;
  maxStagedChars?: number;
  maxPending?: number;
  userAudio?: { assetsRepo: VoiceAssetsRepository; store: MemoryObjectStore };
  turnsRepo?: CallTurnsRepository;
}) {
  const sent: ServerWsMessage[] = [];
  const asr = opts.asr ?? new ScriptedAsr();
  const tts = opts.tts ?? makeSimpleTts();
  const voice: RealtimeVoiceProvider = new CascadeRealtimeProvider({ name: 'test', asr, tts });
  const core: CoreBridge = opts.core ?? {
    async *streamReply() {
      yield { text: '好的，我记下了。' };
    },
    async cancel() {}
  };
  const cfg = loadConfig({
    NODE_ENV: 'test',
    ASR_PROVIDER: 'mock',
    ASYNC_TTS_PROVIDER: 'mock',
    REALTIME_TTS_PROVIDER: 'mock',
    HANDOFF_COMPLETE_SILENCE_MS: String(opts.completeSilenceMs ?? 60),
    HANDOFF_UNCERTAIN_SILENCE_MS: String(opts.uncertainSilenceMs ?? 200),
    FLOOR_MODE: opts.floorMode ?? 'duck',
    ...(opts.maxStagedChars ? { SEGMENT_MAX_STAGED_CHARS: String(opts.maxStagedChars) } : {}),
    ...(opts.maxPending ? { SEGMENT_MAX_PENDING: String(opts.maxPending) } : {})
  });
  const handoff = opts.handoff ?? new HandoffController(new RulesEndpointJudge(), {
    completeSilenceMs: cfg.realtime.handoff.completeSilenceMs,
    uncertainSilenceMs: cfg.realtime.handoff.uncertainSilenceMs,
    emptyCancelMs: 80,
    timingOnly: false
  });
  const session = new CallSession({
    config: cfg,
    logger: silentLogger,
    callId: 'c_r3_test',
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
      if (!binary) sent.push(JSON.parse(data) as ServerWsMessage);
    },
    bufferedAmount: () => 0,
    close: () => undefined
  });
  session.handleMessage({ t: 'ready', protocol: 3, capabilities: { continuous_capture: true, playback_cursor: true } });
  session.handleMessage({ t: 'capture', event: 'started', capture_id: 'cap1' });
  session.handleMessage({ t: 'media_ready', capture_id: 'cap1', output: 'ready' });
  return { session, sent };
}

describe('第三轮联合复审反例回归（Siren C02/C03/C05/C06/C08/C09/C11/C12/C13）', () => {
  it('C02：含中文姓名热词时，签名原文与腾讯官方 SDK format_sign_string/sign 完全一致，URL 单独编码', () => {
    const fixedNow = 1764380000;
    const fixedNonce = 123456789;
    const url = buildSignedUrl(
      {
        appId: '1250000001',
        secretId: 'AKIDexample',
        secretKey: 'SECRETexample',
        endpoint: 'asr.cloud.tencent.com/asr/v2',
        engineModelType: '16k_zh',
        ttlS: 3600,
        hotwords: ['宿主用户', 'char'],
        hotwordWeight: 5
      },
      'voiceidfixed001',
      fixedNow,
      fixedNonce
    );
    // 按腾讯官方 Python SDK format_sign_string 算法独立构造签名原文（原始未编码值按 key 字典序拼接）
    const officialSignStr =
      'asr.cloud.tencent.com/asr/v2/1250000001?' +
      [
        `engine_model_type=16k_zh`,
        `expired=${fixedNow + 3600}`,
        `filter_modal=0`,
        `hotword_list=宿主用户|5,char|5`,
        `needvad=1`,
        `nonce=${fixedNonce}`,
        `secretid=AKIDexample`,
        `timestamp=${fixedNow}`,
        `voice_format=1`,
        `voice_id=voiceidfixed001`
      ].join('&');
    const officialSig = createHmac('sha1', 'SECRETexample').update(officialSignStr).digest('base64');
    const parsed = new URL(url);
    expect(parsed.searchParams.get('signature')).toBe(officialSig);
    // 传输 URL 里的中文热词必须已 URL 编码
    expect(url).toContain(encodeURIComponent('宿主用户|5,char|5'));
  });

  it('C03：应用握手 ACK 前零 PCM、同字 slice_type 1→2 透传 definite、无 final=1 以 1011 关闭按 degraded 透传原因', async () => {
    // 1) 延迟应用握手 ACK：ACK 发送前收到 0 帧 PCM，ACK 后完整收到全部音频
    let binaryBeforeAck = 0;
    let ackSent = false;
    let totalBinaryAfterAck = 0;
    const srv1 = await startWsServer((ws) => {
      ws.on('message', (data, isBinary) => {
        if (isBinary) {
          if (!ackSent) binaryBeforeAck += 1;
          else totalBinaryAfterAck += (data as Buffer).length;
          return;
        }
        const msg = JSON.parse(String(data)) as { type?: string };
        if (msg.type === 'end') {
          ws.send(JSON.stringify({ code: 0, final: 1 }));
        }
      });
      setTimeout(() => {
        ackSent = true;
        ws.send(JSON.stringify({ code: 0, message: 'success', voice_id: 'v_ack' }));
      }, 60);
    });
    const p1 = new TencentStreamAsrProvider({
      appId: '1250',
      secretId: 'sid',
      secretKey: 'skey',
      endpoint: `ws://127.0.0.1:${srv1.port}/asr/v2`,
      engineModelType: '16k_zh',
      connectTimeoutMs: 2000
    });
    const stream1 = await p1.createStream({}, {});
    stream1.feed(Buffer.alloc(6400, 1));
    await stream1.end();
    expect(binaryBeforeAck).toBe(0);
    expect(totalBinaryAfterAck).toBe(6400);

    // 2) 同 index 同文本 slice_type 1 → 2 不能被字符串去重吞掉
    const definiteFlags: boolean[] = [];
    const srv2 = await startWsServer((ws) => {
      ws.send(JSON.stringify({ code: 0, message: 'success', voice_id: 'v_stab' }));
      let sent = false;
      ws.on('message', (data, isBinary) => {
        if (isBinary && !sent) {
          sent = true;
          ws.send(JSON.stringify({ code: 0, result: { slice_type: 1, index: 0, voice_text_str: '你今天想去哪儿？' } }));
          ws.send(JSON.stringify({ code: 0, result: { slice_type: 2, index: 0, voice_text_str: '你今天想去哪儿？' } }));
          return;
        }
        if (!isBinary && JSON.parse(String(data)).type === 'end') {
          ws.send(JSON.stringify({ code: 0, final: 1 }));
        }
      });
    });
    const p2 = new TencentStreamAsrProvider({
      appId: '1250',
      secretId: 'sid',
      secretKey: 'skey',
      endpoint: `ws://127.0.0.1:${srv2.port}/asr/v2`,
      engineModelType: '16k_zh',
      connectTimeoutMs: 2000
    });
    const stream2 = await p2.createStream({}, {
      onResult: (u) => definiteFlags.push(u.segments.every((s) => s.definite))
    });
    stream2.feed(Buffer.alloc(6400, 2));
    await new Promise((r) => setTimeout(r, 40));
    const r2 = await stream2.end();
    expect(definiteFlags).toEqual([false, true]);
    expect(r2.finality).toBe('final');

    // 3) 仅发临时文字，收到 end 后以 1011 关闭且从未发 final=1 → 必须标 degraded + stream_closed_without_final（绝不能标 final）
    const srv3 = await startWsServer((ws) => {
      ws.send(JSON.stringify({ code: 0, message: 'success', voice_id: 'v_1011' }));
      let sent = false;
      ws.on('message', (data, isBinary) => {
        if (isBinary && !sent) {
          sent = true;
          ws.send(JSON.stringify({ code: 0, result: { slice_type: 1, index: 0, voice_text_str: '半截临时文字' } }));
          return;
        }
        if (!isBinary && JSON.parse(String(data)).type === 'end') {
          ws.close(1011, 'upstream_crash');
        }
      });
    });
    const p3 = new TencentStreamAsrProvider({
      appId: '1250',
      secretId: 'sid',
      secretKey: 'skey',
      endpoint: `ws://127.0.0.1:${srv3.port}/asr/v2`,
      engineModelType: '16k_zh',
      connectTimeoutMs: 2000
    });
    const stream3 = await p3.createStream({}, {});
    stream3.feed(Buffer.alloc(6400, 3));
    await new Promise((r) => setTimeout(r, 40));
    const r3 = await stream3.end();
    expect(r3.finality).toBe('degraded');
    expect(r3.degradedReason).toBe('stream_closed_without_final');
    expect(r3.text).toBe('半截临时文字');
  });

  it('C05/C06：否定/转述/时间副词不误触 pause 或 explicit_wait；自然半句「住在。」不抢发；附和按起声上下文过滤；语义 EOU 端口 degraded=false', async () => {
    // 明确暂停正反例
    expect(detectExplicitPause('停一下。')).toBe(true);
    expect(detectExplicitPause('暂停。')).toBe(true);
    expect(detectExplicitPause('他说，等一下。')).toBe(false);
    expect(detectExplicitPause('不用暂停，我接着说。')).toBe(false);
    expect(detectExplicitPause('我等一下要出门。')).toBe(false);

    // 明确等待与自然半句
    expect(detectExplicitWait('我等一下要出门。')).toBe(false);
    expect(detectExplicitWait('他说，等一下。')).toBe(false);
    expect(detectExplicitWait('让我想想。')).toBe(true);
    expect(detectIncomplete('这次旅行我准备住在。')).toBe(true);
    expect(detectIncomplete('把钥匙交给。')).toBe(true);
    expect(detectIncomplete('我等一下要出门。')).toBe(false);

    // 上下文附和判定
    expect(isPlaybackBackchannel('嗯。', { startedDuringPlayback: true, lastAssistantText: '我在讲一件事。' })).toBe(true);
    expect(isPlaybackBackchannel('好。', { startedDuringPlayback: true, lastAssistantText: '我在讲一件事。' })).toBe(true);
    expect(isPlaybackBackchannel('好。', { startedDuringPlayback: true, lastAssistantText: '明天去吃火锅好吗？' })).toBe(false);
    expect(isPlaybackBackchannel('好。', { startedDuringPlayback: false, lastAssistantText: '我在讲一件事。' })).toBe(false);
    expect(isPlaybackBackchannel('不对。', { startedDuringPlayback: true, lastAssistantText: '我在讲一件事。' })).toBe(false);

    // C06 端到端反例：开启声纹返回 owner 且旧音频在交棒前已 drain，「嗯。」依然因为起声时正在播放而被忽略
    const asrBc = new ScriptedAsr();
    asrBc.nextPlans.push({ text: '帮我念一段话。' }, { text: '嗯。' });
    const coreCalls: CoreTurnInput[] = [];
    const hBc = buildHarness({
      asr: asrBc,
      speakerVerifier: async () => ({ status: 'owner', score: 0.9 }),
      core: {
        async *streamReply(input) {
          coreCalls.push(input);
          yield { text: '这是一段正在播出的普通陈述。' };
        },
        async cancel() {}
      }
    });
    hBc.session.handleMessage({ t: 'input_start', input_id: 'in1', onset_pos: 0 });
    let pos = 0;
    for (let i = 0; i < 6; i++) { hBc.session.handleBinary(makePcmFrame()); pos += 320; }
    hBc.session.handleMessage({ t: 'voice', input_id: 'in1', voiced: false, pos });
    for (let i = 0; i < 6; i++) { hBc.session.handleBinary(makePcmFrame(0)); pos += 320; }
    await new Promise((r) => setTimeout(r, 80));
    expect(coreCalls).toHaveLength(1);
    const segEnd = hBc.sent.find((m) => m.t === 'segment_end') as Extract<ServerWsMessage, { t: 'segment_end' }>;
    expect(segEnd).toBeDefined();

    // 在旧音频尚未 drain 时开口说「嗯。」
    hBc.session.handleMessage({ t: 'input_start', input_id: 'in_bc', onset_pos: pos });
    for (let i = 0; i < 4; i++) { hBc.session.handleBinary(makePcmFrame()); pos += 320; }
    // 交棒前旧音频恰好 drain 完成
    hBc.session.handleMessage({
      t: 'playback_drained',
      response_id: segEnd.response_id,
      segment_id: segEnd.segment_id,
      attempt_id: segEnd.attempt_id,
      played_samples: segEnd.total_samples
    });
    hBc.session.handleMessage({ t: 'voice', input_id: 'in_bc', voiced: false, pos });
    for (let i = 0; i < 8; i++) { hBc.session.handleBinary(makePcmFrame(0)); pos += 320; }
    await new Promise((r) => setTimeout(r, 80));
    expect(coreCalls).toHaveLength(1);
    expect(hBc.sent.some((m) => m.t === 'input_state' && m.input_id === 'in_bc' && m.reason === 'backchannel_ignored')).toBe(true);
    hBc.session.destroy('test');

    // Explicit text-only EOU compatibility fixture; the actual local mini consumes PCM.
    const eouSrv = await startHttpServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => { body += String(chunk); });
      req.on('end', () => {
        const parsed = JSON.parse(body) as { text: string };
        const prob = parsed.text.includes('住在') ? 0.12 : 0.91;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ eou_probability: prob }));
      });
    });
    const judge = new HttpSemanticEndpointJudge({ url: `${eouSrv.url}/eou`, mode: 'eou', timeoutMs: 500 });
    expect(judge.degraded).toBe(true);
    expect(await judge.judgeAsync({ text: '这次旅行我准备住在。', definiteText: '这次旅行我准备住在。' })).toBe('incomplete');
    expect(judge.degraded).toBe(false);
    expect(await judge.judgeAsync({ text: '我等一下要出门。', definiteText: '我等一下要出门。' })).toBe('complete');
  });

  it('C08：预算超限少合成文本时，WS=partial_failed、voice_assets.completeness=partial、call_turns.outcome=tts_failed 且正文完整', async () => {
    const db = openDatabase(':memory:');
    db.prepare(
      "INSERT INTO call_sessions(id, conversation_id, voice_profile, started_at, ended_at, status, asr_provider, tts_provider, created_at) VALUES (?, NULL, 'main', ?, NULL, 'active', 'mock', 'mock', ?)"
    ).run('c_r3_test', Date.now(), Date.now());
    const assetsRepo = new VoiceAssetsRepository(db);
    const turnsRepo = new CallTurnsRepository(db);
    const store = new MemoryObjectStore();
    const longText = '这是一段用于测试预算超限的完整句子内容，确保单句长度适中且总字数超过四千字暂存预算限制。'.repeat(70); // ~3010 字（text+ttsScript ~6020 > 4000）
    const h = buildHarness({
      maxStagedChars: 4000,
      maxPending: 1,
      userAudio: { assetsRepo, store },
      turnsRepo,
      core: {
        async *streamReply() {
          yield { text: longText };
        },
        async cancel() {}
      },
      tts: makeSimpleTts((_req) => (async function* () {
        await new Promise((r) => setTimeout(r, 2));
        yield { audio: Buffer.alloc(960, 2), sampleRate: 24000, finish: { completeness: 'complete' as const } };
      })())
    });
    h.session.handleMessage({ t: 'input_start', input_id: 'in_b', onset_pos: 0 });
    let pos = 0;
    for (let i = 0; i < 6; i++) { h.session.handleBinary(makePcmFrame()); pos += 320; }
    h.session.handleMessage({ t: 'voice', input_id: 'in_b', voiced: false, pos });
    for (let i = 0; i < 6; i++) { h.session.handleBinary(makePcmFrame(0)); pos += 320; }

    // 不断确认已到达的 segment_end 直到收到 output_end
    const drained = new Set<string>();
    for (let tick = 0; tick < 80; tick++) {
      await new Promise((r) => setTimeout(r, 25));
      for (const m of h.sent) {
        if (m.t === 'segment_end' && !drained.has(m.segment_id)) {
          drained.add(m.segment_id);
          h.session.handleMessage({
            t: 'playback_drained',
            response_id: m.response_id,
            segment_id: m.segment_id,
            attempt_id: m.attempt_id,
            played_samples: m.total_samples
          });
        }
      }
      if (h.sent.some((m) => m.t === 'output_end')) break;
    }
    await h.session.settled();
    const outEnd = h.sent.find((m) => m.t === 'output_end') as Extract<ServerWsMessage, { t: 'output_end' }>;
    expect(outEnd?.state).toBe('partial_failed');
    const replyAssets = db.prepare("SELECT completeness, text FROM voice_assets WHERE direction = 'assistant'").all() as Array<{ completeness: string; text: string }>;
    expect(replyAssets).toHaveLength(1);
    expect(replyAssets[0]!.completeness).toBe('partial');
    expect(replyAssets[0]!.text).toBe(longText);
    const turns = db.prepare('SELECT outcome, assistant_text FROM call_turns').all() as Array<{ outcome: string; assistant_text: string }>;
    expect(turns).toHaveLength(1);
    expect(turns[0]!.outcome).toBe('tts_failed');
    expect(turns[0]!.assistant_text).toBe(longText);
    h.session.destroy('test');
    db.close();
  });

  it('C09：ws-smoke.mjs 在用户回复第一段正常、第二段失败（output_end=partial_failed）时必须 exit 1，预期 partial_failed 时 exit 0', async () => {
    const server = http.createServer((req, res) => {
      if (req.method === 'POST' && req.url === '/v1/calls') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ call_id: 'call_smoke_c09', token: 'tok1' }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const wss = new WebSocketServer({ server });
    wss.on('connection', (ws) => {
      ws.on('message', (data, isBinary) => {
        if (isBinary) return;
        const msg = JSON.parse(String(data)) as { t: string; input_id?: string };
        if (msg.t === 'ready') {
          ws.send(JSON.stringify({
            t: 'ready',
            protocol: 3,
            audio: { input_rate: 16000, output_rate: 24000, format: 'pcm16' },
            capabilities: { server_handoff: true, segment_playback: true, server_floor_control: true },
            vad: { confirm_ms: 200, short_burst_ms: 80, unvoiced_after_ms: 300 },
            handoff_degraded: true,
            playback_no_progress_ms: 15000
          }));
        } else if (msg.t === 'input_start') {
          ws.send(JSON.stringify({ t: 'input_opened', input_id: msg.input_id }));
          setTimeout(() => {
            ws.send(JSON.stringify({ t: 'input_committed', input_id: msg.input_id, turn_id: 'resp_u1', text: '测试', action: 'resume' }));
            ws.send(JSON.stringify({ t: 'reply', response_id: 'resp_u1', text: '第一段。第二段。' }));
            ws.send(JSON.stringify({ t: 'pcm', response_id: 'resp_u1', segment_id: 'resp_u1:1', sequence: 1, attempt_id: 'att1', rate: 24000, bytes: 960 }));
            ws.send(Buffer.alloc(960, 1), { binary: true });
            ws.send(JSON.stringify({ t: 'segment_end', response_id: 'resp_u1', segment_id: 'resp_u1:1', attempt_id: 'att1', total_samples: 480, completeness: 'complete' }));
            ws.send(JSON.stringify({ t: 'segment_failed', response_id: 'resp_u1', segment_id: 'resp_u1:2', attempt_id: 'att2', code: 'tts_failed', played_prefix_valid: false }));
            ws.send(JSON.stringify({ t: 'output_end', response_id: 'resp_u1', state: 'partial_failed', unplayed_segments: 1 }));
          }, 50);
        } else if (msg.t === 'hangup') {
          ws.close(1000, 'done');
        }
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    cleanups.push(() => new Promise<void>((r) => {
      server.closeAllConnections?.();
      wss.close(() => server.close(() => r()));
    }));
    const port = (server.address() as { port: number }).port;
    const smokePath = resolve(process.cwd(), 'scripts/ws-smoke.mjs');

    let exitCode = 0;
    try {
      await execFileAsync(process.execPath, [smokePath, `http://127.0.0.1:${port}`]);
    } catch (err) {
      exitCode = (err as { code?: number }).code ?? 1;
    }
    expect(exitCode).toBe(1);

    // 显式预期 partial_failed 的负向验收用例则通过
    const { stdout } = await execFileAsync(process.execPath, [smokePath, `http://127.0.0.1:${port}`], {
      env: { ...process.env, SIREN_SMOKE_EXPECT_OUTPUT_STATE: 'partial_failed' }
    });
    expect(stdout).toContain('"user_output_end_state": "partial_failed"');
  });

  it('C11：input_committed 在途延迟期间说完的 240ms 短句（3840 有声采样）整句进入 ASR 且不重复提交', async () => {
    const asr = new ScriptedAsr();
    asr.nextPlans.push({ text: '第一句。' }, { text: '不对。' });
    const coreCalls: CoreTurnInput[] = [];
    const h = buildHarness({
      asr,
      core: {
        async *streamReply(input) {
          coreCalls.push(input);
          yield { text: '收到。' };
        },
        async cancel() {}
      }
    });
    // 第一句
    h.session.handleMessage({ t: 'input_start', input_id: 'in_1', onset_pos: 0 });
    let pos = 0;
    for (let i = 0; i < 6; i++) { h.session.handleBinary(makePcmFrame(1200)); pos += 320; }
    h.session.handleMessage({ t: 'voice', input_id: 'in_1', voiced: false, pos });
    for (let i = 0; i < 6; i++) { h.session.handleBinary(makePcmFrame(0)); pos += 320; }
    await new Promise((r) => setTimeout(r, 60));
    expect(coreCalls.map((c) => c.text)).toEqual(['第一句。']);

    // 模拟手机尚未收到 input_committed(in_1)，仍携带旧 input_id='in_1' 发 240ms（12 帧 = 3,840 有声采样）短句 + 静音
    const onset2 = pos;
    h.session.handleMessage({ t: 'voice', input_id: 'in_1', voiced: true, pos: onset2 });
    for (let i = 0; i < 12; i++) { h.session.handleBinary(makePcmFrame(1500)); pos += 320; }
    h.session.handleMessage({ t: 'voice', input_id: 'in_1', voiced: false, pos });
    // 客户端晚 348ms 收到回执后即使再补发 input_start，也合并到已接管回合，绝不重复提交
    h.session.handleMessage({ t: 'input_start', input_id: 'in_client_carry', onset_pos: onset2 });
    for (let i = 0; i < 8; i++) { h.session.handleBinary(makePcmFrame(0)); pos += 320; }
    await new Promise((r) => setTimeout(r, 80));

    expect(asr.streams).toHaveLength(2);
    expect(asr.streams[1]!.fedNonZeroSamples).toBe(3840);
    expect(coreCalls.map((c) => c.text)).toEqual(['第一句。', '不对。']);
    h.session.destroy('test');
  });

  it('C12：早窗确认本人后接 8 秒背景音（非本人），背景音不拖住本人回合交棒；真正本人续说照常保留', async () => {
    const asr = new ScriptedAsr();
    asr.nextPlans.push({ text: '今天天气怎么样？' });
    const coreCalls: CoreTurnInput[] = [];
    // 区分音高：1000=本人，2222=背景测试音（bystander）
    const verifier: SpeakerVerifier = async (pcm) => {
      const joined = Buffer.concat(pcm);
      let bgSamples = 0;
      let ownerSamples = 0;
      for (let i = 0; i + 1 < joined.length; i += 2) {
        const v = joined.readInt16LE(i);
        if (v === 2222) bgSamples += 1;
        else if (v === 1000) ownerSamples += 1;
      }
      if (bgSamples > ownerSamples) return { status: 'bystander', score: 0.08, reason: 'bystander' };
      return { status: 'owner', score: 0.88, reason: 'matched' };
    };
    const h = buildHarness({
      asr,
      speakerVerifier: verifier,
      completeSilenceMs: 1200,
      uncertainSilenceMs: 4000,
      core: {
        async *streamReply(input) {
          coreCalls.push(input);
          yield { text: '晴天。' };
        },
        async cancel() {}
      }
    });
    // 本人说 600ms（30 帧）→ 早窗确认 owner
    h.session.handleMessage({ t: 'input_start', input_id: 'in_owner', onset_pos: 0 });
    let pos = 0;
    for (let i = 0; i < 30; i++) { h.session.handleBinary(makePcmFrame(1000)); pos += 320; }
    await new Promise((r) => setTimeout(r, 30));

    // 本人停口 480ms 静音（24 帧）
    h.session.handleMessage({ t: 'voice', input_id: 'in_owner', voiced: false, pos });
    for (let i = 0; i < 24; i++) { h.session.handleBinary(makePcmFrame(0)); pos += 320; }

    // 紧接 8 秒背景测试音（仍持续 voiced，不发 voiced=false）
    h.session.handleMessage({ t: 'voice', input_id: 'in_owner', voiced: true, pos });
    for (let i = 0; i < 100; i++) {
      h.session.handleBinary(makePcmFrame(2222));
      pos += 320;
      if (i === 25 || i === 50 || i === 75) await new Promise((r) => setTimeout(r, 20));
    }
    await new Promise((r) => setTimeout(r, 60));

    // 背景音仍在响，本人问题已按原静音边界及时交棒，绝不被 8 秒背景拖住
    expect(coreCalls.map((c) => c.text)).toEqual(['今天天气怎么样？']);
    h.session.destroy('test');
  });

  it('C13：跨窗沿用的短事件保留自身 analysis_id 与播放污染标记，采集代次切换时清旧摘要', async () => {
    const observations: EnvironmentObservation[] = [];
    let callNum = 0;
    const obs = new EnvironmentObserver({
      callId: 'c_env_c13',
      conversationId: 'conv1',
      sampleRate: 16000,
      params: { windowS: 1, maxWindowS: 4, ttlS: 60 },
      logger: silentLogger,
      analyze: async () => {
        callNum += 1;
        if (callNum === 1) {
          return {
            analysisId: 'ana_window_A',
            events: [{ cls: 'door_knock', startMs: 200, endMs: 500, duration: 'short', uncertainty: 'low' }]
          };
        }
        return { analysisId: 'ana_window_B', events: [] };
      },
      onObservation: (o) => observations.push(o)
    });
    obs.setCaptureId('cap_1');
    const baseNow = Date.now() - 3000;
    // 窗口 A 期间正在播放 → contaminated=true
    obs.onPlaybackState(true);
    let pos = 0;
    for (let i = 0; i < 50; i++) {
      obs.onAudio(makePcmFrame(300), { fromPos: pos, toPos: pos + 320 }, baseNow + i * 20);
      pos += 320;
    }
    await obs.settled();
    obs.onPlaybackState(false);

    // 窗口 B 安静且无播放 → contaminated=false，但沿用的 A 短事件仍保留 analysis_id=ana_window_A 与 possibly_contaminated=true
    for (let i = 0; i < 50; i++) {
      obs.onAudio(makePcmFrame(0), { fromPos: pos, toPos: pos + 320 }, baseNow + 1000 + i * 20);
      pos += 320;
    }
    await obs.settled();
    expect(observations).toHaveLength(2);
    expect(observations[1]!.analysis_id).toBe('ana_window_B');
    expect(observations[1]!.possibly_contaminated).toBe(false);
    expect(observations[1]!.events).toHaveLength(1);
    expect(observations[1]!.events[0]!.analysis_id).toBe('ana_window_A');
    expect(observations[1]!.events[0]!.possibly_contaminated).toBe(true);
    expect(observations[1]!.events[0]!.capture_id).toBe('cap_1');

    // 切换采集代次后，旧代次的短事件不再挂到新代次窗口上
    obs.setCaptureId('cap_2');
    for (let i = 0; i < 50; i++) {
      obs.onAudio(makePcmFrame(0), { fromPos: i * 320, toPos: (i + 1) * 320 }, baseNow + 2000 + i * 20);
    }
    await obs.settled();
    expect(observations).toHaveLength(3);
    expect(observations[2]!.capture_id).toBe('cap_2');
    expect(observations[2]!.events).toHaveLength(0);
    obs.shutdown();
  });
});
