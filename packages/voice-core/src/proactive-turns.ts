/**
 * 通话内模型主动说话（协议 v3）：接通开场与通话内的主动发言机会。
 *
 * - 机会何时出现由 ProactiveGate 按双方的发言与连续静默回应计时；
 * - 一次机会 = 一个程序触发话轮：没有用户发言，与用户话轮走同一输出队列；
 *   用户先开口或通话结束时，经宿主确认取消尚未执行的机会；
 * - 话轮记录在这里开册，输出终态确定时交给话轮落账（没有用户原话，回复音频照常留档）。
 */
import { randomUUID } from 'node:crypto';
import type { CoreCallTrigger } from '@siren/core-bridge';
import { errorFields, type LatencyTracker, type Logger } from '@siren/telemetry';
import type { TurnRecord } from './call-recorder.ts';
import type { CallTurnLedger } from './call-turn-ledger.ts';
import type { ResponsePlan } from './output-plan.ts';
import { ProactiveGate, type ProactiveConditions } from './proactive-gate.ts';

/** 一个程序触发话轮：按 turn 标识登记，输出终态确定时落库并注销 */
interface TriggeredTurn {
  opportunityId: string;
  record: TurnRecord;
}

export interface ProactiveTurnsDeps {
  log: Logger;
  ledger: CallTurnLedger;
  /** 现在能否发起机会话轮（通话活动且未静音） */
  canStart(): boolean;
  /** 把机会话轮接入输出引擎 */
  start: (turnId: string, trigger: CoreCallTrigger, metrics: LatencyTracker) => void;
  /** 请求宿主取消一次尚未执行的机会话轮；返回 true=已取消 */
  cancelOpportunity?: (opportunityId: string) => Promise<boolean>;
}

export class ProactiveTurns {
  private readonly gate = new ProactiveGate();
  private readonly turns = new Map<string, TriggeredTurn>();

  constructor(private readonly deps: ProactiveTurnsDeps) {
    this.gate.onOpportunity = (opportunityId) => this.begin('proactive_opportunity', opportunityId, null);
  }

  /** 条件变化时重算门禁（回合、模型执行、输出队列、通话状态每次变化都调用） */
  refresh(conditions: ProactiveConditions): void {
    this.gate.update(conditions);
  }

  /**
   * 就绪后立即发起开场话轮。开场结束后才开始计算第一段安静。
   * 调用方保证这通电话有宿主会话上下文（没有上下文的通话没有开场机会）。
   */
  openCall(eventId: string | null): void {
    this.begin('call_opening', `opp_open_${randomUUID().slice(0, 8)}`, eventId);
  }

  /** 确认提交了她说的话，重置静默提醒。 */
  noteUserActivity(): void {
    this.gate.noteSpeech();
  }

  /** 她开口：取消尚未执行的机会话轮，优先用户输入 */
  speechStarted(): void {
    this.cancelPending();
  }

  /**
   * 机会话轮的输出终态已确定：落库并注销。
   * 返回 false=这不是机会话轮（是用户话轮，由调用方按用户话轮落账）。
   */
  responseSettled(plan: ResponsePlan): boolean {
    if (plan.segments.some((segment) => segment.kind === 'content' && segment.playback.playedSamples > 0)) {
      this.gate.noteSpeech();
    }
    const turn = this.turns.get(plan.responseId);
    if (!turn) return false;
    this.turns.delete(plan.responseId);
    const declined = plan.termination === 'completed' && !plan.coreDecisionUnavailable && !plan.text.trim();
    this.gate.settleOpportunity(turn.opportunityId, declined);
    // 开场/主动发言话轮没有用户原话，但同样落 call_turns：宿主按同一个 turn_id 关联它的回复音频
    this.deps.ledger.settleTriggered(plan, turn.record);
    return true;
  }

  /** 通话终结：停掉机会计时，取消尚未执行的机会话轮 */
  destroy(): void {
    this.gate.destroy();
    this.cancelPending();
  }

  private begin(kind: CoreCallTrigger['kind'], opportunityId: string, eventId: string | null): void {
    if (!this.deps.canStart()) {
      this.gate.settleOpportunity(opportunityId, false);
      return;
    }
    const turnId = `trigger-${opportunityId}`;
    if (this.turns.has(turnId)) return;
    const record = this.deps.ledger.open(null);
    record.turnId = turnId; // 话轮标识 = 输出计划的 response_id：宿主按它关联这条回复的音频
    this.turns.set(turnId, { opportunityId, record });
    this.deps.start(turnId, { kind, eventId: eventId ?? '', opportunityId }, record.metrics);
    this.deps.log.info('proactive_opportunity', { kind, opportunity_id: opportunityId, turn_id: turnId });
  }

  /** 用户先开口或通话结束：取消尚未执行的机会话轮（宿主按真实终态回答是否已取消） */
  private cancelPending(): void {
    const cancelOpportunity = this.deps.cancelOpportunity;
    if (!cancelOpportunity || this.turns.size === 0) return;
    for (const [turnId, turn] of [...this.turns]) {
      void cancelOpportunity(turn.opportunityId).then(
        (cancelled) => {
          if (!cancelled) return;
          this.turns.delete(turnId);
          this.gate.settleOpportunity(turn.opportunityId, false);
          this.deps.log.info('proactive_opportunity_cancelled', { opportunity_id: turn.opportunityId });
        },
        (error: unknown) => this.deps.log.warn('opportunity_cancel_failed', errorFields(error))
      );
    }
  }
}
