/**
 * 表达指示映射：Siren 的情绪枚举 / 自由文本指示 → 本地服务的 `instruction`。
 * 这是 provider 内部的映射，不是跨引擎通用的标签。
 */
import type { SirenEmotion, VoiceStyle } from '@siren/contracts';

const EMOTION_INSTRUCTION: Record<SirenEmotion, string> = {
  neutral: '用平静、自然的语气说。',
  warm: '用温柔、亲近的语气说。',
  happy: '用开心、明快的语气说。',
  sad: '用低落、缓慢的语气说。',
  angry: '用有些生气、收紧的语气说。',
  teasing: '用带一点调侃和笑意的语气说。',
  sleepy: '用困倦、慵懒的语气说。',
  excited: '用兴奋、有精神的语气说。',
  surprised: '用惊讶的语气说。'
};

export function emotionInstruction(emotion: SirenEmotion): string {
  return EMOTION_INSTRUCTION[emotion] ?? EMOTION_INSTRUCTION.neutral;
}

/** Breeze accepts native audio tags in the spoken text, independently of voice identity. */
export function breezeSpeechText(text: string, direction?: string): string {
  const cues = text.replace(/\[(笑|笑出来|笑出声|轻笑|轻笑一下)\]|【(笑|笑出来|笑出声|轻笑|轻笑一下)】|（(笑|笑出来|笑出声|轻笑|轻笑一下)）/gu,
    (_whole, square, bracket, paren) => (square ?? bracket ?? paren).startsWith('轻') ? '(chuckles)' : '(laughs)');
  const performLaugh = direction?.split(/[，,。；;！？!?]/u).some(clause =>
    /轻笑|含笑|带笑|微笑|笑意|笑出来|笑出声|笑一下|忍不住笑|笑着|^\s*笑\s*$/u.test(clause)
      && !/(?:不要|别|不许|不能|不带|没有|避免|禁止)[^，。；]{0,10}笑/u.test(clause));
  if (!performLaugh) return cues;
  // “……噗，说完我自己都想笑” is a laugh with a matching performance direction.
  // Boundaries leave quoted pronunciation, words such as 噗通 and ordinary prose intact.
  return cues.replace(/(^|[，,。.!！?？…；;、\n])([ \t]*)噗(?=[ \t]*(?:$|[，,。.!！?？…；;、\n]))/gu, '$1$2(chuckles)');
}

/** 自由文本指示优先（如"轻声、带笑意"）；否则按情绪；两者都没有返回 undefined（服务用默认指示） */
export function buildInstruction(style: VoiceStyle, defaultDirection?: string): string | undefined {
  const direction = style.direction?.trim() || defaultDirection?.trim();
  if (direction) return `用普通话自然表达。${direction.replace(/[。.]$/, '')}。`;
  return emotionInstruction(style.emotion);
}
