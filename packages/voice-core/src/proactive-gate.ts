/**
 * 通话内主动发言门禁：一次机会必须**同时**满足——
 *   a. 电话活动且媒体可用；b. 用户没有正在说/思考/明确等待的未提交回合；c. 没有待处理用户输入；
 *   d. 没有正在执行的同会话模型（本通话发起的执行；宿主自己的串行队列管其余）；
 *   e. 输出为空（没有待续播旧尾句、合成中或已排队回复）；f. 不处于结束、静音或不可恢复故障；
 *   g. 本静默段的主动机会尚未使用，且满足冷却规则。
 * 这是按条件计时的一次性机会，不是轮询主模型：机会消费后，模型自己说完不会重置计时。
 */

export interface ProactiveConditions {
  callActive: boolean;
  userInputOpen: boolean;
  modelBusy: boolean;
  outputEmpty: boolean;
  muted: boolean;
  ending: boolean;
}

export class ProactiveGate {
  private qualifiedSince: number | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  /** 接通开场占用初始静默段的机会；之后只有"有效用户活动"才重新开放 */
  private opportunityUsed = true;
  onOpportunity: ((opportunityId: string) => void) | null = null;

  constructor(private readonly idleMs: number) {}

  /** 通话已接通：开场机会由调用方直接处理，这里把它记为已使用 */
  markOpeningConsumed(): void {
    this.opportunityUsed = true;
  }

  /** 有效用户活动（一个用户话轮被提交）：重新开放一个机会 */
  noteUserActivity(): void {
    this.opportunityUsed = false;
  }

  update(conditions: ProactiveConditions, now: number = Date.now()): void {
    const qualified =
      conditions.callActive &&
      !conditions.userInputOpen &&
      !conditions.modelBusy &&
      conditions.outputEmpty &&
      !conditions.muted &&
      !conditions.ending;
    if (!qualified) {
      this.qualifiedSince = null;
      this.clearTimer();
      return;
    }
    if (this.qualifiedSince === null) {
      this.qualifiedSince = now;
      if (!this.opportunityUsed) this.arm(this.idleMs);
    }
  }

  /** 条件在计时中途恢复（例如输出队列刚排空）：从现在起算，不补算之前的时间 */
  restartClock(now: number = Date.now()): void {
    if (this.qualifiedSince === null) return;
    this.qualifiedSince = now;
    this.clearTimer();
    if (!this.opportunityUsed) this.arm(this.idleMs);
  }

  destroy(): void {
    this.clearTimer();
    this.qualifiedSince = null;
  }

  private arm(ms: number): void {
    this.clearTimer();
    this.timer = setTimeout(() => {
      this.timer = null;
      this.opportunityUsed = true;
      this.onOpportunity?.(`opp_${Date.now().toString(36)}`);
    }, ms);
    this.timer.unref?.();
  }

  private clearTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }
}
