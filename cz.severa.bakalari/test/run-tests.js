'use strict';

/* eslint-disable no-console */
const assert = require('assert');
const path = require('path');
const Module = require('module');

// Route require('homey') to the mock runtime.
const mockPath = path.join(__dirname, 'homey-mock.js');
const origResolve = Module._resolveFilename;
Module._resolveFilename = function resolve(request, ...rest) {
  if (request === 'homey') return mockPath;
  return origResolve.call(this, request, ...rest);
};

const mock = require('./homey-mock');
const { createServer } = require('./mock-server');
const { BakalariClient, normalizeBaseUrl } = require('../lib/BakalariClient');
const tt = require('../lib/timetable');
const school = require('../lib/school');
const texts = require('../lib/texts');
const announce = require('../lib/announce');
const dash = require('../lib/dashboard');
const readout = require('../lib/readout');
const http = require('http');

function get(url, method = 'GET') {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, body, type: res.headers['content-type'] }));
    });
    req.on('error', reject);
    req.end();
  });
}
const util = require('../lib/util');

const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push([true, name]);
    console.log(`  ✓ ${name}`);
  } catch (err) {
    results.push([false, name]);
    console.log(`  ✗ ${name}\n      ${err.stack.split('\n').slice(0, 3).join('\n      ')}`);
  }
}

function nextSchoolDays(from, n) {
  const out = [];
  let d = from;
  while (out.length < n) {
    d = util.addDays(d, 1);
    const wd = util.weekday(d);
    if (wd >= 1 && wd <= 5) out.push(d);
  }
  return out;
}

