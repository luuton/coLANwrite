@echo off
setlocal
cd /d "%~dp0"

call "%~dp0ensure-node.cmd"
if errorlevel 2 goto nonpm
if errorlevel 1 goto nonode

rem Pulling changes can leave both node_modules and dist present but outdated.
echo Checking project dependencies...
call npm ls --depth=0 >nul 2>&1
if errorlevel 1 (
  echo Installing missing or updated dependencies...
  call npm ci --prefer-offline --no-audit --no-fund
  if errorlevel 1 goto fail
)
echo Rebuilding frontend...
call npm run build:client
if errorlevel 1 goto fail
if /i "%~1"=="--no-pause" exit /b 0
echo.
echo Done. Hard-refresh the browser ^(Ctrl+Shift+R^).
pause
exit /b 0

:nonode
echo [ERROR] Node.js not found.
echo   Install Node.js 22 LTS from https://nodejs.org/ then reopen this window.
goto fail

:nonpm
echo [ERROR] Node.js found, but npm is missing.
echo   Reinstall Node.js 22 LTS (npm is included), or fix PATH.
goto fail

:fail
echo [ERROR] Frontend preparation failed. Check the first error above.
if /i not "%~1"=="--no-pause" pause
exit /b 1
