'use strict';

/* eslint-disable no-console */
// Renders the wall page with demo data for two children (screenshots for review).
// Usage: node test/render-dashboard.js <output-dir>

const path = require('path');
const DashboardServer = require('../lib/DashboardServer');
const tt = require('../lib/timetable');
const dash = require('../lib/dashboard');
const util = require('../lib/util');

const out = process.argv[2] || path.join(__dirname, 'shots');
const TZ = 'Europe/Prague';

function week(dateFrom, plan, overrides = {}) {
  const subjects = [
    ['1', 'ČJ', 'Český jazyk'], ['2', 'M', 'Matematika'], ['3', 'AJ', 'Anglický jazyk'], ['4', 'PŘ', 'Přírodopis'],
    ['5', 'TV', 'Tělesná výchova'], ['6', 'VV', 'Výtvarná výchova'], ['7', 'D', 'Dějepis'], ['8', 'F', 'Fyzika'], ['9', 'Z', 'Zeměpis'], ['10', 'HV', 'Hudební výchova'],
  ].map(([Id, Abbrev, Name]) => ({ Id, Abbrev, Name }));
  const hours = [
    ['1', '8:00', '8:45'], ['2', '8:55', '9:40'], ['3', '10:00', '10:45'], ['4', '10:55', '11:40'], ['5', '11:50', '12:35'], ['6', '12:45', '13:30'], ['7', '13:40', '14:25'], ['8', '14:35', '15:20'],
  ].map(([Caption, BeginTime, EndTime], i) => ({
    Id: i + 3, Caption, BeginTime, EndTime,
  }));
  const wd = util.weekday(dateFrom);
  const monday = util.addDays(dateFrom, wd === 0 ? -6 : 1 - wd);
  const days = [];
  for (let i = 0; i < 5; i++) {
    const date = util.addDays(monday, i);
    const ids = plan[i];
    const atoms = ids.map((sid, h) => ({
      HourId: h + 3, SubjectId: sid, TeacherId: 'U1', RoomId: 'R1', Change: null,
    }));
    const o = overrides[date] || {};
    for (const [h, change] of Object.entries(o.changes || {})) {
      atoms[h].Change = change;
      if (change.ChangeType === 'Removed') atoms[h].SubjectId = null;
    }
    days.push({
      Date: `${date}T00:00:00+01:00`, DayType: o.dayType || 'WorkDay', DayDescription: o.description || '', Atoms: o.dayType ? [] : atoms,
    });
  }
  return tt.normalizeWeek({
    Hours: hours, Days: days, Subjects: subjects, Teachers: [{ Id: 'U1', Abbrev: 'No', Name: 'Nováková' }], Rooms: [{ Id: 'R1', Abbrev: '24', Name: '' }],
  }).days;
}

const now = new Date();
const today = util.localDate(now, TZ);
const tomorrow = util.addDays(today, 1);
const in2 = util.addDays(today, 2);
const in3 = util.addDays(today, 3);

function daysFor(planA, overrides) {
  return tt.mergeDays([week(today, planA, overrides), week(util.addDays(today, 7), planA, overrides)]);
}

const sofieDays = daysFor([
  ['1', '2', '3', '4', '5'], ['2', '1', '6', '6', '3'], ['1', '2', '4', '10', '5'], ['2', '1', '3', '9'], ['1', '2', '6', '4'],
], {
  [today]: { changes: { 3: { ChangeType: 'Canceled', Description: 'Odpadlá hodina', Hours: '4. hod', Time: '10:55 - 11:40' } } },
  [tomorrow]: { changes: { 1: { ChangeType: 'Substitution', Description: 'Suplování: Dvořák Petr, 24 (No, 24)', Hours: '2. hod', Time: '8:55 - 9:40' } } },
});
const eight = ['2', '1', '3', '7', '8', '9', '5', '5'];
const tomasDays = daysFor([eight, eight, eight, eight, eight], {
  [today]: { changes: { 0: { ChangeType: 'Canceled', Description: 'Zrušeno (Zsv, Váňa Ivan)', Hours: '1. hod', Time: '8:00 - 8:45' } } },
  [tomorrow]: {
    changes: {
      4: { ChangeType: 'Removed', Description: 'Přesun na pátek, 6. hod (F, Novák)', Hours: '5. hod', Time: '11:50 - 12:35' },
      6: { ChangeType: 'Canceled', Description: 'Zrušeno (Tv, Novák Karel)', Hours: '7. hod', Time: '13:40 - 14:25' },
      7: { ChangeType: 'Canceled', Description: 'Zrušeno (Tv, Novák Karel)', Hours: '8. hod', Time: '14:35 - 15:20' },
    },
  },
  [in2]: { changes: { 1: { ChangeType: 'RoomChanged', Description: 'jiná učebna (J28)', Hours: '2. hod', Time: '8:55 - 9:40' } } },
  [in3]: { dayType: 'DirectorDay', description: 'Ředitelské volno' },
});

