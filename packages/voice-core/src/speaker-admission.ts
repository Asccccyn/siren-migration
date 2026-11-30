import type { SpeakerRange, SpeakerVerifier, SpeakerVerifyResult } from './oido-speaker-verifier.ts';

interface Span {
  from: number;
  cursor: number;
  end: number | null;
  retryAfter: number;
  attempts: number;
  last: SpeakerRange['status'] | null;
}

const FIRST_MS = 440;
const STEP_MS = 400;
const MAX_NEW_MS = 1200;
const MAX_ATTEMPTS = 4;

/** Per-input evidence ledger. A request names one span and two immutable sample
 * positions. Neither a later voiced edge nor a whole-turn match can enlarge it. */
export class SpeakerAdmission {
  private readonly queue: Span[] = [];
  private active: Span | null = null;
  private request: AbortController | null = null;
  private stopped = false;
  private position = 0;
  private lastOwner: { span: Span; end: number } | null = null;
  private readonly owners: Array<{ from: number; to: number }> = [];
  private readonly waiters = new Set<{ cutoff: number; done: () => void }>();
  through = 0;
  omittedUnverified = false;
  rejectionReason: 'speaker_unverified' | 'bystander_speech' | 'speaker_no_enrollment' = 'speaker_unverified';

  constructor(
    private readonly rate: number,
    private readonly verify: SpeakerVerifier,
    private readonly read: (from: number, to: number) => Buffer[],
    private readonly changed: (bystander: boolean) => void,
    private readonly own: (work: Promise<unknown>) => void
  ) {}

  get hasOwner(): boolean { return this.lastOwner !== null; }
  get ownerEnd(): number | null {
    return this.lastOwner ? Math.min(this.lastOwner.end, this.lastOwner.span.end ?? Infinity) : null;
  }
  get ownerSpeaking(): boolean { return this.active !== null && this.active.last === 'owner'; }
  get waiting(): boolean {
    // An already identified, continuously talking bystander cannot hold the floor.
    return this.queue.some(span => span !== this.active || (span.last !== 'bystander' && span.last !== 'unknown'));
  }

  begin(from: number): void {
    if (this.active?.from === from || this.stopped) return;
    if (this.active) this.end(from);
    const span: Span = { from, cursor: from, end: null, retryAfter: 0, attempts: 0, last: null };
    this.active = span;
    this.queue.push(span);
  }

  end(pos: number): void {
    if (this.active) {
      this.active.end = Math.max(this.active.from, pos);
      this.active = null;
    }
    this.pump();
  }

  observe(to: number): void {
    this.position = to;
    this.pump();
  }

  /** Seal only what had been captured at this cutoff. Later speech belongs to
   * another immutable span and cannot keep a revoked finalization waiting. */
  drain(cutoff: number): Promise<void> {
    this.end(cutoff);
    if (!this.outstanding(cutoff)) return Promise.resolve();
    return new Promise(resolve => this.waiters.add({ cutoff, done: resolve }));
  }

  stop(): void {
    this.stopped = true;
    this.request?.abort();
    this.request = null;
    this.queue.length = 0;
    this.active = null;
    this.wake();
  }

  /** Accepted source intervals shared by ASR, final verification, EOU and WAV.
   * The returned positions are in the capture clock, even after a rejected gap. */
  covered(from: number, to: number): Array<{ from: number; to: number }> {
    const out = [];
    for (const part of this.owners) {
      if (part.to <= from) continue;
      if (part.from >= to) break;
      out.push({ from: Math.max(from, part.from), to: Math.min(to, part.to) });
    }
    return out;
  }

  private outstanding(cutoff: number): boolean {
    return this.queue.some(s => s.cursor < Math.min(cutoff, s.end ?? Infinity));
  }

  private wake(): void {
    for (const waiter of this.waiters) {
      if (!this.outstanding(waiter.cutoff)) {
        this.waiters.delete(waiter);
        waiter.done();
      }
    }
  }

