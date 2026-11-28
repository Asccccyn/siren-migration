/**
 * 协议 v3 会话测试的共享工具：按真实客户端帧序列驱动 CallSession。
 * 静音按音频位置计量——"喂多少字节"就是"过了多久"，所以这些测试不依赖真实计时。
 */
import { randomUUID } from 'node:crypto';
import { ProviderError, type AsrStream, type AsrStreamHandlers, type CallEvent, type StreamAsrOptions, type StreamAsrProvider, type TtsProvider, type TtsRequest } from '@siren/contracts';
import { MockAsrProvider, MockTtsProvider, hasSignal } from '@siren/provider-mock';
import { MockCoreBridge, type CoreBridge } from '@siren/core-bridge';
import { CallEventsRepository, CallSessionsRepository, CallTurnsRepository, VoiceAssetsRepository, openDatabase, type CallTurnRow, type SqliteDatabase } from '@siren/storage';
import { CallEventNotifier, CallSession, type FillerManager } from '@siren/voice-core';
import { createLogger } from '@siren/telemetry';
import {
  buildSessionHarness,
  fastHandoffConfig,
  framesOf,
  silence,
  singleSlotScheduler,
  silentLogger,
  testConfig,
  type SessionHarness
} from './helpers.ts';

export { framesOf, silence, waitFor } from './helpers.ts';

export function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  const holder: { resolve: (value: T) => void } = { resolve: () => undefined };
  const promise = new Promise<T>((resolve) => { holder.resolve = resolve; });
  return { promise, resolve: (value) => holder.resolve(value) };
}

export const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

type MockAsr = MockAsrProvider;

/** 等一个条件，或超时失败 */
export async function until(predicate: () => boolean, timeoutMs = 4000, what = 'condition'): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`timeout waiting for ${what}`);
}

/** 可编排的 TTS：记录每次调用与其取消信号，可让第 N 次合成停在一个闸门上 */
export class ScriptedTts implements TtsProvider {
  readonly calls: Array<{ index: number; text: string; signal: AbortSignal; aborted: boolean; mode: 'stream' | 'batch' }> = [];
  private readonly gates = new Map<number, { promise: Promise<void>; resolve: () => void }>();
  /** 第 N 次调用直接失败（不出任何音频） */
  failAt = new Set<number>();
  /** 第 N 次及之后的调用全部直接失败 */
  failFrom = 0;
  /** 第 N 次调用出若干帧后失败 */
  breakAfterFrames = new Map<number, number>();

  gate(index: number): { promise: Promise<void>; resolve: () => void } {
    const gate = deferred<void>();
    this.gates.set(index, gate);
    return gate;
  }

  async *synthesizeStream(request: TtsRequest, signal?: AbortSignal): AsyncGenerator<{ audio: Buffer; sampleRate: number; finish?: { completeness: 'complete' | 'truncated' | 'unconfirmed'; reason?: string } }> {
    yield* this.run(request, signal, 'stream');
  }

  async synthesize(request: TtsRequest, signal?: AbortSignal): Promise<{ audio: Buffer; format: 'pcm'; sampleRate: number; durationMs: number; completeness: 'complete' }> {
    const parts: Buffer[] = [];
    for await (const chunk of this.run(request, signal, 'batch')) parts.push(chunk.audio);
    const audio = Buffer.concat(parts);
    return { audio, format: 'pcm', sampleRate: 24000, durationMs: (audio.length / 48000) * 1000, completeness: 'complete' };
  }

  private async *run(request: TtsRequest, signal: AbortSignal | undefined, mode: 'stream' | 'batch') {
    const index = this.calls.length + 1;
    const entry = { index, text: request.ttsScript ?? request.text, signal: signal ?? new AbortController().signal, aborted: false, mode };
    this.calls.push(entry);
    const gate = this.gates.get(index);
    if (gate) {
      await Promise.race([
        gate.promise,
        new Promise<never>((_, reject) => {
          const onAbort = (): void => {
            entry.aborted = true;
            reject(new ProviderError('tts_failed', 'scripted', 'aborted while waiting on the gate'));
          };
          if (entry.signal.aborted) onAbort();
          else entry.signal.addEventListener('abort', onAbort, { once: true });
        })
      ]);
    }
    if (this.failAt.has(index) || (this.failFrom > 0 && index >= this.failFrom)) {
      throw new ProviderError('tts_failed', 'scripted', `scripted failure #${index}`);
    }
    // 每个字 3 帧（每帧 20ms），与 MockTts 的 60ms/字一致
    const frames = Math.max(1, Math.round(entry.text.length * 3));
    const breakAfter = this.breakAfterFrames.get(index);
    for (let i = 0; i < frames; i++) {
      if (entry.signal.aborted) {
        entry.aborted = true;
        throw new ProviderError('tts_failed', 'scripted', 'aborted');
      }
      if (breakAfter !== undefined && i >= breakAfter) throw new ProviderError('tts_failed', 'scripted', `scripted break #${index}`);
      yield {
        audio: Buffer.alloc(960),
        sampleRate: 24000,
        ...(i === frames - 1 ? { finish: { completeness: 'complete' as const } } : {})
      };
    }
  }
}

