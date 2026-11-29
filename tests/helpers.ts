/** 测试共享工具 */
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { MockAsrProvider } from '@siren/provider-mock';
import { MockTtsProvider } from '@siren/provider-mock';
import { MockCoreBridge, type CoreBridge } from '@siren/core-bridge';
import type { TtsProvider } from '@siren/contracts';
import {
  CallSessionsRepository,
  CallTurnsRepository,
  MemoryObjectStore,
  VoiceAssetsRepository,
  openDatabase
} from '@siren/storage';
import { createLogger, type Logger } from '@siren/telemetry';
import {
  CallCenter,
  CallSession,
  CascadeRealtimeProvider,
  FillerManager,
  HandoffController,
  RulesEndpointJudge,
  TtsScheduler,
  VoiceProfileRegistry,
  VoiceService,
  buildHandoffController,
  loadConfig,
  type CallEventNotifier,
  type EnvironmentObserver,
  type ProviderBundle,
  type SirenConfig
} from '@siren/voice-core';
import { buildApp, type SirenApp } from '../apps/server/src/app.ts';

export const TEST_PROFILE = {
  id: 'main',
  displayName: '对方',
  language: 'zh-CN',
  provider: 'volc' as const,
  voiceId: 'test-voice',
  defaultEmotion: 'warm' as const,
  defaultSpeed: 1.0
};

export function testConfig(extra: Record<string, string> = {}): SirenConfig {
  return loadConfig({
    NODE_ENV: 'test',
    HANDOFF_JUDGE: extra.HANDOFF_ENDPOINT_URL ? 'http' : 'rules',
    FLOOR_MODE: 'pause',
    SIREN_LOG_LEVEL: 'error',
    DATABASE_PATH: ':memory:',
    ...extra
  });
}

export const silentLogger: Logger = createLogger({ level: 'error', sink: () => undefined });

export function testProfiles(): VoiceProfileRegistry {
  const registry = new VoiceProfileRegistry({ volc: 'env-voice' });
  registry.loadSync([TEST_PROFILE]);
  return registry;
}

export interface TestVoiceBundle {
  voice: VoiceService;
  asr: MockAsrProvider;
  tts: MockTtsProvider;
  core: MockCoreBridge;
  store: MemoryObjectStore;
  db: ReturnType<typeof openDatabase>;
  assetsRepo: VoiceAssetsRepository;
  sessionsRepo: CallSessionsRepository;
  turnsRepo: CallTurnsRepository;
}

export function buildTestVoice(options: {
  asrScript?: ConstructorParameters<typeof MockAsrProvider>[0];
  coreReply?: string;
} = {}): TestVoiceBundle {
  const db = openDatabase(':memory:');
  const asr = new MockAsrProvider(options.asrScript ?? {});
  const tts = new MockTtsProvider();
  const core = new MockCoreBridge({
    reply: options.coreReply ?? '嗯，我在听。你说，我慢慢回。',
    intervalMs: 1,
    charsPerDelta: 2
  });
  const store = new MemoryObjectStore();
  const assetsRepo = new VoiceAssetsRepository(db);
  const sessionsRepo = new CallSessionsRepository(db);
  const turnsRepo = new CallTurnsRepository(db);
  const config = testConfig();
  const voice = new VoiceService({
    config,
    logger: silentLogger,
    asr,
    asyncTts: tts,
    ttsScheduler: unlimitedScheduler(),
    core,
    store,
    assetsRepo,
    sessionsRepo,
    turnsRepo,
    profiles: testProfiles(),
    asrName: 'mock',
    asyncTtsName: 'mock'
  });
  return { voice, asr, tts, core, store, db, assetsRepo, sessionsRepo, turnsRepo };
}

