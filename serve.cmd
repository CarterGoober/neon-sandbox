@echo off
rem Neon Sandbox - local game server for this Windows machine.
rem
rem Double-click this file (or run it from any terminal) to play at
rem http://127.0.0.1:8080. It serves the built client and the /ws duel server on
rem one address, which is what the browser expects.
rem
rem This computer had no Node, so one was downloaded to NODE_HOME below (outside
rem the project, because it is a tool, not source). To use a system Node instead,
rem delete the NODE_HOME line and make sure `node` is on PATH.
setlocal

set "NODE_HOME=C:\Users\carte\.freebuff\tools\node-v22.23.5-win-x64"
rem Freebuff's shell exports PORT=0, which would give the game a random port.
set "PORT=8080"

cd /d "%~dp0"

if not exist "%NODE_HOME%\node.exe" (
  echo Node not found at %NODE_HOME%
  echo Install Node 22 or newer, then update NODE_HOME in this file.
  exit /b 1
)
set "PATH=%NODE_HOME%;%PATH%"

if not exist "node_modules" (
  echo First run: installing dependencies...
  call npm ci || exit /b 1
)
if not exist "dist\index.html" (
  echo First run: building the client...
  call npm run build || exit /b 1
)

echo Serving Neon Sandbox at http://127.0.0.1:8080  -  press Ctrl+C to stop
rem Run node directly, not through npm: node then gets Ctrl+C itself and can
rem close connected players cleanly instead of being killed as a child process.
node --import tsx server/index.ts