/** 记录每次 feed 的 ASR：用于证明"起声前的音频恰好补发一次、之后实时续接、不重不漏" */
export class RecordingAsr implements StreamAsrProvider {
  readonly streams: Array<{ feeds: Buffer[]; fedBytes: number; options: StreamAsrOptions }> = [];
  constructor(private readonly script: { final: string; partials?: string[]; finalDelayMs?: number }) {}

  async createStream(options: StreamAsrOptions, handlers: AsrStreamHandlers): Promise<AsrStream> {
    const record = { feeds: [] as Buffer[], fedBytes: 0, options };
    this.streams.push(record);
    const partials = this.script.partials ?? [];
    let emitted = 0;
    let voicedBytes = 0;
    return {
      feed: (pcm: Buffer) => {
        record.feeds.push(pcm);
        record.fedBytes += pcm.length;
        if (hasSignal(pcm)) voicedBytes += pcm.length; // 草稿只由语音推进
        while (emitted < partials.length && voicedBytes >= (emitted + 1) * 640) {
          const text = partials[emitted]!;
          emitted += 1;
          handlers.onResult?.({ segments: [{ key: '0', text, definite: false }], text });
        }
      },
      end: async () => {
        await new Promise((resolve) => setTimeout(resolve, this.script.finalDelayMs ?? 5));
        return { text: this.script.final, language: 'zh-CN', durationMs: 0, finality: 'final', segments: [{ key: '0', text: this.script.final, definite: true }] };
      },
      abort: () => undefined
    };
  }
}

/** 每条识别流给不同终稿的 ASR（同一回合里的不同发言、不同回合各说各的话） */
export class MultiAsr implements StreamAsrProvider {
  streamCount = 0;
  readonly optionsSeen: StreamAsrOptions[] = [];
  constructor(private readonly finals: string[], private readonly partials: string[][] = []) {}

  async createStream(options: StreamAsrOptions, handlers: AsrStreamHandlers): Promise<AsrStream> {
    const index = this.streamCount++;
    this.optionsSeen.push(options);
    let fed = 0;
    let emitted = 0;
    const parts = this.partials[index] ?? [];
    const final = this.finals[index] ?? '';
    return {
      feed: (pcm: Buffer) => {
        if (hasSignal(pcm)) fed += pcm.length; // 草稿只由语音推进
        while (emitted < parts.length && fed >= (emitted + 1) * 640) {
          const text = parts[emitted]!;
          emitted += 1;
          handlers.onResult?.({ segments: [{ key: '0', text, definite: false }], text });
        }
      },
      end: async () => ({ text: final, language: 'zh-CN', durationMs: 0, finality: 'final', segments: final ? [{ key: '0', text: final, definite: true }] : [] }),
      abort: () => undefined
    };
  }
}

export interface SetupOptions {
  asr?: MockAsr | RecordingAsr | MultiAsr;
  tts?: TtsProvider;
  core?: CoreBridge;
  reply?: string;
  conversationId?: string | null;
  config?: Record<string, string>;
  withEvents?: boolean;
  scheduler?: ReturnType<typeof singleSlotScheduler>;
  cancelOpportunity?: (opportunityId: string) => Promise<boolean>;
  speakerVerifier?: import('@siren/voice-core').SpeakerVerifier;
  hotwords?: string[];
  fillers?: FillerManager;
  bufferedAmount?: () => number;
  /** 通话 id（缺省 call-test-1）；换 id 即换一通电话 */
  callId?: string;
  logger?: ReturnType<typeof createLogger>;
  /** 用户原声落盘：可挂起的 store（验证落盘期间挂断/插话的边界） */
  userAudioStore?: { put: (key: string, bytes: Buffer, contentType: string) => Promise<unknown> };
}

export interface TestRig {
  h: SessionHarness;
  client: Client;
  core: MockCoreBridge;
  asr: MockAsr | RecordingAsr | MultiAsr;
  db: SqliteDatabase;
  posted: CallEvent[];
  assets: VoiceAssetsRepository;
}

const sessions: CallSession[] = [];
export function destroyRigSessions(): void {
  for (const session of sessions.splice(0)) session.destroy('test-cleanup');
}

