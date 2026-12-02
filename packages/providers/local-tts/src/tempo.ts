import { spawn } from 'node:child_process';
import { delimiter } from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { PcmChunk } from '@siren/contracts';

// One time-stretcher per utterance keeps pitch and overlap continuous across PCM packets.
export async function* adjustTempo(
  source: (signal: AbortSignal) => AsyncGenerator<PcmChunk>,
  speed: number,
  signal?: AbortSignal
): AsyncGenerator<PcmChunk> {
  if (!Number.isFinite(speed) || speed < 0.5 || speed > 2) throw new RangeError('invalid TTS speed');
  const stop = new AbortController();
  const active = signal ? AbortSignal.any([signal, stop.signal]) : stop.signal;
  active.throwIfAborted();
  const input = source(active);
  const first = await input.next();
  if (first.done) return;
  const rate = first.value.sampleRate;
  const child = spawn('ffmpeg', [
    '-nostdin', '-hide_banner', '-loglevel', 'error', '-probesize', '32', '-analyzeduration', '1',
    '-f', 's16le', '-ar', String(rate), '-ac', '1', '-i', 'pipe:0',
    '-af', `atempo=${speed}`, '-f', 's16le', '-flush_packets', '1', 'pipe:1'
  ], {
    stdio: ['pipe', 'pipe', 'ignore'],
    env: { PATH: [process.env.PATH, '/opt/homebrew/bin', '/usr/local/bin'].filter(Boolean).join(delimiter) }
  });
  let processError: Error | undefined;
  child.once('error', error => { processError = error; stop.abort(error); });
  const exited = new Promise<number | null>(resolve => child.once('close', code => {
    if (code !== 0) stop.abort(processError ?? new Error(`ffmpeg atempo exited with code ${code}`));
    resolve(code);
  }));
  const terminate = () => { child.kill('SIGKILL'); };
  active.addEventListener('abort', terminate, { once: true });
  if (active.aborted) terminate();

  let finish: PcmChunk['finish'];
  let sourceError: unknown;
  // atempo has an overlap window. Preserve a very short final or interrupted fragment
  // when it has too few samples for the filter to emit even one packet.
  let shortInput: Buffer[] = [];
  let inputBytes = 0;
  async function* samples() {
    try {
      let item = first;
      while (!item.done) {
        if (item.value.sampleRate !== rate) throw new Error('sample rate changed during synthesis');
        finish = item.value.finish;
        inputBytes += item.value.audio.length;
        if (inputBytes <= rate * 2 * 0.1) shortInput.push(item.value.audio);
        else shortInput = [];
        yield item.value.audio;
        item = await input.next();
      }
    } catch (error) {
      // Drain already received PCM before propagating an upstream partial failure.
      sourceError = error;
    }
  }
  const written = pipeline(samples(), child.stdin, { signal: active }).catch(error => {
    stop.abort(error);
    return error as Error;
  });
  try {
    let carry: Buffer = Buffer.alloc(0);
    let emitted = false;
    for await (const bytes of child.stdout) {
      active.throwIfAborted();
      const pcm = carry.length ? Buffer.concat([carry, bytes]) : bytes as Buffer;
      const end = pcm.length - pcm.length % 2;
      if (end) {
        emitted = true;
        yield { audio: pcm.subarray(0, end), sampleRate: rate };
      }
      carry = pcm.subarray(end);
    }
    const [code, writeError] = await Promise.all([exited, written]);
    if (processError) throw processError;
    active.throwIfAborted();
    if (writeError) throw writeError;
    if (code !== 0 || carry.length) throw new Error('incomplete PCM from ffmpeg atempo');
    if (!emitted && inputBytes > 0) {
      if (!shortInput.length) throw new Error('no PCM from ffmpeg atempo');
      yield { audio: Buffer.concat(shortInput), sampleRate: rate };
    }
    if (sourceError) throw sourceError;
    if (finish) yield { audio: Buffer.alloc(0), sampleRate: rate, finish };
  } finally {
    stop.abort();
    active.removeEventListener('abort', terminate);
    await Promise.allSettled([written, exited, input.return(undefined)]);
  }
}
