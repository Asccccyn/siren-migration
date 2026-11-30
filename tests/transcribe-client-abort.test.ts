/**
 * 语音条转写（POST /v1/voice/transcribe）的客户端断开 = 取消。
 * 路由把"响应写完前连接关闭"转成 AbortSignal，经 AsyncVoicePipeline / VoiceService 送到
 * provider 的请求边界与转码边界；落盘的上传文件读完即回收；已取消任务的迟到结果不写回。
 * 不声称供应商已受理的远端计算会停止——那不在本服务可控范围。
 */
import { EventEmitter } from 'node:events';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { buildWav } from '@siren/audio';
import type { BatchAsrProvider, BatchAudioInput, TranscriptResult } from '@siren/contracts';
import { MockAsrProvider } from '@siren/provider-mock';
import { TencentBatchAsrProvider } from '@siren/provider-tencent-asr';
import { VolcBatchAsrProvider } from '@siren/provider-volc-asr';
import { openDatabase } from '@siren/storage';
import { createLogger } from '@siren/telemetry';
import { buildMemoryProviders, FillerManager, type ProviderBundle } from '@siren/voice-core';
import { buildApp } from '../apps/server/src/app.ts';
import { buildTestVoice, testConfig, testProfiles, waitFor } from './helpers.ts';

// 转码边界用可控的子进程替身（不出数据、不退出），不依赖本机 ffmpeg
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});

/** 与 buildTestApp 同一套内存化装配，但记录日志事件、监听回环临时端口、数据目录隔离 */
async function buildRecordingApp(customize: (providers: ProviderBundle) => void) {
  const root = await mkdtemp(join(tmpdir(), 'siren-transcribe-abort-'));
  const lines: Array<Record<string, unknown>> = [];
  const logger = createLogger({
    level: 'info',
    sink: (line) => {
      lines.push(JSON.parse(line) as Record<string, unknown>);
    }
  });
  const db = openDatabase(':memory:');
  const providers = buildMemoryProviders();
  customize(providers);
  const siren = await buildApp({
    config: testConfig({ DATA_ROOT: root }),
    logger,
    db,
    providers,
    profiles: testProfiles(),
    fillers: new FillerManager(join(root, 'fillers'), false, logger)
  });
  await siren.app.listen({ host: '127.0.0.1', port: 0 });
  return {
    siren,
    root,
    port: (siren.app.server!.address() as { port: number }).port,
    events: () => lines.map((line) => line['event']),
    dispose: async () => {
      await siren.dispose();
      await rm(root, { recursive: true, force: true });
    }
  };
}

/** "仍在识别中"的批量 ASR：到达后停在闸门上并记录收到的取消信号；不随取消落定——已受理的远端计算不受本服务控制 */
class HeldAsr implements BatchAsrProvider {
  readonly calls: Array<{ signal: AbortSignal | undefined; abortedAtReturn: boolean }> = [];
  private open!: () => void;
  private readonly gate = new Promise<void>((resolve) => {
    this.open = resolve;
  });

  constructor(private readonly inner: BatchAsrProvider) {}

  release(): void {
    this.open();
  }

  async transcribe(input: BatchAudioInput, signal?: AbortSignal): Promise<TranscriptResult> {
    const call = { signal, abortedAtReturn: false };
    this.calls.push(call);
    await this.gate;
    call.abortedAtReturn = signal?.aborted ?? false;
    return this.inner.transcribe(input, signal);
  }
}

/** 悬停的 ffmpeg 子进程：不输出、不退出——转码"仍在进行" */
function stalledFfmpeg(): { child: unknown; killedWith: () => string | undefined; close: () => void } {
  const child = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    stdin: new PassThrough()
  }) as EventEmitter & { stdout: PassThrough; stderr: PassThrough; stdin: PassThrough; kill(signal?: string): boolean };
  let signal: string | undefined;
  child.kill = (sent) => {
    signal = sent;
    return true;
  };
  return { child, killedWith: () => signal, close: () => { child.emit('close', null, signal); } };
}

