@echo off
rem ---------------------------------------------------------------
rem  Vox Log Bot: one-click stop (Windows)
rem  Double-click to close both windows opened by start-vox-log.bat.
rem  This also frees up port 8000, so there are no leftover servers.
rem ---------------------------------------------------------------
taskkill /F /T /FI "WINDOWTITLE eq Vox Log - Whisper*" >nul 2>&1
taskkill /F /T /FI "WINDOWTITLE eq Vox Log - Bot*" >nul 2>&1
echo Vox Log Bot stopped.
timeout /t 3 >nul
