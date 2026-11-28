import { afterEach, describe, expect, it, vi } from 'vitest';
import { HttpCoreBridge, type CoreTurnInput } from '@siren/core-bridge';

afterEach(() => vi.unstubAllGlobals());
const input: CoreTurnInput = { callId: 'audit-call', turnId: 'audit-turn', text: 'synthetic', modality: 'voice_call' };

function openBody(lines: unknown[]) {
  let canceled = 0;
  let signal: AbortSignal | undefined;
  let posted: Record<string, unknown> | undefined;
  const body = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new TextEncoder().encode(lines.map((line) => JSON.stringify(line)).join('\n') + '\n')); },
    cancel() { canceled++; }
  });
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
    signal = init.signal ?? undefined;
    posted = JSON.parse(String(init.body));
    return new Response(body);
  }));
  return { body, canceled: () => canceled, aborted: () => signal?.aborted, posted: () => posted };
}

describe('Core HTTP response ownership', () => {
  it('done retires an open HTTP body and ignores later frames', async () => {
    const response = openBody([{ type: 'delta', text: 'before' }, { type: 'done' }, { type: 'delta', text: 'after' }, { type: 'error', message: 'ignored' }]);
    const bridge = new HttpCoreBridge({ baseUrl: 'https://never-called.invalid' });
    const texts = [];
    for await (const delta of bridge.streamReply(input)) texts.push(delta.text);
    expect(texts).toEqual(['before']);
    expect(response.canceled()).toBe(1);
    expect(response.aborted()).toBe(true);
    expect(response.body.locked).toBe(false);
  });

  it('consumer return and Core error release the same body ownership', async () => {
    for (const fail of [false, true]) {
      const response = openBody(fail ? [{ type: 'error', message: 'synthetic' }] : [{ type: 'delta', text: 'prefix' }]);
      const bridge = new HttpCoreBridge({ baseUrl: 'https://never-called.invalid' });
      const iterator = bridge.streamReply(input);
      if (fail) await expect(iterator.next()).rejects.toMatchObject({ code: 'core_stream_error' });
      else { await iterator.next(); await iterator.return(undefined); }
      expect(response.canceled()).toBe(1);
      expect(response.body.locked).toBe(false);
      expect(response.aborted()).toBe(true);
    }
  });

  it('上桥的是片段粒度的播放事实（已生成 vs 实际听到），不是"已听文本"；程序触发话轮带 trigger', async () => {
    const response = openBody([{ type: 'admitted', est_turn_id: 'turn_est_1', replayed: false }, { type: 'done' }]);
    const bridge = new HttpCoreBridge({ baseUrl: 'https://never-called.invalid' });
    const admissions: unknown[] = [];
    for await (const delta of bridge.streamReply({
      ...input,
      playbackReport: [{
        responseId: 'old-turn', segmentsTotal: 3, segmentsDrained: 1,
        partial: { sequence: 2, playedSamples: 2400, totalSamples: 4800 }, unplayedFrom: 3, discarded: false
      }]
    }, (admission) => admissions.push(admission))) void delta;
    expect(response.posted()?.playback_report).toEqual([{
      response_id: 'old-turn', segments_total: 3, segments_drained: 1,
      partial: { sequence: 2, played_samples: 2400, total_samples: 4800 }, unplayed_from: 3, discarded: false
    }]);
    expect(response.posted()).not.toHaveProperty('interrupted_turn');
    expect(admissions).toEqual([{ estTurnId: 'turn_est_1', replayed: false }]);
  });

  it('程序触发的通话话轮：没有用户发言，trigger 随请求上桥，宿主自己决定说不说', async () => {
    const response = openBody([{ type: 'done' }]);
    const bridge = new HttpCoreBridge({ baseUrl: 'https://never-called.invalid' });
    for await (const delta of bridge.streamReply({
      ...input, text: '', trigger: { kind: 'proactive_opportunity', eventId: 'cevt_1', opportunityId: 'opp_1' }
    })) void delta;
    const posted = response.posted() as Record<string, unknown>;
    expect(posted.text).toBe('');
    expect(posted.trigger).toEqual({ kind: 'proactive_opportunity', event_id: 'cevt_1', opportunity_id: 'opp_1' });
  });
});
