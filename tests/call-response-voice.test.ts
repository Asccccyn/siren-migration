import { expect, it } from 'vitest';
import { MockAsrProvider } from '@siren/provider-mock';
import { CallSessionsRepository, MemoryObjectStore, VoiceAssetsRepository, openDatabase } from '@siren/storage';
import { CallCenter, FillerManager, VoiceProfileRegistry } from '@siren/voice-core';
import type { TtsRequest, VoiceProfile } from '@siren/contracts';
import { Client, say, until } from './v3-helpers.ts';
import { fastHandoffConfig, silentLogger, testConfig, unlimitedScheduler } from './helpers.ts';

it.each([false, true])('resolves the call voice per spoken reply and archives its exact version (pinned=%s)', async pinned => {
  const db = openDatabase(':memory:');
  const registry = new VoiceProfileRegistry();
  const profiles = ['first', 'second', 'third'].map((id, i): VoiceProfile => ({
    id, displayName: id, voiceId: 'voice-' + id, version: i + 1, language: 'zh-CN',
    provider: 'local', defaultEmotion: 'warm', defaultSpeed: 1,
    recipe: { kind: 'design', seed: 1, description: id, modelRevision: 'test', referenceAssetId: id, referenceText: '你好' },
  }));
  registry.loadSync(profiles);
  const pick = (id: string) => registry.setDefaultProfile(registry.get(id, id));
  const spoken: string[] = [];
  const assets = new VoiceAssetsRepository(db);
  let replies = 0;
  const center = new CallCenter({
    config: testConfig(fastHandoffConfig()), realtimeAsr: new MockAsrProvider(), ttsName: 'local',
    realtimeTts: {
      async synthesize() { throw Error('unexpected retry'); },
      async *synthesizeStream(request: TtsRequest) {
        spoken.push(request.profile.voiceId);
        if (spoken.length === 1) await pick('third');
        yield { audio: Buffer.alloc(960), sampleRate: 24000, finish: { completeness: 'complete' as const } };
      },
    }, core: {
      async cancel() {},
      async *streamReply(input) {
        if (input.trigger) return;
        yield { text: '……' };
        if (!replies++) await pick('second');
        yield { text: '我在。你说。' };
      },
    }, ttsScheduler: unlimitedScheduler(), logger: silentLogger, eventNotifier: null,
    fillers: new FillerManager('/unused', false, silentLogger), profiles: registry,
    sessionsRepo: new CallSessionsRepository(db), userAudio: { assetsRepo: assets, store: new MemoryObjectStore() },
  });
  try {
    const created = await center.createCall(pinned ? { voiceProfileId: 'first' } : {});
    const reservation = center.verifyToken(created.callId, created.token)!;
    const frames: Array<string | Buffer> = [];
    const session = center.createSession({callId: created.callId, reservation, bufferedAmount: () => 0,
      close: () => {}, send: (text, binary) => { frames.push(binary ?? text); }})!;
    const client = new Client({session, frames, closeCalls: [], binaries: () => frames.filter(Buffer.isBuffer),
      binaryBytes: () => frames.filter(Buffer.isBuffer).reduce((n,b) => n + b.length, 0),
      texts: () => frames.filter((f): f is string => typeof f === 'string').map(f => JSON.parse(f))}, db);
    await client.connect();
    for (const id of ['one', 'two']) {
      const turnId = await say(client, id);
      await until(() => assets.list({direction:'assistant'}).some(a => a.turnId === turnId));
      await client.drainResponse(turnId);
    }
    expect(spoken).toEqual(pinned ? Array(4).fill('voice-first') : ['voice-second','voice-second','voice-third','voice-third']);
    const archived = assets.list({direction:'assistant'}).map(a => [a.voiceProfile,a.profileVersion]);
    expect(archived).toEqual(pinned ? [['first',1],['first',1]] : [['third',3],['second',2]]);
  } finally { await center.shutdown(); db.close(); }
});
