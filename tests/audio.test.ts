import { describe, expect, it } from 'vitest';
import {
  buildWav,
  chunkPcm16,
  estimateMp3DurationMs,
  extractWavData,
  float32ToPcm16,
  pcm16ToFloat32,
  pcmDurationMs,
  Pcm16Framer,
  wavDurationMs
} from '@siren/audio';

describe('audio 包', () => {
  it('Float32 <-> PCM16 往返', () => {
    const input = new Float32Array([0, 0.5, -0.5, 1, -1]);
    const pcm = float32ToPcm16(input);
    expect(pcm.length).toBe(input.length * 2);
    const back = pcm16ToFloat32(pcm);
    for (let i = 0; i < input.length; i++) {
      expect(Math.abs(back[i] - input[i])).toBeLessThan(0.001);
    }
  });

  it('PCM 时长计算', () => {
    expect(pcmDurationMs(32000, 16000)).toBe(1000); // 32000B = 16000 samples = 1s
    expect(pcmDurationMs(48000, 24000)).toBe(1000);
  });

  it('WAV 封装/解析/时长', () => {
    const pcm = float32ToPcm16(new Float32Array(24000).fill(0.2)); // 1s @24k
    const wav = buildWav(pcm, 24000);
    expect(wavDurationMs(wav)).toBe(1000);
    expect(extractWavData(wav).equals(pcm)).toBe(true);
  });

  it('chunkPcm16 均分块', () => {
    const data = Buffer.alloc(1000);
    const chunks = chunkPcm16(data, 100); // 100 samples = 200B
    expect(chunks.length).toBe(5);
    expect(Buffer.concat(chunks).equals(data)).toBe(true);
  });

  it('MP3 时长估算', () => {
    expect(estimateMp3DurationMs(6000, 48)).toBe(1000);
  });
});

describe('Pcm16Framer（网络块边界 ≠ 音频帧）', () => {
  // 24k 下 20ms = 480 采样 = 960 字节一帧；16k 下 = 320 采样 = 640 字节
  const setup = (): { frames: Array<{ bytes: number; rate: number }>; chunks: Buffer[]; framer: Pcm16Framer } => {
    const frames: Array<{ bytes: number; rate: number }> = [];
    const chunks: Buffer[] = [];
    const framer = new Pcm16Framer(20, 24000, (frame, rate) => {
      frames.push({ bytes: frame.length, rate });
      chunks.push(Buffer.from(frame));
    });
    return { frames, chunks, framer };
  };
  const ramp = (length: number): Buffer => Buffer.from(Array.from({ length }, (_, i) => i % 251));

  it('任意块边界攒成 20ms 帧，攒够即发，尾量最后补齐，内容不丢不重', () => {
    const { frames, chunks, framer } = setup();
    const input = [1000, 500, 300, 2000].map(ramp);
    for (const chunk of input) framer.push(chunk);
    expect(frames).toEqual([{ bytes: 960, rate: 24000 }, { bytes: 960, rate: 24000 }, { bytes: 960, rate: 24000 }]);
    const source = Buffer.concat(input);
    framer.flush();
    expect(frames[3]).toEqual({ bytes: source.length - 2880, rate: 24000 });
    expect(Buffer.concat(chunks).equals(source)).toBe(true);
    expect(framer.emittedSamples).toBe(source.length / 2);
  });

  it('半个采样点（奇数字节）留在尾部等下一块补齐；孤立尾字节丢弃', () => {
    const { frames, chunks, framer } = setup();
    const first = ramp(961);
    framer.push(first);
    expect(frames).toEqual([{ bytes: 960, rate: 24000 }]);
    framer.push(Buffer.from([0xab]));
    expect(frames.length).toBe(1); // 2 字节不足一帧，继续攒
    framer.flush();
    expect(frames[1]).toEqual({ bytes: 2, rate: 24000 });
    expect([...chunks[1]!]).toEqual([first[960], 0xab]); // 帧按完整采样点切，没有错位
    const emitted = framer.emittedSamples;
    framer.push(Buffer.from([0x01, 0x02, 0x03]));
    framer.flush();
    expect(framer.emittedSamples - emitted).toBe(1); // 只有 1 个完整采样点，孤立的 0x03 丢弃
  });

  it('采样率切换：上一采样率的尾量先按原采样率发完，再按新帧长继续', () => {
    const { frames, framer } = setup();
    framer.push(ramp(500), 24000);
    framer.push(ramp(1000), 16000);
    expect(framer.sampleRate).toBe(16000);
    framer.flush();
    expect(frames).toEqual([{ bytes: 500, rate: 24000 }, { bytes: 640, rate: 16000 }, { bytes: 360, rate: 16000 }]);
  });
});
