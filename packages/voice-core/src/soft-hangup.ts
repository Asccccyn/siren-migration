/**
 * 软结束（模型主动挂断，A11）：模型提出挂断后不是立刻断线——
 * 等应播内容真实收口，再进入一段 linger；linger 内她开口就撤销，到期才结束。
 * 用户挂断是硬终结，不经过这里。
 *
 * 本类只管理"意图 + 代次 + 计时"；是否已收口、收口后做什么由会话判断。
 */

export class SoftHangup {
  private pending: { lingerMs: number; generation: number } | null = null;
  private generation = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;

  /** 是否有待处理的模型挂断意图 */
  get isPending(): boolean {
    return this.pending !== null;
  }

  /** 模型提出挂断：新的意图取代旧的（连同它尚未到期的计时） */
  request(lingerMs: number): { lingerMs: number; generation: number } {
    this.clearTimer();
    this.pending = { lingerMs, generation: ++this.generation };
    return this.pending;
  }

  /** 撤销（她开口）。返回被撤销意图的代次；没有待处理的意图返回 null */
  cancel(): number | null {
    if (!this.pending) return null;
    const { generation } = this.pending;
    this.pending = null;
    this.clearTimer();
    return generation;
  }

  /**
   * 应播内容真实收口后才开始 linger。返回本次启动计时所用的意图；
   * 没有意图、已在计时或尚未收口时返回 null。
   * R06：到期时通过 canElapse 重评会话状态——若有新候选/在途声纹核验/开放模型流则暂缓结束、
   * 保留 pending 意图（待旁人被过滤或模型流收口后可恢复计时）。
   */
  startLingerIfSettled(
    isSettled: boolean,
    onElapsed: (generation: number) => void,
    canElapse?: () => boolean
  ): { lingerMs: number; generation: number } | null {
    if (!this.pending || this.timer || !isSettled) return null;
    const request = this.pending;
    this.timer = setTimeout(() => {
      this.timer = null;
      // 计时期间意图若已被撤销或替换，这一次的到期不作数
      if (!this.pending || this.pending.generation !== request.generation) return;
      if (canElapse && !canElapse()) {
        // R06：到期瞬间会话并不处于可收口状态，保留 pending 等待后续状态变化再重评
        return;
      }
      this.pending = null;
      onElapsed(request.generation);
    }, request.lingerMs);
    this.timer.unref?.();
    return request;
  }

  dispose(): void {
    this.pending = null;
    this.clearTimer();
  }

  private clearTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }
}
