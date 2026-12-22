# cc-analyzer installer for Windows (PowerShell).
#
#   irm https://cc-analyzer.brnby.com/install.ps1 | iex
#
# Environment overrides:
#   $env:CC_ANALYZER_VERSION      release tag to install (e.g. v0.2.0); default: latest
#   $env:CC_ANALYZER_INSTALL_DIR  install directory; default: %LOCALAPPDATA%\cc-analyzer\bin
$ErrorActionPreference = 'Stop'

$Repo = 'yorch/cc-analyzer'
$Bin = 'cc-analyzer'
$InstallDir = if ($env:CC_ANALYZER_INSTALL_DIR) { $env:CC_ANALYZER_INSTALL_DIR } else { "$env:LOCALAPPDATA\cc-analyzer\bin" }
$Version = if ($env:CC_ANALYZER_VERSION) { $env:CC_ANALYZER_VERSION } else { 'latest' }

# Only an x64 Windows binary is published; it runs on ARM64 via emulation.
$asset = "$Bin-windows-x64.exe"

if ($Version -eq 'latest') {
  $base = "https://github.com/$Repo/releases/latest/download"
} else {
  $base = "https://github.com/$Repo/releases/download/$Version"
}
$url = "$base/$asset"
$sumsUrl = "$base/SHA256SUMS"

Write-Host "cc-analyzer ($Version) . windows/x64"
New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
$target = Join-Path $InstallDir "$Bin.exe"
# Unique per-run temp name so concurrent installs never collide.
$tmp = Join-Path $InstallDir ".cc-analyzer.download.$PID.$(Get-Random).tmp"

try {
  Write-Host "downloading $asset..."
  Invoke-WebRequest -Uri $url -OutFile $tmp -UseBasicParsing

  # Verify checksum. Fails closed, like `cc-analyzer update`: when the manifest
  # cannot be fetched or does not list the asset, nothing is installed. The one
  # exemption is a pinned release older than v0.3.0, the first to publish
  # SHA256SUMS, and only when the server really answers 404.
  $sums = $null
  try {
    $sums = (Invoke-WebRequest -Uri $sumsUrl -UseBasicParsing).Content
  } catch {
    # Windows PowerShell throws WebException, PowerShell 7 HttpResponseException;
    # both carry the response, and neither does when there was no answer at all.
    $status = if ($_.Exception.Response) { [int]$_.Exception.Response.StatusCode } else { 0 }
    if (-not ($status -eq 404 -and $Version -match '^v0\.[012]\.')) {
      throw "could not fetch SHA256SUMS ($($_.Exception.Message)), so the download cannot be verified; nothing was installed. Try again later. ($sumsUrl)"
    }
    Write-Host "$Version predates SHA256SUMS; skipping checksum verification"
  }
  if ($null -ne $sums) {
    # GitHub serves the manifest as application/octet-stream, for which .Content
    # is a byte array rather than a string.
    if ($sums -is [byte[]]) { $sums = [Text.Encoding]::UTF8.GetString($sums) }
    $line = ($sums -split "`n") | Where-Object { $_ -match "^[0-9a-fA-F]{64}\s+\*?$([regex]::Escape($asset))\s*$" } | Select-Object -First 1
    if (-not $line) {
      throw "SHA256SUMS does not list $asset, so the download cannot be verified; nothing was installed"
    }
    $expected = (($line -split '\s+')[0]).ToLower()
    $actual = (Get-FileHash -Algorithm SHA256 -Path $tmp).Hash.ToLower()
    if ($actual -ne $expected) {
      throw "checksum mismatch for $asset (expected $expected, got $actual)"
    }
    Write-Host "checksum verified"
  }

  Move-Item -Force $tmp $target
} finally {
  # Clean the temp file on any failure path (download error, mismatch, move failure).
  if (Test-Path $tmp) { Remove-Item -Force -ErrorAction SilentlyContinue $tmp }
}
Write-Host "installed to $target"

# PATH guidance (per-user; new terminals pick it up)
$userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
if ($userPath -notlike "*$InstallDir*") {
  Write-Host ""
  Write-Host "$InstallDir is not on your PATH. Add it for new terminals with:"
  Write-Host "  [Environment]::SetEnvironmentVariable('Path', `"$InstallDir;`" + [Environment]::GetEnvironmentVariable('Path','User'), 'User')"
}

Write-Host ""
Write-Host "Done. Run '$Bin help', or just '$Bin' for the interactive TUI."
