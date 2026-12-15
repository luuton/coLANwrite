# Build a Windows portable package: bundled Node runtime + production deps + dist.
# Usage: powershell -ExecutionPolicy Bypass -File scripts\package-portable.ps1
param(
  [string]$OutDir = "release",
  [string]$NodeExe = ""
)
$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

if (-not $NodeExe) {
  $cmd = Get-Command node -ErrorAction SilentlyContinue
  if (-not $cmd) { throw "Node.js not found. Install Node.js 22.6+ first." }
  $NodeExe = $cmd.Source
}
$version = & $NodeExe -p "process.versions.node"
$parts = $version.Split(".")
if ([int]$parts[0] -lt 22 -or ([int]$parts[0] -eq 22 -and [int]$parts[1] -lt 6)) {
  throw "Node.js 22.6+ required, got $version"
}

if (-not (Test-Path "packages/client/dist/index.html")) {
  Write-Host "Frontend dist missing; building..."
  & npm run build:client
  if ($LASTEXITCODE -ne 0) { throw "Frontend build failed" }
}

$arch = if ($env:PROCESSOR_ARCHITECTURE -eq "ARM64") { "arm64" } else { "x64" }
$stageName = "coLANwrite-portable-win-$arch"
$stage = Join-Path (Join-Path $root $OutDir) $stageName
$app = Join-Path $stage "app"
if (Test-Path $stage) { Remove-Item $stage -Recurse -Force }
New-Item -ItemType Directory -Path $app -Force | Out-Null

Write-Host "Copying application sources..."
Copy-Item "package.json","package-lock.json" $app
Copy-Item "LICENSE" $app -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Path (Join-Path $app "packages\shared") -Force | Out-Null
New-Item -ItemType Directory -Path (Join-Path $app "packages\server") -Force | Out-Null
New-Item -ItemType Directory -Path (Join-Path $app "packages\client") -Force | Out-Null
Copy-Item "packages\shared\*" (Join-Path $app "packages\shared") -Recurse
Copy-Item "packages\server\*" (Join-Path $app "packages\server") -Recurse
Remove-Item (Join-Path $app "packages\server\certs") -Recurse -Force -ErrorAction SilentlyContinue
Remove-Item (Join-Path $app "packages\server\data") -Recurse -Force -ErrorAction SilentlyContinue
Copy-Item "packages\client\package.json" (Join-Path $app "packages\client")
Copy-Item "packages\client\dist" (Join-Path $app "packages\client\dist") -Recurse
New-Item -ItemType Directory -Path (Join-Path $app "scripts") -Force | Out-Null
foreach ($name in @("serve-full.ts","serve-p2p.ts","startup-guard.ts","gen-cert.ts")) {
  Copy-Item (Join-Path "scripts" $name) (Join-Path $app "scripts")
}

Write-Host "Installing production dependencies..."
Push-Location $app
try {
  & npm ci --omit=dev --workspace @colanwrite/server --workspace @colanwrite/shared --include-workspace-root --no-audit --no-fund
  if ($LASTEXITCODE -ne 0) { throw "npm ci failed" }
} finally {
  Pop-Location
}

# Node refuses to strip TypeScript inside node_modules, and junctions fail on exFAT/FAT32.
# Precompile the shared package to plain JS and install it as a real directory.
$org = Join-Path $app "node_modules\@colanwrite"
if (Test-Path $org) { Remove-Item $org -Recurse -Force }
$sharedDest = Join-Path $org "shared"
New-Item -ItemType Directory -Path $sharedDest -Force | Out-Null
$sharedPkg = Get-Content (Join-Path $app "packages\shared\package.json") -Raw
$sharedPkg = $sharedPkg -replace '\.ts"', '.js"'
[IO.File]::WriteAllText((Join-Path $sharedDest "package.json"), $sharedPkg, [Text.Encoding]::UTF8)

$sharedTsconfig = @'
{
  "compilerOptions": {
    "target": "ES2022",
    "module": "ESNext",
    "moduleResolution": "Bundler",
    "lib": ["ES2022", "DOM"],
    "strict": true,
    "skipLibCheck": true,
    "noEmit": false,
    "allowImportingTsExtensions": true,
    "rewriteRelativeImportExtensions": true,
    "outDir": "node_modules/@colanwrite/shared/src",
    "rootDir": "packages/shared/src",
    "declaration": false,
    "sourceMap": false,
    "types": ["node"]
  },
  "include": ["packages/shared/src/**/*"]
}
'@
$tsconfigPath = Join-Path $app "tsconfig.shared-portable.json"
[IO.File]::WriteAllText($tsconfigPath, ($sharedTsconfig -replace "`r?`n","`r`n"), [Text.Encoding]::UTF8)
$tsc = Join-Path $root "node_modules/.bin/tsc.cmd"
& $tsc -p $tsconfigPath
if ($LASTEXITCODE -ne 0) { throw "Shared package compilation failed" }
Remove-Item $tsconfigPath -Force

Write-Host "Copying Node runtime..."
Copy-Item $NodeExe (Join-Path $stage "node.exe")

