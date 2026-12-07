const path = require('path');
// Settings page test in a fake browser: npm i --no-save jsdom, then node test/settings.test.js
// (or node test/settings.test.js <folder that holds node_modules/jsdom>)
const { JSDOM } = require(process.argv[2] ? path.join(process.argv[2], 'node_modules/jsdom') : 'jsdom');
const root = path.join(__dirname, '..');
const fs = require('fs');
const locales = require(path.join(root, 'locales/cs.json'));
const html = fs.readFileSync(path.join(root, 'settings/index.html'), 'utf8').replace('<script type="text/javascript" src="/homey.js" data-origin="settings"></script>', '');
const dom = new JSDOM(html, { runScripts: 'dangerously' });
const w = dom.window;
let stations = [{ id: 'a', name: 'Impuls', url: 'https://i/x', logo: '' }];
let lineIn = {};
const calls = [];
const Homey = {
  __: (k, t) => { let v = k.split('.').reduce((o, x) => (o ? o[x] : undefined), locales); if (typeof v !== 'string') return k; Object.entries(t || {}).forEach(([a, b]) => { v = v.replace(`__${a}__`, b); }); return v; },
  ready: () => calls.push(['ready']),
  api: (m, p, body, cb) => {
    calls.push([m, p, body && JSON.parse(JSON.stringify(body))]);
    setTimeout(() => {
      if (m === 'GET' && p === '/stations') return cb(null, stations);
      if (m === 'GET' && p === '/devices') return cb(null, [{ id: 'k1', name: 'Kuchyň', available: true }, { id: 'b1', name: 'Koupelna', available: false }]);
      if (m === 'PUT' && p === '/linein') { lineIn = body.lineIn; return cb(null, lineIn); }
      if (m === 'PUT') { stations = body.stations.map((s, i) => ({ id: s.id || `n${i}`, ...s })); return cb(null, stations); }
      if (m === 'GET' && p.startsWith('/search')) return cb(null, [{ name: 'Radio Kiss', url: 'https://k/x', logo: '', country: 'CZ', codec: 'MP3', bitrate: 128 }, { name: 'Impuls dup', url: 'https://i/x' }]);
      if (m === 'POST' && p === '/import') { stations.push({ id: 'z', name: 'Z', url: 'https://z/', logo: '' }); return cb(null, { added: 1, total: stations.length, report: [{ device: 'Kuchyň', presets: 6, usable: 1 }, { device: 'Koupelna', error: 'timeout' }] }); }
      if (m === 'POST' && p === '/test') return cb(null, { ok: true });
      if (m === 'GET' && p === '/linein') return cb(null, lineIn);
      if (m === 'PUT' && p === '/linein') { lineIn = body.lineIn; return cb(null, lineIn); }
      cb(new Error('unknown'));
    }, 0);
  },
};
const wait = () => new Promise(r => setTimeout(r, 20));
(async () => {
  w.onHomeyReady(Homey);
  await wait();
  const $ = id => w.document.getElementById(id);
  const text = el => el.textContent.replace(/\s+/g, ' ').trim();
  console.log('title:', text(w.document.querySelector('h1')));
  console.log('devices:', [...$('device').options].map(o => o.textContent).join(' | '));
  console.log('list rows:', $('stations').children.length, 'empty hidden:', $('empty').hidden);
  $('query').value = 'kiss'; $('searchBtn').click(); await wait();
  console.log('results:', [...$('results').children].map(text).join(' || '));
  $('results').children[0].querySelector('button.add').click(); await wait();
  console.log('after add:', stations.map(s => s.name).join(', '), '| status:', text($('status')));
  console.log('results now:', [...$('results').children].map(text).join(' || '));
  $('stations').children[1].querySelectorAll('button')[1].click(); await wait(); // up
  console.log('after move up:', stations.map(s => s.name).join(', '));
  const nameInput = $('stations').children[0].querySelector('input');
  nameInput.value = 'Kiss'; nameInput.dispatchEvent(new w.Event('change')); await wait();
  console.log('after rename:', stations.map(s => s.name).join(', '));
  $('stations').children[0].querySelectorAll('button')[0].click(); await wait();
  console.log('test call:', JSON.stringify(calls.filter(c => c[1] === '/test').pop()), '|', text($('status')));
  $('newUrl').value = 'ftp://x'; $('addBtn').click(); await wait();
  console.log('bad url:', text($('status')));
  $('newName').value = 'Vlastní'; $('newUrl').value = 'http://my/stream'; $('addBtn').click(); await wait();
  console.log('manual:', stations.map(s => s.name).join(', '));
  $('importBtn').click(); await wait(); await wait();
  console.log('import:', $('importStatus').textContent.replace(/\n/g, ' / '));
  $('stations').children[0].querySelectorAll('button')[3].click(); await wait();
  console.log('after remove:', stations.map(s => s.name).join(', '));
  console.log('ready called:', calls.some(c => c[0] === 'ready'));
  const rows = $('lineIn').querySelectorAll('.st');
  console.log('linein rows:', rows.length, [...rows[0].querySelectorAll('option')].map(o => o.textContent).join(' | '));
  const sel = rows[0].querySelector('select');
  sel.value = 'b1'; sel.dispatchEvent(new w.Event('change')); await wait();
  const nm = $('lineIn').querySelectorAll('.st')[0].querySelector('input');
  nm.value = 'Centrální rádio'; nm.dispatchEvent(new w.Event('change')); await wait();
  console.log('linein saved:', JSON.stringify(lineIn), '| name shown:', !$('lineIn').querySelectorAll('.st')[0].querySelector('input').hidden);
})();
