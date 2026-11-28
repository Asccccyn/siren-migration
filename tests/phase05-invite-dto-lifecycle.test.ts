import { describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import { MockAsrProvider, MockTtsProvider } from '@siren/provider-mock';
import { MockCoreBridge } from '@siren/core-bridge';
import { CallInvitesRepository, CallEventsRepository, CallSessionsRepository, openDatabase } from '@siren/storage';
import { CallCenter, CallEventNotifier, FillerManager } from '@siren/voice-core';
import { registerCallInviteRoutes } from '../apps/server/src/routes/call-invites.ts';
import { silentLogger, testConfig, testProfiles, unlimitedScheduler } from './helpers.ts';


describe('F-02 邀请 DTO：active 投影带 invite_id', () => {
  it('创建→列表 active.invite_id→按该 id 接听成功→列表 active=null + recent 记录', async () => {
    const db = openDatabase(':memory:');
    const repo = new CallInvitesRepository(db);
    const app = Fastify();
    registerCallInviteRoutes(app, { invites: repo, callEvents: null });
    await app.ready();

    const created = await app.inject({ method: 'POST', url: '/v1/invites', payload: { conversation_id: 'c1' } });
    expect(created.statusCode).toBe(201);
    const inviteId = created.json()['invite_id'] as string;

    const list = await app.inject({ method: 'GET', url: '/v1/conversations/c1/invites' });
    const active = list.json()['active'] as Record<string, unknown>;
    // 消费者合同：active 用 invite_id（与 recent 一致），不直出 DB 行的 id 键
    expect(active).not.toBeNull();
    expect(typeof active['invite_id']).toBe('string');
    expect(active['invite_id']).toBe(inviteId);
    expect(active['state']).toBe('pending');
    expect(active['id']).toBeUndefined();

    const accepted = await app.inject({ method: 'POST', url: `/v1/invites/${encodeURIComponent(active['invite_id'] as string)}/accept` });
    expect(accepted.statusCode).toBe(200);
    expect(accepted.json()['state']).toBe('accepted');
    expect(accepted.json()['invite_id']).toBe(inviteId);

    const after = await app.inject({ method: 'GET', url: '/v1/conversations/c1/invites' });
    expect(after.json()['active']).toBeNull();
    const recent = after.json()['recent'] as Array<Record<string, unknown>>;
    expect(recent).toHaveLength(1);
    expect(recent[0]!['invite_id']).toBe(inviteId);
    expect(recent[0]!['state']).toBe('accepted');

    await app.close();
    db.close();
  });
});

describe('通话事件（S→宿主）：接通与结束经同一投递链', () => {
  function centerWith(posted: import('@siren/contracts').CallEvent[], db = openDatabase(':memory:')) {
    const notifier = new CallEventNotifier({
      store: new CallEventsRepository(db),
      logger: silentLogger,
      post: async (event) => { posted.push(event); return 'ok'; }
    });
    const center = new CallCenter({
      config: testConfig({}),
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

  it('签发 token ≠ 接通：WS 连上也不算；媒体就绪才发 connected，destroy 发一次 ended', async () => {
    const posted: import('@siren/contracts').CallEvent[] = [];
    const { center, notifier } = centerWith(posted);
    const call = await center.createCall({ conversationId: 'primary' });
    const session = center.createSession({
      callId: call.callId,
      reservation: center.verifyToken(call.callId, call.token)!,
      send: () => undefined, bufferedAmount: () => 0, close: () => undefined
    });
    session!.handleMessage({ t: 'ready', protocol: 3, capabilities: { continuous_capture: true, playback_cursor: true } });
    session!.handleMessage({ t: 'capture', event: 'started', capture_id: 'cap' });
    await notifier.settled();
    expect(posted).toEqual([]); // WS 已连接、媒体未就绪：还不是接通
    session!.handleMessage({ t: 'media_ready', capture_id: 'cap', output: 'ready' });
    await notifier.settled();
    expect(posted).toEqual([expect.objectContaining({ type: 'connected', call_id: call.callId, conversation_id: 'primary', output_ready: true })]);
    session!.destroy('model_hangup');
    await notifier.settled();
    expect(posted.filter((event) => event.type === 'ended')).toEqual([
      expect.objectContaining({ call_id: call.callId, conversation_id: 'primary', reason: 'model_hangup', initiator: 'assistant', had_session: true })
    ]);
    expect(center.getSession(call.callId)).toBeUndefined();
    // 同一真实事件只有一个 event_id：宿主以它为唯一消费标识
    expect(new Set(posted.map((event) => event.event_id)).size).toBe(posted.length);
  });

  it('用户挂断（硬终结）：立即收口在途通话，重复挂断幂等', async () => {
    const posted: import('@siren/contracts').CallEvent[] = [];
    const { center } = centerWith(posted);
    const call = await center.createCall({ conversationId: 'primary' });
    const session = center.createSession({
      callId: call.callId,
      reservation: center.verifyToken(call.callId, call.token)!,
      send: () => undefined, bufferedAmount: () => 0, close: () => undefined
    });
    session!.handleMessage({ t: 'ready', protocol: 3, capabilities: { continuous_capture: true, playback_cursor: true } });
    session!.handleMessage({ t: 'capture', event: 'started', capture_id: 'cap' });
    session!.handleMessage({ t: 'media_ready', capture_id: 'cap', output: 'ready' });
    expect(center.hangup(call.callId, 'user_hangup')).toBe('ended');
    expect(session!.destroyed).toBe(true);
    expect(center.hangup(call.callId, 'user_hangup')).toBe('ended'); // 预留已终结/会话已无：幂等
    expect(center.describeCall(call.callId)!.db_status).toBe('ended');
    expect(center.hangup('call-unknown', 'user_hangup')).toBe('not_found');
  });
});

describe('JV-04 会话事实查询（GET /v1/calls/:id，est 对账源）', () => {
  it('签发未连=active无会话；WS 注册=有会话；destroy=ended（正本收敛）', async () => {
    const center = new CallCenter({
      config: testConfig({}),
      logger: silentLogger,
      realtimeAsr: new MockAsrProvider(),
      realtimeTts: new MockTtsProvider(),
      core: new MockCoreBridge(),
      ttsScheduler: unlimitedScheduler(),
      eventNotifier: null,
      fillers: new FillerManager('/unused', false, silentLogger),
      profiles: testProfiles(),
      sessionsRepo: new CallSessionsRepository(openDatabase(':memory:'))
    });
    const call = await center.createCall({ conversationId: 'primary' });
    // 签发未连：DB active、无 WS 会话
    let f = center.describeCall(call.callId)!;
    expect(f.db_status).toBe('active');
    expect(f.session_active).toBe(false);
    // WS 注册：会话出现
    const session = center.createSession({
      callId: call.callId,
      reservation: center.verifyToken(call.callId, call.token)!,
      send: () => undefined, bufferedAmount: () => 0, close: () => undefined
    });
    f = center.describeCall(call.callId)!;
    expect(f.session_active).toBe(true);
    expect(f.db_status).toBe('active');
    // destroy（linger/断线同路径）：正本 ended
    session!.destroy('model_hangup');
    f = center.describeCall(call.callId)!;
    expect(f.db_status).toBe('ended');
    expect(f.session_active).toBe(false);
  });
});
