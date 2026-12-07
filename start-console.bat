@echo off
setlocal
cd /d "%~dp0"

set "PORT=3010"
set "URL=http://127.0.0.1:%PORT%"
set "NODE_EXE=node.exe"
if exist "%~dp0runtime\node.exe" set "NODE_EXE=%~dp0runtime\node.exe"
if exist "%~dp0node.exe" set "NODE_EXE=%~dp0node.exe"

set "CURL_EXE=%SystemRoot%\System32\curl.exe"
if not exist "%CURL_EXE%" set "CURL_EXE=curl.exe"
set "PS_EXE=%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe"
if not exist "%PS_EXE%" set "PS_EXE=powershell.exe"

"%CURL_EXE%" --noproxy "*" -fsS --max-time 2 "%URL%/api/health" >nul 2>&1
if errorlevel 1 (
    set "MRS_NODE=%NODE_EXE%"
    set "MRS_PORT=%PORT%"
    set "MRS_WD=%CD%"
    set "MRS_CURL=%CURL_EXE%"
    set "MRS_HEALTH=%URL%/api/health"
    "%PS_EXE%" -NoProfile -Command "Start-Process -FilePath $env:MRS_NODE -ArgumentList 'scripts/webui/server.js','--port',$env:MRS_PORT -WorkingDirectory $env:MRS_WD -WindowStyle Hidden"
    "%PS_EXE%" -NoProfile -Command "for ($i=0; $i -lt 30; $i++) { & $env:MRS_CURL --noproxy '*' -fsS --max-time 1 $env:MRS_HEALTH *> $null; if ($LASTEXITCODE -eq 0) { exit 0 }; Start-Sleep -Milliseconds 250 }; exit 1"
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
