/**
 * 媒体就绪（协议 v3）：客户端采集实例的登记与"接通"事实。
 *
 * - 采集实例（capture started / gap / ended / lost）：采集停止后当前回合不能再续，通话按原因收口；
 * - media_ready：麦克风与输出端真正可用之后才确认接通——"点击接听"只是意图。
 *   接通事实先落库再异步投递宿主（由宿主队列调度开场），不在回调里等宿主开场；
 *   每通电话只确认一次，重复的 media_ready 不会产生第二个接通事实或开场机会；
 * - 就绪超时：媒体迟迟不就绪，通话按故障收口。
 */
import type { ClientWsMessage, ServerWsMessage } from '@siren/contracts';
import type { Logger } from '@siren/telemetry';
import type { CallEventSource } from './call-event-source.ts';
import type { CaptureGuard } from './capture-guard.ts';

export type CaptureEndReason = 'device_lost' | 'client_closed';

export class MediaReadiness {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private outputReady = false;
  private confirmed = false;
  /** 接通事件的唯一消费标识（宿主幂等用）；没有产生事件时为 null */
  connectedEventId: string | null = null;

  constructor(private readonly deps: {
    guard: CaptureGuard;
    events: CallEventSource;
    timeoutMs: number;
    sendJson(message: ServerWsMessage): void;
    log: Logger;
    /** 媒体迟迟未就绪：通话按故障收口 */
    onTimeout(): void;
  }) {
    this.timer = setTimeout(() => {
      this.timer = null;
      deps.log.warn('media_ready_timeout', {});
      deps.sendJson({ t: 'error', code: 'media_not_ready', message: '麦克风或音频未能就绪，通话结束' });
      deps.onTimeout();
    }, deps.timeoutMs);
    this.timer.unref?.();
  }

  /** 她的输出端是否可用（浏览器自动播放限制等导致不可用时如实为 false） */
  get isOutputReady(): boolean {
    return this.outputReady;
  }

  /** 采集帧：登记新实例、记录缺口。采集停止时返回通话应收口的原因；null=无需收口 */
  onCapture(message: Extract<ClientWsMessage, { t: 'capture' }>): CaptureEndReason | null {
    const { guard } = this.deps;
    if (message.event === 'started') {
      guard.startCapture(message.capture_id);
      return null;
    }
    if (message.event === 'gap' && message.to_pos !== undefined) {
      // 客户端本地丢弃了 [from, to) 的音频（如静音期间不采集）：记为缺口，不补静音冒充完整
      if (message.to_pos > guard.position) guard.markGap(message.to_pos);
      return null;
    }
    // ended / lost：采集停止，当前回合不能再续。未提交的转写只落本地话轮记录（interrupted），不派发模型
    return message.event === 'lost' ? 'device_lost' : 'client_closed';
  }

  /**
   * media_ready：媒体与必要会话真正就绪，登记接通事实。
   * 返回：'invalid'=采集尚未开始；'confirmed'=首次接通；'updated'=后续输出端解锁更新（不重发 connected）。
   */
  markReady(captureId: string, output: 'ready' | 'blocked', detail?: string): 'invalid' | 'confirmed' | 'updated' {
    const { guard, events } = this.deps;
    if (!guard.hasCapture || guard.currentCaptureId !== captureId) {
      this.deps.sendJson({ t: 'error', code: 'capture_not_started', message: 'media_ready 之前必须先开始采集' });
      return 'invalid';
    }
    if (this.confirmed) {
      const nextReady = output === 'ready';
      if (nextReady !== this.outputReady) {
        this.outputReady = nextReady;
        this.deps.log.info(nextReady ? 'output_unblocked' : 'output_blocked', { detail: detail ?? null });
      }
      return 'updated';
    }
    this.confirmed = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.outputReady = output === 'ready';
    if (!this.outputReady) this.deps.log.info('output_blocked', { detail: detail ?? null });
    const event = events.connected(this.outputReady);
    this.connectedEventId = event?.event_id ?? null;
    return 'confirmed';
  }

  dispose(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }
}
