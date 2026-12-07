# SolarEco FV ohřev vody – Homey app (cz.severa.solareco)

Neoficiální aplikace pro Homey Pro, která čte živá data z regulátoru SolarEco OPL
(ověřeno na OPL9AC3PUIT) přímo z jeho WiFi modulu v domácí síti, bez cloudu.

## Jak to funguje

Regulátor posílá po sériové lince zhruba každou sekundu řádek:

```
M:4 P:1:3 R:0 F:0 U:223 225V 388mA 87W 50Hz 25C 347us 2Wh
```

| Pole   | Význam                                  | Homey capability          |
|--------|-----------------------------------------|---------------------------|
| M, P   | režim / stav (význam nezdokumentovaný)   | jen v diagnostice         |
| R      | relé (0/1)                              | `solareco_relay`          |
| F      | ventilátor (0/1)                        | `solareco_fan`            |
| U      | cílové MPPT napětí                       | `solareco_target_voltage` |
| V      | napětí panelů                           | `measure_voltage`         |
| mA     | proud panelů                            | `measure_current` (A)     |
| W      | výkon                                   | `measure_power`           |
| Hz     | výstupní frekvence                      | –                         |
| C      | teplota regulátoru                      | `measure_temperature`     |
| us     | šířka pulzu                             | `solareco_pulse_width`    |
| Wh     | výroba od zapnutí regulátoru (= dnes)   | `solareco_energy_today`   |

WiFi modul (High-Flying, MAC 28:9C:6E:…) tyto řádky průhledně posílá na TCP port **8899**.
Aplikace drží jedno trvalé spojení, při výpadku se znovu připojí (5 s → 60 s).

`meter_power` (celková výroba pro Homey Energy) si aplikace počítá sama z denního
počítadla Wh. Počítadlo se ráno nuluje, ochrana proti chybným vzorkům je v
`lib/EnergyCounter.js`.

Když nepřijdou data déle než „Regulátor vypnutý po“ (výchozí 60 s), regulátor se bere
jako vypnutý: výkon 0 a spustí se flow „Regulátor se vypnul“ s tokenem denní výroby.

## Instalace (Homey CLI)

```
npm install -g homey     # pokud ještě není
homey login
cd cz.severa.solareco
homey app install        # trvale nainstaluje na Homey
# nebo: homey app run    # běží s živým logem, dokud je okno otevřené
```

Pak v Homey: Zařízení → + → SolarEco FV ohřev vody → IP 192.168.0.101, port 8899 → Připojit.

## Testy

```
npm test
```

Offline testy parseru, počítadla energie, TCP klienta proti simulovanému regulátoru
a logiky zařízení (cca 25 s).
