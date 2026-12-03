/**
 * 输出计划（协议 v3）：一条回复（response）的片段序列与各自状态。
 *
 * 顺序由这里确定：片段按 sequence 排队，哪段先合成完都不改变顺序；普通插话不改变旧段
 * sequence。模型完成、TTS 流结束、片段实际播完、回复全部应播片段终结、电话结束是五个
 * 不同的事实，这里分别记录，任何一个不替代其他几个。
 */
import { randomUUID } from 'node:crypto';
import { pcmDurationMs } from '@siren/audio';
import type { CallSegmentPlayback, SegmentPlaybackState, TtsCompleteness, VoiceProfile } from '@siren/contracts';
import { REALTIME_OUTPUT_SAMPLE_RATE } from '@siren/contracts';

export type SegmentState = 'pending' | 'synthesizing' | 'sent' | 'failed' | 'cancelled';
export type ResponseTermination = 'completed' | 'partial_failed' | 'discarded' | 'cancelled';

/** 下行 PCM 帧头：紧随一个二进制帧；rate 为该帧的真实采样率（游标单位=该采样率下的采样帧） */
export interface PcmFrameHeader {
  response_id: string;
  segment_id: string;
  sequence: number;
  attempt_id: string;
  rate: number;
  bytes: number;
}

export interface OutputSegment {
  sequence: number;
  segmentId: string;
  kind: 'filler' | 'content';
  /** 用户可见文本 */
  text: string;
  /** 交给 TTS 的表达脚本（标签已归一化） */
  ttsScript: string | null;
  direction: string | null;
  state: SegmentState;
  attempts: number;
  /** 实际下发音频的那次合成尝试 */
  attemptId: string | null;
  sentSamples: number;
  /** 已下发音频的实际采样率（游标单位=该采样率下的采样帧；pcm 头逐帧携带） */
  sampleRate: number | null;
  /** 应有采样帧总数（片段结束时确定） */
  totalSamples: number | null;
  completeness: TtsCompleteness | null;
  failure: { code: string; prefixValid: boolean } | null;
  playback: { attemptId: string | null; playedSamples: number; state: SegmentPlaybackState };
}

/** 播放是否已有客户端终态（sent=已下发、等待回执，不是终态） */
export function isTerminalPlayback(state: SegmentPlaybackState): boolean {
  return state !== 'sent';
}

/** 片段已下发音频的时长（ms） */
export function segmentAudioMs(segment: OutputSegment): number {
  return pcmDurationMs(segment.sentSamples * 2, segment.sampleRate ?? REALTIME_OUTPUT_SAMPLE_RATE);
}

export class ResponsePlan {
  /** open=模型仍在出字；closed=文本已结束；terminal=音频计划已终结（舍弃/挂断） */
  state: 'open' | 'closed' | 'terminal' = 'open';
  termination: ResponseTermination | null = null;
  textClosed = false;
  /** 宿主的 done 标记为取消、中断或重放，不能据空正文推断模型选择了安静。 */
  coreDecisionUnavailable = false;
  /** 模型流非正常中断：已生成的部分仍是真实内容，但不是完整回复 */
  truncated = false;
  truncationReason: string | null = null;
  text = '';
  endAnnounced = false;
  /** 合成全部收口（已通知会话留档）：生成侧事实，与播放回执无关 */
  synthesisNotified = false;
  /** 复审 D06：已向客户端宣告舍弃、正等模型流封口后再写入完整正文到 ledger */
  ledgerSettled = false;
  readonly segments: OutputSegment[] = [];
  /** 复审 D07：与模型读流解耦的有界待准入文本暂存队列（读流永不阻塞等播放/合成水位） */
  readonly stagedPieces: Array<{ text: string; ttsScript: string; direction: string | null }> = [];
  /** R12：暂存待合成文本的总字符数与超限标志（保留后台读流，防止无限增长） */
  stagedChars = 0;
  stagedOverflow = false;
  private nextContentSequence = 1;

  private selectedVoice?: VoiceProfile;

  constructor(readonly responseId: string, private readonly currentVoice: () => VoiceProfile) {}

  /** Freeze the voice when this reply first needs audio, including any filler. */
  get profile(): VoiceProfile {
    return this.selectedVoice ?? this.currentVoice();
  }

  bindVoice(profile: VoiceProfile): void {
    this.selectedVoice ??= profile;
  }

  addSegment(text: string, kind: 'filler' | 'content', script: { ttsScript: string; direction: string | null }): OutputSegment {
    const sequence = kind === 'filler' ? 0 : this.nextContentSequence++;
    const segment = this.makeSegment(sequence, text, kind, script);
    this.segments.push(segment);
    return segment;
  }

