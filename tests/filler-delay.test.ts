/**
 * B6（2026-11-04，执行稿 B6）：filler 延迟插播——
 * - 正文首音在阈值内到达：不插 filler（不合语境的罐头比沉默更差）
 * - 正文首音超过阈值：插 filler（保留等待音能力，等待中不再抢跑）
 * 阈值走 config.fillerDelayMs（FILLER_DELAY_MS，默认 2000）。
 */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { FillerManager, type SirenConfig } from '@siren/voice-core';
import { openDatabase, CallSessionsRepository, CallTurnsRepository } from '@siren/storage';
import type { TtsProvider } from '@siren/contracts';
import { buildSessionHarness, silentLogger, testConfig, waitFor } from './helpers.ts';

const scratch: string[] = [];
afterEach(async () => { for (const dir of scratch.splice(0)) await rm(dir, { recursive: true, force: true }); });

async function fillersWithOneClip(): Promise<FillerManager> {
  const root = await mkdtemp(join(tmpdir(), 'siren-b6-filler-'));
  scratch.push(root);
  const dir = join(root, 'main', 'positive'); // TEST_PROFILE warm → positive
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, '01.pcm'), Buffer.alloc(48000)); // 1s PCM16 24k
  const manager = new FillerManager(root, true, silentLogger);
  await manager.preload();
  expect(manager.available).toBe(true);
  return manager;
}

const delayedTts = (contentDelayMs: number): TtsProvider => ({
  async *synthesizeStream(): AsyncGenerator<{ audio: Buffer; sampleRate: number }> {
    if (contentDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, contentDelayMs));
    yield { audio: Buffer.alloc(480, 1), sampleRate: 24000 };
  },
  synthesize: () => Promise.reject(new Error('batch not expected'))
});

async function runTurn(options: { tts: TtsProvider; fillerDelayMs: number }) {
  const fillers = await fillersWithOneClip();
  const db = openDatabase(':memory:');
  const turnsRepo = new CallTurnsRepository(db);
  const sessionsRepo = new CallSessionsRepository(db);
  sessionsRepo.insert({
    id: 'call-test-1', conversation_id: 'conv-test', voice_profile: 'main',
    started_at: null, ended_at: null, status: 'active', asr_provider: 'mock', tts_provider: 'mock', created_at: Date.now()
  });
  const config: SirenConfig = { ...testConfig(), fillerDelayMs: options.fillerDelayMs };
  const harness = buildSessionHarness({ tts: options.tts, fillers, turnsRepo, sessionsRepo, config });
  try {
    harness.session.handleMessage({ t: 'start' });
    harness.session.handleBinary(Buffer.alloc(3200, 0));
    harness.session.handleMessage({ t: 'end' });
    await waitFor(() => harness.texts().some((m) => m.t === 'metrics'), 8000);
    const metrics = (harness.texts().filter((m) => m.t === 'metrics').at(-1) as { metrics: Record<string, unknown> }).metrics;
    return { metrics, row: turnsRepo.listByCall('call-test-1')[0]! };
  } finally {
    harness.session.destroy('test');
    db.close();
  }
}

describe('B6：filler 延迟插播', () => {
  it('正文首音在阈值内到达：不插 filler', async () => {
    const { metrics, row } = await runTurn({ tts: delayedTts(0), fillerDelayMs: 300 });
    expect(metrics.filler_played).toBe(false);
    expect(row.filler_audio_ms).toBe(0);
  }, 15000);

  it('正文首音超过阈值：插 filler 且不占正文首音口径', async () => {
    const { metrics, row } = await runTurn({ tts: delayedTts(600), fillerDelayMs: 100 });
    expect(metrics.filler_played).toBe(true);
    expect(row.filler_audio_ms).toBeGreaterThan(0);
    expect(metrics.first_content_audio_ms).not.toBeNull();
  }, 15000);
});
