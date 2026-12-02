"""Per-stream speech admission using Silero VAD v6.2.1 at 16 kHz."""
from collections import deque

import numpy as np
import onnxruntime as ort

FRAME = 512
RATE = np.array(16000, dtype=np.int64)


def load_vad(path):
    options = ort.SessionOptions()
    options.intra_op_num_threads = options.inter_op_num_threads = 1
    return ort.InferenceSession(str(path), sess_options=options, providers=["CPUExecutionProvider"])


class SpeechGate:
    """Retain the onset of short words while a few consecutive frames confirm speech."""

    def __init__(self, model, threshold=0.55, min_speech_ms=200):
        self.model = model
        self.threshold = threshold
        self.confirm_frames = (min_speech_ms + 31) // 32
        self.state = np.zeros((2, 1, 128), dtype=np.float32)
        self.context = np.zeros(64, dtype=np.float32)
        self.lead = deque(maxlen=38)  # preserve the entire 1.2 s Siren preroll
        self.tail = b""
        self.voiced = 0
        self.admitted = False

    def feed(self, data, final=False):
        if self.admitted:
            return data
        raw = self.tail + data
        offset = 0
        while offset + FRAME * 2 <= len(raw) or (final and offset < len(raw)):
            block = raw[offset:offset + FRAME * 2]
            offset += len(block)
            self.lead.append(block)
            x = np.frombuffer(block.ljust(FRAME * 2, b"\0"), dtype="<i2").astype(np.float32) / 32768
            prob, self.state = self.model.run(None, {
                "input": np.concatenate((self.context, x))[None, :],
                "state": self.state, "sr": RATE,
            })
            self.context = x[-64:]
            self.voiced = self.voiced + 1 if float(prob.item()) >= self.threshold else 0
            if self.voiced >= self.confirm_frames:
                self.admitted = True
                audio = b"".join(self.lead) + raw[offset:]
                self.lead.clear()
                self.tail = b""
                return audio
        self.tail = raw[offset:]
        return b""
