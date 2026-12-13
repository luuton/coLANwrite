@echo off
setlocal
cd /d "%~dp0"

echo ==========================================
echo   coLANwrite backend only
echo ==========================================
echo.

where node >nul 2>&1
if errorlevel 1 (
  echo [ERROR] Node.js not found. Install Node.js 22.6 or newer.
  goto fail
)

if not exist "node_modules" (
  echo Installing dependencies...
  call npm ci --prefer-offline --no-audit --no-fund
  if errorlevel 1 goto fail
)

if not exist "packages\server\certs\cert.pem" (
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

:fail
echo.
echo [ERROR] Backend startup failed. See output above.
pause
exit /b 1