  private pump(): void {
    if (this.stopped || this.request) return;
    let span = this.queue[0];
    while (span && span.end !== null && span.cursor >= span.end) {
      this.queue.shift();
      span = this.queue[0];
    }
    this.wake();
    if (!span) return;
    const available = Math.min(span.end ?? this.position, this.position);
    const to = Math.min(available, span.cursor + this.rate * MAX_NEW_MS / 1000);
    const step = this.rate * (span.cursor === span.from ? FIRST_MS : STEP_MS) / 1000;
    if (to <= span.cursor || (span.end === null && (to - span.cursor < step || available < span.retryAfter))) return;
    // Left context stays within the very same acoustic span. Only newly covered
    // samples are adopted; oído returns individual decisions within this request.
    const from = Math.max(span.from, span.cursor - this.rate * FIRST_MS / 1000);
    const input = this.read(from, to);
    const abort = new AbortController();
    this.request = abort;
    span.attempts++;
    const work = (async () => {
      let result: SpeakerVerifyResult;
      try {
        result = input.reduce((n, b) => n + b.length / 2, 0) === to - from
          ? await this.verify(input, this.rate, abort.signal, 'range')
          : { status: 'unknown', reason: 'capture_gap' };
      } catch { result = { status: 'unknown', reason: 'verify_error' }; }
      if (abort.signal.aborted || this.stopped || this.request !== abort) return;
      this.request = null;
      // Keep the native model's right context in reserve until a subsequent
      // window can see a change of speaker, or the actual sound segment ends.
      const limit = span.end === null ? Math.max(span.cursor, to - (result.lookaheadSamples ?? 0)) : Math.min(to, span.end);
      const rows = result.ranges ?? [{ from: 0, to: to - from,
        status: result.status === 'cancelled' ? 'unknown' as const : result.status, reason: result.reason }];
      let bystander = false;
      const previous = span.cursor;
      for (const row of rows) {
        const left = Math.max(span.cursor, from + row.from);
        const right = Math.min(limit, from + row.to);
        if (right <= left) continue;
        const reason = row.reason ?? result.reason ?? 'speaker_unverified';
        const short = ['too_short', 'active_speech_too_short', 'silent_or_empty'].includes(reason);
        const transient = ['timeout', 'unreachable', 'verify_error'].includes(reason) || reason.startsWith('http_5');
        // Retry an undecided tail with more samples from its own span, or retry a
        // transiently failed sealed slice once. A successor's audio is never used.
        if (row.status === 'unknown' && right === limit && span.attempts < MAX_ATTEMPTS &&
            ((short && (span.end === null || span.end > to) && to - left < this.rate * MAX_NEW_MS / 1000) ||
             (transient && span.attempts < 2))) {
          span.retryAfter = to + this.rate * STEP_MS / 1000;
          break;
        }
        span.cursor = right;
        if (row.status === 'owner') {
          const tail = this.owners.at(-1);
          if (tail?.to === left) tail.to = right;
          else this.owners.push({ from: left, to: right });
          const end = Math.min(right, from + (row.speechEnd ?? row.to));
          if (end > left) this.lastOwner = { span, end };
        } else if (row.status === 'bystander') {
          bystander ||= span.last !== 'bystander';
          this.rejectionReason = 'bystander_speech';
        } else if (row.status === 'unknown') {
          this.omittedUnverified = true;
          this.rejectionReason = reason === 'no_enrollment' ? 'speaker_no_enrollment' : 'speaker_unverified';
        }
        if (row.status !== 'quiet') span.last = row.status;
      }
      if (span.cursor >= limit && span.cursor > previous) {
        span.attempts = 0;
        span.retryAfter = span.end === null ? to + this.rate * STEP_MS / 1000 : 0;
      }
      if (span.end === null && limit === previous) span.retryAfter = to + step;
      this.through = Math.max(this.through, span.cursor);
      if (span.end !== null && span.cursor >= span.end) this.queue.shift();
      this.wake();
      this.changed(bystander);
      this.pump();
    })();
    this.own(work);
  }
}
