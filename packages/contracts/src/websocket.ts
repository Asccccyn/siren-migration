/**
 * 实时通话 WebSocket 协议（协议版本 3）。
 * 服务端与浏览器共享的消息合同；文本帧为 JSON，音频为二进制 PCM16。
 *
 * v3 把旧 v2 里"一个 state 枚举推导所有资源"的模型拆成互相独立的状态维度：
 * - 通话（CallLifecycle）：整通电话的生死，迟到回调凭 call 代次失效
 * - 用户回合（InputState）：一次最终交棒；交棒由服务端的同一控制器判定，
 *   客户端不再自己按静音计时发 end
 * - 模型执行（ModelExecState）：权威在宿主，服务端只持有本电话发起执行的投影
 * - 输出计划（每个 response 的片段）：待合成/合成中/就绪/部分失败/终结
 * - 播放：客户端持有真实设备事实，经 playback_* 回执上报；服务端只保存投影
 *
 * 上行二进制帧 = PCM16/16kHz/mono，通话期间持续发送（char播放期间也发）。
 * 下行二进制帧 = PCM16/24kHz/mono，前面必有一条同 (response_id, segment_id, sequence) 的 pcm 头。
 *
 * 身份：
 * - call_id：整通电话；WS 连接即一代媒体会话
 * - capture_id：一次采集实例（麦克风授权/设备代次）；pos 为自采集开始的单调 16k 采样帧位置
 * - input_id：一次用户回合（一次最终交棒）；多次停顿、多条识别流可以同属一个 input_id
 * - response_id：一条回复（= 宿主话轮的 turn 标识）；sequence 为回复内片段序号
 * - attempt_id：一次合成尝试；重试换 attempt，不换片段身份
 * - 播放游标单位恒为输出采样帧（24k）
 */
import { z } from 'zod';
import type { SirenEmotion, TtsCompleteness } from './voice.ts';

/** 整通电话的生命周期 */
export type CallLifecycle = 'idle' | 'active' | 'ending' | 'ended' | 'error';

/**
 * 用户回合状态。
 * speech=有效发言中；thinking_wait=声学停顿、等待续说；explicit_wait=本人明确要求等待；
 * finalizing=正在收齐终稿并提交；committed=已提交一次；cancelled=误触发/静音/挂断而作废；failed=识别失败
 */
export type InputState =
  | 'idle'
  | 'speech'
  | 'thinking_wait'
  | 'explicit_wait'
  | 'finalizing'
  | 'committed'
  | 'cancelled'
  | 'failed';

/** 本通话模型执行的状态投影 */
export type ModelExecState = 'idle' | 'queued' | 'running' | 'finalizing';

/** 当前协议版本 */
export const WS_PROTOCOL_VERSION = 3;

// ---------------------------------------------------------------------------
// Client -> Server（文本帧）
// ---------------------------------------------------------------------------

/** 客户端能力上报（ready 帧；未声明的能力视为不支持） */
export interface ClientWsCapabilities {
  /** 持续采集 + 起声提示（capture/input_start/voice 帧） */
  continuous_capture: boolean;
  /** 带游标的播放回执（playback/playback_progress/playback_drained/playback_failed） */
  playback_cursor: boolean;
}

export type PlaybackReason =
  | 'user_speaking'
  | 'user_paused'
  | 'buffer_underrun'
  | 'output_blocked'
  | 'waiting_for_segments'
  | 'muted';

// ---------------------------------------------------------------------------
// 客户端消息运行时校验（审计 F02：JSON.parse 成功 ≠ 合法消息，
// `null` / 数字 / 缺字段对象曾直接打穿 handleMessage 导致进程退出）
// ---------------------------------------------------------------------------

const idSchema = z.string().min(1).max(128);
const captureIdSchema = z.string().min(1).max(128);
const posSchema = z.number().int().nonnegative();
const nonneg = z.number().finite().nonnegative();

const clientCapabilitiesSchema = z.object({
  continuous_capture: z.boolean().optional(),
  playback_cursor: z.boolean().optional()
});

