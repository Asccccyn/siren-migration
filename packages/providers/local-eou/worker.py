"""Loopback adapter for the bundled LiveKit v1.1-mini acoustic end-of-turn model."""
import argparse
import json
import math
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from importlib.metadata import version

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
                         "max_samples": EOT_MAX_SAMPLES})

    def do_POST(self):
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
    args = parser.parse_args()
    if version("livekit-local-inference") != RUNTIME:
        raise SystemExit(f"Expected livekit-local-inference {RUNTIME}")
    init_eot()
    with EOT() as model, ThreadingHTTPServer(("127.0.0.1", args.port), Handler) as server:
        server.model = model
        server.capacity = threading.BoundedSemaphore(1)
        server.serve_forever()


if __name__ == "__main__":
    main()
