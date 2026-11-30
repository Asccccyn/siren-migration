// 语音升级（2026-11-27，协议 v3，交接单 §4.0 #5）：
// 确定性协议与单元验证：TencentStreamAsrProvider（含签名）、LocalTtsProvider（含半采样拼接/完整度/真取消）、
// EnvironmentObserver（连续窗口、短促事件保留与原始发生时间、自身播放污染、静音与挂断真取消）。
import { createHmac } from 'node:crypto';
import http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocketServer } from 'ws';
import { ProviderError, type EnvironmentObservation, type VoiceProfile } from '@siren/contracts';
import { LocalTtsProvider, breezeSpeechText, buildInstruction } from '@siren/provider-local-tts';
import { TencentStreamAsrProvider, buildHotwordList, buildSignedUrl } from '@siren/provider-tencent-asr';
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
// 1. Tencent ASR: 确定性签名、热词与协议流测试（执行稿 §6.8）
// ============================================================================

describe('TencentStreamAsrProvider 确定性签名与协议流', () => {
  it('buildHotwordList 按权重范围 1–11 裁剪并过滤非法词', () => {
    expect(buildHotwordList(['宿主用户', ' char ', '含|分隔,词', 'a'.repeat(31), 'bad\x01char'], 99)).toBe('宿主用户|11,char|11,含分隔词|11');
    expect(buildHotwordList(['短词'], 0)).toBe('短词|1');
    expect(buildHotwordList([])).toBeUndefined();
  });

  it('buildSignedUrl 严格按参数字典序计算 HMAC-SHA1 并 urlencode 签名', () => {
    const url = buildSignedUrl(
      {
        appId: '1250000001',
        secretId: 'AKIDtest123',
        secretKey: 'SECRETKEYtest456',
        endpoint: 'asr.cloud.tencent.com/asr/v2',
        engineModelType: '16k_zh',
        ttlS: 3600,
        hotwords: ['宿主用户', 'char'],
        hotwordWeight: 6
      },
      'voice123456',
      1700000000
    );
    expect(url.startsWith('wss://asr.cloud.tencent.com/asr/v2/1250000001?')).toBe(true);
    const parsed = new URL(url);
    expect(parsed.searchParams.get('filter_modal')).toBe('0'); // 保留语气词
    expect(parsed.searchParams.get('needvad')).toBe('1');
    expect(parsed.searchParams.get('voice_format')).toBe('1');
    expect(parsed.searchParams.get('hotword_list')).toBe('宿主用户|6,char|6');
    expect(parsed.searchParams.get('timestamp')).toBe('1700000000');
    expect(parsed.searchParams.get('expired')).toBe('1700003600');

    // C02：按腾讯官方 SDK（format_sign_string/sign）独立验签——签名原文使用未 URL 编码的字典序参数，URL 查询串单独编码
    const parsedEntries = [...parsed.searchParams.entries()]
      .filter(([k]) => k !== 'signature')
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    const rawSignQuery = parsedEntries.map(([k, v]) => `${k}=${v}`).join('&');
    const expectedSig = createHmac('sha1', 'SECRETKEYtest456')
      .update(`asr.cloud.tencent.com/asr/v2/1250000001?${rawSignQuery}`)
      .digest('base64');
    expect(parsed.searchParams.get('signature')).toBe(expectedSig);
  });

  it('流式协议：按 6400 字节分包、按 index 替换分句、end 发终结帧并等 final=1', async () => {
    const receivedBinary: number[] = [];
    let sawEndFrame = false;
    const srv = await startWsServer((ws) => {
      ws.send(JSON.stringify({ code: 0, message: 'success', voice_id: 'v1' }));
      ws.on('message', (data, isBinary) => {
        if (isBinary) {
          receivedBinary.push((data as Buffer).length);
          if (receivedBinary.length === 1) {
            ws.send(JSON.stringify({ code: 0, result: { slice_type: 1, index: 0, start_time: 0, end_time: 400, voice_text_str: '我刚' } }));
            ws.send(JSON.stringify({ code: 0, result: { slice_type: 2, index: 0, start_time: 0, end_time: 800, voice_text_str: '我刚才说' } }));
            ws.send(JSON.stringify({ code: 0, result: { slice_type: 1, index: 1, start_time: 900, end_time: 1200, voice_text_str: '对对' } }));
          }
          return;
        }
        const msg = JSON.parse(String(data)) as { type?: string };
        if (msg.type === 'end') {
          sawEndFrame = true;
          ws.send(JSON.stringify({ code: 0, result: { slice_type: 2, index: 1, start_time: 900, end_time: 1400, voice_text_str: '对对对' }, final: 1 }));
        }
      });
    });

    const updates: string[] = [];
    const provider = new TencentStreamAsrProvider({
      appId: '1250',
      secretId: 'sid',
      secretKey: 'skey',
      endpoint: `ws://127.0.0.1:${srv.port}/asr/v2`,
      engineModelType: '16k_zh',
      connectTimeoutMs: 2000
    });
    const stream = await provider.createStream({ hotwords: ['宿主用户'] }, {
      onResult: (update) => updates.push(update.text)
    });
    // 喂 7000 字节（应拆成 1 包 6400B + 余下 600B 在 end() 时 flush）
    stream.feed(Buffer.alloc(7000, 1));
    await new Promise((r) => setTimeout(r, 40));
    const finalResult = await stream.end();
    expect(receivedBinary).toEqual([6400, 600]);
    expect(sawEndFrame).toBe(true);
    expect(updates).toEqual(['我刚', '我刚才说', '我刚才说对对', '我刚才说对对对']);
    expect(finalResult.finality).toBe('final');
    expect(finalResult.text).toBe('我刚才说对对对');
    expect(finalResult.segments.map((s) => s.key)).toEqual(['slice_0', 'slice_1']);
  });
});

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
  });

  it('真取消：abort 发出 cancel 并等待服务端 cancelled 回执后才释放会话', async () => {
    let sawCancel = false;
    let releasedAt = 0;
    let cancelledSentAt = 0;
    const wsSrv = await startWsServer((ws) => {
      ws.send(JSON.stringify({ type: 'ready', sample_rate: 24000 }));
      ws.on('message', (raw) => {
        const msg = JSON.parse(String(raw)) as { type?: string };
        if (msg.type === 'end') {
          ws.send(Buffer.alloc(480), { binary: true });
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
    await expect(provider.synthesize({ text: '长句子', profile: LOCAL_PROFILE, style: { emotion: 'neutral' }, format: 'pcm' }, ac.signal))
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
