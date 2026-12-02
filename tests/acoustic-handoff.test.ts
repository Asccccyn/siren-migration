import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import type { StreamAsrProvider } from '@siren/contracts';
import { TranscriptDraft } from '../packages/voice-core/src/transcript-draft.ts';
import { LIVEKIT_MINI_MODEL, TEXT_EOU_MODEL } from '../packages/voice-core/src/local-audio-endpoint.ts';
import { isPlaybackBackchannel } from '../packages/voice-core/src/input-coordinator.ts';
import { deferred, setup, until } from './v3-helpers.ts';

const finish: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of finish.splice(0).reverse()) await close(); });

function recognizer(onFeed: (pcm: Buffer) => string): StreamAsrProvider {
  return { async createStream(_options, handlers) {
    let text = '';
    let samples = 0;
    return {
      feed(pcm) {
        samples += pcm.length / 2;
        const next = onFeed(pcm);
        if (next && next !== text) {
          text = next;
          handlers.onResult?.({ text, segments: [{ key: '0', text, definite: true }] });
        }
      },
      async end() { return { text, language: 'zh-CN', durationMs: samples / 16, segments: [{ key: '0', text, definite: true }], finality: 'final' }; },
      abort() {}
    };
  } };
}

async function localCall(text: string, status = 200) {
  const payloads: Array<{ bytes: number; type?: string; turnSamples: number }> = [];
  const server = createServer(async (req, res) => {
    if (req.url === '/v1/end-of-turn/text') {
      let body = '';
      for await (const bytes of req) body += bytes;
      res.end(JSON.stringify({ model: TEXT_EOU_MODEL, probability: JSON.parse(body).text.includes('放在那张') ? 0.1 : 0.9, threshold: 0.5 }));
      return;
    }
    const parts: Buffer[] = [];
    for await (const chunk of req) parts.push(Buffer.from(chunk));
    payloads.push({ bytes: Buffer.concat(parts).length, type: req.headers['content-type'],
      turnSamples: Number(req.headers['x-turn-samples']) });
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ model: LIVEKIT_MINI_MODEL, probability: 0.9, threshold: 0.29 }));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  finish.push(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/end-of-turn`;
  const rig = setup({
    conversationId: null, asr: recognizer(pcm => pcm.some(b => b) ? text : ''),
    config: { HANDOFF_JUDGE: 'local', HANDOFF_ENDPOINT_URL: url, HANDOFF_COMPLETE_SILENCE_MS: '3000',
      HANDOFF_UNCERTAIN_SILENCE_MS: '8000' }
  });
  finish.push(async () => { rig.h.session.destroy(); await rig.h.session.settled(); rig.db.close(); });
  await rig.client.connect();
  rig.client.startInput('local');
  await rig.client.speak(800);
  return { rig, payloads };
}

describe('acoustic evidence at the live handoff and speaker boundary', () => {
  it('revises a same-text stability or time-range change exactly once', () => {
    const draft = new TranscriptDraft();
    const update = (text: string, definite: boolean, endMs: number) => {
      draft.applyResult(0, [{ key: 'a', text, definite, startMs: 0, endMs }]);
      return draft.revision;
    };
    expect([update('去刺', false, 500), update('去吃', false, 600), update('去吃', true, 600),
      update('去吃', true, 640), update('去吃', true, 640)]).toEqual([1, 2, 3, 4, 4]);
  });

  it('keeps the adopted tentative tail distinct from provider-confirmed words after an incomplete stream', () => {
    const draft = new TranscriptDraft();
    draft.sealStream(0, { text: '今天出门', language: 'zh-CN', durationMs: 800, finality: 'degraded',
      degradedReason: 'stream_closed_without_final',
      segments: [{ key: '0', text: '今天', definite: true }, { key: '1', text: '出门', definite: false }] });
    expect(draft.text).toBe('今天出门');
    expect(draft.definiteText).toBe('今天');
    expect(draft.degradedReason).toBe('stream_closed_without_final');
  });

  it('sends bounded PCM to the selected judge and accepts positive evidence before the old three-second gate', async () => {
    const { rig, payloads } = await localCall('今天去哪儿？');
    await rig.client.feed(500);
    await until(() => rig.client.frame('input_committed').length === 1);
    expect(payloads.some(p => p.bytes > 0 && p.bytes <= 64_000 && p.bytes / 2 <= p.turnSamples &&
      p.type === 'application/octet-stream')).toBe(true);
    expect(rig.client.frame('handoff_status').map(f => f.degraded)).toContain(false);
  });

  it.each([['我把它放在那张。', 200], ['让我想想。', 200], ['我准备住在。', 200], ['这是正常问题吗？', 503]] as const)(
    'holds %s under the selected endpoint status %i', async (text, status) => {
      const { rig, payloads } = await localCall(text, status);
      await rig.client.feed(9100);
      await until(() => payloads.length > 0);
      expect(rig.client.frame('input_committed')).toHaveLength(0);
    });

  it('aborts the final text judgment on hangup and ignores its late response', async () => {
    let count = 0;
    let finalClosed = false;
    const server = createServer(async (req, res) => {
      for await (const _ of req) { /* consume the bounded fixture request */ }
      if (++count === 1) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ verdict: 'complete' }));
      } else {
        res.on('close', () => { finalClosed = true; });
      }
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const rig = setup({ conversationId: null, asr: recognizer(() => '这是一个完整问题吗？'),
      config: { HANDOFF_JUDGE: 'http', HANDOFF_ENDPOINT_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}/text`,
        HANDOFF_ENDPOINT_TIMEOUT_MS: '3000' } });
    try {
      await rig.client.connect();
      rig.client.startInput('final-pending');
      await rig.client.speak(800);
      await rig.client.feed(900);
      await until(() => count === 2);
      rig.h.session.destroy();
      await rig.h.session.settled();
      await until(() => finalClosed, 1000);
      expect(rig.client.frame('input_committed')).toHaveLength(0);
    } finally {
      rig.h.session.destroy();
      await rig.h.session.settled();
      rig.db.close();
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it('accepts a short affirmative in the context of the audible question', () => {
    expect(isPlaybackBackchannel('嗯。', { startedDuringPlayback: true, lastAssistantText: '现在出门好吗？' })).toBe(false);
    expect(isPlaybackBackchannel('嗯。', { startedDuringPlayback: true, lastAssistantText: '我正要出门。' })).toBe(true);
    expect(isPlaybackBackchannel('咳。', { startedDuringPlayback: true, lastAssistantText: '现在出门好吗？' })).toBe(true);
  });

  it('keeps an unverified continuation out of ASR while preserving a confirmed continuation', async () => {
    for (const isOwner of [false, true]) {
      let otherHeard = false;
      const rig = setup({
        conversationId: null,
        asr: recognizer(pcm => {
          for (let i=0; i<pcm.length; i+=2) if (Math.abs(pcm.readInt16LE(i))>10_000) otherHeard = true;
          return otherHeard ? '今天准备好了吗？外面的人说话了。' : (pcm.some(b=>b) ? '今天准备好了吗？' : '');
        }),
        speakerVerifier: async pcm => {
          let low = 0, high = 0;
          for (const buf of pcm) for (let i=0; i<buf.length; i+=2) {
            const v = Math.abs(buf.readInt16LE(i));
            if (v>10_000) high++; else if (v>2_000) low++;
          }
          return { status: high > low && !isOwner ? 'bystander' : 'owner' };
        },
        config: { HANDOFF_COMPLETE_SILENCE_MS: '3000' }
      });
      try {
        await rig.client.connect(); rig.client.startInput('candidate');
        await rig.client.speak(820); await rig.client.feed(600); rig.client.voice(true);
        await rig.client.feed(880, 0.45); rig.client.voice(false); await rig.client.feed(4000);
        await until(() => rig.client.frame('input_committed').length === 1);
        expect(rig.client.frame('input_committed')[0]!.text).toBe(isOwner ? '今天准备好了吗？外面的人说话了。' : '今天准备好了吗？');
      } finally {
        rig.h.session.destroy(); await rig.h.session.settled(); rig.db.close();
      }
    }
  });

  it.each([true, false])('keeps a delayed speaker result attached to its own samples through mute (second speaker owner=%s)', async secondIsOwner => {
    const labels = ['商量时间', '约星期六', '带雨具'];
    function frames(pcm: Buffer): number[] {
      const counts = [0, 0, 0];
      for (let start = 0; start + 640 <= pcm.length; start += 640) {
        let peak = 0;
        for (let i = start; i < start + 640; i += 2) peak = Math.max(peak, Math.abs(pcm.readInt16LE(i)));
        if (peak) counts[peak < 9000 ? 0 : peak < 17000 ? 1 : 2]!++;
      }
      return counts;
    }
    const delayed = deferred<void>();
    const started = deferred<void>();
    const seen = [0, 0, 0];
    const assets: Buffer[] = [];
    const rig = setup({
      asr: recognizer(pcm => {
        frames(pcm).forEach((count, i) => { seen[i]! += count; });
        return labels.filter((_, i) => seen[i]! > 0).join('，') + '。';
      }),
      speakerVerifier: async (pcm, _rate, _signal, purpose) => {
        if (purpose === 'final') return { status: 'owner' };
        const [, second, third] = frames(Buffer.concat(pcm));
        if (second) { started.resolve(); await delayed.promise; }
        const bystander = secondIsOwner ? third : second;
        return { status: bystander ? 'bystander' : 'owner' };
      },
      userAudioStore: { async put(_key, bytes) { assets.push(bytes); } },
      config: { HANDOFF_COMPLETE_SILENCE_MS: '3000' }
    });
    async function nextSpeaker(): Promise<void> {
      const end = rig.client.pos;
      await rig.client.feed(300); // The frontend reports the beginning of silence after 300 ms.
      rig.h.session.handleMessage({ t: 'voice', voiced: false, pos: end, input_id: rig.client.inputId });
      await rig.client.feed(40);
      rig.client.voice(true);
    }
    try {
      await rig.client.connect();
      rig.client.startInput('three-speakers');
      await rig.client.feed(820, 0.2);
      await nextSpeaker();
      await rig.client.feed(400, 0.4);
      await nextSpeaker();
      await started.promise;
      await rig.client.feed(400, 0.7);
      rig.h.session.handleMessage({ t: 'mute', muted: true, pos: rig.client.pos });
      expect(rig.client.frame('input_committed')).toHaveLength(0);
      delayed.resolve();
      await until(() => rig.core.inputs.some(input => !input.trigger));
      const expected = secondIsOwner ? [41, 20, 0] : [41, 0, 20];
      expect(seen).toEqual(expected);
      expect(assets.map(wav => frames(wav.subarray(44)))).toEqual([expected]);
      const text = labels.filter((_, i) => expected[i]! > 0).join('，') + '。';
      expect(rig.client.frame('input_committed').map(frame => frame.text)).toEqual([text]);
      expect(rig.core.inputs.filter(input => !input.trigger).map(input => input.text)).toEqual([text]);
    } finally {
      delayed.resolve();
      rig.h.session.destroy();
      await rig.h.session.settled();
      rig.db.close();
    }
  });

  it('reuses a healthy, uncertain text verdict until the final ASR boundary', async () => {
    const bodies: string[] = [];
    const server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      bodies.push(Buffer.concat(chunks).toString());
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ verdict: 'uncertain' }));
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    finish.push(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
    const rig = setup({ conversationId: null, asr: recognizer(() => '今天商量时间。'),
      config: { HANDOFF_JUDGE: 'http', HANDOFF_ENDPOINT_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}/text`,
        HANDOFF_UNCERTAIN_SILENCE_MS: '8000', ASR_IDLE_ROLL_MS: '12000' } });
    finish.push(async () => { rig.h.session.destroy(); await rig.h.session.settled(); rig.db.close(); });
    await rig.client.connect();
    rig.client.startInput('uncertain-text');
    await rig.client.speak(800);
    await rig.client.feed(500);
    await until(() => bodies.length === 1);
    for (let i = 0; i < 7; i++) {
      await rig.client.feed(1100);
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    await until(() => rig.client.frame('input_committed').length === 1);
    expect(bodies).toHaveLength(2);
    expect(new Set(bodies).size).toBe(1);
  });

  it('R1: submits a finished sentence on mute under local mode while still respecting explicit wait', async () => {
    for (const [text, expectedCommitted] of [['明天去北京。', 1], ['我想说的是：', 1], ['等我。', 0], ['让我想想。', 0],
      ['不用等我。', 1], ['等我下班再出发。', 1], ['她说等我。', 1], ['妈妈在楼下等我。', 1], ['你先等我说完。', 0]] as const) {
      const { rig } = await localCall(text, 503);
      rig.h.session.handleMessage({ t: 'mute', muted: true, pos: rig.client.pos });
      await new Promise(resolve => setTimeout(resolve, 100));
      expect(rig.client.frame('input_committed')).toHaveLength(expectedCommitted);
      if (expectedCommitted === 1) {
        expect(rig.client.frame('input_committed')[0]!.text).toBe(text);
      }
    }
  });

  it.each([['我们准备住在。', true], ['等我。', false]] as const)(
    'applies a mute that arrives while final ASR is in flight to the actual final text %s', async (text, commit) => {
      const ending = deferred<void>();
      const release = deferred<void>();
      const rig = setup({ conversationId: null, asr: {
        async createStream() {
          return { feed() {}, abort() {}, async end() {
            ending.resolve();
            await release.promise;
            return { text, segments: [{ key: '0', text, definite: true }], language: 'zh-CN', durationMs: 600, finality: 'final' };
          } };
        }
      }, config: { HANDOFF_EMPTY_CANCEL_MS: '200' } });
      try {
        await rig.client.connect();
        rig.client.startInput('mute-during-final');
        await rig.client.speak(600);
        await rig.client.feed(400);
        await ending.promise;
        rig.h.session.handleMessage({ t: 'mute', muted: true, pos: rig.client.pos });
        release.resolve();
        await until(() => rig.client.frame('input_committed').length > 0 ||
          rig.client.frame('input_state').some(frame => frame.state === 'explicit_wait'));
        expect(rig.client.frame('input_committed').map(frame => frame.text)).toEqual(commit ? [text] : []);
        expect(rig.client.frame('input_state').at(-1)?.state).toBe(commit ? 'committed' : 'explicit_wait');
      } finally {
        release.resolve();
        rig.h.session.destroy();
        await rig.h.session.settled();
        rig.db.close();
      }
    });

  it('R2: hands off under local mode even when a bystander speaks right after the owner stops (continuous or multi-clause)', async () => {
    const endpointPayloads: Array<{ turnSamples: number; maxTrailingAbs: number }> = [];
    const server = createServer(async (req, res) => {
    if (req.url === '/v1/end-of-turn/text') {
      let body = '';
      for await (const bytes of req) body += bytes;
      res.end(JSON.stringify({ model: TEXT_EOU_MODEL, probability: JSON.parse(body).text.includes('放在那张') ? 0.1 : 0.9, threshold: 0.5 }));
      return;
    }
      const parts: Buffer[] = [];
      for await (const chunk of req) parts.push(Buffer.from(chunk));
      const pcm = Buffer.concat(parts);
      const turnSamples = Number(req.headers['x-turn-samples']);
      // Measure the trailing 400ms (6400 samples) to prove bystander audio was zeroed out before EOT
      const tailOffset = Math.max(0, pcm.length - 6400 * 2);
      let maxTrailingAbs = 0;
      for (let i = tailOffset; i < pcm.length; i += 2) {
        maxTrailingAbs = Math.max(maxTrailingAbs, Math.abs(pcm.readInt16LE(i)));
      }
      endpointPayloads.push({ turnSamples, maxTrailingAbs });
      // Complete once causal tail has >= 500ms after 820ms owner speech (21120 samples) with silent tail
      const complete = turnSamples >= 21_120 && maxTrailingAbs === 0;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ model: LIVEKIT_MINI_MODEL, probability: complete ? 0.92 : 0.12, threshold: 0.29 }));
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    finish.push(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/end-of-turn`;

    let otherHeard = false;
    let verifyDelayMs = 40;
    const rig = setup({
      conversationId: null,
      asr: recognizer(pcm => {
        for (let i = 0; i < pcm.length; i += 2) if (Math.abs(pcm.readInt16LE(i)) > 10_000) otherHeard = true;
        return otherHeard ? '今天准备好了吗？旁人在说话。' : (pcm.some(b => b) ? '今天准备好了吗？' : '');
      }),
      speakerVerifier: async pcm => {
        await new Promise(resolve => setTimeout(resolve, verifyDelayMs));
        let low = 0, high = 0;
        for (const buf of pcm) for (let i = 0; i < buf.length; i += 2) {
          const v = Math.abs(buf.readInt16LE(i));
          if (v > 10_000) high++; else if (v > 2_000) low++;
        }
        return { status: high > low ? 'bystander' : 'owner' };
      },
      config: { HANDOFF_JUDGE: 'local', HANDOFF_ENDPOINT_URL: url }
    });
    finish.push(async () => { rig.h.session.destroy(); await rig.h.session.settled(); rig.db.close(); });

    await rig.client.connect();
    rig.client.startInput('r2-bystander-local');
    await rig.client.speak(820);
    await new Promise(resolve => setTimeout(resolve, 60)); // early verify confirms owner
    await rig.client.feed(100); // only 100ms silence before bystander starts!
    // Bystander clause 1 -> brief pause (starts async provisional verify) -> bystander clause 2 before verify returns
    verifyDelayMs = 80;
    rig.client.voice(true);
    await rig.client.feed(300, 0.45);
    rig.client.voice(false);
    await rig.client.feed(100);
    rig.client.voice(true);
    // Bystander keeps talking continuously for 1.6s — owner turn must STILL commit cleanly without bystander words!
    await rig.client.feed(1600, 0.45);
    await until(() => rig.client.frame('input_committed').length === 1);
    expect(rig.client.frame('input_committed')[0]!.text).toBe('今天准备好了吗？');
    expect(otherHeard).toBe(false);
    expect(endpointPayloads.some(p => p.turnSamples >= 21_120 && p.maxTrailingAbs === 0)).toBe(true);
  });

  it('R3: retries local endpoint after transient 503 outage past the 1.5s audio cap and commits on recovery', async () => {
    let healthy = false;
    const server = createServer(async (req, res) => {
    if (req.url === '/v1/end-of-turn/text') {
      let body = '';
      for await (const bytes of req) body += bytes;
      res.end(JSON.stringify({ model: TEXT_EOU_MODEL, probability: JSON.parse(body).text.includes('放在那张') ? 0.1 : 0.9, threshold: 0.5 }));
      return;
    }
      for await (const _ of req) { /* consume */ }
      if (!healthy) {
        res.writeHead(503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'busy' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ model: LIVEKIT_MINI_MODEL, probability: 0.91, threshold: 0.29 }));
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    finish.push(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/end-of-turn`;

    const rig = setup({
      conversationId: null,
      asr: recognizer(pcm => pcm.some(b => b) ? '今晚吃什么？' : ''),
      config: { HANDOFF_JUDGE: 'local', HANDOFF_ENDPOINT_URL: url, ASR_IDLE_ROLL_MS: '12000' }
    });
    finish.push(async () => { rig.h.session.destroy(); await rig.h.session.settled(); rig.db.close(); });

    await rig.client.connect();
    rig.client.startInput('r3-recover');
    await rig.client.speak(800);
    for (let i = 0; i < 22; i++) {
      await rig.client.feed(200); // Past the acoustic window, before the ASR idle roll.
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    expect(rig.client.frame('input_committed')).toHaveLength(0);
    healthy = true;
    await rig.client.feed(1200); // within ~1s retry window (well before 12s idleRoll)
    await until(() => rig.client.frame('input_committed').length === 1);
    expect(rig.client.frame('input_committed')[0]!.text).toBe('今晚吃什么？');
  });

  it('R4: re-scores causal tail when empty-cancel flushes late ASR text under local mode', async () => {
    let asrEnded = false;
    let rescored = 0;
    const server = createServer(async (req, res) => {
    if (req.url === '/v1/end-of-turn/text') {
      let body = '';
      for await (const bytes of req) body += bytes;
      res.end(JSON.stringify({ model: TEXT_EOU_MODEL, probability: JSON.parse(body).text.includes('放在那张') ? 0.1 : 0.9, threshold: 0.5 }));
      return;
    }
      for await (const _ of req) { /* consume */ }
      const ready = asrEnded;
      if (ready) rescored++;
      res.writeHead(ready ? 200 : 503, { 'content-type': 'application/json' });
      res.end(JSON.stringify(ready ? { model: LIVEKIT_MINI_MODEL, probability: 0.9, threshold: 0.29 } : { error: 'busy' }));
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    finish.push(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/end-of-turn`;

    const lateAsr: StreamAsrProvider = {
      async createStream() {
        let samples = 0;
        return {
          feed(pcm) { samples += pcm.length / 2; },
          async end() {
            asrEnded = true;
            return { text: '好的。', language: 'zh-CN', durationMs: samples / 16, segments: [{ key: '0', text: '好的。', definite: true }], finality: 'final' };
          },
          abort() {}
        };
      }
    };
    const rig = setup({
      conversationId: null,
      asr: lateAsr,
      config: { HANDOFF_JUDGE: 'local', HANDOFF_ENDPOINT_URL: url, HANDOFF_EMPTY_CANCEL_MS: '2000' }
    });
    finish.push(async () => { rig.h.session.destroy(); await rig.h.session.settled(); rig.db.close(); });

    await rig.client.connect();
    rig.client.startInput('r4-late-text');
    await rig.client.speak(600);
    await rig.client.feed(2200);
    await until(() => rig.client.frame('input_committed').length === 1);
    expect(rig.client.frame('input_committed')[0]!.text).toBe('好的。');
    expect(rescored).toBe(1);
  });
});
