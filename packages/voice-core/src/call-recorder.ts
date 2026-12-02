/**
 * 通话话轮落库与留档（协议 v3）。
 *
 * 三个事实分开保存：通话文字（call_turns）、用户原声与回复音频资产（voice_assets）、
 * 逐片段播放事实（call_segment_playback）。引用只在资产实际写入后交付。
 */
import { randomUUID } from 'node:crypto';
import { buildWav, pcmDurationMs } from '@siren/audio';
import type { CallPlaybackEvidence, CallSegmentPlayback, VoiceDirection, VoiceProfile } from '@siren/contracts';
import type { CallTurnsRepository, VoiceAssetsRepository } from '@siren/storage';
import { errorFields, LatencyTracker, type Logger } from '@siren/telemetry';
import type { ResponsePlan } from './output-plan.ts';

export type TurnOutcome = 'completed' | 'interrupted' | 'asr_failed' | 'asr_timeout' | 'core_failed' | 'tts_failed' | 'asr_empty';

type AudioArchive = {
  callId: string; conversationId: string | null; profile: VoiceProfile; modelRevision: string | null;
  assetsRepo: VoiceAssetsRepository;
  store: { put(key: string, bytes: Buffer, contentType: string): Promise<unknown>; delete?(key: string): Promise<void> };
};

/** 一个话轮的运行时事实（输入回合 + 回复输出计划共用一个 turn 标识） */
export interface TurnRecord {
  turnId: string;
  index: number;
  inputId: string | null;
  userText: string;
  /** 最新草稿（未提交）：仅在回合被打断时用于留档，不作为已提交原话 */
  draftText: string;
  assistantText: string;
  startedAt: number;
  metrics: LatencyTracker;
  sentAudioMs: number;
  fillerAudioMs: number;
  playback: CallPlaybackEvidence;
  /** 用户原声（含起声引导音），与 transcriptAdopted 分开：未采纳 final 时只留原声不伪造转写 */
  pcm: Buffer[];
  transcriptAdopted: boolean;
  audioRef?: string | null;
  userAudioSave?: Promise<string | null>;
  segments: CallSegmentPlayback[];
  written: boolean;
}

export function newTurnRecord(params: { index: number; inputId: string | null; startedAt: number }): TurnRecord {
  return {
    turnId: randomUUID(),
    index: params.index,
    inputId: params.inputId,
    userText: '',
    draftText: '',
    assistantText: '',
    startedAt: params.startedAt,
    metrics: new LatencyTracker(),
    sentAudioMs: 0,
    fillerAudioMs: 0,
    playback: { basis: 'unknown' },
    pcm: [],
    transcriptAdopted: false,
    audioRef: null,
    segments: [],
    written: false
  };
}

export class CallTurnRecorder {
  constructor(
    private readonly turnsRepo: CallTurnsRepository | undefined,
    private readonly logger: Logger,
    private readonly audio?: AudioArchive
  ) {}

  /** 话轮终态落库（幂等：同一话轮只写一次）。文字列按终态如实置空 */
  write(callId: string, turn: TurnRecord, outcome: TurnOutcome): void {
    if (!this.turnsRepo || turn.written) return;
    const metrics = turn.metrics.toDbColumns();
    const noText = outcome === 'asr_failed' || outcome === 'asr_empty' || outcome === 'asr_timeout';
    // 程序触发话轮（开场/主动发言，inputId 为空）没有用户原话：user_text 如实为 NULL，回复正文照常保存
    const noUserText = noText || turn.inputId === null;
    try {
      this.turnsRepo.insert({
        id: turn.turnId, call_id: callId, turn_index: turn.index,
        user_text: noUserText ? null : turn.userText,
        assistant_text: noText ? null : turn.assistantText,
        started_at: turn.startedAt, ended_at: Date.now(), interrupted: outcome === 'interrupted' ? 1 : 0,
        asr_latency_ms: metrics.asr_latency_ms, llm_first_token_ms: metrics.llm_first_token_ms,
        tts_first_audio_ms: metrics.tts_first_audio_ms, first_audio_ms: metrics.first_audio_ms,
        first_content_audio_ms: metrics.first_content_audio_ms, outcome, created_at: Date.now(),
        output_stream_id: null, sent_audio_ms: turn.sentAudioMs,
        filler_audio_ms: turn.fillerAudioMs, playback_json: JSON.stringify(turn.playback)
      });
      const now = Date.now();
      for (const fact of turn.segments) {
        this.turnsRepo.upsertSegmentPlayback(callId, fact, null, now);
      }
      turn.written = true;
    } catch (error) {
      this.logger.warn('call_turn_write_failed', { ...errorFields(error), message: String((error as Error).message ?? error).slice(0, 160) });
    }
  }

