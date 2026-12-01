import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { MockAsrProvider, MockTtsProvider } from '@siren/provider-mock';
import { MockCoreBridge } from '@siren/core-bridge';
import {
  buildProviders,
  loadConfig,
  assertProductionReadiness,
  packageBidirectionalPcmForBatch,
  assertTtsProfileCompatible,
  VoiceProfileRegistry,
  VoiceService
} from '@siren/voice-core';
import { buildTestVoice, silentLogger, testConfig, testProfiles, TEST_PROFILE, unlimitedScheduler } from './helpers.ts';

describe('Provider 注册与生产守卫（规范第 47 节）', () => {
  it('开发环境缺少火山凭据时回退 Mock 并给出警告', () => {
    const config = loadConfig({
      NODE_ENV: 'development',
      ASR_PROVIDER: 'volc',
      ASYNC_TTS_PROVIDER: 'volc',
      REALTIME_TTS_PROVIDER: 'volc'
    });
    const bundle = buildProviders(config, silentLogger);
    expect(bundle.active.asr).toContain('mock');
    expect(bundle.active.asyncTts).toContain('mock');
    expect(bundle.warnings.length).toBeGreaterThan(0);
    expect(bundle.store.kind).toBe('local');
  });

  it('配置 R2 凭据后使用 R2 存储', () => {
    const config = loadConfig({
      NODE_ENV: 'development',
      ASR_PROVIDER: 'mock',
      ASYNC_TTS_PROVIDER:'mock', REALTIME_TTS_PROVIDER:'mock',
      R2_ACCOUNT_ID: 'acc',
      R2_ACCESS_KEY_ID: 'key',
      R2_SECRET_ACCESS_KEY: 'secret',
      R2_BUCKET: 'siren-voice'
    });
    const bundle = buildProviders(config, silentLogger);
    expect(bundle.store.kind).toBe('r2');
    expect(bundle.active.storage).toBe('r2:siren-voice');
  });

  it('生产环境禁止四条选路重新启用火山；无凭据时可显式暂停识别而保留 Breeze', async () => {
    const env = { NODE_ENV:'production', ASR_PROVIDER:'disabled', LOCAL_TTS_MODEL_REVISION:'test-model',
      LOCAL_TTS_SERVER_REVISION:'test-server', SIREN_CORE_BRIDGE:'http', CORE_BASE_URL:'http://127.0.0.1:1' };
    for (const key of ['ASR_PROVIDER','ASR_BATCH_PROVIDER','REALTIME_TTS_PROVIDER','ASYNC_TTS_PROVIDER']) {
      expect(() => buildProviders(loadConfig({...env,[key]:'volc',VOLC_API_KEY:'synthetic'}))).toThrow(/火山已退出/);
    }
    const bundle = buildProviders(loadConfig(env));
    expect(bundle.active).toMatchObject({asr:'disabled',asrBatch:'disabled',asyncTts:'local',realtimeTts:'local'});
    await expect(bundle.asr.createStream({language:'zh-CN'},{})).rejects.toMatchObject({provider:'disabled'});
    await expect(bundle.asrBatch.transcribe({audio:Buffer.alloc(640),format:'wav'})).rejects.toMatchObject({provider:'disabled'});
  });

  it('生产环境 MockCoreBridge 被拒绝；豁免开关可放开（仅调试）', () => {
    const env = {
      NODE_ENV: 'production',
      ASR_PROVIDER: 'disabled',
      LOCAL_TTS_MODEL_REVISION:'test-model',
      LOCAL_TTS_SERVER_REVISION:'test-server',
      SIREN_CORE_BRIDGE: 'mock',
      CORE_BASE_URL: ''
    };
    const config = loadConfig(env);
    expect(() => buildProviders(config, silentLogger)).toThrow(/SIREN_CORE_BRIDGE=mock/);
    const configAllowed = loadConfig({ ...env, SIREN_ALLOW_MOCK_IN_PRODUCTION: 'true' });
    expect(() => buildProviders(configAllowed, silentLogger)).not.toThrow();
  });

  it('assertProductionReadiness 汇总风险项（P1-4：security 与 mock 拆开）', () => {
    const config = loadConfig({ NODE_ENV: 'production', SIREN_CORE_BRIDGE: 'mock' });
    const readiness = assertProductionReadiness(config);
    expect(readiness.mock.some((p) => p.includes('mock'))).toBe(true);
    // 安全项（token/签名/R2 完整性）独立于 mock 检查，allowMock 不能豁免
    expect(readiness.security.some((p) => p.includes('SIREN_INTERNAL_TOKEN'))).toBe(true);
    expect(readiness.security.some((p) => p.includes('SIREN_SIGNING_SECRET'))).toBe(true);

    // 配齐安全项 + R2 半配置 -> security 报 R2 不完整
    const partial = loadConfig({
      NODE_ENV: 'production',
      SIREN_INTERNAL_TOKEN: 't',
      SIREN_SIGNING_SECRET: 's',
      R2_ACCOUNT_ID: 'only-account'
    });
    expect(assertProductionReadiness(partial).security.some((p) => p.includes('R2'))).toBe(true);

    // 全部配齐 -> 无 security 风险
    const complete = loadConfig({
      NODE_ENV: 'production',
      SIREN_INTERNAL_TOKEN: 't',
      SIREN_SIGNING_SECRET: 's',
      R2_ACCOUNT_ID: 'a',
      R2_ACCESS_KEY_ID: 'k',
      R2_SECRET_ACCESS_KEY: 'v'
    });
    expect(assertProductionReadiness(complete).security.length).toBe(0);

    // allowMock 只清空 mock 组，security 保留
    const allowed = loadConfig({
      NODE_ENV: 'production',
      SIREN_CORE_BRIDGE: 'mock',
      SIREN_ALLOW_MOCK_IN_PRODUCTION: 'true'
    });
    const allowedReadiness = assertProductionReadiness(allowed);
    expect(allowedReadiness.mock.length).toBe(0);
    expect(allowedReadiness.security.length).toBeGreaterThan(0);
  });

  it('Provider 可替换：bundle 对象满足接口（duck typing 检查）', () => {
    const config = loadConfig({
      NODE_ENV: 'development',
      LOCAL_TTS_MODEL_REVISION: 'test-model', LOCAL_TTS_SERVER_REVISION: 'test-server'
    });
    const bundle = buildProviders(config, silentLogger);
    expect(bundle.active.asr).toBe('local');
    expect(bundle.active.asrBatch).toBe('local');
    expect(bundle.active.asrEngineModel).toBe('Qwen3-ASR-1.7B');
    expect(typeof bundle.asr.transcribe).toBe('function');
    expect(typeof bundle.asr.createStream).toBe('function');
    expect(typeof bundle.asrBatch.transcribe).toBe('function');
    expect(typeof bundle.asyncTts.synthesize).toBe('function');
    expect(typeof bundle.realtimeTts.synthesizeStream).toBe('function');
    expect(typeof bundle.core.streamReply).toBe('function');
    expect(typeof bundle.core.cancel).toBe('function');
  });

  it.each(['ASR_PROVIDER', 'ASR_BATCH_PROVIDER'])('拒绝已退役的腾讯选路 %s', (key) => {
    const config = loadConfig({ NODE_ENV: 'production', [key]: 'tencent' });
    expect(() => buildProviders(config, silentLogger)).toThrow(`不支持的 ${key}: tencent`);
  });

  it('显式 mock provider 在开发环境直接可用', () => {
    const config = loadConfig({ NODE_ENV: 'development', ASR_PROVIDER: 'mock', ASYNC_TTS_PROVIDER:'mock', REALTIME_TTS_PROVIDER:'mock' });
    const bundle = buildProviders(config, silentLogger);
    expect(bundle.asr).toBeInstanceOf(MockAsrProvider);
    expect(bundle.asyncTts).toBeInstanceOf(MockTtsProvider);
    expect(bundle.core).toBeInstanceOf(MockCoreBridge);
  });

  it('双向 TTS 聚合：PCM 不能伪装成 mp3，容器请求统一封装 WAV', () => {
    const pcm = Buffer.alloc(24_000 * 2); // 1 秒，PCM16 mono @ 24kHz
    pcm.writeInt16LE(1234, 128);

    const requestedMp3 = packageBidirectionalPcmForBatch(pcm, 24_000, 'mp3');
    expect(requestedMp3.format).toBe('wav');
    expect(requestedMp3.durationMs).toBe(1000);
    expect(requestedMp3.audio.toString('ascii', 0, 4)).toBe('RIFF');
    expect(requestedMp3.audio.toString('ascii', 8, 12)).toBe('WAVE');

    const requestedPcm = packageBidirectionalPcmForBatch(pcm, 24_000, 'pcm');
    expect(requestedPcm.format).toBe('pcm');
    expect(requestedPcm.durationMs).toBe(1000);
    expect(requestedPcm.audio.equals(pcm)).toBe(true);
  });
});

