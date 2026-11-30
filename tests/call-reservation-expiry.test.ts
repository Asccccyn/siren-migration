/**
 * 预留（已建呼、尚未握手）的收口：token 到期即由正本结束——与取消预留走同一条路
 * （call_sessions 写权威 ended、撤预留、向宿主发 had_session=false 的 ended）。
 * 此前 token 过期只让握手被拒，call_sessions 的行一直是 active，状态查询如实报出一个
 * 再也不可能接通的"进行中"通话。
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';
import { describe, expect, it, vi } from 'vitest';
import type { CallEvent } from '@siren/contracts';
import { MockAsrProvider, MockTtsProvider } from '@siren/provider-mock';
import { MockCoreBridge } from '@siren/core-bridge';
import { CallEventsRepository, CallSessionsRepository, openDatabase } from '@siren/storage';
import { CallCenter, CallEventNotifier, FillerManager } from '@siren/voice-core';
import { buildTestApp, silentLogger, testConfig, testProfiles, unlimitedScheduler, waitFor } from './helpers.ts';

function buildCenter(posted: CallEvent[], extraEnv: Record<string, string> = {}, db = openDatabase(':memory:')) {
  const notifier = new CallEventNotifier({
    store: new CallEventsRepository(db),
    logger: silentLogger,
    post: async (event) => {
      posted.push(event);
      return 'ok';
    }
  });
  const center = new CallCenter({
    config: testConfig(extraEnv),
    logger: silentLogger,
    realtimeAsr: new MockAsrProvider(),
    realtimeTts: new MockTtsProvider(),
    core: new MockCoreBridge(),
    ttsScheduler: unlimitedScheduler(),
    eventNotifier: notifier,
    fillers: new FillerManager('/unused', false, silentLogger),
    profiles: testProfiles(),
    sessionsRepo: new CallSessionsRepository(db)
  });
  return { center, notifier };
}

describe('预留过期由正本收口', () => {
  it('客户端始终不来握手：token 到期由周期清扫结束预留（持久行 ended、宿主收一次 had_session=false 的 ended）；已连接的通话不随 token 到期结束', async () => {
    vi.useFakeTimers(); // 周期清扫（60s 一跳）与 token 时钟都在这里推进
    const posted: CallEvent[] = [];
    try {
      const { center, notifier } = buildCenter(posted, { CALL_TOKEN_TTL_S: '1' });
      const reserved = await center.createCall({ conversationId: 'primary' });
      expect(center.describeCall(reserved.callId)).toMatchObject({ db_status: 'active', session_active: false }); // 预留期内如实 active

      await vi.advanceTimersByTimeAsync(61_000);
      expect(center.describeCall(reserved.callId)).toMatchObject({ db_status: 'ended', session_active: false, audio_finalized: true });
      expect(center.verifyToken(reserved.callId, reserved.token)).toBeNull();
      await notifier.settled();
      expect(posted).toEqual([
        expect.objectContaining({ type: 'ended', call_id: reserved.callId, conversation_id: 'primary', initiator: 'server', had_session: false })
      ]);
      // 再扫一跳、过期后再挂断：都已收口，不重复发事件
      await vi.advanceTimersByTimeAsync(60_000);
      expect(center.hangup(reserved.callId)).toBe('ended');
      await notifier.settled();
      expect(posted).toHaveLength(1);

      // 没等到周期清扫就又有建呼：建呼时的清扫同样收口（同一个 sweep）
      const second = await center.createCall({ conversationId: 'primary' });
      await vi.advanceTimersByTimeAsync(2000); // second 已过期，下一跳周期清扫还没到
      const third = await center.createCall({ conversationId: 'primary' });
      expect(center.describeCall(second.callId)?.db_status).toBe('ended');
      expect(center.describeCall(third.callId)?.db_status).toBe('active');

      // 已连接的通话：token 到期只是失去重连资格，通话照常进行
      const live = await center.createCall({ conversationId: 'primary' });
      const session = center.createSession({
        callId: live.callId,
        reservation: center.verifyToken(live.callId, live.token)!,
        send: () => undefined,
        bufferedAmount: () => 0,
        close: () => undefined
      })!;
      session.handleMessage({ t: 'ready', protocol: 3, capabilities: { continuous_capture: true, playback_cursor: true } });
      session.handleMessage({ t: 'capture', event: 'started', capture_id: 'cap_live' });
      session.handleMessage({ t: 'media_ready', capture_id: 'cap_live', output: 'ready' });
      await vi.advanceTimersByTimeAsync(61_000);
      expect(session.destroyed).toBe(false);
      expect(center.describeCall(live.callId)).toMatchObject({ db_status: 'active', session_active: true });
      expect(posted.filter((event) => event.call_id === live.callId && event.type === 'ended')).toEqual([]);
      session.destroy('test_cleanup');
    } finally {
      vi.useRealTimers();
    }
  });

  it('到期保存终态遇到 SQLite 写锁，下轮可重试且旧 token 始终不能握手', async () => {
    const root = await mkdtemp(join(tmpdir(), 'siren-expiry-lock-'));
    const dbFile = join(root, 'siren.sqlite');
    const database = openDatabase(dbFile);
    const writer = openDatabase(dbFile);
    database.pragma('busy_timeout = 0');
    vi.useFakeTimers();
    try {
      const posted: CallEvent[] = [];
      const { center, notifier } = buildCenter(posted, { CALL_TOKEN_TTL_S: '1' }, database);
      const reserved = await center.createCall({ conversationId: 'primary' });

      writer.exec('BEGIN IMMEDIATE');
      try {
        await vi.advanceTimersByTimeAsync(61_000);
        expect(center.verifyToken(reserved.callId, reserved.token)).toBeNull();
        expect(center.describeCall(reserved.callId)?.db_status).toBe('active');
      } finally {
        writer.exec('ROLLBACK');
      }

      await vi.advanceTimersByTimeAsync(60_000);
      expect(center.describeCall(reserved.callId)?.db_status).toBe('ended');
      expect(center.verifyToken(reserved.callId, reserved.token)).toBeNull();
      await notifier.settled();
      expect(posted).toEqual([expect.objectContaining({ type: 'ended', had_session: false })]);
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
      writer.close();
      database.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('真实握手带过期 token：连接被拒（4001）的同时预留收口，GET /v1/calls/:id 报 ended；之后的挂断幂等', async () => {
    const root = await mkdtemp(join(tmpdir(), 'siren-expiry-'));
    const siren = await buildTestApp({ CALL_TOKEN_TTL_S: '0', DATA_ROOT: root });
    await siren.app.listen({ host: '127.0.0.1', port: 0 });
    const port = (siren.app.server!.address() as { port: number }).port;
    const base = `http://127.0.0.1:${port}`;
    const handshake = (callId: string, token?: string): Promise<number> =>
      new Promise((resolve) => {
        const socket = new WebSocket(`ws://127.0.0.1:${port}/ws/call/${callId}${token ? `?token=${token}` : ''}`);
        socket.on('error', () => undefined);
        socket.on('close', (code) => resolve(code));
      });
    try {
      const created = await fetch(`${base}/v1/calls`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ conversation_id: 'conv-expired' })
      });
      const { call_id: callId, token } = (await created.json()) as { call_id: string; token: string };
      await new Promise((resolve) => setTimeout(resolve, 30)); // 让 TTL=0 到期
      const before = (await (await fetch(`${base}/v1/calls/${callId}`)).json()) as Record<string, unknown>;
      expect(before).toMatchObject({ db_status: 'active', session_active: false });

      expect(await handshake(callId, token)).toBe(4001);
      const after = (await (await fetch(`${base}/v1/calls/${callId}`)).json()) as Record<string, unknown>;
      expect(after).toMatchObject({ db_status: 'ended', session_active: false });

      const hangup = await fetch(`${base}/v1/calls/${callId}/hangup`, { method: 'POST' });
      expect(hangup.status).toBe(200);
      expect(await hangup.json()).toEqual({ call_id: callId, state: 'ended', reason: 'user_hangup' });
      expect(await handshake(callId, token)).toBe(4001); // 已收口的预留不能被迟到握手复活
      await waitFor(() => siren.callCenter.activeCount === 0);
    } finally {
      await siren.dispose();
      await rm(root, { recursive: true, force: true });
    }
  });
});
