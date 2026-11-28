/**
 * 表达意图：用户对**当前音频输出**的明确指令。只认明确针对音频的舍弃意图；
 * 引用别人说的"别说了"、讨论这个说法、意图不确定时都不动旧内容。
 */

export type OutputIntent = 'discard' | 'none';

// 复审 D06：仅认明确永久舍弃意图；临时「停一下 / 先停一下 / 安静一下」按普通暂停处理，保留尾句。
const DISCARD_RE = /(别(再)?(说|讲|念|读|继续)(下去|了)?|不用(再)?(说|讲|继续|往下说|往下讲)(了)?|不要(再)?(说|讲|继续|往下说)(了)?|别说(完|下去)?|先别说完|别把刚才(那|这)?(句|段)(话)?(说|讲)完|停下来|停掉|闭嘴|打住|别念了|别出声)/;
const NEGATION_BEFORE = /(不是|没有|没让|没叫我|不需要|不用你|并非|别|不要)[^，。]{0,6}$/;
const THIRD_PERSON_LEAD = /(他|她|它|他们|她们|老板|妈|爸|妈妈|爸爸|老师|同事|朋友|医生|客服)[^，。！？]{0,6}(让|叫|要|跟|和|对|说|吩咐|嘱咐|提醒)/;
/** 讨论这个说法而非下达指令 */
const DISCUSSION_RE = /(什么意思|怎么说|怎么写|这个词|这句话|刚才说|上句|是不是说|你是说|的意思)/;

/**
 * @param text 本次提交的用户转写
 * @param context.hasInterruptedResponse 她开口时是否有被打断、仍有未播内容的回复
 */
export function detectOutputIntent(text: string, context: { hasInterruptedResponse: boolean }): OutputIntent {
  if (!context.hasInterruptedResponse) return 'none';
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 40) return 'none';
  if (DISCUSSION_RE.test(trimmed)) return 'none';
  const match = DISCARD_RE.exec(trimmed);
  if (!match) return 'none';
  const before = trimmed.slice(0, match.index);
  if (NEGATION_BEFORE.test(before)) return 'none';
  if (THIRD_PERSON_LEAD.test(before)) return 'none';
  const opens = (before.match(/[“「『"‘']/g) ?? []).length;
  const closes = (before.match(/[”」』"’]/g) ?? []).length;
  if (opens > closes) return 'none'; // 指令在引号里=转述
  // 指令之外还有别的大段内容（>16 字）：更像一句话的一部分，不确定 → 不删
  const rest = trimmed.slice(match.index + match[0].length).replace(/[，。！？,.!?了啊呀吧呢\s]/g, '');
  if (rest.length > 16) return 'none';
  return 'discard';
}