describe('Provider/配置近邻回归', () => {
  it.each(['', ' ', '\t\n'])('生产拒绝空或空白R2 bucket %j，装配共享同一判定', (bucket) => {
    const config = loadConfig({ NODE_ENV: 'production', SIREN_ALLOW_MOCK_IN_PRODUCTION: 'true',
      ASR_PROVIDER: 'mock', ASYNC_TTS_PROVIDER:'mock', REALTIME_TTS_PROVIDER:'mock',
      SIREN_INTERNAL_TOKEN: 'synthetic', SIREN_SIGNING_SECRET: 'synthetic',
      R2_ACCOUNT_ID: 'a', R2_ACCESS_KEY_ID: 'k', R2_SECRET_ACCESS_KEY: 's', R2_BUCKET: bucket });
    expect(config.r2.bucket).toBe('');
    expect(assertProductionReadiness(config).security.some((message) => message.includes('R2'))).toBe(true);
    const bundle = buildProviders(config, silentLogger);
    try { expect(bundle.active.storage).toBe('local'); } finally { bundle.dispose?.(); }
  });

  it('R2配置统一去除边缘空格，正常值仍使用R2（不进行请求）', () => {
    const config = loadConfig({ ASR_PROVIDER: 'mock', ASYNC_TTS_PROVIDER:'mock', REALTIME_TTS_PROVIDER:'mock', R2_ACCOUNT_ID: ' a ', R2_ACCESS_KEY_ID: ' k ', R2_SECRET_ACCESS_KEY: ' s ', R2_BUCKET: ' example-bucket ' });
    expect(config.r2).toEqual({ accountId: 'a', accessKeyId: 'k', secretAccessKey: 's', bucket: 'example-bucket' });
    const bundle = buildProviders(config, silentLogger);
    try { expect(bundle.active.storage).toBe('r2:example-bucket'); } finally { bundle.dispose?.(); }
  });

  it('指定的默认档案保存成功后才接替旧声线，重启和试做其他档案不改变选择', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'siren-default-voice-'));
    const config = loadConfig({ VOICE_DEFAULT_PROFILE: 'local_final' });
    const profiles = new VoiceProfileRegistry({}, config.defaultVoiceProfileId);
    try {
      await profiles.loadFromDir(dir);
      await profiles.persist({ ...TEST_PROFILE, id: 'main' });
      await profiles.persist({ ...TEST_PROFILE, id: 'a_draft' });
      expect(profiles.defaultProfileId()).toBe('local_final');
      const selected = () => profiles.get(undefined, profiles.defaultProfileId()!);
      expect(selected).toThrow(/voice profile not found: local_final/);
      const design = { ...TEST_PROFILE, id: 'local_final', provider: 'local' as const, voiceId: 'test-encoded',
        recipe: { kind: 'design' as const, seed: 42, description: '技术试音', referenceText: '测试', referenceAssetId: 'test-ref', modelRevision: 'test-v1' } };
      const target = join(dir, 'local_final.json');
      await mkdir(target); // 模拟文件系统拒绝原子替换，候选不能提前成为正式声音。
      await expect(profiles.persist(design)).rejects.toThrow();
      expect(selected).toThrow(/voice profile not found: local_final/);
      await rm(target, { recursive: true });
      const versions = await Promise.all([profiles.persist(design), profiles.persist({ ...design, voiceId: 'second' })]);
      expect(versions.map(p => p.version)).toEqual([1, 2]);
      expect(selected().voiceId).toBe('second');
      const reloaded = new VoiceProfileRegistry({}, config.defaultVoiceProfileId);
      await reloaded.loadFromDir(dir);
      expect(reloaded.get(undefined, reloaded.defaultProfileId()!)).toEqual(selected());
      expect(reloaded.has('main')).toBe(true);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it('切换默认后重投旧语音仍取原音，新的语音使用新档案，改变语气的同键请求冲突', async () => {
    const base = buildTestVoice();
    const profiles = new VoiceProfileRegistry();
    profiles.loadSync([{...TEST_PROFILE,id:'one',defaultSpeed:0.9},{...TEST_PROFILE,id:'two',defaultSpeed:1.1}]);
    const voice = new VoiceService({config:testConfig(),logger:silentLogger,asr:base.asr,asyncTts:base.tts,
      ttsScheduler:unlimitedScheduler(),core:base.core,store:base.store,assetsRepo:base.assetsRepo,
      sessionsRepo:base.sessionsRepo,turnsRepo:base.turnsRepo,profiles,asrName:'mock',asyncTtsName:'mock'});
    try {
      const params = {text:'原来这一句。',operationId:'asset-before-selection',expression:'最后一句轻笑'};
      const first = await voice.synthesizeWithOperation(params);
      await profiles.setDefaultProfile(profiles.get('two','two'));
      const replay = await voice.synthesizeWithOperation(params);
      expect(replay.replayed).toBe(true);
      expect(replay.asset.id).toBe(first.asset.id);
      expect(replay.audio).toEqual(first.audio);
      expect((await voice.synthesizeWithOperation({...params,operationId:'new-selection'})).asset.voiceProfile).toBe('two');
      await expect(voice.synthesizeWithOperation({...params,expression:'轻声'})).rejects.toMatchObject({name:'OperationFingerprintConflictError'});
      expect(base.tts.calls.batchCount).toBe(2);
    } finally {base.db.close();}
  });

  it('voice profile按本次TTS供应商匹配，支持bidi别名和mock占位', () => {
    expect(() => assertTtsProfileCompatible(TEST_PROFILE, 'volc(seed-2.0-bidi)')).not.toThrow();
    expect(() => assertTtsProfileCompatible(TEST_PROFILE, 'mock(dev-fallback)')).not.toThrow();
    expect(() => assertTtsProfileCompatible(TEST_PROFILE, 'elevenlabs')).toThrow(/incompatible/);
    expect(() => assertTtsProfileCompatible({ ...TEST_PROFILE, provider: 'mock' }, 'volc')).toThrow(/incompatible/);
  });

  it('ASR/实时选择volc也不能使异步ElevenLabs接受volc音色；合成前拒绝', async () => {
    const base = buildTestVoice();
    const voice = new VoiceService({ config: testConfig(), logger: silentLogger, asr: base.asr,
      asyncTts: base.tts, ttsScheduler: unlimitedScheduler(), core: base.core, store: base.store, assetsRepo: base.assetsRepo,
      sessionsRepo: base.sessionsRepo, turnsRepo: base.turnsRepo, profiles: testProfiles(),
      asrName: 'volc', asyncTtsName: 'elevenlabs' });
    try {
      await expect(voice.speak({ text: '不该合成', messageId: 'wrong-vendor' })).rejects.toThrow(/incompatible/);
      await expect(voice.synthesizeAudio({ text: '不该合成' })).rejects.toThrow(/incompatible/);
      expect(base.tts.calls.batchCount).toBe(0);
      expect(base.assetsRepo.list({}).length).toBe(0);
    } finally { base.db.close(); }
  });
});
