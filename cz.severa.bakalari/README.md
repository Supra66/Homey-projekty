# Bakaláři pro Homey (neoficiální)

Homey aplikace pro školní systém Bakaláři: rozvrh, odpadlé hodiny a změny v rozvrhu, známky, zprávy Komens a domácí úkoly. Každé dítě je v Homey jedno zařízení „Student“.

Aplikace používá neoficiální API v3, přes které komunikuje mobilní aplikace Bakaláři OnLine (dokumentace: <https://github.com/bakalari-api/bakalari-api-v3>). Firma Bakaláři ho nijak nepodporuje a může ho kdykoli změnit.

## Instalace na Homey Pro

```bash
npm install -g homey      # jen poprvé
homey login
cd cz.severa.bakalari
homey app install         # trvalá instalace (nebo "homey app run" pro ladění s logem)
```

Pak v Homey: **Zařízení → + → Bakaláři → Student**. Zadej adresu, kde se přihlašuješ do webových Bakalářů (stačí zkopírovat z prohlížeče, např. `https://bakalari.skola.cz/login`), a jméno + heslo. Pro každé dítě se přidává zvlášť. Zařízení si pak přejmenuj na křestní jméno (např. „Anna“) – jméno se používá ve shrnutí rozvrhu.

## Co zařízení ukazuje

| Hodnota | Popis |
|---|---|
| Next lesson | Probíhající nebo příští hodina („Teď: Matematika (do 9:40)“, „zítra 8:00 Fyzika (12)“) |
| Lessons today / tomorrow | Počet hodin, které se opravdu konají |
| School starts / ends today, School starts tomorrow | Začátek první a konec poslední hodiny |
| Cancelled today / tomorrow | Počet odpadlých hodin |
| Grade average | Průměr z průměrů předmětů (jen klasifikace 1–5), ukládá se do Insights |
| Latest mark | Poslední zapsaná známka („F: 1“) |
| Unread messages | Nepřečtené zprávy Komens |
| Open homework | Nesplněné úkoly s termínem dnes a později |

## Flow karty

**Spouštěče (když…)**
- **A lesson is cancelled** – odpadlá nebo vyjmutá hodina dnes či později; spustí se jednou, jakmile se v rozvrhu objeví. Tagy: dítě, předmět, hodina („5. hod“), čas, datum, den („zítra“, „ve čtvrtek“), počet dní dopředu, popis.
- **Timetable changed: [typ]** – jakákoli změna nebo jen vybraný typ (odpadá, suplování, změna učebny, přidaná hodina).
- **A whole school day is cancelled** – den, který měl hodiny, najednou žádné nemá (ředitelské volno, výlet, přidané prázdniny). Stejně se bere celodenní akce v kalendáři školy, která obsahuje „volno“ nebo „prázdniny“ – i když škola rozvrh ještě neupravila.
- **A new mark was received** – předmět, známka, téma, typ, váha, datum, průměr předmětu.
- **A new Komens message arrived** – předmět zprávy, odesílatel, text.
- **New homework was assigned** – předmět, zadání, termín.

**Podmínky (a…)**
- There is / is no school [today/tomorrow]
- A lesson is / is not cancelled [today/tomorrow]
- [předmět] is / is not on the timetable [today/tomorrow] – předmět vybíráš ze seznamu (např. Tělesná výchova → připomenout úbor)
- Lessons are / are not in progress now

**Akce (pak…)**
- **Refresh data from Bakaláři** – okamžitá aktualizace
- **Create a timetable summary for [today/tomorrow/the next school day]** – vrátí větu typu *„Zítra má Anna 5 hodin, od 8:00 do 12:35. První hodina: Matematika. Změny: 5. hodina odpadá (Fyzika).“* Tag *Summary* pak pošleš do notifikace nebo do reproduktoru (Google Hub).

### Příklady Flow

1. **Odpadlá hodina na telefon:** Když *Anna – A lesson is cancelled* → Notifikace: `Anna: [Day] odpadá [Lesson(s)] [Subject] ([Time])`.
2. **Ranní hlášení:** V pracovní dny v daný čas, a *There is school today* → reproduktor přečte tag zařízení *Summary today* (funguje i v obyčejném flow).

**Předčítání tlačítkem (ovladač):** akce zařízení *Read out [the next school day | today's news]* sestaví delší text a pošle ho po částech (max. 200 znaků) přes kartu aplikace *A text to read out is ready*. Jedno flow: *A text to read out is ready* → reproduktor přečte tag *Text*. Další flow: tlačítko → *Read out …* u daného dítěte.
- *the next school day* – zítřek (v pátek a o víkendu pondělí): počet hodin, od–do, rozvrh po hodinách, změny a odpadlé hodiny, akce, úkoly k odevzdání a připomínka cvičebního úboru, když je tělocvik.
- *today's news* – známky zapsané dnes, úkoly zadané dnes a dnešní zprávy Komens celé (i hodnocení).
Každé dítě má i vlastní stránku: `/?dite=1`, `/?dite=2` (pořadí podle jména) nebo `/?dite=Sofinka`. Stránka `/stridani` střídá stránky dětí a stránku PoGo, každou 30 s (v nastavení aplikace jde přepnout na obě děti na jedné stránce a změnit počet sekund).

Úkoly na stránce na lednici mají barvu podle termínu: víc než 2 dny zelená, 2 dny oranžová, zítra (a dnes) červená.

Rychlost řeči pro pauzy mezi částmi jde nastavit v nastavení aplikace (výchozí 13 znaků/s).

Hlášení mají nejvýš 200 znaků (limit aplikace Cast a text to Google). Delší zpráva Komens se zkrátí a končí „Víc v Bakalářích.“ – vždy jedno hlášení.
3. **Večerní připomínka:** Ve 19:00, a *Tělesná výchova is on the timetable tomorrow* → „Nezapomeň úbor na tělocvik.“

## Stránka pro lednici

Aplikace má vlastní webovou stránku pro displej lednice (nebo tablet), stejně jako PoGo Events:

- **http://IP-HOMEY:8766/** – jen Bakaláři
- **http://IP-HOMEY:8766/stridani** – po minutě střídá Bakaláře a stránku PoGo (`http://IP-HOMEY:8765/`)

Přesné adresy ukazuje **Aplikace → Bakaláři → Nastavit**. Tam se dá stránka vypnout, změnit port, vzhled (tmavý / světlý / automaticky), délka střídání a adresa druhé stránky.

Na stránce je pro každé dítě jedna polovina (na výšku nad sebou, na šířku vedle sebe):
- **Rozvrh** – do 12:00 dnešní, od 12:00 další školní den (v pátek odpoledne tedy pondělní). Když dnes vyučování není, ukáže nejbližší školní den. Odpadlé hodiny jsou přeškrtnuté, suplování a změna učebny barevně označené.
- **Upozornění** na příštích 7 dní – odpadlé hodiny, suplování, změny učeben, volné dny a školní akce.
- **Úkoly** – nesplněné, seřazené podle termínu; úkol na dnes nebo zítra je červeně.

Data se obnovují každou minutu. Stránka jen zobrazuje a je dostupná jen z domácí sítě – nic se přes ni ovládat nedá a nevystavuj ji do internetu.

## Nastavení zařízení

- **Update interval** – jak často se Bakaláři kontrolují přes den (výchozí 30 min, 10–240). Mezi 22:00 a 5:30 nejvýš jednou za 2 hodiny.
- **Language of generated texts** – čeština / angličtina pro shrnutí, „Next lesson“ a tagy jako den. (Homey češtinu jako jazyk rozhraní nepodporuje, proto jsou názvy karet anglicky.)
- **Name in announcements** – jméno v hlášeních a na stránce (výchozí křestní jméno z Bakalářů).
- **Check Komens messages / Check homework / Check school events** – vypnutí modulů, které škola nepoužívá.

## Jak to funguje uvnitř

- `lib/BakalariClient.js` – přihlášení (`POST /api/login`, `client_id=ANDR`), access token (~1 h) a refresh token. Refresh token se při každé obnově mění, proto se nejnovější pár hned ukládá do úložiště zařízení. Když refresh token vyprší, aplikace se přihlásí znovu heslem.
- `lib/timetable.js` – převod `/api/3/timetable/actual` (tento a příští týden), seskupení změn (např. „1. – 3. hod, obecná absence třídy“ = jedna událost) a dohledání předmětu u vyjmuté hodiny z dřívějšího stavu rozvrhu.
- `drivers/student/device.js` – pravidelné načítání, porovnání s minulým stavem a spouštění Flow. Po přidání zařízení se první načtení jen uloží, takže se nespustí hromada starých změn.
- Heslo je uložené lokálně v Homey (v úložišti zařízení), aby se aplikace uměla sama znovu přihlásit. Při změně hesla použij **Opravit** (Repair) u zařízení.

## Testy

```bash
npm test
```

Testy běží proti falešnému serveru Bakalářů podle dokumentovaných odpovědí API (přihlášení, rotace tokenů, rozvrh se změnami, známky, zprávy, úkoly) a simulují zařízení v Homey včetně kontroly tagů Flow karet. Proti skutečné škole je potřeba to vyzkoušet na Homey.
