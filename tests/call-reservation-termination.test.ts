import { describe, expect, it } from 'vitest';
import { MockAsrProvider, MockTtsProvider } from '@siren/provider-mock';
import { MockCoreBridge } from '@siren/core-bridge';
import type { CallEvent } from '@siren/contracts';
import { CallEventsRepository, CallSessionsRepository, openDatabase } from '@siren/storage';
import { CallCenter, CallEventNotifier, FillerManager } from '@siren/voice-core';
import { silentLogger, testConfig, testProfiles, unlimitedScheduler } from './helpers.ts';

/** P3（四仓合并审计 20261106，V03）：准备期（预留未连 WS）挂断由正本承接——
 *  旧实现 hangup-request 只识别已建立的 CallSession，预留期 404 丢失结束意图，
 *  迟到握手仍可凭有效 token 建会话。
 *  RV02（复审 20261106）：结束事件携带 had_session 正本事实——从未连接的预留取消
 *  不得被宿主误读为"真实通话结束"。协议 v3：经同一通话事件通道（不再有并行的生命周期回调）。 */
describe('V03 终止预留（terminateReservation）', () => {
  function buildCenter(posted: CallEvent[]) {
    const db = openDatabase(':memory:');
    const sessionsRepo = new CallSessionsRepository(db);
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
      sessionsRepo
    });
    return { center, notifier };
  }

  it('预留期挂断：撤 token + 写权威 ended + 发结束事件（had_session=false）；迟到握手被拒；重复/未知如实', async () => {
    const posted: CallEvent[] = [];
    const { center, notifier } = buildCenter(posted);
    const call = await center.createCall({ conversationId: 'primary' });
    expect(center.verifyToken(call.callId, call.token)).not.toBeNull(); // 预留期 token 有效

    expect(center.terminateReservation(call.callId)).toBe('terminated');
    await notifier.settled();
    // 从未连 WS——宿主不得据此产生真实通话结束事实
    expect(posted).toEqual([expect.objectContaining({ type: 'ended', call_id: call.callId, conversation_id: 'primary', had_session: false, initiator: 'server' })]);
    expect(center.describeCall(call.callId)?.db_status).toBe('ended'); // 权威终态
    expect(center.verifyToken(call.callId, call.token)).toBeNull(); // 迟到握手被拒（不复活）
    expect(center.terminateReservation(call.callId)).toBe('not_found'); // 幂等：已终止
    expect(center.terminateReservation('no-such-call')).toBe('not_found');
  });

  it('已建会话：terminateReservation 不越权（返回 session_active）；会话销毁发结束事件 had_session=true', async () => {
    const posted: CallEvent[] = [];
    const { center, notifier } = buildCenter(posted);
    const call = await center.createCall({ conversationId: 'primary' });
    const session = center.createSession({
      callId: call.callId,
      reservation: center.verifyToken(call.callId, call.token)!,
      send: () => undefined,
      bufferedAmount: () => 0,
      close: () => undefined
    });
    expect(session).not.toBeNull();
    expect(center.terminateReservation(call.callId)).toBe('session_active');
    expect(center.describeCall(call.callId)?.db_status).toBe('active'); // 会话生死仍由会话自身决定
    session!.destroy('test');
    await notifier.settled();
    expect(posted).toEqual([expect.objectContaining({ type: 'ended', call_id: call.callId, had_session: true })]); // 真实会话销毁=正向会话事实
  });
});