const wav = (): Buffer => buildWav(Buffer.alloc(3200), 16000);

describe('路由：真实客户端断开', () => {
  it('上传后断开：provider 看到取消、上传临时文件随即回收、迟到的识别结果不写回；不断开的请求正常完成且不被误取消', async () => {
    const held = new HeldAsr(new MockAsrProvider({ final: '迟到才到的识别结果' }));
    let objects = 0;
    const app = await buildRecordingApp((providers) => {
      providers.asrBatch = held;
      const put = providers.store.put.bind(providers.store);
      providers.store.put = async (key, bytes, contentType) => {
        objects += 1;
        return put(key, bytes, contentType);
      };
    });
    const url = `http://127.0.0.1:${app.port}/v1/voice/transcribe`;
    const uploadsLeft = (): string[] => {
      try {
        return readdirSync(join(app.root, 'tmp')).filter((name) => name.endsWith('.upload'));
      } catch {
        return [];
      }
    };
    const uploadForm = (messageId: string): FormData => {
      const form = new FormData();
      form.append('audio', new Blob([new Uint8Array(wav())], { type: 'audio/wav' }), 'note.wav');
      form.append('store', 'true');
      form.append('message_id', messageId);
      return form;
    };
    try {
      const client = new AbortController();
      const aborted = fetch(url, { method: 'POST', body: uploadForm('msg-aborted'), signal: client.signal }).catch((error: unknown) => error);
      await waitFor(() => held.calls.length === 1); // 上传已读完，识别在途
      client.abort(); // 客户端断开
      await waitFor(() => held.calls[0]!.signal?.aborted === true); // 取消到达 provider 请求边界
      await waitFor(() => uploadsLeft().length === 0); // 上传临时文件随即回收——识别仍未落定
      expect(await aborted).toBeInstanceOf(Error);

      held.release(); // 供应商的迟到结果到达
      await waitFor(() => app.events().includes('transcribe_client_closed'));
      expect(held.calls).toHaveLength(1);
      expect(held.calls[0]!.abortedAtReturn).toBe(true);
      // 迟到结果不写回：没有资产、没有对象，也不记"已完成/已入库"
      const listed = (await (await fetch(`http://127.0.0.1:${app.port}/v1/voice/messages?message_id=msg-aborted`)).json()) as { items: unknown[] };
      expect(listed.items).toEqual([]);
      expect(objects).toBe(0);
      expect(app.events()).not.toContain('asr_batch_completed');
      expect(app.events()).not.toContain('user_voice_stored');
      expect(app.events()).not.toContain('transcribe_provider_failed'); // 取消不是 provider 故障
      expect(app.events()).not.toContain('transcribe_route_failed');

      // 对照：客户端不断开——信号存在且全程未取消，结果照常写回
      const ok = await fetch(url, { method: 'POST', body: uploadForm('msg-ok') });
      expect(ok.status).toBe(200);
      expect((await ok.json()) as { text: string }).toMatchObject({ text: '迟到才到的识别结果' });
      expect(held.calls[1]!.signal).toBeInstanceOf(AbortSignal);
      expect(held.calls[1]!.abortedAtReturn).toBe(false);
      expect(app.events()).toContain('user_voice_stored');
      await waitFor(() => uploadsLeft().length === 0);
    } finally {
      held.release();
      await app.dispose();
    }
  });
});

