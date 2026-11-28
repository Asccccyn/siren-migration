/**
 * 程序触发的通话话轮（协议 v3）：接通开场机会与通话内主动发言机会。
 *
 * 没有用户发言，由 S 的同一通话控制器给出的一次机会；与用户话轮走同一事件入口和输出队列。
 * 用户先开口或通话结束时，经宿主确认取消尚未执行的机会——宿主按真实终态回答是否已取消。
 */
import type { CoreCallTrigger } from '@siren/core-bridge';
import { errorFields, type Logger } from '@siren/telemetry';

interface TriggeredTurn {
  opportunityId: string;
  eventId: string | null;
  /** 宿主确认接纳后回填的宿主话轮标识 */
  estTurnId: string | null;
}

export class TriggeredTurns {
  private readonly turns = new Map<string, TriggeredTurn>();

  constructor(
    private readonly log: Logger,
    private readonly cancelOpportunity: ((opportunityId: string) => Promise<boolean>) | undefined
  ) {}

  /** 宿主确认接纳一条话轮 */
  noteAdmitted(turnId: string, estTurnId: string): void {
    const triggered = this.turns.get(turnId);
    if (triggered) triggered.estTurnId = estTurnId;
  }

  isTriggered(responseId: string): boolean {
    return this.turns.has(responseId);
  }

  /** 机会话轮的输出终态已确定：不再参与取消 */
  forget(responseId: string): void {
    this.turns.delete(responseId);
  }

  /** 发起一次机会话轮（同一机会只发起一次）；turnId 为 null 表示已发起过 */
  begin(kind: CoreCallTrigger['kind'], opportunityId: string, eventId: string | null, start: (turnId: string, trigger: CoreCallTrigger) => void): string | null {
    const turnId = `trigger-${opportunityId}`;
    if (this.turns.has(turnId)) return null;
    this.turns.set(turnId, { opportunityId, eventId, estTurnId: null });
    start(turnId, { kind, eventId: eventId ?? '', opportunityId });
    this.log.info('proactive_opportunity', { kind, opportunity_id: opportunityId, turn_id: turnId });
    return turnId;
  }

  /** 用户先开口或通话结束：取消尚未执行的机会话轮（宿主按真实终态回答是否已取消） */
  cancelAll(): void {
    if (!this.cancelOpportunity || this.turns.size === 0) return;
    for (const [turnId, triggered] of [...this.turns]) {
      void this.cancelOpportunity(triggered.opportunityId).then(
        (cancelled) => {
          if (cancelled) {
            this.turns.delete(turnId);
            this.log.info('proactive_opportunity_cancelled', { opportunity_id: triggered.opportunityId });
          }
        },
        (error: unknown) => this.log.warn('opportunity_cancel_failed', errorFields(error))
      );
    }
  }
}
