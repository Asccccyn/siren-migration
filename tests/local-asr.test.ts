import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { WebSocketServer } from 'ws';
import { buildWav } from '@siren/audio';
import { buildProviders, loadConfig } from '@siren/voice-core';

describe('Siren 本地 Qwen3-ASR', () => {
  it('默认两路共用本机识别，后文替换同一条草稿，手动录音走文件转写', async () => {
    const wav = buildWav(Buffer.alloc(3200, 1), 16000);
    const inputs: Buffer[] = [];
    const server = createServer(async (req, res) => {
      const parts: Buffer[] = [];
      for await (const part of req) parts.push(part as Buffer);
      inputs.push(Buffer.concat(parts));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ text: '文件终稿', duration_ms: 100 }));
    });
    const wss = new WebSocketServer({ server, path: '/stream' });
    let start: unknown;
    wss.on('connection', ws => {
      ws.once('message', bytes => {
        start = JSON.parse(bytes.toString());
        ws.send(JSON.stringify({ type: 'ready', model: 'Qwen3-ASR-1.7B' }));
        ws.on('message', (frame, binary) => {
          if (binary) {
            ws.send(JSON.stringify({ type: 'partial', text: '去刺' }));
            ws.send(JSON.stringify({ type: 'partial', text: '去吃麦当劳' }));
          } else if (JSON.parse(frame.toString()).type === 'end') {
            ws.send(JSON.stringify({ type: 'final', text: '去吃麦当劳。' }));
          }
        });
      });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const config = loadConfig({
      NODE_ENV: 'test', LOCAL_ASR_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      ASYNC_TTS_PROVIDER: 'mock', REALTIME_TTS_PROVIDER: 'mock', SIREN_CORE_BRIDGE: 'mock'
    });
    const providers = buildProviders(config);
    try {
      expect(providers.active).toMatchObject({ asr: 'local', asrBatch: 'local', asrEngineModel: 'Qwen3-ASR-1.7B' });
      const snapshots: unknown[] = [];
      const stream = await providers.realtimeAsr.createStream({ hotwords: ['麦当劳'] }, {
        onResult: update => snapshots.push(update.segments)
      });
      stream.feed(wav.subarray(44));
      const final = await stream.end();
      expect(start).toEqual({ language: 'zh-CN', hotwords: ['麦当劳'] });
      expect(snapshots).toEqual([
        [{ key: 'utterance', text: '去刺', definite: false }],
        [{ key: 'utterance', text: '去吃麦当劳', definite: false }],
        [{ key: 'utterance', text: '去吃麦当劳。', definite: true }]
      ]);
      expect(final).toMatchObject({ finality: 'final', text: '去吃麦当劳。', durationMs: 100 });
      const file = await providers.asrBatch.transcribe({ audio: wav, format: 'wav', language: 'zh-CN' });
      expect(file).toMatchObject({ finality: 'final', text: '文件终稿', durationMs: 100 });
      expect(inputs).toHaveLength(1);
      expect(inputs[0].toString('ascii', 0, 4)).toBe('RIFF');
    } finally {
      providers.dispose?.();
      for (const ws of wss.clients) ws.terminate();
      await new Promise<void>(resolve => wss.close(() => resolve()));
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
});
