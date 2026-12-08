@echo off
cd /d "%~dp0"
echo Rebuilding frontend...
call npm run build:client
if errorlevel 1 (
  echo.
  echo [ERROR] Build failed.
  pause
  exit /b 1
)
echo.
echo Done. Hard-refresh the browser ^(Ctrl+Shift+R^).
pause
