/**
 * 通话事件的产生（S → 宿主）：接通、结束、环境观察。
 *
 * 通话真实状态来自 Siren；宿主以 event_id 为唯一消费标识记录投影并入队。
 * 没有宿主会话上下文（conversation_id）的通话如实不产生事件。
 * 投递（落库、重试）由 CallEventNotifier 负责，这里只组装事件内容。
 */
import type { CallEvent, EnvironmentObservation } from '@siren/contracts';
import type { CallEventNotifier } from './call-events.ts';

export class CallEventSource {
  private currentVersion = 0;

  constructor(
    private readonly notifier: CallEventNotifier | null | undefined,
    private readonly callId: string,
    private readonly conversationId: string | null
  ) {}

  /** 媒体与必要会话真正就绪（不是"点击接听"的意图）；output_ready 如实反映她的输出端是否可用 */
  connected(outputReady: boolean): CallEvent | null {
    this.currentVersion = Math.max(this.currentVersion, 1);
    return this.emit({
      type: 'connected',
      call_id: this.callId,
      at: new Date().toISOString(),
      state_version: this.currentVersion,
      initiator: 'assistant',
      output_ready: outputReady
    });
  }

  /** 通话结束（真实收口后）。只有建立过 WS 会话的通话会走到这里，所以 had_session 恒为 true */
  ended(reason: string): void {
    const initiator: CallEvent['initiator'] = reason === 'user_hangup' ? 'user' : reason === 'model_hangup' ? 'assistant' : 'server';
    this.currentVersion = Math.max(this.currentVersion + 1, 2);
    this.emit({
      type: 'ended',
      call_id: this.callId,
      at: new Date().toISOString(),
      state_version: this.currentVersion,
      initiator,
      reason,
      had_session: true
    });
  }

  /** 环境观察（O 的正式结果的投递投影）→ 宿主上下文映射 */
  environment(observation: EnvironmentObservation | undefined): void {
    if (!observation) return;
    this.emit({
      type: 'environment_observation',
      call_id: this.callId,
      at: new Date().toISOString(),
      state_version: Math.max(this.currentVersion, 1),
      initiator: 'server',
      observation
    });
  }

  private emit(input: Omit<CallEvent, 'event_id' | 'conversation_id'>): CallEvent | null {
    if (!this.conversationId) return null; // 宿主立册需要 conversation_id；无上下文通话如实不通知
    const events = this.notifier;
    if (!events || !events.enabled) return null;
    return events.emit({ ...input, conversation_id: this.conversationId });
  }
}
