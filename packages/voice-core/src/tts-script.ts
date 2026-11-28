/**
 * 表达归一化：把模型文本里的情绪/动作标签先归一化为统一的表达指示（VoiceStyle.direction /
 * ttsScript），再由各 provider 映射到自己的参数。不同引擎的标签不通用，所以映射只在 provider 内发生。
 *
 * - 用户可见的 text 永远是模型原文；
 * - 交给 TTS 的是 ttsScript：标签被移除或改写，不会把"[笑]"念成括号文本；
 * - provider 不支持表达指示时，标签同样不进语音，并在结果里如实列为 unsupported。
 */

export interface NormalizedScript {
  /** 交给 TTS 的文本（标签已处理） */
  ttsScript: string;
  /** 归一化后的表达指示（中文短语，provider 自行映射；null=没有标签指示） */
  direction: string | null;
  /** 文本里出现过、但没有任何已知映射的标签（不朗读，如实回报） */
  unknownTags: string[];
  /** 识别出的标签原始写法 */
  tags: string[];
}

/** 标签 → 表达指示。只收"怎么说"的标签；不收任何内容类括号（如列表序号）。 */
const TAG_DIRECTIONS: Record<string, string> = {
  笑: '带一点笑意',
  轻笑: '轻轻笑一下',
  微笑: '带着微笑',
  含笑: '含着笑意说',
  笑着说: '笑着说',
  轻声: '轻声说',
  小声: '小声一点',
  压低声音: '压低声音',
  认真: '认真地说',
  严肃: '语气严肃一些',
  温柔: '温柔地说',
  轻柔: '轻柔地说',
  叹气: '轻轻叹了口气',
  叹息: '轻轻叹息',
  停顿: '稍作停顿',
  开心: '开心地说',
  高兴: '高兴地说',
  难过: '有点难过',
  低落: '语气低落',
  生气: '有些生气',
  惊讶: '有些惊讶',
  困: '有点困倦',
  困倦: '带着困意',
  调侃: '带点调侃',
  打趣: '带点打趣',
  撒娇: '带点撒娇',
  哽咽: '有些哽咽',
  哭: '带着哭腔',
  无奈: '有些无奈',
  害羞: '有点害羞',
  不好意思: '有点不好意思'
};

const TAG_RE = /\[([^[\]\n]{1,8})\]|【([^【】\n]{1,8})】|（([^（）\n]{1,8})）|\*([^*\n]{1,8})\*/g;

export function normalizeTtsScript(text: string): NormalizedScript {
  const directions: string[] = [];
  const unknownTags: string[] = [];
  const tags: string[] = [];
  const ttsScript = text.replace(TAG_RE, (whole, a: string | undefined, b: string | undefined, c: string | undefined, d: string | undefined) => {
    const inner = (a ?? b ?? c ?? d ?? '').trim();
    const key = inner.replace(/说|道|着|地|的|：|:/g, '').trim() || inner;
    const direction = TAG_DIRECTIONS[inner] ?? TAG_DIRECTIONS[key];
    tags.push(whole);
    if (direction) {
      if (!directions.includes(direction)) directions.push(direction);
      return '';
    }
    // 括号内容没有任何已知映射：整体不朗读，但如实记为未知标签
    unknownTags.push(whole);
    return '';
  }).replace(/\s{2,}/g, ' ').trim();
  return {
    ttsScript,
    direction: directions.length > 0 ? directions.join('，') : null,
    unknownTags,
    tags
  };
}

/**
 * 把模型可能写出的"动作叙述"挡在语音之外：整句都是方括号/星号动作时没有可朗读内容。
 * 返回 true=该片段不应合成（例如 "[轻轻抱住你]"）。
 */
export function isUnspeakableSegment(text: string): boolean {
  return normalizeTtsScript(text).ttsScript.length === 0;
}
