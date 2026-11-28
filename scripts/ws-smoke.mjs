/**
 * 实时链路冒烟（协议 v3，复审 D18 更新）：对本地隔离 Siren 实例发起协议 v3 WebSocket 通话自检。
 * 用法：SIREN_INTERNAL_TOKEN=<tok> node scripts/ws-smoke.mjs [baseUrl]
 */
import WebSocket from 'ws';

const base = (process.argv[2] ?? 'http://127.0.0.1:8790').replace(/\/$/, '');
const tokenHeader = process.env.SIREN_INTERNAL_TOKEN
  ? { authorization: `Bearer ${process.env.SIREN_INTERNAL_TOKEN}` }
  : {};

const createRes = await fetch(`${base}/v1/calls`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', ...tokenHeader },
  body: JSON.stringify({ conversation_id: 'ws-smoke-v3' })
});
if (!createRes.ok) throw new Error(`create call failed: ${createRes.status}`);
const { call_id: callId, token } = await createRes.json();

const wsBase = base.replace(/^http/, 'ws');
const socket = new WebSocket(`${wsBase}/ws/call/${callId}?token=${token}`);
socket.binaryType = 'nodebuffer';

let binaryBytes = 0;
const seen = [];
let sentInput = false;
let outputEnded = false;
let pos = 0;

socket.on('message', (data, isBinary) => {
  if (isBinary) {
    binaryBytes += data.length;
    return;
  }
  const message = JSON.parse(String(data));
  seen.push(message);
  if (message.t === 'ready' && !sentInput) {
    sentInput = true;
    socket.send(JSON.stringify({ t: 'capture', event: 'started', capture_id: 'cap_smoke_1' }));
    socket.send(JSON.stringify({ t: 'media_ready', capture_id: 'cap_smoke_1', output: 'ready' }));
    socket.send(JSON.stringify({ t: 'input_start', input_id: 'in_smoke_1', onset_pos: pos }));
    const speechFrame = Buffer.alloc(640); // 20ms @ 16kHz
    let sentFrames = 0;
    const timer = setInterval(() => {
      if (socket.readyState !== WebSocket.OPEN) {
        clearInterval(timer);
        return;
      }
      socket.send(speechFrame);
      pos += 320;
      sentFrames += 1;
      if (sentFrames === 25) {
        socket.send(JSON.stringify({ t: 'voice', input_id: 'in_smoke_1', voiced: false, pos }));
      }
      if (sentFrames >= 200) {
        clearInterval(timer);
      }
    }, 20);
  }
  if (message.t === 'segment_end') {
    socket.send(JSON.stringify({ t: 'playback', state: 'playing', pos }));
    setTimeout(() => {
      if (socket.readyState !== WebSocket.OPEN) return;
      socket.send(
        JSON.stringify({
          t: 'playback_drained',
          response_id: message.response_id,
          segment_id: message.segment_id,
          attempt_id: message.attempt_id,
          played_samples: message.total_samples
        })
      );
      socket.send(JSON.stringify({ t: 'playback', state: 'idle', pos }));
    }, 80);
  }
  if (message.t === 'output_end') {
    outputEnded = true;
    socket.send(JSON.stringify({ t: 'hangup' }));
  }
  if (['ready', 'state', 'input_committed', 'reply', 'output_end', 'error'].includes(message.t)) {
    console.log(`[${message.t}]`, JSON.stringify(message).slice(0, 180));
  }
});

socket.on('open', () => {
  socket.send(
    JSON.stringify({
      t: 'ready',
      protocol: 3,
      capabilities: { continuous_capture: true, playback_cursor: true }
    })
  );
});

const done = new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error('smoke v3 timeout')), 20000);
  socket.on('close', () => {
    clearTimeout(timer);
    resolve();
  });
});

await done;
console.log('--- smoke v3 result ---');
console.log(JSON.stringify({ output_ended: outputEnded, pcm_bytes_down: binaryBytes, frames: seen.length }, null, 2));
if (!outputEnded) {
  console.error('SMOKE FAIL: did not reach output_end');
  process.exit(1);
}
process.exit(0);
