"""
vox_log_launcher.pyw - a small window with Start and Stop buttons for Vox Log Bot.

It runs the Whisper speech server and the bot for you, shows what each one is
printing, and stops both when you press Stop (or close the window).
Only uses things that come with Python, so there is nothing extra to install.

It also puts a small coloured dot in the Windows system tray (bottom-right, near
the clock): green = bot ON, amber = starting, grey = bot OFF. Right-click it for a menu.
The tray needs two small extras (pystray and pillow); without them everything else still works.

Open it by double-clicking "open-vox-log-launcher.bat" (or this file).
"""

import os
import queue
import re
import subprocess
import sys
import threading
import tkinter as tk
from tkinter import scrolledtext, ttk

# The tray icon is optional: if these two extras aren't installed, we skip it.
try:
    import pystray
    from PIL import Image, ImageDraw
    HAVE_TRAY = True
except ImportError:
    HAVE_TRAY = False

# ---------- settings you might want to change ----------
# Which speech model to use. "auto" lets the Whisper server choose the best one for
# your computer: large-v3-turbo on an Nvidia graphics card, or small if it has to use the CPU.
# To force one, type its name instead, e.g. "large-v3" (most accurate), "medium" or "small".
WHISPER_MODEL = "auto"
PORT = "8000"

# ---------- where things live (relative to this file) ----------
# When this launcher is packaged into "Vox Log Bot.exe", Python's __file__ points at a
# temporary folder, so we use the exe's own location instead. Either way, HERE is the
# bot's main folder (the one that contains index.js and the whisper-server folder).
if getattr(sys, "frozen", False):
    HERE = os.path.dirname(sys.executable)
else:
    HERE = os.path.dirname(os.path.abspath(__file__))
WHISPER_DIR = os.path.join(HERE, "whisper-server")
# The Python environment (the ".venv" folder made in the README setup) that has faster-whisper installed.
WHISPER_PYTHON = os.path.join(WHISPER_DIR, ".venv", "Scripts", "python.exe")

# On Windows, this flag stops a black console window popping up for each program.
NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)


def kill_tree(pid):
    """Stop a program AND anything it started (Windows 'taskkill /T')."""
    subprocess.run(
        ["taskkill", "/F", "/T", "/PID", str(pid)],
        capture_output=True, creationflags=NO_WINDOW,
    )


def free_port():
    """If an old Whisper server is still holding our port, stop it."""
    try:
        out = subprocess.run(
            ["netstat", "-ano"], capture_output=True, text=True, creationflags=NO_WINDOW
        ).stdout
    except OSError:
        return
    for line in out.splitlines():
        parts = line.split()
        # A line looks like: TCP  127.0.0.1:8000  0.0.0.0:0  LISTENING  12345
        if len(parts) >= 5 and parts[3] == "LISTENING" and parts[1].endswith(":" + PORT):
            kill_tree(parts[4])


# Colour and wording for each state of the tray dot.
TRAY_STATES = {
    "on": ("#2ea043", "Vox Log Bot: ON"),
    "starting": ("#d29922", "Vox Log Bot: starting..."),
    "off": ("#8b949e", "Vox Log Bot: OFF"),
}


def tray_state(whisper, bot):
    """Work out which tray colour to show from the two programs."""
    if whisper.ready and bot.ready:
        return "on"
    if whisper.running() or bot.running():
        return "starting"
    return "off"


def make_tray_image(state):
    """Draw a simple coloured dot to use as the tray icon."""
    image = Image.new("RGBA", (64, 64), (0, 0, 0, 0))
    ImageDraw.Draw(image).ellipse((6, 6, 58, 58), fill=TRAY_STATES[state][0], outline="white", width=4)
    return image


class ProgressTracker:
    """
    Reads the lines the bot prints and works out how far along a recording is.
    The bar is split into stages:
      saving the audio 0-3%, transcribing 3-70%, summarizing 70-95%,
      sending the results 95-99%, then done 100%.
    """

    def __init__(self):
        self.reset()

    def reset(self):
        self.percent = 0
        self.label = "Idle - no recording is being processed"
        self.active = False  # True while a recording is being worked on

    def _set(self, percent, label, active=True):
        """Store the new state. Returns True if anything changed (so the bar needs redrawing)."""
        changed = (percent, label, active) != (self.percent, self.label, self.active)
        self.percent, self.label, self.active = percent, label, active
        return changed

    def feed(self, line):
        """Look at one line of bot output. Returns True if the bar should be redrawn."""
        text = line.lower()

        # "Transcribing: 40 of 300 clips (13%)"  ->  move through the 3-70% part of the bar
        m = re.search(r"transcribing: (\d+) of (\d+) clips", text)
        if m:
            done, total = int(m.group(1)), max(int(m.group(2)), 1)
            return self._set(3 + 67 * done / total, f"Transcribing... {done} of {total} clips")

        # "Summarizing: part 3 of 12"  ->  move through the 70-95% part of the bar
        m = re.search(r"summarizing: part (\d+) of (\d+)", text)
        if m:
            done, total = int(m.group(1)), max(int(m.group(2)), 1)
            return self._set(70 + 25 * done / total, f"Summarizing... part {done} of {total}")

        # Messages that mark the start of a stage, or the end.
        if "recording stopped" in text:
            return self._set(0, "Saving the audio...")
        if "transcribing" in text and "of audio" in text:
            return self._set(3, "Starting the transcription...")
        if "transcript finished" in text:
            return self._set(70, "Writing the summary...")
        if "sending the transcript" in text:
            return self._set(95, "Sending the results to Discord...")
        if "all done" in text:
            return self._set(100, "Done! The results were sent.", active=False)
        if "went wrong" in text or "processing failed" in text:
            return self._set(self.percent, "Something went wrong - see the Bot output below", active=False)
        return False


