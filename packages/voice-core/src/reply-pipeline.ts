/**
 * ReplyPipeline：单轮回复的「Core 流 -> 切句 -> 流式 TTS -> PCM 下发」流水线（规范第 15/25/40 节）。
 * 从 CallSession 中拆出：会话层只管协议与状态机，这里只管音频生产。
 *
 * - 深度 1 的句子预取（上一句播放期间预热下一句 TTS）
 * - 流式 TTS 失败 -> 批量 PCM 兜底
 * - 全程检查 turn.aborted，保证 barge-in 真正取消
 * - Stream Identity（P0-3）：每轮回复独立 output_stream_id；每个二进制帧前发
 *   {t:'pcm', stream_id, sequence, rate, bytes} JSON 头，binary 与流的对应不靠猜
 * - 采样率全链路保留（P0-7）：rate 取每个 chunk 的真实值
 */
import { randomUUID } from 'node:crypto';
import type { CoreBridge, CoreInterruption } from '@siren/core-bridge';
import type {
  PcmChunk,
  ServerWsMessage,
  TtsProvider,
  VoiceProfile,
  VoiceStyle
} from '@siren/contracts';
import type { CallPlaybackEvidence } from '@siren/contracts';
import { ProviderError, REALTIME_OUTPUT_SAMPLE_RATE } from '@siren/contracts';
import { chunkPcm16, samplesForDuration } from '@siren/audio';
import { type Logger } from '@siren/telemetry';
import type { SirenConfig } from './config.ts';
import type { PrebufferedAsrSession } from './asr-prebuffer.ts';
import type { LatencyTracker } from '@siren/telemetry';
import { AsyncQueue, EagerIterable } from './async-queue.ts';
import { SentenceSplitter, streamSentences } from './sentence-splitter.ts';
import { emotionToFillerCategory, resolveStyle } from './emotion.ts';
import type { FillerManager } from './filler-manager.ts';

/** 内部信号：本轮已被打断 */
export class TurnAbortedError extends Error {
  constructor() {
    super('turn aborted');
    this.name = 'TurnAbortedError';
  }
}

/** 分配一次 TTS 输出流的标识（P0-3：out_ 前缀 + 随机） */
export function newOutputStreamId(): string {
  return `out_${randomUUID().replace(/-/g, '').slice(0, 20)}`;
}

/** 一轮通话的运行时状态（CallSession 创建，流水线读写音频相关字段） */
export interface ActiveTurn {
  index: number;
  turnId: string;
  inputId: string;
  interruptedTurn?: CoreInterruption;
  outputStreamId: string;
  /** 下行二进制帧序号（在每个 pcm 头中递增） */
  nextSequence: number;
  userText: string;
  transcriptAdopted: boolean;
  /** Core 已送达的全部原始文本（S1011-021：独立于切句与播放进度，错误时保真） */
  receivedText: string;
  /** 本轮已上行音频字节（S1011-025 预算计量） */
  audioBytes: number;
  /** 2026-10-24 协议②音频链：本轮上行 PCM 分片（有界，随 audioBytes 同限）——采纳后落原声资产 */
  pcmChunks: Buffer[];
  /** 已落原声资产引用（siren:<asset_id>）——随 CoreTurnInput 上桥，est 取回绑消息供 oído */
  audioRef?: string;
  userAudioSave?: Promise<string | null>;
  replyAudio: Array<{ text: string; chunks: PcmChunk[]; complete: boolean }>;
  replyTextComplete: boolean;
  sentAudioMs: number;
  fillerAudioMs: number;
  playback: CallPlaybackEvidence;
  asr: PrebufferedAsrSession;
  /** 本轮收到的 ASR partial 数（1002 空转写排障：0=火山侧全聋） */
  asrPartials: number;
  metrics: LatencyTracker;
  startedAt: number;
  /** 用户显式 abort */
  aborted: boolean;
  /** TTS 生成取消信号：barge-in 时立即终止 provider 上游（P0-2/P0-9） */
  ttsAbort: AbortController;
  /** LLM 已输出的完整文本 */
  fullText: string;
  /** 完整下发的句子，不代表客户端已播放，更不代表用户已听。 */
  sentText: string;
  pcmStarted: boolean;
  /** B6：挂起中的延迟 filler 取消柄（正文首音/出错/收尾路径调用；无挂起=null） */
  fillerCancel?: (() => void) | null;
  written: boolean;
}

