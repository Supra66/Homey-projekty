const path = require('path');
const fs = require('fs');
const assert = require('assert');
// Settings page test in a fake browser: npm i --no-save jsdom, then node test/settings.test.js
// (or node test/settings.test.js <folder that holds node_modules/jsdom>)
const { JSDOM } = require(process.argv[2] ? path.join(process.argv[2], 'node_modules/jsdom') : 'jsdom');
const root = path.join(__dirname, '..');
const { PanelBroker } = require(path.join(root, 'lib/broker'));
const { PanelManager } = require(path.join(root, 'lib/manager'));
const { MockAccess } = require(path.join(root, 'test/mock-access'));
const API = require(path.join(root, 'api.js'));
const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  const store = new Map();
  store.set('broker', { port: 19400 + Math.floor(Math.random() * 300) });
  const access = new MockAccess();
  const broker = new PanelBroker();
  access.add({
    id: 'bell', name: 'Zvonek tlacitko', zone: 'home', class: 'sensor', driverId: 'homey:app:com.amazon.ring:doorbell',
    capabilities: ['alarm_generic', 'alarm_motion'], capabilitiesObj: { alarm_generic: { value: false }, alarm_motion: { value: false } },
    images: [{ type: 'camera', id: 'bell', imageObj: { url: '/api/image/ring' } }],
  });
  access.add({
    id: 'meteo', name: 'Meteostanice', zone: 'home', class: 'sensor', driverId: 'homey:app:com.weatherunderground:weather',
    capabilities: ['measure_temperature', 'measure_wind_strength', 'measure_rain'],
    capabilitiesObj: { measure_temperature: { value: -1 }, measure_wind_strength: { value: 3 }, measure_rain: { value: 0 } },
  });
  access.add({
    id: 'cam', name: 'Kamera vchod', zone: 'home', class: 'camera', driverId: 'homey:app:com.onvif:camera',
    capabilities: [], capabilitiesObj: {}, images: [{ type: 'camera', id: 'cam', imageObj: { url: '/api/image/cam' } }],
  });
  const { PicServer } = require(path.join(root, 'lib/picserver'));
  const pics = new PicServer({ port: 18299 });
  const manager = new PanelManager({
    broker, access, store: { get: k => store.get(k), set: (k, v) => store.set(k, v) }, timezone: 'Europe/Prague',
    pics, picHost: async () => '127.0.0.1',
  });
  await manager.start();
  await manager.setConfig('kuchyn', { zoneId: 'kitchen' }); // no tiles yet
  await manager.setConfig('wc', { lights: ['w1'] }); // settings of 1.0.4
  for (const n of ['kuchyn', 'wc', 'chodba']) await manager.attachDevice(n, { getName: () => `Panel ${n}`, onPanelOnline() {}, onBacklight() {} });
  const homey = { app: { manager }, cloud: { getLocalAddress: async () => '192.168.0.50:80' } };
  store.set('restarts', { kuchyn: [{ at: Date.now() - 30000, reason: 'RECONNECT' }, { at: Date.now() - 60000, reason: 'POWERON_RESET', rssi: '-72dBm' }] });

  const routes = [
    ['GET', /^\/state$/, 'getState'], ['GET', /^\/lights$/, 'getLights'], ['GET', /^\/flows$/, 'getFlows'],
    ['PUT', /^\/panel\/([^/]+)$/, 'putPanel'], ['POST', /^\/panel\/([^/]+)\/redraw$/, 'postRedraw'],
    ['POST', /^\/panel\/([^/]+)\/identify$/, 'postIdentify'], ['PUT', /^\/broker$/, 'putBroker'],
    ['PUT', /^\/weather$/, 'putWeather'], ['PUT', /^\/camevent\/([^/]+)$/, 'putCamEvent', 'kind'], ['POST', /^\/camevent\/([^/]+)\/test$/, 'postCamEventTest', 'kind'],
  ];
  const calls = [];
  const fakeHomey = {
    ready() { this.isReady = true; },
    api(method, p, body, cb) {
      const [pathname, qs] = p.split('?');
      const query = Object.fromEntries(new URLSearchParams(qs || ''));
      const r = routes.find(([m, re]) => m === method && re.test(pathname));
      if (!r) return cb(new Error(`no route ${method} ${p}`));
      const params = {};
      const m = r[1].exec(pathname);
      if (m && m[1]) params[r[3] || 'node'] = decodeURIComponent(m[1]);
      calls.push(`${method} ${pathname}`);
      Promise.resolve(API[r[2]]({ homey, params, query, body: body ? JSON.parse(JSON.stringify(body)) : body })).then(res => cb(null, JSON.parse(JSON.stringify(res))), err => cb(err));
    },
  };

  const html = fs.readFileSync(path.join(root, 'settings/index.html'), 'utf8');
  const dom = new JSDOM(html, { runScripts: 'dangerously' });
  const errors = [];
  dom.window.addEventListener('error', e => errors.push(e.message));
  const { document } = dom.window;
  dom.window.onHomeyReady(fakeHomey);
  await sleep(300);
  assert(fakeHomey.isReady, 'Homey.ready called');
  assert.deepStrictEqual(errors, []);
  const grid = document.getElementById('brokerGrid').textContent;
  assert(grid.includes('192.168.0.50') && grid.includes('panel') && grid.includes(manager.brokerSettings().password), grid);
  const cards = document.querySelectorAll('section[data-node]');
  assert.strictEqual(cards.length, 3);
  const k = document.querySelector('section[data-node="kuchyn"]');
  const rl = k.querySelector('details.field summary');
  assert(rl && rl.textContent.includes('Restarty za posledních 24 h: 1') && rl.textContent.includes('výpadky spojení: 1'), rl && rl.textContent);
  assert(k.querySelector('details.field ul').textContent.includes('zapnutí napájení'));
  assert.strictEqual(k.querySelector('[data-k=zoneId]').value, 'kitchen');
  const zoneTexts = [...k.querySelectorAll('[data-k=zoneId] option')].map(o => o.textContent.trim());
  assert(zoneTexts.includes('Kuchyň') && zoneTexts.includes('Ostrůvek'), zoneTexts.join('|'));
  const click = (root, sel) => { const b = root.querySelector(sel); assert(b, `no ${sel}`); assert(!b.disabled, `${sel} disabled`); b.click(); };
  const pageEl = (card, i) => card.querySelector(`[data-page="${i}"]`);
  const tiles = (card, i) => [...pageEl(card, i).querySelectorAll('[data-t]')].map(r => r.textContent.replace(/\s+/g, ' ').trim());
  const add = (card, i, value) => {
    const sel = pageEl(card, i).querySelector('[data-add]');
    assert([...sel.options].some(o => o.value === value), `option ${value} on page ${i}: ${[...sel.options].map(o => o.value).join('|')}`);
    sel.value = value;
    click(pageEl(card, i), '[data-ed=add]');
  };
  // kitchen starts with one empty page
  assert.strictEqual(k.querySelectorAll('[data-page]').length, 1);
  assert(pageEl(k, 0).textContent.includes('Zatím prázdná'));
  const groups = [...pageEl(k, 0).querySelectorAll('[data-add] optgroup')].map(g => g.label);
  assert.deepStrictEqual(groups.slice(0, 3), ['Rádio', 'Tlačítka', 'Místnost Kuchyň']);
  assert(groups.includes('Obývací pokoj') && groups.includes('WC'), groups.join('|'));
  const radioOpts = [...pageEl(k, 0).querySelectorAll('[data-add] optgroup')[0].querySelectorAll('option')].map(o => o.textContent);
  assert.strictEqual(radioOpts[0], 'Rádia (výběr rádia, pauza, hlasitost)');
  assert(radioOpts.includes('Právě hraje (přes celý řádek)') && !radioOpts.includes('Basy a výšky'), radioOpts.join('|'));
  assert(radioOpts.includes('Preset: Hitrádio Milénium'), radioOpts.join('|'));
  const roomOpts = [...pageEl(k, 0).querySelectorAll('[data-add] optgroup')[2].querySelectorAll('option')].map(o => o.textContent);
  assert(roomOpts.includes('Lednice zásuvka (spínač)') && roomOpts.includes('Kuchyň hlavice (termostat)') && roomOpts.includes('Kuchyň teploměr (čidlo)'), roomOpts.join('|'));
  assert(!roomOpts.some(t => /rádio|Panel/.test(t)), 'no radios, speakers or panels');
  // page 1: all room lights, the radio, a preset, a flow button named TV, the thermostat
  k.querySelector('[data-pname]').value = 'Hlavní';
  k.querySelector('[data-pname]').dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  click(pageEl(k, 0), '[data-ed=room]');
  assert.strictEqual(tiles(k, 0).length, 4, 'four kitchen lights incl. the island');
  add(k, 0, 'radio');
  add(k, 0, 'p:3');
  add(k, 0, 'button');
  const bname = pageEl(k, 0).querySelector('[data-t="6"] [data-bname]');
  assert.strictEqual(document.activeElement, bname, 'name of the new button gets the focus');
  bname.value = 'Televize';
  bname.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  const bicon = pageEl(k, 0).querySelector('[data-t="6"] [data-bicon]');
  bicon.value = 'television';
  bicon.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  assert(!k.querySelector('[data-flowhint]').hidden, 'flow hint shown with a button');
  // the button can stay lit while a device is on; back to "only after a tap"
  const bstate = pageEl(k, 0).querySelector('[data-t="6"] [data-bstate]');
  assert(bstate && [...bstate.options].some(o => o.value === 'k5'), 'a socket can keep the button lit');
  assert(![...bstate.options].some(o => o.value === 'kthermo'), 'no thermostats');
  bstate.value = 'k5';
  bstate.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  assert.strictEqual(k._pages[0].tiles[6].stateId, 'k5');
  bstate.value = '';
  bstate.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  assert(!('stateId' in k._pages[0].tiles[6]));
  add(k, 0, 'd:kthermo');
  assert(![...pageEl(k, 0).querySelectorAll('[data-add] option')].some(o => o.value === 'radio' || o.value === 'd:k1'), 'tiles already on the page leave the list');
  // move the thermostat up one, remove the first light
  click(pageEl(k, 0), '[data-t="7"] [data-ed=up]');
  assert(/^7\.\s*Kuchyň hlavice/.test(tiles(k, 0)[6]), tiles(k, 0)[6]);
  const firstLight = tiles(k, 0)[0];
  click(pageEl(k, 0), '[data-t="0"] [data-ed=del]');
  assert.strictEqual(tiles(k, 0).length, 7);
  assert(!tiles(k, 0).includes(firstLight));
  // page 2 with the fridge socket and the same light again; a third page added and deleted
  click(k, '[data-ed=addpage]');
  add(k, 1, 'd:k5');
  add(k, 1, 'd:k1');
  // the new tiles: all lights, LINE, volume, mute; an own name for a light
  const opt2 = [...pageEl(k, 1).querySelectorAll('[data-add] option')].map(o => o.textContent);
  for (const t of ['Všechna světla (zapnout / vypnout)', 'Vstup: LINE', 'Vstup: Wi-Fi', 'Hlasitost (− / + v jedné dlaždici)', 'Ztlumit (MUTE)']) assert(opt2.includes(t), `${t}: ${opt2.join('|')}`);
  add(k, 1, 'lights');
  add(k, 1, 's:line-in');
  add(k, 1, 'volume');
  add(k, 1, 'mute');
  assert(![...pageEl(k, 1).querySelectorAll('[data-add] option')].some(o => ['lights', 's:line-in', 'volume', 'mute'].includes(o.value)), 'once per page');
  assert(tiles(k, 1)[3].includes('Vstup LINE') && tiles(k, 1)[4].includes('Hlasitost') && tiles(k, 1)[5].includes('Ztlumit'), tiles(k, 1).join(' | '));
  const lab = pageEl(k, 1).querySelector('[data-t="1"] [data-tlabel]');
  assert.strictEqual(lab.placeholder, 'Název: Kuchyň světlo linka');
  lab.value = 'Hlavní světlo';
  lab.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  click(k, '[data-ed=addpage]');
  assert.strictEqual(k.querySelectorAll('[data-page]').length, 3);
  click(pageEl(k, 2), '[data-ed=pdel]');
  assert.strictEqual(k.querySelectorAll('[data-page]').length, 2);
  assert(pageEl(k, 0).querySelector('[data-ed=pup]').disabled);
  // colour of a tile
  const csel = pageEl(k, 1).querySelector('[data-t="0"] [data-tcolor]');
  assert.deepStrictEqual([...csel.options].map(o => o.value), ['', 'yellow', 'orange', 'red', 'pink', 'purple', 'blue', 'cyan', 'green', 'white']);
  csel.value = 'green';
  csel.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  k.querySelector('[data-k=radioId]').value = 'auto';
  const wsel = k.querySelector('[data-k=wakeId]');
  assert.strictEqual(wsel.value, 'none');
  assert.deepStrictEqual([...wsel.options].map(o => o.value), ['none', 'auto', 'wpohyb', 'bell']);
  assert.strictEqual(wsel.options[2].textContent, 'WC pohyb (WC)');
  wsel.value = 'auto';
  k.querySelector('[data-k=title]').value = 'Kuchyně';
  // brightness: the screen's and the saver's
  const bsel = k.querySelector('[data-k=brightness]');
  const ssb = k.querySelector('[data-k=saverBrightness]');
  assert.deepStrictEqual([bsel.value, ssb.value], ['100', 'same']);
  assert.deepStrictEqual([...ssb.options].map(o => o.value), ['same', '50', '30', '20', '10', '5', 'off']);
  bsel.value = '80';
  ssb.value = '10';
  k.querySelector('button[data-act=save]').click();
  await sleep(300);
  const cfg = manager.getConfig('kuchyn');
  assert.deepStrictEqual(cfg.pages.map(p => p.name), ['Hlavní', 'Stránka 2']);
  const t0 = cfg.pages[0].tiles;
  assert.strictEqual(t0.length, 7);
  assert.deepStrictEqual(t0.slice(3).map(t => t.type), ['radio', 'preset', 'device', 'button']);
  assert.strictEqual(t0[4].preset, '3');
  assert.strictEqual(t0[5].id, 'kthermo');
  assert.strictEqual(t0[6].name, 'Televize');
  assert.strictEqual(t0[6].icon, 'television');
  assert(/^b[0-9a-z]+$/.test(t0[6].id));
  assert.deepStrictEqual(cfg.pages[1].tiles, [
    { type: 'device', id: 'k5', color: 'green' }, { type: 'device', id: 'k1', label: 'Hlavní světlo' },
    { type: 'lights' }, { type: 'source', source: 'line-in' }, { type: 'volume' }, { type: 'mute' },
  ]);
  assert.strictEqual(cfg.title, 'Kuchyně');
  assert.strictEqual(cfg.wakeId, 'auto');
  assert(document.getElementById('msg').textContent.includes('uloženo'), document.getElementById('msg').textContent);
  const k2 = document.querySelector('section[data-node="kuchyn"]');
  assert.strictEqual(k2.querySelectorAll('[data-page]').length, 2, 'pages kept after reload');
  assert.strictEqual(k2.querySelector('[data-t="6"] [data-bname]').value, 'Televize');
  assert.strictEqual(pageEl(k2, 1).querySelector('[data-t="0"] [data-tcolor]').value, 'green', 'colour kept after reload');
  assert(k2.querySelector('[data-summary]').textContent.includes('2 stránky: Hlavní (7), Stránka 2 (6)'), k2.querySelector('[data-summary]').textContent);
  assert.strictEqual(pageEl(k2, 1).querySelector('[data-t="1"] [data-tlabel]').value, 'Hlavní světlo', 'name kept after reload');
  assert.strictEqual(k2.querySelector('[data-k=wakeId]').value, 'auto', 'wake sensor kept after reload');
  assert.deepStrictEqual([cfg.brightness, cfg.saverBrightness], ['80', '10']);
  assert.strictEqual(cfg.saverOff, 'never', 'the screen-off choice is saved too');
  assert.deepStrictEqual([k2.querySelector('[data-k=brightness]').value, k2.querySelector('[data-k=saverBrightness]').value], ['80', '10'], 'brightness kept after reload');
  await manager.setBrightness('kuchyn', 37); // from the Homey device
  assert.strictEqual(manager.getConfig('kuchyn').brightness, '37');
  assert(k2.querySelector('[data-summary]').textContent.includes('probudí ho pohyb: žádné čidlo nenalezeno'), k2.querySelector('[data-summary]').textContent);
  // another radio chosen on the page: its presets are offered, the old preset tile is marked
  const rsel = k2.querySelector('[data-k=radioId]');
  rsel.value = 'cradio';
  rsel.dispatchEvent(new dom.window.Event('change'));
  await sleep(200);
  assert(pageEl(k2, 0).querySelector('[data-t="4"]').textContent.includes('v rádiu není') === false, 'cradio also has a preset 3');
  assert([...pageEl(k2, 0).querySelectorAll('[data-add] option')].some(o => o.textContent === 'Preset: Stanice číslo 9'));
  rsel.value = 'none';
  rsel.dispatchEvent(new dom.window.Event('change'));
  await sleep(200);
  assert(pageEl(k2, 0).querySelector('[data-t="3"]').textContent.includes('panel nemá rádio'));
  // WC (settings of 1.0.4): one page "Světla" with the light and a radio tile; no radio in the WC
  const w = document.querySelector('section[data-node="wc"]');
  const sel = w.querySelector('[data-k=zoneId]');
  assert.strictEqual(sel.value, '');
  assert.strictEqual(sel.options[0].textContent.trim(), 'Podle zóny panelu v Homey (WC)');
  assert(w.querySelector('[data-summary]').textContent.includes('zóna panelu v Homey: WC'), w.querySelector('[data-summary]').textContent);
  assert.strictEqual(w.querySelector('[data-pname]').value, 'Světla');
  // a device deleted from Homey shows up as such
  delete access.devices().w1;
  w.querySelector('[data-k=includeSubzones]').dispatchEvent(new dom.window.Event('change'));
  await sleep(200);
  assert(pageEl(w, 0).querySelector('[data-t="0"]').textContent.includes('v Homey není'));
  // the 12 tile limit and the 4 page limit
  for (let i = 1; i <= 9; i++) add(w, 0, `d:l${i}`);
  add(w, 0, 'button');
  assert.strictEqual(tiles(w, 0).length, 12);
  assert(pageEl(w, 0).querySelector('[data-add]').disabled && pageEl(w, 0).querySelector('[data-add]').textContent.includes('nejvýš 12'));
  click(w, '[data-ed=addpage]'); click(w, '[data-ed=addpage]'); click(w, '[data-ed=addpage]');
  assert(w.querySelector('[data-ed=addpage]').disabled);
  // a panel with no zone anywhere
  const c = document.querySelector('section[data-node="chodba"]');
  assert.strictEqual(c.querySelector('[data-k=zoneId]').options[0].textContent.trim(), '— vyber místnost —');
  assert(c.querySelector('[data-summary]').textContent.includes('místnost není vybraná'));
  assert(pageEl(c, 0).querySelector('[data-ed=room]').disabled);
  // groups, all off and the text form, on the "chodba" panel
  let ch = document.querySelector('section[data-node="chodba"]');
  const zsel = ch.querySelector('[data-k=zoneId]');
  zsel.value = 'living';
  zsel.dispatchEvent(new dom.window.Event('change'));
  await sleep(200);
  add(ch, 0, 'group');
  assert(document.activeElement && document.activeElement.hasAttribute('data-gname'), 'group name focused');
  const gname = pageEl(ch, 0).querySelector('[data-t="0"] [data-gname]');
  gname.value = 'Lustr';
  gname.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  assert(pageEl(ch, 0).querySelector('[data-t="0"]').textContent.includes('skupina je prázdná'));
  const gadd = id => {
    const row = pageEl(ch, 0).querySelector('[data-t="0"]');
    const sel = row.querySelector('[data-gadd]');
    assert([...sel.options].some(o => o.value === id), `member option ${id}`);
    sel.value = id;
    click(row, '[data-ed=gadd]');
  };
  gadd('l1'); gadd('l3'); gadd('w2');
  let g = pageEl(ch, 0).querySelector('[data-t="0"]');
  assert(g.textContent.includes('skupina · 3 zař., podržením jas, barvy'), g.textContent);
  assert(![...g.querySelectorAll('[data-gadd] option')].some(o => o.value === 'l1'), 'a member is not offered twice');
  assert([...g.querySelectorAll('[data-gadd] optgroup')][0].label === 'Místnost Obývací pokoj');
  g.querySelector('[data-ed=gdel][data-m=w2]').click();
  const msel = pageEl(ch, 0).querySelector('[data-t="0"] [data-gmode]');
  msel.value = 'full';
  msel.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  // a scene: own brightness and white
  add(ch, 0, 'group');
  let sc = pageEl(ch, 0).querySelector('[data-t="1"]');
  const smode = sc.querySelector('[data-gmode]');
  smode.value = 'scene';
  smode.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  sc = pageEl(ch, 0).querySelector('[data-t="1"]');
  assert(sc.querySelector('[data-glevel]') && sc.querySelector('[data-gwhite]'), 'scene selects');
  assert.strictEqual(sc.querySelector('[data-glevel]').value, '50');
  assert.strictEqual(sc.querySelector('[data-gwhite]').value, 'warm');
  const slev = sc.querySelector('[data-glevel]');
  slev.value = '10';
  slev.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  const sname = sc.querySelector('[data-gname]');
  sname.value = 'Bílá 10 %';
  sname.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  const srow = pageEl(ch, 0).querySelector('[data-t="1"]');
  srow.querySelector('[data-gadd]').value = 'l3';
  click(srow, '[data-ed=gadd]');
  assert(pageEl(ch, 0).querySelector('[data-t="1"]').textContent.includes('scéna · 1 zař. · 10 %, teplá bílá, znovu = zhasnout'), pageEl(ch, 0).querySelector('[data-t="1"]').textContent);
  // scene tones: whites and colours, low levels
  const wsel2 = pageEl(ch, 0).querySelector('[data-t="1"] [data-gwhite]');
  assert([...wsel2.options].some(o => o.value === 'indigo' && o.textContent === 'Tmavě modrá až fialová'));
  assert([...pageEl(ch, 0).querySelectorAll('[data-t="1"] [data-glevel] option')].some(o => o.value === '2'));
  // a light with its own icon is a switch
  add(ch, 0, 'd:l2');
  const dicon = pageEl(ch, 0).querySelector('[data-t="2"] [data-dicon]');
  assert(dicon, 'icon select for a light');
  dicon.value = 'fan';
  dicon.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  assert(pageEl(ch, 0).querySelector('[data-t="2"]').textContent.includes('světlo jako vypínač'));
  add(ch, 0, 'alloff');
  assert(tiles(ch, 0)[3].includes('Zhasnout vše') && tiles(ch, 0)[3].includes('Obývací pokoj'), tiles(ch, 0)[3]);
  assert(![...pageEl(ch, 0).querySelectorAll('[data-add] option')].some(o => o.value === 'alloff'), 'all off only once');
  // all off: leave one light alone
  const offRow = () => [...pageEl(ch, 0).querySelectorAll('[data-t]')].find(r => r.querySelector('[data-xadd]'));
  assert([...offRow().querySelectorAll('[data-xadd] option')].some(o => o.value === 'l1'), 'room lights offered');
  offRow().querySelector('[data-xadd]').value = 'l1';
  click(offRow(), '[data-ed=xadd]');
  assert(offRow().textContent.includes('kromě Lustr') && offRow().textContent.includes('kromě 1'), offRow().textContent);
  assert(![...offRow().querySelectorAll('[data-xadd] option')].some(o => o.value === 'l1'));

  // one sensor twice: temperature and humidity apart
  add(ch, 0, 'd:ksensor');
  const sensorRow = () => [...pageEl(ch, 0).querySelectorAll('[data-t]')].find(r => r.querySelector('[data-scap]'));
  let scap = sensorRow().querySelector('[data-scap]');
  assert.strictEqual(scap.options[0].textContent, 'Ukazuje: teplota a vlhkost');
  scap.value = 'measure_temperature';
  scap.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  assert([...pageEl(ch, 0).querySelectorAll('[data-add] option')].some(o => o.value === 'd:ksensor'), 'the sensor is offered again');
  // an Echo picked by hand: a "Zvuk" group with volume and play / pause, the radio of the room stays
  const spk = ch.querySelector('[data-k=speakerId]');
  const echoOpt = [...spk.options].find(o => o.value === 'becho');
  assert(echoOpt && echoOpt.textContent.includes('jen hlasitost a přehrávání'), 'Echo in the speaker list');
  spk.value = 'becho';
  spk.dispatchEvent(new dom.window.Event('change'));
  await sleep(200);
  const playOpt = [...pageEl(ch, 0).querySelectorAll('[data-add] option')].find(o => o.value === 'play');
  assert(playOpt && playOpt.parentElement.label === 'Zvuk', 'play offered under Zvuk');
  spk.value = 'auto';
  spk.dispatchEvent(new dom.window.Event('change'));
  await sleep(200);
  // screen saver: on by default, a thermometer can be picked
  const ssel = ch.querySelector('[data-k=saverId]');
  assert.strictEqual(ssel.value, 'auto');
  assert([...ssel.options].some(o => o.value === 'ksensor' && o.textContent.startsWith('Hodiny a Kuchyň teploměr')), 'thermometers offered');
  ssel.value = 'ksensor';
  // the text form: show, change, apply
  click(ch, '[data-ed=jsonshow]');
  const ta = ch.querySelector('[data-jsontext]');
  const j = JSON.parse(ta.value);
  assert.deepStrictEqual(j.pages[0].tiles[0], { type: 'group', id: j.pages[0].tiles[0].id, name: 'Lustr', ids: ['l1', 'l3'], mode: 'full' });
  j.title = 'Obývák 2';
  j.wakeId = 'wpohyb';
  j.pages.push({ name: 'Druhá', tiles: [{ type: 'device', id: 'l2' }] });
  ta.value = JSON.stringify(j);
  click(ch, '[data-ed=jsonapply]');
  await sleep(200);
  assert.strictEqual(ch.querySelectorAll('[data-page]').length, 2);
  assert.strictEqual(ch.querySelector('[data-k=title]').value, 'Obývák 2');
  assert.strictEqual(ch.querySelector('[data-k=wakeId]').value, 'wpohyb');
  ta.value = '{bad';
  click(ch, '[data-ed=jsonapply]');
  assert(document.getElementById('msg').textContent.includes('není platný JSON'), document.getElementById('msg').textContent);
  ch.querySelector('button[data-act=save]').click();
  await sleep(300);
  const cc = manager.getConfig('chodba');
  assert.strictEqual(cc.title, 'Obývák 2');
  assert.strictEqual(cc.wakeId, 'wpohyb');
  assert.strictEqual(cc.saverId, 'ksensor');
  assert.strictEqual(cc.zoneId, 'living');
  assert.deepStrictEqual(cc.pages[0].tiles.map(t => t.type), ['group', 'group', 'device', 'alloff', 'device']);
  assert.deepStrictEqual(cc.pages[0].tiles[4], { type: 'device', id: 'ksensor', caps: ['measure_temperature'] });
  assert.deepStrictEqual(cc.pages[0].tiles[3], { type: 'alloff', except: ['l1'] });
  assert.deepStrictEqual(cc.pages[0].tiles[1], { type: 'group', id: cc.pages[0].tiles[1].id, name: 'Bílá 10 %', ids: ['l3'], mode: 'scene', level: 0.1, white: 'warm' });
  assert.deepStrictEqual(cc.pages[0].tiles[2], { type: 'device', id: 'l2', icon: 'fan' });
  assert.deepStrictEqual(cc.pages[0].tiles[0].ids, ['l1', 'l3']);
  assert.strictEqual(cc.pages[0].tiles[0].mode, 'full');
  assert.strictEqual(cc.pages[0].tiles[0].name, 'Lustr');
  const ch2 = document.querySelector('section[data-node="chodba"]');
  assert(ch2.querySelector('[data-summary]').textContent.includes('Stránka 1 (5), Druhá (1)'), ch2.querySelector('[data-summary]').textContent);
  // My radio stations of an Arylic Plus radio: own group in the add menu, station tiles, radio page choice
  const kr = access.devices().kradio;
  kr.capabilities.push('arylic_station');
  kr.capabilitiesObj.arylic_station = { value: null, setable: true, values: [{ id: 'r1', title: { en: 'Impuls' } }, { id: 'r2', title: { en: 'Kiss' } }] };
  let kc = document.querySelector('section[data-node="kuchyn"]');
  kc.querySelector('[data-k=radioId]').dispatchEvent(new dom.window.Event('change'));
  await sleep(200);
  kc = document.querySelector('section[data-node="kuchyn"]');
  const stGroup = [...pageEl(kc, 0).querySelectorAll('[data-add] optgroup')][0];
  assert.strictEqual(stGroup.label, 'Moje rádia');
  assert.deepStrictEqual([...stGroup.querySelectorAll('option')].map(o => o.textContent), ['Impuls', 'Kiss']);
  const kcount = pageEl(kc, 0).querySelectorAll('[data-t]').length;
  add(kc, 0, 'st:r1');
  const stRow = tiles(kc, 0)[kcount];
  assert(stRow.includes('Impuls') && stRow.includes('moje rádio'), stRow);
  assert(![...pageEl(kc, 0).querySelectorAll('[data-add] option')].some(o => o.value === 'st:r1'), 'an added station leaves the list');
  assert.strictEqual(kc.querySelector('[data-k=radioList]').value, 'auto');
  kc.querySelector('[data-k=radioList]').value = 'presets';
  kc.querySelector('button[data-act=save]').click();
  await sleep(300);
  const kcfg = manager.getConfig('kuchyn');
  assert.strictEqual(kcfg.radioList, 'presets');
  assert.deepStrictEqual(kcfg.pages[0].tiles[kcount], { type: 'station', station: 'r1' });
  kc = document.querySelector('section[data-node="kuchyn"]');
  assert.strictEqual(kc.querySelector('[data-k=radioList]').value, 'presets', 'kept after reload');
  kr.capabilitiesObj.arylic_station.values = [{ id: 'r2', title: { en: 'Kiss' } }];
  kc.querySelector('[data-k=radioId]').dispatchEvent(new dom.window.Event('change'));
  await sleep(200);
  kc = document.querySelector('section[data-node="kuchyn"]');
  assert(tiles(kc, 0)[kcount].includes('už není'), 'a station removed in Arylic Plus is marked');
  // bass and treble (Arylic Plus 2.2) and now playing
  kr.capabilities.push('arylic_bass', 'arylic_treble');
  kr.capabilitiesObj.arylic_bass = { value: 0, setable: true };
  kr.capabilitiesObj.arylic_treble = { value: 0, setable: true };
  kc.querySelector('[data-k=radioId]').dispatchEvent(new dom.window.Event('change'));
  await sleep(200);
  kc = document.querySelector('section[data-node="kuchyn"]');
  add(kc, 0, 'tone');
  add(kc, 0, 'nowplaying');
  const rows = tiles(kc, 0);
  assert(rows[rows.length - 2].includes('Basy a výšky') && rows[rows.length - 2].includes('− / +'), rows[rows.length - 2]);
  assert(rows[rows.length - 1].includes('Právě hraje') && rows[rows.length - 1].includes('celý řádek'), rows[rows.length - 1]);
  kc.querySelector('button[data-act=save]').click();
  await sleep(300);
  assert.deepStrictEqual(manager.getConfig('kuchyn').pages[0].tiles.slice(-2), [{ type: 'tone' }, { type: 'nowplaying' }]);
  // holding a sensor tile can start a flow
  kc = document.querySelector('section[data-node="kuchyn"]');
  const kpage = pageEl(kc, 0);
  const flowRow = [...kpage.querySelectorAll('[data-t]')].find(r => r.querySelector('[data-dflow]'));
  assert(flowRow, 'a flow choice on a non-light tile');
  assert(![...kpage.querySelectorAll('[data-t]')].some(r => r.textContent.includes('světlo') && r.textContent.includes('stmívatelné') && r.querySelector('[data-dflow]')), 'not on dimmable lights');
  const fsel = flowRow.querySelector('[data-dflow]');
  fsel.value = '991c641a-99a2-4756-8dd5-81a4612f5a79';
  fsel.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  kc.querySelector('button[data-act=save]').click();
  await sleep(300);
  const ft = manager.getConfig('kuchyn').pages[0].tiles[Number(flowRow.getAttribute('data-t'))];
  assert.deepStrictEqual(ft.flow, { id: '991c641a-99a2-4756-8dd5-81a4612f5a79', name: 'Zapnuti kotle 30°' });
  // identify on an offline panel shows an error, not a crash
  w.querySelector('button[data-act=identify]').click();
  await sleep(200);
  assert(document.getElementById('msg').textContent.includes('offline'), document.getElementById('msg').textContent);
  // weather: the station (found by itself), a weather page added to a panel
  const wsSel = document.getElementById('wxStation');
  assert.deepStrictEqual([...wsSel.options].map(o => o.value), ['auto', 'none', 'meteo']);
  assert.strictEqual(wsSel.options[0].textContent, 'Automaticky (Meteostanice)');
  wsSel.value = 'meteo';
  document.getElementById('wxSave').click();
  await sleep(200);
  assert.deepStrictEqual(manager.weatherSettings(), { stationId: 'meteo' });
  let wkc = document.querySelector('section[data-node="kuchyn"]');
  const pagesBefore = manager.getConfig('kuchyn').pages.length;
  wkc.querySelector('[data-ed=addweather]').click();
  wkc = document.querySelector('section[data-node="kuchyn"]');
  assert(wkc.querySelector('[data-ed=addweather]').disabled, 'only one weather page');
  assert(/Stránka počasí/.test(wkc.querySelector(`[data-page="${pagesBefore}"]`).textContent));
  wkc.querySelector('button[data-act=save]').click();
  await sleep(300);
  const wp = manager.getConfig('kuchyn').pages[pagesBefore];
  assert.deepStrictEqual(wp, { name: 'Počasí', kind: 'weather', tiles: [] });
  wkc = document.querySelector('section[data-node="kuchyn"]');
  assert(wkc.querySelector('[data-summary]').textContent.includes('Počasí (počasí)'), wkc.querySelector('[data-summary]').textContent);
  // doorbell and motion outside: each its own device, camera, time and number of pictures
  const ring = document.querySelector('[data-ev="ring"]');
  const motion = document.querySelector('[data-ev="motion"]');
  assert.deepStrictEqual([...ring.querySelectorAll('[data-e=triggerId] option')].map(o => o.value), ['none', 'bell']);
  assert.deepStrictEqual([...motion.querySelectorAll('[data-e=triggerId] option')].map(o => o.value), ['none', 'bell']);
  assert.deepStrictEqual([...ring.querySelectorAll('[data-e=cameraId] option')].map(o => o.textContent), ['Kamera zvonku', 'Kamera vchod (Domov)', 'Zvonek tlacitko (Domov)']);
  assert.strictEqual(ring.querySelector('[data-e=frames]').value, '1');
  assert.strictEqual(motion.querySelector('[data-e=frames]').value, '3');
  ring.querySelector('[data-e=triggerId]').value = 'bell';
  ring.querySelector('[data-eact=save]').click();
  await sleep(200);
  const m = document.querySelector('[data-ev="motion"]');
  m.querySelector('[data-e=triggerId]').value = 'bell';
  m.querySelector('[data-e=cameraId]').value = 'cam';
  m.querySelector('[data-e=seconds]').value = '15';
  m.querySelector('[data-eact=save]').click();
  await sleep(200);
  assert.deepStrictEqual(manager.camEventSettings('ring'), { triggerId: 'bell', cameraId: 'same', seconds: '10', frames: '1', text: 'Někdo zvoní' });
  assert.deepStrictEqual(manager.camEventSettings('motion'), { triggerId: 'bell', cameraId: 'cam', seconds: '15', frames: '3', text: 'Pohyb venku' });
  assert(document.getElementById('msg').textContent.includes('Když je venku pohyb: uloženo'), document.getElementById('msg').textContent);
  assert(/Ring dělá nový snímek/.test(document.getElementById('evNote').textContent), 'picture server runs');
  document.querySelector('[data-ev="ring"] [data-eact=test]').click();
  await sleep(200);
  assert(document.getElementById('msg').textContent.includes('žádný panel není online'), document.getElementById('msg').textContent);
  assert.deepStrictEqual(errors, []);
  console.log('settings page ok:', calls.length, 'API calls');
  await manager.stop();
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