$launcher = @'
@echo off
setlocal
set "ROOT=%~dp0"
set "PATH=%ROOT%;%PATH%"
set "COLANWRITE_DATA_DIR=%ROOT%data"
set "COLANWRITE_CERT_DIR=%ROOT%certs"
if not exist "%ROOT%data" mkdir "%ROOT%data"
if not exist "%ROOT%config" mkdir "%ROOT%config"
if not exist "%ROOT%certs" mkdir "%ROOT%certs"
rem 升级便携版时保留根目录 certs\；若旧版只在上层 app 内有证书，复制过来避免 CA 变化
if not exist "%ROOT%certs\ca.pem" if exist "%ROOT%app\packages\server\certs\ca.pem" copy /y "%ROOT%app\packages\server\certs\*.pem" "%ROOT%certs\" >nul
if not defined PORT if exist "%ROOT%config\port.txt" set /p PORT=<"%ROOT%config\port.txt"
if not defined PORT set "PORT=8443"
if not exist "%ROOT%config\admin-token.txt" (
  "%ROOT%node.exe" -e "const fs=require('fs'),p=require('path'),c=require('crypto');const d=process.argv[1];fs.mkdirSync(d,{recursive:true});fs.writeFileSync(p.join(d,'admin-token.txt'),c.randomBytes(24).toString('hex')+'\n')" "%ROOT%config"
)
set /p ADMIN_TOKEN=<"%ROOT%config\admin-token.txt"
cd /d "%ROOT%app"
set "NEEDCERT=0"
if not exist "%ROOT%certs\cert.pem" set "NEEDCERT=1"
if not exist "%ROOT%certs\key.pem" set "NEEDCERT=1"
if "%NEEDCERT%"=="1" (
  echo Generating TLS certificate...
  "%ROOT%node.exe" --experimental-strip-types scripts\gen-cert.ts
  if errorlevel 1 goto fail
)
if not defined COLANWRITE_NO_BROWSER (
  start "" /b powershell -NoProfile -WindowStyle Hidden -Command "Start-Sleep -Seconds 2; Start-Process 'https://localhost:%PORT%/'"
)
echo.
echo coLANwrite portable
echo Admin token: %ROOT%config\admin-token.txt
echo Local URL:   https://localhost:%PORT%/
echo LAN URL:     see addresses printed below
echo.
"%ROOT%node.exe" --experimental-strip-types scripts\serve-full.ts
goto end

:fail
echo.
echo [ERROR] Startup failed. See output above.
pause
:end
endlocal
'@
[IO.File]::WriteAllText((Join-Path $stage "coLANwrite.cmd"), ($launcher -replace "`r?`n","`r`n"), [Text.Encoding]::ASCII)

$trust = @'
@echo off
setlocal
cd /d "%~dp0"
if not exist "certs\ca.pem" (
  echo Local CA not found. Run coLANwrite.cmd once first.
  pause
  exit /b 1
)
certutil -user -addstore Root "certs\ca.pem"
pause
'@
[IO.File]::WriteAllText((Join-Path $stage "trust-cert.cmd"), ($trust -replace "`r?`n","`r`n"), [Text.Encoding]::ASCII)

$renew = @'
@echo off
setlocal
set "ROOT=%~dp0"
set "PATH=%ROOT%;%PATH%"
set "COLANWRITE_CERT_DIR=%ROOT%certs"
if not exist "%ROOT%certs" mkdir "%ROOT%certs"
cd /d "%ROOT%app"
"%ROOT%node.exe" --experimental-strip-types scripts\gen-cert.ts %*
pause
'@
[IO.File]::WriteAllText((Join-Path $stage "renew-cert.cmd"), ($renew -replace "`r?`n","`r`n"), [Text.Encoding]::ASCII)

$readme = @"
coLANwrite portable (Windows $arch)
====================================

1. Double-click coLANwrite.cmd
2. First run generates a local CA (ca.pem) and a server certificate in certs\
3. Run trust-cert.cmd once to trust the local CA
4. Admin token: config\admin-token.txt
5. Data: data\  (rooms.json / *.ydoc)
6. Change port: create config\port.txt with a number, e.g. 8443
7. IP changed: certificates renew automatically (same CA, no re-trust needed)
8. Optional: renew-cert.cmd forces a server cert reissue;
   renew-cert.cmd --reset-ca resets the local CA (all devices must re-trust)
9. Upgrading: replace app\ only; keep certs\, data\ and config\ so devices
   do not need to trust a new CA

No Node.js or npm installation is required. Node runtime is bundled.
"@
[IO.File]::WriteAllText((Join-Path $stage "README.txt"), $readme, [Text.Encoding]::UTF8)

Write-Host "Creating zip..."
$zip = Join-Path (Join-Path $root $OutDir) ($stageName + ".zip")
if (Test-Path $zip) { Remove-Item $zip -Force }
Compress-Archive -Path (Join-Path $stage "*") -DestinationPath $zip -Force

$size = [math]::Round((Get-Item $zip).Length / 1MB, 1)
Write-Host ""
Write-Host "Portable package: $zip ($size MB)"
Write-Host "Folder: $stage"
