@echo off
setlocal
cd /d "%~dp0"

set "PORT=3010"
set "URL=http://127.0.0.1:%PORT%"
set "NODE_EXE=node.exe"
if exist "%~dp0runtime\node.exe" set "NODE_EXE=%~dp0runtime\node.exe"
if exist "%~dp0node.exe" set "NODE_EXE=%~dp0node.exe"

curl.exe --noproxy "*" -fsS --max-time 2 "%URL%/api/health" >nul 2>&1
if errorlevel 1 (
    powershell -NoProfile -Command "Start-Process -FilePath '%NODE_EXE%' -ArgumentList 'scripts/webui/server.js','--port','%PORT%' -WorkingDirectory '%CD%' -WindowStyle Hidden"
    powershell -NoProfile -Command "for ($i=0; $i -lt 30; $i++) { & curl.exe --noproxy '*' -fsS --max-time 1 '%URL%/api/health' *> $null; if ($LASTEXITCODE -eq 0) { exit 0 }; Start-Sleep -Milliseconds 250 }; exit 1"
    if errorlevel 1 (
        echo [ERROR] Failed to start local WebUI server on %URL%.
        echo Run "%NODE_EXE% scripts/webui/server.js" in terminal to see details.
        pause
        exit /b 1
    )
)

set "EDGE=%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe"
if not exist "%EDGE%" set "EDGE=%ProgramFiles%\Microsoft\Edge\Application\msedge.exe"

if exist "%EDGE%" (
    start "" "%EDGE%" --app=%URL% --window-size=1180,820
) else (
    start "" "%URL%"
)
