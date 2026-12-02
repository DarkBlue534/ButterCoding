param(
  [string]$ProxyServer = '',
  [int]$ProxyEnable = -1
)
# Read the per-user WinINET proxy and print a single host:port value.
# The launcher uses this to pass the Windows system proxy to the bundled Node,
# because Node/undici does not read WinINET proxy settings by itself.
# ProxyServer/ProxyEnable are optional test hooks; production calls this with no args.
$ErrorActionPreference = 'SilentlyContinue'
if ($ProxyEnable -ge 0) {
  $enabled = ($ProxyEnable -ne 0)
  $raw = [string]$ProxyServer
} else {
  $settings = Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Internet Settings'
  $enabled = ($settings -and $settings.ProxyEnable -eq 1)
  $raw = [string]$settings.ProxyServer
}
if (-not $enabled -or -not $raw) { exit 0 }
$candidates = @()
if ($raw.Contains('=')) {
  foreach ($part in $raw.Split(';')) {
    $m = [regex]::Match($part.Trim(), '^(https|http)=(.+)$', 'IgnoreCase')
    if ($m.Success) {
      $candidates += [pscustomobject]@{ Scheme = $m.Groups[1].Value.ToLowerInvariant(); HostPort = $m.Groups[2].Value.Trim() }
    }
  }
} else {
  $candidates += [pscustomobject]@{ Scheme = 'http'; HostPort = $raw.Trim() }
}
$pick = $candidates | Where-Object { $_.Scheme -eq 'https' } | Select-Object -First 1
if (-not $pick) { $pick = $candidates | Where-Object { $_.Scheme -eq 'http' } | Select-Object -First 1 }
if (-not $pick) { exit 0 }
$hostPort = $pick.HostPort -replace '^[a-z]+://', '' -replace '/+$', ''
if ($hostPort) { Write-Output $hostPort }
