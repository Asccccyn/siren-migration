/**
 * 环境观察（协议 v3，S 侧）：只负责"来源窗口与生命周期"，不做声音分类。
 *
 * - 来源：通话期间同一路上行 PCM 的连续分支。每个窗口首尾相接，所以覆盖是连续的；
 * - 较重分析在 O（唯一音频分析责任方），S 只提交窗口、接收正式结果并保存投递投影；
 * - 连续的轻量检测只用来决定"明显变化时提前提交"，不产出类别；
 * - 自身播放期间的窗口如实标注"可能受污染"，不因播放而停掉分析（否则出现覆盖缺口）；
 * - 分析在途时窗口继续累积到上限；超限部分如实记为覆盖缺口，不无限积压原音；
 * - 挂断/静音立即停止采集与投递资格；迟到结果按代次丢弃，旧观察不进入下一通电话。
 */
import type { EnvironmentObservation, EnvironmentSoundEvent } from '@siren/contracts';
import { errorFields, type Logger } from '@siren/telemetry';
import { PositionedAudio } from './positioned-audio.ts';

export interface EnvironmentAnalysisEvent {
  /** O 合同内的声音类别 */
  cls: string;
  startMs: number;
  endMs: number;
  duration: 'short' | 'continuous';
  uncertainty: 'low' | 'medium' | 'high';
}

export interface EnvironmentAnalysisResult {
  analysisId: string;
  events: EnvironmentAnalysisEvent[];
  method?: string;
  modelVersion?: string;
  /** True only on verified source purge; false means purge is not confirmed. */
  rawAudioPurged?: boolean;
}

export interface EnvironmentWindowMeta {
  callId: string;
  conversationId: string | null;
  captureId?: string;
  windowIndex: number;
  from: string;
  to: string;
}

/** 提交一个窗口给 O（由 O 适配器实现）。窗口 PCM 为 16k mono PCM16 */
export type EnvironmentAnalyzer = (window: { pcm: Buffer; meta: EnvironmentWindowMeta }, signal: AbortSignal) => Promise<EnvironmentAnalysisResult>;

export interface EnvironmentObserverDeps {
  callId: string;
  conversationId: string | null;
  sampleRate: number;
  params: { windowS: number; maxWindowS: number; ttlS: number };
  logger: Logger;
  /** 未配置 O 分析=null：观察不可用，不提交任何窗口 */
  analyze: EnvironmentAnalyzer | null;
  onObservation?: (observation: EnvironmentObservation) => void;
}

interface Gap {
  from: string;
  to: string;
  reason: string;
}

export class EnvironmentObserver {
  private readonly log: Logger;
  private readonly window = new PositionedAudio();
  private windowIndex = 0;
  private windowStartedAt: number | null = null; // epoch ms of first sample
  private inflight: Promise<void> | null = null;
  private inflightAbort: AbortController | null = null;
  private generation = 0;
  private closed = false;
  private paused = false;
  /** 客户端报告"正在播放"的采样区间（用于自身播放污染标注） */
  private playbackIntervals: Array<[number, number]> = [];
  private playbackFrom: number | null = null;
  private pendingGaps: Gap[] = [];
  /** 尚未过期、尚未被后续观察带走的短事件摘要（按类别+发生时间去重） */
  private carried: Array<EnvironmentSoundEvent & { key: string }> = [];
  private continuous: Array<{ cls: string; uncertainty: EnvironmentSoundEvent['uncertainty'] }> = [];
  private lastSubmitAt = 0;
  private lastSalientAt = 0;
  /** 轻量显著变化检测的噪声底（RMS，指数平滑） */
  private noiseFloor = 0;
  private latest?: {
    observation: EnvironmentObservation;
    from: number;
    to: number;
    detected: EnvironmentAnalysisEvent[];
  };
  private position = 0;
  private captureId = 'cap0';

  constructor(private readonly deps: EnvironmentObserverDeps) {
    this.log = deps.logger.child({ component: 'environment', call_id: deps.callId });
  }

  get available(): boolean {
    return this.deps.analyze !== null;
  }

  /** D10/D12 + C13：绑定当前采集代次，确保同通电话按 (callId, captureId) 隔离 O 任务，
   *  切换采集代次时结束旧代次暂存摘要，防止跨代次事件错挂到新代次编号上 */
  setCaptureId(captureId: string): void {
    if (!captureId || captureId === this.captureId) return;
    this.captureId = captureId;
    this.latest = undefined;
    this.generation += 1;
    this.inflightAbort?.abort();
    this.inflightAbort = null;
    this.playbackIntervals = [];
    this.playbackFrom = null;
    this.carried = [];
    this.continuous = [];
    this.discardWindow('capture_restarted');
  }

