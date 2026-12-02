/**
 * 唯一交棒控制器（协议 v3 + C05/C06 语义端点端口）：判定"这次发言是否已经结束"。
 *
 * 四项职责严格分开：
 * - 采集保完整（CaptureGuard）
 * - VAD 判人声（客户端起声/有声转换，只产生声学事实）
 * - ASR 判文字（识别流；分句 final 只固定片段，不是发送信号）
 * - 本控制器判这次发言是否已经结束
 *
 * 任何一次静音、ASR final 或识别流关闭都不直接映射成"发送给模型"。
 *
 * 语义判定组件（EndpointJudge）是可替换端口：
 * - 本地 LiveKit 使用有位置的音频；显式选择的 HTTP 文字服务使用草稿。成功证据才解除退化标志。
 * - 未配置语义组件时使用 RulesEndpointJudge（耐心退化规则，degraded=true），界面如实显示退化状态。
 */

export type EndpointVerdict = 'complete' | 'incomplete' | 'explicit_wait' | 'uncertain';

export interface EndpointJudgeContext {
  /** 本回合起声时对方是否正在播放 */
  startedDuringPlayback?: boolean;
  /** 最近一轮助手回复（供语义端点判断对话上下文） */
  lastAssistantText?: string;
}

export interface EndpointJudgeAudio {
  pcm: Buffer;
  turnSamples: number;
  language: string;
}

export interface EndpointJudgeInput {
  /** 16 kHz mono PCM16LE tail and sample count since the first onset, for local acoustic inference. */
  audio?: EndpointJudgeAudio;
  /** 当前草稿（含未固定尾部） */
  text: string;
  /** 已固定的分句文本 */
  definiteText: string;
  /** 可选对话上下文 */
  context?: EndpointJudgeContext;
}

