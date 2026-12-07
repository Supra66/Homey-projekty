# Wallbox Pulsar – vlastní Homey aplikace (cz.severa.wallbox)

Osekaná aplikace jen pro Wallbox Pulsar Max přes Wallbox cloud. Hlavní důvod: spolehlivé
„auto připojeno / odpojeno“, které nezávisí na tom, co wallbox po zapojení udělá
(nabíjí hned, čeká na plán, je zamčený, pauza, Eco-Smart…).

## Instalace (z notebooku, Homey CLI)

```
cd C:\Projekty\cz.severa.wallbox
homey login            (jen pokud nejsi přihlášený)
homey app install
```

Pak v Homey: **Zařízení → + → Wallbox Pulsar → Wallbox Pulsar** → e-mail a heslo k účtu
Wallbox → vybrat nabíječku.

Závislosti z npm nejsou žádné, `npm install` není potřeba.

## Flow karty

Spouštěče (Když…):
- **The car was plugged in** – auto bylo připojeno (tohle nahrazuje „plugged in“)
- **The car was unplugged** – auto bylo odpojeno
- **Charging finished** – auto přestalo brát proud (token: kWh v relaci)
- **The Wallbox status changed** – tokeny: text stavu a číselný kód Wallboxu
- + standardní Homey karty EV nabíječky (začalo/skončilo nabíjení, stav nabíjení, zámek)

Podmínky (A…):
- **The car is / isn't connected**
- **The Wallbox status is / isn't …**
- + standardní „Is charging“, „The EV charger charging state is…“, zámek

Akce (Pak…):
- **Start / Stop charging**, **Lock / Unlock** (standardní)
- **Set charging current to … A** (6 A až max. wallboxu)
- **Set Eco-Smart to …** (vyp / Eco / jen solár – potřebuje elektroměr Wallbox)
- **Refresh status now** – okamžitě načte stav (hodí se třeba před podmínkou)

## Nastavení zařízení
- e-mail / heslo Wallbox (při změně hesla stačí přepsat, nebo „Opravit“ zařízení)
- interval dotazování: výchozí 60 s, rozsah 30–600 s. Při chybě 429 (moc dotazů)
  se interval sám dočasně prodlužuje až na 10 min.

## Jak se pozná „auto připojeno“
Ze `status_id` Wallboxu:
- připojeno: 164, 177–189, 193–196, 210 (čeká, plán, pauza, fronta, nabíjí, zamčeno s autem)
- nepřipojeno: 161, 162 (Ready), 165, 209 (zamčeno bez auta)
- offline / chyba / aktualizace (0, 163, 14, 15, 166): stav auta se **nemění**
  a nespouští se falešné „odpojeno“; zařízení dostane jen varování.

## Homey Energy
Zařízení je typu EV nabíječka. Wallbox posílá jen kWh aktuální relace, aplikace si z toho
skládá vlastní celkový měřič (`meter_power`), který jen roste – začíná na 0 od přidání.

## Testy
```
npm test
```
(offline testy stavů, měřiče, triggerů a API klienta; Homey ani internet nepotřebují)

Kód vychází z poznatků o Wallbox API z aplikace nl.xseth.wallbox (GPL-3.0),
proto je také pod GPL-3.0.
