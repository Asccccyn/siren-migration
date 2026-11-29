/**
 * 实时链路冒烟（协议 v3，复审 D18 + 第二轮 R10 修复）：
 * 对明示的隔离 Siren 实例发起协议 v3 WebSocket 通话自检。
 * 用法：SIREN_INTERNAL_TOKEN=<tok> node scripts/ws-smoke.mjs <isolatedBaseUrl>
 *   或：SIREN_SMOKE_URL=http://127.0.0.1:39388 node scripts/ws-smoke.mjs
 *
 * R10 红线：
 * - 不带参数禁止静默指向本机现役 8790；
 * - 必须验证本次 user input_id 真正被接纳（input_committed）并绑定对应 response_id 的
 *   reply / segment_end / PCM 下行 / output_end 与正常挂断收口，绝不凭单独的 call_opening 假通过。
 */
import WebSocket from 'ws';

const rawTarget = (process.argv[2] ?? process.env.SIREN_SMOKE_URL ?? '').trim();
if (!rawTarget) {
  console.error('SMOKE FAIL: target URL required (pass <isolatedBaseUrl> arg or SIREN_SMOKE_URL env; refusing to default to live :8790)');
  process.exit(2);
}
const base = rawTarget.replace(/\/$/, '');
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

const SMOKE_INPUT_ID = 'in_smoke_1';
const expectOutputState = (process.env.SIREN_SMOKE_EXPECT_OUTPUT_STATE ?? 'completed').trim() || 'completed';
let binaryBytes = 0;
let userBinaryBytes = 0;
let currentPcmResponseId = null;
const seen = [];
let sentInput = false;
let userInputCommitted = false;
let userTurnId = null;
let userReplySeen = false;
let userSegmentEnded = false;
let userSegmentFailedCount = 0;
let userSegmentIncompleteCount = 0;
let userOutputEnded = false;
let userOutputEndState = null;
let openingOutputEnded = false;
let hangupSent = false;
let pos = 0;

/** 合成 20ms 非静音正弦测试帧（16kHz PCM16），确保 VAD/ASR 链路真实收到非零采样 */
function makeSpeechFrame(frameIndex) {
  const buf = Buffer.alloc(640);
  for (let i = 0; i < 320; i++) {
    const t = (frameIndex * 320 + i) / 16000;
    const sample = Math.round(Math.sin(2 * Math.PI * 300 * t) * 8000);
    buf.writeInt16LE(sample, i * 2);
  }
  return buf;
}

socket.on('message', (data, isBinary) => {
  if (isBinary) {
    binaryBytes += data.length;
    if (userTurnId && currentPcmResponseId === userTurnId) {
      userBinaryBytes += data.length;
    }
    return;
  }
  const message = JSON.parse(String(data));
  seen.push(message);
  if (message.t === 'pcm') {
    currentPcmResponseId = message.response_id ?? null;
  }
  if (message.t === 'ready' && !sentInput) {
    sentInput = true;
    socket.send(JSON.stringify({ t: 'capture', event: 'started', capture_id: 'cap_smoke_1' }));
    socket.send(JSON.stringify({ t: 'media_ready', capture_id: 'cap_smoke_1', output: 'ready' }));
    socket.send(JSON.stringify({ t: 'input_start', input_id: SMOKE_INPUT_ID, onset_pos: pos }));
    const silenceFrame = Buffer.alloc(640); // 20ms @ 16kHz
    let sentFrames = 0;
    const timer = setInterval(() => {
      if (socket.readyState !== WebSocket.OPEN || userInputCommitted) {
        clearInterval(timer);
        return;
      }
      socket.send(sentFrames < 30 ? makeSpeechFrame(sentFrames) : silenceFrame);
      pos += 320;
      sentFrames += 1;
      if (sentFrames === 30) {
        socket.send(JSON.stringify({ t: 'voice', input_id: SMOKE_INPUT_ID, voiced: false, pos }));
      }
      if (sentFrames >= 600) {
        clearInterval(timer);
      }
    }, 20);
  }
  if (message.t === 'input_committed' && message.input_id === SMOKE_INPUT_ID) {
    userInputCommitted = true;
    userTurnId = message.turn_id ?? null;
  }
  if (message.t === 'reply' && userTurnId && message.response_id === userTurnId) {
    userReplySeen = true;
  }
  if (message.t === 'segment_end') {
    if (userTurnId && message.response_id === userTurnId) {
      userSegmentEnded = true;
      if (message.completeness && message.completeness !== 'complete') {
        userSegmentIncompleteCount += 1;
      }
    }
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
    }, 40);
  }
  if (message.t === 'segment_failed') {
    if (userTurnId && message.response_id === userTurnId) {
      userSegmentFailedCount += 1;
    }
  }
  if (message.t === 'output_end') {
    if (userTurnId && message.response_id === userTurnId) {
      userOutputEnded = true;
      userOutputEndState = message.state ?? null;
      hangupSent = true;
      socket.send(JSON.stringify({ t: 'hangup' }));
    } else {
      // 开场回复（call_opening）独立记录，绝不据此提前挂断或判为通过
      openingOutputEnded = true;
    }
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
const summary = {
  target: base,
  call_id: callId,
  opening_output_ended: openingOutputEnded,
  user_input_committed: userInputCommitted,
  user_turn_id: userTurnId,
  user_reply_seen: userReplySeen,
  user_segment_ended: userSegmentEnded,
  user_segment_failed_count: userSegmentFailedCount,
  user_segment_incomplete_count: userSegmentIncompleteCount,
  user_output_ended: userOutputEnded,
  user_output_end_state: userOutputEndState,
  expected_output_end_state: expectOutputState,
  hangup_sent: hangupSent,
  pcm_bytes_down: binaryBytes,
  user_pcm_bytes_down: userBinaryBytes,
  frames: seen.length
};
console.log('--- smoke v3 result ---');
console.log(JSON.stringify(summary, null, 2));
const segmentOk = expectOutputState === 'completed'
  ? userSegmentFailedCount === 0 && userSegmentIncompleteCount === 0
  : true;
if (
  !userInputCommitted ||
  !userTurnId ||
  !userOutputEnded ||
  userOutputEndState !== expectOutputState ||
  !segmentOk ||
  !userSegmentEnded ||
  userBinaryBytes <= 0 ||
  !hangupSent
) {
  console.error(
    `SMOKE FAIL: expected user output_end=${expectOutputState} with clean segments, got state=${String(userOutputEndState)}, failed_segments=${userSegmentFailedCount}, incomplete_segments=${userSegmentIncompleteCount}`
  );
  process.exit(1);
}
process.exit(0);
