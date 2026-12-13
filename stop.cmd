@echo off
cd /d "%~dp0"
call "%~dp0ensure-node.cmd" --no-install
if errorlevel 2 (
  echo [ERROR] Node.js found, but npm is missing.
  goto end
)
if errorlevel 1 (
  echo [ERROR] Node.js not found.
  goto end
)
echo Stopping coLANwrite...
call npm run stop
echo.
:end
pause