export type ReplyResult =
  | { status: 'ok' }
  | { status: 'aborted' }
  | { status: 'failed'; kind: 'tts' | 'core'; error: unknown };

/** 会话层提供给流水线的输出通道 */
export interface ReplyPipelinePort {
  sendJson(message: ServerWsMessage, turn: ActiveTurn): void;
  sendRaw(frame: Buffer, turn: ActiveTurn): boolean;
  /** 第一帧音频即将下发（会话层完成 thinking -> speaking 迁移） */
  onFirstAudio(turn: ActiveTurn): void;
}

export interface ReplyPipelineDeps {
  config: SirenConfig;
  logger: Logger;
  callId: string;
  conversationId: string | null;
  profile: VoiceProfile;
  tts: TtsProvider;
  core: CoreBridge;
  fillers: FillerManager;
  /** B6：filler 延迟阈值 ms（默认 2000；首音在阈值内到达则不插） */
  fillerDelayMs?: number;
}

export class ReplyPipeline {
  private readonly log: Logger;

  constructor(
    private readonly deps: ReplyPipelineDeps,
    private readonly port: ReplyPipelinePort
  ) {
    this.log = deps.logger.child({ component: 'reply-pipeline', call_id: deps.callId });
  }

  async run(turn: ActiveTurn): Promise<ReplyResult> {
    const style: VoiceStyle = resolveStyle(this.deps.profile);
    const splitter = new SentenceSplitter();
    const sentenceQueue = new AsyncQueue<{ sentence: string; eager: EagerIterable<PcmChunk> }>();
    const synthesizers: EagerIterable<PcmChunk>[] = [];
    // F07：失败路径的取消信号——pipeline 出错时除 user abort 外也要终止在途 TTS，
    // 否则已排队的句子继续在后台合成，浪费供应商配额
    const failureAbort = new AbortController();
    const ttsSignal: AbortSignal = AbortSignal.any([turn.ttsAbort.signal, failureAbort.signal]);

    // 生产者：core 句子 -> 预取的 TTS chunk 流（深度 1 的流水线）
    const producer = (async () => {
      try {
        const deltas = this.mapCoreDeltas(turn, ttsSignal);
        for await (const sentence of streamSentences(deltas, splitter)) {
          turn.fullText += sentence;
          turn.metrics.mark('first_sentence_ready');
          while (sentenceQueue.size >= 2 && !turn.aborted && !sentenceQueue.closed) {
            await sentenceQueue.waitForDrain(1);
          }
          if (turn.aborted || sentenceQueue.closed) throw new TurnAbortedError();
          const segment = { text: sentence, chunks: [] as PcmChunk[], complete: false };
          turn.replyAudio.push(segment);
          const eager = new EagerIterable(() => this.synthSentenceToPcm(turn, segment, style, ttsSignal));
          synthesizers.push(eager);
          // 真实预取（审计修复）：句子进入队列即开始 TTS，
          // 上一句播放期间下一句已在合成，而不是等消费者迭代才启动
          eager.start();
          sentenceQueue.push({ sentence, eager });
        }
        if (!ttsSignal.aborted) turn.replyTextComplete = true;
      } catch (error) {
        if (!turn.aborted) sentenceQueue.fail(error);
      } finally {
        sentenceQueue.close();
      }
    })();

    // B6（2026-11-04，执行稿 B6）：filler 延迟插播——正文首音在阈值内到达则不插
    // （不合语境的"嗯嗯/好好"比沉默更差；1s 罐头接不住 9-18s 首音延迟，先止住错插）。
    // turn.pcmStarted 由任何 sendAudioChunk（含 filler 自身）置位=天然去重。
    let fillerTimer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
      fillerTimer = null;
      this.maybePlayFiller(turn);
    }, this.deps.fillerDelayMs ?? 2000);
    const cancelFiller = (): void => { if (fillerTimer) { clearTimeout(fillerTimer); fillerTimer = null; } };
    turn.fillerCancel = cancelFiller;
    try {

      for await (const item of sentenceQueue) {
        for await (const chunk of item.eager) {
          this.sendAudioChunk(turn, chunk);
        }
        turn.sentText += item.sentence;
      }
      await producer;
    } catch (error) {
      // F07 错误路径必须按序解锁：先关队列（唤醒卡在 waitForDrain 的生产者）、
      // 再取消在途 TTS、最后才收敛生产者——任何颠倒都会重新互等。
      // S1011-017：收敛为有界等待——生产者可能阻塞在 Core 读取（failureAbort 管不到），
      // 500ms 未落定即 core.cancel 真正终止上游，再等它退出
      sentenceQueue.close();
      failureAbort.abort();
      let producerDone = false;
      const joined = producer.catch(() => undefined).then(() => {
        producerDone = true;
      });
      await Promise.race([joined, new Promise((resolve) => setTimeout(resolve, 500))]);
      if (!producerDone) {
        void this.deps.core.cancel(turn.turnId).catch(() => undefined);
        await joined;
      }
      cancelFiller();
      if (error instanceof TurnAbortedError || turn.aborted) return { status: 'aborted' };
      const isTts = error instanceof ProviderError && error.code === 'tts_failed';
      return { status: 'failed', kind: isTts ? 'tts' : 'core', error };
    } finally {
      // 取消后仍要收回预取任务；随后保存的 PCM 不会再被迟到生成修改。
      failureAbort.abort();
      await Promise.all(synthesizers.map(synthesizer => synthesizer.settled()));
    }
    cancelFiller();
    return { status: 'ok' };
  }

  private mapCoreDeltas(turn: ActiveTurn, signal: AbortSignal): AsyncGenerator<string> {
    const core = this.deps.core;
    const input = {
      conversationId: this.deps.conversationId ?? undefined,
      callId: this.deps.callId,
      turnId: turn.turnId,
      text: turn.userText,
      modality: 'voice_call' as const,
      ...(turn.audioRef ? { audioRef: turn.audioRef } : {}),
      ...(turn.interruptedTurn ? { interruptedTurn: turn.interruptedTurn } : {})
    };
    return (async function* () {
      for await (const delta of core.streamReply(input)) {
        // S1011-017：TTS 失败/本轮取消同样终止 Core 消费（不只 turn.aborted）
        if (turn.aborted || signal.aborted) throw new TurnAbortedError();
        turn.metrics.mark('llm_first_token');
        turn.receivedText += delta.text; // S1011-021：原始正文独立累积
        yield delta.text;
      }
    })();
  }

  /** 单句合成：流式优先，失败回退批量 PCM（规范第 40 节降级链）。
   * F12：降级只在句子尚未输出任何音频时进行——流式已下发前缀后再批量合成
   * 整句会重播句首，此时按 tts_failed 失败处理，保留已播出内容 */
  private async *synthSentenceToPcm(
    turn: ActiveTurn,
    segment: ActiveTurn['replyAudio'][number],
    style: VoiceStyle,
    signal: AbortSignal
  ): AsyncGenerator<PcmChunk> {
    if (signal.aborted) throw new TurnAbortedError();
    const sentence = segment.text;
    const request = {
      text: sentence,
      profile: this.deps.profile,
      style,
      format: 'pcm' as const,
      sampleRate: REALTIME_OUTPUT_SAMPLE_RATE,
      language: this.deps.profile.language
    };
    let emitted = false;
    try {
      for await (const chunk of this.deps.tts.synthesizeStream(request, signal)) {
        if (turn.aborted || signal.aborted) throw new TurnAbortedError();
        turn.metrics.mark('tts_first_chunk');
        emitted = true;
        const pcm = { audio: chunk.audio, sampleRate: chunk.sampleRate };
        segment.chunks.push(pcm);
        yield pcm;
      }
      if (signal.aborted) throw new TurnAbortedError();
      segment.complete = true;
      return;
    } catch (error) {
      // provider 被 abort 时上游抛错：翻译成本轮取消信号
      if (turn.aborted || signal.aborted) throw new TurnAbortedError();
      if (error instanceof TurnAbortedError) throw error;
      // S1011-018：流式链路的原生异常（网络/超时/解析）在此归属化为 tts_failed，不再落 core 分支
      if (!(error instanceof ProviderError)) {
        throw new ProviderError('tts_failed', 'reply-pipeline', `tts stream failed: ${(error as Error).message}`, error);
      }
      if (emitted) {
        this.log.warn('tts_stream_failed_after_partial_audio', {
          turn_index: turn.index,
          sentence_len: sentence.length
        });
        throw new ProviderError('tts_failed', 'reply-pipeline', 'tts stream failed after partial audio emitted');
      }
    }
    // 降级：Batch TTS（按 provider 返回的真实采样率）；仅零输出句子可整句重来。
    // S1011-016：批量合成同样受本轮取消约束；S1011-018：批量链路异常归属化为 tts_failed
    this.log.warn('tts_stream_fallback_batch', { turn_index: turn.index, sentence_len: sentence.length });
    const result = await this.deps.tts.synthesize(request, signal).catch((error: unknown) => {
      if (turn.aborted || signal.aborted || error instanceof TurnAbortedError) throw new TurnAbortedError();
      throw new ProviderError('tts_failed', 'reply-pipeline', `tts batch fallback failed: ${(error as Error).message}`, error);
    });
    turn.metrics.mark('tts_first_chunk');
    for (const frame of chunkPcm16(result.audio, samplesForDuration(result.sampleRate, 20))) {
      if (turn.aborted || signal.aborted) throw new TurnAbortedError();
      const pcm = { audio: frame, sampleRate: result.sampleRate };
      segment.chunks.push(pcm);
      yield pcm;
    }
    segment.complete = true;
  }

  private maybePlayFiller(turn: ActiveTurn): void {
    if (!this.deps.fillers.available || turn.aborted) return;
    const style = resolveStyle(this.deps.profile);
    const frames = this.deps.fillers.pickFrames(
      this.deps.profile.id,
      emotionToFillerCategory(style.emotion)
    );
    if (!frames || frames.length === 0) return;
    turn.metrics.setFillerPlayed();
    this.log.info('filler_played', { turn_index: turn.index });
    for (const frame of frames) {
      // C11：filler 帧只计历史首音口径（audio_play_request），不占正文首音
      this.sendAudioChunk(turn, { audio: frame, sampleRate: REALTIME_OUTPUT_SAMPLE_RATE }, 'filler');
    }
  }

  /** 每个二进制帧前发 JSON 头：stream_id + sequence + 真实 rate + bytes（P0-3/P0-7）。
   * C11：kind 区分 filler 与正文——正文首帧额外标记 content_audio_play_request，
   * filler 只进历史首音口径（audio_play_request），正文首音指标不再被 filler 污染。 */
  private sendAudioChunk(turn: ActiveTurn, chunk: PcmChunk, kind: 'filler' | 'content' = 'content'): void {
    if (turn.aborted) throw new TurnAbortedError();
    if (kind === 'content' && turn.fillerCancel) { turn.fillerCancel(); turn.fillerCancel = null; } // B6：正文首音=取消挂起 filler
    const first = !turn.pcmStarted;
    turn.pcmStarted = true;
    if (first) this.port.onFirstAudio(turn);
    turn.metrics.mark('audio_play_request');
    if (kind === 'content') turn.metrics.mark('content_audio_play_request');
    this.port.sendJson({
      t: 'pcm',
      stream_id: turn.outputStreamId,
      sequence: turn.nextSequence++,
      rate: chunk.sampleRate,
      bytes: chunk.audio.length
    }, turn);
    if (this.port.sendRaw(chunk.audio, turn)) {
      const durationMs = chunk.audio.length / 2 / chunk.sampleRate * 1000;
      if (kind === 'content') turn.sentAudioMs += durationMs;
      else turn.fillerAudioMs += durationMs;
    }
  }
}