export const clientWsMessageSchema = z.discriminatedUnion('t', [
  z.object({ t: z.literal('ready'), protocol: z.number().optional(), capabilities: clientCapabilitiesSchema.optional() }),
  z.object({
    t: z.literal('capture'),
    event: z.enum(['started', 'ended', 'lost', 'gap']),
    capture_id: captureIdSchema,
    pos: posSchema.optional(),
    from_pos: posSchema.optional(),
    to_pos: posSchema.optional(),
    detail: z.string().max(200).optional()
  }),
  z.object({
    t: z.literal('media_ready'),
    capture_id: captureIdSchema,
    output: z.enum(['ready', 'blocked']),
    detail: z.string().max(200).optional()
  }),
  z.object({ t: z.literal('input_start'), input_id: idSchema, onset_pos: posSchema }),
  z.object({ t: z.literal('voice'), input_id: idSchema.nullable(), voiced: z.boolean(), pos: posSchema }),
  z.object({ t: z.literal('mute'), muted: z.boolean(), pos: posSchema }),
  z.object({
    t: z.literal('playback'),
    state: z.enum(['playing', 'paused', 'idle']),
    reason: z.enum(['user_speaking', 'user_paused', 'buffer_underrun', 'output_blocked', 'waiting_for_segments', 'muted']).optional(),
    ducked: z.boolean().optional(),
    pos: posSchema
  }),
  z.object({
    t: z.literal('playback_progress'),
    response_id: idSchema,
    segment_id: idSchema,
    attempt_id: idSchema,
    played_samples: posSchema,
    unplayed_ms: nonneg
  }),
  z.object({
    t: z.literal('playback_drained'),
    response_id: idSchema,
    segment_id: idSchema,
    attempt_id: idSchema,
    played_samples: posSchema
  }),
  z.object({
    t: z.literal('playback_failed'),
    response_id: idSchema,
    segment_id: idSchema,
    attempt_id: idSchema.nullable(),
    played_samples: posSchema,
    code: z.string().min(1).max(64)
  }),
  z.object({ t: z.literal('hangup') }),
  z.object({ t: z.literal('ping') })
]);

export type ClientWsMessage = z.infer<typeof clientWsMessageSchema>;

/** 校验客户端文本帧；不合法返回 null（调用方只应关闭当前连接，绝不冒泡异常） */
export function parseClientWsMessage(value: unknown): ClientWsMessage | null {
  if (typeof value !== 'object' || value === null) return null;
  const parsed = clientWsMessageSchema.safeParse(value);
  return parsed.success ? (parsed.data as ClientWsMessage) : null;
}

// ---------------------------------------------------------------------------
// Server -> Client（文本帧）
// ---------------------------------------------------------------------------

/** ready 应答：协议版本 + 音频约定（rate 为期望值；每块真实 rate 以 pcm 头为准） */
export interface WsAudioContract {
  input_rate: number;
  output_rate: number;
  format: 'pcm16';
}

/** 服务端下发的客户端起声参数。全部是声学判定参数，不是发送定时器 */
export interface WsVadParams {
  /** 连续有声多少毫秒判定起声 */
  confirm_ms: number;
  /** 不足 confirm_ms 但已持续不少于此时的短促有声也起声（"嗯/好/对"交给 ASR 判断） */
  short_burst_ms: number;
  /** 无声持续多少毫秒上报 voice(voiced=false) */
  unvoiced_after_ms: number;
}

export interface WsServerCapabilities {
  /** 服务端由同一控制器判定交棒（客户端不发 end） */
  server_handoff: boolean;
  /** 支持带 attempt 的片段级播放回执 */
  segment_playback: boolean;
  /** 复审 D02：服务端统一授予发言权后再指令客户端正式暂停播放，避免噪声/旁人先停播 */
  server_floor_control?: boolean;
}

export type SegmentTerminalState = 'drainable' | 'failed' | 'discarded';

export type OutputEndState = 'completed' | 'partial_failed' | 'discarded' | 'cancelled';

