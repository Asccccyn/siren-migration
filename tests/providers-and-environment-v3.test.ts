// 语音升级（2026-11-27，协议 v3，交接单 §4.0 #5）：
// 确定性协议与单元验证：LocalTtsProvider（含半采样拼接/完整度/真取消）、
// EnvironmentObserver（连续窗口、短促事件保留与原始发生时间、自身播放污染、静音与挂断真取消）。
import http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocketServer } from 'ws';
import { ProviderError, type EnvironmentObservation, type VoiceProfile } from '@siren/contracts';
import { LocalTtsProvider, breezeSpeechText, buildInstruction } from '@siren/provider-local-tts';
import { createLogger } from '@siren/telemetry';
import { EnvironmentObserver } from '@siren/voice-core';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn().catch(() => undefined);
  }
});

const silentLogger = createLogger({ level: 'error' });

async function startWsServer(onConnection: (ws: import('ws').WebSocket, req: http.IncomingMessage) => void): Promise<{ port: number; close: () => Promise<void> }> {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  wss.on('connection', onConnection);
  await new Promise<void>((resolve) => wss.once('listening', resolve));
  const addr = wss.address() as { port: number };
  const close = () => new Promise<void>((resolve) => wss.close(() => resolve()));
  cleanups.push(close);
  return { port: addr.port, close };
}

async function startHttpServer(handler: http.RequestListener): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  const close = () => new Promise<void>((resolve) => server.close(() => resolve()));
  cleanups.push(close);
  return { url: `http://127.0.0.1:${addr.port}`, close };
}

// ============================================================================
// 2. LocalTtsProvider：半采样边界、piece_end 完整度区分、真取消、健康与音色登记
// ============================================================================

const LOCAL_PROFILE: VoiceProfile = {
  id: 'local-main',
  displayName: '本地',
  language: 'zh-CN',
  provider: 'local',
  voiceId: 'voice_cached_1',
  defaultEmotion: 'warm',
  defaultSpeed: 1.0,
  recipe: {
    kind: 'design',
    description: '沉稳温和男声',
    seed: 42,
    modelRevision: '928d97bb',
    referenceAssetId: 'va_ref_1',
    referenceText: '你好，我在听。'
  }
};