  /** D07 + R12：非阻塞入队待合成正文片段，按 maxPending 预算增量提升；超过全通话暂存字符预算时返回 false（不堵读流） */
  stageContent(
    piece: { text: string; ttsScript: string; direction: string | null },
    maxPending: number,
    budget?: { remainingChars: number }
  ): boolean {
    if (this.state === 'terminal') return false;
    const pieceChars = piece.text.length + piece.ttsScript.length;
    if (budget && pieceChars > budget.remainingChars) {
      this.stagedOverflow = true;
      return false;
    }
    this.stagedPieces.push(piece);
    this.stagedChars += pieceChars;
    this.promotePending(maxPending);
    return true;
  }

  /** D07：当活跃 pending/synthesizing 片段低于 maxPending 时，把暂存文本逐段准入为 OutputSegment */
  promotePending(maxPending: number): number {
    if (this.state === 'terminal' || this.stagedPieces.length === 0) return 0;
    const cap = Math.max(1, maxPending);
    let active = this.segments.filter((segment) => segment.state === 'pending' || segment.state === 'synthesizing').length;
    let promoted = 0;
    while (active < cap && this.stagedPieces.length > 0) {
      const next = this.stagedPieces.shift()!;
      this.stagedChars = Math.max(0, this.stagedChars - (next.text.length + next.ttsScript.length));
      this.addSegment(next.text, 'content', { ttsScript: next.ttsScript, direction: next.direction });
      active += 1;
      promoted += 1;
    }
    return promoted;
  }

  /** filler 永远排在正文之前（sequence 0） */
  insertFiller(script: { ttsScript: string; direction: string | null }): OutputSegment {
    const segment = this.makeSegment(0, '', 'filler', script);
    this.segments.unshift(segment);
    return segment;
  }

  private makeSegment(sequence: number, text: string, kind: 'filler' | 'content', script: { ttsScript: string; direction: string | null }): OutputSegment {
    return {
      sequence,
      segmentId: `${this.responseId}:${sequence}`,
      kind,
      text,
      ttsScript: script.ttsScript,
      direction: script.direction,
      state: 'pending',
      attempts: 0,
      attemptId: null,
      sentSamples: 0,
      sampleRate: null,
      totalSamples: null,
      completeness: null,
      failure: null,
      playback: { attemptId: null, playedSamples: 0, state: 'unplayed' }
    };
  }

  /** 模型文本已完整结束 */
  close(text: string): void {
    this.text = text;
    this.textClosed = true;
    if (this.state === 'open') this.state = 'closed';
  }

  /** 模型流非正常中断 */
  markTruncated(text: string, reason: string): void {
    this.text = text;
    this.truncated = true;
    this.truncationReason = reason;
    this.textClosed = true;
    if (this.state === 'open') this.state = 'closed';
  }

  /** 该回复是否还有需要合成或仍在合成的片段（含暂存待准入片段） */
  get hasSynthesisWork(): boolean {
    return this.state !== 'terminal' && (
      this.stagedPieces.length > 0 ||
      this.segments.some((segment) => segment.state === 'pending' || segment.state === 'synthesizing')
    );
  }

  /** 是否还有未结算的音频：待合成、合成中、或已下发但客户端尚未报告终态 */
  get hasUnsettledAudio(): boolean {
    return this.hasSynthesisWork || this.segments.some((segment) => segment.playback.attemptId !== null && !isTerminalPlayback(segment.playback.state));
  }

  /** 合成是否全部收口（不含播放回执） */
  get synthesisTerminal(): boolean {
    return this.textClosed && this.stagedPieces.length === 0 && this.segments.every((segment) => segment.state !== 'pending' && segment.state !== 'synthesizing');
  }

  nextPending(): OutputSegment | undefined {
    if (this.state === 'terminal') return undefined;
    return this.segments.find((segment) => segment.state === 'pending');
  }

  /** 明确舍弃 / 挂断：终结整条回复的音频输出。返回因此需要取消合成的片段 */
  terminate(kind: 'discarded' | 'cancelled'): OutputSegment[] {
    this.state = 'terminal';
    this.termination = kind;
    this.stagedPieces.length = 0;
    this.stagedChars = 0;
    const toCancel: OutputSegment[] = [];
    for (const segment of this.segments) {
      if (segment.state === 'pending' || segment.state === 'synthesizing') {
        segment.state = 'cancelled';
        segment.playback.state = 'cancelled';
        toCancel.push(segment);
      } else if (segment.state === 'sent' && !isTerminalPlayback(segment.playback.state)) {
        segment.playback.state = 'cancelled';
      }
    }
    return toCancel;
  }

