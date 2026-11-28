import { it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LocalObjectStore } from '@siren/storage';
import type { CallTurnAudio } from '@siren/contracts';
import type { CallSession } from '@siren/voice-core';
import { buildTestApp, fastHandoffConfig, waitFor } from './helpers.ts';

/** 只取用户话轮：排除接通开场话轮（trigger-*，没有用户原话） */
const userTurns = (turns: CallTurnAudio[]): CallTurnAudio[] => turns.filter((turn) => !turn.turn_id.startsWith('trigger-'));

for (const outcome of ['complete', 'partial', 'empty'] as const) it(`通话媒体收尾：${outcome}，结束会话后仍等待实际保存`, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'siren-audio-finalized-'));
  let release!: () => void;
  const saving = new Promise<void>(resolve => { release = resolve; });
  let archiveStarted = false;
  let binaryCount = 0;
  const frames: Array<Record<string, unknown>> = [];
  let session: CallSession | null = null;
  const siren = await buildTestApp(fastHandoffConfig(), providers => {
    const store = new LocalObjectStore({ rootDir: root, publicBaseUrl: 'http://127.0.0.1:9', signingSecret: 'synthetic-only' });
    const put = store.put.bind(store);
    store.put = async (key, bytes, contentType) => {
      if (key.endsWith('/reply.wav')) {
        archiveStarted = true;
        await saving;
      }
      return put(key, bytes, contentType);
    };
    providers.store = store;
    // 开场机会话轮不产生正文：本测试只关注用户话轮的回复留档
    providers.core = { async *streamReply(input: { trigger?: unknown }) { if (input.trigger) return; yield { text: '合成测试回复。' }; }, async cancel() {} };
    providers.realtimeTts = {
      async synthesize() { throw new Error('unexpected batch synthesis'); },
      async *synthesizeStream(_request, signal) {
        if (outcome === 'empty') return;
        // 正常结束带完成证据（真实 provider 都会给）；没有证据的 EOF 按 unconfirmed 留档为 partial
        yield { audio: Buffer.alloc(960, 3), sampleRate: 24000, ...(outcome === 'complete' ? { finish: { completeness: 'complete' as const } } : {}) };
        if (outcome === 'partial') {
          await new Promise<void>(resolve => {
            if (signal?.aborted) resolve();
            else signal?.addEventListener('abort', () => resolve(), { once: true });
          });
          signal?.throwIfAborted();
        }
      },
    };
  });
  try {
    const created = await siren.app.inject({ method: 'POST', url: '/v1/calls', payload: { conversation_id: 'primary' } });
    expect(created.statusCode).toBe(201);
    const { call_id: callId, token } = created.json<{ call_id: string; token: string }>();
    const reservation = siren.callCenter.verifyToken(callId, token);
    expect(reservation).not.toBeNull();
    session = siren.callCenter.createSession({
      callId, reservation: reservation!,
      send(data, binary) { if (binary) binaryCount++; else frames.push(JSON.parse(data)); },
      bufferedAmount: () => 0, close: () => undefined,
    });
    expect(session).not.toBeNull();
    // 协议 v3 握手 + 一个用户回合（说话 → 停顿 → 服务端交棒）
    session!.handleMessage({ t: 'ready', protocol: 3, capabilities: { continuous_capture: true, playback_cursor: true } });
    session!.handleMessage({ t: 'capture', event: 'started', capture_id: 'cap_final' });
    session!.handleMessage({ t: 'media_ready', capture_id: 'cap_final', output: 'ready' });
    session!.handleMessage({ t: 'input_start', input_id: 'in_1', onset_pos: 0 });
    for (let i = 0; i < 45; i++) { session!.handleBinary(Buffer.alloc(640, 1)); await new Promise<void>((resolve) => setImmediate(resolve)); }
    session!.handleMessage({ t: 'voice', input_id: 'in_1', voiced: false, pos: 45 * 320 });
    for (let i = 0; i < 70; i++) { session!.handleBinary(Buffer.alloc(640)); await new Promise<void>((resolve) => setImmediate(resolve)); }
    session!.handleMessage({ t: 'voice', input_id: 'in_1', voiced: false, pos: 45 * 320 });

    if (outcome === 'partial') await waitFor(() => binaryCount > 0);
    else if (outcome === 'complete') await waitFor(() => archiveStarted);
    else await waitFor(() => frames.some(frame => frame.t === 'metrics'));
    session!.destroy('client_closed');
    expect(siren.callCenter.describeCall(callId)?.session_active).toBe(false);
    expect(siren.callCenter.describeCall(callId)?.db_status).toBe('ended');

    if (outcome !== 'empty') {
      await waitFor(() => archiveStarted);
      const pending = await siren.app.inject({ method: 'GET', url: '/v1/calls/' + callId + '/turn-audio' });
      expect(pending.json<{ audio_finalized: boolean }>().audio_finalized).toBe(false);
      expect(userTurns(pending.json<{ turns: CallTurnAudio[] }>().turns)[0]!.reply_audio).toBeNull();
    }
    release();
    await session!.settled();
    const finished = await siren.app.inject({ method: 'GET', url: '/v1/calls/' + callId + '/turn-audio' });
    const snapshot = finished.json<{ audio_finalized: boolean; turns: CallTurnAudio[] }>();
    expect(snapshot.audio_finalized).toBe(true);
    // 清单里还有接通开场话轮（trigger-*，没有用户原话）；这里核对的是用户话轮的音频收尾
    const turns = userTurns(snapshot.turns);
    expect(turns).toHaveLength(1);
    if (outcome === 'empty') {
      expect(turns[0]!.reply_audio).toBeNull();
    } else {
      expect(turns[0]!.reply_audio!.completeness).toBe(outcome);
      const audio = await siren.app.inject({ method: 'GET', url: '/v1/voice-assets/' + turns[0]!.reply_audio!.asset_id + '/audio' });
      expect(audio.statusCode).toBe(200);
      expect(audio.rawPayload.subarray(0, 4).toString()).toBe('RIFF');
    }
  } finally {
    release();
    session?.destroy('test_cleanup');
    await siren.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
