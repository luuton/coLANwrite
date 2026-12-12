@echo off
setlocal
cd /d "%~dp0"
rem Pulling changes can leave both node_modules and dist present but outdated.
echo Checking project dependencies...
call npm.cmd ls --depth=0 >nul 2>&1
if errorlevel 1 (
  echo Installing missing or updated dependencies...
  call npm.cmd ci --prefer-offline --no-audit --no-fund
  if errorlevel 1 goto fail
)
echo Rebuilding frontend...
call npm.cmd run build:client
if errorlevel 1 goto fail
if /i "%~1"=="--no-pause" exit /b 0
echo.
echo Done. Hard-refresh the browser ^(Ctrl+Shift+R^).
pause
exit /b 0

:fail
echo [ERROR] Frontend preparation failed. Check the first error above.
if /i not "%~1"=="--no-pause" pause
exit /b 1