const students = () => [
  dash.buildStudentView({
    name: 'Sofie',
    className: '4.B',
    days: sofieDays,
    homeworks: [
      { id: '1', subject: 'Matematika', content: 'Pracovní sešit str. 24, cvičení 3 a 4', due: tomorrow, done: false, closed: false },
      { id: '2', subject: 'Anglický jazyk', content: 'Naučit se slovíčka z lekce 5 (zvířata)', due: in2, done: false, closed: false },
    ],
    events: [{ id: 'e', title: 'Divadlo – Malý princ', startDate: in2, endDate: in2, start: `${in2}T09:00:00+01:00`, end: `${in2}T11:30:00+01:00`, wholeDay: false }],
    now,
    tz: TZ,
    updatedAt: Date.now() - 4 * 60000,
  }),
  dash.buildStudentView({
    name: 'Tomáš',
    className: '8.A',
    days: tomasDays,
    homeworks: [
      { id: '3', subject: 'Fyzika', content: 'Referát o elektrickém proudu, max. 1 strana A4', due: in3, done: false, closed: false },
      { id: '4', subject: 'Český jazyk', content: 'Přečíst kapitolu 3 a napsat krátký obsah', due: util.addDays(today, 6), done: false, closed: false },
      { id: '5', subject: 'Dějepis', content: 'Opakovat na test – Velká Morava', due: util.addDays(today, 7), done: false, closed: false },
      { id: '6', subject: 'Matematika', content: 'Témata k procvičování na 1. ČPP: procenta + slovní úlohy, zlomky, rovnice', due: in2, done: false, closed: false },
      { id: '7', subject: 'Tělesná výchova', content: 'PL – Bezpečnost a hygiena při sportovních hrách. PODPIS RODIČE!', due: today, done: false, closed: false },
    ],
    events: [{ id: 'e2', title: 'Lyžařský kurz – schůzka rodičů', startDate: util.addDays(today, 5), endDate: util.addDays(today, 5), start: `${util.addDays(today, 5)}T17:00:00+01:00`, end: '', wholeDay: false }],
    now,
    tz: TZ,
    updatedAt: Date.now() - 4 * 60000,
  }),
].sort((a, b) => a.name.localeCompare(b.name, 'cs'));

(async () => {
  let theme = 'dark';
  const server = new DashboardServer({
    dir: path.join(__dirname, '..', 'dashboard'),
    getData: () => dash.buildPageData({
      students: students(), now: new Date(), tz: TZ, theme,
    }),
    getConfig: () => ({ pages: [{ url: '/?dite=1', seconds: 30 }, { url: '/?dite=2', seconds: 30 }] }),
  });
  await server.start(18780);
  const { chromium } = require('/opt/npm-tools/node_modules/playwright');
  const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome' });
  const shots = [
    ['portrait-dark', 1080, 1920, 'dark'],
    ['portrait-light', 1080, 1920, 'light'],
    ['landscape-dark', 1920, 1080, 'dark'],
    ['single-portrait-dark', 1080, 1920, 'dark', '/?dite=1'],
    ['fridge-tomas', 1080, 1500, 'dark', '/?dite=2'],
    ['fridge-sofie', 1080, 1500, 'dark', '/?dite=1'],
    ['single-landscape-dark', 1920, 1080, 'dark', '/?dite=2'],
  ];
  for (const [name, w, h, th, url = '/'] of shots) {
    theme = th;
    const page = await browser.newPage({ viewport: { width: w, height: h } });
    await page.goto(`http://127.0.0.1:18780${url}`);
    await page.waitForSelector('.student');
    await page.screenshot({ path: path.join(out, `bakalari-${name}.png`) });
    await page.close();
    console.log(`saved bakalari-${name}.png`);
  }
  await browser.close();
  await server.stop();
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
