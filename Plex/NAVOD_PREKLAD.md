# Překlad popisů v Plexu do češtiny – návod

První kolo proběhlo 27. 11. 2026. Přeloženo 4 431 popisů a zapsáno do souborů preklad_001.json až preklad_061.json.

## Co je ve složce C:\Projekty\Plex

| Soubor | K čemu slouží |
|---|---|
| `plex-export.ps1` | Vytáhne z Plexu všechny filmy, seriály, sezóny a epizody do `plex_export.json`. |
| `plex-import.ps1` | Zapíše do Plexu české popisy ze všech `preklad_*.json` a zamkne je. Už zapsané položky přeskočí podle `plex_import_hotovo.txt`. |
| `plex-kontrola-dilu.ps1` | Zkontroluje, jestli mají seriály v každé řadě všechny díly (porovná s TVmaze). V Plexu nic nemění. Výsledek zapíše do `kontrola_dilu.txt` a `kontrola_dilu.csv`. |
| `preklad_NNN.json` | Hotové překlady. Nemaž je, slouží i jako archiv. |
| `plex_import_hotovo.txt` | Seznam položek (ratingKey), které už import zapsal. |
| `plex_import_chyby.txt` | Chyby posledního importu (vytvoří se, jen když nějaké jsou). |
| `plex_export_puvodni_2026-11-27.json` | Záloha exportu s původními anglickými popisy, pro případné vrácení. |
| `nastroje\plex_preklad.py` | Pomocný skript pro Clauda: roztřídí popisy, vypisuje dávky k překladu a sestaví preklad_NNN.json. |

## Další kolo – postup

1. **Export.** Na serveru spusť:
   ```
   powershell -ExecutionPolicy Bypass -File "C:\Projekty\Plex\plex-export.ps1"
   ```
2. **Překlad.** V Claude (desktopová aplikace, připojená složka `C:\Projekty\Plex`) napiš například:
   > Přečti C:\Projekty\Plex\NAVOD_PREKLAD.md a podle něj přelož nové anglické popisy z plex_export.json.
3. **Import.** Spusť:
   ```
   powershell -ExecutionPolicy Bypass -File "C:\Projekty\Plex\plex-import.ps1"
   ```
   Zkouška nanečisto, která nic nezapíše: přidej `-DryRun`. Na vyzkoušení jen pár položek: přidej `-Limit 20`.

## Vrácení původních anglických popisů

`plex-import.ps1 -Restore` bere původní texty ze souboru `plex_export.json`. Po novém exportu v něm ale už jsou české texty. Pokud chceš vrátit angličtinu:

1. Přejmenuj aktuální `plex_export.json` (například na `plex_export_novy.json`).
2. Přejmenuj `plex_export_puvodni_2026-11-27.json` na `plex_export.json`.
3. Spusť `plex-import.ps1 -Restore`.

Při dalších kolech je dobré si před novým exportem stávající `plex_export.json` zazálohovat (přejmenovat s datem).

---

## Pokyny pro Clauda

### Příprava
1. Do pracovního prostředí si zkopíruj (stage) `plex_export.json`, `plex_import_hotovo.txt` a `nastroje\plex_preklad.py`.
2. Spusť roztřídění:
   ```
   python3 plex_preklad.py --work W classify --export plex_export.json --hotovo plex_import_hotovo.txt
   ```
   Položky z `plex_import_hotovo.txt` se přeskočí. Do fronty jdou popisy rozpoznané jako anglické.
3. `python3 plex_preklad.py --work W others` vypíše nejisté popisy (ani zjevně česky, ani zjevně anglicky). Většinou jsou to jiné jazyky nebo krátké texty. Ty, které jsou anglicky, přidej po jednom ratingKey na řádek do `W/include.txt` a spusť classify znovu.

### Překlad
- Dávky vypisuj příkazem `python3 plex_preklad.py --work W next 80`.
- Překlady piš do `W/tr/bNNN.tsv`, jeden řádek na položku: `KEY|český text`. Zalomení řádku zapiš jako `\n`.
- Číslo NNN navazuje na poslední `preklad_*.json` ve složce `C:\Projekty\Plex`. Po kole z 2. 12. 2026 je další číslo **078**.
- Průběh ukáže `python3 plex_preklad.py --work W stat`.
- Sestav výstup příkazem `python3 plex_preklad.py --work W build --out VYSTUP`. Skript kontroluje neznámé klíče, prázdné texty, duplicity a podezřelé znaky (například omylem vložená azbuka).
- Hotové `preklad_NNN.json` ulož do `C:\Projekty\Plex` a uživateli připomeň, ať spustí `plex-import.ps1`.

