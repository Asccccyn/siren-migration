/**
 * 转写草稿（一个用户回合内）：按识别流 + provider 分句身份组装，替换而不是追加。
 *
 * - 同一条识别流里，provider 对同一分句的中间结果是**替换**（同 key 改文本）；
 * - 一个回合可以先后有多条识别流（长静音/长发言时滚动），旧流的迟到 final 只能
 *   修正它自己负责的分句，不能覆盖新流的分句；
 * - 真实重复说出的话分句身份不同，都会保留（"对对对"不会被字符串去重掉）。
 * 任何有效修正都推进 revision，使基于旧草稿的端点判断失效。
 */
import type { AsrSegment, TranscriptResult } from '@siren/contracts';

interface StreamSegments {
  segments: AsrSegment[];
  /** 该流是否已收齐终稿（之后的迟到结果不再改变草稿） */
  sealed: boolean;
}

export class TranscriptDraft {
  private readonly streams = new Map<number, StreamSegments>();
  private revisionCount = 0;
  /** 任一条识别流以退化结果（等终稿超时或异常断线）收口：文字可用，但不是完整听取 */
  degraded = false;
  degradedReason: string | null = null;

  get revision(): number {
    return this.revisionCount;
  }

  /** 按分句顺序拼接的当前草稿 */
  get text(): string {
    const parts: string[] = [];
    for (const index of [...this.streams.keys()].sort((a, b) => a - b)) {
      for (const segment of this.streams.get(index)!.segments) {
        if (segment.text) parts.push(segment.text);
      }
    }
    return parts.join('');
  }

  /** 已固定（definite）的分句文本；尾部仍在修订的部分不计入 */
  get definiteText(): string {
    const parts: string[] = [];
    for (const index of [...this.streams.keys()].sort((a, b) => a - b)) {
      for (const segment of this.streams.get(index)!.segments) {
        if (segment.definite && segment.text) parts.push(segment.text);
      }
    }
    return parts.join('');
  }

  hasStream(streamIndex: number): boolean {
    return this.streams.has(streamIndex);
  }

  /** 一条识别流的结果快照（替换语义） */
  applyResult(streamIndex: number, segments: AsrSegment[]): void {
    const entry = this.streams.get(streamIndex);
    if (entry?.sealed) return; // 已收齐终稿的流不再被迟到结果改写
    this.update(streamIndex, normalizeSnapshot(segments), false);
  }

  /** 一条识别流的终稿：固定它负责的分句并封口 */
  sealStream(streamIndex: number, result: TranscriptResult): void {
    const adopted = result.finality === 'degraded' ? normalizeSnapshot(result.segments) :
      result.segments.filter(segment => segment.definite && segment.text);
    this.update(streamIndex, adopted.length ? adopted : result.text ? [
      { key: 'final', text: result.text, definite: result.finality !== 'degraded' }
    ] : [], true);
    if (result.finality === 'degraded') {
      this.degraded = true;
      this.degradedReason = result.degradedReason ?? this.degradedReason ?? 'asr_degraded';
    }
  }

  /** 丢弃一条识别流的草稿（该流失败/作废，且没有可用终稿） */
  dropStream(streamIndex: number): void {
    if (this.streams.delete(streamIndex)) this.revisionCount += 1;
  }

  /** 全部固定后的最终分句（按流序） */
  finalSegments(): Array<AsrSegment & { stream: number }> {
    const out: Array<AsrSegment & { stream: number }> = [];
    for (const index of [...this.streams.keys()].sort((a, b) => a - b)) {
      for (const segment of this.streams.get(index)!.segments) {
        if (segment.definite && segment.text) out.push({ ...segment, key: `${index}:${segment.key}`, stream: index });
      }
    }
    return out;
  }

  private update(index: number, segments: AsrSegment[], sealed: boolean): void {
    const previous = this.streams.get(index);
    const same = previous?.sealed === sealed && previous.segments.length === segments.length &&
      segments.every((s, i) => {
        const old = previous.segments[i]!;
        return s.key === old.key && s.text === old.text && s.definite === old.definite &&
          s.startMs === old.startMs && s.endMs === old.endMs;
      });
    if (same) return;
    this.streams.set(index, { segments: segments.map(s => ({ ...s })), sealed });
    this.revisionCount += 1;
  }
}

/** provider 快照规范化：空文本丢弃；未固定分句只允许出现在末尾（已固定分句之后） */
function normalizeSnapshot(segments: AsrSegment[]): AsrSegment[] {
  const out: AsrSegment[] = [];
  let sawTentative = false;
  for (const segment of segments) {
    if (!segment.text) continue;
    if (!segment.definite) {
      if (sawTentative) continue; // 最多一条未固定尾部
      sawTentative = true;
    }
    out.push(segment);
  }
  return out;
}
