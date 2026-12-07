@echo off
setlocal
cd /d "%~dp0"

where node.exe >nul 2>nul
if errorlevel 1 (
    echo ERROR: Node.js is not installed or is not available in PATH.
    pause
    exit /b 1
)

where npm.cmd >nul 2>nul
if errorlevel 1 (
    echo ERROR: npm is not available in PATH.
    pause
    exit /b 1
)

if not exist "node_modules\vite" (
    echo ERROR: Frontend dependencies are missing.
    echo Run npm install in this folder first.
    pause
    exit /b 1
)

if not exist "node_modules\express" (
    echo ERROR: Backend dependencies are missing.
    echo Run npm install in this folder first.
    pause
    exit /b 1
)

if not exist ".env" (
    echo WARNING: .env was not found. Configure DATABASE_URL and admin credentials first.
)

start "AI Challenge - Node.js" /b node.exe server.js

echo Landing page: http://127.0.0.1:5173
echo Admin page:   http://127.0.0.1:5173/admin
echo Node.js and Vite logs will appear in this VS Code terminal.
echo Press Ctrl+C here to stop the services.
echo.

call npm.cmd run dev -- --host 127.0.0.1
