NÁSTĚNNÉ PANELY – aplikace pro Homey Pro
=========================================

Dotykové panely Guition ESP32-S3-4848S040 (Drátek "Dotykový panel 4" TFT s ESP32")
s firmwarem openHASP jako ovladač Homey. Každý panel má až 4 stránky (záložky dole)
a na každé až 12 dlaždic v libovolném mixu:
  - světlo (ťuknutí = zapnout/vypnout, podržení = jas, u barevných i barvy a bílé),
  - skupina: víc světel nebo zásuvek pod jednou dlaždicí (např. Lustr 1–3);
    ťuknutí zap/vyp, „zap na 100 % / vyp“ nebo scéna (jas a bílá nebo barva, např. teplá 2 %
    nebo fialová 30 %; další ťuknutí zhasne), podržení = jas, barvy a bílé pro celou skupinu,
  - zásuvka, relé nebo jiný spínač,
  - termostat (ťuknutí otevře nastavení teploty -/+),
  - čidlo jen ke čtení (teplota, vlhkost, okno, pohyb…); jedno čidlo může být na stránce
    víckrát, každá dlaždice s jinou hodnotou (např. Teplota a Vlhkost),
  - Rádia (pod názvem co hraje; ťuknutí otevře výběr rádií, hlasitost, pauzu a přepínání vstupu
    Wi-Fi / LINE – to potřebuje Arylic Presety 1.3) a jednotlivé presety
    (z „STANICE - kanál“ je velký kanál, stanice malým písmem; jiný název nastavíš v poli Název),
  - Právě hraje (píseň, interpret nebo rádio; dlaždice přes celý řádek, ťuknutí nic nedělá),
  - Basy a výšky (ťuknutí otevře − / + pro basy a výšky a Vyrovnat na 0; potřebuje Arylic Plus 2.2
    a desku Arylicu, která basy a výšky umí),
  - rádio ze seznamu Moje rádia (aplikace Arylic Plus 2.1, Nastavení: hledání v katalogu,
    vlastní pořadí, převzetí presetů); stránka Rádio pak ukazuje Moje rádia místo presetů
    (volba Na stránce Rádio ukázat),
  - tlačítko pro flow (třeba zapnutí TV přes SofaBaton),
  - vstup rádia (LINE…; ťuknutí přepne, další ťuknutí zpět na Wi-Fi),
  - hlasitost (levá polovina dlaždice ztiší, pravá zesílí, podržením rychleji), nebo zvlášť
    dlaždice Ztišit a Zesílit (celá dlaždice; nejlépe v řadě Ztišit | Ztlumit | Zesílit),
    a ztlumit (MUTE; ukazuje hlasitost),
  - přehrávání (play / pauza, podržení = další skladba); jde i s Echem, které se vybere
    ručně v „Reproduktor pro hlasitost a pauzu“ (Echo umí jen hlasitost a přehrávání),
  - všechna světla (když něco svítí, zhasne vše, jinak rozsvítí vše),
  - zhasnout vše v místnosti (vypne každé světlo v zóně panelu, vybraná světla může vynechat).
Každé dlaždici jde v nastavení dát vlastní název a barvu.
V záhlaví je tlačítko pro všechna světla panelu. Po delší nečinnosti se panel vrátí na první stránku.
Obrazovka se může sama probudit při pohybu v místnosti (pohybové čidlo v Homey).


1) INSTALACE APLIKACE (Windows, příkazový řádek cmd)
----------------------------------------------------
  Rozbal ZIP, např. do C:\Homey\panely
  cd C:\Homey\panely
  npm install --omit=dev
  homey app install

  (Kdyby se ptal na přihlášení: homey login. V PowerShellu použij homey.cmd.)


2) FIRMWARE DO PANELU (jednou pro každý panel)
----------------------------------------------
  - Panel připoj kabelem USB-C, který přenáší data, k počítači.
  - V Chrome nebo Edge otevři https://nightly.openhasp.com
  - Vyber "Guition ESP32-S3-4848S040", zaškrtni "Erase device", nahraj.


3) WI-FI A MQTT
---------------
  - Panel vytvoří Wi-Fi síť plate_xxxxxx. Připoj se k ní mobilem,
    otevři 192.168.4.1 a zadej svou Wi-Fi.
  - Otevři IP adresu panelu v prohlížeči -> Configuration -> MQTT:
      Plate Name: krátký název bez háčků a mezer (kuchyn, wc, koupelna, obyvak)
      Broker, Port, Username, Password: najdeš v Homey
        -> Aplikace -> Nástěnné panely -> Nastavení
  - Ulož a panel restartuj.


