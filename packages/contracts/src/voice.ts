/**
 * Siren 语音领域核心协议。
 * 所有 Provider、业务层、传输层共享的类型都在这里定义，禁止散落复制。
 */

/** Siren 统一内部情绪枚举（规范第 9 节），Provider Adapter 负责映射到具体供应商参数 */
export const SIREN_EMOTIONS = [
  'neutral',
  'warm',
  'happy',
  'sad',
  'angry',
  'teasing',
  'sleepy',
  'excited',
  'surprised'
] as const;

export type SirenEmotion = (typeof SIREN_EMOTIONS)[number];

/** 统一 Voice Style */
export interface VoiceStyle {
  emotion: SirenEmotion;
  /** 情绪强度 0~1，Provider 可映射为 emotion_scale / style */
  intensity?: number;
  /** 语速，1.0 为正常 */
  speed?: number;
  /**
   * 表达指示（轻声、含笑、认真等）。音色身份与说话语气分开：指示只调整既定音色下的表达。
   * 是否生效由 provider 决定；不支持的指示必须经 TtsAudioResult.unsupported 回报，不得静默丢弃后宣称生效。
   */
  direction?: string;
}

/** Provider 类型。local=本机推理服务（独立进程，经 HTTP 提供同一合成能力）。 */
export type ProviderKind = 'volc' | 'elevenlabs' | 'local' | 'mock';

/**
 * 声音来源 recipe（声音档案的 provider 映射）。本地服务的 voice_id / 编码音色只是可重建的缓存，
 * 声音身份由这里的来源资产 + 模型版本决定。
 */
export type VoiceRecipe =
  | {
      kind: 'design';
      /** 生成该音色的自然语言描述（来源信息，不单独承担声音身份恢复） */
      description: string;
      seed: number;
      /** 选定服务实现的模型 revision */
      modelRevision: string;
      /** Siren 持久资产：设计产物的参考音频（wav） */
      referenceAssetId: string;
      /** 参考音频的准确参考文本 */
      referenceText: string;
    }
  | {
      kind: 'clone';
      modelRevision: string;
      referenceAssetId: string;
      referenceText: string;
    };

/** provider 的声音能力（以实际服务支持为准，不以字段存在为准） */
export interface VoiceCapabilities {
  /** 由描述生成音色（Voice Design） */
  voiceDesign: boolean;
  /** 用参考音频及文本固定音色（Voice Clone） */
  voiceClone: boolean;
  /** 既定音色下的表达指示（Voice Direction） */
  direction: boolean;
  /** 自由文本表达指示（如 [轻声] 标签） */
  taggedDirection: boolean;
}

/** 语音档案（config/voices/*.json），Voice ID 只允许出现在配置里 */
export interface VoiceProfile {
  id: string;
  displayName: string;
  language: string;
  provider: ProviderKind;
  /** 供应商音色 ID；为空时回退到环境变量（如 VOLC_VOICE_ID） */
  voiceId: string;
  defaultEmotion: SirenEmotion;
  defaultSpeed: number;
  /** 情绪到供应商参数的覆盖映射（可选），结构由 Provider 自行解释 */
  emotionMap?: Partial<Record<SirenEmotion, Record<string, number | string>>>;
  /** 声音来源（本地 provider 必需：音色由持久资产重建，不靠 provider 缓存承担身份） */
  recipe?: VoiceRecipe;
  /** 档案版本（声音设计产物迭代时递增；一通电话固定使用建呼时的快照） */
  version?: number;
  /** 默认表达指示 */
  defaultDirection?: string;
}

export type AudioFormat = 'mp3' | 'wav' | 'pcm';

/** 实时链路统一音频约束（规范第 16/17 节） */
export const REALTIME_INPUT_SAMPLE_RATE = 16000;
export const REALTIME_OUTPUT_SAMPLE_RATE = 24000;
export const PCM_CHANNELS = 1;

// ---------------------------------------------------------------------------
// TTS
// ---------------------------------------------------------------------------

export interface TtsRequest {
  /** 用户可见文本（用于元数据） */
  text: string;
  /** 真正交给 TTS 的表达文本，缺省等于 text */
  ttsScript?: string;
  profile: VoiceProfile;
  style: VoiceStyle;
  format: AudioFormat;
  /** pcm 格式时的目标采样率 */
  sampleRate?: number;
  language?: string;
}

/**
 * 一次合成的完成状态。流结束（EOF / provider session 结束）不等于整句完整：
 * - complete：provider 给出了 EOS 级证据（模型自然结束）
 * - truncated：provider 明确给出预算终止（帧上限/上下文余量），句子可能没说完
 * - unconfirmed：只观察到正常流结束，provider 没有给出终止原因
 */
export type TtsCompleteness = 'complete' | 'truncated' | 'unconfirmed';

