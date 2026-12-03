# 用系统自带 csc 编译薄启动器；不需要 .NET SDK。
param(
  [string]$Out = "dist\dsh-min.exe",
  [string]$Source = "launcher\DshMinLauncher.cs"
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
$csc = Join-Path $env:WINDIR "Microsoft.NET\Framework64\v4.0.30319\csc.exe"
if (-not (Test-Path $csc)) { $csc = Join-Path $env:WINDIR "Microsoft.NET\Framework\v4.0.30319\csc.exe" }
if (-not (Test-Path $csc)) { throw "csc.exe not found; install .NET Framework 4.x or skip the launcher" }

$outPath = Join-Path $root $Out
$sourcePath = Join-Path $root $Source
$outDir = Split-Path -Parent $outPath
if (-not (Test-Path $outDir)) { New-Item -ItemType Directory -Path $outDir | Out-Null }

& $csc /nologo /optimize /target:exe "/out:$outPath" $sourcePath
if ($LASTEXITCODE -ne 0) { throw "csc failed with exit code $LASTEXITCODE" }
Write-Host "launcher: $outPath"
