<#
  plex-export.ps1
  Vyexportuje popisy (summary) filmu, serialu, sezon a epizod z Plex Media Serveru
  do souboru plex_export.json ve stejne slozce. V Plexu NIC nemeni.

  Spusteni (v PowerShellu):
    powershell -ExecutionPolicy Bypass -File "$HOME\Projekty\plex-preklad\plex-export.ps1"

  Token si skript najde sam v registru (Plex bezi na tomhle PC).
  Token se do exportu neuklada a nikam se neposila - pouziva se jen pro dotazy na 127.0.0.1.
#>
param(
  [string]$BaseUrl  = 'http://127.0.0.1:32400',
  [string]$Token    = '',
  [string]$OutFile  = '',
  [int]$PageSize    = 200
)

$ErrorActionPreference = 'Stop'
if (-not $OutFile) { $OutFile = Join-Path $PSScriptRoot 'plex_export.json' }

function Get-PlexToken {
  if ($Token) { return $Token }
  try {
    $t = (Get-ItemProperty -Path 'HKCU:\Software\Plex, Inc.\Plex Media Server' -Name 'PlexOnlineToken' -ErrorAction Stop).PlexOnlineToken
    if ($t) { return $t }
  } catch { }
  Write-Host 'Token Plexu jsem v registru nenašel.' -ForegroundColor Yellow
  Write-Host 'Najdeš ho v Plex Web: u libovolného filmu  ...  > Získat info > Zobrazit XML; v adrese je X-Plex-Token=...'
  return (Read-Host 'Vlož X-Plex-Token')
}

$script:PlexToken = Get-PlexToken

function Invoke-Plex([string]$Path) {
  $wc = New-Object System.Net.WebClient
  $wc.Encoding = [System.Text.Encoding]::UTF8
  $wc.Headers.Add('X-Plex-Token', $script:PlexToken)
  try { return $wc.DownloadString($BaseUrl.TrimEnd('/') + $Path) }
  finally { $wc.Dispose() }
}

try {
  $sections = @(([xml](Invoke-Plex '/library/sections')).MediaContainer.SelectNodes('Directory'))
} catch {
  Write-Host ('Nepodařilo se spojit s Plexem na {0}: {1}' -f $BaseUrl, $_.Exception.Message) -ForegroundColor Red
  Write-Host 'Zkontroluj, že Plex Media Server běží a že token je správný (chyba 401 = špatný token).'
  exit 1
}

$typeNum = @{ movie = 1; show = 2; season = 3; episode = 4 }
$items = New-Object System.Collections.Generic.List[object]

foreach ($s in $sections) {
  $sKey = $s.GetAttribute('key'); $sType = $s.GetAttribute('type'); $sTitle = $s.GetAttribute('title')
  if     ($sType -eq 'movie') { $kinds = @('movie') }
  elseif ($sType -eq 'show')  { $kinds = @('show', 'season', 'episode') }
  else   { continue }   # hudba, fotky apod. preskocit

  foreach ($k in $kinds) {
    $start = 0
    do {
      $path = '/library/sections/{0}/all?type={1}&X-Plex-Container-Start={2}&X-Plex-Container-Size={3}' -f $sKey, $typeNum[$k], $start, $PageSize
      $x = [xml](Invoke-Plex $path)
      $page = @($x.MediaContainer.SelectNodes('*[@ratingKey]'))

      foreach ($m in $page) {
        $locked = $null -ne $m.SelectSingleNode("Field[@name='summary' and @locked='1']")
        $show = ''; $seasonNo = ''; $epNo = ''
        if ($k -eq 'season')  { $show = $m.GetAttribute('parentTitle');      $seasonNo = $m.GetAttribute('index') }
        if ($k -eq 'episode') { $show = $m.GetAttribute('grandparentTitle'); $seasonNo = $m.GetAttribute('parentIndex'); $epNo = $m.GetAttribute('index') }

        $items.Add([pscustomobject]@{
          ratingKey     = $m.GetAttribute('ratingKey')
          section       = $sKey
          library       = $sTitle
          type          = $k
          title         = $m.GetAttribute('title')
          show          = $show
          season        = $seasonNo
          episode       = $epNo
          year          = $m.GetAttribute('year')
          summaryLocked = $locked
          summary       = $m.GetAttribute('summary')
        })
      }

      $start += $PageSize
      Write-Progress -Activity ("Knihovna '{0}'" -f $sTitle) -Status ('{0}: {1} položek' -f $k, ($start - $PageSize + $page.Count))
    } while ($page.Count -eq $PageSize)
  }
}
Write-Progress -Activity 'Export' -Completed

$json = ConvertTo-Json -InputObject $items.ToArray() -Depth 3
[System.IO.File]::WriteAllText($OutFile, $json, (New-Object System.Text.UTF8Encoding($false)))

$withText = @($items | Where-Object { $_.summary }).Count
Write-Host ''
Write-Host ('Hotovo: {0} položek, z toho {1} s popisem.' -f $items.Count, $withText) -ForegroundColor Green
$items | Group-Object type | ForEach-Object { Write-Host ('  {0}: {1}' -f $_.Name, $_.Count) }
Write-Host ('Soubor: {0}' -f $OutFile)