class Service:
    """One program we run (the Whisper server, or the bot) plus its log box."""

    def __init__(self, name, command, cwd, ready_words, log_box, status_label, events):
        self.name, self.command, self.cwd = name, command, cwd
        self.ready_words = ready_words  # if a line contains one of these, we show "Ready"
        self.log_box, self.status_label, self.events = log_box, status_label, events
        self.process = None
        self.ready = False  # becomes True once the program says it is up

    def running(self):
        return self.process is not None and self.process.poll() is None

    def start(self):
        if self.running():
            return
        self.ready = False
        self.set_status("Starting...", "#b8860b")
        try:
            self.process = subprocess.Popen(
                self.command, cwd=self.cwd,
                stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                text=True, bufsize=1, encoding="utf-8", errors="replace",
                env={**os.environ, "PYTHONUNBUFFERED": "1", "PYTHONIOENCODING": "utf-8"},
                creationflags=NO_WINDOW,
            )
        except OSError as err:
            self.events.put(("log", self, f"Could not start: {err}\n"))
            self.set_status("Could not start", "#b00020")
            return
        # A background helper reads the program's output so the window never freezes.
        threading.Thread(target=self._read_output, args=(self.process,), daemon=True).start()

    def _read_output(self, proc):
        for line in proc.stdout:
            self.events.put(("log", self, line))
        self.events.put(("exited", self, proc.wait()))

    def stop(self):
        self.ready = False
        if self.running():
            kill_tree(self.process.pid)
        self.set_status("Stopped", "#666666")

    def set_status(self, text, colour):
        self.status_label.config(text=f"{self.name}: {text}", fg=colour)


