<#
  plex-kontrola-dilu.ps1
  Zkontroluje, jestli maji serialy v Plexu v kazde rade vsechny dily. V Plexu NIC nemeni.

  Co kontroluje:
    - Porovna dily v Plexu se seznamem odvysilanych dilu na TVmaze (api.tvmaze.com,
      zdarma, bez registrace). Serial dohleda podle TheTVDB / IMDb ID, ktere ma Plex
      u serialu ulozene; kdyz ID chybi, zkusi nazev a rok.
      Najde chybejici dily (i na konci rady), cele chybejici rady a dily navic.
    - U serialu, ktere na TVmaze nejsou (nebo s -Offline), aspon mezery v cislovani
      (napr. 1, 2, 4 -> chybi 3). Chybejici dily na konci rady takhle poznat nejde.
    - Vsude: duplicitni dily (stejne cislo dvakrat) a dily bez cisla.
    Specialy (rada 0) a dily, ktere jeste nebyly odvysilany, se nepocitaji.

  Spusteni (v PowerShellu):
    powershell -ExecutionPolicy Bypass -File "C:\Projekty\Plex\plex-kontrola-dilu.ps1"
  Jen jeden serial (staci cast nazvu):
    ... plex-kontrola-dilu.ps1 -Serial "Simpsonovi"
  Jen jedna knihovna:
    ... plex-kontrola-dilu.ps1 -Knihovna "Seriály"
  Bez internetu (jen mezery v cislovani a duplicity):
    ... plex-kontrola-dilu.ps1 -Offline

  Vysledek ve stejne slozce:
    kontrola_dilu.txt  - prehled problemu po serialech
    kontrola_dilu.csv  - tabulka pro Excel, jeden radek = jedna rada
  Stazene seznamy dilu se ukladaji do slozky kontrola_dilu_cache a 7 dni se pouzivaji znovu
  (-CacheDays 0 = stahnout vse znovu). Prvni beh muze trvat nekolik minut, TVmaze povoluje
  jen asi 2 dotazy za sekundu.
#>
param(
  [string]$BaseUrl   = 'http://127.0.0.1:32400',
  [string]$Token     = '',
  [string]$Serial    = '',
  [string]$Knihovna  = '',
  [switch]$Offline,
  [int]$CacheDays    = 7,
  [int]$PageSize     = 500,
  [string]$TvMazeUrl = 'https://api.tvmaze.com'
)

$ErrorActionPreference = 'Stop'
$dir      = $PSScriptRoot
$utf8     = New-Object System.Text.UTF8Encoding($false)
$utf8Bom  = New-Object System.Text.UTF8Encoding($true)
$cacheDir = Join-Path $dir 'kontrola_dilu_cache'
$mapFile  = Join-Path $cacheDir 'mapa.tsv'
$txtFile  = Join-Path $dir 'kontrola_dilu.txt'
$csvFile  = Join-Path $dir 'kontrola_dilu.csv'
$today    = (Get-Date).ToString('yyyy-MM-dd')
$inv      = [System.Globalization.CultureInfo]::InvariantCulture