describe('LocalTtsProvider 协议与边界测试', () => {
  it('buildInstruction 将统一情绪/方向映射为本地表达指令', () => {
    expect(buildInstruction({ emotion: 'warm', direction: '轻声含笑' }, '自然')).toContain('轻声含笑');
    expect(buildInstruction({ emotion: 'neutral' }, '沉稳')).toContain('沉稳');
  });

  it('把笑声放在标注的位置，保留普通文字、拟声词和字音引用', () => {
    const direction = '句间稍停，最后一句破功笑出来';
    expect(breezeSpeechText('先慢一点。……噗，说完我自己都想笑。', direction)).toBe('先慢一点。……(chuckles)，说完我自己都想笑。');
    expect(breezeSpeechText('我说“噗”这个字。噗通一声。', direction)).toBe('我说“噗”这个字。噗通一声。');
    expect(breezeSpeechText('噗。', '不要笑')).toBe('噗。');
    expect(breezeSpeechText('嗯。[轻笑]再说。')).toBe('嗯。(chuckles)再说。');
  });

  it('奇数网络块边界正确拼接为完整 16-bit PCM 采样；区分 complete / truncated / unconfirmed', async () => {
    const modeRef = { finish: 'eos' as 'eos' | 'frame_limit' | 'none' };
    const spoken: string[] = [];
    const wsSrv = await startWsServer((ws) => {
      ws.send(JSON.stringify({ type: 'ready', sample_rate: 24000 }));
      ws.on('message', (raw) => {
        const msg = JSON.parse(String(raw)) as { type?: string; text?: string };
        if (msg.type === 'end') {
          spoken.push(msg.text!);
          ws.send(JSON.stringify({ type: 'speaking' }));
          // 故意发 3 字节 + 5 字节（奇数边界），总计 8 字节 = 4 个 PCM16 采样
          ws.send(Buffer.from([0x01, 0x02, 0x03]), { binary: true });
          ws.send(Buffer.from([0x04, 0x05, 0x06, 0x07, 0x08]), { binary: true });
          if (modeRef.finish !== 'none') ws.send(JSON.stringify({ type: 'piece_end', finish: modeRef.finish }));
          ws.send(JSON.stringify({ type: 'done' }));
        }
      });
    });

    const provider = new LocalTtsProvider({
      baseUrl: 'http://127.0.0.1:1',
      wsUrl: `ws://127.0.0.1:${wsSrv.port}`,
      modelRevision: '928d97bb',
      serverRevision: 'da4265fc',
      connectTimeoutMs: 2000
    });

    // 1) EOS → complete，且 3+5 字节拼成偶数长度的 8 字节完整采样
    modeRef.finish = 'eos';
    const r1 = await provider.synthesize({ text: '……噗，说完就笑了。', profile: LOCAL_PROFILE, style: { emotion: 'warm', direction: '最后笑出来' }, format: 'pcm' });
    expect(spoken[0]).toBe('……(chuckles)，说完就笑了。');
    const designed = await provider.designVoice({ description: '自然轻笑', sampleText: '你好。[轻笑]明天见。' });
    expect(designed.sampleText).toBe(spoken[1]);
    expect(designed.sampleText).toBe('你好。(chuckles)明天见。');
    expect(r1.completeness).toBe('complete');
    expect(r1.audio).toEqual(Buffer.from([0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08]));

    // 2) frame_limit → truncated（预算截断可辨别，不能报 complete）
    modeRef.finish = 'frame_limit';
    const r2 = await provider.synthesize({ text: '很长', profile: LOCAL_PROFILE, style: { emotion: 'warm' }, format: 'pcm' });
    expect(r2.completeness).toBe('truncated');

    // 3) 无 piece_end 直接 done → unconfirmed（普通 EOF 不能报 complete）
    modeRef.finish = 'none';
    const r3 = await provider.synthesize({ text: '未知', profile: LOCAL_PROFILE, style: { emotion: 'warm' }, format: 'pcm' });
    expect(r3.completeness).toBe('unconfirmed');

    // 4) 请求容器格式（mp3 / wav）→ 封装为标准 RIFF/WAVE，绝不返回裸 PCM
    modeRef.finish = 'eos';
    const rWav = await provider.synthesize({ text: '容器封装', profile: LOCAL_PROFILE, style: { emotion: 'warm' }, format: 'mp3' });
    expect(rWav.format).toBe('wav');
    expect(rWav.completeness).toBe('complete');
    expect(rWav.audio.toString('ascii', 0, 4)).toBe('RIFF');
    expect(rWav.audio.toString('ascii', 8, 12)).toBe('WAVE');
    expect(rWav.audio.subarray(44)).toEqual(Buffer.from([0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08]));
  });

  it('slows the same voice without transposing it and emits PCM before EOS', async () => {
    const rate = 24000;
    const tone = Buffer.alloc(rate * 2);
    for (let i = 0; i < rate; i++) tone.writeInt16LE(Math.round(8000 * Math.sin(2 * Math.PI * 200 * i / rate)), i * 2);
    let voiceId: string | undefined;
    let finish: (() => void) | undefined;
    const wsSrv = await startWsServer(ws => {
      ws.send(JSON.stringify({ type: 'ready', sample_rate: rate }));
      ws.on('message', raw => {
        const msg = JSON.parse(String(raw));
        if (msg.type === 'start') voiceId = msg.voice_id;
        if (msg.type === 'end') {
          for (let i = 0; i < tone.length; i += 1920) ws.send(tone.subarray(i, i + 1920));
          finish = () => {
            ws.send(JSON.stringify({ type: 'piece_end', finish: 'frame_limit' }));
            ws.send(JSON.stringify({ type: 'done' }));
          };
        }
      });
    });
    const provider = new LocalTtsProvider({
      baseUrl: 'http://127.0.0.1:1', wsUrl: `ws://127.0.0.1:${wsSrv.port}`,
      modelRevision: 'test', serverRevision: 'test', connectTimeoutMs: 2000
    });
    const packets: Buffer[] = [];
    let completion: string | undefined;
    for await (const part of provider.synthesizeStream({
      text: '合成测试', profile: { ...LOCAL_PROFILE, defaultSpeed: 0.92 }, style: { emotion: 'warm' }, format: 'pcm'
    })) {
      if (!packets.length) {
        expect(part.audio.length).toBeGreaterThan(0);
        finish!();
      }
      expect(part.sampleRate).toBe(rate);
      packets.push(part.audio);
      completion = part.finish?.completeness;
    }
    const audio = Buffer.concat(packets);
    const seconds = audio.length / (rate * 2);
    let cycles = 0;
    for (let i = 2; i < audio.length; i += 2) {
      if (audio.readInt16LE(i - 2) <= 0 && audio.readInt16LE(i) > 0) cycles++;
    }
    expect(seconds).toBeCloseTo(1 / 0.92, 1);
    expect(Math.abs(cycles / seconds - 200)).toBeLessThan(2);
    expect(voiceId).toBe(LOCAL_PROFILE.voiceId);
    expect(completion).toBe('truncated');
  });

  it.each([1, 0.92])('真取消：%s 倍速发出 cancel 并等待服务端 cancelled 回执后才释放会话', async speed => {
    let sawCancel = false;
    let releasedAt = 0;
    let cancelledSentAt = 0;
    const wsSrv = await startWsServer((ws) => {
      ws.send(JSON.stringify({ type: 'ready', sample_rate: 24000 }));
      ws.on('message', (raw) => {
        const msg = JSON.parse(String(raw)) as { type?: string };
        if (msg.type === 'end') {
          ws.send(Buffer.alloc(4800), { binary: true });
          ws.send(Buffer.alloc(4800), { binary: true });
        } else if (msg.type === 'cancel') {
          sawCancel = true;
          setTimeout(() => {
            cancelledSentAt = Date.now();
            ws.send(JSON.stringify({ type: 'cancelled' }));
            ws.close(1000);
          }, 40);
        }
      });
    });

    const provider = new LocalTtsProvider({
      baseUrl: 'http://127.0.0.1:1',
      wsUrl: `ws://127.0.0.1:${wsSrv.port}`,
      modelRevision: '928d97bb',
      serverRevision: 'da4265fc',
      connectTimeoutMs: 2000,
      cancelTimeoutMs: 1000
    });
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 30);
    await expect(provider.synthesize({ text: '长句子', profile: LOCAL_PROFILE, style: { emotion: 'neutral', speed }, format: 'pcm' }, ac.signal))
      .rejects.toBeInstanceOf(ProviderError);
    releasedAt = Date.now();
    expect(sawCancel).toBe(true);
    expect(cancelledSentAt).toBeGreaterThan(0);
    expect(releasedAt).toBeGreaterThanOrEqual(cancelledSentAt);
  });

  it('缺少本地 voiceId 时明确报 provider_unavailable；HTTP health / encodeVoice / 409 busy 准确映射', async () => {
    let busy = false;
    const httpSrv = await startHttpServer((req, res) => {
      if (req.url === '/health') {
        res.writeHead(200, { 'content-type': 'application/json', 'x-breeze-version': '0.2.0' });
        res.end(JSON.stringify({ status: 'ok', sample_rate: 24000, ws_port: 8794 }));
        return;
      }
      if (req.url === '/v1/voices' && req.method === 'POST') {
        res.writeHead(busy ? 409 : 200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(busy ? { code: 'busy' } : { id: 'lv_001' }));
        return;
      }
      if (req.url?.startsWith('/v1/voices/') && req.method === 'DELETE') {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const provider = new LocalTtsProvider({
      baseUrl: httpSrv.url,
      wsUrl: 'ws://127.0.0.1:1',
      modelRevision: '928d97bb',
      serverRevision: 'da4265fc',
      connectTimeoutMs: 2000
    });

    const h = await provider.health();
    expect(h.ok).toBe(true);
    expect(h.state).toBe('ready');
    expect(h.sampleRate).toBe(24000);

    const enc = await provider.encodeVoice({ audio: Buffer.alloc(4800), sampleRate: 24000, referenceText: '你好' });
    expect(enc.providerVoiceId).toBe('lv_001');

    busy = true;
    await expect(provider.encodeVoice({ audio: Buffer.alloc(4800), sampleRate: 24000, referenceText: '你好' }))
      .rejects.toMatchObject({ code: 'provider_busy' });

    await expect(provider.deleteVoice('lv_001')).resolves.toBeUndefined();

    // 缺少 voiceId 明确失败，不回退到其他 provider
    await expect(
      provider.synthesize({ text: '你好', profile: { ...LOCAL_PROFILE, voiceId: '' }, style: { emotion: 'warm' }, format: 'pcm' })
    ).rejects.toMatchObject({ code: 'provider_unavailable' });
  });
});

// ============================================================================
// 3. EnvironmentObserver：短促事件跨窗口保留与原始时间、污染标注、静音与挂断真取消
// ============================================================================

describe('EnvironmentObserver 窗口覆盖、短事件保留与生命周期', () => {
  it('短促猫叫落在前一个窗口，下一次汇总仍保留其原始发生时间，且持续背景去重', async () => {
    const observed: EnvironmentObservation[] = [];
    let callCount = 0;
    const observer = new EnvironmentObserver({
      callId: 'c_env_1',
      conversationId: 'primary',
      sampleRate: 16000,
      params: { windowS: 1, maxWindowS: 2, ttlS: 60 },
      logger: silentLogger,
      analyze: async ({ meta }) => {
        callCount += 1;
        if (callCount === 1) {
          return {
            analysisId: `an_${meta.windowIndex}`,
            events: [
              { cls: 'traffic_like', startMs: 0, endMs: 1000, duration: 'continuous', uncertainty: 'medium' },
              { cls: 'traffic_like', startMs: 100, endMs: 900, duration: 'continuous', uncertainty: 'medium' },
              { cls: 'meow', startMs: 350, endMs: 650, duration: 'short', uncertainty: 'low' }
            ]
          };
        }
        return {
          analysisId: `an_${meta.windowIndex}`,
          events: [{ cls: 'traffic_like', startMs: 0, endMs: 1000, duration: 'continuous', uncertainty: 'medium' }]
        };
      },
      onObservation: (obs) => observed.push(obs)
    });

    const baseNow = Date.now();
    // 窗口 1（1 秒 = 16000 样本 = 32000 字节）
    observer.onAudio(Buffer.alloc(32000), { fromPos: 0, toPos: 16000 }, baseNow);
    await observer.settled();
    expect(observed).toHaveLength(1);
    expect((await observer.forSpeech(0, 3200))?.events.some(event => event.class === 'meow')).toBe(false);
    expect((await observer.forSpeech(6000, 8000))?.events.some(event => event.class === 'meow')).toBe(true);
    expect(await observer.forSpeech(17000, 18000)).toBeUndefined();
    const firstMeow = observed[0]!.events.find((e) => e.class === 'meow');
    expect(firstMeow).toBeDefined();
    expect(firstMeow!.at).toBe(new Date(baseNow + 350).toISOString()); // 事件发生时间，不是汇总时间
    expect(observed[0]!.events.filter((e) => e.class === 'traffic_like')).toHaveLength(1); // 持续背景去重

    // 窗口 2：没有新的猫叫，但未过期的猫叫摘要应被带入下一次汇总且保持原始发生时间
    observer.onAudio(Buffer.alloc(32000), { fromPos: 16000, toPos: 32000 }, baseNow + 2000);
    await observer.settled();
    expect(observed).toHaveLength(2);
    const carriedMeow = observed[1]!.events.find((e) => e.class === 'meow');
    expect(carriedMeow).toBeDefined();
    expect(carriedMeow!.at).toBe(firstMeow!.at);
  });

  it('正在播放期间提交的窗口如实标注 possibly_contaminated=true；挂断真取消在途分析并丢弃迟到结果', async () => {
    const observed: EnvironmentObservation[] = [];
    let aborted = false;
    let releaseAnalyze!: () => void;
    const gate = new Promise<void>((resolve) => { releaseAnalyze = resolve; });
    let idx = 0;

    const observer = new EnvironmentObserver({
      callId: 'c_env_2',
      conversationId: 'primary',
      sampleRate: 16000,
      params: { windowS: 1, maxWindowS: 2, ttlS: 60 },
      logger: silentLogger,
      analyze: async ({ meta }, signal) => {
        idx += 1;
        signal.addEventListener('abort', () => { aborted = true; }, { once: true });
        if (idx === 2) await gate;
        return { analysisId: `an_${meta.windowIndex}`, events: [] };
      },
      onObservation: (obs) => observed.push(obs)
    });

    const baseNow = Date.now();
    observer.onPlaybackState(true); // 正在播放（尚未结束播放区间）
    observer.onAudio(Buffer.alloc(32000), { fromPos: 0, toPos: 16000 }, baseNow);
    await observer.settled();
    expect(observed).toHaveLength(1);
    expect(observed[0]!.possibly_contaminated).toBe(true);

    // 窗口 2 在途时挂断：signal 真正 abort，且迟到结果不再投递
    observer.onPlaybackState(false);
    observer.onAudio(Buffer.alloc(32000), { fromPos: 16000, toPos: 32000 }, baseNow + 2000);
    observer.shutdown();
    expect(aborted).toBe(true);
    releaseAnalyze();
    await observer.settled();
    expect(observed).toHaveLength(1);
  });
});
