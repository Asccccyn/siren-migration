/**
 * 采集保护（协议 v3）：把"已采到的声音先保住"与"何时起声/何时交给 ASR"分开。
 *
 * CaptureGuard 只做一件事：按单调采样位置保留最近一段上行音频（短前置环形缓存），
 * 并能从仍在保留范围内的位置取到连续的 PCM。起声提示（input_start）晚到、ASR 建连慢、
 * 身份判定等待，都只是"稍后来取"，不是"先把声音丢掉"。
 *
 * 位置单位：16k 采样帧（mono PCM16，1 帧 = 2 字节）。通话期间上行持续到达，
 * 所以 pos 恒单调递增；采集实例更换（capture_id 变化）时位置从 0 重新开始。
 */
import { PositionedAudio, type AudioSlice } from './positioned-audio.ts';

export type CaptureRange = AudioSlice;

/** 一帧上行音频覆盖的采样位置范围 [fromPos, toPos) */
export interface CaptureFrameRange {
  fromPos: number;
  toPos: number;
}

export class CaptureGuard {
  private captureId: string | null = null;
  private readonly audio = new PositionedAudio();

  constructor(
    private readonly sampleRate: number,
    private readonly preRollMs: number
  ) {}

  /** 新的采集实例：清空旧代次的音频，位置归零（迟到帧按代次失效） */
  startCapture(captureId: string): void {
    this.captureId = captureId;
    this.audio.clear();
  }

  get currentCaptureId(): string | null {
    return this.captureId;
  }

  get hasCapture(): boolean {
    return this.captureId !== null;
  }

  /** 当前采集位置（采样帧）：下一帧的起点 */
  get position(): number {
    return this.audio.endPosition ?? 0;
  }

  get retainedFrom(): number {
    return this.audio.startPosition ?? this.position;
  }

  /** 上行帧到达：返回它覆盖的采样位置范围 [from, to) */
  append(pcm: Buffer): CaptureFrameRange {
    const range = this.audio.append(pcm, this.position);
    this.audio.trimBefore(this.position - this.preRollSamples());
    return range;
  }

  /** 记录一段缺口（客户端本地丢弃了 position..toPos 的音频）：之后的音频位置按客户端对齐，不补静音冒充完整 */
  markGap(toPos: number): void {
    if (toPos > this.position) this.audio.append(Buffer.alloc(0), toPos);
  }

  /** 取 [fromPos, position) 的音频。fromPos 早于保留范围时从保留范围开始并报告缺失量 */
  sliceFrom(fromPos: number): CaptureRange {
    return this.audio.sliceFrom(fromPos);
  }

  /** 通话结束/静音/采集丢失：立即释放缓存 */
  reset(): void {
    this.captureId = null;
    this.audio.clear();
  }

  private preRollSamples(): number {
    return Math.round((this.sampleRate * this.preRollMs) / 1000);
  }
}
