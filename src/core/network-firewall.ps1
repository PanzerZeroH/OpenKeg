# This helper has one fixed capability: lease a single TCP inbound rule for the live core's room port.
param(
  # ParentPid owns the room listener; ApiPort is the trusted loopback API; RoomPort is the actual TCP room port.
  # RoomId selects one exact owned rule; Token authenticates the temporary lease; Elevated distinguishes this helper's two stages.
  [ValidateRange(1,2147483647)][int]$ParentPid,
  [ValidateRange(1,65535)][int]$ApiPort,
  [ValidateRange(1,65535)][int]$RoomPort,
  [ValidatePattern('^[a-f0-9-]{36}$')][string]$RoomId,
  [ValidatePattern('^[a-f0-9]{64}$')][string]$Token,
  [switch]$Elevated
)
$ErrorActionPreference = 'Stop'
# guid validates exact room UUID; pollMs/requestMs bound native work; these mirror network-policy.mjs.
$guid = [Guid]::ParseExact($RoomId, 'D')
$pollMs = 1000
$requestMs = 3000
# Fixed response capacity (characters) and Windows UAC cancellation error.
$responseCharacters = 8192
$uacCancelled = 1223
if (-not $Elevated) {
  try {
    # helperPath is fixed beside this script, quoted only as a Windows path; all remaining args are numeric/hex.
    $helperPath = '"' + $PSCommandPath + '"'
    # arguments restrict elevation to this script; executable is the system PowerShell, not PATH lookup.
    $arguments = @('-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',$helperPath,'-Elevated','-ParentPid',"$ParentPid",'-ApiPort',"$ApiPort",'-RoomPort',"$RoomPort",'-RoomId',$RoomId,'-Token',$Token)
    $executable = Join-Path $PSHOME 'powershell.exe'
    Start-Process -FilePath $executable -ArgumentList $arguments -Verb RunAs -WindowStyle Hidden | Out-Null
    @{ state = 'launched' } | ConvertTo-Json -Compress
  } catch {
    # failure contains only the OS error classification; raw paths/command lines are never printed.
    $failure = $_.Exception
    while ($null -ne $failure.InnerException) { $failure = $failure.InnerException }
    if ($failure.NativeErrorCode -eq $uacCancelled) { @{ state = 'denied' } | ConvertTo-Json -Compress }
    else { @{ state = 'rejected' } | ConvertTo-Json -Compress }
  }
  exit
}
# baseUri is always loopback; the per-operation secret is an HTTP header, never a URL/query string.
$baseUri = "http://127.0.0.1:$ApiPort"
$ruleName = 'TRPG-' + $guid.ToString('D')
$owned = $false

function Invoke-LeaseRequest {
  # route is one fixed lease/report path; value is a fixed state object, never executable input.
  param([string]$Route, [object]$Value = $null)
  # request is bounded and cannot follow redirects to other machines or use a proxy.
  $request = [Net.HttpWebRequest]::Create($baseUri + $Route)
  $request.Proxy = $null
  $request.AllowAutoRedirect = $false
  $request.Timeout = $requestMs
  $request.ReadWriteTimeout = $requestMs
  $request.Headers.Add('X-TRPG-Request','1')
  $request.Headers.Add('X-TRPG-Lease',$Token)
  if ($null -ne $Value) {
    $request.Method = 'POST'
    $request.Headers.Add('Origin',$baseUri)
    $request.ContentType = 'application/json'
    # bytes encodes only the static report state; stream owns its native write resource.
    $bytes = [Text.Encoding]::UTF8.GetBytes(($Value | ConvertTo-Json -Compress))
    $request.ContentLength = $bytes.Length
    $stream = $request.GetRequestStream()
    try { $stream.Write($bytes,0,$bytes.Length) } finally { $stream.Dispose() }
  }
  # response/reader are released for every heartbeat; only a small trusted-core JSON result is read.
  $response = $request.GetResponse()
  $reader = New-Object IO.StreamReader($response.GetResponseStream())
  try {
    # buffer/count bound even a malformed response from a replaced local service.
    $buffer = New-Object char[] $responseCharacters
    $count = $reader.ReadBlock($buffer, 0, $buffer.Length)
    if ($count -eq 0 -or $count -eq $buffer.Length) { throw 'capacity' }
    return ((-join $buffer[0..($count - 1)]) | ConvertFrom-Json)
  }
  finally { $reader.Dispose(); $response.Dispose() }
}

try {
  # lease must still be authorized after UAC; cancellation/room close prevents late rule creation.
  $lease = Invoke-LeaseRequest '/api/network/lease'
  if ($lease.active -ne $true -or $lease.port -ne $RoomPort -or $lease.roomId -ne $RoomId -or $lease.pid -ne $ParentPid) { exit }
  # parent is the actual native core; program comes from Windows, not browser argv or a supplied file path.
  $parent = Get-Process -Id $ParentPid
  $program = $parent.Path
  $listener = @(Get-NetTCPConnection -State Listen -LocalPort $RoomPort | Where-Object { $_.OwningProcess -eq $ParentPid })
  if ($listener.Count -eq 0 -or [string]::IsNullOrWhiteSpace($program)) { throw 'inactive' }
  if (Get-NetFirewallRule -Name $ruleName -ErrorAction SilentlyContinue) { throw 'conflict' }
  New-NetFirewallRule -Name $ruleName -DisplayName $ruleName -Direction Inbound -Action Allow -Enabled True -Program $program -Protocol TCP -LocalPort $RoomPort -Profile Any -EdgeTraversalPolicy Block -ErrorAction Stop | Out-Null
  $owned = $true
  $lease = Invoke-LeaseRequest '/api/network/lease'
  if ($lease.active -ne $true) { throw 'cancelled' }
  Invoke-LeaseRequest '/api/network/firewall-report' @{ state = 'active' } | Out-Null
  while (-not $parent.HasExited) {
    Start-Sleep -Milliseconds $pollMs
    $lease = Invoke-LeaseRequest '/api/network/lease'
    if ($lease.active -ne $true) { break }
  }
} catch {
  if (-not $owned) { try { Invoke-LeaseRequest '/api/network/firewall-report' @{ state = 'failed' } | Out-Null } catch { } }
} finally {
  if ($owned) {
    try {
      Remove-NetFirewallRule -Name $ruleName -ErrorAction Stop
      try { Invoke-LeaseRequest '/api/network/firewall-report' @{ state = 'removed' } | Out-Null } catch { }
    } catch {
      try { Invoke-LeaseRequest '/api/network/firewall-report' @{ state = 'cleanup_failed' } | Out-Null } catch { }
    }
  }
}
