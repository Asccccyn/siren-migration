/**
 * 通话事件合同（S → 宿主，服务间）。
 *
 * 通话真实状态来自 Siren；宿主记录投影并送入既有程序事实/会话队列。每个事件：
 * - event_id 稳定且唯一：宿主以它为唯一消费标识（同一真实事件至多调度一次适用模型任务）
 * - 携带发生时间与状态版本：终态优先，晚到的旧版本事件不得复活通话
 * - 不伪装成"她亲口说了这句话"：宿主以程序事实形式消费
 *
 * 投递为至少一次：Siren 持久化事件并在失败后重发；宿主幂等吸收重复。
 */

export type CallEventType =
  /** 媒体与必要会话真正就绪（不是"点击接听"的意图） */
  | 'connected'
  /** 她拒接了邀请 */
  | 'rejected'
  /** 她未接，邀请自然过期（与拒接是不同事实） */
  | 'missed'
  /** 发起方（char）取消了未被接听的邀请 */
  | 'cancelled_by_caller'
  /** 她发起的通话请求被他拒绝 */
  | 'dial_declined'
  /** 通话结束（真实收口后） */
  | 'ended'
  /** 环境观察（O 的正式结果的投递投影，带有效期） */
  | 'environment_observation';

export type CallEndReason =
  | 'user_hangup'
  | 'model_hangup'
  | 'client_closed'
  | 'device_lost'
  | 'media_failed'
  | 'backpressure_overflow'
  | 'server_shutdown'
  | 'socket_error';

export interface EnvironmentSoundEvent {
  /** 声音类别（O 合同内的粗类，不是地点/身份判断） */
  class: string;
  /** 事件实际发生时间（明确时区的时间戳）；不是汇总时间 */
  at: string;
  /** 事件结束时间（有界区间时携带） */
  end_at?: string;
  /** 持续（背景）还是短促 */
  duration: 'continuous' | 'short';
  uncertainty: 'low' | 'medium' | 'high';
  /** C13：该事件原始所属的 O 分析编号（跨窗沿用时保留原始出处，不被新窗编号覆盖） */
  analysis_id?: string;
  /** C13：该事件原始所属的采集代次 */
  capture_id?: string;
  /** C13：该事件原始窗口是否可能受自身播放污染 */
  possibly_contaminated?: boolean;
  /** C13：该事件原始窗口自身播放重叠占比（0..1） */
  contamination_ratio?: number;
  /** C13：该事件自身的有效期 */
  expires_at?: string;
}

export interface EnvironmentObservation {
  observation_id: string;
  analysis_id: string;
  version: number;
  /** 采集代次（与 O 作用域对齐） */
  capture_id?: string;
  /** 证据来源与模型版本（R09：原音清理后仍可追溯方法、模型版本与去原音事实） */
  source?: {
    provider: string;
    method?: string;
    model_version?: string;
    raw_audio_purged?: boolean;
  };
  /** 来源音频窗口（发生时间范围） */
  window: { from: string; to: string };
  events: EnvironmentSoundEvent[];
  /** 覆盖情况：analyzed=实际分析覆盖的秒数；gaps=没有分析覆盖的时间范围 */
  coverage: { analyzed_s: number; gaps: Array<{ from: string; to: string; reason: string }> };
  /** 可能受自身播放污染 */
  possibly_contaminated: boolean;
  /** 自身播放重叠占比（0..1） */
  contamination_ratio?: number;
  expires_at: string;
}

export interface CallEvent {
  event_id: string;
  type: CallEventType;
  /** 媒体会话标识；邀请终态（missed/rejected/cancelled_by_caller）与 dial_declined 无媒体会话时为 null */
  call_id: string | null;
  invite_id?: string | null;
  conversation_id: string;
  /** 事件实际发生时间（ISO 8601，明确时区） */
  at: string;
  /** 同一通话/邀请内的状态版本，单调递增 */
  state_version: number;
  initiator: 'user' | 'assistant' | 'server';
  reason?: string;
  /** ended：该 call 是否真实建立过媒体会话（从未连接的预留结束不是"真实通话结束"） */
  had_session?: boolean;
  /** connected：她的输出端是否可用（浏览器自动播放限制等导致不可用时如实为 false） */
  output_ready?: boolean;
  /** environment_observation 专有 */
  observation?: EnvironmentObservation;
}
