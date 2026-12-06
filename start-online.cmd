@echo off
rem Double-click this on the machine that hosts Neon Sandbox. It keeps the game
rem server (and the relay bridge, if .relay.env holds relay credentials) running,
rem restarting them if they fall over. Close the window to stop hosting.
cd /d "%~dp0"
title Neon Sandbox host
rem The game always hosts on 8080: the relay bridge and any tunnel point there,
rem and a stray PORT in the environment must not move it.
set "PORT=8080"

rem Node is not always on PATH on a fresh machine, so find it and say so plainly
rem instead of dying with "'node' is not recognized".
set "NODE_EXE="
for %%I in (node.exe) do @if exist "%%~$PATH:I" set "NODE_EXE=%%~$PATH:I"
if not defined NODE_EXE if exist "%USERPROFILE%\.freebuff\tools\node-v22.23.5-win-x64\node.exe" set "NODE_EXE=%USERPROFILE%\.freebuff\tools\node-v22.23.5-win-x64\node.exe"
if not defined NODE_EXE if exist "C:\Program Files\nodejs\node.exe" set "NODE_EXE=C:\Program Files\nodejs\node.exe"
if not defined NODE_EXE (
  echo.
  echo Node.js 22 was not found. Install it from https://nodejs.org and run this again.
  echo.
  pause
  exit /b 1
)

"%NODE_EXE%" scripts\relay-host.mjs
if errorlevel 1 (
  echo.
  echo The host stopped. The messages above say why.
  pause
)
