/**
 * 唯一交棒控制器（协议 v3）：判定"这次发言是否已经结束"。
 *
 * 四项职责严格分开：
 * - 采集保完整（CaptureGuard）
 * - VAD 判人声（客户端起声/有声转换，只产生声学事实）
 * - ASR 判文字（识别流；分句 final 只固定片段，不是发送信号）
 * - 本控制器判这次发言是否已经结束
 *
 * 任何一次静音、ASR final 或识别流关闭都不直接映射成"发送给模型"。
 *
 * 语义判定组件（EndpointJudge）是可替换的端口。本构建没有接入真正的语义组件：
 * 默认的 RulesEndpointJudge 是执行稿 7.4 的**耐心退化规则**（degraded=true），只做两件
 * 保守的事——识别本人的明确等待意图、识别明显的未完成续说——其余一律按"不确定"
 * 走保守静音阈值。它不是语义判断能力，界面必须如实显示退化状态。
 */

export type EndpointVerdict = 'complete' | 'incomplete' | 'explicit_wait' | 'uncertain';

export interface EndpointJudgeInput {
  /** 当前草稿（含未固定尾部） */
  text: string;
  /** 已固定的分句文本 */
  definiteText: string;
}

export interface EndpointJudge {
  /** true=不是真正的语义判定组件（耐心退化规则） */
  readonly degraded: boolean;
  judge(input: EndpointJudgeInput): EndpointVerdict;
}

export type HandoffAction = 'wait' | 'handoff' | 'cancel_empty';

export interface HandoffParams {
  completeSilenceMs: number;
  uncertainSilenceMs: number;
  emptyCancelMs: number;
  /** 关闭显式等待/未完成保护，纯静音阈值（HANDOFF_JUDGE=none） */
  timingOnly: boolean;
}

export interface HandoffEvaluation {
  action: HandoffAction;
  /** 交给界面显示的回合状态 */
  state: 'speech' | 'thinking_wait' | 'explicit_wait';
  verdict: EndpointVerdict | 'empty';
  /** 本次判定采用的静音阈值（ms） */
  thresholdMs: number;
}

/** 本人明确要求等待：第一人称、针对当前对话的等待/暂停意图 */
const WAIT_RE = /(等一?下|等下|等等|稍等|等会儿|等一会|让我想(一)?想|我想(一)?想|让我理(一)?理|先别(说|急|接话|说话|出声|打断)|别接话|你先别说|让我缓(一)?缓|让我消化(一)?下)/;
/** 明显未完成的续说标志（分句末尾，含 R03 缺宾语的及物动词/介词短语如"交给。"） */
const CONTINUATION_RE = /(然后|但是|可是|不过|因为|所以|而且|还有|比如|例如|或者|以及|就是|那个|我想说(的是)?|我想|我觉得|我是说|我的意思|当时|结果|加上|另外|要是|如果|哪怕|虽然|接下来|本来|其实|就是说|应该是|可能是|好像是|交给|递给|送给|发给|转给|借给|还给|留给|带给|写给|拿给|卖给|租给|分给|托给|准备把|正准备把|打算把|想要把|把|将|向|往|从|对于|关于|除了|为了|按照|根据|通过|沿着|朝着|对着|冲着|趁着|直到|除非|一旦|只要|准备去|打算去|想要去|正在|刚要|正要)[，,、\s嗯呃啊呢的话]*$/;
/** 明确的交棒口令（不是必需的口令：没有它也按静音阈值交棒） */
const HANDOFF_CUE_RE = /(你(说|讲|来|回答吧|回答|说说|怎么看|觉得呢|说呢)|该你(了|说)|换你说|你说吧|你来讲|好了|行了吧|可以了|就这样吧?|就这样)$|你呢[？?]$/;
/** 第三人称转述/引用：等待意图不是她自己的（含同分句及跨逗号/冒号的前导句，R03） */
const THIRD_PERSON_LEAD = /(他|她|它|他们|她们|老板|妈|爸|妈妈|爸爸|老师|同事|朋友|医生|客服|人家|对方|别人)[^，。！？]{0,6}(让|叫|要|跟|和|对|说|讲|喊|吩咐|嘱咐|告诉)/;
const THIRD_PERSON_BEFORE_LEAD = /(他|她|它|他们|她们|老板|妈|爸|妈妈|爸爸|老师|同事|朋友|医生|客服|人家|对方|别人)[^。！？!?\n]{0,12}(说|讲|喊|叫|让|要|吩咐|嘱咐|告诉|回复|表示)[，,：:\s]*$/;
const SENTENCE_END = /[。！？!?…；;：:]$/;
/** 明确表示未说完的尾标点（省略号、冒号、逗号、顿号） */
const INCOMPLETE_PUNCT_END = /(……|…|\.{2,}|[：:，,、])$/;
const TRAILING_PUNCT = /[。！？!?…；;：:，,、.\s]+$/;

