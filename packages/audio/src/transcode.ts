import { spawn } from 'node:child_process';

export async function transcodeToWav16k(audio: Buffer, ffmpegPath: string | undefined, timeoutMs: number, signal?: AbortSignal): Promise<Buffer> {
  const candidates = ffmpegPath ? [ffmpegPath] : ['ffmpeg', '/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg'];
  let lastError: unknown;
  for (const bin of candidates) {
    try {
      return await runFfmpegPipe(bin, audio, timeoutMs, signal);
    } catch (error) {
      signal?.throwIfAborted();
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
        lastError = error;
        continue;
      }
      throw error;
    }
  }
  throw lastError;
}

function runFfmpegPipe(bin: string, input: Buffer, timeoutMs: number, signal?: AbortSignal): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const child = spawn(bin, ['-hide_banner', '-loglevel', 'error', '-i', 'pipe:0', '-ar', '16000', '-ac', '1', '-f', 'wav', 'pipe:1'], {
      stdio: ['pipe', 'pipe', 'pipe']
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let stop: { reason: unknown } | undefined;
    let childError: Error | undefined;
    const requestStop = (reason: unknown) => {
      if (stop) return;
      stop = { reason };
      clearTimeout(timer);
      child.kill('SIGKILL');
    };
    const timer = setTimeout(() => requestStop(new Error('ffmpeg transcode timed out')), timeoutMs);
    timer.unref?.();
    const onAbort = () => requestStop(signal?.reason);

    child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
    child.once('error', (err) => { childError = err; });
    child.once('close', (code) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      // 发出停止信号后等子进程与管道实际关闭，再确认转码生命周期结束。
      if (stop) { reject(stop.reason); return; }
      if (childError) { reject(childError); return; }
      const out = Buffer.concat(stdout);
      if (code === 0 && out.length > 44) {
        resolve(out);
      } else {
        reject(new Error(`ffmpeg exited ${code}: ${Buffer.concat(stderr).toString('utf8').slice(0, 200)}`));
      }
    });
    child.stdin.on('error', () => { /* ignore EPIPE if ffmpeg exits early */ });
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();
    child.stdin.end(input);
  });
}
