$ErrorActionPreference = "Stop"
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$dest = Join-Path $env:LOCALAPPDATA "coLANwrite\node"
$arch = if ($env:PROCESSOR_ARCHITECTURE -eq "ARM64") { "win-arm64" } else { "win-x64" }

function Get-NodeVersion {
  $indexes = @(
    "https://nodejs.org/dist/index.json",
    "https://npmmirror.com/mirrors/node/index.json"
  )
  foreach ($url in $indexes) {
    try {
      $index = Invoke-RestMethod -Uri $url -UseBasicParsing -TimeoutSec 30
      $entry = $index | Where-Object { $_.version -like "v22.*" -and $_.lts } | Select-Object -First 1
      if ($entry) { return $entry.version }
    } catch {
      Write-Host "Index unavailable: $url"
    }
  }
  throw "Could not find a Node.js 22 LTS release."
}

$version = Get-NodeVersion
$file = "node-$version-$arch.zip"
$sources = @(
  "https://nodejs.org/dist/$version/$file",
  "https://npmmirror.com/mirrors/node/$version/$file"
)

$zip = Join-Path $env:TEMP $file
$downloaded = $false
foreach ($url in $sources) {
  try {
    Write-Host "Downloading $url"
    Invoke-WebRequest -Uri $url -OutFile $zip -UseBasicParsing -TimeoutSec 300
    $downloaded = $true
    break
  } catch {
    Write-Host "Download failed: $url"
  }
}
if (-not $downloaded) { throw "Node.js download failed. Check network access." }

if (Test-Path $dest) { Remove-Item $dest -Recurse -Force }
New-Item -ItemType Directory -Path $dest -Force | Out-Null
Expand-Archive -Path $zip -DestinationPath $dest -Force
Remove-Item $zip -Force -ErrorAction SilentlyContinue

$inner = Get-ChildItem $dest -Directory | Select-Object -First 1
if ($inner) {
  Get-ChildItem $inner.FullName | Move-Item -Destination $dest -Force
  Remove-Item $inner.FullName -Recurse -Force
}

$node = Join-Path $dest "node.exe"
if (-not (Test-Path $node)) { throw "node.exe not found after extraction." }
Write-Host "Installed Node.js $(& $node -v) to $dest"
