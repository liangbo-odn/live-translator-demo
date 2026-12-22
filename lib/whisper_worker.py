#!/usr/bin/env python3
"""Persistent Whisper worker: keeps the model warm across segments.

Protocol: newline-delimited JSON on stdin/stdout.
  in : {"id":<int>,"pcm":"<base64 s16le mono 16k>"}  (or {"id":..,"file":"/path.wav"})
  out: {"id":<int>,"text":"...","ms":<int>} | {"id":<int>,"error":"..."}
First stdout line after load: {"ready":true,"model":"...","loadMs":<int>}
"""
import sys
import os
import json
import time
import base64
import wave
import tempfile

MODEL = os.environ.get("WHISPER_MODEL", "mlx-community/whisper-large-v3-turbo")
SR = 16000
# Unset -> auto-detect per segment (right default for multilingual meetings).
LANG = os.environ.get("WHISPER_LANG") or None

t_load = time.time()
import mlx_whisper  # noqa: E402

load_ms = int((time.time() - t_load) * 1000)


def write_wav(pcm_bytes, path):
    with wave.open(path, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(SR)
        w.writeframes(pcm_bytes)


def transcribe_pcm(pcm_bytes):
    fd, path = tempfile.mkstemp(suffix=".wav", prefix="seg_")
    try:
        os.close(fd)
        write_wav(pcm_bytes, path)
        t0 = time.time()
        result = mlx_whisper.transcribe(
            path,
            path_or_hf_repo=MODEL,
            language=LANG,
            task="transcribe",
            condition_on_previous_text=False,  # keep segments independent
            temperature=0.0,
            verbose=None,
        )
        return result.get("text", "").strip(), int((time.time() - t0) * 1000)
    finally:
        try:
            os.unlink(path)
        except OSError:
            pass


def main():
    print(json.dumps({"ready": True, "model": MODEL, "loadMs": load_ms}), flush=True)
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except json.JSONDecodeError:
            continue
        rid = req.get("id")
        if req.get("shutdown"):
            break
        try:
            if "file" in req:
                t0 = time.time()
                result = mlx_whisper.transcribe(
                    req["file"],
                    path_or_hf_repo=MODEL,
                    language=LANG,
                    task="transcribe",
                    condition_on_previous_text=False,
                    temperature=0.0,
                    verbose=None,
                )
                text = result.get("text", "").strip()
                ms = int((time.time() - t0) * 1000)
            else:
                text, ms = transcribe_pcm(base64.b64decode(req["pcm"]))
            print(json.dumps({"id": rid, "text": text, "ms": ms}), flush=True)
        except Exception as e:  # noqa: BLE001 - worker must never die on one bad segment
            print(json.dumps({"id": rid, "error": str(e)}), flush=True)


if __name__ == "__main__":
    main()
