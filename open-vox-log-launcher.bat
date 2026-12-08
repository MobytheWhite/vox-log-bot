@echo off
rem Opens the Vox Log Bot control window (no black console window).
cd /d "%~dp0"
rem Prefer the Whisper environment's Python (it has the tray extras); fall back to any Python 3.12.
if exist "whisper-server\.venv\Scripts\pythonw.exe" (
  start "" "whisper-server\.venv\Scripts\pythonw.exe" vox_log_launcher.pyw
) else (
  start "" pyw -3.12 vox_log_launcher.pyw
)
