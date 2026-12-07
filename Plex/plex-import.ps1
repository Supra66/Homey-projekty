<#
  plex-import.ps1
  Zapise ceske popisy ze souboru preklad_*.json (ve stejne slozce) do Plexu a popis zamkne,
  aby ho Plex pri obnove metadat neprepsal zpet do anglictiny.
  Uz zapsane polozky si pamatuje v plex_import_hotovo.txt, takze jde spoustet opakovane
  po kazde nove davce prekladu - zapise jen to, co jeste nezapsal.

  Zkouska nanecisto (nic nezapise):
    powershell -ExecutionPolicy Bypass -File "$HOME\Projekty\plex-preklad\plex-import.ps1" -DryRun
  Ostry zapis:
    powershell -ExecutionPolicy Bypass -File "$HOME\Projekty\plex-preklad\plex-import.ps1"
  Jen prvnich 20 polozek (na vyzkouseni):
    ... plex-import.ps1 -Limit 20
  Vraceni puvodnich (anglickych) popisu z plex_export.json:
    ... plex-import.ps1 -Restore
    (pak smaz plex_import_hotovo.txt, pokud bys chtel preklady zapsat znovu)
#>
param(
  [string]$BaseUrl = 'http://127.0.0.1:32400',
  [string]$Token   = '',
  [switch]$DryRun,
  [switch]$Restore,
  [int]$Limit      = 0
)

$ErrorActionPreference = 'Stop'
$dir        = $PSScriptRoot
$utf8       = New-Object System.Text.UTF8Encoding($false)
$exportFile = Join-Path $dir 'plex_export.json'
$doneFile   = Join-Path $dir $(if ($Restore) { 'plex_restore_hotovo.txt' } else { 'plex_import_hotovo.txt' })
$errFile    = Join-Path $dir 'plex_import_chyby.txt'
$typeNum    = @{ movie = 1; show = 2; season = 3; episode = 4 }

function Get-PlexToken {
  if ($Token) { return $Token }
  try {
    $t = (Get-ItemProperty -Path 'HKCU:\Software\Plex, Inc.\Plex Media Server' -Name 'PlexOnlineToken' -ErrorAction Stop).PlexOnlineToken
    if ($t) { return $t }
  } catch { }
  Write-Host 'Token Plexu jsem v registru nenašel.' -ForegroundColor Yellow
  return (Read-Host 'Vlož X-Plex-Token')
}

function Send-Plex([string]$Path) {
  $wc = New-Object System.Net.WebClient
  $wc.Encoding = [System.Text.Encoding]::UTF8
  $wc.Headers.Add('X-Plex-Token', $script:PlexToken)
  try { return $wc.UploadString($BaseUrl.TrimEnd('/') + $Path, 'PUT', '') }
  finally { $wc.Dispose() }
}

# --- nacteni prekladu ---
$files = @(Get-ChildItem -Path $dir -Filter 'preklad_*.json' | Sort-Object Name)
if ($files.Count -eq 0) { Write-Host 'Ve složce nejsou žádné soubory preklad_*.json.' -ForegroundColor Yellow; exit 1 }
$tr = New-Object System.Collections.Generic.List[object]
foreach ($f in $files) {
  # pozor: v PowerShellu 5.1 nesmi byt ConvertFrom-Json v rourze, jinak vrati cele pole jako jednu polozku
  $arr = ConvertFrom-Json -InputObject ([System.IO.File]::ReadAllText($f.FullName, $utf8))
  foreach ($x in $arr) { $tr.Add($x) }
}

# --- puvodni popisy pro -Restore ---
$orig = @{}
if ($Restore) {
  if (-not (Test-Path $exportFile)) { Write-Host 'Chybí plex_export.json s původními popisy.' -ForegroundColor Red; exit 1 }
  $arr = ConvertFrom-Json -InputObject ([System.IO.File]::ReadAllText($exportFile, $utf8))
  foreach ($o in $arr) { $orig[[string]$o.ratingKey] = $o }
}

# --- uz hotove polozky ---
$done = New-Object 'System.Collections.Generic.HashSet[string]'
if (Test-Path $doneFile) { foreach ($l in [System.IO.File]::ReadAllLines($doneFile)) { if ($l.Trim()) { [void]$done.Add($l.Trim()) } } }

$todo = @($tr | Where-Object { -not $done.Contains([string]$_.ratingKey) })
if ($Limit -gt 0) { $todo = @($todo | Select-Object -First $Limit) }

Write-Host ('Souborů s překlady: {0}, položek celkem: {1}, už zapsáno: {2}, teď na řadě: {3}' -f $files.Count, $tr.Count, $done.Count, $todo.Count)

if ($DryRun) {
  Write-Host 'ZKOUŠKA NANEČISTO - do Plexu se nic nezapisuje. Ukázka:' -ForegroundColor Cyan
  foreach ($t in @($todo | Select-Object -First 5)) {
    $txt = [string]$t.summary
    if ($Restore -and $orig.ContainsKey([string]$t.ratingKey)) { $txt = [string]$orig[[string]$t.ratingKey].summary }
    if ($txt.Length -gt 160) { $txt = $txt.Substring(0, 160) + '…' }
    Write-Host ('  [{0}] {1}' -f $t.type, $t.title) -ForegroundColor White
    Write-Host ('      {0}' -f $txt)
  }
  exit 0
}

$script:PlexToken = Get-PlexToken
if (Test-Path $errFile) { Remove-Item $errFile }
$ok = 0; $fail = 0; $i = 0
foreach ($t in $todo) {
  $i++
  $key = [string]$t.ratingKey
  if ($Restore) {
    if (-not $orig.ContainsKey($key)) { continue }
    $text = [string]$orig[$key].summary
    $lock = $(if ($orig[$key].summaryLocked) { 1 } else { 0 })
  } else {
    $text = [string]$t.summary
    $lock = 1
  }
  $path = '/library/sections/{0}/all?type={1}&id={2}&summary.value={3}&summary.locked={4}' -f `
          $t.section, $typeNum[[string]$t.type], $key, [Uri]::EscapeDataString($text), $lock
  try {
    Send-Plex $path | Out-Null
    [System.IO.File]::AppendAllText($doneFile, $key + "`r`n", $utf8)
    $ok++
  } catch {
    $fail++
    [System.IO.File]::AppendAllText($errFile, ("{0}`t{1}`t{2}`t{3}" -f (Get-Date -Format s), $key, $t.title, $_.Exception.Message) + "`r`n", $utf8)
  }
  if ($i % 25 -eq 0 -or $i -eq $todo.Count) {
    Write-Progress -Activity $(if ($Restore) { 'Vracím původní popisy' } else { 'Zapisuji české popisy' }) `
                   -Status ('{0} / {1}' -f $i, $todo.Count) -PercentComplete ([int](100 * $i / [Math]::Max(1, $todo.Count)))
  }
}
Write-Progress -Activity 'Import' -Completed
Write-Host ('Hotovo: zapsáno {0}, chyb {1}.' -f $ok, $fail) -ForegroundColor Green
if ($fail -gt 0) { Write-Host ('Chyby jsou v {0}' -f $errFile) -ForegroundColor Yellow }