  /**
   * 合成与播放全部收口后的整条回复终态（未收口返回 null）：
   * 复审 D08：同时核对生成完整性与客户端真实播放终态——任一段 playback 为 failed/partial/unknown
   * 均不得冒充 completed，必须按 partial_failed 收口。
   */
  settle(): ResponseTermination | null {
    if (this.state === 'terminal') return this.termination;
    if (!this.synthesisTerminal) return null;
    // 已下发音频的片段（含失败但前缀有效的）要等客户端的播放终态
    if (this.segments.some((segment) => segment.playback.attemptId !== null && !isTerminalPlayback(segment.playback.state))) return null;
    const bad = this.truncated || this.stagedOverflow || this.segments.some(
      (segment) =>
        segment.state === 'failed'
        || (segment.completeness !== null && segment.completeness !== 'complete')
        || segment.playback.state === 'failed'
        || segment.playback.state === 'partial'
        || segment.playback.state === 'unknown'
    );
    this.state = 'terminal';
    this.termination = bad ? 'partial_failed' : 'completed';
    return this.termination;
  }

  playbackFacts(): CallSegmentPlayback[] {
    return this.segments.map((segment) => ({
      response_id: this.responseId,
      sequence: segment.sequence,
      attempt_id: segment.playback.attemptId ?? segment.attemptId,
      total_samples: segment.totalSamples,
      played_samples: segment.playback.playedSamples,
      state: segment.playback.state
    }));
  }

  /** 已生成 vs 用户实际听到：片段粒度（没有词级对齐，不伪造已听字数） */
  unheardSummary(): { total: number; drained: number; partial: number | null; unplayedFrom: number | null } {
    let drained = 0;
    let partial: number | null = null;
    let unplayedFrom: number | null = null;
    for (const segment of this.segments) {
      if (segment.playback.state === 'drained') drained += 1;
      else if ((segment.playback.state === 'partial' || (segment.playback.state === 'sent' && segment.playback.playedSamples > 0)) && partial === null) {
        partial = segment.sequence;
      } else if (unplayedFrom === null) unplayedFrom = segment.sequence;
    }
    return { total: this.segments.length, drained, partial, unplayedFrom };
  }
}

/**
 * 一通电话的输出计划队列：按提交顺序排列的回复。S 的待合成文本队列与前端 PCM 缓冲是
 * 不同阶段的必要资源；全局回复顺序只在这里确定一次。
 */
export class CallOutputQueue {
  private readonly plans: ResponsePlan[] = [];

  add(plan: ResponsePlan): void {
    this.plans.push(plan);
  }

  all(): readonly ResponsePlan[] {
    return this.plans;
  }

  get(responseId: string): ResponsePlan | undefined {
    return this.plans.find((plan) => plan.responseId === responseId);
  }

  /** D08：单条回复归档并结算完毕后从活动队列释放整份全文计划 */
  remove(responseId: string): boolean {
    const idx = this.plans.findIndex((plan) => plan.responseId === responseId);
    if (idx < 0) return false;
    this.plans.splice(idx, 1);
    return true;
  }

  /**
   * 按 plan 顺序取第一个待合成片段所属回复。
   * 复审 D05 顺序屏障：尚未封口（textClosed=false）的非终结队首回复 A 仍是音频顺序屏障——
   * 即使 A 暂无新待合成段，也绝不跨过未封口的 A 去提前合成并下发 B（避免 A1 → B1 → A2 越序）。
   */
  nextWithWork(): ResponsePlan | undefined {
    for (const plan of this.plans) {
      if (plan.state === 'terminal') continue;
      if (plan.hasSynthesisWork) return plan;
      if (!plan.textClosed) return undefined;
    }
    return undefined;
  }

  /** 是否没有任何待合成、合成中或未结算的音频（主动发言门禁的"输出为空"） */
  get isEmpty(): boolean {
    return this.plans.every((plan) => !plan.hasUnsettledAudio);
  }

  /** 是否已经有任何音频下发（含等待音）：有则不能再插等待音 */
  get hasSentAudio(): boolean {
    return this.plans.some((plan) => plan.segments.some((segment) => segment.sentSamples > 0));
  }

  /** R12：当前全通话所有活动回复暂存待合成文本的总字符数 */
  get totalStagedChars(): number {
    let sum = 0;
    for (const plan of this.plans) {
      if (plan.state !== 'terminal') sum += plan.stagedChars;
    }
    return sum;
  }

  /**
   * 复审 D06 + R07：明确舍弃定位当前队首（实际正在听/被暂停、或已听前句但模型仍在流式出字的
   * 未封口回复 A），绝不反向选到后面新排队的 B，也不因句间暂时无待播段而漏选未封口的 A。
   */
  interruptedTarget(): ResponsePlan | null {
    for (let i = 0; i < this.plans.length; i++) {
      const plan = this.plans[i]!;
      if (plan.state !== 'terminal' && (plan.hasUnsettledAudio || !plan.textClosed)) return plan;
    }
    return null;
  }
}

export function newAttemptId(): string {
  return `att_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
}
