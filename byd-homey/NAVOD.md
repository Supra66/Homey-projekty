# BYD pro Homey – návod k instalaci (verze 1.1.9)

Neoficiální aplikace, která připojí BYD (testováno proti protokolu pro Sealion 7, EU) k Homey Pro
přes cloud BYD – stejnou službu, kterou používá aplikace BYD v telefonu.

## Co budete potřebovat

- Homey Pro (2023) s firmwarem 12.4.5 nebo novějším
- Počítač (Windows / Mac / Linux) ve stejné síti jako Homey
- Node.js LTS: https://nodejs.org (stačí výchozí instalace)
- Doporučeno: **druhý BYD účet** pro Homey (viz níže)

## 1. Druhý BYD účet (doporučeno)

BYD dovolí na jednom účtu jen jedno aktivní přihlášení. Kdyby se Homey přihlásilo vaším hlavním účtem,
aplikace v telefonu by vás odhlásila.

1. V aplikaci BYD v telefonu sdílejte auto s druhým účtem (autorizovaný uživatel / sdílení klíče).
2. Přihlaste se tím druhým účtem jednou v aplikaci BYD a nastavte mu **ovládací PIN**
   (Nastavení > Zabezpečení). Bez PINu nepůjde zamykání, klimatizace ani světla.
3. Pak se z druhého účtu v telefonu zase odhlaste.

## 2. Instalace Homey CLI (jednou)

Otevřete příkazový řádek (Windows: PowerShell, Mac: Terminál):

```
npm install -g homey
homey login
```

`homey login` otevře prohlížeč, přihlaste se svým Homey účtem.

## 3. Instalace aplikace

Rozbalte `byd-homey.zip`, v příkazovém řádku přejděte do složky a spusťte:

```
cd cesta/k/byd-homey
homey app run --remote
```

`homey app run --remote` aplikaci spustí přímo na Homey a v okně ukazuje živé logy – ideální na první test.
(Bez `--remote` by Homey CLI u Homey Pro 2023 chtělo Docker na počítači.)
Když okno zavřete nebo stisknete Ctrl+C, aplikace se z Homey zase odinstaluje.

Až vše funguje, nainstalujte ji natrvalo:

```
homey app install
```

## 4. Přidání auta

V aplikaci Homey: **Zařízení > + > BYD Vehicle > BYD car**

- e-mail a heslo BYD účtu (ideálně toho druhého)
- země: Czech Republic
- ovládací PIN (nepovinné, jde doplnit i později v nastavení zařízení)

Pozor: několik špatných pokusů o PIN zablokuje dálkové ovládání do konce dne.

## Co aplikace umí

**Hodnoty:** baterie (%), dojezd, stav nabíjení, čas do nabití, výkon baterie, zamčeno,
otevřené dveře/kufr, otevřené okno, teplota v kabině, tlak pneumatik, poloha, „doma“, auto vzhůru/spí, tachometr. U plug-in hybridů navíc palivo v %, dojezd na palivo a spotřeba paliva (posledních 50 km a průměr).

**Spouštěče (Když…):** baterie klesla pod / stoupla nad X %, nabíjení začalo / skončilo,
kabel zapojen / odpojen, auto přijelo domů / odjelo, změna polohy.

**Podmínky (A…):** baterie nad/pod X %, nabíjí se, kabel zapojen, auto je doma, auto je vzhůru.

**Akce (Pak…):** zamknout / odemknout, spustit klimatizaci (teplota + doba), vypnout klimatizaci,
bliknout světly, najít auto (klakson + světla), zavřít okna, aktualizovat stav, spustit / zastavit nabíjení.

## Nastavení zařízení

- **Interval aktualizace** (výchozí 10 min) a **při nabíjení** (výchozí 5 min). Minimum je 5 minut.
  Každý dotaz může probudit telematiku auta – příliš krátký interval zbytečně vybíjí baterii.
- **GPS** zapnout/vypnout, **poloměr domova** (výchozí 200 m od polohy Homey).

## Když něco nefunguje

Spusťte `homey app run --remote` a pošlete mi výpis z okna (hesla ani PIN se do logu nezapisují).
Aplikace používá neoficiální rozhraní BYD, takže ho BYD může kdykoli změnit.

## Licence a poděkování

MIT. Protokol vychází z projektů pyBYD / hass-byd-vehicle (Joel Kåberg) a ioBroker.byd (TA2k).
Není to produkt společnosti BYD.
