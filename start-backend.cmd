@echo off
setlocal
cd /d "%~dp0"

echo ==========================================
echo   coLANwrite backend only
echo ==========================================
echo.

call "%~dp0ensure-node.cmd"
if errorlevel 2 goto nonpm
if errorlevel 1 goto nonode

if not exist "node_modules" (
  echo Installing dependencies...
  call npm ci --prefer-offline --no-audit --no-fund
  if errorlevel 1 goto fail
)

set "NEEDCERT=0"
if not exist "packages\server\certs\cert.pem" set "NEEDCERT=1"
if not exist "packages\server\certs\key.pem" set "NEEDCERT=1"
if "%NEEDCERT%"=="1" (
  echo Generating TLS certificate...
  call npm run cert
  if errorlevel 1 goto fail
)

if not defined ADMIN_TOKEN (
  echo.
  echo   Admin token for /admin ^(press Enter to auto-generate^):
  set /p "ADMIN_TOKEN=  Token: "
  if defined ADMIN_TOKEN (
    echo   Using custom admin token.
  ) else (
    echo   No token entered; a random token will be printed after startup.
  )
) else (
  echo   Using ADMIN_TOKEN from environment.
)

echo.
echo Starting backend only...
echo.

call node --experimental-strip-types scripts/serve-full.ts --no-static
if errorlevel 1 goto fail
exit /b 0

:nonode
echo [ERROR] Node.js not found. Install Node.js 22.6 or newer.
goto fail

:nonpm
echo [ERROR] Node.js found, but npm is missing. Reinstall Node.js or fix PATH.
goto fail

:fail
echo.
echo [ERROR] Backend startup failed. See output above.
pause
exit /b 1