(async () => {
  const today = util.localDate(new Date(), 'Europe/Prague');
  const schoolDays = nextSchoolDays(today, 4);
  const [d1, d2, d3, d4] = schoolDays;

  console.log('\nHelpers');
  await test('normalizeBaseUrl handles copied browser addresses', () => {
    assert.strictEqual(normalizeBaseUrl('bakalari.skola.cz'), 'https://bakalari.skola.cz');
    assert.strictEqual(normalizeBaseUrl('https://bakalari.skola.cz/login'), 'https://bakalari.skola.cz');
    assert.strictEqual(normalizeBaseUrl('https://www.skola.cz/bakaweb/login.aspx'), 'https://www.skola.cz/bakaweb');
    assert.strictEqual(normalizeBaseUrl('https://www.skola.cz:444/bakaweb/next/prehled.aspx?s=1'), 'https://www.skola.cz:444/bakaweb');
    assert.strictEqual(normalizeBaseUrl('https://skola.bakalari.cz/dashboard'), 'https://skola.bakalari.cz');
    assert.strictEqual(normalizeBaseUrl('https://www.skola.cz/bakaweb/'), 'https://www.skola.cz/bakaweb');
  });
  await test('date helpers', () => {
    assert.strictEqual(util.addDays('2026-12-31', 1), '2027-01-01');
    assert.strictEqual(util.diffDays('2026-11-10', '2026-11-13'), 3);
    assert.strictEqual(util.weekday('2026-11-10'), 2);
    assert.strictEqual(util.parseTime('8:05'), 485);
    assert.strictEqual(util.toNumber('2,86 '), 2.86);
    assert.strictEqual(util.stripHtml('<p>Ahoj&nbsp;<b>rodiče</b></p><p>x &amp; y</p>'), 'Ahoj rodiče\nx & y');
  });
  await test('Czech relative days', () => {
    assert.strictEqual(texts.relativeDay('cs', '2026-11-10', '2026-11-10'), 'dnes');
    assert.strictEqual(texts.relativeDay('cs', '2026-11-11', '2026-11-10'), 'zítra');
    assert.strictEqual(texts.relativeDay('cs', '2026-11-12', '2026-11-10'), 've čtvrtek');
    assert.strictEqual(texts.relativeDay('cs', '2026-11-23', '2026-11-10'), 'v pondělí 23. 11.');
  });

  console.log('\nTimetable parsing (documented sample shapes)');
  const sample = {
    Hours: [
      { Id: 3, Caption: '1', BeginTime: '8:00', EndTime: '8:45' },
      { Id: 4, Caption: '2', BeginTime: '8:55', EndTime: '9:40' },
      { Id: 5, Caption: '3', BeginTime: '10:00', EndTime: '10:45' },
      { Id: 8, Caption: '6', BeginTime: '12:40', EndTime: '13:25' },
    ],
    Days: [{
      Atoms: [
        {
          HourId: 3, SubjectId: '28', TeacherId: 'U1', RoomId: 'SR', Change: null, Theme: 'téma',
        },
        {
          HourId: 4, SubjectId: '28', TeacherId: 'U1', RoomId: 'SR', Change: { Hours: '2. - 3. hod', ChangeType: 'Canceled', Description: 'Obecná absence třídy', Time: '8:55 - 10:45', TypeName: 'Obecná absence třídy' },
        },
        {
          HourId: 5, SubjectId: '10', TeacherId: 'U1', RoomId: 'SR', Change: { Hours: '2. - 3. hod', ChangeType: 'Canceled', Description: 'Obecná absence třídy', Time: '8:55 - 10:45', TypeName: 'Obecná absence třídy' },
        },
        {
          HourId: 8, SubjectId: null, TeacherId: null, RoomId: null, Change: { Hours: '6. hod', ChangeType: 'Removed', Description: 'Vyjmuto z rozvrhu (NJ, jméno)', Time: '12:40 - 13:25', TypeName: null },
        },
      ],
      DayOfWeek: 5,
      Date: '2020-03-06T00:00:00+01:00',
      DayDescription: '',
      DayType: 'WorkDay',
    }],
    Subjects: [
      { Id: '28', Abbrev: 'ČJL ', Name: 'Český jazyk a literatura' },
      { Id: '10', Abbrev: 'M', Name: 'Matematika' },
      { Id: '30', Abbrev: 'NJ', Name: 'Německý jazyk' },
    ],
    Teachers: [{ Id: 'U1', Abbrev: 'Kr', Name: 'jméno' }],
    Rooms: [{ Id: 'SR', Abbrev: 'SR', Name: '' }],
  };
  const week = tt.normalizeWeek(sample);
  const days = tt.mergeDays([week.days]);
  await test('lessons, cancellations and subject of a removed lesson', () => {
    const day = days['2020-03-06'];
    assert.strictEqual(day.lessons.length, 4);
    assert.strictEqual(tt.activeLessons(day).length, 1);
    const removed = day.lessons.find((l) => l.hourId === 8);
    assert.strictEqual(removed.cancelled, true);
    assert.strictEqual(removed.subject, 'Německý jazyk');
    assert.strictEqual(removed.subjectAbbrev, 'NJ');
  });
  await test('one event for a multi-hour class absence, one for the removed lesson', () => {
    const events = tt.extractChangeEvents(days, '2020-01-01');
    assert.strictEqual(events.length, 2);
    const absence = events.find((e) => e.type === 'Canceled');
    assert.deepStrictEqual(absence.captions, ['2', '3']);
    assert.deepStrictEqual(absence.subjects, ['Český jazyk a literatura', 'Matematika']);
    assert.strictEqual(absence.category, 'cancelled');
  });
  await test('Czech day summary', () => {
    const s = texts.daySummary('cs', {
      name: 'Anna', date: '2020-03-06', today: '2020-03-05', day: days['2020-03-06'],
    });
    console.log(`      → ${s}`);
    assert.ok(s.startsWith('Zítra má Anna 1 hodinu, od 8:00 do 8:45.'));
    assert.ok(s.includes('6. hodina odpadá (Německý jazyk)'));
  });
  await test('morning summary with subjects, events and homework stays within 200 characters', () => {
    const lessons = [];
    const names = ['Matematika', 'Český jazyk a literatura', 'Anglický jazyk', 'Tělesná výchova', 'Přírodopis', 'Výtvarná výchova', 'Hudební výchova'];
    names.forEach((n, i) => lessons.push({
      hourId: i + 3, caption: String(i + 1), begin: `${8 + i}:00`, end: `${8 + i}:45`, subject: n, subjectAbbrev: n.slice(0, 2), room: '24', cancelled: false, change: null,
    }));
    const day = { date: '2026-11-11', dayType: 'WorkDay', description: '', lessons };
    const plain = texts.daySummary('cs', { name: 'Tomík', date: '2026-11-11', today: '2026-11-11', day });
    console.log(`      → ${plain} (${plain.length})`);
    assert.ok(plain.includes('Předměty: Matematika, Český jazyk a literatura,') && plain.length <= 200);
    lessons[3] = { ...lessons[3], cancelled: true, change: { category: 'cancelled', type: 'Canceled', description: 'Odpadlá hodina' } };
    lessons[1] = { ...lessons[1], change: { category: 'substitution', type: 'Substitution', description: 'Suplování: X' } };
    const busy = texts.daySummary('cs', {
      name: 'Tomík', date: '2026-11-11', today: '2026-11-11', day, events: [{ title: 'Divadlo – Malý princ', time: '9:00' }], homework: ['Matematika', 'Anglický jazyk'],
    });
    console.log(`      → ${busy} (${busy.length})`);
    assert.ok(busy.length <= 200);
    assert.ok(busy.includes('4. hodina odpadá'));
    assert.ok(busy.includes('Divadlo'));
  });

  console.log('\nAnnouncements');
  await test('spoken Czech details', () => {
    assert.strictEqual(announce.hoursPhrase('cs', ['5']), '5. hodina');
    assert.strictEqual(announce.hoursPhrase('cs', ['1', '2', '3']), '1. až 3. hodina');
    assert.strictEqual(announce.hoursPhrase('cs', ['2', '4']), '2. a 4. hodina');
    assert.strictEqual(announce.spokenMark('cs', { text: '1-' }), 'jednička mínus');
    assert.strictEqual(announce.spokenMark('cs', { text: '82', isPoints: true, maxPoints: 100 }), '82 ze 100 bodů');
    const ev = tt.extractChangeEvents(days, '2020-01-01').find((e) => e.type === 'Canceled');
    const s = announce.cancelledLesson('cs', { name: 'Sofie', ev, today: '2020-03-05' });
    console.log(`      → ${s}`);
    assert.strictEqual(s, 'Sofie: zítra odpadají 2. a 3. hodina, Český jazyk a literatura a Matematika, od 8:55. Důvod: Obecná absence třídy.');
    const long = announce.newMessage('cs', { name: 'Sofie', message: { title: 'Výlet', sender: 'Jana Nováková', text: 'Výlet '.repeat(80) } });
    console.log(`      → ${long} (${long.length} znaků)`);
    assert.ok(long.length <= announce.MESSAGE_MAX_LENGTH && long.endsWith('Víc v Bakalářích.'), long);
    const hw = announce.newHomework('cs', { name: 'Tomáš', homework: { subject: 'Anglický jazyk', content: 'Slovíčka '.repeat(40), due: '2020-03-06' }, today: '2020-03-05' });
    console.log(`      → ${hw} (${hw.length} znaků)`);
    assert.ok(hw.length <= 200 && hw.endsWith('Termín zítra.'), hw);
    assert.strictEqual(announce.kindMatches('important', 'change'), false);
    assert.strictEqual(announce.kindMatches('important', 'mark'), true);
    assert.strictEqual(announce.kindMatches('all', 'change'), true);
  });

  console.log('\nWall page: which day to show');
  await test('long announcements are split for the speaker at sentence ends', () => {
    const short = 'Tomík: zítra odpadá 5. hodina.';
    assert.deepStrictEqual(announce.splitForSpeech(short), [short]);
    const long = `${'První věta je docela dlouhá a má hodně slov. '.repeat(5)}Konec.`;
    const parts = announce.splitForSpeech(long, 200);
    assert.ok(parts.length >= 2);
    assert.ok(parts.every((x) => x.length <= 200));
    assert.ok(parts.slice(0, -1).every((x) => x.endsWith('.')), 'parts end with a full sentence');
    assert.strictEqual(parts.join(' '), long.trim());
    const noStops = 'slovo '.repeat(80).trim();
    assert.ok(announce.splitForSpeech(noStops, 200).every((x) => x.length <= 200 && !x.startsWith(' ')));
    const msg = announce.newMessage('cs', {
      name: 'Tomík', message: { title: 'Ředitelské volno', sender: 'Ivan Váňa', text: 'Text zprávy. '.repeat(60) },
    });
    assert.ok(msg.length <= 200 && msg.length > 150, `message length ${msg.length}`);
    assert.ok(msg.endsWith('Víc v Bakalářích.'));
  });

  await test('days off from the school calendar ("volno"), not from "volnočasová"', () => {
    const ev = (title, wholeDay = true) => ({ title, wholeDay, startDate: '2026-11-16', endDate: '2026-11-16' });
    assert.ok(tt.isDayOffEvent(ev('volno vyhlášené ředitelem školy')));
    assert.ok(tt.isDayOffEvent(ev('Ředitelské volno')));
    assert.ok(tt.isDayOffEvent(ev('Podzimní prázdniny')));
    assert.ok(tt.isDayOffEvent(ev('Den volna')));
    assert.ok(!tt.isDayOffEvent(ev('Volnočasová aktivita')));
    assert.ok(!tt.isDayOffEvent(ev('Ředitelské volno', false)), 'only whole-day events');
    const lesson = { hour: '1', subject: 'M', begin: '8:00', end: '8:45', cancelled: false, change: { description: 'Zkrácená výuka' } };
    const days = { '2026-11-16': { date: '2026-11-16', dayType: 'WorkDay', description: '', lessons: [lesson] } };
    const out = tt.applyEventDaysOff(days, [ev('volno vyhlášené ředitelem školy')]);
    assert.strictEqual(tt.activeLessons(out['2026-11-16']).length, 0);
    assert.strictEqual(out['2026-11-16'].description, 'volno vyhlášené ředitelem školy');
    assert.strictEqual(days['2026-11-16'].lessons.length, 1, 'stored timetable stays untouched');
    const s = texts.daySummary('cs', { name: 'Tomík', date: '2026-11-16', today: '2026-11-15', day: out['2026-11-16'] });
    assert.ok(/nemá Tomík vyučování \(volno vyhlášené ředitelem školy\)/.test(s), s);
  });

  await test('read-out: next school day with timetable, changes, homework and PE kit', () => {
    assert.strictEqual(readout.nextReadDate('2026-11-13'), '2026-11-16', 'Friday → Monday');
    assert.strictEqual(readout.nextReadDate('2026-11-14'), '2026-11-16', 'Saturday → Monday');
    assert.strictEqual(readout.nextReadDate('2026-11-10'), '2026-11-11');
    const L = (caption, subject, begin, end, change = null) => ({
      caption, subject, subjectAbbrev: '', begin, end, room: '', change, cancelled: !!(change && change.category === 'cancelled'),
    });
    const day = {
      date: '2026-11-11',
      dayType: 'WorkDay',
      description: '',
      lessons: [
        L('1', 'Matematika', '8:00', '8:45'),
        L('2', 'Český jazyk', '8:55', '9:40', { category: 'substitution', description: 'Suplování' }),
        L('3', 'Tělesná výchova', '10:00', '10:45'),
        L('4', 'Fyzika', '10:55', '11:40', { category: 'cancelled', description: 'Odpadlá hodina' }),
      ],
    };
    const t = readout.nextDayText('cs', {
      name: 'Sofinka', date: '2026-11-11', today: '2026-11-10', day, events: [{ title: 'Divadlo', time: '12:00' }], homework: [{ subject: 'Matematika', content: 'Str. 25, cvičení 3.' }],
    });
    console.log(`      📖 ${t}`);
    assert.ok(t.startsWith('Zítra má Sofinka 3 hodiny, od 8:00 do 10:45.'), t);
    assert.ok(t.includes('Rozvrh: 1. Matematika, 2. Český jazyk, 3. Tělesná výchova.'));
    assert.ok(t.includes('4. hodina odpadá (Fyzika)') && t.includes('2. hodina se supluje (Český jazyk)'));
    assert.ok(t.includes('Akce: Divadlo od 12:00.') && t.includes('Úkoly k odevzdání: Matematika – Str. 25, cvičení 3.'));
    assert.ok(t.endsWith('Nezapomeň cvičební úbor na tělocvik.'));
    const noPe = { ...day, lessons: [L('1', 'Matematika', '8:00', '8:45'), L('2', 'Tělesná výchova', '8:55', '9:40', { category: 'cancelled', description: 'Odpadlá hodina' })] };
    assert.ok(!readout.nextDayText('cs', { name: 'Tomík', date: '2026-11-11', today: '2026-11-10', day: noPe }).includes('úbor'), 'no PE kit when PE is cancelled');
    const off = readout.nextDayText('cs', {
      name: 'Tomík', date: '2026-11-16', today: '2026-11-13', day: { date: '2026-11-16', dayType: 'DirectorDay', description: 'ředitelské volno', lessons: [] },
    });
    assert.strictEqual(off, 'V pondělí nemá Tomík vyučování (ředitelské volno).');
  });

  await test('read-out: today\'s news with the full message, split for the speaker', () => {
    const now = Date.now();
    const today = util.localDate(new Date(now), 'Europe/Prague');
    const body = 'Vážení rodiče, posíláme podrobnosti k výletu. '.repeat(12).trim();
    const t = readout.todayText('cs', {
      name: 'Tomík',
      today,
      tz: 'Europe/Prague',
      marks: [{ subject: 'Fyzika', text: '2-', typeNote: 'písemka', caption: 'Pohyb', editTime: now }, { subject: 'Dějepis', text: '1', editTime: now - 3 * 24 * 3600e3 }],
      homeworks: [{ subject: 'Matematika', content: 'Pracovní list', due: util.addDays(today, 1), assigned: today }],
      messages: [{ title: 'Výlet', sender: 'Ivan Váňa', text: body, sentTime: now, type: 'GeneralMessage' }],
    });
    assert.ok(t.startsWith('Tomík – dnešní novinky. Známka: Fyzika – dvojka mínus, písemka, Pohyb.'), t);
    assert.ok(!t.includes('Dějepis'), 'only marks entered today');
    assert.ok(t.includes('Nový úkol: Matematika – Pracovní list, termín zítra.'));
    assert.ok(t.includes(`Zpráva, píše Ivan Váňa: Výlet. ${body}`), 'message read in full');
    const parts = announce.splitForSpeech(t, 200);
    assert.ok(parts.length >= 3 && parts.every((x) => x.length <= 200));
    assert.strictEqual(readout.todayText('cs', { name: 'Sofinka', today, tz: 'Europe/Prague' }), 'Sofinka: dnes žádné nové známky, úkoly ani zprávy.');
  });

  await test('homework colours on the wall page: >2 days green, 2 days orange, tomorrow red', () => {
    const t = '2026-11-10';
    assert.strictEqual(dash.homeworkLevel('2026-11-14', t), 'ok');
    assert.strictEqual(dash.homeworkLevel('2026-11-13', t), 'ok');
    assert.strictEqual(dash.homeworkLevel('2026-11-12', t), 'warn');
    assert.strictEqual(dash.homeworkLevel('2026-11-11', t), 'urgent');
    assert.strictEqual(dash.homeworkLevel('2026-11-10', t), 'urgent');
    assert.strictEqual(dash.homeworkLevel('', t), 'none');
  });

  await test('until 12:00 today, from 12:00 the next school day (weekend skipped)', () => {
    const lesson = { hourId: 3, caption: '1', begin: '8:00', end: '8:45', subject: 'M', subjectAbbrev: 'M', cancelled: false, change: null };
    const mk = (date) => ({ date, dayType: 'WorkDay', description: '', lessons: [lesson] });
    const d = { '2026-11-13': mk('2026-11-13'), '2026-11-16': mk('2026-11-16') }; // Fri, Mon
    const at = (iso) => dash.pickDate(d, iso.slice(0, 10), Number(iso.slice(11, 13)) * 60 + Number(iso.slice(14, 16)));
    assert.strictEqual(at('2026-11-13T11:59'), '2026-11-13');
    assert.strictEqual(at('2026-11-13T12:00'), '2026-11-16');
    assert.strictEqual(at('2026-11-14T09:00'), '2026-11-16');
  });

  console.log('\nMarks');
  await test('marks newest first, plain average of 1–5 subjects only', () => {
    const r = school.normalizeMarks({
      Subjects: [
        {
          Subject: { Name: 'Čeština', Abbrev: 'ČJ' },
          AverageText: '2,86 ',
          Marks: [
            {
              Id: 'a', MarkText: '3', EditDate: '2020-02-17T08:33:00+01:00', MarkDate: '2020-01-28T00:00:00+01:00', Weight: 5,
            },
            {
              Id: 'b', MarkText: '2', EditDate: '2020-02-20T07:36:00+01:00', MarkDate: '2020-02-13T00:00:00+01:00', Weight: 3,
            },
          ],
        },
        {
          Subject: { Name: 'Matematika', Abbrev: 'M' },
          AverageText: '0,85 ',
          Marks: [{
            Id: 'c', MarkText: '82', IsPoints: true, MaxPoints: 100, EditDate: '2020-02-06T13:13:00+01:00', Weight: null,
          }],
        },
      ],
    });
    assert.deepStrictEqual(r.marks.map((m) => m.id), ['b', 'a', 'c']);
    assert.strictEqual(r.overall, 2.86);
    assert.strictEqual(school.formatMark(r.marks[2]), '82/100');
  });

  console.log('\nClient against a fake Bakaláři server');
  const { server, state } = createServer({ schoolDays });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${server.address().port}/bakaweb`;

  await test('wrong password is reported as an auth error', async () => {
    const c = new BakalariClient({ baseUrl, username: 'anna', password: 'spatne' });
    await assert.rejects(() => c.loginWithPassword(), (err) => err.code === 'auth');
  });
  await test('login, 401 → refresh with rotated token, dead refresh → password', async () => {
    let saved = null;
    const c = new BakalariClient({
      baseUrl: `${baseUrl}/login`, username: 'anna', password: 'heslo', onTokens: async (t) => { saved = t; },
    });
    const user = await c.getUser();
    assert.strictEqual(user.UserUID, 'UID-ANNA');
    assert.strictEqual(saved.refreshToken, state.lastRefresh);

    state.validAccess.clear(); // server forgot the access token
    await c.getMarks();
    assert.strictEqual(state.refreshLogins, 1);
    assert.strictEqual(saved.refreshToken, state.lastRefresh, 'newest refresh token persisted');

    state.validAccess.clear();
    state.validRefresh.clear(); // refresh token expired too
    await c.getMarks();
    assert.strictEqual(state.passwordLogins, 2);
  });

  console.log('\nHomey driver + device simulation');
  const homey = mock.createHomey();
  homey.settings.set('dashboard_port', 18766);
  const App = require('../app');
  // the app's announcement queue gets real (immediate) timers; device timers stay manual
  const app = new App({ ...homey, setTimeout: (fn) => setImmediate(fn) });
  await app.onInit();
  homey.app = app;
  const Driver = require('../drivers/student/driver');
  const Device = require('../drivers/student/device');
  const driver = new Driver(homey);
  await driver.onInit();
  homey.drivers.register('student', driver);

  // pairing
  const handlers = {};
  await driver.onPair({ setHandler: (name, fn) => { handlers[name] = fn; } });
  await test('pairing rejects a wrong password with a readable message', async () => {
    await assert.rejects(() => handlers.login({ url: baseUrl, username: 'anna', password: 'x' }), /wrong username or password/);
  });
  await handlers.login({ url: `${baseUrl}/next/prehled.aspx`, username: 'anna', password: 'heslo' });
  const [paired] = await handlers.list_devices();
  await test('pairing returns the student device', () => {
    assert.strictEqual(paired.name, 'Anna Severová');
    assert.strictEqual(paired.data.id, 'UID-ANNA');
    assert.strictEqual(paired.store.baseUrl, baseUrl);
    assert.ok(paired.store.tokens.refreshToken);
    assert.strictEqual(paired.settings.class_name, '5.A');
  });

  const driverDef = mock.manifest.drivers.find((d) => d.id === 'student');
  const defaults = {};
  for (const group of driverDef.settings) for (const s of group.children) defaults[s.id] = s.value;
  const device = new Device({
    homey,
    driver,
    name: 'Severová Anna',
    data: paired.data,
    store: paired.store,
    settings: { ...defaults, ...paired.settings },
    capabilities: driverDef.capabilities,
  });
  await device.onInit();
  driver._devices.push(device);
  const card = (type, id) => homey.cards[`${type}:${id}`];
  const firedCount = () => Object.values(homey.cards).reduce((n, c) => n + c.fired.length, 0);

  await test('first poll fills capabilities without firing triggers', async () => {
    await device.poll();
    assert.strictEqual(firedCount(), 0);
    assert.deepStrictEqual(device.errors, []);
    assert.strictEqual(device.getCapabilityValue('bakalari_average'), 1.86);
    assert.strictEqual(device.getCapabilityValue('bakalari_last_mark'), 'M: 3-');
    assert.strictEqual(device.getCapabilityValue('bakalari_unread_messages'), 0);
    assert.strictEqual(device.getCapabilityValue('bakalari_open_homework'), 1);
    assert.strictEqual(typeof device.getCapabilityValue('bakalari_next_lesson'), 'string');
    console.log(`      next lesson: ${device.getCapabilityValue('bakalari_next_lesson')}`);
  });

  state.round = 2;
  await test('second poll fires cancelled lesson, changes, day off, mark, message, homework', async () => {
    await device.poll();
    assert.deepStrictEqual(device.errors, []);
    const cancelled = card('triggers', 'lesson_cancelled').fired.map((f) => f.tokens);
    assert.strictEqual(cancelled.length, 2);
    const c1 = cancelled.find((t) => t.hours === '5. hod');
    const wd1 = util.weekday(d1);
    assert.strictEqual(c1.subject, ['Matematika', 'Český jazyk', 'Anglický jazyk', 'Tělesná výchova', 'Fyzika', 'Německý jazyk'][(wd1 + 7) % 6]);
    assert.strictEqual(c1.time, '11:50 - 12:35');
    assert.strictEqual(c1.days_ahead, util.diffDays(today, d1));
    assert.strictEqual(c1.student, 'Anna');
    const c2 = cancelled.find((t) => t.hours === '3. hod');
    const wd2 = util.weekday(d2);
    const expected2 = ['Matematika', 'Český jazyk', 'Anglický jazyk', 'Tělesná výchova', 'Fyzika', 'Německý jazyk'][(wd2 + 5) % 6];
    assert.strictEqual(c2.subject, expected2, 'removed lesson keeps the subject seen before');
    console.log(`      lesson_cancelled: ${cancelled.map((t) => `${t.day} ${t.hours} ${t.subject} – ${t.description}`).join(' | ')}`);

    const changed = card('triggers', 'timetable_changed').fired;
    assert.deepStrictEqual(changed.map((f) => f.state.category).sort(), ['cancelled', 'cancelled', 'substitution']);
    assert.ok(changed.some((f) => f.tokens.type === 'suplování'));

    const dayOff = card('triggers', 'day_off').fired.map((f) => f.tokens);
    assert.strictEqual(dayOff.length, 1);
    assert.strictEqual(dayOff[0].reason, 'Ředitelské volno');

    const marks = card('triggers', 'new_mark').fired.map((f) => f.tokens);
    assert.strictEqual(marks.length, 1);
    assert.strictEqual(marks[0].subject, 'Fyzika');
    assert.strictEqual(marks[0].weight, 5);
    assert.strictEqual(device.getCapabilityValue('bakalari_average'), 1.43);

    const msgs = card('triggers', 'new_message').fired.map((f) => f.tokens);
    assert.strictEqual(msgs.length, 1);
    assert.strictEqual(msgs[0].text, 'Schůzky budou ve čtvrtek.');

    const hw = card('triggers', 'new_homework').fired.map((f) => f.tokens);
    assert.strictEqual(hw.length, 1);
    assert.strictEqual(hw[0].content, 'Naučit se slovíčka');
  });

  await test('one announcement per event through the shared card, important filter skips substitutions', async () => {
    await new Promise((r) => setTimeout(r, 50)); // let the queue drain
    const fired = card('triggers', 'announcement').fired;
    assert.strictEqual(fired.length, 7);
    assert.ok(fired.every((f) => f.tokens.student === 'Anna'));
    const kinds = fired.map((f) => f.state.kind).sort();
    assert.deepStrictEqual(kinds, ['cancelled', 'cancelled', 'cancelled', 'change', 'homework', 'mark', 'message']);
    const listener = card('triggers', 'announcement').runListener;
    const important = [];
    for (const f of fired) if (await listener({ kind: 'important' }, f.state)) important.push(f.tokens.announcement);
    assert.strictEqual(important.length, 6);
    for (const a of important) console.log(`      🔊 ${a}`);
  });

  await test('wall page server: page, data, rotation, read-only', async () => {
    const base = 'http://127.0.0.1:18766';
    const page = await get(`${base}/`);
    assert.strictEqual(page.status, 200);
    assert.ok(page.body.includes('Bakaláři – lednice'));
    const rot = await get(`${base}/stridani`);
    assert.ok(rot.status === 200 && rot.body.includes(':8765/'));
    const cfg = JSON.parse((await get(`${base}/config`)).body);
    assert.deepStrictEqual(cfg.pages, [{ url: '/', seconds: 30 }, { url: null, seconds: 30 }], 'one child → shared page + PoGo');
    assert.ok((await get(`${base}/?dite=1`)).body.includes('dite='));
    assert.strictEqual((await get(`${base}/data`, 'POST')).status, 405);
    assert.strictEqual((await get(`${base}/../../etc/passwd`)).status, 404);
    const data = JSON.parse((await get(`${base}/data`)).body);
    assert.strictEqual(data.students.length, 1);
    const s = data.students[0];
    assert.strictEqual(s.name, 'Anna');
    assert.ok(s.day.lessons.length > 0);
    assert.ok(s.alerts.some((a) => a.kind === 'cancelled'));
    assert.ok(s.alerts.some((a) => a.kind === 'event' && a.text.includes('Exkurze do muzea')));
    assert.ok(s.alerts.some((a) => a.kind === 'dayoff'));
    assert.strictEqual(s.homework.length, 2);
    console.log(`      ${s.day.title} (${s.day.subtitle}): ${s.day.summary}`);
    for (const a of s.alerts) console.log(`      ! ${a.when}: ${a.text}`);
    const st = homey.settings.get('status_dashboard');
    assert.strictEqual(st.rotateUrl, 'http://127.0.0.1:18766/stridani');
  });

  await test('rotation: each child on its own page, then PoGo, 30 s each', async () => {
    const extra = { getDashboardData: () => device.getDashboardData() };
    driver._devices.push(extra);
    try {
      const cfg = app.getRotateConfig();
      assert.deepStrictEqual(cfg.pages, [
        { url: '/?dite=1', seconds: 30 }, { url: '/?dite=2', seconds: 30 }, { url: null, seconds: 30 },
      ]);
      homey.settings.set('rotate_layout', 'together');
      homey.settings.set('rotate_page_seconds', 45);
      assert.deepStrictEqual(app.getRotateConfig().pages, [{ url: '/', seconds: 45 }, { url: null, seconds: 45 }]);
    } finally {
      driver._devices.pop();
      homey.settings.set('rotate_layout', 'per_student');
      homey.settings.set('rotate_page_seconds', 30);
    }
  });

  await test('third poll with the same data fires nothing new', async () => {
    const before = firedCount();
    await device.poll();
    assert.strictEqual(firedCount(), before);
  });

  state.round = 4;
  await test('calendar "volno" → day off announced once; message read before the poll still announced as one', async () => {
    const dayOffBefore = card('triggers', 'day_off').fired.length;
    const annBefore = card('triggers', 'announcement').fired.length;
    await device.poll();
    await new Promise((r) => setTimeout(r, 50));
    assert.deepStrictEqual(device.errors, []);
    const dayOff = card('triggers', 'day_off').fired.slice(dayOffBefore).map((f) => f.tokens);
    assert.strictEqual(dayOff.length, 1);
    assert.strictEqual(dayOff[0].reason, 'volno vyhlášené ředitelem školy');
    assert.strictEqual(dayOff[0].days_ahead, util.diffDays(today, d4));
    assert.strictEqual(device._days()[d4].lessons.length, 0);
    assert.ok(device.getStoreValue('days')[d4].lessons.length > 0, 'raw timetable kept');

    const msgs = card('triggers', 'new_message').fired.map((f) => f.tokens);
    assert.strictEqual(msgs.length, 2, 'message 102 found although the unread count did not change');
    assert.strictEqual(msgs[1].title, 'Ředitelské volno');

    const ann = card('triggers', 'announcement').fired.slice(annBefore);
    const msgParts = ann.filter((f) => f.state.kind === 'message').map((f) => f.tokens.announcement);
    assert.strictEqual(msgParts.length, 1, 'long message = one announcement');
    assert.ok(msgParts[0].length <= 200 && msgParts[0].endsWith('Víc v Bakalářích.'), msgParts[0]);
    for (const a of ann) console.log(`      🔊 [${a.state.kind}] ${a.tokens.announcement}`);

    const view = device.getDashboardData();
    const forD4 = view.alerts.filter((a) => a.date === d4);
    assert.deepStrictEqual(forD4.map((a) => a.kind), ['dayoff'], 'day off listed once');
  });

  await test('"Read out" action: today\'s news and the next school day go out in parts ≤ 200 characters', async () => {
    const rc = card('triggers', 'readout');
    const before = rc.fired.length;
    assert.strictEqual(await card('actions', 'read_out').runListener({ device, what: 'today' }), true);
    await new Promise((r) => setTimeout(r, 50));
    const today = rc.fired.slice(before).map((f) => f.tokens);
    assert.ok(today.length >= 2, 'several parts');
    assert.ok(today.every((x) => x.text.length <= 200 && x.student === 'Anna' && x.parts === today.length));
    assert.deepStrictEqual(today.map((x) => x.part), today.map((x, i) => i + 1));
    const whole = today.map((x) => x.text).join(' ');
    assert.ok(whole.includes('Fyzika – dvojka mínus'), whole);
    assert.ok(whole.includes('Matematika – Pracovní list – zlomky, obě strany'), whole);
    assert.ok(whole.includes('Děkujeme za pochopení.'), 'the whole message is read');
    console.log(`      📖 today (${today.length} parts): ${whole}`);

    const mid = rc.fired.length;
    await card('actions', 'read_out').runListener({ device, what: 'next' });
    await new Promise((r) => setTimeout(r, 50));
    const next = rc.fired.slice(mid).map((f) => f.tokens.text).join(' ');
    assert.ok(/^(Zítra|V pondělí) má Anna \d+ hodin/.test(next), next);
    assert.ok(next.includes('Rozvrh: '));
    console.log(`      📖 next: ${next}`);
    assert.strictEqual(card('triggers', 'announcement').fired.filter((f) => f.tokens.announcement === undefined).length, 0);
  });

  await test('fourth poll with the same data fires nothing new', async () => {
    const before = firedCount();
    await device.poll();
    await new Promise((r) => setTimeout(r, 50));
    assert.strictEqual(firedCount(), before);
  });

  await test('Flow run listeners', async () => {
    const changedCard = card('triggers', 'timetable_changed');
    assert.strictEqual(await changedCard.runListener({ type: 'any' }, { category: 'room' }), true);
    assert.strictEqual(await changedCard.runListener({ type: 'cancelled' }, { category: 'substitution' }), false);
    const tomorrow = util.addDays(today, 1);
    const hasCancelled = await card('conditions', 'has_cancelled').runListener({ device, day: 'tomorrow' });
    assert.strictEqual(hasCancelled, tomorrow === d1 || tomorrow === d2);
    const ac = await card('conditions', 'has_subject').autocompleteListeners.subject('fyz', { device });
    assert.strictEqual(ac[0].name, 'Fyzika');
    const tv = await card('conditions', 'has_subject').runListener({ device, subject: { name: 'Tělesná výchova', id: 'Tělesná výchova' }, day: 'tomorrow' });
    assert.strictEqual(typeof tv, 'boolean');
    const summary = await card('actions', 'day_summary').runListener({ device, day: 'next' });
    assert.ok(typeof summary.summary === 'string' && summary.summary.length > 10);
    console.log(`      summary (next): ${summary.summary}`);
    const s2 = await card('actions', 'day_summary').runListener({ device, day: 'tomorrow' });
    console.log(`      summary (tomorrow): ${s2.summary}`);
    const s3 = device.buildSummary('today');
    console.log(`      summary (today): ${s3}`);
    await device._updateLiveCapabilities();
    assert.strictEqual(device.getCapabilityValue('bakalari_summary_today'), s3);
    assert.strictEqual(device.getCapabilityValue('bakalari_summary_next'), summary.summary);
  });

  await test('tokens survive a server restart (refresh token persisted in the store)', async () => {
    assert.strictEqual(device.getStoreValue('tokens').refreshToken, state.lastRefresh);
  });

  await test('wrong stored password → device unavailable with repair hint', async () => {
    state.validAccess.clear();
    state.validRefresh.clear();
    await device.setStoreValue('password', 'zmeneno');
    device._createClient();
    await assert.rejects(() => device.poll());
    assert.strictEqual(device.getAvailable(), false);
    assert.ok(/Repair/.test(device._unavailableMessage));
  });

  server.close();
  await app.dashboard.stop();
  const failed = results.filter((r) => !r[0]);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  process.exit(failed.length ? 1 : 0);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
