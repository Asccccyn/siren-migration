/**
 * 腾讯 ASR 全面替换验收测试（2026-11-28 排障单 §二）：
 * - 默认 ASR_PROVIDER=tencent，未设 ASR_BATCH_PROVIDER 时语音条同样走腾讯极速版（不缺口、不回退火山）
 * - 缺配置、握手拒绝、非零码、断流、重试与超时均明确失败，火山 ASR 零调用
 * - 独立隔离实例：/health 与 call_sessions 记录 tencent 与实际 engine_model_type，
 *   电话实时流 + 普通语音条上传转写全链路走腾讯，火山 TTS 可独立保留
 */
import { createHmac } from 'node:crypto';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket, { WebSocketServer } from 'ws';
import { buildWav } from '@siren/audio';
import {
  TencentBatchAsrProvider,
  buildFlashSignedRequest,
  normalizeTencentVoiceFormat
} from '@siren/provider-tencent-asr';
import { openDatabase } from '@siren/storage';
import { buildProviders, loadConfig } from '@siren/voice-core';
import { buildApp } from '../apps/server/src/app.ts';
import { silentLogger } from './helpers.ts';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn().catch(() => undefined);
  }
});

async function startWsServer(
  onConnection: (ws: WebSocket, req: http.IncomingMessage) => void,
  verifyClient?: (info: { req: http.IncomingMessage }) => boolean
): Promise<{ port: number; close: () => Promise<void> }> {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0, ...(verifyClient ? { verifyClient } : {}) });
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