### Styl překladu
- Překládat věrně, přirozenou češtinou, bez přidávání informací. Délka zhruba odpovídá originálu.
- Zkomolené nebo zjevně chybné kousky anglického textu (zbytky HTML, cizojazyčné úryvky, ve kterých se plete rod postavy) srovnat podle smyslu.
- Jména a názvy psát tak, jak je používá český dabing nebo české názvy epizod v knihovně. Například:
  - Pokémon: Tým Raketa, sestra Joy, strážnice Jenny
  - SpongeBob: Sépiák, pan Krabs, Křupavý Krab, Kyblík, Zátoka Bikin
  - Želvy Ninja (1987): Trhač, Třísek; seriál z roku 2012: Splinter
  - Naruto: česká transkripce (Kakaši, Džiraija, Cunade, Itači, Šikamaru)
- Japonská jména česky transkribovat (Kódži, Juka). Korejská jména ponechat, jak jsou v originálu.
- U ženských příjmení postav ze západních seriálů používat přechýlení (-ová), u reálných osob podle zvyklosti.

### Co nepřekládat nebo zmírnit
- Popis, který zjevně nepatří k danému titulu (špatná shoda v Plexu), nepřekládat (`#SKIP`) a uživateli doporučit „Opravit shodu“.
- Sexuální podrobnosti týkající se nezletilých nepřekládat doslova. Děj převyprávět neutrálně bez těchto detailů. Popis, který na nich přímo stojí, vynechat (`#SKIP`) a uživateli to říct.
- Na konci uživateli vypsat, co bylo vynecháno a co zmírněno.

### Co bylo vynecháno v prvním kole
- 267097 La Bonne Épouse (2020): špatná shoda.
- 271895 Taboo (2014): obsah.

### Všechny jazyky a chybějící popisy (od 27. 11. 2026)
- Místo `classify` lze použít `nastroje\plex_jazyk.py` (potřebuje `pip install --break-system-packages lingua-language-detector`):
  ```
  python3 plex_jazyk.py --export plex_export.json --work W --hotovo plex_import_hotovo.txt [--fill]
  ```
  Najde popisy v jakémkoli jiném jazyce než češtině (slovenština, angličtina, francouzština …) a s `--fill` i položky bez popisu. Zapíše `W/queue.json`, se kterým dál pracuje `plex_preklad.py` (`stat`, `build`). Krátké texty (pár slov) je dobré zkontrolovat ručně, rozlišení češtiny a slovenštiny u nich není spolehlivé.
- Slovenské „popisy“, které jsou ve skutečnosti divácké recenze, nepřekládat doslova: přeložit jen část s dějem, a pokud žádná není, napsat děj podle skutečného zdroje.
- Chybějící popisy doplňovat jen podle skutečných zdrojů (TheTVDB, Netflix, stránky stanic, Wikipedie, ČSFD), nic nevymýšlet. U epizod bez skutečného názvu a bez data vysílání („Episode 5“) Plex díl nenapároval, takže číslování nemusí sedět se zdrojem – takové díly nedoplňovat.
- Pořadí epizod v Plexu se může lišit od zdroje (např. Stane se něco hrozně špatného), proto párovat podle názvu dílu, ne podle čísla, kde to jde.
- U jednořadých seriálů lze popis řady převzít z popisu seriálu (soubor preklad_074.json).
- U víceřadých seriálů se popis řady píše jako shrnutí popisů jejích epizod (soubory preklad_075.json a preklad_076.json): 1–3 věty, u dějových seriálů hlavní linka řady, u procedurálních a antologických výběr „mimo jiné …“. Řada bez popisů epizod se nedoplňuje.
- Pokud jsou v Plexu dva různé seriály stejného jména (např. Iveta, Podezření, Signál, Ponorka, Zrádci, Želvy Ninja) a epizody obou se v exportu smíchaly, patří řada k seriálu s o jedna nižším ratingKey (řada 307469 → seriál 307468). Popis řady piš jen podle epizod toho seriálu.

### Co bylo vynecháno nebo zmírněno 27. 11. 2026
- Za sklem S1E3 (252625): zmírněna zmínka o sexuálním zneužití nezletilé.
- Medicopter 117: doplněny jen řady 1–3, od 4. řady se číslování v Plexu a na TheTVDB rozchází.
- Domácí videa a nedohledatelné tituly (2 (2009), No More Dead Friends, Rebirth, Babička je OMA) bez popisu.
- Popisy řad (preklad_075–076): vynechány Mrazivá tajemství ř. 3 (260013, epizody bez skutečných popisů), Sex O’Clock ř. 2 (254538, popisy epizod „TBD“) a Zákony vlka ř. 1 a 2 (186314, 248565, popisy epizod jen „.“). Rig 45 ř. 2: popisy epizod v Plexu téměř opakují 1. řadu, popis řady je podle nich. Sex O’Clock ř. 1 a Učitel ř. 1: děj se týká nezletilých, popis řady je bez sexuálních podrobností.
