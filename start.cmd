@echo off
setlocal

cd /d "%~dp0"

echo ==========================================
echo   coLANwrite launcher
echo ==========================================
echo.

if not exist "node_modules" (
  echo [1/4] Installing dependencies...
  call npm install
  if errorlevel 1 goto fail
) else (
  echo [1/4] Dependencies OK
)

if not exist "packages\server\certs\cert.pem" (
  echo [2/4] Generating TLS certificate...
  call npm run cert
  if errorlevel 1 goto fail
  echo.
  echo   To remove the browser warning, run once:
  echo   certutil -user -addstore Root "packages\server\certs\cert.pem"
) else (
  echo [2/4] Certificate OK
)

if not exist "packages\client\dist\index.html" (
  echo [3/4] Building frontend...
  call npm run build:client
  if errorlevel 1 goto fail
) else (
  echo [3/4] Frontend already built
)

echo [4/4] Freeing port and starting...
call npm run stop >nul 2>&1

echo.
if /i "%~1"=="p2p" (
  echo   Mode: A - P2P ^(signaling only, server can retire^)
  call npm run dev:p2p
) else (
  echo   Mode: B - Full server ^(recommended^)
  call npm run dev:full
)

goto end

:fail
echo.
echo [ERROR] Startup failed. See output above.
pause
exit /b 1

:end
endlocal
