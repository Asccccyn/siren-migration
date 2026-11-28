import { samplesForDuration } from './pcm.ts';

/**
 * PCM16 单声道分帧器：把任意网络块边界的音频攒成固定时长的帧再下发。
 * 网络块不等于音频帧——不足一帧的尾量留到下一块；奇数字节（半个采样点）留在尾部等下一块补齐；
 * 采样率变化时先把上一采样率的尾量按原采样率发完，再换帧长；flush() 补齐最后不足一帧的尾量。
 */
export class Pcm16Framer {
  private pending: Buffer = Buffer.alloc(0);
  private frameBytes: number;
  private emittedBytes = 0;

  constructor(
    private readonly frameMs: number,
    private currentRate: number,
    private readonly onFrame: (frame: Buffer, rate: number) => void
  ) {
    this.frameBytes = samplesForDuration(currentRate, frameMs) * 2;
  }

  /** 当前采样率（已随输入切换）；游标单位是该采样率下的采样帧 */
  get sampleRate(): number {
    return this.currentRate;
  }

  /** 已发出帧的采样帧总数 */
  get emittedSamples(): number {
    return this.emittedBytes >> 1;
  }

  /** 换采样率：上一采样率的尾量先发完，之后的帧按新采样率计 */
  setRate(nextRate: number): void {
    if (nextRate === this.currentRate || !(nextRate > 0)) return;
    this.flush();
    this.currentRate = nextRate;
    this.frameBytes = samplesForDuration(nextRate, this.frameMs) * 2;
  }

  push(audio: Buffer, rate: number = this.currentRate): void {
    if (rate !== this.currentRate) this.setRate(rate);
    if (audio.length === 0) return;
    this.pending = this.pending.length === 0 ? audio : Buffer.concat([this.pending, audio]);
    // 帧永远按完整采样点切：奇数尾字节留给下一块
    const limit = this.pending.length - (this.pending.length % 2);
    let offset = 0;
    while (limit - offset >= this.frameBytes) {
      this.emit(this.pending.subarray(offset, offset + this.frameBytes));
      offset += this.frameBytes;
    }
    if (offset > 0) this.pending = this.pending.subarray(offset);
  }

  /** 结束：把最后不足一帧的尾量整体发出（孤立的半个采样点无法播放，丢弃） */
  flush(): void {
    if (this.pending.length < 2) {
      this.pending = Buffer.alloc(0);
      return;
    }
    const frame = this.pending.length % 2 === 1 ? this.pending.subarray(0, -1) : this.pending;
    this.pending = Buffer.alloc(0);
    this.emit(frame);
  }

  private emit(frame: Buffer): void {
    this.emittedBytes += frame.length;
    this.onFrame(frame, this.currentRate);
  }
}