export interface TtsAudioResult {
  audio: Buffer;
  format: AudioFormat;
  sampleRate: number;
  durationMs: number;
  /** 缺省（旧 provider）按 unconfirmed 处理，不冒充 complete */
  completeness?: TtsCompleteness;
  /** 请求里未被该 provider 支持的表达指示（标签/方向）；空数组=全部支持 */
  unsupported?: string[];
}

export interface PcmChunk {
  audio: Buffer;
  sampleRate: number;
  /** 仅出现在流的最后一个 chunk：该片段的完成状态 */
  finish?: { completeness: TtsCompleteness; reason?: string };
}

export interface BatchTtsProvider {
  /** 完整文字 -> 完整音频 */
  synthesize(request: TtsRequest, signal?: AbortSignal): Promise<TtsAudioResult>;
}

export interface StreamTtsProvider {
  /**
   * 一个已确定的文本片段 -> PCM chunk 流。
   * signal：真取消（挂断/明确舍弃/资源失败）时立即终止——真 streaming provider 必须真正终止
   * 上游 HTTP/WebSocket，并在确认上游退出后才让迭代结束（P0-2/P0-9）。
   * 普通播放暂停不经过这里：暂停只暂缓新的合成，不取消在途流。
   */
  synthesizeStream(request: TtsRequest, signal?: AbortSignal): AsyncIterable<PcmChunk>;
}

export interface TtsProvider extends BatchTtsProvider, StreamTtsProvider {}

// ---------------------------------------------------------------------------
// 声音设计 / 克隆（可选能力：以 provider 实际支持为准）
// ---------------------------------------------------------------------------

export interface VoiceDesignRequest {
  description: string;
  /** 试音文本：设计产物是一段用新音色朗读该文本的参考音频 */
  sampleText: string;
  seed?: number;
}

export interface VoiceDesignResult {
  /** 参考音频（PCM16 mono，sampleRate 见下） */
  audio: Buffer;
  sampleRate: number;
  sampleText: string;
  seed: number;
  description: string;
  /** provider 实现的模型 revision（写入档案 recipe） */
  modelRevision: string;
  /** D14：设计参考音频的真实完整性（仅 complete 才可登记为可重建音色档案） */
  completeness?: TtsCompleteness;
}

export interface VoiceEncodeRequest {
  audio: Buffer;
  sampleRate: number;
  referenceText: string;
}

export interface VoiceDesignProvider {
  capabilities(): VoiceCapabilities;
  designVoice(request: VoiceDesignRequest, signal?: AbortSignal): Promise<VoiceDesignResult>;
  /** 用参考音频 + 准确参考文本在 provider 侧登记音色，返回 provider 音色 id（可重建缓存） */
  encodeVoice(request: VoiceEncodeRequest, signal?: AbortSignal): Promise<{ providerVoiceId: string }>;
  deleteVoice(providerVoiceId: string): Promise<void>;
}

// ---------------------------------------------------------------------------
// ASR
// ---------------------------------------------------------------------------

export interface BatchAudioInput {
  audio: Buffer;
  /** 音频容器/编码：webm / mp3 / wav / m4a ... */
  format: string;
  language?: string;
}

/**
 * provider 的一条分句。`key` 是 provider 侧的稳定分句身份（同一条识别流内唯一）：
 * 中间结果是**替换**（同 key 更新文本/definite），不是追加；真实重复说出的话 key 不同。
 */
export interface AsrSegment {
  key: string;
  text: string;
  /** true=该分句已固定（分句 final）；false=仍在修订中的尾部 */
  definite: boolean;
  /** 音频范围内的起止（毫秒，相对本条识别流开头）；provider 给出时才有 */
  startMs?: number;
  endMs?: number;
}

/** 一条识别流的一次结果快照：当前全部分句（已固定 + 最多一条未固定尾部） */
export interface AsrResultUpdate {
  segments: AsrSegment[];
  /** 按分句顺序拼接的当前草稿 */
  text: string;
}

export interface TranscriptResult {
  text: string;
  language: string;
  durationMs: number;
  /**
   * final=provider 明确给出的终稿；degraded=未获完整终稿（如超时或未收 final 即断开）后采用的最后可用结果
   * （不是完整听取，调用方不得当成功 final 使用）。缺省按 final 读（旧 provider）。
   */
  finality?: 'final' | 'degraded';
  /** 降级原因（仅 finality='degraded' 时携带，供宿主向模型如实说明，不臆测超时） */
  degradedReason?: 'final_timeout' | 'stream_closed_without_final' | string;
  segments: AsrSegment[];
}

export interface BatchAsrProvider {
  /** signal：调用方取消（REST 客户端断开）——已取消则不发起识别，在途的转码与供应商请求立即中止 */
  transcribe(input: BatchAudioInput, signal?: AbortSignal): Promise<TranscriptResult>;
}

