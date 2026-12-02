import { afterEach, expect, it, vi } from 'vitest';
import { HttpCoreBridge } from '@siren/core-bridge';
import { silentLogger } from './helpers.ts';
import { deferred, destroyRigSessions, say, setup, until } from './v3-helpers.ts';

afterEach(() => { destroyRigSessions(); vi.unstubAllGlobals(); });

it('records the real HTTP bridge calls when a user hangs up inside the retry wait', async () => {
  const retryStarted = deferred<void>();
  const logger = { ...silentLogger,
    child() { return this; },
    warn(event: string) { if (event === 'core_unreachable_retry') retryStarted.resolve(); },
  };
  const streams: Array<{ turn: string; localHangup: boolean; stillAbortable: boolean }> = [];
  const cancellations: string[] = [];
  let hangingUp = false;
  vi.stubGlobal('fetch', async (input: string, init: RequestInit) => {
    const url = new URL(input);
    expect(url.origin).toBe('http://local-probe.invalid');
    expect(init.method).toBe('POST');
    const args = JSON.parse(String(init.body));
    if (url.pathname.endsWith('/cancel')) {
      cancellations.push(args.turn_id);
      return new Response('{}');
    }
    expect(url.pathname).toBe('/v1/chat/stream');
    if (!args.trigger) {
      streams.push({ turn: args.turn_id, localHangup: hangingUp, stillAbortable: !init.signal?.aborted });
      if (streams.length === 1) throw new TypeError('injected connection failure before admission');
    }
    return new Response('{"type":"done"}\n', { headers: { 'content-type': 'application/x-ndjson' } });
  });
  const core = new HttpCoreBridge({ baseUrl: 'http://local-probe.invalid' });
  const { h, client } = setup({ core, logger });
  await client.connect();
  const spoken = say(client, 'synthetic-utterance');
  await Promise.race([retryStarted.promise, spoken.then(() => until(() => streams.length === 2, 1000, 'retry point'))]);
  expect(streams).toHaveLength(1);
  hangingUp = true;
  h.session.handleMessage({ t: 'hangup' });
  await spoken;
  await until(() => h.closeCalls.length > 0, 1000, 'voice session close');
  await new Promise(resolve => setTimeout(resolve, 500));
  expect(streams).toHaveLength(1);
  expect(cancellations).toHaveLength(0);
});
