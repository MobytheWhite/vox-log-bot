"""
whisper_server.py - a speech-to-text server that runs on YOUR computer.

Vox Log Bot sends it audio clips; it sends back the words.
It copies the address and answer format of OpenAI's transcription service,
so the bot treats it like any other service. Nothing leaves your PC.

NEW in this version:
  * Uses your Nvidia graphics card (the RTX 5070 Ti) when it can - much faster.
  * Uses a bigger, more accurate model by default (large-v3-turbo).
  * If the graphics card can't be used, it falls back to the CPU on its own.
  * Accepts a "prompt" (names / slang) to help Whisper spell things correctly.
  * Prints a progress line every 25 clips so you can see it working.

Start it with:   python whisper_server.py
"""

import argparse
import glob
import io
import os
import site
import tempfile
import threading
import time
import traceback
import wave

# ---------- Windows + graphics card setup (must happen BEFORE the model is imported) ----------
# The pip packages "nvidia-cublas-cu12" and "nvidia-cudnn-cu12" put the graphics-card helper
# files (.dll) inside the virtual environment. Windows won't look there by itself, so we tell
# it where they are. On other systems this block does nothing.
if os.name == "nt":
    for base in site.getsitepackages():
        for dll_folder in glob.glob(os.path.join(base, "nvidia", "*", "bin")):
            os.add_dll_directory(dll_folder)  # let Python load files from this folder
            os.environ["PATH"] = dll_folder + os.pathsep + os.environ.get("PATH", "")

import numpy as np
import uvicorn
from fastapi import FastAPI, File, Form, UploadFile
from fastapi.responses import JSONResponse, PlainTextResponse
from faster_whisper import WhisperModel

# ---------- settings you can change when you start the server ----------
parser = argparse.ArgumentParser(description="Local Whisper server for Vox Log Bot")
parser.add_argument(
    "--model",
    default=None,
    help="Which Whisper model to load: tiny, base, small, medium, large-v3, large-v3-turbo. "
    "Default: large-v3-turbo on the graphics card, small on the CPU.",
)
parser.add_argument("--port", type=int, default=8000, help="Port to listen on (default 8000)")
parser.add_argument("--host", default="127.0.0.1", help="Address to listen on. The default only allows this computer.")
parser.add_argument(
    "--device",
    default="auto",
    help="auto (try the graphics card first, then the CPU), cuda (graphics card only), or cpu",
)
parser.add_argument("--compute-type", default=None, help="Default: float16 on the graphics card, int8 on the CPU")
args = parser.parse_args()


def load_model(device: str):
    """
    Load the speech model on the given device ("cuda" or "cpu") and TEST it with a
    short silent clip. Testing matters: some graphics-card problems only show up the
    first time the card is actually used, not when the model is loaded.
    """
    if device == "cuda":
        name = args.model or "large-v3-turbo"
        compute = args.compute_type or "float16"  # float16 = fast and accurate on a graphics card
    else:
        name = args.model or "small"
        compute = args.compute_type or "int8"  # int8 = smallest and fastest on a CPU
    print(f"Loading Whisper model '{name}' on {device} ({compute})... the first run downloads it.", flush=True)
    loaded = WhisperModel(name, device=device, compute_type=compute)

    # Warm-up test: 2 seconds of silence. We must loop over the result, because the
    # model only does its work while we read the pieces out of it.
    silence = np.zeros(32000, dtype=np.float32)
    pieces, _ = loaded.transcribe(silence, vad_filter=False)
    for _piece in pieces:
        pass
    return loaded, name, device


# ---------- load the speech model, falling back to the CPU if the graphics card fails ----------
model = None
if args.device in ("auto", "cuda"):
    try:
        model, model_name, device_used = load_model("cuda")
    except Exception as err:
        print(f"\nCouldn't use the graphics card: {type(err).__name__}: {err}", flush=True)
        if args.device == "cuda":
            raise  # you asked for the graphics card specifically, so stop and show the problem
        print("Falling back to the CPU (slower). Send this message to Claude to fix it.\n", flush=True)
if model is None:
    model, model_name, device_used = load_model("cpu")
print(f"Model ready: {model_name} on {device_used}.", flush=True)

# The model can only handle one clip at a time, so we take turns.
model_lock = threading.Lock()

# Simple counters so we can print progress.
clips_done = 0
audio_seconds_done = 0.0
started_at = time.time()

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
    return {"status": "ok", "model": model_name, "device": device_used}


@app.get("/v1/models")
def list_models():
    """Lets tools ask 'which models do you have?'. We have just the one."""
    return {"object": "list", "data": [{"id": model_name, "object": "model"}]}


@app.post("/v1/audio/transcriptions")
def transcribe(
    file: UploadFile = File(...),  # the audio clip the bot sends
    model_name_from_bot: str = Form("whisper", alias="model"),  # the bot sends a model name; we ignore it
    language: str = Form(None),  # optional, e.g. "en"
    prompt: str = Form(None),  # optional hint: names, slang, game terms (helps spelling)
    response_format: str = Form("json"),  # "json" or "text"
):
    global clips_done, audio_seconds_done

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
            segments, info = model.transcribe(
                source,
                language=language or None,  # None = detect the language automatically
                initial_prompt=prompt or None,  # names and slang to help with spelling
                # Beam size = how many possible sentences it weighs. 5 is more accurate;
                # the graphics card handles it easily. On the CPU we keep it at 1 for speed.
                beam_size=5 if device_used == "cuda" else 1,
                vad_filter=True,  # skip silence, which avoids made-up words
                # Don't feed earlier text back in. This stops Whisper from repeating itself
                # or inventing lines during long recordings.
                condition_on_previous_text=False,
            )
            # 'segments' is produced piece by piece (roughly one sentence each). We keep each
            # piece's start and end time, so the bot can put a [time] on every sentence.
            pieces = [(seg.start, seg.end, seg.text.strip()) for seg in segments]
            pieces = [p for p in pieces if p[2]]  # drop empty pieces
            text = " ".join(p[2] for p in pieces).strip()
            clips_done += 1
            audio_seconds_done += float(getattr(info, "duration", 0.0) or 0.0)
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

    # Every 25 clips, print a progress line so you can see it's alive.
    if clips_done % 25 == 0:
        elapsed = max(time.time() - started_at, 1)
        print(
            f"[progress] {clips_done} clips done, {audio_seconds_done / 60:.1f} min of audio "
            f"transcribed (server up {elapsed / 60:.1f} min)",
            flush=True,
        )

    if response_format == "text":
        return PlainTextResponse(text)
    if response_format == "verbose_json":
        # Same shape as OpenAI's "verbose_json": the full text plus a list of timed pieces.
        return {
            "task": "transcribe",
            "language": getattr(info, "language", None),
            "duration": float(getattr(info, "duration", 0.0) or 0.0),
            "text": text,
            "segments": [
                {"id": i, "start": round(start, 2), "end": round(end, 2), "text": piece}
                for i, (start, end, piece) in enumerate(pieces)
            ],
        }
    return {"text": text}


if __name__ == "__main__":
    print(f"Listening on http://{args.host}:{args.port}  (press Ctrl+C to stop)", flush=True)
    uvicorn.run(app, host=args.host, port=args.port, log_level="warning")
