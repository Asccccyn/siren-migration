"""Loopback MLX inference for Siren. Siren owns microphone input, turn boundaries and persistence."""
import argparse
import asyncio
import io
import json
import os
import threading
import wave
from concurrent.futures import ThreadPoolExecutor
from functools import partial
from pathlib import Path

os.environ["HF_HUB_OFFLINE"] = "1"

import numpy as np
from aiohttp import WSMsgType, web
from speech_gate import SpeechGate, load_vad
from mlx_qwen3_asr import Session
from mlx_qwen3_asr.tokenizer import canonicalize_language


MODEL = "Qwen3-ASR-1.7B"
RATE = 16000
CHUNK_BYTES = RATE * 2


def float_samples(pcm):
    return np.frombuffer(pcm, dtype="<i2").astype(np.float32) / 32768


def make_app(model_path, vad_path, speech_threshold, min_speech_ms):
    vad = load_vad(vad_path)
    config = json.loads((model_path / "config.json").read_text())
    if config["model_type"] != "qwen3_asr" or config["thinker_config"]["text_config"]["hidden_size"] != 2048:
        raise ValueError("Expected Qwen3-ASR-1.7B weights")

    pool = ThreadPoolExecutor(max_workers=1, thread_name_prefix="local-asr")
    session = None

    async def infer(function, *args, **kwargs):
        return await asyncio.get_running_loop().run_in_executor(pool, partial(function, *args, **kwargs))

    async def model_lifetime(app):
        nonlocal session
        try:
            session = await infer(Session, model=str(model_path))
            yield
        finally:
            pool.shutdown(wait=True, cancel_futures=True)

    @web.middleware
    async def local_client(request, handler):
        # Only Siren calls this port. A page from another origin cannot submit audio over WebSocket.
        if "Origin" in request.headers:
            raise web.HTTPForbidden()
        return await handler(request)

    async def health(request):
        return web.json_response({"ready": session is not None, "model": MODEL, "speech_gate": "silero-v6.2.1"})

    async def stream(request):
        ws = web.WebSocketResponse(max_msg_size=16 * 1024 * 1024)
        await ws.prepare(request)
        try:
            init = await ws.receive_json(timeout=5)
            words = init.get("hotwords", [])
            if not isinstance(words, list) or len(words) > 16 or not all(isinstance(w, str) and len(w) <= 64 for w in words):
                raise ValueError("Invalid hotwords")
            state = await infer(session.init_streaming, language=canonicalize_language(init.get("language")),
                                context="、".join(words), chunk_size_sec=1.0)
            await ws.send_json({"type": "ready", "model": MODEL})
            gate = SpeechGate(vad, speech_threshold, min_speech_ms)
            pending = bytearray()
            last_text = ""
            async for frame in ws:
                if frame.type == WSMsgType.BINARY:
                    if len(frame.data) % 2:
                        raise ValueError("Incomplete PCM sample")
                    pending.extend(gate.feed(frame.data))
                    while len(pending) >= CHUNK_BYTES:
                        samples = float_samples(pending[:CHUNK_BYTES])
                        del pending[:CHUNK_BYTES]
                        state = await infer(session.feed_audio, samples, state)
                        if state.text != last_text:
                            last_text = state.text
                            await ws.send_json({"type": "partial", "text": state.text})
                elif frame.type == WSMsgType.TEXT and frame.json() == {"type": "end"}:
                    pending.extend(gate.feed(b"", final=True))
                    if not gate.admitted:
                        await ws.send_json({"type": "final", "text": ""})
                        break
                    if pending:
                        state = await infer(session.feed_audio, float_samples(pending), state)
                    state = await infer(session.finish_streaming, state)
                    await ws.send_json({"type": "final", "text": state.text})
                    break
                else:
                    break
        except (ValueError, TypeError, AttributeError, TimeoutError):
            await ws.close(code=1003)
        except RuntimeError:
            await ws.close(code=1011)
        finally:
            await ws.close()
        return ws

    async def transcribe(request):
        body = await request.read()
        try:
            with wave.open(io.BytesIO(body)) as source:
                if (source.getnchannels(), source.getsampwidth(), source.getframerate()) != (1, 2, RATE):
                    raise ValueError("Expected 16 kHz mono PCM")
                pcm = source.readframes(len(body) // 2)
            if not pcm or len(pcm) % 2:
                raise ValueError("Empty or incomplete audio")
        except (wave.Error, ValueError, EOFError):
            raise web.HTTPBadRequest(text="invalid_audio") from None

        cancelled = threading.Event()

        def check_cancelled(_event):
            if cancelled.is_set():
                raise RuntimeError("cancelled")

        try:
            result = await infer(session.transcribe, float_samples(pcm),
                                 language=canonicalize_language(request.query.get("language")),
                                 on_progress=check_cancelled)
            if result.truncated:
                raise web.HTTPUnprocessableEntity(text="transcript_truncated")
            return web.json_response({"text": result.text, "duration_ms": round(len(pcm) * 1000 / (2 * RATE))})
        finally:
            cancelled.set()

    app = web.Application(client_max_size=512 * 1024 * 1024, middlewares=[local_client])
    app.cleanup_ctx.append(model_lifetime)
    app.add_routes([web.get("/health", health), web.get("/stream", stream), web.post("/transcribe", transcribe)])
    return app


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--model", type=Path, required=True)
    parser.add_argument("--port", type=int, default=8796)
    parser.add_argument("--vad-model", type=Path, help="Silero 16 kHz ONNX (defaults to silero_vad.onnx alongside the ASR model directory)")
    parser.add_argument("--speech-threshold", type=float, default=0.55)
    parser.add_argument("--min-speech-ms", type=int, default=200)
    args = parser.parse_args()
    if not 32 <= args.min_speech_ms <= 1000:
        parser.error("--min-speech-ms must be 32 to 1000")
    if not 0 < args.speech_threshold < 1:
        parser.error("--speech-threshold must be between 0 and 1")
    weights = args.model.resolve(strict=True)
    vad_path = args.vad_model or weights.parent / "silero_vad.onnx"
    web.run_app(make_app(weights, vad_path, args.speech_threshold, args.min_speech_ms), host="127.0.0.1", port=args.port,
                handler_cancellation=True, access_log=None)
