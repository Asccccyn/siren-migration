import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import type { StreamAsrProvider } from '@siren/contracts';
import { TranscriptDraft } from '../packages/voice-core/src/transcript-draft.ts';
import { LIVEKIT_MINI_MODEL } from '../packages/voice-core/src/local-audio-endpoint.ts';
import { isPlaybackBackchannel } from '../packages/voice-core/src/input-coordinator.ts';
import { setup, until } from './v3-helpers.ts';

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

  it.each([['让我想想。', 200], ['我准备住在。', 200], ['这是正常问题吗？', 503]] as const)(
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
});