export type ServerWsMessage =
  | {
      t: 'ready';
      protocol: number;
      audio: WsAudioContract;
      capabilities: WsServerCapabilities;
      vad: WsVadParams;
      /** true=没有接入语义判定组件，交棒按耐心退化规则工作（界面必须如实显示） */
      handoff_degraded: boolean;
      /** 播放无进展看门狗（ms，仅客户端使用：出声中这么久游标不推进即如实上报输出受阻；暂停期间冻结） */
      playback_no_progress_ms: number;
      /** 可选前台发言权模式（缺省 pause；设为 duck 时普通开口降音续播，明确"停一下"仍真正暂停） */
      floor_mode?: 'pause' | 'duck';
    }
  | { t: 'state'; state: CallLifecycle }
  | { t: 'input_opened'; input_id: string }
  /** 复审 D02 / §五：服务端正式发言权控制指令（pause/resume 或 duck/unduck） */
  | { t: 'floor'; action: 'pause' | 'resume' | 'duck' | 'unduck'; input_id: string; reason?: string; gain?: number }
  | { t: 'input_state'; input_id: string; state: InputState; reason?: string }
  /** 当前草稿快照（替换语义）：revision 单调递增，旧 revision 一律丢弃 */
  | { t: 'draft'; input_id: string; revision: number; text: string }
  | { t: 'handoff_status'; degraded: boolean }
  | { t: 'input_committed'; input_id: string; turn_id: string; text: string; action: 'resume' | 'discard'; end_pos?: number }
  | { t: 'model_state'; state: ModelExecState; response_id?: string }
  | { t: 'reply'; response_id: string; text: string; emotion?: SirenEmotion }
  | {
      t: 'pcm';
      response_id: string;
      segment_id: string;
      sequence: number;
      attempt_id: string;
      rate: number;
      bytes: number;
    }
  /** 片段不再产生新字节。total_samples 是该片段应有的采样帧总数 */
  | {
      t: 'segment_end';
      response_id: string;
      segment_id: string;
      attempt_id: string;
      total_samples: number;
      completeness: TtsCompleteness;
    }
  | {
      t: 'segment_failed';
      response_id: string;
      segment_id: string;
      attempt_id: string | null;
      code: string;
      /** 已下发的该 attempt 前缀是否有效可播 */
      played_prefix_valid: boolean;
      /** 同片段以新 attempt 重试（仅未下发任何字节时）；客户端据此作废旧 attempt */
      retry_attempt_id?: string;
    }
  | { t: 'output_discarded'; response_id: string; reason: string }
  | { t: 'output_end'; response_id: string; state: OutputEndState; unplayed_segments?: number }
  | { t: 'metrics'; metrics: TurnLatencyMetrics }
  | { t: 'notice'; code: string; message: string }
  | { t: 'error'; code: string; message: string; input_id?: string }
  | { t: 'pong' };

/** 单轮延迟指标（规范第 39 节），随 metrics 帧下发给前端展示 */
export interface TurnLatencyMetrics {
  asr_latency_ms: number | null;
  llm_first_token_ms: number | null;
  tts_first_audio_ms: number | null;
  /** 历史口径：首个下行音频播放请求（filler 计入）——speech_end -> audio_play_request */
  total_first_audio_ms: number | null;
  /**
   * C11：首个正文（非 filler）音频的 speech_end -> content_audio_play_request。
   * 只有 filler、没有任何正文音频时为 null（不虚构 0）。
   */
  first_content_audio_ms: number | null;
  interrupted: boolean;
  filler_played: boolean;
}

/** WebSocket 关闭码约定 */
export const WS_CLOSE_CODES = {
  INVALID_TOKEN: 4001,
  SESSION_EXISTS: 4002,
  SERVER_SHUTDOWN: 4003,
  PROTOCOL_ERROR: 4004,
  BACKPRESSURE_OVERFLOW: 4005,
  CAPACITY_REACHED: 4006,
  /** C09：客户端采集设备丢失（蓝牙耳机拔出等 track ended/devicechange）——
   * 显式通话终止状态，与用户主动挂断（1000/hangup）和供应商错误区分 */
  DEVICE_LOST: 4007,
  /** 客户端协议版本不是服务端支持的版本：必须刷新页面取得匹配的客户端 */
  UNSUPPORTED_PROTOCOL: 4008
} as const;
