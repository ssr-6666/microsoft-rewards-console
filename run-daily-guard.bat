@echo off
setlocal
chcp 65001 >nul
cd /d "%~dp0"

set "NODE_EXE=node.exe"
if exist "%~dp0runtime\node.exe" set "NODE_EXE=%~dp0runtime\node.exe"
if exist "%~dp0node.exe" set "NODE_EXE=%~dp0node.exe"

"%NODE_EXE%" scripts\guard\daily-guard.js %*
pause
