/**
 * ASR 接入加固（1002 通话实测故障回归）：
 * - PrebufferedAsrSession.end()：建连永不落定时按失败上抛（禁止静默空转写）+ fedBytes 计数
 * - CallSession（协议 v3）：空草稿不再静默——回合如实作废（cancelled/no_speech）、不派模型、话轮落库 asr_empty；
 *   单回合音频预算超限即明确失败
 */
import { afterEach, describe, expect, it } from 'vitest';
import { PrebufferedAsrSession } from '../packages/voice-core/src/asr-prebuffer.ts';
import { MockAsrProvider } from '@siren/provider-mock';
import { destroyRigSessions, framesOf, setup, until } from './v3-helpers.ts';

afterEach(() => destroyRigSessions());

describe('PrebufferedAsrSession：建连超时与喂入计数', () => {
  it('connect 永不落定时 end() 在限时内抛错（不再等宽限赛跑变空文本）', async () => {
    const neverConnect = {
      createStream: () => new Promise(() => undefined)
    } as unknown as ConstructorParameters<typeof PrebufferedAsrSession>[0];
    const session = new PrebufferedAsrSession(
      neverConnect,
      {} as ConstructorParameters<typeof PrebufferedAsrSession>[1],
      {},
      64_000,
      30 // 测试用短超时
    );
    void session.connect();
    session.feed(Buffer.alloc(3200));
    await expect(session.end()).rejects.toThrow(/not ready/);
  });

  it('S1011-004：建连超时终态化——迟到的连接被立即 abort，不得接管成孤儿', async () => {
    let resolveCreate!: (session: unknown) => void;
    const provider = {
      createStream: () =>
        new Promise<unknown>((resolve) => {
          resolveCreate = resolve;
        })
    } as unknown as ConstructorParameters<typeof PrebufferedAsrSession>[0];
    const session = new PrebufferedAsrSession(provider, {} as never, {}, 64_000, 30);
    void session.connect();
    session.feed(Buffer.alloc(3200));
    await expect(session.end()).rejects.toThrow(/not ready/);
    // 迟到建连落定：必须走 F09 路径立即 abort，不 flush、不接管
    let lateAborted = false;
    resolveCreate({
      abort: () => {
        lateAborted = true;
      },
      feed: () => undefined,
      end: async () => ({ text: '', language: 'zh-CN', durationMs: 0 })
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(lateAborted).toBe(true);
    expect(session.isReady).toBe(false);
    expect(session.fedBytes).toBe(3200);
  });

  it('fedBytes 统计含 pre-buffer 部分', async () => {
    const provider = new MockAsrProvider({ final: '你好', finalDelayMs: 5 });
    const session = new PrebufferedAsrSession(
      provider,
      {} as ConstructorParameters<typeof PrebufferedAsrSession>[1],
      {},
      64_000,
      1000
    );
    void session.connect();
    session.feed(Buffer.alloc(3200));
    session.feed(Buffer.alloc(3200));
    await session.end();
    expect(session.fedBytes).toBe(6400);
  });
});

describe('CallSession：空草稿如实作废（不再静默）', () => {
  it('没有识别出任何文字：回合作废并告知客户端（它据此恢复旧播放），不进模型', async () => {
    const rig = setup({ asr: new MockAsrProvider({ partials: [], final: '', finalDelayMs: 5 }) });
    await rig.client.connect();
    rig.client.startInput('in_empty');
    rig.client.voice(false);
    await rig.client.feed(600);
    await until(() => framesOf(rig.h, 'input_state').some((frame) => frame.state === 'cancelled'), 4000, 'cancelled');
    const cancelled = framesOf(rig.h, 'input_state').find((frame) => frame.state === 'cancelled')!;
    expect(cancelled).toMatchObject({ input_id: 'in_empty', reason: 'no_speech' });
    expect(rig.core.inputs.filter((input) => !input.trigger)).toHaveLength(0);
  });

  it('R7：空草稿话轮如实落库 outcome=asr_empty（中性；文本两列 NULL，不再丢弃）', async () => {
    const rig = setup({ asr: new MockAsrProvider({ partials: [], final: '', finalDelayMs: 5 }) });
    await rig.client.connect();
    rig.client.startInput('in_empty');
    rig.client.voice(false);
    await rig.client.feed(600);
    await until(() => rig.client.userTurnRows().length === 1, 4000, 'turn recorded');
    const row = rig.client.userTurnRows()[0]!;
    expect(row.outcome).toBe('asr_empty'); // R7：空草稿话轮必须落库（此前直接丢弃）
    expect(row.user_text).toBeNull();
    expect(row.assistant_text).toBeNull();
    expect(row.interrupted).toBe(0);
  });
});

describe('单回合音频预算超限即明确失败（S1011-025）', () => {
  it('超预算后上报 audio_budget_exceeded：该回合失败、不派模型、已说内容留档', async () => {
    const rig = setup({ config: { MAX_TURN_AUDIO_MB: '0.03' } }); // ≈31KB ≈ 1 秒音频
    await rig.client.connect();
    rig.client.startInput('in_long');
    await rig.client.speak(400);
    await rig.client.feed(1500); // 累计超过 1 秒
    await until(() => rig.h.texts().some((frame) => frame.t === 'error' && frame.code === 'audio_budget_exceeded'), 4000, 'budget error');
    const error = rig.h.texts().find((frame) => frame.t === 'error' && frame.code === 'audio_budget_exceeded')!;
    expect(error.input_id).toBe('in_long');
    expect(framesOf(rig.h, 'input_state').some((frame) => frame.state === 'failed')).toBe(true);
    expect(rig.core.inputs.filter((input) => !input.trigger)).toHaveLength(0);
    const rows = rig.client.userTurnRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.user_text).toBe('今天天气'); // 超限前已识别出的草稿留档
  });
});
