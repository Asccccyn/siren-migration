/**
 * 下行链路（协议 v3）：本通话向客户端发帧的唯一出口，以及在途工作的登记。
 *
 * - sendJson / sendPcm：会话收口后不再发任何帧；PCM 发送前检查 WS 缓冲，超过上限即报告背压故障
 *   （网络停滞时不留 zombie 会话）；
 * - own / settled：登记需要等到底的异步工作（存盘、合成退出），通话收尾时等它们结束。
 *
 * 声音与文字的时序归各状态模块；这里只管"这条连接现在能不能发、还有什么没做完"。
 */
import type { ServerWsMessage } from '@siren/contracts';
import { errorFields, type Logger } from '@siren/telemetry';
import type { PcmFrameHeader } from './output-plan.ts';

export class CallDownlink {
  /** 需要等到底的异步工作；结束处理可能继续登记音频保存/TTS 退出任务 */
  private readonly pendingWork = new Set<Promise<unknown>>();

  constructor(
    private readonly log: Logger,
    private readonly deps: {
      send: (data: string, binary?: Buffer) => void;
      bufferedAmount: () => number;
      maxBufferedBytes: number;
      /** 会话已终结：之后不再发任何帧 */
      isEnded(): boolean;
      /** 会话正在收口或已终结：不再发音频 */
      isClosing(): boolean;
      /** WS 缓冲超限：由会话按背压故障收口 */
      onBackpressureOverflow(buffered: number): void;
    }
  ) {}

  sendJson(message: ServerWsMessage): void {
    if (this.deps.isEnded()) return;
    this.deps.send(JSON.stringify(message));
  }

  /** 发一帧音频（PCM 头 + 二进制）。返回 false=连接已不可写，或已触发背压故障收口 */
  sendPcm(header: PcmFrameHeader, audio: Buffer): boolean {
    if (this.deps.isClosing()) return false;
    const buffered = this.deps.bufferedAmount();
    if (buffered > this.deps.maxBufferedBytes) {
      this.log.error('ws_backpressure_overflow', { buffered });
      // 网络停滞：完整 teardown（取消/落库/吊销 token/移除注册），不留 zombie session
      this.deps.onBackpressureOverflow(buffered);
      return false;
    }
    this.sendJson({ t: 'pcm', ...header });
    this.deps.send('binary', audio);
    return true;
  }

  /** 登记一件需要等到底的异步工作（失败只记日志，不影响通话其它部分） */
  own<T>(work: Promise<T>): Promise<T> {
    this.pendingWork.add(work);
    void work.then(
      () => { this.pendingWork.delete(work); },
      (error) => { this.pendingWork.delete(work); this.log.warn('call_work_failed', errorFields(error)); }
    );
    return work;
  }

  /** 等全部在途工作结束（关闭后不再接纳新输入） */
  async settled(): Promise<void> {
    while (this.pendingWork.size > 0) await Promise.allSettled([...this.pendingWork]);
  }
}