describe('provider 边界', () => {
  it('腾讯极速版：取消直达请求边界——上游连接被拆除，以 AbortError 落定而不是 provider 故障', async () => {
    const upstream = { requested: false, closed: false };
    // 供应商收到请求后一直不回应（仍在计算）
    const server = http.createServer((_request, response) => {
      upstream.requested = true;
      response.on('close', () => {
        upstream.closed = true;
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const provider = new TencentBatchAsrProvider({
        appId: '1250000001',
        secretId: 'sid',
        secretKey: 'skey',
        endpointUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}/asr/flash/v1`,
        engineType: '16k_zh',
        timeoutMs: 1000
      });
      const controller = new AbortController();
      const pending = provider.transcribe({ audio: wav(), format: 'wav' }, controller.signal).catch((error: unknown) => error);
      await waitFor(() => upstream.requested);
      controller.abort();
      expect(await pending).toMatchObject({ name: 'AbortError' });
      await waitFor(() => upstream.closed);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('腾讯极速版：取消直达转码边界——在途的 ffmpeg 被终止并以 AbortError 落定；已取消的调用不启动转码', async () => {
    const ffmpeg = stalledFfmpeg();
    vi.mocked(spawn).mockImplementationOnce(() => ffmpeg.child as never);
    const provider = new TencentBatchAsrProvider({
      appId: '1250000001',
      secretId: 'sid',
      secretKey: 'skey',
      endpointUrl: 'http://127.0.0.1:1/asr/flash/v1',
      engineType: '16k_zh',
      timeoutMs: 1000,
      fetchImpl: async () => {
        throw new Error('transcode boundary must settle before any request');
      }
    });
    const controller = new AbortController();
    let finished = false;
    const pending = provider
      .transcribe({ audio: Buffer.alloc(3200), format: 'audio/webm;codecs=opus' }, controller.signal)
      .catch((error: unknown) => error).finally(() => { finished = true; });
    expect(vi.mocked(spawn)).toHaveBeenCalledTimes(1); // 转码已启动，子进程悬停
    controller.abort();
    expect(ffmpeg.killedWith()).toBe('SIGKILL');
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(finished).toBe(false);
    ffmpeg.close();
    expect(await pending).toMatchObject({ name: 'AbortError' });

    // 已取消的调用：不启动转码
    await expect(provider.transcribe({ audio: Buffer.alloc(3200), format: 'audio/webm' }, AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' });
    expect(vi.mocked(spawn)).toHaveBeenCalledTimes(1);
  });

  it('火山批量：取消直达请求边界——fetch 收到合并了调用方取消的信号', async () => {
    const seen: Array<AbortSignal | null | undefined> = [];
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      const signal = init?.signal;
      seen.push(signal);
      return new Promise<Response>((resolve, reject) => {
        const timer = setTimeout(
          () => resolve(new Response(JSON.stringify({ result: { text: '迟到' } }), { status: 200, headers: { 'x-api-status-code': '20000000' } })),
          300
        );
        signal?.addEventListener('abort', () => {
          clearTimeout(timer);
          reject(signal.reason);
        }, { once: true });
      });
    });
    try {
      const provider = new VolcBatchAsrProvider({
        appId: 'app-1',
        accessToken: 'token-1',
        resourceId: 'volc.bigasr.auc_turbo',
        endpointUrl: 'https://openspeech.bytedance.com/api/v3/auc/bigmodel/recognize/flash',
        timeoutMs: 5000
      });
      const controller = new AbortController();
      const pending = provider.transcribe({ audio: wav(), format: 'wav' }, controller.signal).catch((error: unknown) => error);
      controller.abort();
      expect(await pending).toMatchObject({ name: 'AbortError' });
      expect(seen[0]?.aborted).toBe(true);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('已取消的任务不进入 provider；provider 的迟到结果不写回', async () => {
    const bundle = buildTestVoice();
    await expect(bundle.voice.transcribe({ audio: Buffer.alloc(32000), format: 'webm' }, AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' });
    expect(bundle.asr.calls.transcribeCount).toBe(0);

    const controller = new AbortController();
    const late = bundle.voice.storeUserVoice({ audio: Buffer.alloc(32000), format: 'webm', messageId: 'msg-late', conversationId: 'conv-late', signal: controller.signal });
    controller.abort(); // 识别返回之前客户端断开
    await expect(late).rejects.toMatchObject({ name: 'AbortError' });
    expect(bundle.assetsRepo.findByMessageId('msg-late')).toBeUndefined();
    expect(bundle.store.size()).toBe(0);
  });
});
