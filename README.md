# Projekty – záloha

Soukromá záloha projektů ze složky `C:\Projekty`. Každý projekt je ve své složce:

| Složka | Co to je |
|---|---|
| `panely` | Homey aplikace **Nástěnné panely** (cz.severa.panely) – dotykové panely openHASP |
| `arylic-presets` | Homey aplikace **Arylic Plus** (cz.severa.arylicpresets) |
| `byd-homey` | Homey aplikace pro **BYD** |
| `cz.severa.bakalari` | Homey aplikace **Bakaláři** |
| `cz.severa.solareco` | Homey aplikace **SolarEco** |
| `cz.severa.wallbox` | Homey aplikace **Wallbox Pulsar** |
| `Plex` | Překlad popisů v Plexu do češtiny (skripty, překlady, exporty knihovny) |
| `nastroje` | Pomocné skripty (oprava Homey CLI, záloha na GitHub) |

V záloze nejsou `node_modules`, `.homeybuild`, zipy a mezipaměti – dají se kdykoli vytvořit znovu.

## Obnova Homey aplikace

1. Zkopíruj složku projektu do `C:\Projekty\<složka>`.
2. V ní spusť `npm install` (jen tam, kde je `package-lock.json` nebo závislosti v `package.json`).
3. Pak `homey app install`.
