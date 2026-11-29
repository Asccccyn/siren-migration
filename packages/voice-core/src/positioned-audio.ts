/**
 * 带采样位置的音频容器：按到达顺序保存 PCM，并能从任意仍在保留范围内的位置取回。
 *
 * - append 必须携带该帧的起始采样位置；位置不连续（静音/采集中断期间没有音频）时
 *   记录为缺口，切片不会跨缺口拼接，缺口量如实返回；
 * - 单位：采样帧（mono PCM16，1 帧 = 2 字节）。
 * 环形前置缓存、用户回合音频、环境分析窗口都用它，切片语义只有这一处实现。
 */

export interface AudioSlice {
  audio: Buffer;
  /** 实际取到的起点（requested 早于保留范围时=保留范围起点） */
  actualFromPos: number;
  /** 请求范围内缺失的采样帧数：被淘汰的开头 + 中途缺口 */
  missingSamples: number;
  toPos: number;
}

const EMPTY: AudioSlice = { audio: Buffer.alloc(0), actualFromPos: 0, missingSamples: 0, toPos: 0 };

export class PositionedAudio {
  private chunks: Buffer[] = [];
  /** 每块覆盖的采样范围 [start, end)；零长度块表示此处有缺口 */
  private ranges: Array<[number, number]> = [];
  private bytes = 0;
  private endPos: number | null = null;

  get endPosition(): number | null {
    return this.endPos;
  }

  get byteLength(): number {
    return this.bytes;
  }

  get startPosition(): number | null {
    return this.ranges.length > 0 ? this.ranges[0]![0] : null;
  }

  /** 追加一帧；fromPos 必须等于上一帧的结束位置，否则之间记为缺口 */
  append(pcm: Buffer, fromPos: number): { fromPos: number; toPos: number } {
    const samples = pcm.length >> 1;
    const toPos = fromPos + samples;
    if (this.endPos !== null && fromPos < this.endPos) {
      throw new Error(`non-monotonic audio append: ${fromPos} < ${this.endPos}`);
    }
    if (this.endPos !== null && fromPos > this.endPos) {
      this.chunks.push(Buffer.alloc(0));
      this.ranges.push([this.endPos, fromPos]);
    }
    if (samples > 0) {
      this.chunks.push(pcm);
      this.ranges.push([fromPos, toPos]);
      this.bytes += pcm.length;
    }
    this.endPos = toPos;
    return { fromPos, toPos };
  }

  /** Clip the model's causal window to the most recent contiguous audio after a capture gap. */
  contiguousTail(fromPos: number, toPos: number): AudioSlice {
    for (let i = this.ranges.length - 1; i >= 0; i--) {
      const [start, end] = this.ranges[i]!;
      if (end <= fromPos) break;
      if (start < toPos && this.chunks[i]!.length === 0) {
        fromPos = Math.max(fromPos, end);
        break;
      }
    }
    return this.sliceRange(fromPos, toPos);
  }

  /** 取 [fromPos, end) 的音频 */
  sliceFrom(fromPos: number): AudioSlice {
    if (this.endPos === null) return { ...EMPTY, actualFromPos: fromPos, toPos: fromPos };
    return this.sliceRange(fromPos, this.endPos);
  }

  /** 取 [fromPos, toPos) 有界区间的音频（C12：仅核验新增声音区间或截取已确认本人边界） */
  sliceRange(fromPos: number, toPos: number): AudioSlice {
    if (this.endPos === null) return { ...EMPTY, actualFromPos: fromPos, toPos: fromPos };
    const requested = Math.max(0, Math.floor(fromPos));
    const clampedEnd = Math.min(this.endPos, Math.max(requested, Math.floor(toPos)));
    const actualFromPos = Math.max(requested, this.ranges[0]![0]);
    if (actualFromPos >= clampedEnd) {
      return { audio: Buffer.alloc(0), actualFromPos, missingSamples: Math.max(0, actualFromPos - requested), toPos: clampedEnd };
    }
    const parts: Buffer[] = [];
    let missing = actualFromPos - requested;
    for (let i = 0; i < this.chunks.length; i++) {
      const [start, end] = this.ranges[i]!;
      const overlapFrom = Math.max(start, actualFromPos);
      const overlapTo = Math.min(end, clampedEnd);
      if (overlapTo <= overlapFrom) continue;
      const chunk = this.chunks[i]!;
      if (chunk.length === 0) {
        missing += overlapTo - overlapFrom; // 缺口标记
      } else if (overlapFrom === start && overlapTo === end) {
        parts.push(chunk);
      } else {
        parts.push(chunk.subarray((overlapFrom - start) * 2, (overlapTo - start) * 2));
      }
    }
    return {
      audio: parts.length === 1 ? parts[0]! : Buffer.concat(parts),
      actualFromPos,
      missingSamples: missing,
      toPos: clampedEnd
    };
  }

  /** 释放 pos 之前的音频（保留范围起点之后） */
  trimBefore(pos: number): void {
    while (this.chunks.length > 0 && this.ranges[0]![1] <= pos) {
      this.bytes -= this.chunks[0]!.length;
      this.chunks.shift();
      this.ranges.shift();
    }
  }

  clear(): void {
    this.chunks = [];
    this.ranges = [];
    this.bytes = 0;
    this.endPos = null;
  }
}