export interface StreamAsrOptions {
  language?: string;
  profile?: VoiceProfile;
  /** 识别提示热词（来自既有个人词源）。只是提示，不是强制替换；受 provider 数量/长度限制 */
  hotwords?: string[];
}

export interface AsrStreamHandlers {
  /** 每次结果快照（替换语义）：partial 修订与分句 final 都经此上报 */
  onResult?(update: AsrResultUpdate): void;
  onError?(error: unknown): void;
}

/**
 * 一次讲话（utterance）对应一个 ASR 会话。
 * feed 输入 PCM16/16kHz/mono；end 返回 final 结果。
 * 一个用户回合（input_id）可以先后对应多条识别流（长静音/长发言时滚动）。
 */
export interface AsrStream {
  feed(pcm: Buffer): void;
  end(): Promise<TranscriptResult>;
  abort(): void;
}

export interface StreamAsrProvider {
  createStream(options: StreamAsrOptions, handlers: AsrStreamHandlers): Promise<AsrStream>;
}

export interface AsrProvider extends BatchAsrProvider, StreamAsrProvider {}

// ---------------------------------------------------------------------------
// 错误
// ---------------------------------------------------------------------------

export type ProviderErrorCode =
  | 'asr_failed'
  | 'tts_failed'
  | 'provider_unavailable'
  | 'provider_busy'
  | 'provider_not_ready'
  | 'invalid_audio'
  | 'provider_timeout'
  | 'unsupported_format';

export class ProviderError extends Error {
  readonly code: ProviderErrorCode;
  readonly provider: string;
  override readonly cause?: unknown;

  constructor(code: ProviderErrorCode, provider: string, message: string, cause?: unknown) {
    super(message);
    this.name = 'ProviderError';
    this.code = code;
    this.provider = provider;
    this.cause = cause;
  }
}

// ---------------------------------------------------------------------------
// 语音资产（voice_assets 表对应的领域记录，规范第 29 节）
// ---------------------------------------------------------------------------

export type VoiceDirection = 'user' | 'assistant';

export type CallPlaybackEvidence =
  | { basis: 'unknown' }
  | { basis: 'client_drained' }
  | { basis: 'client_reported'; played_ms: number };

/**
 * 单个回复片段的播放终态。游标单位恒为**输出采样帧**（mono，采样率见 call 的输出约定）。
 * sent=已下发、尚无客户端终态（非终态）；drained=最后一个有效采样被实际消费者消费且无剩余；
 * partial=消费了一部分后终止；unplayed=从未出声；cancelled=明确舍弃/挂断；
 * failed=播放或传输失败；unknown=没有客户端证据。
 */
export type SegmentPlaybackState = 'sent' | 'drained' | 'partial' | 'unplayed' | 'cancelled' | 'failed' | 'unknown';

export interface CallSegmentPlayback {
  response_id: string;
  sequence: number;
  /** 实际播放的那次合成尝试 */
  attempt_id: string | null;
  /** 片段应有的总采样帧数；片段未正常结束（失败/截断）时为 null */
  total_samples: number | null;
  /** 已被消费者消费的采样帧数（单调） */
  played_samples: number;
  state: SegmentPlaybackState;
}

export interface CallTurnAudio {
  turn_id: string;
  turn_index: number;
  outcome: string | null;
  user_audio: { asset_id: string; duration_ms: number } | null;
  reply_audio: { asset_id: string; duration_ms: number; completeness: 'complete' | 'partial' | null } | null;
  sent_audio_ms: number | null;
  filler_audio_ms: number | null;
  playback: CallPlaybackEvidence;
  /** 逐片段播放事实（v2，按 response 内 sequence）；旧记录为空数组=unknown */
  segments: CallSegmentPlayback[];
}

export interface VoiceAssetRecord {
  id: string;
  conversationId: string | null;
  messageId: string | null;
  callId?: string | null;
  turnId?: string | null;
  direction: VoiceDirection;
  voiceProfile: string;
  provider: string;
  providerVoiceId: string | null;
  audioFormat: string;
  sampleRate: number;
  durationMs: number;
  language: string | null;
  emotion: string | null;
  text: string | null;
  ttsScript: string | null;
  transcript: string | null;
  objectKey: string;
  checksum: string | null;
  /** GLM_VOICE_UNIFICATION RR-09：complete=完整话轮生成音频；partial=打断/失败轮
   *  的已生成部分（如实标注，未播范围未知）。 */
  completeness?: 'complete' | 'partial';
  /** 实际使用的模型 revision（本地 provider 必填；云端 provider 可空） */
  modelRevision?: string | null;
  /** 生成时使用的声音档案版本 */
  profileVersion?: number | null;
  /** 生成时实际生效的表达指示 */
  expression?: string | null;
  createdAt: number;
}

export interface VoiceAssetWithUrl extends VoiceAssetRecord {
  audioUrl: string;
}
