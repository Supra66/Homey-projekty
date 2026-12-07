'use strict';

/**
 * Fake Bakaláři server following the documented API v3 shapes, used to test the
 * client (login, token rotation, 401 retry) and the device logic end to end.
 * `state.round` switches between scenarios.
 */

const http = require('http');
const util = require('../lib/util');

const SUBJECTS = [
  { Id: ' 6', Abbrev: 'M   ', Name: 'Matematika' },
  { Id: '7', Abbrev: 'ČJ', Name: 'Český jazyk' },
  { Id: '8', Abbrev: 'AJ', Name: 'Anglický jazyk' },
  { Id: '9', Abbrev: 'TV', Name: 'Tělesná výchova' },
  { Id: '10', Abbrev: 'F', Name: 'Fyzika' },
  { Id: '11', Abbrev: 'NJ', Name: 'Německý jazyk' },
];
const HOURS = [
  { Id: 2, Caption: '0', BeginTime: '7:05', EndTime: '7:50' },
  { Id: 3, Caption: '1', BeginTime: '8:00', EndTime: '8:45' },
  { Id: 4, Caption: '2', BeginTime: '8:55', EndTime: '9:40' },
  { Id: 5, Caption: '3', BeginTime: '10:00', EndTime: '10:45' },
  { Id: 6, Caption: '4', BeginTime: '10:55', EndTime: '11:40' },
  { Id: 7, Caption: '5', BeginTime: '11:50', EndTime: '12:35' },
  { Id: 8, Caption: '6', BeginTime: '12:40', EndTime: '13:25' },
];

