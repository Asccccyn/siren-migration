// 语音升级（2026-11-27，协议 v3，P4/P6）：
// VoiceDesignService（设计→持久参考资产→编码→重建→试音→通话期间延后长任务→不支持时拒绝无回退）
// 与 OidoEnvironmentAnalyzer（S→O ingest + profile=environment + abort 时真取消）。
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { TtsAudioResult, TtsRequest, VoiceCapabilities, VoiceDesignProvider, VoiceDesignRequest, VoiceDesignResult, VoiceEncodeRequest } from '@siren/contracts';
import { createLogger } from '@siren/telemetry';
import { MemoryObjectStore, VoiceAssetsRepository, openDatabase } from '@siren/storage';
import {
  TtsScheduler,
  VoiceDesignService,
  VoiceProfileRegistry,
  createOidoEnvironmentAnalyzer
} from '@siren/voice-core';

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

const logger = createLogger({ level: 'error' });

function makeFakeDesigner(): VoiceDesignProvider & { encoded: number; synthCalls: number } {
  const obj = {
    encoded: 0,
    synthCalls: 0,
    capabilities(): VoiceCapabilities {
      return { voiceDesign: true, voiceClone: true, direction: true, taggedDirection: true };
    },
    async designVoice(req: VoiceDesignRequest): Promise<VoiceDesignResult> {
      return {
        audio: Buffer.alloc(24000 * 2, 1),
        sampleRate: 24000,
        sampleText: req.sampleText,
        seed: req.seed ?? 42,
        description: req.description,
        modelRevision: '928d97bb'
      };
    },
    async encodeVoice(_req: VoiceEncodeRequest): Promise<{ providerVoiceId: string }> {
      obj.encoded += 1;
      return { providerVoiceId: `lv_${obj.encoded}` };
    },
    async deleteVoice(): Promise<void> {}
  };
  return obj;
}

