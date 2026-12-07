# Pomocné skripty pro C:\Projekty

- **zaloha-github.ps1** – uloží všechny projekty z C:\Projekty do soukromých repozitářů na GitHubu
  (poprvé doinstaluje Git a GitHub CLI a přihlásí tě v prohlížeči). Spouštěj po každé větší změně:

      powershell -ExecutionPolicy Bypass -File C:\Projekty\nastroje\zaloha-github.ps1

- **fix-homey-cli.js** – oprava chyby „Missing File“ při `homey app install` (Homey CLI 4.4–4.6.x).
  Po každém `npm install -g homey` spusť znovu: `node fix-homey-cli.js` (vrácení: `--undo`).

## Obnova po ztrátě disku

    gh repo clone homey-nastenne-panely C:\Projekty\panely
    cd C:\Projekty\panely
    npm install          (jen u aplikací, které mají package-lock.json / závislosti)
    homey app install

Repozitáře: homey-nastenne-panely, homey-arylic-plus, homey-byd, homey-bakalari, homey-solareco,
homey-wallbox, plex-preklad, projekty-nastroje.
