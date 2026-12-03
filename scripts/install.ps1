# dsh-min installer (Windows, no admin).
#
#   powershell -ExecutionPolicy Bypass -File scripts\install.ps1
#
# Copies the payload to %LOCALAPPDATA%\dsh-min, writes a `dsh-min.cmd` shim,
# compiles the optional thin launcher with the in-box csc, and appends the
# install directory to the *user* PATH (never the machine PATH).

param(
  [string]$Prefix = (Join-Path $env:LOCALAPPDATA "dsh-min"),
  [string]$Source = "",
  [switch]$NoPath,
  [switch]$Uninstall
)

$ErrorActionPreference = "Stop"

function Remove-FromUserPath([string]$entry) {
  $current = [Environment]::GetEnvironmentVariable("Path", "User")
  if ($null -eq $current) { return }
  $parts = $current.Split(';') | Where-Object { $_ -ne "" -and $_ -ne $entry }
  [Environment]::SetEnvironmentVariable("Path", ($parts -join ';'), "User")
}

if ($Uninstall) {
  Remove-FromUserPath $Prefix
  if (Test-Path $Prefix) { Remove-Item -Recurse -Force $Prefix }
  Write-Host "dsh-min: removed $Prefix and its user PATH entry"
  exit 0
}

if ($Source -eq "") {
  $candidate = Split-Path -Parent $PSScriptRoot
  if (Test-Path (Join-Path $candidate "bin\dsh-min.mjs")) { $Source = $candidate }
  else { $Source = (Get-Location).Path }
}
if (-not (Test-Path (Join-Path $Source "bin\dsh-min.mjs"))) {
  throw "source does not contain bin/dsh-min.mjs: $Source"
}

$node = Get-Command node -ErrorAction SilentlyContinue
if ($null -eq $node) { throw "Node.js >= 22.19 is required (node not found on PATH)" }
& node -e "const v=process.versions.node.split('.').map(Number);process.exit(v[0]>=22&&(v[0]>22||v[1]>=19)?0:1)"
if ($LASTEXITCODE -ne 0) { throw "Node.js >= 22.19 is required; found $(& node --version)" }

New-Item -ItemType Directory -Force -Path $Prefix | Out-Null
foreach ($item in @("bin", "src")) {
  $target = Join-Path $Prefix $item
  if (Test-Path $target) { Remove-Item -Recurse -Force $target }
  Copy-Item -Recurse -Force (Join-Path $Source $item) $target
}
foreach ($file in @("package.json", "README.md", "LICENSE")) {
  $from = Join-Path $Source $file
  if (Test-Path $from) { Copy-Item -Force $from (Join-Path $Prefix $file) }
}

# Shim: `dsh-min` in any new shell once PATH contains the prefix.
$cmd = Join-Path $Prefix "dsh-min.cmd"
@"
@echo off
node "%~dp0bin\dsh-min.mjs" %*
"@ | Set-Content -Encoding ASCII $cmd

# Optional thin launcher; skipped when csc is unavailable.
$csc = Join-Path $env:WINDIR "Microsoft.NET\Framework64\v4.0.30319\csc.exe"
if (-not (Test-Path $csc)) { $csc = Join-Path $env:WINDIR "Microsoft.NET\Framework\v4.0.30319\csc.exe" }
if ((Test-Path $csc) -and (Test-Path (Join-Path $Source "launcher\DshMinLauncher.cs"))) {
  & $csc /nologo /optimize /target:exe "/out:$(Join-Path $Prefix 'dsh-min.exe')" (Join-Path $Source "launcher\DshMinLauncher.cs") | Out-Null
}

if (-not $NoPath) {
  $current = [Environment]::GetEnvironmentVariable("Path", "User")
  $parts = @()
  if ($null -ne $current) { $parts = $current.Split(';') | Where-Object { $_ -ne "" } }
  if ($parts -notcontains $Prefix) {
    [Environment]::SetEnvironmentVariable("Path", (($parts + $Prefix) -join ';'), "User")
    Write-Host "dsh-min: added $Prefix to the user PATH (open a new terminal to pick it up)"
  }
}

Write-Host "dsh-min: installed to $Prefix"
Write-Host "  run:  dsh-min -p `"hello`"    or    $Prefix\dsh-min.exe"
