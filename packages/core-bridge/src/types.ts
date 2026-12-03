/**
 * Core Bridge 合同（规范第 26 节）。
 * Siren 不直接绑定任何 LLM；人格 / 记忆 / 对话历史 / 工具全部由Peer Core 负责。
 */

/** 单段播放实况（无损传递：逐段状态与采样游标） */
export interface CorePlaybackSegment {
  sequence: number;
  state: 'unplayed' | 'sent' | 'drained' | 'partial' | 'failed' | 'cancelled' | 'unknown';
  playedSamples: number;
  totalSamples: number | null;
}

/**
 * 本通话此前一条回复的播放事实（片段粒度；没有词级对齐，不伪造"已听字数"）。
 * 宿主据此让模型区分"生成了什么"与"播放器实际播出了什么"。
 */
export interface CorePlaybackReport {
  responseId: string;
  segmentsTotal: number;
  segmentsDrained: number;
  /** 部分播放的片段（最多一条）：已播采样帧 / 应有采样帧 */
  partial?: { sequence: number; playedSamples: number; totalSamples: number | null };
  /** 首个未播完/未出声的片段序号（兼容字段；逐段实况以 segments 为准） */
  unplayedFrom: number | null;
  /** 被用户明确舍弃 */
  discarded: boolean;
  /** 逐段无损播放状态（供宿主准确区分 1、2、4 已播、3 失败等非连续区间） */
  segments?: CorePlaybackSegment[];
}

/** 程序触发的通话话轮：没有用户发言，由 S 的同一通话控制器给出的一次发言机会 */
export type CoreCallTrigger =
  | { kind: 'call_opening'; eventId: string; opportunityId: string }
  | { kind: 'proactive_opportunity'; eventId: string; opportunityId: string };

export interface CoreTurnInput {
  conversationId?: string;
  callId: string;
  turnId: string;
  /** 用户话轮的最终转写；程序触发话轮为空串 */
  text: string;
  modality: 'voice_call';
  /** 2026-10-24 协议②：本轮用户原声资产引用（siren:<voice_asset_id>）——est 取回字节绑
   *  消息附件，供 oído 快证据/按需深听；缺省=该轮无原声（纯文本轮）。 */
  audioRef?: string;
  /** 本轮用户原声真实时长（ms）；供宿主如实写入 voice_transcripts.duration_ms */
  audioDurationMs?: number;
  environment?: import('@siren/contracts').EnvironmentObservation;
  /** 本轮 ASR 终稿是否经降级（未获完整终稿，如超时或提前断开；如实透传，不掩盖可能缺尾） */
  degradedAsr?: boolean;
  /** 本轮 ASR 降级原因（如 final_timeout / stream_closed_without_final） */
  degradedAsrReason?: string;
  /** 本通话此前回复的"已生成 vs 已播"事实（随下一次用户话轮上报） */
  playbackReport?: CorePlaybackReport[];
  /** 程序触发的通话话轮（开场机会 / 主动发言机会） */
  trigger?: CoreCallTrigger;
}

export interface CoreDelta {
  text: string;
}

/** 宿主对一次话轮接纳的回执（首个 NDJSON 行） */
export interface CoreAdmission {
  estTurnId: string;
  replayed: boolean;
}

export interface CoreBridge {
  /**
   * onAdmission：宿主确认接纳后立即回调（含宿主话轮标识，供排队中的机会话轮按真实终态取消）。
   * onNoNewDecision：宿主以取消、中断或幂等重放收口，本次没有新的完整模型决定。
   * 迭代结束 = 宿主已给出 done；宿主正常 EOF 而无 done 视为不完整。
   */
  streamReply(input: CoreTurnInput, onAdmission?: (admission: CoreAdmission) => void, onNoNewDecision?: () => void): AsyncIterable<CoreDelta>;
  /** 真取消（挂断 / 明确终结 / 不可恢复故障）：必须传到执行本身 */
  cancel(turnId: string): Promise<void>;
}

export class CoreBridgeError extends Error {
  readonly code: string;
  constructor(code: string, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'CoreBridgeError';
    this.code = code;
  }
}