export async function buildTestApp(
  extraEnv: Record<string, string> = {},
  customizeProviders?: (providers: ProviderBundle) => void
): Promise<SirenApp & { app: FastifyInstance }> {
  const config = testConfig(extraEnv);
  const db = openDatabase(':memory:');
  const { buildMemoryProviders } = await import('@siren/voice-core');
  const providers = buildMemoryProviders();
  customizeProviders?.(providers);
  return buildApp({
    config,
    logger: silentLogger,
    db,
    providers,
    profiles: testProfiles(),
    fillers: new FillerManager(join(await mkdtemp(join(tmpdir(), 'siren-fillers-'))), false, silentLogger)
  });
}

/** 直连 MCP server 的测试客户端 */
export async function connectMcpClient(
  server: McpServer
): Promise<{ client: Client; close: () => Promise<void> }> {
  const client = new Client({ name: 'siren-test-client', version: '1.0.0' });
  const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return { client, close: async () => { await client.close(); await server.close(); } };
}

export async function waitFor(
  predicate: () => boolean,
  timeoutMs = 5000,
  intervalMs = 10
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error('waitFor timeout');
}

/** 直接构造 CallSession（不经网络），捕获输出帧 */
export interface SessionHarness {
  session: CallSession;
  frames: (string | Buffer)[];
  closeCalls: { code: number; reason: string }[];
  texts: () => Record<string, unknown>[];
  binaries: () => Buffer[];
  binaryBytes: () => number;
}

/** 交棒阈值调小的测试配置：静音按音频位置计量，所以用"喂多少字节"表示过了多久 */
export function fastHandoffConfig(extra: Record<string, string> = {}): Record<string, string> {
  return {
    HANDOFF_COMPLETE_SILENCE_MS: '300',
    HANDOFF_UNCERTAIN_SILENCE_MS: '800',
    HANDOFF_EMPTY_CANCEL_MS: '400',
    ASR_IDLE_ROLL_MS: '3000',
    ASR_STREAM_SOFT_MAX_MS: '60000',
    ASR_STREAM_HARD_MAX_MS: '120000',
    PLAYBACK_NO_PROGRESS_MS: '20000',
    MEDIA_READY_TIMEOUT_MS: '60000',
    ...extra
  };
}

/** 16k PCM16：生成 ms 毫秒的静音（或定幅噪声）音频 */
export function silence(ms: number, amplitude = 0): Buffer {
  const samples = Math.round((16000 * ms) / 1000);
  // 必须零填充：allocUnsafe 的未初始化内存会被当成"有信号"的音频
  const out = Buffer.alloc(samples * 2);
  if (amplitude > 0) {
    for (let i = 0; i < samples; i++) out.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 220 * i) / 16000) * amplitude * 0x7fff), i * 2);
  }
  return out;
}

export interface SessionHarnessDeps {
  logger?: Logger;
  asr?: MockAsrProvider;
  tts?: TtsProvider;
  core?: CoreBridge;
  config?: SirenConfig;
  callId?: string;
  conversationId?: string | null;
  turnsRepo?: CallTurnsRepository;
  sessionsRepo?: CallSessionsRepository;
  /** 共用的内存库（查询落库结果用）；缺省各自新建 */
  db?: ReturnType<typeof openDatabase>;
  bufferedAmount?: () => number;
  onDestroyed?: (session: CallSession) => void;
  /** 缺省为不可用 FillerManager；filler 相关用例注入真实实例 */
  fillers?: FillerManager;
  /** 协议②（2026-10-24）：用户原声资产化注入 */
  userAudio?: import('@siren/voice-core').CallSessionDeps['userAudio'];
  events?: CallEventNotifier | null;
  scheduler?: TtsScheduler;
  handoff?: HandoffController;
  environment?: EnvironmentObserver | null;
  speakerVerifier?: import('@siren/voice-core').CallSessionDeps['speakerVerifier'];
  cancelOpportunity?: (opportunityId: string) => Promise<boolean>;
  hotwords?: string[];
}

