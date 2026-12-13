# Build Android debug APK with a hard timeout and post-build Java cleanup.
# Usage: powershell -ExecutionPolicy Bypass -File scripts\build-android.ps1
param(
  [int]$TimeoutSec = 600,
  [string]$Task = "assembleDebug"
)
$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
$android = Join-Path $root "android"

$jdk = $env:JAVA_HOME
if (-not $jdk -or -not (Test-Path (Join-Path $jdk "bin\java.exe"))) {
  $candidates = Get-ChildItem "D:\android-toolchain" -Directory -Filter "jdk-21*" -ErrorAction SilentlyContinue
  if ($candidates) { $jdk = $candidates[0].FullName }
}
if (-not $jdk -or -not (Test-Path (Join-Path $jdk "bin\java.exe"))) {
  throw "JDK 21 not found. Set JAVA_HOME or install to D:\android-toolchain."
}

$sdk = $env:ANDROID_SDK_ROOT
if (-not $sdk) { $sdk = "D:\android-toolchain\android-sdk" }
if (-not (Test-Path $sdk)) { throw "Android SDK not found: $sdk" }

$env:JAVA_HOME = $jdk
$env:ANDROID_SDK_ROOT = $sdk
$env:PATH = (Join-Path $jdk "bin") + ";" + $env:PATH

$log = Join-Path $android "build-debug.log"
$err = Join-Path $android "build-debug.err.log"
if (Test-Path $log) { Remove-Item $log -Force }
if (Test-Path $err) { Remove-Item $err -Force }

Write-Host "Building $Task with timeout ${TimeoutSec}s..."
$proc = Start-Process -FilePath (Join-Path $android "gradlew.bat") `
  -ArgumentList $Task, "--no-daemon", "--console=plain" `
  -WorkingDirectory $android -NoNewWindow -PassThru `
  -RedirectStandardOutput $log -RedirectStandardError $err

$exited = $proc.WaitForExit($TimeoutSec * 1000)
if (-not $exited) {
  Write-Host "Timeout after ${TimeoutSec}s; killing process tree..."
  & taskkill /PID $proc.Id /T /F | Out-Null
  $code = 124
} else {
  $code = $proc.ExitCode
}

# Never leave Gradle daemons behind.
Get-CimInstance Win32_Process | Where-Object {
  $_.Name -eq "java.exe" -and $_.CommandLine -match "GradleDaemon|coLANwrite\android"
} | ForEach-Object {
  Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue
}

if (Test-Path $err) { Get-Content $err | Add-Content $log }

$apk = Join-Path $android "app\build\outputs\apk\debug\app-debug.apk"
if ($code -eq 0 -and (Test-Path $apk)) {
  $size = [math]::Round((Get-Item $apk).Length / 1MB, 1)
  Write-Host "APK: $apk ($size MB)"
  exit 0
}

Write-Host "Build failed (exit $code). Last log lines:"
Get-Content $log -Tail 30
exit $code
