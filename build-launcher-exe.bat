@echo off
rem Builds "Vox Log Bot.exe" - a real Windows program for the launcher window.
rem Double-click this once. It takes a minute or two. Run it again after you change the launcher.
cd /d "%~dp0"

if not exist "whisper-server\.venv\Scripts\python.exe" (
  echo Could not find whisper-server\.venv. Follow the "Free option" steps in README.md first.
  pause
  exit /b 1
)

echo Installing the packaging tool (PyInstaller) and the tray extras...
"whisper-server\.venv\Scripts\python.exe" -m pip install pyinstaller pystray pillow
if errorlevel 1 (
  echo.
  echo The install failed. Read the message above, then press any key to close.
  pause
  exit /b 1
)

echo.
echo Building the program...
"whisper-server\.venv\Scripts\python.exe" -m PyInstaller --noconfirm --onefile --noconsole --name "Vox Log Bot" --icon vox_icon.ico --hidden-import pystray._win32 vox_log_launcher.pyw
if errorlevel 1 (
  echo.
  echo The build failed. Read the message above, then press any key to close.
  pause
  exit /b 1
)

copy /y "dist\Vox Log Bot.exe" "Vox Log Bot.exe" >nul
rmdir /s /q build 2>nul
rmdir /s /q dist 2>nul
del /q "Vox Log Bot.spec" 2>nul

echo.
echo Done! "Vox Log Bot.exe" is now in this folder.
echo Right-click it and choose "Send to - Desktop (create shortcut)", or "Pin to taskbar".
pause
