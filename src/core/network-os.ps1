# Only fixed OS/UPnP operations are accepted. No remote strings are evaluated as PowerShell.
param(
  # Operation selects one fixed native capability; Port/Address are the actual room listener and LAN address.
  # RoomId is the ownership UUID, never an executable command or user label.
  [ValidateSet('interfaces','map','remove')][string]$Operation,
  [ValidateRange(0,65535)][int]$Port = 0,
  [string]$Address = '',
  [string]$RoomId = ''
)
$ErrorActionPreference = 'Stop'
# Native output is bounded again by the Node parent. No host names, credentials or raw exceptions are logged.
$result = @{ state = 'unavailable' }
# Fixed bounds: inventory interfaces, existing router mappings, route penalty and JSON nesting.
$maximumInterfaces = 32
$maximumMappings = 256
$noGatewayPenalty = 1000000
$jsonDepth = 4
$maximumPortAttempts = 3 # One original and at most two alternate external ports, bounded within one helper deadline.
$minimumAlternatePort = 1024 # Never choose an alternate well-known service port.
$maximumPort = 65535 # TCP port field limit.
try {
  if ($Operation -eq 'interfaces') {
    # configurations is the bounded OS interface inventory; rows only contain endpoint/routing data.
    $configurations = @(Get-NetIPConfiguration -All)
    $rows = @()
    foreach ($configuration in $configurations | Select-Object -First $maximumInterfaces) {
      # configuration represents one adapter; metric ranks its default route without external probing.
      # family chooses its own metric/default route; an IPv6 gateway does not make IPv4 routable.
      foreach ($family in @('IPv4','IPv6')) {
        $metric = [int]$configuration."Net${family}Interface".InterfaceMetric # Per-family preference.
        $gateway = [string]($configuration."${family}DefaultGateway".NextHop | Select-Object -First 1) # Local OS routing metadata only.
        if (-not $gateway) { $metric += $noGatewayPenalty }
        foreach ($addressEntry in @($configuration."${family}Address")) {
          # addressEntry is one address on this family/interface.
          if ($null -ne $addressEntry) {
            $rows += @{ address = [string]$addressEntry.IPAddress; metric = $metric; gateway = $gateway }
          }
        }
      }
    }
    $result = @{ state = 'ready'; interfaces = @($rows | Select-Object -First $maximumInterfaces) }
  } else {
    # roomGuid authenticates ownership labels; parsedAddress prevents shell/COM address injection.
    $roomGuid = [Guid]::ParseExact($RoomId, 'D')
    $parsedAddress = [Net.IPAddress]::Parse($Address)
    if ($Port -lt 1 -or $parsedAddress.AddressFamily -ne [Net.Sockets.AddressFamily]::InterNetwork) { throw 'invalid' }
    # collection is the Windows-discovered local UPnP IGD mapping collection, never a supplied URL.
    $nat = New-Object -ComObject HNetCfg.NATUPnP
    $collection = $nat.StaticPortMappingCollection
    if ($null -ne $collection) {
      # label is an unguessable per-room ownership marker; existing mappings are never deliberately replaced.
      $label = 'TRPG-' + $roomGuid.ToString('D')
      $entries = @() # Bounded inventory used to preserve every observed existing mapping.
      # examined counts entries; entry is an untrusted router record. Failed queries never mean an unused port.
      $examined = 0
      foreach ($entry in $collection) {
        $examined++
        if ($examined -gt $maximumMappings) { throw 'capacity' }
        $entries += $entry
      }
      $ports = @($Port) # Deterministic attempted ports also allow cleanup after a lost Add response.
      for ($offset = 1; $offset -lt $maximumPortAttempts; $offset++) {
        # offset advances within the nonprivileged port range and wraps at 65535.
        $ports += $minimumAlternatePort + (($Port - $minimumAlternatePort + $offset) % ($maximumPort - $minimumAlternatePort + 1))
      }
      if ($Operation -eq 'map') {
        $result = @{ state = 'conflict' }
        foreach ($externalPort in $ports) {
          # externalPort is one bounded candidate; never overwrite an observed mapping.
          $existing = @($entries | Where-Object { $_.ExternalPort -eq $externalPort -and $_.Protocol -eq 'TCP' }) # Conflicting records, including other rooms.
          if ($existing.Count -gt 0) { continue }
          $mapping = $collection.Add($externalPort, 'TCP', $Port, $Address, $true, $label) # Stop on rejection/uncertainty; no blind duplicate Add.
          $result = @{ state = 'mapped'; address = [string]$mapping.ExternalIPAddress; port = $externalPort }
          break
        }
      } else {
        $result = @{ state = 'not_owned' }
        foreach ($entry in $entries) {
          # Only this exact room/internal destination may be removed, including a timed-out alternate Add.
          if ($entry.Protocol -eq 'TCP' -and $entry.ExternalPort -in $ports -and $entry.Description -eq $label -and $entry.InternalClient -eq $Address -and $entry.InternalPort -eq $Port) {
            $collection.Remove($entry.ExternalPort, 'TCP')
            $result = @{ state = 'removed' }
          }
        }
        if ($entries.Count -eq 0) { $result = @{ state = 'removed' } }
      }
    }
  }
} catch { $result = @{ state = 'rejected' } }
$result | ConvertTo-Json -Compress -Depth $jsonDepth
