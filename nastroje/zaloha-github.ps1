<#
  Záloha projektů z C:\Projekty do soukromých repozitářů na GitHubu.

  Spuštění (PowerShell):
    powershell -ExecutionPolicy Bypass -File C:\Projekty\nastroje\zaloha-github.ps1

  Poprvé: doinstaluje Git a GitHub CLI (winget), přihlásí tě ke GitHubu v prohlížeči
  a vytvoří soukromé repozitáře. Pak už jen uloží a odešle, co se změnilo.
  Spouštěj ho třeba po každém "homey app install".

  Do GitHubu nejde: node_modules, .homeybuild, *.zip, env.json, *.log, mezipaměť Plexu.
  Před odesláním projde soubory, jestli v nich není heslo nebo token. Když něco najde,
  ten projekt neodešle a vypíše, ve kterém souboru to je.
#>
param([string]$Root = '')

if (-not $Root) { $Root = Split-Path -Parent $PSScriptRoot }
if (-not $Root) { $Root = 'C:\Projekty' }
$ErrorActionPreference = 'Continue'
[Console]::OutputEncoding = [Text.Encoding]::UTF8   # čeština a názvy souborů z gitu a gh
$env:GIT_REDIRECT_STDERR = '2>&1'   # Git píše průběh do stderr; PowerShell by ho barvil jako chybu

# složka -> repozitář na GitHubu
$projects = [ordered]@{
  'panely'             = @{ repo = 'homey-nastenne-panely'; desc = 'Homey aplikace Nástěnné panely (openHASP)' }
  'arylic-presets'     = @{ repo = 'homey-arylic-plus';     desc = 'Homey aplikace Arylic Plus' }
  'byd-homey'          = @{ repo = 'homey-byd';             desc = 'Homey aplikace BYD Vehicle' }
  'cz.severa.bakalari' = @{ repo = 'homey-bakalari';        desc = 'Homey aplikace Bakaláři' }
  'cz.severa.solareco' = @{ repo = 'homey-solareco';        desc = 'Homey aplikace SolarEco' }
  'cz.severa.wallbox'  = @{ repo = 'homey-wallbox';         desc = 'Homey aplikace Wallbox Pulsar' }
  'Plex'               = @{ repo = 'plex-preklad';          desc = 'Překlad popisů v Plexu do češtiny' }
  'nastroje'           = @{ repo = 'projekty-nastroje';     desc = 'Pomocné skripty: oprava Homey CLI, záloha na GitHub' }
}
$ignore = @('node_modules/', '.homeybuild/', '*.zip', 'env.json', '*.log', '.DS_Store')
$extraIgnore = @{ 'Plex' = @('kontrola_dilu_cache/', '__pycache__/') }
$secretPatterns = @(
  'X-Plex-Token=[A-Za-z0-9_-]{10,}',
  'PlexOnlineToken"?\s*[:=]\s*"?[A-Za-z0-9_-]{10,}',
  '"password"\s*:\s*"[^"]{3,}"',
  'gh[pousr]_[A-Za-z0-9]{20,}',
  '-----BEGIN [A-Z ]*PRIVATE KEY-----'
)

function Update-Path {
  $env:Path = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User')
}

function Need([string]$cmd, [string]$wingetId, [string]$name) {
  if (Get-Command $cmd -ErrorAction SilentlyContinue) { return }
  if (-not (Get-Command winget -ErrorAction SilentlyContinue)) {
    throw "Chybí $name a winget. Nainstaluj $name ručně a spusť skript znovu."
  }
  Write-Host "Instaluji $name ..." -ForegroundColor Yellow
  winget install --id $wingetId -e --source winget --accept-source-agreements --accept-package-agreements
  Update-Path
  if (-not (Get-Command $cmd -ErrorAction SilentlyContinue)) {
    throw "$name se nepodařilo nainstalovat. Zavři PowerShell, otevři nový a spusť skript znovu."
  }
}

function Unstage-All {
  git rev-parse --verify -q HEAD *> $null
  if ($LASTEXITCODE -eq 0) { git reset -q } else { git rm -r -q --cached . *> $null }
}