  /** D10：当声纹核验拒绝旁人声时，若已有足够窗口音频则提前触发一次真实 O 环境分析（绝不伪造假观察） */
  triggerEarly(reason: string): void {
    if (this.closed || this.paused || this.inflight || !this.available) return;
    const durSamples = (this.window.endPosition ?? 0) - (this.window.startPosition ?? 0);
    if (durSamples < this.samplesFor(800)) return;
    void this.submit(Date.now(), reason);
  }

  /** Attach acoustic evidence only to the admitted speech interval in this capture.
   * A late analysis never opens another turn or holds up dialogue indefinitely. */
  async forSpeech(from: number, to: number): Promise<EnvironmentObservation | undefined> {
    if (this.closed || this.paused || !this.available || to <= from || from >= this.position) return;
    const generation = this.generation;
    const covered = this.latest && Date.parse(this.latest.observation.expires_at) > Date.now()
      && this.latest.from <= from && this.latest.to >= to;
    if (!covered) this.triggerEarly('admitted_speech');
    if (!covered && this.inflight) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([this.inflight, new Promise<void>(resolve => { timer = setTimeout(resolve, 600); })]);
      } finally { clearTimeout(timer); }
    }
    const latest = this.latest;
    if (this.closed || this.paused || this.generation !== generation || !latest ||
        Date.parse(latest.observation.expires_at) <= Date.now()) return;
    const start = Math.max(from, latest.from);
    const end = Math.min(to, latest.to);
    if (start >= end) return;
    const epoch = Date.parse(latest.observation.window.from);
    const events: EnvironmentSoundEvent[] = [];
    for (const sound of latest.detected) {
      if (sound.cls === 'speech') continue; // ordinary speech alone is not a background event
      const a = Math.max(start, latest.from + this.samplesFor(sound.startMs));
      const b = Math.min(end, latest.from + this.samplesFor(sound.endMs));
      if (a >= b) continue;
      events.push({
        class: sound.cls, duration: sound.duration, uncertainty: sound.uncertainty,
        at: new Date(epoch + (a - latest.from) * 1000 / this.deps.sampleRate).toISOString(),
        end_at: new Date(epoch + (b - latest.from) * 1000 / this.deps.sampleRate).toISOString()
      });
    }
    if (!events.length) return;
    return { ...latest.observation, events, coverage: { analyzed_s: (end - start) / this.deps.sampleRate, gaps: [] } };
  }

  /** 上行帧到达（通话期间持续调用） */
  onAudio(pcm: Buffer, range: { fromPos: number; toPos: number }, now: number = Date.now()): void {
    if (this.closed || this.paused || !this.available) return;
    this.position = range.toPos;
    if (this.windowStartedAt === null) this.windowStartedAt = now;
    this.window.append(pcm, range.fromPos);
    const maxBytes = this.bytesFor(this.deps.params.maxWindowS);
    if (this.window.byteLength >= maxBytes && this.inflight) {
      // 分析仍在途且窗口已达上限：这一段如实记为没有分析覆盖，不无限积压原音
      const gap = this.closeWindow(now);
      this.pendingGaps.push({ from: gap.from, to: gap.to, reason: 'analysis_busy' });
      this.log.info('environment_coverage_gap', { reason: 'analysis_busy', seconds: this.deps.params.maxWindowS });
      return;
    }
    this.detectSalience(pcm, now);
    if (this.window.byteLength >= this.bytesFor(this.deps.params.windowS)) void this.submit(now, 'window_full');
  }

  /** 客户端播放状态变化：记录自身发声的采样区间 */
  onPlaybackState(playing: boolean): void {
    if (playing) {
      if (this.playbackFrom === null) this.playbackFrom = this.position;
    } else if (this.playbackFrom !== null) {
      this.playbackIntervals.push([this.playbackFrom, this.position]);
      this.playbackFrom = null;
    }
  }

  setPaused(paused: boolean): void {
    this.paused = paused;
    if (paused) {
      this.latest = undefined;
      this.generation += 1;
      this.inflightAbort?.abort();
      this.inflightAbort = null;
      this.discardWindow('muted');
    }
  }

  /** 通话终结：丢弃缓存与投递资格，真实取消在途分析并按代次丢弃迟到结果 */
  shutdown(): void {
    this.closed = true;
    this.latest = undefined;
    this.generation += 1;
    this.inflightAbort?.abort();
    this.inflightAbort = null;
    this.window.clear();
    this.carried = [];
    this.continuous = [];
  }

  settled(): Promise<void> {
    return this.inflight ?? Promise.resolve();
  }

  // -------------------------------------------------------------------------

  /** 轻量连续检测：能量相对噪声底的突变=明显变化，提前提交当前窗口 */
  private detectSalience(pcm: Buffer, now: number): void {
    let energy = 0;
    const samples = pcm.length >> 1;
    for (let i = 0; i < samples; i++) {
      const value = pcm.readInt16LE(i * 2) / 32768;
      energy += value * value;
    }
    const rms = samples > 0 ? Math.sqrt(energy / samples) : 0;
    if (this.noiseFloor === 0) this.noiseFloor = Math.max(rms, 1e-4);
    else this.noiseFloor = this.noiseFloor * 0.995 + Math.max(rms, 1e-4) * 0.005;
    const jumpDb = rms > 0 ? 20 * Math.log10(rms / this.noiseFloor) : -120;
    const windowMs = (this.window.endPosition ?? 0) - (this.window.startPosition ?? 0);
    if (jumpDb >= 9 && now - this.lastSalientAt > 3000 && windowMs >= this.samplesFor(3000) && now - this.lastSubmitAt > 5000 && !this.inflight) {
      this.lastSalientAt = now;
      void this.submit(now, 'salient_change');
    }
  }

  private async submit(now: number, trigger: string): Promise<void> {
    if (this.closed || this.paused || this.inflight || !this.deps.analyze || this.windowStartedAt === null) return;
    const generation = this.generation;
    const windowCaptureId = this.captureId;
    const from = new Date(this.windowStartedAt).toISOString();
    const startSample = this.window.startPosition ?? 0;
    const endSample = this.window.endPosition ?? 0;
    const to = new Date(this.windowStartedAt + (endSample - startSample) / this.deps.sampleRate * 1000).toISOString();
    const slice = this.window.sliceFrom(startSample);
    const pcm = slice.audio;
    const windowIndex = ++this.windowIndex;
    this.window.clear();
    this.windowStartedAt = now;
    this.lastSubmitAt = now;
    const contamination = this.contaminationRatio(startSample, endSample);
    const controller = new AbortController();
    this.inflightAbort = controller;
    let run: Promise<void> = Promise.resolve();
    run = (async () => {
      try {
        const result = await this.deps.analyze!(
          {
            pcm,
            meta: {
              callId: this.deps.callId,
              conversationId: this.deps.conversationId,
              captureId: windowCaptureId,
              windowIndex,
              from,
              to
            }
          },
          controller.signal
        );
        if (generation !== this.generation || this.closed) return; // 迟到结果：不进入已结束的通话
        this.publish(result, { from, to }, pcm.length >> 1, contamination, windowCaptureId, startSample);
      } catch (error) {
        if (generation !== this.generation || this.closed) return;
        // 分析失败：这段没有结论，如实记为覆盖缺口；不阻塞通话
        this.pendingGaps.push({ from, to, reason: 'analysis_failed' });
        this.log.warn('environment_analysis_failed', errorFields(error));
      } finally {
        if (this.inflight === run) this.inflight = null;
        if (this.inflightAbort === controller) this.inflightAbort = null;
      }
    })();
    this.inflight = run;
    this.log.debug('environment_window_submitted', { trigger, window_index: windowIndex, ms: Math.round((endSample - startSample) / this.deps.sampleRate * 1000) });
    await run;
  }

  private publish(
    result: EnvironmentAnalysisResult,
    window: { from: string; to: string },
    analyzedSamples: number,
    contamination: number,
    windowCaptureId: string,
    startSample: number
  ): void {
    const { from, to } = window;
    const fromMs = Date.parse(from);
    const ttlMs = this.deps.params.ttlS * 1000;
    const nowMs = Date.now();
    const expiresAt = new Date(nowMs + ttlMs).toISOString();
    const contaminated = contamination > 0.2;
    const contaminationRatio = Math.round(contamination * 1000) / 1000;
    const short: Array<EnvironmentSoundEvent & { key: string }> = [];
    const continuousNow: typeof this.continuous = [];
    for (const event of result.events) {
      const at = new Date(fromMs + event.startMs).toISOString();
      if (event.duration === 'continuous') {
        // 相同持续背景去重：同一类别只保留最新状态
        if (!continuousNow.some((item) => item.cls === event.cls)) continuousNow.push({ cls: event.cls, uncertainty: event.uncertainty });
        continue;
      }
      const key = `${event.cls}@${Math.round((fromMs + event.startMs) / 1000)}`;
      if (!short.some((item) => item.key === key)) {
        const endAt = event.endMs > event.startMs ? new Date(fromMs + event.endMs).toISOString() : undefined;
        // C13：每项短事件保存自身所属的 analysis_id、capture_id、播放污染标记与原始有效期
        short.push({
          key,
          class: event.cls,
          at,
          ...(endAt ? { end_at: endAt } : {}),
          duration: 'short',
          uncertainty: event.uncertainty,
          analysis_id: result.analysisId,
          capture_id: windowCaptureId,
          possibly_contaminated: contaminated,
          contamination_ratio: contaminationRatio,
          expires_at: expiresAt
        });
      }
    }
    // 合并同代次内尚未过期的短事件摘要：不覆盖原事件的分析编号、污染标志与有效期
    const events = [
      ...this.carried.filter((item) => {
        if (item.capture_id && item.capture_id !== windowCaptureId) return false;
        const expMs = item.expires_at ? Date.parse(item.expires_at) : Date.parse(item.at) + ttlMs;
        return Number.isFinite(expMs) && expMs > nowMs && nowMs - Date.parse(item.at) < ttlMs;
      }),
      ...short
    ].filter((item, index, all) => all.findIndex((other) => other.key === item.key) === index);
    this.carried = events;
    this.continuous = continuousNow;
    const gaps = this.pendingGaps.filter((gap) => nowMs - Date.parse(gap.to) < ttlMs);
    this.pendingGaps = [];
    const observation: EnvironmentObservation = {
      observation_id: `env_${result.analysisId}`,
      analysis_id: result.analysisId,
      version: this.windowIndex,
      capture_id: windowCaptureId,
      source: {
        provider: 'oido',
        ...(result.method ? { method: result.method } : {}),
        ...(result.modelVersion ? { model_version: result.modelVersion } : {}),
        ...(result.rawAudioPurged !== undefined ? { raw_audio_purged: result.rawAudioPurged } : {})
      },
      window: { from, to },
      events: [
        ...this.continuous.map((item) => ({
          class: item.cls,
          at: to,
          duration: 'continuous' as const,
          uncertainty: item.uncertainty,
          analysis_id: result.analysisId,
          capture_id: windowCaptureId,
          possibly_contaminated: contaminated,
          contamination_ratio: contaminationRatio,
          expires_at: expiresAt
        })),
        ...events.map(({ key: _key, ...rest }) => rest)
      ],
      coverage: { analyzed_s: Math.round(analyzedSamples / this.deps.sampleRate), gaps },
      possibly_contaminated: contaminated,
      contamination_ratio: contaminationRatio,
      expires_at: expiresAt
    };
    this.log.info('environment_observation', {
      analysis_id: result.analysisId,
      events: observation.events.length,
      gaps: gaps.length,
      contaminated: observation.possibly_contaminated
    });
    this.latest = { observation, from: startSample, to: startSample + analyzedSamples, detected: result.events };
    this.deps.onObservation?.(observation);
  }

  private contaminationRatio(startSample: number, endSample: number): number {
    const total = endSample - startSample;
    const intervals = this.playbackFrom !== null
      ? [...this.playbackIntervals, [this.playbackFrom, Math.max(this.position, endSample)] as [number, number]]
      : this.playbackIntervals;
    if (total <= 0 || intervals.length === 0) return 0;
    let overlap = 0;
    for (const [from, to] of intervals) {
      overlap += Math.max(0, Math.min(to, endSample) - Math.max(from, startSample));
    }
    // 只保留仍可能重叠的区间，避免无限增长
    this.playbackIntervals = this.playbackIntervals.filter(([, to]) => to > endSample - this.samplesFor(this.deps.params.ttlS * 1000));
    return Math.min(1, overlap / total);
  }

  private closeWindow(now: number): { from: string; to: string } {
    const startSample = this.window.startPosition ?? 0;
    const endSample = this.window.endPosition ?? 0;
    const from = new Date(this.windowStartedAt ?? now).toISOString();
    const to = new Date((this.windowStartedAt ?? now) + (endSample - startSample) / this.deps.sampleRate * 1000).toISOString();
    this.window.clear();
    this.windowStartedAt = null;
    return { from, to };
  }

  private discardWindow(reason: string): void {
    if (this.window.byteLength > 0) {
      this.pendingGaps.push({
        from: new Date(this.windowStartedAt ?? Date.now()).toISOString(),
        to: new Date(Date.now()).toISOString(),
        reason
      });
    }
    this.window.clear();
    this.windowStartedAt = null;
  }

  private bytesFor(seconds: number): number {
    return Math.round(this.deps.sampleRate * seconds) * 2;
  }

  private samplesFor(ms: number): number {
    return Math.round((this.deps.sampleRate * ms) / 1000);
  }
}