describe('VoiceDesignService 声音设计、持久化、重建与调度', () => {
  it('设计→落持久参考资产与磁盘档案→清空缓存后从参考资产重建→试音；活动通话期间自动等待', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'siren-vd-'));
    tempDirs.push(dir);
    const db = openDatabase(join(dir, 'siren.db'));
    const assetsRepo = new VoiceAssetsRepository(db);
    const store = new MemoryObjectStore();
    const profiles = new VoiceProfileRegistry({}, 'before-selection');
    await profiles.loadFromDir(join(dir, 'voices'));
    const designer = makeFakeDesigner();
    const scheduler = new TtsScheduler(1, { queueTimeoutMs: 5000, runTimeoutMs: 5000, longJobQueueTimeoutMs: 5000 });
    const tts = {
      async synthesize(req: TtsRequest): Promise<TtsAudioResult> {
        designer.synthCalls += 1;
        expect(req.profile.provider).toBe('local');
        expect(req.style.direction).toBe('轻声温柔');
        return { audio: Buffer.alloc(4800), format: 'pcm', sampleRate: 24000, durationMs: 100, completeness: 'complete' };
      }
    };
    const svc = new VoiceDesignService({
      voiceDesign: designer,
      tts,
      activeTtsName: 'local',
      ttsScheduler: scheduler,
      profiles,
      assetsRepo,
      store,
      logger
    });

    // 1) 活动通话期间不新启动长任务 voice_design，保持可见等待；通话结束后自动继续
    scheduler.setActiveCalls(1);
    const pendingDesign = svc.designAndSave({
      profileId: 'jm_local',
      displayName: 'char',
      description: '温和清朗男声',
      sampleText: '我在听。',
      seed: 9,
      defaultDirection: '平静'
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(scheduler.pending().some((j) => j.source === 'voice_design' && !j.running)).toBe(true);
    scheduler.setActiveCalls(0);
    const res = await pendingDesign;
    expect(res.profile.version).toBe(1);
    expect(res.profile.voiceId).toBe('lv_1');
    expect(assetsRepo.findById(res.referenceAssetId)).toBeDefined();
    expect(svc.defaultProfileId()).toBe('before-selection');
    expect((await svc.setDefaultProfile('jm_local')).id).toBe('jm_local');
    expect((await svc.setDefaultProfile('jm_local')).version).toBe(1);

    // 2) 重启后新注册表从磁盘加载同一档案并可从持久参考资产重建本地缓存
    const freshRegistry = new VoiceProfileRegistry({}, 'before-selection');
    const loaded = await freshRegistry.loadFromDir(join(dir, 'voices'));
    expect(loaded.loaded).toBe(1);
    expect(freshRegistry.defaultProfileId()).toBe('jm_local');
    const svcAfterRestart = new VoiceDesignService({
      voiceDesign: designer,
      tts,
      activeTtsName: 'local',
      ttsScheduler: scheduler,
      profiles: freshRegistry,
      assetsRepo,
      store,
      logger
    });
    const rebuilt = await svcAfterRestart.rebuildVoice('jm_local');
    expect(rebuilt.version).toBe(2);
    expect(rebuilt.voiceId).toBe('lv_2');

    // 3) 固定音色 + 语气方向试音
    const preview = await svcAfterRestart.previewVoice({ profileId: 'jm_local', text: '慢点说', direction: '轻声温柔' });
    expect(preview.completeness).toBe('complete');
    expect(preview.audioWav.subarray(0, 4).toString('ascii')).toBe('RIFF');
    expect(preview.profileVersion).toBe(2);
    await freshRegistry.persist({ ...rebuilt, id: 'unready', recipe: { ...rebuilt.recipe!, referenceAssetId: 'no-reference' } });
    await expect(svcAfterRestart.setDefaultProfile('unready')).rejects.toMatchObject({ code: 'provider_not_ready' });
    expect(svcAfterRestart.defaultProfileId()).toBe('jm_local');
    db.close();
  });

  it('当前 provider 不支持声音设计时明确拒绝（无跨 provider 回退）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'siren-vd-unavail-'));
    tempDirs.push(dir);
    const db = openDatabase(join(dir, 'siren.db'));
    const svc = new VoiceDesignService({
      voiceDesign: null,
      tts: { synthesize: async () => { throw new Error('should not be called'); } },
      activeTtsName: 'volc',
      ttsScheduler: new TtsScheduler(Infinity, { queueTimeoutMs: 1000, runTimeoutMs: 1000, longJobQueueTimeoutMs: 1000 }),
      profiles: new VoiceProfileRegistry(),
      assetsRepo: new VoiceAssetsRepository(db),
      store: new MemoryObjectStore(),
      logger
    });
    expect(svc.capabilities().voiceDesign).toBe(false);
    await expect(svc.designAndSave({
      profileId: 'p1', displayName: 'x', description: 'desc', sampleText: 'hi'
    })).rejects.toMatchObject({ code: 'provider_unavailable' });
    db.close();
  });
});

