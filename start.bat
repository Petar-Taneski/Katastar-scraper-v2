@echo off
rem Katastar: double-click to start. Opens the app in the browser and keeps running
rem in a minimized window called "Katastar". Close that window to stop the app.
cd /d "%~dp0"

rem Relaunch minimized, so only a small "Katastar" button sits in the taskbar.
if not "%~1"=="min" (
  start "Katastar" /min cmd /c ""%~f0" min"
  exit /b
)
title Katastar
chcp 65001 >nul

rem Use the Node.js that ships in the "node" folder; otherwise an installed one.
set "NODE=node"
if exist "%~dp0node\node.exe" set "NODE=%~dp0node\node.exe"
"%NODE%" --version >nul 2>nul
if errorlevel 1 (
  echo Node.js was not found. Use the full KatastarApp zip, or install Node.js LTS from https://nodejs.org
  pause
  exit /b 1
)
if not exist "%~dp0node_modules\exceljs" (
  echo First run: installing...
  call npm install --omit=dev
  if errorlevel 1 (
    pause
    exit /b 1
  )
)

rem Open the page in the browser once the app has had 2 seconds to start.
start "" /b cmd /c "ping -n 3 127.0.0.1 >nul & start http://localhost:8765"

"%NODE%" src\server.js
rem Exit code 2 = the app was already running; the browser has opened it, nothing to show.
if errorlevel 2 if not errorlevel 3 exit /b
pause
