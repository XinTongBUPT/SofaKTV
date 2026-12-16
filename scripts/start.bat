@echo off
rem Launch SofaKTV: check updates, install/build if changed, open TV page, start server.
rem Pure ASCII only - Chinese Windows cmd reads .bat in OEM codepage.

setlocal enabledelayedexpansion
cd /d "%~dp0.."

where node >nul 2>nul
if errorlevel 1 (
    echo [Error] Node.js not found. Please install Node.js 22+ from https://nodejs.org/
    pause
    exit /b 1
)

for /f %%v in ('node -p "process.versions.node.split('.')[0]"') do set NODE_MAJOR=%%v
if !NODE_MAJOR! LSS 22 (
    echo [Error] Node.js 22+ is required. Current version is too old.
    pause
    exit /b 1
)

set UPDATED_LOCK=0
set UPDATED_WEB=0

if exist .git (
    where git >nul 2>nul
    if not errorlevel 1 (
        for /f %%h in ('git rev-parse HEAD 2^>nul') do set OLD_HEAD=%%h
        echo [Update] Checking GitHub for updates ...
        git pull --ff-only
        if not errorlevel 1 (
            for /f %%h in ('git rev-parse HEAD 2^>nul') do set NEW_HEAD=%%h
            if not "!OLD_HEAD!"=="!NEW_HEAD!" (
                echo [Update] Downloaded latest version.
                git diff --quiet !OLD_HEAD! !NEW_HEAD! -- package-lock.json package.json >nul 2>nul
                if errorlevel 1 set UPDATED_LOCK=1
                git diff --quiet !OLD_HEAD! !NEW_HEAD! -- web/ >nul 2>nul
                if errorlevel 1 set UPDATED_WEB=1
            ) else (
                echo [Update] Already up to date.
            )
        ) else (
            echo [Update] Skipped pull ^(offline or local changes^). Starting anyway ...
        )
    )
)

if not exist node_modules set UPDATED_LOCK=1
if "!UPDATED_LOCK!"=="1" (
    echo [Setup] Installing dependencies ...
    call npm install
)

if not exist web\dist set UPDATED_WEB=1
if not exist web\node_modules set UPDATED_WEB=1
if "!UPDATED_WEB!"=="1" (
    echo [Setup] Building web UI ...
    call npm run build:web
)

for /f %%p in ('node -e "try{const fs=require('fs');const p=fs.existsSync('config.json')?JSON.parse(fs.readFileSync('config.json','utf8')).http_port:8080;console.log(Number.isInteger(p)&&p>0?p:8080)}catch{console.log(8080)}"') do set HTTP_PORT=%%p

if "!HTTP_PORT!"=="80" (
    set TV_URL=http://localhost/tv
) else (
    set TV_URL=http://localhost:!HTTP_PORT!/tv
)

echo.
echo ============================================================
echo   SofaKTV starting at !TV_URL!
echo   Browser will open automatically in 5 seconds.
echo   Close this window to stop the server.
echo ============================================================
echo.

start "" powershell -NoProfile -WindowStyle Hidden -Command "Start-Sleep -Seconds 5; Start-Process '!TV_URL!'"

call npm start
endlocal