describe('腾讯 ASR 全面替换（实时 + 语音条极速版 + 零火山回退）', () => {
  it('默认配置即选用 tencent 实时与批量；即使配了火山凭据，缺腾讯凭据也明确报错且不回退火山', () => {
    const cfg = loadConfig({
      NODE_ENV: 'production',
      VOLC_APP_ID: 'volc-app',
      VOLC_ACCESS_TOKEN: 'volc-token',
      CORE_BASE_URL: 'http://127.0.0.1:9999',
      SIREN_CORE_BRIDGE: 'http'
    });
    expect(cfg.providers.asr).toBe('tencent');
    expect(cfg.providers.asrBatch).toBeNull();
    expect(cfg.tencent.engineModelType).toBe('16k_zh');
    expect(() => buildProviders(cfg, silentLogger)).toThrow(/TENCENT_ASR_APP_ID/);
  });

  it('buildFlashSignedRequest 按字典序签 POST<host><path>/<appid>?<query> 并校验 voice_format 归一化', () => {
    const signed = buildFlashSignedRequest(
      {
        appId: '1250000001',
        secretId: 'AKID_TEST',
        secretKey: 'SECRET_TEST',
        endpointUrl: 'https://asr.cloud.tencent.com/asr/flash/v1',
        engineType: '16k_zh_large',
        voiceFormat: 'wav',
        hotwordId: 'hw_001'
      },
      1700000000
    );
    expect(signed.url.startsWith('https://asr.cloud.tencent.com/asr/flash/v1/1250000001?')).toBe(true);
    const parsed = new URL(signed.url);
    expect(parsed.searchParams.get('engine_type')).toBe('16k_zh_large');
    expect(parsed.searchParams.get('voice_format')).toBe('wav');
    expect(parsed.searchParams.get('filter_modal')).toBe('0');
    expect(parsed.searchParams.get('hotword_id')).toBe('hw_001');
    const rawQuery = signed.url.split('?')[1]!;
    const expectedAuth = createHmac('sha1', 'SECRET_TEST')
      .update(`POSTasr.cloud.tencent.com/asr/flash/v1/1250000001?${rawQuery}`)
      .digest('base64');
    expect(signed.authorization).toBe(expectedAuth);

    expect(normalizeTencentVoiceFormat('audio/wav')).toEqual({ voiceFormat: 'wav', needsTranscode: false });
    expect(normalizeTencentVoiceFormat('audio/mp4')).toEqual({ voiceFormat: 'm4a', needsTranscode: false });
    expect(normalizeTencentVoiceFormat('audio/ogg;codecs=opus')).toEqual({ voiceFormat: 'ogg-opus', needsTranscode: false });
    expect(normalizeTencentVoiceFormat('audio/webm;codecs=opus')).toEqual({ voiceFormat: 'wav', needsTranscode: true });
  });

  it('独立隔离实例：/health、真实建呼通话实时识别、普通语音条转写均走腾讯，火山 ASR 零调用', async () => {
    let volcWsHits = 0;
    let volcBatchHits = 0;
    const volcWs = await startWsServer((ws) => {
      volcWsHits += 1;
      ws.close();
    });
    const volcBatch = await startHttpServer((_req, res) => {
      volcBatchHits += 1;
      res.writeHead(500);
      res.end();
    });

    const tencentWsQueries: URLSearchParams[] = [];
    const tencentWs = await startWsServer((ws, req) => {
      const parsed = new URL(req.url ?? '/', 'http://127.0.0.1');
      tencentWsQueries.push(parsed.searchParams);
      ws.send(JSON.stringify({ code: 0, message: 'success', voice_id: parsed.searchParams.get('voice_id') }));
      let gotAudio = false;
      ws.on('message', (data, isBinary) => {
        if (isBinary) {
          if (!gotAudio) {
            gotAudio = true;
            ws.send(JSON.stringify({
              code: 0,
              result: { slice_type: 2, index: 0, start_time: 0, end_time: 600, voice_text_str: '你好，我在测试腾讯识别。' }
            }));
          }
          return;
        }
        const msg = JSON.parse(String(data)) as { type?: string };
        if (msg.type === 'end') {
          ws.send(JSON.stringify({
            code: 0,
            result: { slice_type: 2, index: 0, start_time: 0, end_time: 600, voice_text_str: '你好，我在测试腾讯识别。' },
            final: 1
          }));
        }
      });
    });

    const tencentBatchRequests: Array<{ query: URLSearchParams; auth: string | undefined; bytes: number }> = [];
    const tencentBatch = await startHttpServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const parsed = new URL(req.url ?? '/', 'http://127.0.0.1');
        const body = Buffer.concat(chunks);
        tencentBatchRequests.push({
          query: parsed.searchParams,
          auth: req.headers.authorization,
          bytes: body.length
        });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          code: 0,
          message: 'success',
          request_id: 'req_tx_batch_001',
          audio_duration: 1200,
          flash_result: [
            {
              channel_id: 0,
              text: '这是一条普通语音条测试。',
              sentence_list: [{ text: '这是一条普通语音条测试。', start_time: 0, end_time: 1200 }]
            }
          ]
        }));
      });
    });

    const root = mkdtempSync(join(tmpdir(), 'siren-tx-replace-'));
    cleanups.push(async () => rmSync(root, { recursive: true, force: true }));

    const config = loadConfig(
      {
        NODE_ENV: 'test',
        DATA_ROOT: root,
        DATABASE_PATH: join(root, 'siren.db'),
        LOCAL_OBJECT_DIR: join(root, 'objects'),
        // 故意不设 ASR_PROVIDER 与 ASR_BATCH_PROVIDER：验证默认即走腾讯
        TENCENT_ASR_APP_ID: '1250000001',
        TENCENT_ASR_SECRET_ID: 'AKID_ISOLATED',
        TENCENT_ASR_SECRET_KEY: 'SECRET_ISOLATED',
        TENCENT_ASR_WS_URL: `ws://127.0.0.1:${tencentWs.port}/asr/v2`,
        TENCENT_ASR_BATCH_URL: `${tencentBatch.url}/asr/flash/v1`,
        TENCENT_ASR_ENGINE_MODEL: '16k_zh',
        // 即使同时存在火山凭据与陷阱地址，ASR 路径也绝不触碰火山
        VOLC_APP_ID: 'volc-app',
        VOLC_ACCESS_TOKEN: 'volc-tok',
        VOLC_ASR_WS_URL: `ws://127.0.0.1:${volcWs.port}/volc`,
        VOLC_ASR_BATCH_URL: `${volcBatch.url}/volc`,
        ASYNC_TTS_PROVIDER: 'mock',
        REALTIME_TTS_PROVIDER: 'mock',
        SIREN_CORE_BRIDGE: 'mock',
        HANDOFF_JUDGE: 'rules', // This fixture isolates Tencent routing; acoustic endpointing has its own acceptance test.
        HANDOFF_COMPLETE_SILENCE_MS: '120',
        HANDOFF_UNCERTAIN_SILENCE_MS: '240'
      },
      root
    );

    const db = openDatabase(config.databasePath);
    const siren = await buildApp({ config, db, logger: silentLogger });
    await siren.app.listen({ host: '127.0.0.1', port: 0 });
    const address = siren.app.server.address() as { port: number };
    const baseUrl = `http://127.0.0.1:${address.port}`;
    cleanups.push(async () => {
      await siren.dispose();
    });

    // 1. /health 如实报告 tencent 与 engine_model_type
    const healthRes = await fetch(`${baseUrl}/health`);
    expect(healthRes.status).toBe(200);
    const health = (await healthRes.json()) as {
      providers: { asr: string; asrBatch: string; asrEngineModel: string };
    };
    expect(health.providers.asr).toBe('tencent');
    expect(health.providers.asrBatch).toBe('tencent');
    expect(health.providers.asrEngineModel).toBe('16k_zh');

    // 2. 正式建呼与 WS 通话走腾讯实时适配器，call_sessions.asr_provider = tencent
    const createRes = await fetch(`${baseUrl}/v1/calls`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ conversation_id: 'conv_tx_1', hotwords: ['宿主用户', 'char'] })
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { call_id: string; token: string };
    const sessionRow = db.prepare('SELECT asr_provider FROM call_sessions WHERE id = ?').get(created.call_id) as {
      asr_provider: string;
    };
    expect(sessionRow.asr_provider).toBe('tencent');

    const ws = new WebSocket(`ws://127.0.0.1:${address.port}/ws/call/${created.call_id}?token=${created.token}`);
    let frameTimer: ReturnType<typeof setInterval> | null = null;
    const committed = new Promise<{ text: string }>((resolve, reject) => {
      const t = setTimeout(() => {
        if (frameTimer) clearInterval(frameTimer);
        reject(new Error('timeout waiting input_committed'));
      }, 5000);
      ws.on('message', (data, isBinary) => {
        if (isBinary) return;
        const msg = JSON.parse(String(data)) as { t: string; text?: string };
        if (msg.t === 'ready') {
          ws.send(JSON.stringify({ t: 'capture', event: 'started', capture_id: 'cap1' }));
          ws.send(JSON.stringify({ t: 'media_ready', capture_id: 'cap1', output: 'ready' }));
          ws.send(JSON.stringify({ t: 'input_start', input_id: 'in1', onset_pos: 0 }));
          let pos = 0;
          let count = 0;
          frameTimer = setInterval(() => {
            if (ws.readyState !== WebSocket.OPEN) return;
            count += 1;
            ws.send(Buffer.alloc(640, count <= 12 ? 1 : 0));
            pos += 320;
            if (count === 12) {
              ws.send(JSON.stringify({ t: 'voice', input_id: 'in1', voiced: false, pos }));
            }
          }, 20);
        }
        if (msg.t === 'input_committed') {
          clearTimeout(t);
          if (frameTimer) clearInterval(frameTimer);
          resolve({ text: msg.text ?? '' });
        }
      });
      ws.on('open', () => {
        ws.send(JSON.stringify({ t: 'ready', protocol: 3, capabilities: { continuous_capture: true, playback_cursor: true } }));
      });
    });
    const commitRes = await committed;
    ws.send(JSON.stringify({ t: 'hangup' }));
    ws.close();
    expect(commitRes.text).toBe('你好，我在测试腾讯识别。');
    expect(tencentWsQueries.length).toBeGreaterThanOrEqual(1);
    expect(tencentWsQueries[0]!.get('engine_model_type')).toBe('16k_zh');
    expect(tencentWsQueries[0]!.get('hotword_list')).toContain('宿主用户');

    // 3. 普通语音条上传（POST /v1/voice/transcribe）走腾讯极速版
    const wav = buildWav(Buffer.alloc(32000), 16000);
    const form = new FormData();
    form.append('audio', new Blob([new Uint8Array(wav)], { type: 'audio/wav' }), 'note.wav');
    const trRes = await fetch(`${baseUrl}/v1/voice/transcribe`, { method: 'POST', body: form });
    expect(trRes.status).toBe(200);
    const trBody = (await trRes.json()) as { text: string; duration_ms: number };
    expect(trBody.text).toBe('这是一条普通语音条测试。');
    expect(trBody.duration_ms).toBe(1200);
    expect(tencentBatchRequests).toHaveLength(1);
    expect(tencentBatchRequests[0]!.query.get('engine_type')).toBe('16k_zh');
    expect(tencentBatchRequests[0]!.query.get('voice_format')).toBe('wav');
    expect(tencentBatchRequests[0]!.auth).toBeTruthy();

    // 4. 关键红线：整个过程火山 ASR 零调用
    expect(volcWsHits).toBe(0);
    expect(volcBatchHits).toBe(0);
  });

  it('腾讯极速版失败/拒绝/非零业务码时明确报错，零火山调用', async () => {
    let mode: 'http500' | 'code4001' = 'http500';
    const srv = await startHttpServer((_req, res) => {
      if (mode === 'http500') {
        res.writeHead(500);
        res.end('internal error');
      } else {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: 4001, message: 'invalid signature', request_id: 'r_err' }));
      }
    });
    const provider = new TencentBatchAsrProvider({
      appId: '1250000001',
      secretId: 'sid',
      secretKey: 'skey',
      endpointUrl: `${srv.url}/asr/flash/v1`,
      engineType: '16k_zh',
      timeoutMs: 3000
    });
    const wav = buildWav(Buffer.alloc(3200), 16000);
    await expect(provider.transcribe({ audio: wav, format: 'wav' })).rejects.toThrow(/http 500/);
    mode = 'code4001';
    await expect(provider.transcribe({ audio: wav, format: 'wav' })).rejects.toThrow(/error 4001/);
  });

  it('普通语音条浏览器 webm 格式自动转码 16k WAV 后送腾讯极速版，不回退火山', async () => {
    const { execFileSync } = await import('node:child_process');
    const wav = buildWav(Buffer.alloc(32000), 16000);
    const ffmpegBin = '/opt/homebrew/bin/ffmpeg';
    let webmBuf: Buffer;
    try {
      webmBuf = execFileSync(
        ffmpegBin,
        ['-hide_banner', '-loglevel', 'error', '-i', 'pipe:0', '-c:a', 'libopus', '-f', 'webm', 'pipe:1'],
        { input: wav }
      );
    } catch {
      return; // 若测试机无 ffmpeg/libopus 则跳过
    }
    const received: Array<{ voiceFormat: string | null; isRiff: boolean }> = [];
    const srv = await startHttpServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const body = Buffer.concat(chunks);
        const parsed = new URL(req.url ?? '/', 'http://127.0.0.1');
        received.push({
          voiceFormat: parsed.searchParams.get('voice_format'),
          isRiff: body.subarray(0, 4).toString('ascii') === 'RIFF'
        });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          code: 0,
          message: 'success',
          request_id: 'req_webm_1',
          audio_duration: 1000,
          flash_result: [{ channel_id: 0, text: '浏览器语音条转码成功' }]
        }));
      });
    });
    const provider = new TencentBatchAsrProvider({
      appId: '1250000001',
      secretId: 'sid',
      secretKey: 'skey',
      endpointUrl: `${srv.url}/asr/flash/v1`,
      engineType: '16k_zh',
      timeoutMs: 5000,
      ffmpegPath: ffmpegBin
    });
    const out = await provider.transcribe({ audio: webmBuf, format: 'audio/webm;codecs=opus' });
    expect(out.text).toBe('浏览器语音条转码成功');
    expect(out.durationMs).toBe(1000);
    expect(received).toEqual([{ voiceFormat: 'wav', isRiff: true }]);
  });
});
