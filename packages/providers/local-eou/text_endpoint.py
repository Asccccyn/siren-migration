"""Text completion evidence for a final ASR hypothesis. Runs entirely on CPU."""
import unicodedata

import numpy as np
import onnxruntime as ort
from tokenizers import Tokenizer

TEXT_MODEL = "FireRedTeam/FireRedChat-turn-detector@1a53b214-multilingual"


class TextEndpoint:
    def __init__(self, directory):
        options = ort.SessionOptions()
        options.intra_op_num_threads = 2
        options.inter_op_num_threads = 1
        self.session = ort.InferenceSession(str(directory / "multilingual_best_model_q8.onnx"),
                                            sess_options=options, providers=["CPUExecutionProvider"])
        self.tokenizer = Tokenizer.from_file(str(directory / "tokenizer/tokenizer.json"))
        self.tokenizer.enable_truncation(128, direction="left")
        self.tokenizer.enable_padding(length=128, pad_id=self.tokenizer.token_to_id("[PAD]"), pad_token="[PAD]")

    def probability(self, text):
        # ASR supplies its own punctuation. The model was trained on unpunctuated speech.
        text = "".join(c for c in text if not unicodedata.category(c).startswith("P")).strip()
        if not text:
            return 0.0
        encoding = self.tokenizer.encode(text, add_special_tokens=False)
        inputs = {"input_ids": np.asarray([encoding.ids], dtype=np.int64),
                  "attention_mask": np.asarray([encoding.attention_mask], dtype=np.int64)}
        logits = self.session.run(None, inputs)[0][0]
        scores = np.exp(logits - logits.max())
        return float(scores[-1] / scores.sum())
