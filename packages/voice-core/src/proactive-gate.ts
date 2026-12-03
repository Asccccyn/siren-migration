import { randomUUID } from 'node:crypto';

export interface ProactiveConditions {
  callActive: boolean;
  userInputOpen: boolean;
  modelBusy: boolean;
  outputEmpty: boolean;
  muted: boolean;
  ending: boolean;
}

export class ProactiveGate {
  private consecutiveDeclines = 0;
  private pendingOpportunity: string | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  onOpportunity: ((opportunityId: string) => void) | null = null;

  /** 双方任一人说话，都从下一段安静起重新等一分钟。此前机会的迟到回执随之失效。 */
  noteSpeech(): void {
    this.consecutiveDeclines = 0;
    this.pendingOpportunity = null;
    this.clearTimer();
  }

  settleOpportunity(opportunityId: string, declined: boolean): void {
    if (this.pendingOpportunity !== opportunityId) return;
    this.pendingOpportunity = null;
    if (declined) this.consecutiveDeclines++;
  }

  update(conditions: ProactiveConditions): void {
    const qualified =
      conditions.callActive &&
      !conditions.userInputOpen &&
      !conditions.modelBusy &&
      conditions.outputEmpty &&
      !conditions.muted &&
      !conditions.ending;
    if (!qualified) {
      this.clearTimer();
      return;
    }
    if (this.timer || this.pendingOpportunity || !this.onOpportunity) return;
    const quietMinutes = this.consecutiveDeclines === 0 ? 1 : 5 * this.consecutiveDeclines;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.pendingOpportunity = `opp_${randomUUID()}`;
      this.onOpportunity?.(this.pendingOpportunity);
    }, quietMinutes * 60_000);
    this.timer.unref?.();
  }

  destroy(): void {
    this.clearTimer();
    this.pendingOpportunity = null;
    this.onOpportunity = null;
  }

  private clearTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }
}