try {
  Need 'git' 'Git.Git' 'Git'
  Need 'gh' 'GitHub.cli' 'GitHub CLI'

  gh auth status *> $null
  if ($LASTEXITCODE -ne 0) {
    Write-Host ''
    Write-Host 'Přihlášení ke GitHubu: otevře se prohlížeč, zadej do něj kód, který se tu ukáže.' -ForegroundColor Cyan
    gh auth login --hostname github.com --git-protocol https --web
    if ($LASTEXITCODE -ne 0) { throw 'Přihlášení ke GitHubu se nepovedlo.' }
  }
  gh auth setup-git *> $null

  $login = (gh api user --jq .login).Trim()
  if (-not $login) { throw 'Nepodařilo se zjistit tvůj účet na GitHubu.' }
  if (-not (git config --global user.name)) {
    $name = (gh api user --jq .name)
    if (-not $name) { $name = $login }
    $id = (gh api user --jq .id).Trim()
    git config --global user.name "$name"
    git config --global user.email "$id+$login@users.noreply.github.com"   # skrytý e-mail GitHubu
  }
} catch {
  Write-Host $_.Exception.Message -ForegroundColor Red
  exit 1
}

$stamp = Get-Date -Format 'yyyy-MM-dd HH:mm'
$utf8 = New-Object System.Text.UTF8Encoding($false)
$results = @()

foreach ($dir in $projects.Keys) {
  $repo = $projects[$dir].repo
  $desc = $projects[$dir].desc
  $path = Join-Path $Root $dir
  if (-not (Test-Path $path)) { $results += "$dir : složka neexistuje, přeskočeno"; continue }
  Write-Host "`n== $dir" -ForegroundColor Cyan
  Push-Location $path
  try {
    if (-not (Test-Path '.git')) {
      git init -q
      git symbolic-ref HEAD refs/heads/main
    }
    git config core.autocrlf false   # ukládat soubory přesně tak, jak jsou
    git config core.quotepath off

    # .gitignore: doplnit, co chybí
    $gi = Join-Path $path '.gitignore'
    $have = @()
    if (Test-Path $gi) { $have = @(Get-Content $gi | ForEach-Object { $_.Trim() }) }
    $want = @($ignore)
    if ($extraIgnore.Contains($dir)) { $want += $extraIgnore[$dir] }
    $add = @($want | Where-Object { ($have -notcontains $_) -and ($have -notcontains ('/' + $_)) })
    if ($add.Count) {
      $text = ''
      if (Test-Path $gi) {
        $old = [IO.File]::ReadAllText($gi)
        if ($old.Length -and -not $old.EndsWith("`n")) { $text = "`n" }
      }
      $text += ($add -join "`n") + "`n"
      [IO.File]::AppendAllText($gi, $text, $utf8)
    }

    git add -A
    # kontrola hesel a tokenů v tom, co se má odeslat
    $hits = @()
    foreach ($f in @(git diff --cached --name-only --diff-filter=AM)) {
      $full = Join-Path $path $f
      if (-not (Test-Path -LiteralPath $full)) { continue }
      if ((Get-Item -LiteralPath $full).Length -gt 30MB) { continue }
      foreach ($pat in $secretPatterns) {
        if (Select-String -LiteralPath $full -Pattern $pat -Quiet) { $hits += $f; break }
      }
    }
    if ($hits.Count) {
      Unstage-All
      $results += "$dir : NEODESLÁNO, možná heslo nebo token v: $($hits -join ', ')"
      continue
    }

    git diff --cached --quiet
    if ($LASTEXITCODE -ne 0) {
      git commit -q -m "Zaloha $stamp"
      if ($LASTEXITCODE -ne 0) { throw 'uložení změn (commit) selhalo' }
    }
    git rev-parse --verify -q HEAD *> $null
    if ($LASTEXITCODE -ne 0) { $results += "$dir : prázdná složka, přeskočeno"; continue }

    git remote get-url origin *> $null
    if ($LASTEXITCODE -ne 0) {
      gh repo view "$login/$repo" *> $null
      if ($LASTEXITCODE -eq 0) {
        git remote add origin "https://github.com/$login/$repo.git"
      } else {
        gh repo create $repo --private --description $desc --source . --remote origin
        if ($LASTEXITCODE -ne 0) { throw "repozitář $repo se nepodařilo vytvořit" }
      }
    }
    git push -q -u origin main
    if ($LASTEXITCODE -ne 0) { throw 'odeslání (git push) selhalo' }
    $results += "$dir : OK -> https://github.com/$login/$repo (soukromý)"
  } catch {
    $results += "$dir : CHYBA - $($_.Exception.Message)"
  } finally {
    Pop-Location
  }
}

Write-Host "`n==== Výsledek ($stamp)" -ForegroundColor Green
$results | ForEach-Object {
  if ($_ -match 'CHYBA|NEODESLÁNO') { Write-Host $_ -ForegroundColor Red } else { Write-Host $_ }
}
