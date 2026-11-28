/**
 * 流式文本分段器（协议 v3）。
 *
 * 流式模型、逐段合成、PCM 流播放是三个层次：这里的产物是"一个已经确定的文本片段"，
 * 每个片段独立进入合成，输出顺序由片段在回复内的 sequence 决定。
 *
 * - 遇到稳定句末（。！？…；换行）立即切；
 * - 超过软目标后，在靠后的软停顿处切（短句/从句先出声，不等整段说完）；
 * - 没有标点的长段按硬上限安全切分，不无限等，也不丢超长后缀；
 * - 不在 `[...]`、`（...）` 等标签/括号内部切（标签要整体交给表达归一化）。
 */
const TERMINATORS = new Set(['。', '！', '？', '；', '…', '!', '?', ';', '\n']);
const SOFT_BREAKS = new Set(['，', ',', '、', '：', ':', ' ', '）', ')', '”', '"', '」', '》']);
const OPENERS = new Set(['[', '【', '（', '(', '「', '“', '*']);
const CLOSERS: Record<string, string> = {
  '[': ']', '【': '】', '（': '）', '(': ')', '「': '」', '“': '”', '*': '*'
};

export interface SentenceSplitterOptions {
  /** 软目标：缓冲达到该长度后优先在软停顿处切（字符） */
  softChars?: number;
  /** 硬上限：没有任何可切位置时的最大片段长度（字符） */
  maxChars?: number;
}

export class SentenceSplitter {
  private buffer = '';
  private readonly softChars: number;
  private readonly maxChars: number;

  constructor(options: SentenceSplitterOptions = {}) {
    this.maxChars = Math.max(1, options.maxChars ?? 120);
    // 软目标不能超过硬上限：否则"超长"永远不会触发
    this.softChars = Math.min(options.softChars ?? 40, this.maxChars);
  }

  push(delta: string): string[] {
    if (!delta) return [];
    this.buffer += delta;
    return this.drain();
  }

  /** 流结束时取出剩余内容 */
  flush(): string {
    const rest = this.buffer.trim();
    this.buffer = '';
    return rest;
  }

  get pendingLength(): number {
    return this.buffer.length;
  }

  private drain(): string[] {
    const out: string[] = [];
    // 1) 句末切分（连续同类终止符合并，如 "……"、"！！"）
    for (;;) {
      const cut = this.findTerminator();
      if (cut === null) break;
      const sentence = this.buffer.slice(0, cut.length).trim();
      this.buffer = this.buffer.slice(cut.length);
      if (sentence) out.push(sentence);
    }
    // 2) 软目标：达到软目标后在靠后的软停顿处切
    if (this.buffer.length >= this.softChars) {
      const cut = this.findSoftBreak(this.softChars);
      if (cut > 0) {
        const sentence = this.buffer.slice(0, cut).trim();
        this.buffer = this.buffer.slice(cut);
        if (sentence) out.push(sentence);
      }
    }
    // 3) 硬上限：仍超长则强制切（优先软停顿，否则硬截）
    while (this.buffer.length > this.maxChars) {
      const cut = this.findSoftBreak(this.maxChars);
      const at = cut > 0 ? cut : this.safeHardCut(this.maxChars);
      const sentence = this.buffer.slice(0, at).trim();
      this.buffer = this.buffer.slice(at);
      if (sentence) out.push(sentence);
    }
    return out;
  }

  /** 返回第一个不在括号/标签内的句末符号及其长度（含其后的同类符号）；没有返回 null */
  private findTerminator(): { length: number } | null {
    let expectedCloser: string | null = null;
    for (let i = 0; i < this.buffer.length; i++) {
      const ch = this.buffer[i]!;
      if (expectedCloser === null && TERMINATORS.has(ch)) {
        let length = i + 1;
        // 连续同类终止符合并；省略号按单个字符合并
        while (length < this.buffer.length && this.buffer[length] === ch && ch !== '\n') length++;
        return { length };
      }
      if (expectedCloser !== null && ch === expectedCloser) {
        expectedCloser = null;
      } else if (expectedCloser === null && OPENERS.has(ch)) {
        const closer: string = CLOSERS[ch] ?? ch;
        // 只有在合理标签/括号跨度内存在闭合符时才视为配对，避免孤立的 '*' 或 '(' 锁死整段切分
        const closeAt = this.buffer.indexOf(closer, i + 1);
        if (closeAt > i && closeAt - i <= this.maxChars) expectedCloser = closer;
      }
    }
    return null;
  }

  /** 从 limit 附近向前找软停顿；找不到返回 -1 */
  private findSoftBreak(limit: number): number {
    const window = this.buffer.slice(0, limit);
    let expectedCloser: string | null = null;
    let cut = -1;
    for (let i = 0; i < window.length; i++) {
      const ch = window[i]!;
      if (expectedCloser === null && SOFT_BREAKS.has(ch)) cut = i + 1;
      if (expectedCloser !== null && ch === expectedCloser) {
        expectedCloser = null;
      } else if (expectedCloser === null && OPENERS.has(ch)) {
        const closer: string = CLOSERS[ch] ?? ch;
        const closeAt = this.buffer.indexOf(closer, i + 1);
        if (closeAt > i && closeAt - i <= this.maxChars) expectedCloser = closer;
      }
    }
    return cut > limit / 3 ? cut : -1;
  }

  /** 硬截：不在有闭合的短括号/标签内部截断；绝不因超长未闭合括号无限越界 */
  private safeHardCut(limit: number): number {
    let expectedCloser: string | null = null;
    const maxExtra = Math.min(32, Math.max(8, Math.floor(limit / 2)));
    for (let i = 0; i < this.buffer.length; i++) {
      const ch = this.buffer[i]!;
      if (expectedCloser !== null && ch === expectedCloser) {
        expectedCloser = null;
      } else if (expectedCloser === null && OPENERS.has(ch)) {
        const closer: string = CLOSERS[ch] ?? ch;
        const closeAt = this.buffer.indexOf(closer, i + 1);
        if (closeAt > i && closeAt - i <= maxExtra) expectedCloser = closer;
      }
      if (i + 1 >= limit && expectedCloser === null) return i + 1;
      if (i + 1 >= limit + maxExtra) return limit;
    }
    return limit;
  }
}

/** 把 delta 流转换成片段流的辅助函数 */
export async function* streamSentences(
  deltas: AsyncIterable<string>,
  splitter: SentenceSplitter
): AsyncGenerator<string> {
  for await (const delta of deltas) {
    for (const sentence of splitter.push(delta)) {
      yield sentence;
    }
  }
  const rest = splitter.flush();
  if (rest) yield rest;
}