try { [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12 } catch { }
if ($PSVersionTable.PSVersion.Major -lt 6) { Add-Type -AssemblyName System.Web.Extensions }

# ---------------------------------------------------------------- Plex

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

# ---------------------------------------------------------------- TVmaze

# JSON z TVmaze; ve Windows PowerShellu 5.1 ma ConvertFrom-Json limit velikosti, proto JavaScriptSerializer
function ConvertFrom-JsonSafe([string]$Text) {
  if ($PSVersionTable.PSVersion.Major -ge 6) { return ConvertFrom-Json -InputObject $Text }
  $ser = New-Object System.Web.Script.Serialization.JavaScriptSerializer
  $ser.MaxJsonLength = [int]::MaxValue
  return $ser.DeserializeObject($Text)
}

# GET na TVmaze; vrati text odpovedi, pri 404 $null. Drzi odstup mezi dotazy kvuli limitu TVmaze.
$script:lastTv = [DateTime]::MinValue
function Invoke-TvMaze([string]$Url) {
  for ($try = 1; $try -le 5; $try++) {
    $wait = 550 - ((Get-Date) - $script:lastTv).TotalMilliseconds
    if ($wait -gt 0) { Start-Sleep -Milliseconds ([int]$wait) }
    $script:lastTv = Get-Date
    $wc = New-Object System.Net.WebClient
    $wc.Encoding = [System.Text.Encoding]::UTF8
    $wc.Headers.Add('User-Agent', 'plex-kontrola-dilu (PowerShell)')
    try {
      return $wc.DownloadString($Url)
    } catch {
      $ex = $_.Exception
      while ($ex -and -not ($ex -is [System.Net.WebException])) { $ex = $ex.InnerException }
      if (-not $ex) { throw }
      $code = 0
      if ($ex.Response) { $code = [int]$ex.Response.StatusCode }
      if ($code -eq 404) { return $null }
      # 429 = prilis mnoho dotazu, 5xx a vypadek spojeni = zkusit znovu
      if ($try -ge 5 -or ($code -ne 0 -and $code -ne 429 -and $code -lt 500)) { throw }
      Start-Sleep -Seconds (3 * $try)
    } finally {
      $wc.Dispose()
    }
  }
}

function Get-AgeDays([string]$Date) {
  try { return ((Get-Date) - [datetime]::ParseExact($Date, 'yyyy-MM-dd', $inv)).TotalDays } catch { return 9999 }
}

# mapa.tsv: klic (tvdb:123 / imdb:tt123 / nazev:...|rok) -> TVmaze id (0 = nenalezeno), zpusob, datum
$map = @{}
if (Test-Path $mapFile) {
  foreach ($l in [System.IO.File]::ReadAllLines($mapFile, $utf8)) {
    $p = $l.Split("`t")
    if ($p.Count -ge 4) { $map[$p[0]] = $p }
  }
}
function Save-Map {
  if (-not (Test-Path $cacheDir)) { [void](New-Item -ItemType Directory -Path $cacheDir) }
  $lines = New-Object System.Collections.Generic.List[string]
  foreach ($v in $map.Values) { $lines.Add(($v -join "`t")) }
  [System.IO.File]::WriteAllLines($mapFile, $lines.ToArray(), $utf8)
}

# $null = jeste nezjistovano (nebo davno), 0 = nedavno overeno, ze neexistuje, >0 = TVmaze id
function Find-Cached([string]$CacheKey) {
  if (-not $map.ContainsKey($CacheKey)) { return $null }
  $v = $map[$CacheKey]
  $id = 0
  [void][int]::TryParse($v[1], [ref]$id)
  if ($id -gt 0) { return $id }
  if ((Get-AgeDays $v[3]) -lt $CacheDays) { return 0 }
  return $null
}

# Najde serial na TVmaze: podle TheTVDB, IMDb, nakonec podle nazvu a roku. Vrati @{Id; How} nebo $null.
function Resolve-TvMaze($Sh) {
  $tries = New-Object System.Collections.Generic.List[object]
  $m = [regex]::Match($Sh.Guids, '(?:tvdb://|thetvdb://|tvdb-)(\d+)')
  if ($m.Success) { $tries.Add(@(('tvdb:' + $m.Groups[1].Value), ('/lookup/shows?thetvdb=' + $m.Groups[1].Value), 'TheTVDB')) }
  $m = [regex]::Match($Sh.Guids, '(tt\d{5,})')
  if ($m.Success) { $tries.Add(@(('imdb:' + $m.Groups[1].Value), ('/lookup/shows?imdb=' + $m.Groups[1].Value), 'IMDb')) }

  foreach ($t in $tries) {
    $c = Find-Cached $t[0]
    if ($null -eq $c) {
      $c = 0
      $txt = Invoke-TvMaze ($TvMazeUrl + $t[1])
      if ($txt) {
        $mm = [regex]::Match($txt, '^\s*\{\s*"id"\s*:\s*(\d+)')
        if ($mm.Success) { $c = [int]$mm.Groups[1].Value }
      }
      $map[$t[0]] = @($t[0], [string]$c, $t[2], $today)
    }
    if ($c -gt 0) { return @{ Id = $c; How = $t[2] } }
  }

  if (-not $Sh.Year) { return $null }
  $names = @(@($Sh.OrigTitle, $Sh.Title) | Where-Object { $_ } | Select-Object -Unique)
  foreach ($n in $names) {
    $key = 'nazev:' + $n.ToLowerInvariant() + '|' + $Sh.Year
    $c = Find-Cached $key
    if ($null -eq $c) {
      $c = 0
      $txt = Invoke-TvMaze ($TvMazeUrl + '/search/shows?q=' + [uri]::EscapeDataString($n))
      if ($txt) {
        foreach ($r in @(ConvertFrom-JsonSafe $txt)) {
          $prem = [string]$r.show.premiered
          if ($prem -and $prem.StartsWith([string]$Sh.Year)) { $c = [int]$r.show.id; break }
        }
      }
      $map[$key] = @($key, [string]$c, 'název', $today)
    }
    if ($c -gt 0) { return @{ Id = $c; How = 'název' } }
  }
  return $null
}

# Seznam dilu serialu z TVmaze (bez specialu). Vrati @{ [int]rada = @{ [int]dil = @{Date; Name} } }
function Get-TvMazeEpisodes([int]$Id) {
  if (-not (Test-Path $cacheDir)) { [void](New-Item -ItemType Directory -Path $cacheDir) }
  $f = Join-Path $cacheDir ('ep_{0}.tsv' -f $Id)
  if ((Test-Path $f) -and ((Get-Date) - (Get-Item $f).LastWriteTime).TotalDays -lt $CacheDays) {
    $lines = [System.IO.File]::ReadAllLines($f, $utf8)
  } else {
    $list = New-Object System.Collections.Generic.List[string]
    $txt = Invoke-TvMaze ('{0}/shows/{1}/episodes' -f $TvMazeUrl, $Id)
    if ($txt) {
      foreach ($e in @(ConvertFrom-JsonSafe $txt)) {
        if ($null -eq $e.season -or $null -eq $e.number) { continue }
        $name = ([string]$e.name) -replace "[`t`r`n]", ' '
        $list.Add(("{0}`t{1}`t{2}`t{3}" -f $e.season, $e.number, [string]$e.airdate, $name))
      }
    }
    $lines = $list.ToArray()
    [System.IO.File]::WriteAllLines($f, $lines, $utf8)
  }
  $tv = @{}
  foreach ($l in $lines) {
    $p = $l.Split("`t")
    if ($p.Count -lt 4) { continue }
    $s = [int]$p[0]; $n = [int]$p[1]
    if (-not $tv.ContainsKey($s)) { $tv[$s] = @{} }
    $tv[$s][$n] = [pscustomobject]@{ Date = $p[2]; Name = $p[3] }
  }
  return $tv
}

# Cisla dilu rady, ktere uz byly odvysilany (dil bez data se pocita, kdyz po nem uz neco bezelo)
function Get-Aired($SeasonHash) {
  $aired = New-Object 'System.Collections.Generic.HashSet[int]'
  $maxDated = 0
  foreach ($n in $SeasonHash.Keys) {
    $d = $SeasonHash[$n].Date
    if ($d -and $d -le $today -and $n -gt $maxDated) { $maxDated = $n }
  }
  foreach ($n in $SeasonHash.Keys) {
    $d = $SeasonHash[$n].Date
    if (($d -and $d -le $today) -or (-not $d -and $n -lt $maxDated)) { [void]$aired.Add($n) }
  }
  return ,$aired
}

# ---------------------------------------------------------------- vystup

# 1, 2, 3, 5, 7, 8 -> "1–3, 5, 7–8"
function Format-Ranges($Nums) {
  $n = @(@($Nums) | Where-Object { $null -ne $_ } | ForEach-Object { [int]$_ } | Sort-Object -Unique)
  if ($n.Count -eq 0) { return '' }
  $parts = New-Object System.Collections.Generic.List[string]
  $a = $n[0]; $b = $n[0]
  for ($i = 1; $i -lt $n.Count; $i++) {
    if ($n[$i] -eq $b + 1) { $b = $n[$i]; continue }
    if ($a -eq $b) { $parts.Add([string]$a) } else { $parts.Add(('{0}–{1}' -f $a, $b)) }
    $a = $n[$i]; $b = $n[$i]
  }
  if ($a -eq $b) { $parts.Add([string]$a) } else { $parts.Add(('{0}–{1}' -f $a, $b)) }
  return ($parts -join ', ')
}

# chybejici dily s nazvem a datem z TVmaze
function Format-EpList($Nums, $SeasonHash, [int]$Max = 12) {
  $sorted = @(@($Nums) | ForEach-Object { [int]$_ } | Sort-Object)
  $out = New-Object System.Collections.Generic.List[string]
  foreach ($n in ($sorted | Select-Object -First $Max)) {
    $e = $null
    if ($SeasonHash) { $e = $SeasonHash[$n] }
    if ($e) { $out.Add(('E{0:00} {1} ({2})' -f $n, $e.Name, $e.Date)) } else { $out.Add(('E{0:00}' -f $n)) }
  }
  $s = $out -join '; '
  if ($sorted.Count -gt $Max) { $s += ('; … a dalších {0}' -f ($sorted.Count - $Max)) }
  return $s
}

function New-Row($Sh, $Season, $Status, $InPlex, $OnTv, $Missing, $Extra, $Dups, $Link) {
  return [pscustomobject]@{
    'Knihovna'     = $Sh.Library
    'Seriál'       = $Sh.Title
    'Rok'          = $Sh.Year
    'Řada'         = $Season
    'Stav'         = $Status
    'V Plexu'      = $InPlex
    'Podle TVmaze' = $OnTv
    'Chybí'        = (Format-Ranges $Missing)
    'Navíc'        = (Format-Ranges $Extra)
    'Duplicitní'   = (Format-Ranges $Dups)
    'TVmaze'       = $Link
  }
}

# ---------------------------------------------------------------- nacteni z Plexu

Write-Host 'Načítám seriály a díly z Plexu…'
try {
  $sections = @(([xml](Invoke-Plex '/library/sections')).MediaContainer.SelectNodes('Directory'))
} catch {
  Write-Host ('Nepodařilo se spojit s Plexem na {0}: {1}' -f $BaseUrl, $_.Exception.Message) -ForegroundColor Red
  Write-Host 'Zkontroluj, že Plex Media Server běží a že token je správný (chyba 401 = špatný token).'
  exit 1
}

$shows     = New-Object System.Collections.Generic.List[object]
$epsByShow = @{}   # ratingKey serialu -> @{ [int]rada -> seznam dilu }

foreach ($s in $sections) {
  if ($s.GetAttribute('type') -ne 'show') { continue }
  $sKey = $s.GetAttribute('key'); $sTitle = $s.GetAttribute('title')
  if ($Knihovna -and $sTitle -notlike "*$Knihovna*") { continue }

  $start = 0
  do {
    $path = '/library/sections/{0}/all?type=2&includeGuids=1&X-Plex-Container-Start={1}&X-Plex-Container-Size={2}' -f $sKey, $start, $PageSize
    $page = @(([xml](Invoke-Plex $path)).MediaContainer.SelectNodes('*[@ratingKey]'))
    foreach ($m in $page) {
      $ids = New-Object System.Collections.Generic.List[string]
      $ids.Add($m.GetAttribute('guid'))
      foreach ($g in $m.SelectNodes('Guid')) { $ids.Add($g.GetAttribute('id')) }
      $shows.Add([pscustomobject]@{
        Key       = $m.GetAttribute('ratingKey')
        Library   = $sTitle
        Title     = $m.GetAttribute('title')
        OrigTitle = $m.GetAttribute('originalTitle')
        Year      = $m.GetAttribute('year')
        Guids     = ($ids -join ' ')
      })
    }
    $start += $PageSize
  } while ($page.Count -eq $PageSize)

  $start = 0
  do {
    $path = '/library/sections/{0}/all?type=4&X-Plex-Container-Start={1}&X-Plex-Container-Size={2}' -f $sKey, $start, $PageSize
    $page = @(([xml](Invoke-Plex $path)).MediaContainer.SelectNodes('*[@ratingKey]'))
    foreach ($m in $page) {
      $gk = $m.GetAttribute('grandparentRatingKey')
      $sn = 0
      if (-not [int]::TryParse($m.GetAttribute('parentIndex'), [ref]$sn)) { $sn = -1 }
      $en = 0
      if (-not [int]::TryParse($m.GetAttribute('index'), [ref]$en)) { $en = -1 }
      if (-not $epsByShow.ContainsKey($gk)) { $epsByShow[$gk] = @{} }
      $h = $epsByShow[$gk]
      if (-not $h.ContainsKey($sn)) { $h[$sn] = New-Object System.Collections.Generic.List[object] }
      $h[$sn].Add([pscustomobject]@{ N = $en; Title = $m.GetAttribute('title') })
    }
    $start += $PageSize
    Write-Progress -Activity ("Knihovna '{0}'" -f $sTitle) -Status ('načteno {0} dílů' -f ($start - $PageSize + $page.Count))
  } while ($page.Count -eq $PageSize)
}
Write-Progress -Activity 'Plex' -Completed

$list = @($shows | Where-Object { $epsByShow.ContainsKey($_.Key) })
if ($Serial) { $list = @($list | Where-Object { $_.Title -like "*$Serial*" -or $_.OrigTitle -like "*$Serial*" }) }
$list = @($list | Sort-Object Title, Year)
if ($list.Count -eq 0) { Write-Host 'Žádný seriál ke kontrole.' -ForegroundColor Yellow; exit 0 }
Write-Host ('Kontroluji {0} seriálů{1}…' -f $list.Count, $(if ($Offline) { ' (bez internetu)' } else { ' proti TVmaze' }))

# ---------------------------------------------------------------- kontrola

$rows     = New-Object System.Collections.Generic.List[object]
$out      = New-Object System.Collections.Generic.List[string]
$notFound = New-Object System.Collections.Generic.List[string]
$cnt = @{ Serialy = 0; Ok = 0; Problem = 0; ChybiDilu = 0; ChybiRad = 0; Cislovani = 0; Nenalezeno = 0 }

$i = 0
try {
  foreach ($sh in $list) {
    $i++
    Write-Progress -Activity 'Kontrola dílů' -Status ('{0} ({1}/{2})' -f $sh.Title, $i, $list.Count) -PercentComplete ([int](100 * $i / $list.Count))
    $plex = $epsByShow[$sh.Key]
    $yr = ''
    if ($sh.Year) { $yr = ' ({0})' -f $sh.Year }

    $tvId = 0; $how = ''; $tv = $null
    if (-not $Offline) {
      try {
        $r = Resolve-TvMaze $sh
        if ($r) {
          $tvId = $r.Id; $how = $r.How
          $tv = Get-TvMazeEpisodes $tvId
        }
      } catch {
        Write-Host ('{0}: chyba při dotazu na TVmaze – {1}' -f $sh.Title, $_.Exception.Message) -ForegroundColor Yellow
      }
      if ($i % 25 -eq 0) { Save-Map }
    }
    $useTv = ($null -ne $tv -and $tv.Count -gt 0)
    if (-not $Offline -and -not $useTv) { $notFound.Add($sh.Title + $yr); $cnt['Nenalezeno'] += 1 }
    $link = ''
    if ($tvId -gt 0) { $link = 'https://www.tvmaze.com/shows/' + $tvId }

    $lines    = New-Object System.Collections.Generic.List[string]
    $matched  = 0
    $problem  = $false
    $mismatch = $false

    foreach ($sn in @($plex.Keys | Sort-Object)) {
      if ($sn -eq 0) { continue }   # specialy se nekontroluji
      $eps = $plex[$sn]

      if ($sn -lt 0) {
        $lines.Add(('  Díly bez čísla řady: {0}' -f $eps.Count))
        $rows.Add((New-Row $sh '?' 'Díly bez čísla řady' $eps.Count '' @() @() @() $link))
        $problem = $true
        continue
      }

      $present = New-Object 'System.Collections.Generic.HashSet[int]'
      $dups    = New-Object 'System.Collections.Generic.List[int]'
      $noNum   = 0
      foreach ($e in $eps) {
        if ($e.N -lt 0) { $noNum++ }
        elseif (-not $present.Add([int]$e.N)) { $dups.Add([int]$e.N) }
      }

      $status = ''; $missing = @(); $extra = @(); $onTv = ''
      if ($useTv -and $tv.ContainsKey($sn)) {
        $seasonTv = $tv[$sn]
        $aired    = Get-Aired $seasonTv
        $onTv     = $aired.Count
        $missing  = @($aired | Where-Object { -not $present.Contains($_) })
        $extra    = @($present | Where-Object { -not $seasonTv.ContainsKey($_) })
        if ($present.Count -gt 0 -and (2 * $extra.Count) -gt $present.Count) {
          # vetsina dilu v Plexu na TVmaze v teto rade neni -> jine cislovani, chybejici dily by byly nesmysl
          $status = 'Číslování nesedí'; $mismatch = $true
          $lines.Add(('  Řada {0}: číslování nesedí s TVmaze – v Plexu {1} dílů, {2} z nich TVmaze v této řadě nezná' -f $sn, $present.Count, $extra.Count))
          $missing = @()
        } else {
          $matched++
          if ($missing.Count -gt 0) {
            $status = 'Chybí díly'
            $lines.Add(('  Řada {0}: chybí {1} z {2}: {3}' -f $sn, $missing.Count, $onTv, (Format-EpList $missing $seasonTv)))
            $cnt['ChybiDilu'] += $missing.Count
          }
          if ($extra.Count -gt 0) {
            $lines.Add(('  Řada {0}: navíc oproti TVmaze: {1}' -f $sn, (Format-Ranges $extra)))
            if (-not $status) { $status = 'Díly navíc' }
          }
        }
      } elseif ($useTv) {
        $status = 'Číslování nesedí'; $mismatch = $true
        $lines.Add(('  Řada {0}: na TVmaze taková řada není (v Plexu {1} dílů)' -f $sn, $present.Count))
      } else {
        $max = 0
        foreach ($n in $present) { if ($n -gt $max) { $max = $n } }
        if ($max -ge 1 -and $max -le 500) { $missing = @(1..$max | Where-Object { -not $present.Contains($_) }) }
        if ($missing.Count -gt 0) {
          $status = 'Mezery v číslování'
          $lines.Add(('  Řada {0}: v číslování chybí {1} (v Plexu díly 1–{2})' -f $sn, (Format-Ranges $missing), $max))
          $cnt['ChybiDilu'] += $missing.Count
        }
      }

      if ($dups.Count -gt 0) {
        $lines.Add(('  Řada {0}: duplicitní díly {1}' -f $sn, (Format-Ranges $dups)))
        if (-not $status) { $status = 'Duplicitní díly' }
      }
      if ($noNum -gt 0) {
        $lines.Add(('  Řada {0}: {1} dílů bez čísla' -f $sn, $noNum))
        if (-not $status) { $status = 'Díly bez čísla' }
      }
      if (-not $status) { $status = 'OK' }
      if ($status -ne 'OK' -and $status -ne 'Díly navíc') { $problem = $true }
      $rows.Add((New-Row $sh $sn $status $present.Count $onTv $missing $extra $dups $link))
    }

    if ($useTv -and $matched -gt 0) {
      # rady, ktere na TVmaze jsou a v Plexu chybi uplne
      $whole = New-Object System.Collections.Generic.List[string]
      foreach ($ts in @($tv.Keys | Sort-Object)) {
        if ($ts -le 0 -or $plex.ContainsKey($ts)) { continue }
        $aired = Get-Aired $tv[$ts]
        if ($aired.Count -eq 0) { continue }
        $whole.Add(('{0} ({1} dílů)' -f $ts, $aired.Count))
        $rows.Add((New-Row $sh $ts 'Celá řada chybí' 0 $aired.Count @($aired) @() @() $link))
        $cnt['ChybiRad'] += 1
        $problem = $true
      }
      if ($whole.Count -gt 0) { $lines.Insert(0, ('  Chybí celé řady: ' + ($whole -join ', '))) }
    } elseif ($useTv) {
      $lines.Insert(0, '  Číslování řad se s TVmaze vůbec neshoduje – zkontroluj ručně, případně v Plexu oprav shodu seriálu.')
    }
    if ($mismatch) { $cnt['Cislovani'] += 1 }

    $cnt['Serialy'] += 1
    if ($problem) { $cnt['Problem'] += 1 } else { $cnt['Ok'] += 1 }

    if ($lines.Count -gt 0) {
      $hdr = $sh.Title + $yr
      if ($link) { $hdr += '   ' + $link }
      if ($how -eq 'název') { $hdr += '   [spárováno jen podle názvu – ověř, že jde o správný seriál]' }
      if (-not $Offline -and -not $useTv) { $hdr += '   [na TVmaze nenalezeno – jen kontrola číslování]' }
      $out.Add('')
      $out.Add($hdr)
      foreach ($l in $lines) { $out.Add($l) }
    }
  }
} finally {
  Write-Progress -Activity 'Kontrola dílů' -Completed
  if (-not $Offline -and $map.Count -gt 0) { Save-Map }
}

# ---------------------------------------------------------------- zapis vysledku

$head = New-Object System.Collections.Generic.List[string]
$head.Add(('Kontrola dílů v Plexu – {0}' -f (Get-Date).ToString('d. M. yyyy H:mm')))
$head.Add(('Zkontrolováno seriálů: {0}, v pořádku: {1}, s problémem: {2}' -f $cnt['Serialy'], $cnt['Ok'], $cnt['Problem']))
$head.Add(('Chybějících dílů: {0}, chybějících celých řad: {1}, seriálů s jiným číslováním než TVmaze: {2}' -f $cnt['ChybiDilu'], $cnt['ChybiRad'], $cnt['Cislovani']))
if ($Offline) {
  $head.Add('Kontrola bez internetu: hlásí jen mezery v číslování, duplicity a díly bez čísla. Chybějící díly na konci řady ani celé řady takhle poznat nejde.')
} else {
  $head.Add(('Na TVmaze nenalezeno: {0} seriálů (u nich jen kontrola mezer v číslování, seznam je na konci).' -f $cnt['Nenalezeno']))
  $head.Add('Názvy chybějících dílů jsou z TVmaze (většinou anglicky). Díly, které ještě nebyly odvysílány, se nepočítají.')
  $head.Add('"Navíc" = díl, který TVmaze v dané řadě nezná (často dvojdíl rozdělený na dva, nebo jiné číslování).')
  $head.Add('"Číslování nesedí" = Plex čísluje řady nebo díly jinak než TVmaze (anime, řady podle roků …), to je potřeba projít ručně.')
}
$head.Add('Speciály (řada 0) se nekontrolují.')

if ($out.Count -eq 0) { $out.Add(''); $out.Add('Všechny zkontrolované řady jsou kompletní.') }
if ($notFound.Count -gt 0) {
  $out.Add('')
  $out.Add('Na TVmaze nenalezeno:')
  foreach ($n in $notFound) { $out.Add('  ' + $n) }
}
$all = @($head.ToArray()) + @($out.ToArray())
[System.IO.File]::WriteAllLines($txtFile, [string[]]$all, $utf8Bom)

if ($rows.Count -gt 0) {
  $csv = @($rows | ConvertTo-Csv -NoTypeInformation -Delimiter ';')
  [System.IO.File]::WriteAllLines($csvFile, [string[]]$csv, $utf8Bom)
}

Write-Host ''
Write-Host ('Hotovo: {0} seriálů, v pořádku {1}, s problémem {2}.' -f $cnt['Serialy'], $cnt['Ok'], $cnt['Problem']) -ForegroundColor Green
Write-Host ('  chybějících dílů: {0}, chybějících celých řad: {1}' -f $cnt['ChybiDilu'], $cnt['ChybiRad'])
if (-not $Offline) { Write-Host ('  jiné číslování než TVmaze: {0}, na TVmaze nenalezeno: {1}' -f $cnt['Cislovani'], $cnt['Nenalezeno']) }
Write-Host ('Přehled: {0}' -f $txtFile)
Write-Host ('Tabulka: {0}' -f $csvFile)