class App:
    def __init__(self, root):
        self.root = root
        root.title("Vox Log Bot")
        root.geometry("760x580")
        self.events = queue.Queue()

        # --- top row: status lights and buttons ---
        top = tk.Frame(root)
        top.pack(fill="x", padx=10, pady=8)
        self.whisper_status = tk.Label(top, text="Whisper: Stopped", fg="#666666", font=("Segoe UI", 10, "bold"))
        self.bot_status = tk.Label(top, text="Bot: Stopped", fg="#666666", font=("Segoe UI", 10, "bold"))
        self.whisper_status.pack(side="left", padx=(0, 20))
        self.bot_status.pack(side="left")
        self.stop_button = tk.Button(top, text="Stop", width=10, command=self.stop_all, state="disabled")
        self.start_button = tk.Button(top, text="Start", width=10, command=self.start_all)
        self.stop_button.pack(side="right", padx=(6, 0))
        self.start_button.pack(side="right")

        # --- progress bar: shows how far along a finished recording's processing is ---
        self.tracker = ProgressTracker()
        prog = tk.Frame(root)
        prog.pack(fill="x", padx=10, pady=(0, 6))
        self.progress_label = tk.Label(prog, text=self.tracker.label, anchor="w", font=("Segoe UI", 9))
        self.progress_label.pack(fill="x")
        self.progress_bar = ttk.Progressbar(prog, maximum=100, mode="determinate")
        self.progress_bar.pack(fill="x", pady=(2, 0))

        # --- two log boxes, one per program ---
        self.whisper_log = self._make_log("Whisper server output")
        self.bot_log = self._make_log("Bot output")

        # Build the command that starts the Whisper server. We only add "--model" if you
        # chose a specific model above; otherwise the server picks the best one itself.
        whisper_command = [WHISPER_PYTHON, "whisper_server.py", "--port", PORT]
        if WHISPER_MODEL != "auto":
            whisper_command += ["--model", WHISPER_MODEL]
        self.whisper = Service(
            "Whisper",
            whisper_command,
            WHISPER_DIR, ["listening on"], self.whisper_log, self.whisper_status, self.events,
        )
        self.bot = Service(
            "Bot", ["cmd", "/c", "npm", "start"], HERE,
            ["listening", "logged in", "ready"], self.bot_log, self.bot_status, self.events,
        )

        # --- tray icon (the little dot near the clock) ---
        self.tray = None
        self.tray_shown = None
        if HAVE_TRAY:
            menu = pystray.Menu(
                pystray.MenuItem("Open window", lambda: self.events.put(("cmd", None, "show")), default=True),
                pystray.MenuItem("Start bot", lambda: self.events.put(("cmd", None, "start"))),
                pystray.MenuItem("Stop bot", lambda: self.events.put(("cmd", None, "stop"))),
                pystray.MenuItem("Quit (stops the bot)", lambda: self.events.put(("cmd", None, "quit"))),
            )
            self.tray = pystray.Icon("voxlog", make_tray_image("off"), TRAY_STATES["off"][1], menu)
            self.tray.run_detached()  # runs on its own thread so the window keeps working
        else:
            self.write(self.bot_log, "(Tray icon is off: run 'pip install pystray pillow' in the Whisper environment to turn it on. See README.)\n")

        # Closing the window hides it to the tray (the bot keeps running). Without a tray, it quits.
        root.protocol("WM_DELETE_WINDOW", self.on_close)
        self.poll_events()

    def _make_log(self, title):
        tk.Label(self.root, text=title, anchor="w").pack(fill="x", padx=10)
        box = scrolledtext.ScrolledText(self.root, height=10, state="disabled", font=("Consolas", 9))
        box.pack(fill="both", expand=True, padx=10, pady=(0, 8))
        return box

    def start_all(self):
        if not os.path.exists(WHISPER_PYTHON):
            self.write(self.whisper_log, "Whisper isn't set up yet. Follow the 'Free option' steps in README.md first.\n")
            return
        self.start_button.config(state="disabled")
        self.stop_button.config(state="normal")
        free_port()  # clear out any leftover server from earlier
        self.whisper.start()
        self.bot.start()

    def stop_all(self):
        self.bot.stop()
        self.whisper.stop()
        self.tracker.reset()
        self.show_progress()
        self.start_button.config(state="normal")
        self.stop_button.config(state="disabled")

    def write(self, box, text):
        box.config(state="normal")
        box.insert("end", text)
        # Keep the box from growing forever: drop the oldest lines past 2000.
        if int(box.index("end-1c").split(".")[0]) > 2000:
            box.delete("1.0", "500.0")
        box.see("end")
        box.config(state="disabled")

    def poll_events(self):
        """Every 100 ms, move any new output from the helpers into the log boxes."""
        try:
            while True:
                kind, service, data = self.events.get_nowait()
                if kind == "log":
                    self.write(service.log_box, data)
                    if service is self.bot and self.tracker.feed(data):
                        self.show_progress()
                    if any(word in data.lower() for word in service.ready_words):
                        service.ready = True
                        service.set_status("Ready", "#1b7f3b")
                elif kind == "cmd":
                    self.handle_command(data)
                elif kind == "exited" and service.running() is False and service.process:
                    service.ready = False
                    service.set_status(f"Stopped (code {data})", "#666666")
                    if service is self.bot:
                        self.tracker.reset()
                        self.show_progress()
                    if not (self.whisper.running() or self.bot.running()):
                        self.start_button.config(state="normal")
                        self.stop_button.config(state="disabled")
        except queue.Empty:
            pass
        self.update_tray()
        self.root.after(100, self.poll_events)

    def show_progress(self):
        """Redraw the progress bar and its text from the tracker. Also shown when hovering the tray dot."""
        t = self.tracker
        self.progress_bar["value"] = t.percent
        self.progress_label.config(text=f"{t.label}  ({int(t.percent)}%)" if t.active else t.label)
        if self.tray:
            if t.active:
                self.tray.title = f"Vox Log Bot: {t.label} ({int(t.percent)}%)"[:120]
            elif self.tray_shown:
                self.tray.title = TRAY_STATES[self.tray_shown][1]

    def update_tray(self):
        """Change the tray dot's colour and hover text when the state changes."""
        if not self.tray:
            return
        state = tray_state(self.whisper, self.bot)
        if state != self.tray_shown:
            self.tray_shown = state
            self.tray.icon = make_tray_image(state)
            self.tray.title = TRAY_STATES[state][1]

    def handle_command(self, command):
        """Actions chosen from the tray menu (they arrive through the queue so the window stays safe)."""
        if command == "show":
            self.root.deiconify()
            self.root.lift()
        elif command == "start":
            self.start_all()
        elif command == "stop":
            self.stop_all()
        elif command == "quit":
            self.quit_app()

    def on_close(self):
        if self.tray:
            self.root.withdraw()  # hide the window; the tray dot stays so you can bring it back
        else:
            self.quit_app()

    def quit_app(self):
        """Stop the bot and Whisper, remove the tray dot, and close for good."""
        self.stop_all()
        if self.tray:
            self.tray.stop()
        self.root.destroy()


if __name__ == "__main__":
    window = tk.Tk()
    App(window)
    window.mainloop()
