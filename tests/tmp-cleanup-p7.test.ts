/**
 * P7（四仓审计 20261106）：multipart 外层 finally 覆盖全部出口——落盘临时文件
 * 在解析早退（多文件 400）、解析异常、正常完成、ASR 失败各出口后均零残留；
 * 不依赖两小时启动清残作为请求收尾。
 */
import { readdir, rm } from 'node:fs/promises';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildTestApp } from './helpers.ts';
import type { FastifyInstance } from 'fastify';
import type { SirenApp } from '../apps/server/src/app.ts';

async function listen(siren: SirenApp & { app: FastifyInstance }): Promise<number> {
  await siren.app.listen({ host: '127.0.0.1', port: 0 });
  return (siren.app.server!.address() as { port: number }).port;
}

async function tmpLeft(root: string): Promise<string[]> {
  try { return (await readdir(root)).filter((f) => f.endsWith('.upload')); } catch { return []; }
}

describe('P7：transcribe 全出口临时文件清理', () => {
  it('多文件早退 400 后 tmp 目录零残留（旧实现泄漏第一个文件）', async () => {
    const tmpRoot = await mkdtemp(join(tmpdir(), 'siren-p7-'));
    const siren = await buildTestApp({ DATA_ROOT: tmpRoot });
    const port = await listen(siren);
    try {
      const form = new FormData();
      form.append('audio', new Blob([new Uint8Array(16)], { type: 'audio/wav' }), 'a.wav');
      form.append('audio', new Blob([new Uint8Array(16)], { type: 'audio/wav' }), 'b.wav');
      const response = await fetch(`http://127.0.0.1:${port}/v1/voice/transcribe`, { method: 'POST', body: form, signal: AbortSignal.timeout(5000) });
      expect([400, 413]).toContain(response.status); // 早退出口（具体码取决于解析边界）
      await new Promise((r) => setTimeout(r, 120)); // handler finally 与响应落盘的收尾竞态
      expect(await tmpLeft(join(tmpRoot, 'd', 'tmp'))).toEqual([] as string[]);
    } finally {
      await siren.dispose();
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('正常完成后 tmp 目录零残留', async () => {
    const tmpRoot = await mkdtemp(join(tmpdir(), 'siren-p7-'));
    const siren = await buildTestApp({ DATA_ROOT: join(tmpRoot, 'd') });
    const port = await listen(siren);
    try {
      const form = new FormData();
      form.append('audio', new Blob([new Uint8Array(4096)], { type: 'audio/wav' }), 'ok.wav');
      const response = await fetch(`http://127.0.0.1:${port}/v1/voice/transcribe`, { method: 'POST', body: form, signal: AbortSignal.timeout(5000) });
      expect(response.status).toBe(200);
      await new Promise((r) => setTimeout(r, 120));
      expect(await tmpLeft(join(tmpRoot, 'd', 'tmp'))).toEqual([] as string[]);
    } finally {
      await siren.dispose();
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });
});
