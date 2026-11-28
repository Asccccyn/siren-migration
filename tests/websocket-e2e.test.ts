/** WebSocket 端到端：真实 Fastify + 真实 ws 客户端 */
import { describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { buildTestApp, fastHandoffConfig, waitFor } from './helpers.ts';

interface Collected {
  texts: Record<string, unknown>[];
  binaries: number;
}

function collect(socket: WebSocket): Collected {
  const out: Collected = { texts: [], binaries: 0 };
  socket.on('message', (data, isBinary) => {
    if (isBinary) out.binaries++;
    else out.texts.push(JSON.parse(String(data)));
  });
  return out;
}

describe('实时通话 WebSocket e2e', () => {
  /** 协议 v3 客户端的上行：按 20ms 帧发送，帧间让出事件循环（与真实上行一致） */
  async function uplink(socket: WebSocket, state: { pos: number }, frames: number, byte: number): Promise<void> {
    for (let i = 0; i < frames; i++) {
      socket.send(Buffer.alloc(640, byte));
      state.pos += 320;
      await new Promise((resolve) => setTimeout(resolve, 3));
    }
  }

  /** 客户端播放器：每个片段真正播完后回执 */
  function autoDrain(socket: WebSocket, frames: Record<string, unknown>[]): void {
    socket.on('message', (data, isBinary) => {
      if (isBinary) return;
      const message = JSON.parse(String(data)) as Record<string, unknown>;
      frames.push(message);
      if (message.t === 'segment_end') {
        socket.send(JSON.stringify({
          t: 'playback_drained', response_id: message.response_id, segment_id: message.segment_id,
          attempt_id: message.attempt_id, played_samples: message.total_samples
        }));
      }
    });
  }

  it('完整通话协议（v3）：token 握手 -> 媒体就绪 -> 起声上行 -> 服务端交棒 -> 片段音频/回执 -> hangup 清理', async () => {
    const siren = await buildTestApp(fastHandoffConfig());
    await siren.app.listen({ host: '127.0.0.1', port: 0 });
    const address = siren.app.server!.address() as { port: number };
    try {
      const createRes = await siren.app.inject({
        method: 'POST',
        url: '/v1/calls',
        payload: { conversation_id: 'conv-e2e' }
      });
      const { call_id: callId, token } = createRes.json() as { call_id: string; token: string };

      const socket = new WebSocket(`ws://127.0.0.1:${address.port}/ws/call/${callId}?token=${token}`);
      const frames = collect(socket);
      autoDrain(socket, frames.texts);
      await new Promise<void>((resolve, reject) => {
        socket.once('open', resolve);
        socket.once('error', reject);
      });

      socket.send(JSON.stringify({ t: 'ready', protocol: 3, capabilities: { continuous_capture: true, playback_cursor: true } }));
      await waitFor(() => frames.texts.some((m) => m.t === 'ready' && m.protocol === 3));
      socket.send(JSON.stringify({ t: 'capture', event: 'started', capture_id: 'cap-e2e' }));
      socket.send(JSON.stringify({ t: 'media_ready', capture_id: 'cap-e2e', output: 'ready' }));
      await waitFor(() => frames.texts.some((m) => m.t === 'state' && m.state === 'active'));

      const state = { pos: 0 };
      await uplink(socket, state, 10, 1);
      socket.send(JSON.stringify({ t: 'input_start', input_id: 'in_e2e', onset_pos: state.pos - 320 }));
      await uplink(socket, state, 45, 1); // 说话
      socket.send(JSON.stringify({ t: 'voice', input_id: 'in_e2e', voiced: false, pos: state.pos }));
      await uplink(socket, state, 70, 0); // 停顿：交棒由服务端判定
      await waitFor(() => frames.texts.some((m) => m.t === 'input_committed' && m.input_id === 'in_e2e'), 10000);

      const committed = frames.texts.find((m) => m.t === 'input_committed')!;
      const replyEnd = frames.texts.find((m) => m.t === 'output_end' && m.response_id === committed.turn_id);
      void replyEnd;
      await waitFor(() => frames.texts.some((m) => m.t === 'output_end' && m.response_id === committed.turn_id), 10000);

      const types = frames.texts.map((m) => m.t);
      expect(types).toContain('input_opened');
      expect(types).toContain('draft');
      expect(types).toContain('segment_end');
      expect(types).toContain('pcm');
      expect(types).toContain('reply');
      expect(types).toContain('metrics');
      expect(types).not.toContain('interrupted');
      expect(frames.binaries).toBeGreaterThan(5);

      // 用户挂断（硬终结）：会话清理（约束 25/29：close 后无残留）
      socket.send(JSON.stringify({ t: 'hangup' }));
      await waitFor(() => siren.callCenter.activeCount === 0);
    } finally {
      await siren.dispose();
    }
  });

  it('播放中她开口（v3）：没有 interrupted，旧回复保留，新回复排在其后', async () => {
    const siren = await buildTestApp(fastHandoffConfig());
    await siren.app.listen({ host: '127.0.0.1', port: 0 });
    const address = siren.app.server!.address() as { port: number };
    try {
      const createRes = await siren.app.inject({ method: 'POST', url: '/v1/calls', payload: { conversation_id: 'conv-barge-in' } });
      const { call_id: callId, token } = createRes.json() as { call_id: string; token: string };
      const socket = new WebSocket(`ws://127.0.0.1:${address.port}/ws/call/${callId}?token=${token}`);
      const frames = collect(socket);
      const order: string[] = [];
      socket.on('message', (data, isBinary) => {
        if (isBinary) return;
        const message = JSON.parse(String(data)) as Record<string, unknown>;
        if (message.t === 'pcm') order.push(String(message.response_id));
      });
      await new Promise<void>((resolve, reject) => {
        socket.once('open', resolve);
        socket.once('error', reject);
      });
      socket.send(JSON.stringify({ t: 'ready', protocol: 3, capabilities: { continuous_capture: true, playback_cursor: true } }));
      socket.send(JSON.stringify({ t: 'capture', event: 'started', capture_id: 'cap-bi' }));
      socket.send(JSON.stringify({ t: 'media_ready', capture_id: 'cap-bi', output: 'ready' }));

      const state = { pos: 0 };
      const speakAndPause = async (inputId: string): Promise<void> => {
        socket.send(JSON.stringify({ t: 'input_start', input_id: inputId, onset_pos: Math.max(0, state.pos - 320) }));
        await uplink(socket, state, 45, 1);
        socket.send(JSON.stringify({ t: 'voice', input_id: inputId, voiced: false, pos: state.pos }));
        await uplink(socket, state, 70, 0);
      };
      await speakAndPause('in_a');
      await waitFor(() => frames.texts.filter((m) => m.t === 'input_committed').length === 1, 10000);
      await speakAndPause('in_b'); // 她再次开口：A 的音频还在路上
      await waitFor(() => frames.texts.filter((m) => m.t === 'input_committed').length === 2, 10000);
      await waitFor(() => frames.texts.filter((m) => m.t === 'reply').length >= 3, 10000); // 开场 + A + B 的模型文字都到了
      expect(frames.texts.some((m) => m.t === 'interrupted')).toBe(false);
      // FIFO：每个回复的音频帧连续，回复之间不交错
      const compact: string[] = [];
      for (const id of order) if (compact.at(-1) !== id) compact.push(id);
      expect(new Set(compact).size).toBe(compact.length);
      socket.send(JSON.stringify({ t: 'hangup' }));
      await waitFor(() => siren.callCenter.activeCount === 0);
    } finally {
      await siren.dispose();
    }
  });

  it('过期 / 无效 token：关闭码 4001', async () => {
    const siren = await buildTestApp({ CALL_TOKEN_TTL_S: '0' });
    await siren.app.listen({ host: '127.0.0.1', port: 0 });
    const address = siren.app.server!.address() as { port: number };
    try {
      const createRes = await siren.app.inject({ method: 'POST', url: '/v1/calls', payload: { conversation_id: 'conv-token' } });
      const { call_id: callId, token } = createRes.json() as { call_id: string; token: string };
      await new Promise((resolve) => setTimeout(resolve, 20)); // 让 ttl=0 过期

      const closed = new Promise<{ code: number }>((resolve) => {
        const socket = new WebSocket(`ws://127.0.0.1:${address.port}/ws/call/${callId}?token=${token}`);
        socket.on('close', (code) => resolve({ code }));
      });
      const { code } = await closed;
      expect(code).toBe(4001);

      // 知道 URL 但没有 token 也连不上（约束 36）
      const noToken = new Promise<{ code: number }>((resolve) => {
        const socket = new WebSocket(`ws://127.0.0.1:${address.port}/ws/call/${callId}`);
        socket.on('close', (code) => resolve({ code }));
      });
      expect((await noToken).code).toBe(4001);
    } finally {
      await siren.dispose();
    }
  });

  it('P0-5：token 冻结上下文，握手 query 无法改写 conversation / profile', async () => {
    const siren = await buildTestApp();
    await siren.app.listen({ host: '127.0.0.1', port: 0 });
    const address = siren.app.server!.address() as { port: number };
    try {
      const createRes = await siren.app.inject({
        method: 'POST',
        url: '/v1/calls',
        payload: { conversation_id: 'conv-frozen', voice_profile: 'main' }
      });
      const created = createRes.json() as { call_id: string; token: string; conversation_id: string; voice_profile: string };
      expect(created.conversation_id).toBe('conv-frozen');
      expect(createRes.statusCode).toBe(201);

      // 客户端尝试用 query 改写 conversation / profile —— 必须被忽略
      const url = `ws://127.0.0.1:${address.port}/ws/call/${created.call_id}` +
        `?token=${created.token}&conversation_id=conv-hijack&voice_profile=other`;
      const socket = new WebSocket(url);
      await new Promise<void>((resolve, reject) => {
        socket.once('open', resolve);
        socket.once('error', reject);
      });
      const session = siren.callCenter.getSession(created.call_id);
      expect(session?.conversationId).toBe('conv-frozen');

      // 同一 callId 第二次连接按设计拒绝（4002）
      const second = new Promise<{ code: number }>((resolve) => {
        const dup = new WebSocket(`ws://127.0.0.1:${address.port}/ws/call/${created.call_id}?token=${created.token}`);
        dup.on('close', (code) => resolve({ code }));
      });
      expect((await second).code).toBe(4002);

      socket.close(1000);
      // 挂断后 token 吊销，重放被拒（4001）
      await waitFor(() => siren.callCenter.activeCount === 0);
      const replay = new Promise<{ code: number }>((resolve) => {
        const dup = new WebSocket(`ws://127.0.0.1:${address.port}/ws/call/${created.call_id}?token=${created.token}`);
        dup.on('close', (code) => resolve({ code }));
      });
      expect((await replay).code).toBe(4001);
    } finally {
      await siren.dispose();
    }
  });

  it('P0-4.5：缺少 conversation_id 的建呼被拒绝（400）', async () => {
    const siren = await buildTestApp();
    try {
      const res = await siren.app.inject({ method: 'POST', url: '/v1/calls', payload: {} });
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toBe('invalid_body');
    } finally {
      await siren.dispose();
    }
  });
});
