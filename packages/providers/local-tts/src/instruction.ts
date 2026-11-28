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

/** 自由文本指示优先（如"轻声、带笑意"）；否则按情绪；两者都没有返回 undefined（服务用默认指示） */
export function buildInstruction(style: VoiceStyle, defaultDirection?: string): string | undefined {
  const direction = style.direction?.trim() || defaultDirection?.trim();
  if (direction) return `用普通话，${direction.replace(/[。.]$/, '')}地说，吐字清楚自然。`;
  return emotionInstruction(style.emotion);
}
