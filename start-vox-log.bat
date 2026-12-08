@echo off
rem ---------------------------------------------------------------
rem  Vox Log Bot: one-click start (Windows)
rem  Double-click this file. It opens two windows: the Whisper
rem  speech server and the bot. Leave both open while you record.
rem ---------------------------------------------------------------

rem Go to the folder this file lives in, so it works wherever you put the project.
cd /d "%~dp0"

rem Make sure the Whisper setup from the README has been done.
if not exist "whisper-server\.venv\Scripts\python.exe" (
  echo The Whisper server is not set up yet. Follow the "Free option" steps in README.md first.
  pause
  exit /b 1
)

rem Window 1: the Whisper speech server.
start "Vox Log - Whisper" cmd /k "cd /d "%~dp0whisper-server" && .\.venv\Scripts\python whisper_server.py --model small.en"

rem Give Whisper a few seconds to load before the bot starts.
timeout /t 8 /nobreak >nul

rem Window 2: the bot itself.
start "Vox Log - Bot" cmd /k "cd /d "%~dp0" && npm start"
