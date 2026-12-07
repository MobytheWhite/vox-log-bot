"""
whisper_server.py - a tiny speech-to-text server that runs on YOUR computer.

Vox Log Bot sends it short audio clips; it sends back the words.
It copies the address and answer format of OpenAI's transcription service,
so the bot treats it like any other service. Nothing leaves your PC.

Start it with:   python whisper_server.py
"""

import argparse
import io
import os
import tempfile
import threading
import traceback
import wave

import numpy as np
import uvicorn
from fastapi import FastAPI, File, Form, UploadFile
from fastapi.responses import JSONResponse, PlainTextResponse
from faster_whisper import WhisperModel

# ---------- settings you can change when you start the server ----------
parser = argparse.ArgumentParser(description="Local Whisper server for Vox Log Bot")
parser.add_argument(
    "--model",
    default="small",
    help="Which Whisper model to load: tiny, base, small, medium, large-v3. "
    "Add .en (e.g. small.en) for English-only, which is a bit more accurate.",
)
parser.add_argument("--port", type=int, default=8000, help="Port to listen on (default 8000)")
parser.add_argument("--host", default="127.0.0.1", help="Address to listen on. The default only allows this computer.")
parser.add_argument("--device", default="cpu", help="cpu, or cuda if you have an Nvidia graphics card")
parser.add_argument("--compute-type", default="int8", help="int8 is the smallest and fastest on a CPU")
args = parser.parse_args()

# ---------- load the speech model (downloads the first time) ----------
print(f"Loading Whisper model '{args.model}' (the first run downloads it)...", flush=True)
model = WhisperModel(args.model, device=args.device, compute_type=args.compute_type)
print("Model ready.", flush=True)

# The model can only handle one clip at a time, so we take turns.
model_lock = threading.Lock()

app = FastAPI(title="Local Whisper server")


def read_wav(data: bytes):
    """
    Read a plain 16-bit WAV file straight into numbers (16 kHz, mono) so we
    don't need the audio-decoding library. Returns None if it isn't a WAV
    we understand; the caller then falls back to the normal file route.
    """
    try:
        with wave.open(io.BytesIO(data)) as w:
            if w.getsampwidth() != 2:
                return None
            rate, channels = w.getframerate(), w.getnchannels()
            raw = w.readframes(w.getnframes())
    except (wave.Error, EOFError):
        return None
    audio = np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0
    if channels > 1:  # mix stereo down to mono
        audio = audio[: len(audio) // channels * channels].reshape(-1, channels).mean(axis=1)
    if rate != 16000:  # Whisper wants 16,000 samples per second
        if rate % 16000 == 0:
            step = rate // 16000  # e.g. 48000 -> 16000: average every 3 samples
            audio = audio[: len(audio) // step * step].reshape(-1, step).mean(axis=1)
        else:
            n = int(len(audio) * 16000 / rate)
            audio = np.interp(np.linspace(0, len(audio) - 1, n), np.arange(len(audio)), audio)
    return audio.astype(np.float32)


@app.get("/")
def home():
    """Open http://localhost:8000 in a browser to check the server is alive."""
    return {"status": "ok", "model": args.model}


@app.get("/v1/models")
def list_models():
    """Lets tools ask 'which models do you have?'. We have just the one."""
    return {"object": "list", "data": [{"id": args.model, "object": "model"}]}


@app.post("/v1/audio/transcriptions")
def transcribe(
    file: UploadFile = File(...),  # the audio clip the bot sends
    model_name: str = Form("whisper", alias="model"),  # the bot sends a model name; we ignore it
    language: str = Form(None),  # optional, e.g. "en"
    response_format: str = Form("json"),  # "json" or "text"
):
    data = file.file.read()
    audio = read_wav(data)  # the bot sends WAV clips, which we can read directly
    tmp_path = None
    if audio is None:
        # Some other audio format: save it to a temporary file so the model can open it.
        suffix = os.path.splitext(file.filename or "")[1] or ".wav"
        with tempfile.NamedTemporaryFile(delete=False, suffix=suffix) as tmp:
            tmp.write(data)
            tmp_path = tmp.name
    source = audio if audio is not None else tmp_path

    try:
        with model_lock:  # wait our turn
            segments, _info = model.transcribe(
                source,
                language=language or None,  # None = detect the language automatically
                beam_size=1,  # faster on a CPU
                vad_filter=True,  # skip silence, which avoids made-up words
            )
            # 'segments' is produced piece by piece; join the pieces into one string.
            text = " ".join(seg.text.strip() for seg in segments).strip()
    except Exception as err:
        # Something went wrong. Print the full details in THIS window, and send a
        # short version back so the bot can show it in the transcript's Details line.
        traceback.print_exc()
        return JSONResponse(
            status_code=500,
            content={"error": {"message": f"{type(err).__name__}: {err}"}},
        )
    finally:
        if tmp_path:
            try:
                os.remove(tmp_path)  # always clean up the temporary file
            except OSError:
                pass  # Windows sometimes keeps the file busy; it's only a temp file

    if response_format == "text":
        return PlainTextResponse(text)
    return {"text": text}


if __name__ == "__main__":
    print(f"Listening on http://{args.host}:{args.port}  (press Ctrl+C to stop)", flush=True)
    uvicorn.run(app, host=args.host, port=args.port, log_level="warning")
