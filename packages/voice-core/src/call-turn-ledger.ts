/**
 * 话轮落账（协议 v3）：一个用户回合或程序触发话轮从开册到落库。
 *
 * - 提交即登记：已提交的用户话轮先登记在册，等回复的输出终态确定才落库；
 *   落盘期间通话若被挂断，这句话仍要留档（interrupted），不随连接消失；
 * - 生成侧事实（回复音频）在合成收口时留档，不等客户端的播放回执；
 * - 用户原声每个回合只存一次（同一记录幂等），存好之后才交付引用。
 */
import type { CallPlaybackEvidence, TurnLatencyMetrics, VoiceProfile } from '@siren/contracts';
import type { CallTurnsRepository, VoiceAssetsRepository } from '@siren/storage';
import type { Logger } from '@siren/telemetry';
import { CallTurnRecorder, newTurnRecord, type TurnOutcome, type TurnRecord } from './call-recorder.ts';
import type { ResponsePlan } from './output-plan.ts';

export interface CallUserAudioDeps {
  assetsRepo: VoiceAssetsRepository;
  store: { put(key: string, bytes: Buffer, contentType: string): Promise<unknown>; delete?(key: string): Promise<void> };
}

export class CallTurnLedger {
  private readonly recorder: CallTurnRecorder;
  /** 已提交、尚未等到回复输出终态的用户话轮 */
  private readonly committed = new Map<string, TurnRecord>();
  private turnIndex = 0;

  constructor(private readonly deps: {
    turnsRepo?: CallTurnsRepository;
    userAudio?: CallUserAudioDeps;
    callId: string;
    conversationId: string | null;
    profile: VoiceProfile;
    modelRevision: string | null;
    inputSampleRate: number;
    outputSampleRate: number;
    logger: Logger;
    /** 需要等到底的异步工作（存盘）：登记后通话收尾会等它们结束；返回同一 Promise 供调用方继续等待 */
    track: <T>(work: Promise<T>) => Promise<T>;
  }) {
    const { turnsRepo, userAudio, logger } = deps;
    this.recorder = new CallTurnRecorder(turnsRepo, logger, userAudio
      ? { ...userAudio, callId: deps.callId, conversationId: deps.conversationId, profile: deps.profile, modelRevision: deps.modelRevision }
      : undefined);
  }

  /** 开册一个新的话轮记录（用户回合或程序触发话轮） */
  open(inputId: string | null, startedAt = Date.now()): TurnRecord {
    return newTurnRecord({ index: ++this.turnIndex, inputId, startedAt });
  }

  /** 用户回合已提交：先登记在册（回复收口时落库；期间挂断则按 interrupted 留档） */
  noteCommitted(record: TurnRecord): void {
    this.committed.set(record.turnId, record);
  }

  get hasPendingUserResponse(): boolean {
    return this.committed.size > 0;
  }

  /** 话轮终态落库（同一话轮只写一次） */
  write(record: TurnRecord, outcome: TurnOutcome): void {
    this.recorder.write(this.deps.callId, record, outcome);
  }

  /** 用户原声落资产；同一回合只存一次。返回 siren:<asset_id>，没有音频归档配置或失败时为 null */
  archiveUserAudio(record: TurnRecord): Promise<string | null> {
    if (!record.userAudioSave) {
      record.userAudioSave = this.deps.track(this.recorder.archiveUser(record, this.deps.inputSampleRate).then((id) => {
        if (id) record.audioRef = 'siren:' + id;
        return id;
      }));
    }
    return record.userAudioSave;
  }

  /** 回复音频：生成侧事实，合成收口即留档；完成后回调释放临时 PCM 缓冲 */
  archiveReply(plan: ResponsePlan, framesBySegment: Map<string, Buffer[]>, onFinished?: () => void): void {
    const task = this.recorder.archiveReply(plan, framesBySegment, this.deps.outputSampleRate, plan.text).finally(() => onFinished?.());
    this.deps.track(task);
  }

  /**
   * 一条回复的输出终态已确定（正常收口、失败，或通话终结）：对应的已提交用户话轮在此落库。
   * 返回本轮延迟指标——仅在该话轮本次落库时才有；此前已落库则为 null。
   */
  settleResponse(plan: ResponsePlan): TurnLatencyMetrics | null {
    const record = this.committed.get(plan.responseId);
    this.committed.delete(plan.responseId);
    if (!record) return null;
    const firstWrite = !record.written;
    this.settleTurn(plan, record);
    if (!firstWrite) return null;
    record.metrics.markEnd();
    return record.metrics.compute();
  }

  /**
   * 程序触发话轮（接通开场 / 主动发言机会）的输出终态：同样落 call_turns——
   * 它没有用户原话，但回复音频照常留档，宿主要按同一个 turn_id 才能关联上。
   */
  settleTriggered(plan: ResponsePlan, record: TurnRecord): void {
    this.settleTurn(plan, record);
  }

  private settleTurn(plan: ResponsePlan, record: TurnRecord): void {
    // 播放回执晚于话轮落库到达：逐片段事实继续演进（不重写话轮终态）
    this.recorder.updateSegmentPlayback(this.deps.callId, plan.playbackFacts());
    if (record.written) return;
    record.assistantText = plan.text;
    record.sentAudioMs = sumMs(plan, 'content', this.deps.outputSampleRate);
    record.fillerAudioMs = sumMs(plan, 'filler', this.deps.outputSampleRate);
    record.segments = plan.playbackFacts();
    record.playback = playbackEvidence(plan, this.deps.outputSampleRate);
    const failedSegment = plan.segments.some((segment) => segment.state === 'failed');
    const partialAudio = failedSegment || plan.stagedOverflow || plan.termination === 'partial_failed';
    // 通话终结（挂断/故障）打断的回复如实记 interrupted；预算溢出或片段失败均不得落为 completed（C08）
    const outcome: TurnOutcome = plan.termination === 'cancelled'
      ? 'interrupted'
      : plan.truncated ? 'core_failed' : partialAudio ? 'tts_failed' : 'completed';
    this.write(record, outcome);
  }

  /** 通话终结：还没等到回复输出终态的已提交话轮按 interrupted 留档（文字不丢） */
  flushCommitted(): void {
    for (const record of this.committed.values()) {
      if (!record.written) this.write(record, 'interrupted');
    }
    this.committed.clear();
  }
}

function sumMs(plan: ResponsePlan, kind: 'content' | 'filler', sampleRate: number): number {
  return plan.segments
    .filter((segment) => segment.kind === kind)
    .reduce((sum, segment) => sum + (segment.sentSamples / (segment.sampleRate ?? sampleRate)) * 1000, 0);
}

/** 整轮播放证据（历史口径）；逐片段事实另存 call_segment_playback */
function playbackEvidence(plan: ResponsePlan, sampleRate: number): CallPlaybackEvidence {
  const content = plan.segments.filter((segment) => segment.kind === 'content');
  if (content.length === 0) return { basis: 'unknown' };
  if (content.every((segment) => segment.playback.state === 'drained')) return { basis: 'client_drained' };
  const playedMs = content.reduce((sum, segment) => sum + (segment.playback.playedSamples / (segment.sampleRate ?? sampleRate)) * 1000, 0);
  return playedMs > 0 ? { basis: 'client_reported', played_ms: Math.round(playedMs) } : { basis: 'unknown' };
}