export function setup(options: SetupOptions = {}): TestRig {
  const db = openDatabase(':memory:');
  // 会话由测试直接构造（不经建呼）：补上 call_sessions 行，话轮落库的外键才成立
  const callId = options.callId ?? 'call-test-1';
  new CallSessionsRepository(db).insert({
    id: callId, conversation_id: options.conversationId === undefined ? 'conv-test' : options.conversationId,
    voice_profile: 'main', started_at: null, ended_at: null, status: 'active', asr_provider: 'mock', tts_provider: 'mock', created_at: Date.now()
  });
  const posted: CallEvent[] = [];
  const events = options.withEvents === false
    ? null
    : new CallEventNotifier({
        store: new CallEventsRepository(db),
        logger: silentLogger,
        post: async (event) => { posted.push(event); return 'ok'; }
      });
  const core = (options.core ?? new MockCoreBridge({ reply: options.reply ?? '今天天气不错。我们出去走走吧。', intervalMs: 1, charsPerDelta: 2 })) as MockCoreBridge;
  // 开场机会话轮不产生正文，避免干扰用户话轮的断言
  if (core instanceof MockCoreBridge) core.replyFor = (input) => (input.trigger ? '' : undefined);
  const asr: MockAsr | RecordingAsr | MultiAsr = options.asr ?? new MockAsrProvider({ partials: ['今天', '今天天气'], final: '今天天气怎么样？', finalDelayMs: 5 });
  const h = buildSessionHarness({
    asr: asr as MockAsrProvider,
    tts: options.tts ?? new MockTtsProvider(),
    core,
    ...(options.logger ? { logger: options.logger } : {}),
    config: testConfig(fastHandoffConfig(options.config)),
    callId,
    conversationId: options.conversationId === undefined ? 'conv-test' : options.conversationId,
    turnsRepo: new CallTurnsRepository(db),
    sessionsRepo: new CallSessionsRepository(db),
    db,
    events,
    ...(options.scheduler ? { scheduler: options.scheduler } : {}),
    ...(options.cancelOpportunity ? { cancelOpportunity: options.cancelOpportunity } : {}),
    ...(options.speakerVerifier ? { speakerVerifier: options.speakerVerifier } : {}),
    ...(options.hotwords ? { hotwords: options.hotwords } : {}),
    ...(options.fillers ? { fillers: options.fillers } : {}),
    ...(options.bufferedAmount ? { bufferedAmount: options.bufferedAmount } : {}),
    ...(options.userAudioStore ? { userAudio: { assetsRepo: new VoiceAssetsRepository(db), store: options.userAudioStore } } : {})
  });
  sessions.push(h.session);
  return { h, client: new Client(h, db), core, asr, db, posted, assets: new VoiceAssetsRepository(db) };
}

/** 客户端模拟：协议 v3 的真实帧序列 + 自己的采样位置 */
export class Client {
  pos = 0;
  readonly captureId = `cap_${randomUUID().slice(0, 6)}`;
  inputId: string | null = null;
  private readonly drained = new Set<string>();
  constructor(readonly h: SessionHarness, readonly db: SqliteDatabase) {}

  async connect(output: 'ready' | 'blocked' = 'ready'): Promise<void> {
    this.h.session.handleMessage({ t: 'ready', protocol: 3, capabilities: { continuous_capture: true, playback_cursor: true } });
    this.h.session.handleMessage({ t: 'capture', event: 'started', capture_id: this.captureId });
    this.h.session.handleMessage({ t: 'media_ready', capture_id: this.captureId, output });
    await tick();
  }