export interface EndpointJudge {
  readonly audioWindowSamples?: number;
  /** true=不是真正的语义判定组件（耐心退化规则） */
  readonly degraded: boolean;
  judge(input: EndpointJudgeInput): EndpointVerdict;
  /** 可选异步语义判定（如本机 LiveKit v1.1-mini EOU 服务或 OpenAI 兼容轻量模型） */
  finalText?(input: EndpointJudgeInput, language: string, signal: AbortSignal): Promise<EndpointVerdict>;
  judgeAsync?(input: EndpointJudgeInput, signal?: AbortSignal): Promise<EndpointVerdict>;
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

/** 否定前缀（排除「不用暂停」「别等」「不要停」等反向表达） */
const NEGATION_PREFIX_RE = /(不(用|要|必|需要|是要|打算|用再|用先)|别(再|先)?|无需|无须|没必要|不用去)\s*$/;
/** 「等一下/等会儿」作为时间副词（表示"待会儿要做某事"，如「我等一下要出门」「等一下去买菜」），不是要求对方等待 */
const TEMPORAL_WAIT_TAIL_RE = /^(还|就|要|得|会|去|来|再|给|跟|和|把|回|吃|睡|买|看|做|走|出门|开会|上班|下班|打电话|发|洗|写|拿|找|见|忙|有事|有课|过去|回来|出发|打算|准备|可能|应该|需要|想去|想要|想吃|想买|想看|我(要|去|得|会|再|就|给|把|回|想去|想要|打算|准备)|你(要|去|得|会|再|帮|看|发|记得)|咱们|我们)/;
/** 紧接「等一下」后仍属于本人等待/思考意图（如「等一下我想想」「等一下啊」「等一下吧」） */
const WAIT_CONTINUE_RE = /^(啊|呀|哦|哈|吧|呢|嘛|哈|喔|噢|啦|先|让我|我想(一)?想|我理(一)?理|我缓(一)?缓|我消化|我查|我看下|我看一下|我找一下|我确认|别说|先别|稍等)*$/;

/** 本人明确要求等待：第一人称、针对当前对话的等待/暂停意图 */
const DIRECT_WAIT_PREFIX_RE = /^(?:char|char)?(?:请|麻烦|拜托|我(?:想|希望|需要|要))?(?:你)?(?:请|先|再|稍微|稍稍|能不能|可不可以|要)?$/u;
const WAIT_TOKEN_RE = /(等我(?:一下|一会儿?|想想|想一下|说完|讲完)?(?=[啊呀吧哦嘛哈]*$)|等一?下|等下|等等|稍等|等会儿|等一会|让我想(一)?想|我想(一)?想|让我理(一)?理|先别(说|急|接话|说话|出声|打断)|别接话|你先别说|让我缓(一)?缓|让我消化(一)?下)/;
/** 明确要求停播（C05：降音模式升级为真实 floor:pause 的唯一合法触发，排除否定/转述/时间副词） */
const PAUSE_TOKEN_RE = /(停一?下|暂停(一?下)?|先别(说|急|讲|播)|别说了|先停(一?下)?|停住|等一?下|等下|等等|稍等)/;

/** 明显未完成的续说标志（含 C06 缺宾语的动介/处所结构如「住在。」「放在。」「交给。」；排除「识别结果」「现在」「收到」等完整词） */
const CONTINUATION_RE = /(然后|但是|可是|不过|因为|所以|而且|并且|还有|比如|例如|比如说|或者|还是|以及|就是|那个|我想说(的是)?|我想|我觉得|我认为|我是说|我的意思(是)?|当时|加上|另外|要是|如果|假如|哪怕|即使|虽然|尽管|既然|接下来|本来|其实|就是说|也就是说|主要是|应该是|可能是|好像是|打算|准备|想要|想去|正在|刚要|正要|即将|成为|变成|属于|来自|包括|交给|递给|送给|发给|转给|借给|还给|留给|带给|写给|拿给|卖给|租给|分给|托给|准备把|正准备把|打算把|想要把|[住放写摆挂贴落停坐站躺躲藏留装]在|[送寄发搬移]到|[走跑开搬]进|把|将|向|往|从|对于|关于|除了|至于|为了|按照|根据|通过|沿着|朝着|对着|冲着|趁着|直到|除非|一旦|只要|只有|无论|不管)[，,、\s嗯呃啊呢的话]*$/;
/** 仅作为独立分句出现时才算未完引导词（避免把「识别结果。」「检查结果。」误判为连词「结果」） */
const STANDALONE_CONTINUATION_CLAUSE_RE = /^(结果|可是|不过|但是|然后|因为|所以|比如|例如|就是|那个|另外|而且|还有|如果|要是|虽然|否则)[，,、\s嗯呃啊呢的话]*$/;
/** 明确的交棒口令（不是必需的口令：没有它也按静音阈值交棒） */
const HANDOFF_CUE_RE = /(你(说|讲|来|回答吧|回答|说说|怎么看|觉得呢|说呢)|该你(了|说)|换你说|你说吧|你来讲|好了|行了吧|可以了|就这样吧?|就这样)$|你呢[？?]$/;
/** 第三人称转述/引用：等待/暂停意图不是她自己的（含同分句及跨逗号/冒号的前导句，R03/C05） */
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

function isQuotedOrThirdPerson(trimmed: string, clause: string): boolean {
  if (THIRD_PERSON_LEAD.test(clause)) return true;
  const idx = trimmed.lastIndexOf(clause);
  const before = idx >= 0 ? trimmed.slice(0, idx) : '';
  const sameSentenceBefore = before.slice(
    Math.max(
      before.lastIndexOf('。'),
      before.lastIndexOf('！'),
      before.lastIndexOf('？'),
      before.lastIndexOf('!'),
      before.lastIndexOf('?'),
      before.lastIndexOf('\n')
    ) + 1
  );
  if (THIRD_PERSON_BEFORE_LEAD.test(sameSentenceBefore)) return true;
  const opens = (before.match(/[“「『‘]/g) ?? []).length;
  const closes = (before.match(/[”」』’]/g) ?? []).length;
  const asciiQuotes = (before.match(/"/g) ?? []).length;
  return opens > closes || asciiQuotes % 2 === 1;
}

function matchDirectCommandToken(trimmed: string, tokenRe: RegExp): boolean {
  if (!trimmed) return false;
  const clause = lastClause(trimmed);
  if (!clause) return false;
  const match = tokenRe.exec(clause);
  if (!match) return false;
  const token = match[0];
  const prefix = clause.slice(0, match.index);
  const suffix = clause.slice(match.index + token.length).trim();
  if (NEGATION_PREFIX_RE.test(prefix)) return false;
  if (token.startsWith('等我') && !DIRECT_WAIT_PREFIX_RE.test(prefix)) return false;
  if (isQuotedOrThirdPerson(trimmed, clause)) return false;
  // 「等一下/等下/等等/等会儿/等一会/稍等」后接实义动作时是时间副词（如「我等一下要出门」），不是等待/暂停指令
  if (/^(等一?下|等下|等等|等会儿|等一会|稍等)$/.test(token) && suffix.length > 0) {
    if (TEMPORAL_WAIT_TAIL_RE.test(suffix) || !WAIT_CONTINUE_RE.test(suffix)) {
      return false;
    }
  }
  return true;
}

/**
 * 本人的明确等待意图：只看草稿**最后一个分句**，所以"等一下我想想……好了，你说吧"不会被
 * 前半句的"等一下"卡在等待。引用别人、否定表达（"不用等"）和时间副词（"我等一下要出门"）均不算。
 */
export function detectExplicitWait(text: string): boolean {
  return matchDirectCommandToken(text.trim(), WAIT_TOKEN_RE);
}

/**
 * C05：本人的明确停播意图（在 duck 模式下将平滑降音升级为真实 floor:pause）。
 * 只接受末分句中无否定、非转述、非时间副词的直接暂停指令：
 * - 正例：「停一下。」「暂停。」「先别说。」「等一下。」
 * - 反例：「他说，等一下。」「不用暂停，我接着说。」「我等一下要出门。」
 */
export function detectExplicitPause(text: string): boolean {
  return matchDirectCommandToken(text.trim(), PAUSE_TOKEN_RE);
}

/**
 * 复审 D01 + C06：语义未完必须排在自动标点证据之前。
 * ASR 自动标点会对半句补上「因为……」「我想说的是：」「这次旅行我准备住在。」等标点，
 * 因此不能因末尾有标点就排除 incomplete：
 * 1) 末尾是省略号/冒号/逗号/顿号（且非明确交棒口令）→ 未完成；
 * 2) 剥去尾标点后，最后分句以续说连接词、悬空介词或缺宾语动介短语收尾 → 未完成。
 */
export function detectIncomplete(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  const clause = lastClause(trimmed);
  if (HANDOFF_CUE_RE.test(clause)) return false;
  if (INCOMPLETE_PUNCT_END.test(trimmed)) return true;
  const stripped = trimmed.replace(TRAILING_PUNCT, '');
  if (!stripped) return false;
  return STANDALONE_CONTINUATION_CLAUSE_RE.test(clause) || CONTINUATION_RE.test(clause) || CONTINUATION_RE.test(stripped);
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

export interface HttpSemanticJudgeConfig {
  url: string;
  /** auto 按路径选择文字 EOU 服务或兼容 chat/completions 的服务。 */
  mode?: 'auto' | 'eou' | 'openai';
  model?: string;
  token?: string;
  timeoutMs?: number;
  completeThreshold?: number;
  incompleteThreshold?: number;
  fetchImpl?: typeof fetch;
}

function parseVerdictWord(raw: string): EndpointVerdict | null {
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'complete' || normalized === 'incomplete' || normalized === 'explicit_wait' || normalized === 'uncertain') {
    return normalized;
  }
  const matched = normalized.match(/\b(explicit_wait|incomplete|complete|uncertain)\b/);
  return matched ? (matched[1] as EndpointVerdict) : null;
}

/**
 * 显式选择的文字判定服务，当前可用状态由有效响应确认。
 * 同时兼容：
 * - 基于文本的 EOU 概率服务（返回 eou_probability 或 verdict）
 * - OpenAI 兼容小模型端点（`/v1/chat/completions`）
 * 单次请求有明确期限，失败返回 uncertain，由唯一控制器保留发言。
 */
export class HttpSemanticEndpointJudge implements EndpointJudge {
  degraded = true;
  private readonly fallback = new RulesEndpointJudge();
  private readonly mode: 'auto' | 'eou' | 'openai';
  private readonly timeoutMs: number;
  private readonly completeThreshold: number;
  private readonly incompleteThreshold: number;
  private readonly fetchFn: typeof fetch;

  constructor(private readonly config: HttpSemanticJudgeConfig) {
    this.mode = config.mode ?? 'auto';
    this.timeoutMs = Math.max(50, config.timeoutMs ?? 400);
    this.completeThreshold = config.completeThreshold ?? 0.65;
    this.incompleteThreshold = config.incompleteThreshold ?? 0.25;
    this.fetchFn = config.fetchImpl ?? fetch;
  }

  judge(input: EndpointJudgeInput): EndpointVerdict {
    return this.fallback.judge(input);
  }

  async judgeAsync(input: EndpointJudgeInput, signal?: AbortSignal): Promise<EndpointVerdict> {
    const text = input.text.trim();
    if (!text) return 'uncertain';
    // 明确等待意图先本地快判，不冒被概率模型误放行的风险
    if (detectExplicitWait(text)) return 'explicit_wait';
    if (signal?.aborted) return 'uncertain';

    const isOpenAi = this.mode === 'openai' || (this.mode === 'auto' && /\/chat\/completions\/?$/.test(this.config.url));
    const timeoutSignal = AbortSignal.timeout(this.timeoutMs);
    const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;

    try {
      const headers: Record<string, string> = { 'content-type': 'application/json' };
      if (this.config.token) headers.authorization = `Bearer ${this.config.token}`;
      const messages: Array<{ role: 'assistant' | 'user'; content: string }> = [];
      if (input.context?.lastAssistantText) {
        messages.push({ role: 'assistant', content: input.context.lastAssistantText.slice(-300) });
      }
      messages.push({ role: 'user', content: text });

      const body = isOpenAi
        ? {
            ...(this.config.model ? { model: this.config.model } : {}),
            temperature: 0,
            max_tokens: 16,
            messages: [
              {
                role: 'system',
                content:
                  'Classify whether the Chinese speaker has finished their turn. Reply with exactly one label: complete, incomplete, explicit_wait, or uncertain.'
              },
              ...messages
            ]
          }
        : {
            text,
            definite_text: input.definiteText,
            language: 'zh-CN',
            messages,
            ...(input.context?.startedDuringPlayback !== undefined
              ? { started_during_playback: input.context.startedDuringPlayback }
              : {})
          };

      const res = await this.fetchFn(this.config.url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: combinedSignal
      });
      if (!res.ok) throw new Error('endpoint_unavailable');
      const data = (await res.json()) as Record<string, unknown>;

      if (signal?.aborted) return 'uncertain';
      this.degraded = false;
      if (typeof data.verdict === 'string') {
        const parsed = parseVerdictWord(data.verdict);
        if (parsed) return parsed;
      }
      const prob =
        typeof data.eou_probability === 'number'
          ? data.eou_probability
          : typeof data.probability === 'number'
            ? data.probability
            : typeof data.score === 'number'
              ? data.score
              : null;
      if (prob !== null && Number.isFinite(prob)) {
        if (prob >= this.completeThreshold) return 'complete';
        if (prob <= this.incompleteThreshold) return 'incomplete';
        return 'uncertain';
      }
      const choices = data.choices as Array<{ message?: { content?: unknown } }> | undefined;
      const content = choices?.[0]?.message?.content;
      if (typeof content === 'string') {
        const parsed = parseVerdictWord(content);
        if (parsed) return parsed;
      }
      throw new Error('invalid_endpoint_evidence');
    } catch {
      if (!signal?.aborted) this.degraded = true;
      return 'uncertain';
    }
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

  get audioWindowSamples(): number | undefined {
    return this.judge.audioWindowSamples;
  }

  get hasAsyncJudge(): boolean {
    return !this.params.timingOnly && typeof this.judge.judgeAsync === 'function';
  }

  async confirmFinalText(input: EndpointJudgeInput, language: string, signal: AbortSignal): Promise<EndpointVerdict> {
    const guard = this.judge.judge(input);
    if (guard === 'explicit_wait' || guard === 'incomplete') return guard;
    if (HANDOFF_CUE_RE.test(lastClause(input.text)) && !isQuotedOrThirdPerson(input.text, lastClause(input.text))) return 'complete';
    return this.judge.finalText ? this.judge.finalText(input, language, signal) : 'complete';
  }

  /** 按给定 verdict 计算当前静音时长下的动作（供同步规则与异步语义缓存共用） */
  evaluateVerdict(verdict: EndpointVerdict, silenceMs: number): HandoffEvaluation {
    if (verdict === 'explicit_wait' || verdict === 'incomplete') {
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

  /**
   * 在某个静音时长点评估一次。结论只对当时的草稿修订与音频位置有效；
   * 重新起声或草稿更新后，调用方必须丢弃旧结论并重新评估。
   */
  evaluate(input: EndpointJudgeInput, silenceMs: number, overrideVerdict?: EndpointVerdict): HandoffEvaluation {
    const text = input.text.trim();
    if (!text && this.audioWindowSamples && overrideVerdict === 'complete') {
      return { action: 'handoff', state: 'thinking_wait', verdict: 'complete', thresholdMs: 0 };
    }
    if (!text) {
      // 没有有效发言：等够空草稿作废窗口再判定误触发（给 ASR 留出返回结果的时间）
      return silenceMs >= this.params.emptyCancelMs
        ? { action: 'cancel_empty', state: 'thinking_wait', verdict: 'empty', thresholdMs: this.params.emptyCancelMs }
        : { action: 'wait', state: 'thinking_wait', verdict: 'empty', thresholdMs: this.params.emptyCancelMs };
    }
    if (this.audioWindowSamples || (this.hasAsyncJudge && this.degraded)) {
      const guard = this.judge.judge(input);
      if (guard === 'explicit_wait' || guard === 'incomplete') return this.evaluateVerdict(guard, silenceMs);
      // VAD has already confirmed silence. Positive acoustic evidence can hand off immediately.
      // A failed or inconclusive prediction never turns into a time-only commit.
      const direct = HANDOFF_CUE_RE.test(lastClause(text)) && !isQuotedOrThirdPerson(text, lastClause(text));
      const done = direct || overrideVerdict === 'complete';
      return { action: done ? 'handoff' : 'wait', state: 'thinking_wait',
        verdict: done ? 'complete' : (overrideVerdict ?? 'uncertain'), thresholdMs: done ? 0 : Infinity };
    }
    const verdict: EndpointVerdict = this.params.timingOnly ? 'uncertain' : (overrideVerdict ?? this.judge.judge(input));
    return this.evaluateVerdict(verdict, silenceMs);
  }

  /** 异步语义判定（未配置异步 judge 时直接走同步 judge） */
  async judgeVerdictAsync(input: EndpointJudgeInput, signal?: AbortSignal): Promise<EndpointVerdict> {
    if (this.params.timingOnly) return 'uncertain';
    const text = input.text.trim();
    if (!text && !this.audioWindowSamples) return 'uncertain';
    if (this.judge.judgeAsync) {
      return this.judge.judgeAsync(input, signal);
    }
    return this.judge.judge(input);
  }

  async evaluateAsync(input: EndpointJudgeInput, silenceMs: number, signal?: AbortSignal): Promise<HandoffEvaluation> {
    const text = input.text.trim();
    if (!text) return this.evaluate(input, silenceMs);
    const verdict = await this.judgeVerdictAsync(input, signal);
    return this.evaluateVerdict(verdict, silenceMs);
  }

  /** 下一次需要评估的静音时长点（Infinity=不需要计时器，等重新起声） */
  nextEvaluationIn(input: EndpointJudgeInput, silenceMs: number, overrideVerdict?: EndpointVerdict): number {
    const text = input.text.trim();
    if (!text) return Math.max(0, this.params.emptyCancelMs - silenceMs);
    if (this.audioWindowSamples) return this.evaluate(input, silenceMs, overrideVerdict).thresholdMs;
    const verdict: EndpointVerdict = this.params.timingOnly ? 'uncertain' : (overrideVerdict ?? this.judge.judge(input));
    if (verdict === 'explicit_wait' || verdict === 'incomplete') return Number.POSITIVE_INFINITY;
    const thresholdMs = verdict === 'complete' ? this.params.completeSilenceMs : this.params.uncertainSilenceMs;
    return Math.max(0, thresholdMs - silenceMs);
  }
}
