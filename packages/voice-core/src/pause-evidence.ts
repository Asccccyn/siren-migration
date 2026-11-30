import type { EndpointVerdict } from './handoff-controller.ts';

type Prediction = (signal: AbortSignal) => Promise<EndpointVerdict>;
export interface PauseObservation { verdict: EndpointVerdict; unavailable: boolean }

/** One cancellable prediction per pause. Sample cadence never creates a second decision owner. */
export class PauseEvidence {
  private result: { key: string; at: number; verdict: EndpointVerdict; unavailable: boolean; retryAt: number } | null = null;
  private active: { key: string; abort: AbortController } | null = null;

  constructor(private readonly own: (work: Promise<unknown>) => void) {}

  observe(
    key: string,
    at: number,
    step: number,
    predict: (signal: AbortSignal) => Promise<PauseObservation>,
    changed: () => void,
    position = at,
    uncertainRetryStep = step
  ): EndpointVerdict | undefined {
    const last = this.result;
    if (last?.key === key) {
      if (last.verdict === 'complete') return last.verdict;
      if (last.unavailable) {
        if (position - last.retryAt < uncertainRetryStep) return last.verdict;
      } else if (last.at === at || at - last.at < step) {
        return last.verdict;
      }
    }
    if (this.active?.key === key) return undefined;
    this.invalidate();
    const request = { key, abort: new AbortController() };
    this.active = request;
    const work = predict(request.abort.signal).catch((): PauseObservation => ({ verdict: 'uncertain', unavailable: true })).then(observation => {
      if (this.active !== request || request.abort.signal.aborted) return;
      this.active = null;
      this.result = { key, at, ...observation, retryAt: position };
      changed();
    });
    this.own(work);
    return undefined;
  }

  async final(predict: Prediction): Promise<EndpointVerdict> {
    this.invalidate();
    const request = { key: 'final', abort: new AbortController() };
    this.active = request;
    const work = predict(request.abort.signal).catch((): EndpointVerdict => 'uncertain');
    this.own(work);
    try {
      return await work;
    } finally {
      if (this.active === request) this.active = null;
    }
  }

  invalidate(): void {
    this.active?.abort.abort();
    this.active = null;
    this.result = null;
  }
}
