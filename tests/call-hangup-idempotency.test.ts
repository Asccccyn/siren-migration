/**
 * 重复挂断的幂等回答由 call_sessions 的持久终态承担；进程内只保留活动会话和仍在收尾
 * （落盘/合成退出未完成）的会话。此前 CallCenter 另用一个只增不减的"已结束通话"集合回答
 * 重复挂断——通话结束后从不回收，进程生命周期内随通话数线性增长。
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';
import { describe, expect, it } from 'vitest';
import { CallSessionsRepository, CallTurnsRepository, openDatabase } from '@siren/storage';
import { buildMemoryProviders, CallCenter, FillerManager, type ProviderBundle } from '@siren/voice-core';
import { buildApp } from '../apps/server/src/app.ts';
import { fastHandoffConfig, silentLogger, testConfig, testProfiles, waitFor } from './helpers.ts';

/** 与 buildTestApp 同一套内存化装配，另暴露数据库：直接核对持久终态（call_sessions / call_events） */
async function buildAppWithDb(extraEnv: Record<string, string> = {}, customizeProviders?: (providers: ProviderBundle) => void) {
  const root = await mkdtemp(join(tmpdir(), 'siren-hangup-'));
  const db = openDatabase(':memory:');
  const providers = buildMemoryProviders();
  customizeProviders?.(providers);
  const siren = await buildApp({
    config: testConfig({ ...extraEnv, DATA_ROOT: root }),
    logger: silentLogger,
    db,
    providers,
    profiles: testProfiles(),
    fillers: new FillerManager(join(root, 'fillers'), false, silentLogger)
  });
  return {
    siren,
    db,
    dispose: async () => {
      await siren.dispose();
      await rm(root, { recursive: true, force: true });
    }
  };
}

/** CallCenter 及其 token 表上全部 Set/Map 索引的条目总数（活动会话、收尾中的会话、token，以及任何别的
 *  按通话累积的索引）。通话全部结束并收尾后必须为 0——只增不减的索引会在这里留下计数。 */
function retainedEntries(center: CallCenter): number {
  const sizes = (holder: object): number =>
    Object.values(holder).reduce((sum, value) => sum + (value instanceof Set || value instanceof Map ? value.size : 0), 0);
  return sizes(center) + sizes((center as unknown as { tokens: object }).tokens);
}

