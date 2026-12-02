"""Loopback adapter for the bundled LiveKit v1.1-mini acoustic end-of-turn model."""
import argparse
import json
import math
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from importlib.metadata import version
from pathlib import Path
from text_endpoint import TEXT_MODEL, TextEndpoint

import numpy as np
from livekit.local_inference import EOT, EOT_MAX_SAMPLES, EOT_THRESHOLDS, init_eot

MODEL = "livekit/turn-detector-v1.1-mini"
RUNTIME = "0.3.0"


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass  # Never retain audio or request headers.

    def reply(self, status, payload):
        data = json.dumps(payload, allow_nan=False).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        try:
            self.wfile.write(data)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def do_GET(self):
        if self.path != "/health/ready":
            return self.reply(404, {"error": "not_found"})
        self.reply(200, {"ready": True, "model": MODEL, "runtime": RUNTIME, "rate": 16000,
                         "max_samples": EOT_MAX_SAMPLES, "text_model": TEXT_MODEL})

    def text_evidence(self):
        try:
            size = int(self.headers.get("Content-Length", "0"))
            if self.headers.get_content_type() != "application/json" or not 0 < size <= 32768:
                return self.reply(400, {"error": "invalid_text"})
            self.connection.settimeout(2)
            text = json.loads(self.rfile.read(size)).get("text")
            if not isinstance(text, str) or not text.strip():
                return self.reply(400, {"error": "invalid_text"})
        except (ValueError, AttributeError, OSError):
            return self.reply(400, {"error": "invalid_text"})
        if not self.server.capacity.acquire(blocking=False):
            return self.reply(503, {"error": "busy"})
        try:
            probability = self.server.text_model.probability(text)
            self.reply(200, {"model": TEXT_MODEL, "probability": probability,
                             "threshold": self.server.text_threshold})
        except (ValueError, RuntimeError):
            self.reply(503, {"error": "inference_unavailable"})
        finally:
            self.server.capacity.release()

    def do_POST(self):
        if self.path == "/v1/end-of-turn/text":
            return self.text_evidence()
        if self.path != "/v1/end-of-turn":
            return self.reply(404, {"error": "not_found"})
        try:
            size = int(self.headers.get("Content-Length", "0"))
            turn_samples = int(self.headers.get("X-Turn-Samples", "0"))
        except ValueError:
            return self.reply(400, {"error": "invalid_length"})
        language = self.headers.get("X-Language", "").lower().split("-")[0]
        if self.headers.get_content_type() != "application/octet-stream" or language not in EOT_THRESHOLDS:
            return self.reply(422, {"error": "unsupported_input"})
        if not 0 < size <= EOT_MAX_SAMPLES * 2 or size % 2 or not size // 2 <= turn_samples <= 2**31-1:
            return self.reply(422, {"error": "invalid_audio_range"})
        if not self.server.capacity.acquire(blocking=False):
            return self.reply(503, {"error": "busy"})
        try:
            self.connection.settimeout(2)
            raw = self.rfile.read(size)
            if len(raw) != size:
                return self.reply(400, {"error": "incomplete_body"})
            probability = self.server.model.predict(np.frombuffer(raw, dtype="<i2"), turn_samples)
            if not math.isfinite(probability):
                return self.reply(503, {"error": "invalid_prediction"})
            self.reply(200, {"model": MODEL, "probability": probability, "threshold": EOT_THRESHOLDS[language]})
        except (OSError, ValueError, RuntimeError):
            self.reply(503, {"error": "inference_unavailable"})
        finally:
            self.server.capacity.release()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, default=8795)
    parser.add_argument("--text-model", type=Path, required=True, help="Local FireRedChat model and tokenizer directory")
    parser.add_argument("--text-threshold", type=float, default=0.5)
    args = parser.parse_args()
    if not 0 < args.text_threshold < 1:
        parser.error("--text-threshold must be between 0 and 1")
    if version("livekit-local-inference") != RUNTIME:
        raise SystemExit(f"Expected livekit-local-inference {RUNTIME}")
    init_eot()
    with EOT() as model, ThreadingHTTPServer(("127.0.0.1", args.port), Handler) as server:
        server.model = model
        server.text_model = TextEndpoint(args.text_model)
        server.text_threshold = args.text_threshold
        server.capacity = threading.BoundedSemaphore(1)
        server.serve_forever()


if __name__ == "__main__":
    main()
