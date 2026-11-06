import { describe, expect, it } from 'vitest';
import { MockAsrProvider, MockTtsProvider } from '@siren/provider-mock';
import { MockCoreBridge } from '@siren/core-bridge';
import { openDatabase, CallSessionsRepository } from '@siren/storage';
import { CallCenter } from '@siren/voice-core';
import { FillerManager } from '@siren/voice-core';
import { silentLogger, testConfig, testProfiles } from './helpers.ts';

/** P3（四仓合并审计 20261106，V03）：准备期（预留未连 WS）挂断由正本承接——
 *  旧实现 hangup-request 只识别已建立的 CallSession，预留期 404 丢失结束意图，
 *  迟到握手仍可凭有效 token 建会话。
 *  RV02（复审 20261106）：end 通知携带 had_session 正本事实——从未连接的预留取消
 *  不得被宿主误读为"真实通话结束"（跨仓消费者断言见 estomago dial-request-flow RV02）。 */
describe('V03 终止预留（terminateReservation）', () => {
  function buildCenter(events: Array<{ what: string; callId: string; hadSession?: boolean }>) {
    const db = openDatabase(':memory:');
    const sessionsRepo = new CallSessionsRepository(db);
    const center = new CallCenter({
      config: testConfig({}),
      logger: silentLogger,
      realtimeAsr: new MockAsrProvider(),
      realtimeTts: new MockTtsProvider(),
      core: new MockCoreBridge(),
      fillers: new FillerManager('/unused', false, silentLogger),
      profiles: testProfiles(),
      sessionsRepo,
      callLifecycle: {
        register: (callId) => events.push({ what: 'register', callId }),
        end: (callId, _conversationId, hadSession) => events.push({ what: 'end', callId, hadSession })
      }
    });
    return { center, sessionsRepo };
  }

  it('预留期挂断：撤 token+写权威 ended+通知宿主（had_session=false）；迟到握手被拒；重复挂断/未知 call 如实', async () => {
    const events: Array<{ what: string; callId: string; hadSession?: boolean }> = [];
    const { center } = buildCenter(events);
    const call = await center.createCall({ conversationId: 'primary' });
    expect(center.verifyToken(call.callId, call.token)).not.toBeNull(); // 预留期 token 有效

    expect(center.terminateReservation(call.callId)).toBe('terminated');
    expect(events).toEqual([{ what: 'end', callId: call.callId, hadSession: false }]); // 从未连 WS——宿主不得据此产生真实通话结束事实
    const described = center.describeCall(call.callId);
    expect(described?.db_status).toBe('ended'); // 权威终态
    expect(center.verifyToken(call.callId, call.token)).toBeNull(); // 迟到握手被拒（不复活）
    expect(center.terminateReservation(call.callId)).toBe('not_found'); // 幂等：已终止
    expect(center.terminateReservation('no-such-call')).toBe('not_found');
  });

  it('已建会话：terminateReservation 不越权（返回 session_active）；会话销毁通知 had_session=true', async () => {
    const events: Array<{ what: string; callId: string; hadSession?: boolean }> = [];
    const { center } = buildCenter(events);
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
    expect(events).toEqual([
      { what: 'register', callId: call.callId },
      { what: 'end', callId: call.callId, hadSession: true } // 真实会话销毁=正向会话事实
    ]);
  });
});