  /** 播放回执晚于话轮落库到达：逐片段事实继续演进（不重写话轮终态） */
  updateSegmentPlayback(callId: string, facts: CallSegmentPlayback[]): void {
    if (!this.turnsRepo) return;
    const now = Date.now();
    for (const fact of facts) {
      try {
        this.turnsRepo.upsertSegmentPlayback(callId, fact, null, now);
      } catch (error) {
        this.logger.warn('call_segment_write_failed', errorFields(error));
      }
    }
  }

  archiveUser(turn: TurnRecord, sampleRate: number): Promise<string | null> {
    return this.saveAudio(turn.turnId, turn.pcm, sampleRate, 'user', null, turn.transcriptAdopted ? turn.userText : null, null);
  }

  /**
   * 回复音频：按输出计划里实际下发的片段顺序拼接；完整/部分按片段终态如实标注。
   * 只有每个片段都完整结束，才把各片段文本拼成这段音频的转写——部分音频不能冒充念了全文。
   */
  archiveReply(plan: ResponsePlan, framesBySegment: Map<string, Buffer[]>, sampleRate: number, text: string): Promise<string | null> {
    if (!this.audio) return Promise.resolve(null);
    const chunks: Buffer[] = [];
    const spoken: string[] = [];
    // C08：暂存字符预算超限已舍弃后续待播文本时，归档音频必须标为 partial，不得冒充 complete
    let complete = plan.textClosed && !plan.truncated && !plan.stagedOverflow;
    for (const segment of plan.segments) {
      if (segment.state === 'failed' || segment.state === 'cancelled' || (segment.completeness !== null && segment.completeness !== 'complete')) {
        complete = false;
      }
      const frames = framesBySegment.get(segment.segmentId) ?? [];
      if (frames.length === 0) {
        if (segment.kind === 'content') complete = false;
        continue;
      }
      chunks.push(...frames);
      if (segment.kind === 'content') spoken.push(segment.text);
    }
    if (chunks.length === 0) return Promise.resolve(null);
    const completeness = complete ? 'complete' : 'partial';
    return this.saveAudio(plan.responseId, chunks, sampleRate, 'assistant', text, completeness === 'complete' ? spoken.join('') : null, completeness, plan.profile);
  }

  private async saveAudio(
    turnId: string, chunks: Buffer[], sampleRate: number, direction: VoiceDirection,
    text: string | null, transcript: string | null, completeness: 'complete' | 'partial' | null, replyProfile?: VoiceProfile
  ): Promise<string | null> {
    const audio = this.audio;
    if (!audio || chunks.length === 0) return null;
    const profile = replyProfile ?? audio.profile;
    const messageId = 'call-' + audio.callId + '-t' + turnId.slice(-12) + (direction === 'user' ? '-u' : '-r');
    const previous = audio.assetsRepo.findByMessageId(messageId);
    if (previous) return previous.id;
    const assetId = randomUUID();
    const objectKey = 'voice/calls/' + audio.callId + '/' + messageId + '/' + assetId + (direction === 'user' ? '/audio.wav' : '/reply.wav');
    const wav = buildWav(Buffer.concat(chunks), sampleRate);
    try {
      await audio.store.put(objectKey, wav, 'audio/wav');
      const result = audio.assetsRepo.insert({
        id: assetId, conversationId: audio.conversationId, messageId,
        callId: audio.callId, turnId, direction,
        voiceProfile: profile.id, provider: direction === 'assistant' ? profile.provider : 'call', providerVoiceId: direction === 'assistant' ? profile.voiceId || null : null,
        audioFormat: 'wav', sampleRate, durationMs: pcmDurationMs(wav.length - 44, sampleRate),
        language: profile.language, emotion: null, text, ttsScript: null, transcript,
        objectKey, checksum: null, completeness: completeness ?? undefined,
        modelRevision: direction === 'assistant' ? audio.modelRevision : null,
        profileVersion: direction === 'assistant' ? profile.version ?? null : null,
        expression: null,
        createdAt: Date.now()
      });
      if (!result.inserted) {
        await audio.store.delete?.(objectKey).catch((error) => this.logger.warn('duplicate_call_audio_cleanup_failed', errorFields(error)));
        return result.existing.id;
      }
      this.logger.info(direction === 'assistant' ? 'reply_audio_archived' : 'user_audio_archived', { turn_id: turnId, asset_id: assetId, completeness });
      return assetId;
    } catch (error) {
      this.logger.warn(direction === 'assistant' ? 'reply_audio_archive_failed' : 'user_audio_asset_failed', { ...errorFields(error), turn_id: turnId });
      return null;
    }
  }
}