4) PŘIDÁNÍ DO HOMEY
-------------------
  - Zařízení -> + -> Nástěnné panely -> panel se objeví v seznamu.
  - Panel v Homey zařaď do místnosti (Zařízení → panel → ozubené kolo → Zóna),
    nebo mu místnost vyber v nastavení aplikace. Podle ní se ukáže nadpis a najde rádio.
  - V nastavení aplikace sestav panelu stránky („Stránky panelu“): pojmenuj záložky,
    přidávej dlaždice z nabídky a šipkami měň pořadí. Každé dlaždici můžeš zvolit barvu
    (barva rozsvíceného světla / zapnuté zásuvky, aktivního rádia nebo tlačítka, ikony). Jdou přidat i zařízení
    z jiných místností. Klikni Uložit.
  - Tlačítko pro flow: přidej dlaždici „Tlačítko pro flow“, dej jí název a ikonu, ulož.
    Pak v Homey vytvoř flow: Když… Nástěnné panely -> Na panelu bylo stisknuto
    tlačítko -> vyber tlačítko. Potom… co má udělat (např. SofaBaton -> Spustit aktivitu).
    Tlačítko "Ukázat na panelu" zobrazí na displeji jeho název,
    aby se 4 stejné panely daly rozlišit.
  - Skupina: v nabídce „přidat dlaždici“ → Tlačítka → Skupina. Pojmenuj ji, pod ní
    přidávej zařízení („— přidat do skupiny —“ → Přidat) a vyber, co dělá ťuknutí.
  - Ikona u světla nebo spínače: vyber ji v řádku dlaždice. Světlo se svou ikonou se chová
    jako vypínač (hodí se pro ventilátor na reléovém spínači, který Homey vede jako světlo).
  - Nastavení jako text: v kartě panelu „Nastavení jako text“ → Načíst aktuální
    (záloha nebo kopie na jiný panel). Vložený text se použije tlačítkem
    „Použít text“ a pak Uložit.
  - Probuzení při pohybu: v nastavení panelu „Probudit obrazovku při pohybu“ vyber
    pohybové čidlo (nebo „Automaticky“ = všechna pohybová čidla v místnosti panelu).
    Při pohybu se obrazovka rozsvítí a dokud čidlo hlásí pohyb, nezhasne. Volba „Dokud je někdo
    v místnosti“ to omezí na 10 nebo 30 minut, nebo obrazovku jen probudí při příchodu (čidlo
    přítomnosti v obýváku: při sledování filmu panel přejde do spořiče).
    Pro jiné spouštěče (dveře, zvonek…) je ve flow karta Potom… panel ->
    „Probudit obrazovku“ (a „Uspat obrazovku“).


TIPY
----
  - Zařízení panelu v Homey má vypínač a jas obrazovky (i pro Flow);
    zapnutí obrazovku zároveň probudí.
  - Doba do ztmavení a vypnutí displeje se nastavuje přímo na panelu:
    jeho webová stránka -> Configuration -> Display (Short/Long idle).
  - Spořič obrazovky: po Short idle (ztmavení) ukáže panel velké hodiny, datum, teplotu
    v místnosti a venkovní teplotu z meteostanice (karta Počasí) s ikonou oblohy; bez
    meteostanice vlhkost. Long idle = 0 nechá spořič svítit pořád.
    Vypíná se a teploměr se volí v nastavení panelu („Spořič obrazovky“).
  - Jas obrazovky a jas spořiče (v nastavení panelu): spořič může mít nižší jas nebo
    obrazovku úplně vypnout. Jas obrazovky jde měnit i ze zařízení panelu v Homey (posuvník, flow);
    uloží se do nastavení.
  - Test bez panelu: npm install && npm test

