"""Install pinned local VAD and turn-detector weights into the specified directory."""
import argparse
import hashlib
import os
from pathlib import Path
import shutil
import tempfile
from urllib.request import urlopen

FIRERED = "https://huggingface.co/FireRedTeam/FireRedChat-turn-detector/resolve/1a53b2145cdac39f247a8d55922630635aadfaef/"
SILERO = "https://raw.githubusercontent.com/snakers4/silero-vad/7e30209a3e901f9842f81b225f3e93d8199902b1/src/silero_vad/data/"
WEIGHTS = (
    ("silero_vad.onnx", SILERO + "silero_vad.onnx", "1a153a22f4509e292a94e67d6f9b85e8deb25b4988682b7e174c65279d8788e3"),
    ("firered/multilingual_best_model_q8.onnx", FIRERED + "multilingual_best_model_q8.onnx", "285cafedb0263b065d83964ecc728b795bb281688b0d6525f6c7ca6cb1f756df"),
    ("firered/tokenizer/tokenizer.json", FIRERED + "tokenizer/tokenizer.json", "bf1b59b7b11c95f194f51708d918eea378e09d05f84c0e1656dc5180e8117088"),
)


def digest(path):
    with path.open("rb") as source:
        checksum = hashlib.sha256()
        for chunk in iter(lambda: source.read(1024 * 1024), b""):
            checksum.update(chunk)
        return checksum.hexdigest()


def install(directory):
    for name, url, checksum in WEIGHTS:
        target = directory / name
        if target.is_file() and digest(target) == checksum:
            print(f"Verified {name}")
            continue
        target.parent.mkdir(parents=True, exist_ok=True)
        with tempfile.NamedTemporaryFile(dir=target.parent, delete=False) as temp:
            pending = Path(temp.name)
        try:
            with urlopen(url, timeout=90) as response, pending.open("wb") as out:
                shutil.copyfileobj(response, out, 1024 * 1024)
            if digest(pending) != checksum:
                raise ValueError(f"Unexpected SHA-256 for {name}")
            os.replace(pending, target)
            print(f"Installed {name}")
        finally:
            pending.unlink(missing_ok=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path)
    install(parser.parse_args().directory)
