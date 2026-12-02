@echo off
rem Neon Sandbox - local game server for Windows.
rem
rem Double-click this file to play at http://127.0.0.1:8080. It serves the built
rem client and the /ws duel server on one address, which is what the browser
rem expects.
rem
rem Node 22 or newer must be reachable. Either have `node` on PATH, or put its
rem folder in serve.local.cmd beside this file (that file is gitignored, so this
rem one stays portable):
rem     set "NODE_HOME=C:\where\node\lives"
setlocal

rem Freebuff's shell exports PORT=0; the game's address is fixed on purpose.
set "PORT=8080"
cd /d "%~dp0"

rem A full path, not a bare quoted name: cmd's `call` does not resolve that form.
if exist "%~dp0serve.local.cmd" call "%~dp0serve.local.cmd"
if defined NODE_HOME set "PATH=%NODE_HOME%;%PATH%"

where node >nul 2>nul
if errorlevel 1 (
  echo Node 22 or newer was not found.
  echo Set NODE_HOME in serve.local.cmd, or install Node, then try again.
  pause
  exit /b 1
)

rem One server at a time: a second start would die on EADDRINUSE, and a window
rem that closes on an error is no way to learn that the game is already up.
rem A real connection, not a netstat line: netstat's output differs by Windows
rem version and an inherited PATH can swap its text tools out from under it.
node -e "const n=require('net'),s=n.connect(8080,'127.0.0.1');s.on('connect',()=>{s.destroy();process.exit(0)});s.on('error',()=>process.exit(1));setTimeout(()=>process.exit(1),1500)"
if not errorlevel 1 (
  echo Neon Sandbox is already running at http://127.0.0.1:8080
  echo Stop that window with Ctrl+C first.
  pause
  exit /b 0
)

if not exist "node_modules" (
  echo Installing dependencies...
  call npm ci || goto :fail
)

rem Always rebuild: a few seconds, and it can never serve yesterday's client.
echo Building the client...
call npm run build || goto :fail

echo Serving Neon Sandbox at http://127.0.0.1:8080  -  press Ctrl+C to stop
rem Run node directly, not through npm: node then gets Ctrl+C itself and can
rem close connected players cleanly instead of being killed as a child process.
rem Ctrl+C stops the server gracefully; cmd then asks "Terminate batch job?"
rem because the script was interrupted, so answer Y to close the window.
node --import tsx server/index.ts
exit /b 0

:fail
echo Build failed; the messages above say why.
pause
exit /b 1