describe('重复挂断幂等：由持久终态回答，进程内不留已收口通话', () => {
  it('顺序真实通话（HTTP 挂断 / 客户端断开交替）全部结束后内存索引归零；此后逐通重复挂断仍是 ended 且不再产生事件，未知 id 仍 404', async () => {
    const { siren, db, dispose } = await buildAppWithDb();
    await siren.app.listen({ host: '127.0.0.1', port: 0 });
    const port = (siren.app.server!.address() as { port: number }).port;
    const base = `http://127.0.0.1:${port}`;
    const sockets: WebSocket[] = [];
    try {
      const callIds: string[] = [];
      for (let i = 0; i < 12; i++) {
        const created = await fetch(`${base}/v1/calls`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ conversation_id: `conv-hangup-${i}` })
        });
        expect(created.status).toBe(201);
        const { call_id: callId, token } = (await created.json()) as { call_id: string; token: string };
        const socket = new WebSocket(`ws://127.0.0.1:${port}/ws/call/${callId}?token=${token}`);
        socket.on('error', () => undefined);
        const states: string[] = [];
        socket.on('message', (data, isBinary) => {
          if (!isBinary) states.push(String((JSON.parse(String(data)) as { state?: string }).state));
        });
        sockets.push(socket);
        await new Promise<void>((resolve) => socket.once('open', resolve));
        socket.send(JSON.stringify({ t: 'ready', protocol: 3, capabilities: { continuous_capture: true, playback_cursor: true } }));
        socket.send(JSON.stringify({ t: 'capture', event: 'started', capture_id: `cap-${i}` }));
        socket.send(JSON.stringify({ t: 'media_ready', capture_id: `cap-${i}`, output: 'ready' }));
        await waitFor(() => states.includes('active'));
        if (i % 2 === 0) {
          const hangup = await fetch(`${base}/v1/calls/${callId}/hangup`, { method: 'POST' });
          expect(hangup.status).toBe(200);
        } else {
          socket.terminate(); // 客户端直接断开（没有 close 帧）
        }
        await waitFor(() => siren.callCenter.activeCount === 0);
        callIds.push(callId);
      }
      // 每通的收尾工作（落盘/合成退出）真正结束：这是公开的"已收口"事实
      for (const callId of callIds) await waitFor(() => siren.callCenter.describeCall(callId)!.audio_finalized);
      expect(retainedEntries(siren.callCenter)).toBe(0);

      for (const callId of callIds) {
        const again = await fetch(`${base}/v1/calls/${callId}/hangup`, { method: 'POST' });
        expect(again.status).toBe(200);
        expect(await again.json()).toEqual({ call_id: callId, state: 'ended', reason: 'user_hangup' });
        expect(siren.callCenter.hangup(callId)).toBe('ended');
        const facts = (await (await fetch(`${base}/v1/calls/${callId}`)).json()) as Record<string, unknown>;
        expect(facts).toMatchObject({ db_status: 'ended', session_active: false, audio_finalized: true });
      }
      expect(retainedEntries(siren.callCenter)).toBe(0);
      // 每通只留一条 ended 事件：重复挂断不再产生
      const ended = db.prepare("SELECT call_id, count(*) AS n FROM call_events WHERE type = 'ended' GROUP BY call_id").all() as Array<{ call_id: string; n: number }>;
      expect(ended).toHaveLength(12);
      expect(ended.every((row) => row.n === 1)).toBe(true);

      // 从未存在的 id：仍如实 404 / not_found（"未知"不变成"已结束"）
      const unknown = await fetch(`${base}/v1/calls/no-such-call/hangup`, { method: 'POST' });
      expect(unknown.status).toBe(404);
      expect(await unknown.json()).toEqual({ error: 'call_not_found' });
      expect(siren.callCenter.hangup('no-such-call')).toBe('not_found');
    } finally {
      for (const socket of sockets) socket.terminate();
      await dispose();
    }
  });

  it('收尾中（音频仍在落盘）：会话离开内存表时持久行已是终态，重复挂断为 ended；收尾完成后内存不保留；新进程对上一进程的通话同样回答 ended', async () => {
    let release!: () => void;
    const saving = new Promise<void>((resolve) => {
      release = resolve;
    });
    let archiveStarted = false;
    const { siren, db, dispose } = await buildAppWithDb(fastHandoffConfig(), (providers) => {
      const put = providers.store.put.bind(providers.store);
      providers.store.put = async (key, bytes, contentType) => {
        if (key.endsWith('/audio.wav')) {
          archiveStarted = true;
          await saving; // 用户原声归档悬停：会话销毁后仍在收尾
        }
        return put(key, bytes, contentType);
      };
    });
    try {
      const created = await siren.app.inject({ method: 'POST', url: '/v1/calls', payload: { conversation_id: 'conv-finishing' } });
      const { call_id: callId, token } = created.json<{ call_id: string; token: string }>();
      const session = siren.callCenter.createSession({
        callId,
        reservation: siren.callCenter.verifyToken(callId, token)!,
        send: () => undefined,
        bufferedAmount: () => 0,
        close: () => undefined
      })!;
      // 一个用户回合：交棒提交后原声开始归档（停在悬停的 store.put 上）
      session.handleMessage({ t: 'ready', protocol: 3, capabilities: { continuous_capture: true, playback_cursor: true } });
      session.handleMessage({ t: 'capture', event: 'started', capture_id: 'cap_finishing' });
      session.handleMessage({ t: 'media_ready', capture_id: 'cap_finishing', output: 'ready' });
      session.handleMessage({ t: 'input_start', input_id: 'in_1', onset_pos: 0 });
      for (let i = 0; i < 45; i++) {
        session.handleBinary(Buffer.alloc(640, 1));
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      session.handleMessage({ t: 'voice', input_id: 'in_1', voiced: false, pos: 45 * 320 });
      for (let i = 0; i < 70; i++) {
        session.handleBinary(Buffer.alloc(640));
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      session.handleMessage({ t: 'voice', input_id: 'in_1', voiced: false, pos: 45 * 320 });
      await waitFor(() => archiveStarted);

      expect(siren.callCenter.hangup(callId, 'user_hangup')).toBe('ended');
      expect(siren.callCenter.getSession(callId)).toBeUndefined(); // 会话已离开内存表……
      expect(db.prepare('SELECT status, ended_at FROM call_sessions WHERE id = ?').get(callId)).toMatchObject({ status: 'ended' }); // ……而持久行已是终态
      expect(siren.callCenter.describeCall(callId)).toMatchObject({ db_status: 'ended', session_active: false, audio_finalized: false });
      expect(siren.callCenter.hangup(callId)).toBe('ended'); // 收尾中的重复挂断
      expect(retainedEntries(siren.callCenter)).toBe(1); // 内存里只剩这一通仍在收尾的会话

      release();
      await waitFor(() => siren.callCenter.describeCall(callId)!.audio_finalized);
      expect(retainedEntries(siren.callCenter)).toBe(0);
      expect(siren.callCenter.hangup(callId)).toBe('ended'); // 收尾完成之后：持久终态继续回答

      // 上一进程的通话与残留的 active 行（崩溃前从未连接）：新进程的 CallCenter 内存为空，仍由持久终态回答
      const sessionsRepo = new CallSessionsRepository(db);
      sessionsRepo.insert({
        id: 'stale-active',
        conversation_id: 'conv-stale',
        voice_profile: 'main',
        started_at: null,
        ended_at: null,
        status: 'active',
        asr_provider: null,
        tts_provider: null,
        created_at: Date.now()
      });
      const restarted = new CallCenter({
        config: siren.config,
        logger: silentLogger,
        realtimeAsr: siren.providers.realtimeAsr,
        realtimeTts: siren.providers.realtimeTts,
        core: siren.providers.core,
        ttsScheduler: siren.providers.ttsScheduler,
        eventNotifier: null,
        fillers: new FillerManager('/unused', false, silentLogger),
        profiles: testProfiles(),
        sessionsRepo,
        turnsRepo: new CallTurnsRepository(db)
      });
      expect(restarted.hangup(callId)).toBe('ended');
      expect(restarted.hangup('stale-active')).toBe('ended');
      expect(restarted.hangup('never-existed')).toBe('not_found');
    } finally {
      release();
      await dispose();
    }
  });
});