Zvonek a pohyb venku
  - V nastavení aplikace (karta Zvonek a pohyb venku) jsou dvě události, každá s vlastním
    zařízením, kamerou, dobou a počtem snímků:
      Když někdo zazvoní (Ring: alarm_generic) – výchozí 1 snímek, má přednost,
      Když je venku pohyb (Ring: alarm_motion) – výchozí 3 snímky.
    Všechny panely se probudí, ukážou obraz a pak se vrátí tam, kde byly (i do spořiče).
    Dotyk obraz na tom panelu zavře. Zazvonění během pohybu přepne na kameru zvonku,
    pohyb během zvonění nic nezmění.
  - Ring dělá nový snímek jen na požádání ("Grab current snapshot") a trvá mu to až ~10 s;
    starý snímek se přeskočí. Kamera ONVIF / Reolink dá aktuální obraz hned.
  - Flow karta "Ukázat kameru na všech panelech" (kamera, sekundy, nadpis; 3 snímky).
  - Obrázky převádí aplikace na formát LVGL (RGB565) a panely si je stahují z Homey:
    http://<Homey>:8199/p/… (port se posune, když je obsazený). Potřebuje npm balíčky jpeg-js a pngjs:
    po stažení zdrojáků spusť "npm install". Stažení obrázku panel na chvíli zastaví (~1 s).

Počasí
  - Panelu přidáš stránku tlačítkem "+ Stránka Počasí" (nejvýš 4 stránky, Počasí jen jednou).
  - Teď: meteostanice v Homey (karta Počasí; automaticky první zařízení s teplotou a větrem nebo
    srážkami, např. Weather Underground "Meteostanice"): teplota, pocitová, vlhkost, tlak, vítr,
    nárazy, srážky dnes. Bez meteostanice hodnoty z předpovědi.
  - Předpověď: Open-Meteo (zdarma, bez klíče) podle polohy Homey, obnova každých 30 minut,
    jen dokud nějaký panel stránku Počasí má. Ikony: weather-* z písma panelu.

Obal alba a logo rádia
  - Volba v nastavení aplikace (výchozí vypnuto; po zapnutí ve verzi 1.22 se panely restartovaly).
  - Dlaždice Právě hraje a stránka rádií ukazují obrázek reproduktoru z Homey (album art: obal
    alba, logo stanice z Arylic Plus, Echo, Google). Bez obrázku zůstane ikona noty.

Restarty panelů
  Když se panel znovu připojí, aplikace se ho zeptá (http://<panel>/api/info/), jak dlouho běží
  a proč se spustil. V nastavení je u každého panelu „Restarty za posledních 24 h“ s časy a důvody:
  zapnutí napájení (výpadek nebo pokles napětí), restart softwaru (pád openHASP), zamrznutí
  (hlídací časovač), nebo jen výpadek spojení Wi-Fi / MQTT.

Rádia na Echu a na Google
  Panel bez Arylicu, kterému v nastavení vybereš jako reproduktor Echo (aplikace Amazon Echo)
  nebo reproduktor Google (aplikace Google Chromecast), dostane dlaždici Rádia, stránku s Mými
  rádii (seznam z aplikace Arylic Plus) i jednotlivá rádia jako dlaždice. Google hraje přímo
  adresu streamu (přesměrování a playlisty .m3u / .pls aplikace rozbalí), Echo si rádio najde
  na TuneIn podle názvu („Evropa 2 - Flashback“ hledá jako „Evropa 2 Flashback“), takže zahraje
  jen stanice, které TuneIn zná.

Subwoofer (Arylic 2.1)
  Na stránce Basy a výšky je u Arylicu s deskou 2.1 (Up2Stream Amp 2.1) i dělicí frekvence
  subwooferu (50–300 Hz, po 10 Hz) a vypínač dělicího filtru. Potřebuje Arylic Plus 2.3.

Ztlumení, když v místnosti nikdo není
  Volba „Když v místnosti nikdo není“ v nastavení panelu: když čidlo, které probouzí obrazovku,
  nikoho nevidí 20 s / minutu / 5 minut a hudba hraje, ztlumí se (MUTE, nevypne se). Když se někdo
  vrátí, zase hraje. Ztlumení nastavené rukou aplikace nechá být.

Podržení dlaždice spustí flow
  U dlaždice čidla, spínače nebo termostatu jde v nastavení vybrat „Podržení spustí: …“ flow
  z Homey. Po podržení se panel zeptá „Spustit …?“ (Spustit / Zrušit) a flow spustí stejně
  jako tlačítko v aplikaci Homey, takže jeho podmínky (čas, proměnné) platí dál.
  U světel podržení dál otevírá stmívání.