/** 取草稿最后一个分句（按标点与空白切分） */
function lastClause(text: string): string {
  const clauses = text.trim().split(/[，,。！？!?…；;：:、\s]+/).filter((clause) => clause.length > 0);
  return clauses.length > 0 ? clauses[clauses.length - 1]! : '';
}

/**
 * 本人的明确等待意图：只看草稿**最后一个分句**，所以"等一下我想想……好了，你说吧"不会被
 * 前半句的"等一下"卡在等待。引用别人说的"等一下"（有第三人称引导语，或在引号内）不算。
 */
export function detectExplicitWait(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  const clause = lastClause(trimmed);
  if (!WAIT_RE.test(clause)) return false;
  if (THIRD_PERSON_LEAD.test(clause)) return false;
  const before = trimmed.slice(0, trimmed.lastIndexOf(clause));
  // R03：跨逗号/冒号的第三人称转述（如「他说，等一下。」）不属于本人等待意图
  const sameSentenceBefore = before.slice(Math.max(before.lastIndexOf('。'), before.lastIndexOf('！'), before.lastIndexOf('？'), before.lastIndexOf('!'), before.lastIndexOf('?'), before.lastIndexOf('\n')) + 1);
  if (THIRD_PERSON_BEFORE_LEAD.test(sameSentenceBefore)) return false;
  const opens = (before.match(/[“「『‘]/g) ?? []).length;
  const closes = (before.match(/[”」』’]/g) ?? []).length;
  const asciiQuotes = (before.match(/"/g) ?? []).length;
  if (opens > closes || asciiQuotes % 2 === 1) return false; // 等待意图在引号里=转述
  return true;
}

/**
 * 复审 D01：语义未完必须排在自动标点证据之前。
 * 火山 ASR 开启 nlu_punctuate 后会对半句补上「因为……」「我想说的是：」「然后。」等标点，
 * 因此不能因末尾有标点就排除 incomplete：
 * 1) 末尾是省略号/冒号/逗号/顿号（且非明确交棒口令）→ 未完成；
 * 2) 剥去尾标点后，最后分句以续说连接词/未完引导词收尾（且非明确交棒口令）→ 未完成。
 */
export function detectIncomplete(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  const clause = lastClause(trimmed);
  if (HANDOFF_CUE_RE.test(clause)) return false;
  if (INCOMPLETE_PUNCT_END.test(trimmed)) return true;
  const stripped = trimmed.replace(TRAILING_PUNCT, '');
  if (!stripped) return false;
  return CONTINUATION_RE.test(clause) || CONTINUATION_RE.test(stripped);
}

/** 较强完整证据：最后一个分句已被识别固定、以句末标点收尾，或给出明确交棒口令（前提非明确等待/未完成） */
function hasStrongCompletion(input: EndpointJudgeInput): boolean {
  const text = input.text.trim();
  if (!text) return false;
  if (detectExplicitWait(text) || detectIncomplete(text)) return false;
  if (HANDOFF_CUE_RE.test(lastClause(text))) return true;
  const allDefinite = input.definiteText.trim() === text;
  return allDefinite && SENTENCE_END.test(text);
}

/**
 * 耐心退化规则（不是语义判定组件）。按 2026-11-27 裁定的四档：
 * - 明确等待（本人说"先别接话/等我想想"）：继续等，不被静音计时强制发送；
 * - 明显没说完的半句话：到点只重新评估，继续保留回合；
 * - 较强完整证据：约 3 秒静音即可交棒；
 * - 其余未知草稿：约 8 秒静音后交棒。
 */
export class RulesEndpointJudge implements EndpointJudge {
  readonly degraded = true;

  judge(input: EndpointJudgeInput): EndpointVerdict {
    const text = input.text.trim();
    if (!text) return 'uncertain';
    if (detectExplicitWait(text)) return 'explicit_wait';
    if (detectIncomplete(text)) return 'incomplete';
    if (hasStrongCompletion(input)) return 'complete';
    return 'uncertain';
  }
}

/** HANDOFF_JUDGE=none：不做任何文本判断，全部按不确定处理 */
export class TimingOnlyEndpointJudge implements EndpointJudge {
  readonly degraded = true;

  judge(): EndpointVerdict {
    return 'uncertain';
  }
}

export class HandoffController {
  constructor(
    private readonly judge: EndpointJudge,
    private readonly params: HandoffParams
  ) {}

  get degraded(): boolean {
    return this.judge.degraded;
  }

  /**
   * 在某个静音时长点评估一次。结论只对当时的草稿修订与音频位置有效；
   * 重新起声或草稿更新后，调用方必须丢弃旧结论并重新评估。
   */
  evaluate(input: EndpointJudgeInput, silenceMs: number): HandoffEvaluation {
    const text = input.text.trim();
    if (!text) {
      // 没有有效发言：等够空草稿作废窗口再判定误触发（给 ASR 留出返回结果的时间）
      return silenceMs >= this.params.emptyCancelMs
        ? { action: 'cancel_empty', state: 'thinking_wait', verdict: 'empty', thresholdMs: this.params.emptyCancelMs }
        : { action: 'wait', state: 'thinking_wait', verdict: 'empty', thresholdMs: this.params.emptyCancelMs };
    }
    const verdict: EndpointVerdict = this.params.timingOnly ? 'uncertain' : this.judge.judge(input);
    if (verdict === 'explicit_wait' || verdict === 'incomplete') {
      // 明确等待/明显未完成：继续保留回合，不被普通静音计时强制发送
      return {
        action: 'wait',
        state: verdict === 'explicit_wait' ? 'explicit_wait' : 'thinking_wait',
        verdict,
        thresholdMs: Number.POSITIVE_INFINITY
      };
    }
    const thresholdMs = verdict === 'complete' ? this.params.completeSilenceMs : this.params.uncertainSilenceMs;
    return silenceMs >= thresholdMs
      ? { action: 'handoff', state: 'thinking_wait', verdict, thresholdMs }
      : { action: 'wait', state: 'thinking_wait', verdict, thresholdMs };
  }

  /** 下一次需要评估的静音时长点（Infinity=不需要计时器，等重新起声） */
  nextEvaluationIn(input: EndpointJudgeInput, silenceMs: number): number {
    const text = input.text.trim();
    if (!text) return Math.max(0, this.params.emptyCancelMs - silenceMs);
    const verdict: EndpointVerdict = this.params.timingOnly ? 'uncertain' : this.judge.judge(input);
    if (verdict === 'explicit_wait' || verdict === 'incomplete') return Number.POSITIVE_INFINITY;
    const thresholdMs = verdict === 'complete' ? this.params.completeSilenceMs : this.params.uncertainSilenceMs;
    return Math.max(0, thresholdMs - silenceMs);
  }
}