export function buildSessionHarness(deps: SessionHarnessDeps = {}): SessionHarness {
  const frames: (string | Buffer)[] = [];
  const closeCalls: { code: number; reason: string }[] = [];
  const asr = deps.asr ?? new MockAsrProvider({ partials: ['你', '你好'], final: '你好。', finalDelayMs: 5 });
  const tts = deps.tts ?? new MockTtsProvider();
  const core =
    deps.core ?? new MockCoreBridge({ reply: '今天天气不错。我们出去走走吧。', intervalMs: 1, charsPerDelta: 2 });
  const db = deps.db ?? openDatabase(':memory:');
  const turnsRepo = deps.turnsRepo ?? new CallTurnsRepository(db);
  const sessionsRepo = deps.sessionsRepo ?? new CallSessionsRepository(db);
  const config = deps.config ?? testConfig(fastHandoffConfig());
  const session = new CallSession({
    config,
    logger: deps.logger ?? silentLogger,
    callId: deps.callId ?? 'call-test-1',
    conversationId: deps.conversationId === undefined ? 'conv-test' : deps.conversationId,
    profile: TEST_PROFILE,
    voice: new CascadeRealtimeProvider({ name: 'cascade(test)', asr, tts }),
    core,
    synthesize: (_callId, signal, run) => (deps.scheduler ?? unlimitedScheduler()).run({ source: 'call_segment' }, signal, run),
    fillers: deps.fillers ?? new FillerManager('Z:\\nonexistent-fillers', false, silentLogger),
    handoff: deps.handoff ?? buildHandoffController(config.realtime),
    ...(deps.hotwords ? { hotwords: deps.hotwords } : {}),
    turnsRepo,
    sessionsRepo,
    events: deps.events ?? null,
    environment: deps.environment ?? null,
    ...(deps.speakerVerifier ? { speakerVerifier: deps.speakerVerifier } : {}),
    ...(deps.cancelOpportunity ? { cancelOpportunity: deps.cancelOpportunity } : {}),
    userAudio: deps.userAudio,
    send: (data, binary) => {
      frames.push(binary ?? data);
    },
    bufferedAmount: deps.bufferedAmount ?? (() => 0),
    close: (code, reason) => closeCalls.push({ code, reason }),
    onDestroyed: deps.onDestroyed
  });
  return {
    session,
    frames,
    closeCalls,
    texts: () =>
      frames
        .filter((f): f is string => typeof f === 'string')
        .map((f) => JSON.parse(f) as Record<string, unknown>),
    binaries: () => frames.filter((f): f is Buffer => Buffer.isBuffer(f)),
    binaryBytes: () => frames.filter(Buffer.isBuffer).reduce((sum, b) => sum + b.length, 0)
  };
}

/** 云端式的无限并发调度（不占本地推理槽） */
export function unlimitedScheduler(): TtsScheduler {
  return new TtsScheduler(Number.POSITIVE_INFINITY, { queueTimeoutMs: 30000, runTimeoutMs: 60000, longJobQueueTimeoutMs: 600000 });
}

/** 单槽本地式调度（验证语音条/电话片段/声音设计共用一个推理槽） */
export function singleSlotScheduler(defaults = { queueTimeoutMs: 5000, runTimeoutMs: 60000, longJobQueueTimeoutMs: 600000 }): TtsScheduler {
  return new TtsScheduler(1, defaults);
}

/** 按新协议完成握手并让媒体就绪：返回客户端应继续使用的 capture_id */
export async function connectV3(h: SessionHarness, options: { output?: 'ready' | 'blocked'; captureId?: string } = {}): Promise<string> {
  const captureId = options.captureId ?? 'cap_test';
  h.session.handleMessage({ t: 'ready', protocol: 3, capabilities: { continuous_capture: true, playback_cursor: true } });
  h.session.handleMessage({ t: 'capture', event: 'started', capture_id: captureId });
  h.session.handleMessage({ t: 'media_ready', capture_id: captureId, output: options.output ?? 'ready' });
  return captureId;
}

/** 取某一类文本帧 */
export function framesOf(h: SessionHarness, type: string): Record<string, unknown>[] {
  return h.texts().filter((frame) => frame.t === type);
}

export { CallCenter, RulesEndpointJudge, HandoffController };
