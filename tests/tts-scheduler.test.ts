// 统一 TTS 调度（协议 v3，A18）：语音条、电话片段、声音设计共用同一份推理容量。
// 既测调度器本身（优先级、可见等待、取消、期限），也测真实业务入口的接线——
// 语音条（VoiceService.speak）必须真的经过调度器，而不是绕过它直接打 provider。
import { describe, expect, it } from 'vitest';
import type { BatchTtsProvider } from '@siren/contracts';
import { MockCoreBridge } from '@siren/core-bridge';
import { MockAsrProvider } from '@siren/provider-mock';
import { CallSessionsRepository, CallTurnsRepository, MemoryObjectStore, VoiceAssetsRepository, openDatabase } from '@siren/storage';
import { TtsQueueTimeoutError, TtsRunTimeoutError, VoiceService } from '@siren/voice-core';
import { ScriptedTts, deferred, tick } from './v3-helpers.ts';
import { singleSlotScheduler, silentLogger, testConfig, testProfiles } from './helpers.ts';

describe('统一 TTS 调度：一个全局推理槽（A18）', () => {
  it('语音条与电话片段共用一个槽：任何时刻最多一个在推理，通话片段优先，取消分排队/运行两种', async () => {
    const scheduler = singleSlotScheduler({ queueTimeoutMs: 2000, runTimeoutMs: 60000, longJobQueueTimeoutMs: 600000 });
    scheduler.setActiveCalls([]);
    let running = 0;
    let peak = 0;
    const order: string[] = [];
    const job = (name: string, source: 'voice_message' | 'call_segment' | 'voice_design', ms: number) =>
      scheduler.run({ source }, undefined, async () => {
        running += 1;
        peak = Math.max(peak, running);
        order.push(name);
        await new Promise((resolve) => setTimeout(resolve, ms));
        running -= 1;
      });
    const a = job('voice_message', 'voice_message', 30);
    await tick(); // a 已占槽
    const b = job('call_segment', 'call_segment', 20);
    const c = job('voice_design', 'voice_design', 5);
    await Promise.all([a, b]);
    expect(peak).toBe(1);
    expect(order.slice(0, 2)).toEqual(['voice_message', 'call_segment']); // 活动通话数为 0 时长任务也不会被永久扣住
    await c;
    expect(order).toEqual(['voice_message', 'call_segment', 'voice_design']);
    expect(peak).toBe(1);
    // 排队中的任务被取消：直接出队，不占槽
    const controller = new AbortController();
    const d = job('hold', 'voice_message', 40);
    await tick();
    const queued = scheduler.run({ source: 'call_segment' }, controller.signal, async () => { order.push('queued'); });
    controller.abort();
    await expect(queued).rejects.toMatchObject({ name: 'TtsCancelledError' });
    await d;
    expect(order).not.toContain('queued');
  });

  it('活动通话内不启动声音设计：保持等待，通话结束后继续', async () => {
    const scheduler = singleSlotScheduler({ queueTimeoutMs: 3000, runTimeoutMs: 60000, longJobQueueTimeoutMs: 600000 });
    scheduler.setActiveCalls(['phone']);
    const started: string[] = [];
    const design = scheduler.run({ source: 'voice_design' }, undefined, async () => { started.push('design'); });
    const segment = scheduler.run({ source: 'call_segment' }, undefined, async () => { started.push('segment'); });
    await segment;
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(started).toEqual(['segment']);
    expect(scheduler.pending().map((job) => job.source)).toEqual(['voice_design']); // 等待是可见的
    scheduler.setActiveCalls([]);
    await design;
    expect(started).toEqual(['segment', 'design']);
  });

  /** 语音条的真实业务入口（VoiceService.speak）接到给定的调度器上 */
  function voiceServiceWith(scheduler: ReturnType<typeof singleSlotScheduler>, tts: BatchTtsProvider) {
    const db = openDatabase(':memory:');
    return new VoiceService({
      config: testConfig(),
      logger: silentLogger,
      asr: new MockAsrProvider(),
      asyncTts: tts,
      ttsScheduler: scheduler,
      core: new MockCoreBridge(),
      store: new MemoryObjectStore(),
      assetsRepo: new VoiceAssetsRepository(db),
      sessionsRepo: new CallSessionsRepository(db),
      turnsRepo: new CallTurnsRepository(db),
      profiles: testProfiles(),
      asrName: 'mock',
      asyncTtsName: 'mock'
    });
  }

  it('语音条真的经过统一调度（接线）：推理槽被通话片段占着时语音条排队等待，槽释放后才合成', async () => {
    const scheduler = singleSlotScheduler({ queueTimeoutMs: 3000, runTimeoutMs: 60000, longJobQueueTimeoutMs: 600000 });
    const tts = new ScriptedTts();
    const voice = voiceServiceWith(scheduler, tts);
    // 一个通话片段正占着推理槽
    const held = deferred<void>();
    const segment = scheduler.run({ source: 'call_segment' }, undefined, () => held.promise);
    const message = voice.speak({ text: '这是一条语音留言。' });
    await tick();
    expect(tts.calls).toHaveLength(0); // 没有绕过调度直接打 provider
    expect(scheduler.pending().map((job) => [job.source, job.running])).toEqual([['call_segment', true], ['voice_message', false]]);
    held.resolve();
    await segment;
    const asset = await message;
    expect(tts.calls.map((call) => call.text)).toEqual(['这是一条语音留言。']);
    expect(asset.text).toBe('这是一条语音留言。');
    expect(scheduler.pending()).toEqual([]);
  });

  it('通话片段优先于尚未启动的语音条：两者都在排队时先合成通话片段', async () => {
    const scheduler = singleSlotScheduler({ queueTimeoutMs: 3000, runTimeoutMs: 60000, longJobQueueTimeoutMs: 600000 });
    const tts = new ScriptedTts();
    const voice = voiceServiceWith(scheduler, tts);
    const held = deferred<void>();
    const seen: string[] = [];
    const holder = scheduler.run({ source: 'call_segment' }, undefined, () => held.promise);
    const message = voice.speak({ text: '留言。' });
    await tick(); // 语音条已排队
    const segment = scheduler.run({ source: 'call_segment' }, undefined, async () => {
      seen.push(tts.calls.length === 0 ? 'segment-before-voice' : 'segment-after-voice');
    });
    held.resolve();
    await Promise.all([holder, segment, message]);
    expect(seen).toEqual(['segment-before-voice']);
    expect(tts.calls.map((call) => call.text)).toEqual(['留言。']);
  });

  it('排队等待期限与推理执行期限分别计量：未运行报排队超时，运行中超时是推理超时', async () => {
    const scheduler = singleSlotScheduler({ queueTimeoutMs: 60, runTimeoutMs: 60000, longJobQueueTimeoutMs: 600000 });
    const hold = scheduler.run({ source: 'voice_message' }, undefined, () => new Promise<void>((resolve) => setTimeout(resolve, 200)));
    await tick();
    await expect(scheduler.run({ source: 'voice_message' }, undefined, async () => undefined)).rejects.toBeInstanceOf(TtsQueueTimeoutError);
    await hold;
    const runner = singleSlotScheduler({ queueTimeoutMs: 2000, runTimeoutMs: 40, longJobQueueTimeoutMs: 600000 });
    await expect(runner.run({ source: 'call_segment' }, undefined, (signal) => new Promise<void>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))))
      .rejects.toBeInstanceOf(TtsRunTimeoutError);
    expect(runner.activeCount).toBe(0); // 槽位在任务真正结束后才释放
  });
});