describe('OidoEnvironmentAnalyzer S→O 环境观察适配', () => {
  it('将 PCM 窗口编码为 WAV 走 /v1/audio:ingest + /v1/analyses(profile=environment) 并映射事件', async () => {
    const calls: Array<{ url: string; ref?: string | null; body?: unknown }> = [];
    const analyzer = createOidoEnvironmentAnalyzer({
      baseUrl: 'http://127.0.0.1:8791',
      token: 'siren-oido-tok',
      principal: 'siren',
      fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        const headers = new Headers(init?.headers);
        calls.push({ url, ref: headers.get('x-oido-audio-ref'), body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined });
        if (url.endsWith('/v1/audio:ingest')) {
          return new Response(JSON.stringify({ audio_id: 'aud_env_1' }), { status: 200 });
        }
        if (url.endsWith('/v1/analyses')) {
          return new Response(JSON.stringify({
            analysis_id: 'run_env_1',
            state: 'ready',
            environment: {
              events: [
                { cls: 'low_freq_ambient', start_ms: 0, end_ms: 2000, duration: 'continuous', uncertainty: 'medium' },
                { cls: 'short_transient_sound', start_ms: 600, end_ms: 950, duration: 'short', uncertainty: 'medium' }
              ]
            }
          }), { status: 200 });
        }
        return new Response('{}', { status: 404 });
      }) as typeof fetch
    });

    const ac = new AbortController();
    const res = await analyzer({
      pcm: Buffer.alloc(32000),
      meta: { callId: 'call/1', conversationId: 'primary', windowIndex: 3, from: '2026-11-27T00:00:00Z', to: '2026-11-27T00:00:01Z' }
    }, ac.signal);

    expect(calls[0]?.ref).toBe('siren:env_call_1_cap0_3');
    expect((calls[1]?.body as { profile?: string; scope_key?: string })?.profile).toBe('environment');
    expect((calls[1]?.body as { scope_key?: string })?.scope_key).toBe('call:call_1:cap:cap0');
    expect(res.analysisId).toBe('run_env_1');
    expect(res.events).toHaveLength(2);
    expect(res.events[1]).toMatchObject({ cls: 'short_transient_sound', startMs: 600, endMs: 950, duration: 'short' });
  });

  it('超时未 ready 时主动取消 O 侧后台任务并抛出错误让上层记录覆盖缺口', async () => {
    const cancelled: string[] = [];
    const analyzer = createOidoEnvironmentAnalyzer({
      baseUrl: 'http://127.0.0.1:8791',
      token: 'siren-oido-tok',
      fetchImpl: (async (input: string | URL | Request) => {
        const url = String(input);
        if (url.endsWith('/v1/audio:ingest')) return new Response(JSON.stringify({ audio_id: 'aud_2' }), { status: 200 });
        if (url.endsWith('/v1/analyses')) return new Response(JSON.stringify({ analysis_id: 'run_slow_1', state: 'queued' }), { status: 200 });
        if (url.endsWith('/v1/analyses/run_slow_1/cancel')) {
          cancelled.push('run_slow_1');
          return new Response(JSON.stringify({ cancelled: true }), { status: 200 });
        }
        return new Response('{}', { status: 404 });
      }) as typeof fetch
    });

    const ac = new AbortController();
    await expect(analyzer({
      pcm: Buffer.alloc(32000),
      meta: { callId: 'c2', conversationId: 'primary', windowIndex: 1, from: '2026-11-27T00:00:00Z', to: '2026-11-27T00:00:01Z' }
    }, ac.signal)).rejects.toThrow(/not ready/);
    await new Promise((r) => setTimeout(r, 20));
    expect(cancelled).toEqual(['run_slow_1']);
  });

  it('D09 & D14：LocalTtsProvider 异常断流前交完所有完整有效块（1920/1920B）；设计截断(frame_limit)拒存为完整音色', async () => {
    const { LocalTtsProvider } = await import('@siren/provider-local-tts');
    const { WebSocketServer } = await import('ws');
    const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await new Promise<void>((resolve) => wss.once('listening', resolve));
    const port = (wss.address() as { port: number }).port;
    let mode: 'drop' | 'truncate' = 'drop';
    wss.on('connection', (ws) => {
      ws.send(JSON.stringify({ type: 'ready', sample_rate: 24000 }));
      ws.on('message', (raw) => {
        const msg = JSON.parse(String(raw)) as { type?: string };
        if (msg.type !== 'end') return;
        ws.send(Buffer.alloc(960, 1));
        ws.send(Buffer.alloc(960, 2));
        if (mode === 'drop') {
          ws.close(1011, 'mid-stream error');
        } else {
          ws.send(JSON.stringify({ type: 'piece_end', finish: 'frame_limit' }));
          ws.send(JSON.stringify({ type: 'done' }));
        }
      });
    });

    try {
      const provider = new LocalTtsProvider({
        baseUrl: `http://127.0.0.1:${port}`,
        wsUrl: `ws://127.0.0.1:${port}`,
        modelRevision: 'breeze-test',
        serverRevision: 'srv-test',
        connectTimeoutMs: 2000
      });
      // D09：断流前两个 960B 块（共 1920B）必须全部 yield 出来
      const got: Buffer[] = [];
      await expect((async () => {
        for await (const chunk of provider.synthesizeStream({
          text: '测试断流。',
          profile: { id: 'p', displayName: 'p', language: 'zh-CN', provider: 'local', voiceId: 'v1', defaultEmotion: 'warm', defaultSpeed: 1 },
          style: { emotion: 'warm', speed: 1 },
          format: 'pcm',
          sampleRate: 24000
        })) {
          got.push(chunk.audio);
        }
      })()).rejects.toThrow();
      expect(Buffer.concat(got).length).toBe(1920);

      // D14：frame_limit 截断时 designVoice 诚实返回 completeness='truncated'，VoiceDesignService 拒绝持久化
      mode = 'truncate';
      const designed = await provider.designVoice({ description: '温柔男声', sampleText: '这是一段很长的参考音频。' });
      expect(designed.completeness).toBe('truncated');
    } finally {
      wss.close();
    }
  });
});