function createServer({ schoolDays }) {
  const state = {
    round: 1,
    issued: 0,
    validAccess: new Set(),
    validRefresh: new Set(),
    passwordLogins: 0,
    refreshLogins: 0,
    lastRefresh: null,
    requests: [],
  };
  const [d1, d2, d3, d4] = schoolDays;
  const today = util.localDate(new Date(), 'Europe/Prague');

  function issue() {
    state.issued += 1;
    const access = `A${state.issued}`;
    const refresh = `R${state.issued}`;
    state.validAccess.add(access);
    state.validRefresh.add(refresh);
    state.lastRefresh = refresh;
    return {
      'bak:ApiVersion': '3.13.0', access_token: access, refresh_token: refresh, token_type: 'Bearer', expires_in: 3599,
    };
  }

  function atom(hourId, subject, change = null) {
    return {
      HourId: hourId,
      GroupIds: ['0C'],
      SubjectId: subject ? subject.Id : null,
      TeacherId: subject ? 'U1' : null,
      RoomId: subject ? 'R1' : null,
      CycleIds: ['1'],
      Change: change,
      HomeworkIds: [],
      Theme: subject ? 'téma' : null,
    };
  }

  function dayFor(date) {
    const wd = util.weekday(date);
    const atoms = [];
    for (let h = 3; h <= 8; h++) atoms.push(atom(h, SUBJECTS[(wd + h) % SUBJECTS.length]));
    const day = {
      Atoms: atoms, DayOfWeek: wd, Date: `${date}T00:00:00+01:00`, DayDescription: '', DayType: 'WorkDay',
    };
    if (state.round >= 2) {
      if (date === d1) {
        atoms[4].Change = {
          ChangeSubject: null, Day: day.Date, Hours: '5. hod', ChangeType: 'Canceled', Description: 'Odpadlá hodina', Time: '11:50 - 12:35', TypeAbbrev: 'Odp', TypeName: 'Odpadlá hodina',
        };
        atoms[1].Change = {
          ChangeSubject: null, Day: day.Date, Hours: '2. hod', ChangeType: 'Substitution', Description: 'Suplování: Vedral Jaroslav, 211 (Kt, 119A)', Time: '8:55 - 9:40', TypeAbbrev: null, TypeName: null,
        };
      }
      if (date === d2) {
        atoms[2] = atom(5, null, {
          ChangeSubject: null, Day: day.Date, Hours: '3. hod', ChangeType: 'Removed', Description: 'Vyjmuto z rozvrhu (Fy, Novák)', Time: '10:00 - 10:45', TypeAbbrev: null, TypeName: null,
        });
      }
      if (date === d3) {
        day.Atoms = [];
        day.DayType = 'DirectorDay';
        day.DayDescription = 'Ředitelské volno';
      }
    }
    return day;
  }

  function timetable(date) {
    const wd = util.weekday(date);
    const monday = util.addDays(date, wd === 0 ? -6 : 1 - wd);
    const days = [];
    for (let i = 0; i < 5; i++) days.push(dayFor(util.addDays(monday, i)));
    return {
      Hours: HOURS,
      Days: days,
      Classes: [{ Id: 'XL', Abbrev: '5.A', Name: '5. A' }],
      Groups: [{
        ClassId: 'XL', Id: '0C', Abbrev: '5.A', Name: '5. A',
      }],
      Subjects: SUBJECTS,
      Teachers: [{ Id: 'U1', Abbrev: 'No', Name: 'Jana Nováková' }],
      Rooms: [{ Id: 'R1', Abbrev: '12', Name: '' }],
      Cycles: [{ Id: '1', Abbrev: 'S', Name: 'Stálý' }],
    };
  }

  function mark(id, subjectId, text, edit, weight = 3) {
    return {
      MarkDate: `${edit}T00:00:00+01:00`, EditDate: `${edit}T08:00:00+01:00`, Caption: `Test ${id}`, Theme: '', MarkText: text, TeacherId: 'U1', Type: 'O', TypeNote: 'písemka', Weight: weight, SubjectId: subjectId, IsNew: false, IsPoints: false, Id: id, MaxPoints: 0,
    };
  }

  function marks() {
    const math = [mark('M1', ' 6', '1', '2026-10-01'), mark('M2', ' 6', '3-', '2026-10-15')];
    const physics = state.round >= 2 ? [mark('M3', '10', '1', '2026-11-09', 5)] : [];
    if (state.round >= 4) physics.unshift(mark('M4', '10', '2-', today, 2));
    return {
      Subjects: [
        {
          Marks: math, Subject: SUBJECTS[0], AverageText: '1,86 ', PointsOnly: false,
        },
        {
          Marks: physics, Subject: SUBJECTS[4], AverageText: physics.length ? '1,00' : '', PointsOnly: false,
        },
      ],
    };
  }

  function messages() {
    const list = [{
      $type: 'GeneralMessage', Id: '100', Title: 'Info', Text: '<p>Ahoj&nbsp;rodiče</p>', SentDate: '2026-11-01T09:00:00+01:00', Sender: { Id: 'U1', Type: 'teacher', Name: 'Jana Nováková' }, Read: true,
    }];
    if (state.round >= 2) {
      list.push({
        $type: 'GeneralMessage', Id: '101', Title: 'Třídní schůzky', Text: '<div>Schůzky budou <b>ve čtvrtek</b>.</div>', SentDate: '2026-11-09T18:00:00+01:00', Sender: { Id: 'U1', Type: 'teacher', Name: 'Jana Nováková' }, Read: false,
      });
    }
    if (state.round >= 4) {
      // already read in the Bakaláři app before Homey polled → the unread count does not change
      list.push({
        $type: 'GeneralMessage', Id: '102', Title: 'Ředitelské volno', Text: `<p>Vážení rodiče, ${'v pondělí vyhlašuje ředitel školy volno z provozních důvodů, školní družina i jídelna budou zavřené, obědy jsou automaticky odhlášené. '.repeat(3)}Děkujeme za pochopení.</p>`, SentDate: `${today}T09:00:00+01:00`, Sender: { Id: 'U2', Type: 'teacher', Name: 'Ivan Váňa' }, Read: true,
      });
    }
    return { Messages: list };
  }

  function homeworks() {
    const list = [{
      ID: 'H1', DateStart: `${d1}T00:00:00+01:00`, DateEnd: `${d2}T00:00:00+01:00`, Content: 'Sešit str. 5', Done: false, Closed: false, Subject: { Id: '7', Abbrev: 'ČJ', Name: 'Český jazyk' },
    }];
    if (state.round >= 4) {
      list.push({
        ID: 'H3', DateAward: `${today}T10:00:00+01:00`, DateStart: `${today}T00:00:00+01:00`, DateEnd: `${d1}T00:00:00+01:00`, Content: 'Pracovní list – zlomky, obě strany', Done: false, Closed: false, Subject: { Id: '6', Abbrev: 'M', Name: 'Matematika' },
      });
    }
    if (state.round >= 2) {
      list.push({
        ID: 'H2', DateStart: `${d1}T00:00:00+01:00`, DateEnd: `${d3}T00:00:00+01:00`, Content: '<p>Naučit se slovíčka</p>', Done: false, Closed: false, Subject: { Id: '8', Abbrev: 'AJ', Name: 'Anglický jazyk' },
      });
    }
    return { Homeworks: list };
  }

  function send(res, status, body) {
    const text = typeof body === 'string' ? body : JSON.stringify(body);
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(text);
  }

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      state.requests.push(`${req.method} ${url.pathname}`);
      const p = url.pathname.replace(/^\/bakaweb/, '');

      if (p === '/api/login' && req.method === 'POST') {
        const form = new URLSearchParams(body);
        if (form.get('client_id') !== 'ANDR') return send(res, 400, { error: 'invalid_client', error_description: "The mandatory 'client_id' parameter is missing." });
        if (form.get('grant_type') === 'password') {
          if (form.get('username') === 'anna' && form.get('password') === 'heslo') {
            state.passwordLogins += 1;
            return send(res, 200, issue());
          }
          return send(res, 400, { error: 'invalid_grant', error_description: 'Špatný login nebo heslo' });
        }
        if (form.get('grant_type') === 'refresh_token') {
          const rt = form.get('refresh_token');
          if (state.validRefresh.has(rt)) {
            state.validRefresh.delete(rt); // single use
            state.refreshLogins += 1;
            return send(res, 200, issue());
          }
          return send(res, 400, { error: 'invalid_grant', error_description: 'The specified token is invalid.' });
        }
        return send(res, 400, { error: 'invalid_request', error_description: "The mandatory 'grant_type' parameter is missing." });
      }

      const auth = (req.headers.authorization || '').replace(/^Bearer /, '');
      if (!state.validAccess.has(auth)) return send(res, 401, { Message: 'Authorization has been denied for this request.' });

      if (p === '/api/3/user') {
        return send(res, 200, {
          UserUID: 'UID-ANNA', Class: { Id: 'XL', Abbrev: '5.A', Name: '5. A' }, FullName: 'Anna Severová, 5.A', SchoolOrganizationName: 'ZŠ Nejdek', UserType: 'student', EnabledModules: [{ Module: 'Timetable', Rights: [] }, { Module: 'Marks', Rights: [] }],
        });
      }
      if (p === '/api/3/timetable/actual') {
        const date = url.searchParams.get('date');
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date || '')) return send(res, 400, { Message: 'The request is invalid.' });
        return send(res, 200, timetable(date));
      }
      if (p === '/api/3/marks') return send(res, 200, marks());
      if (p === '/api/3/komens/messages/received/unread') return send(res, 200, state.round >= 2 ? '1' : '0');
      if (p === '/api/3/komens/messages/received' && req.method === 'POST') return send(res, 200, messages());
      if (p === '/api/3/komens/messages/received') return send(res, 405, { Message: "The requested resource does not support http method 'GET'." });
      if (p === '/api/3/homeworks') return send(res, 200, homeworks());
      if (p === '/api/3/events/my') {
        const events = [{
          Id: 'E1', Title: 'Exkurze do muzea', Description: '', Times: [{ WholeDay: false, StartTime: `${d1}T08:00:00+01:00`, EndTime: `${d1}T12:00:00+01:00` }], EventType: { Id: '1', Abbrev: 'A', Name: 'Akce třídy' },
        }];
        if (state.round >= 4) {
          events.push({
            Id: 'E2', Title: 'volno vyhlášené ředitelem školy', Description: '', Times: [{ WholeDay: true, StartTime: `${d4}T00:00:00+01:00`, EndTime: `${d4}T23:59:00+01:00` }], EventType: { Id: '2', Abbrev: 'S', Name: 'Akce školy' },
          });
        }
        return send(res, 200, { Events: events });
      }
      return send(res, 404, { Message: 'Not found' });
    });
  });

  return { server, state };
}

module.exports = { createServer };