  /** 上行 ms 毫秒音频：每 20ms 一帧，帧间让出事件循环——与真实上行的逐帧到达一致 */
  async feed(ms: number, amplitude = 0): Promise<void> {
    const pcm = silence(ms, amplitude);
    for (let offset = 0; offset < pcm.length; offset += 640) {
      this.h.session.handleBinary(pcm.subarray(offset, offset + 640));
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    this.pos += pcm.length / 2;
  }

  startInput(id: string, onsetMsAgo = 60): void {
    this.inputId = id;
    this.h.session.handleMessage({ t: 'input_start', input_id: id, onset_pos: Math.max(0, this.pos - 16 * onsetMsAgo) });
  }

  voice(voiced: boolean): void {
    this.h.session.handleMessage({ t: 'voice', input_id: this.inputId, voiced, pos: this.pos });
  }

  /** 说一段话（有声）然后停 */
  async speak(ms = 900): Promise<void> {
    await this.feed(ms, 0.2);
    this.voice(false);
  }

  frame(type: string): Record<string, unknown>[] {
    return framesOf(this.h, type);
  }

  /** 让一条回复完整收口：等模型文字结束 → 全部片段下发 → 全部播完 → output_end */
  async settleResponse(responseId: string): Promise<void> {
    await until(() => this.frame('reply').some((frame) => frame.response_id === responseId), 4000, 'model text complete');
    for (let attempt = 0; attempt < 100; attempt++) {
      this.drainAllEnded(responseId);
      if (this.frame('output_end').some((frame) => frame.response_id === responseId)) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`response ${responseId} did not settle`);
  }

  private drainAllEnded(responseId: string): void {
    for (const frame of this.frame('segment_end').filter((item) => item.response_id === responseId)) {
      if (this.drained.has(String(frame.segment_id))) continue;
      this.drain(responseId, String(frame.segment_id), String(frame.attempt_id), Number(frame.total_samples));
    }
  }

  /** 已收到的片段里，指定 response 的全部片段都真正播完 */
  async drainResponse(responseId: string, onlySegments?: number): Promise<void> {
    const ends = this.frame('segment_end').filter((frame) => frame.response_id === responseId);
    const chosen = onlySegments === undefined ? ends : ends.slice(0, onlySegments);
    for (const frame of chosen) this.drain(String(frame.response_id), String(frame.segment_id), String(frame.attempt_id), Number(frame.total_samples));
    await tick();
  }

  drain(responseId: string, segmentId: string, attemptId: string, playedSamples: number): void {
    this.drained.add(segmentId);
    this.h.session.handleMessage({ t: 'playback_drained', response_id: responseId, segment_id: segmentId, attempt_id: attemptId, played_samples: playedSamples });
  }

  progress(responseId: string, segmentId: string, attemptId: string, playedSamples: number, unplayedMs: number): void {
    this.h.session.handleMessage({ t: 'playback_progress', response_id: responseId, segment_id: segmentId, attempt_id: attemptId, played_samples: playedSamples, unplayed_ms: unplayedMs });
  }

  turnRows(): CallTurnRow[] {
    return this.db.prepare('SELECT * FROM call_turns ORDER BY turn_index').all() as CallTurnRow[];
  }

  /** 只取用户话轮：排除程序触发的开场/主动话轮（标识以 trigger- 开头，没有用户原话） */
  userTurnRows(): CallTurnRow[] {
    return this.turnRows().filter((row) => !row.id.startsWith('trigger-'));
  }

  segmentRows(turnId: string): Array<{ turn_id: string; sequence: number; state: string; played_samples: number; total_samples: number | null }> {
    return this.db.prepare('SELECT * FROM call_segment_playback WHERE turn_id = ? ORDER BY sequence').all(turnId) as never;
  }
}

export interface AudioFrame {
  response_id: string;
  segment_id: string;
  sequence: number;
  attempt_id: string;
  rate: number;
  bytes: number;
}

/** 每个 pcm 头 + 紧随的二进制帧 = 一个下行音频帧 */
export function audioFrames(h: SessionHarness): AudioFrame[] {
  const out: AudioFrame[] = [];
  for (let i = 0; i < h.frames.length; i++) {
    const frame = h.frames[i];
    if (typeof frame !== 'string') continue;
    const parsed = JSON.parse(frame) as Record<string, unknown>;
    if (parsed.t !== 'pcm') continue;
    const next = h.frames[i + 1];
    if (!Buffer.isBuffer(next)) throw new Error('pcm header without a following binary frame');
    out.push({
      response_id: String(parsed.response_id),
      segment_id: String(parsed.segment_id),
      sequence: Number(parsed.sequence),
      attempt_id: String(parsed.attempt_id),
      rate: Number(parsed.rate),
      bytes: next.length
    });
    i += 1;
  }
  return out;
}

/** 某条回复下行的音频帧（按 response_id 筛选） */
export function pcmOf(h: SessionHarness, responseId: string): AudioFrame[] {
  return audioFrames(h).filter((frame) => frame.response_id === responseId);
}

/** 用户回复（非开场机会话轮）的 response id，按首次出现顺序 */
export function replyIds(h: SessionHarness): string[] {
  const ids: string[] = [];
  for (const frame of audioFrames(h)) {
    if (frame.response_id.startsWith('trigger-')) continue;
    if (!ids.includes(frame.response_id)) ids.push(frame.response_id);
  }
  return ids;
}

/** 说一句 → 等交棒 → 返回该话轮（回复）的 id */
export async function say(client: Client, inputId: string, speakMs = 900): Promise<string> {
  client.startInput(inputId);
  await client.speak(speakMs);
  await client.feed(1300);
  await until(() => client.frame('input_committed').some((frame) => frame.input_id === inputId), 4000, `commit of ${inputId}`);
  const committed = client.frame('input_committed').find((frame) => frame.input_id === inputId)!;
  return String(committed.turn_id);
}
