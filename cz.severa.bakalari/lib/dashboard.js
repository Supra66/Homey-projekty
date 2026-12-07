'use strict';

const {
  localDate, localMinutes, addDays, diffDays, weekday, clean, capitalize,
} = require('./util');
const tt = require('./timetable');

/**
 * View model for the wall/fridge page: one block per student with the
 * timetable (today until 12:00, then the next school day), open homework and
 * upcoming alerts (cancelled lessons, changes, days off, school events).
 */

const WD_CS = ['neděle', 'pondělí', 'úterý', 'středa', 'čtvrtek', 'pátek', 'sobota'];
const WD_SHORT_CS = ['ne', 'po', 'út', 'st', 'čt', 'pá', 'so'];
const MONTHS_CS = ['ledna', 'února', 'března', 'dubna', 'května', 'června', 'července', 'srpna', 'září', 'října', 'listopadu', 'prosince'];
const DAY_OFF_TYPES = {
  DirectorDay: 'ředitelské volno', Holiday: 'prázdniny', Celebration: 'svátek',
};
const SWITCH_AT = 12 * 60; // from noon on, show the next school day
const ALERT_DAYS = 7;

function homeworkLevel(due, today) {
  if (!due) return 'none';
  const left = diffDays(today, due);
  if (left > 2) return 'ok';
  if (left === 2) return 'warn';
  return 'urgent';
}

function dm(date) {
  const [, m, d] = date.split('-').map(Number);
  return `${d}. ${m}.`;
}

/** "dnes", "zítra", "čt 12. 11." */
function shortDay(date, today) {
  const diff = diffDays(today, date);
  if (diff === 0) return 'dnes';
  if (diff === 1) return 'zítra';
  return `${WD_SHORT_CS[weekday(date)]} ${dm(date)}`;
}

function lessonsWord(n) {
  if (n === 1) return 'hodina';
  if (n >= 2 && n <= 4) return 'hodiny';
  return 'hodin';
}

function hasLessons(day) {
  return tt.activeLessons(day).length > 0;
}

function pickDate(days, today, mins) {
  const candidate = mins < SWITCH_AT ? today : addDays(today, 1);
  if (hasLessons(days[candidate])) return candidate;
  const next = Object.keys(days).sort().find((d) => d > candidate && hasLessons(days[d]));
  return next || candidate;
}

function stripParens(s) {
  return clean(s).replace(/\s*\([^()]*\)\s*$/, '');
}

function lessonRow(lesson) {
  const c = lesson.change;
  let status = 'ok';
  let note = '';
  if (c) {
    status = c.category === 'other' ? 'change' : c.category;
    const d = clean(c.description);
    switch (c.category) {
      case 'cancelled':
        note = /^odpadl[áa] hodina$/i.test(d) ? '' : stripParens(d);
        break;
      case 'substitution':
        note = stripParens(d.replace(/^suplování:\s*/i, ''));
        break;
      case 'room':
        note = stripParens(d.replace(/^změna místnosti:\s*/i, ''));
        break;
      default:
        note = d;
    }
  }
  return {
    caption: lesson.caption,
    begin: lesson.begin,
    end: lesson.end,
    subject: lesson.subject || lesson.subjectAbbrev || '',
    room: lesson.room,
    status,
    note,
  };
}

function alertText(ev) {
  const hours = ev.hours || (ev.captions.length ? `${ev.captions.join(', ')}. hod` : '');
  const subj = ev.subjects.join(', ');
  const desc = clean(ev.description);
  switch (ev.category) {
    case 'cancelled': {
      let s = `${hours} odpadá${subj ? ` – ${subj}` : ''}`;
      if (ev.type === 'Canceled' && desc && !/^odpadl[áa] hodina$/i.test(desc)) s += ` (${desc})`;
      if (ev.type === 'Removed' && /^přesun/i.test(desc)) s += ` (${stripParens(desc)})`;
      return s;
    }
    case 'substitution':
      return `${hours} suplování${subj ? ` – ${subj}` : ''}${desc ? ` (${stripParens(desc.replace(/^suplování:\s*/i, ''))})` : ''}`;
    case 'room':
      return `${hours} jiná učebna${subj ? ` – ${subj}` : ''}${desc ? ` (${stripParens(desc.replace(/^změna místnosti:\s*/i, ''))})` : ''}`;
    case 'added':
      return `${hours} navíc${subj ? ` – ${subj}` : ''}`;
    default:
      return `${hours} ${desc || 'změna'}`.trim();
  }
}

function hhmm(iso, tz) {
  const t = Date.parse(iso || '');
  if (!Number.isFinite(t)) return '';
  const m = localMinutes(new Date(t), tz);
  return `${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')}`;
}

/**
 * @param {object} p
 * @param {string} p.name           student's name (spoken name)
 * @param {string} [p.className]
 * @param {object} p.days           stored timetable { date: day }
 * @param {Array}  [p.homeworks]    normalized homework
 * @param {Array}  [p.events]       normalized school events
 * @param {Date}   p.now
 * @param {string} p.tz
 * @param {number} [p.updatedAt]    ms timestamp of the last successful poll
 * @param {string} [p.problem]      error to show (e.g. login failed)
 */
function buildStudentView({
  name, className = '', days = {}, homeworks = [], events = [], now, tz, updatedAt = null, problem = null,
}) {
  const today = localDate(now, tz);
  const mins = localMinutes(now, tz);
  const date = pickDate(days, today, mins);
  const day = days[date] || null;
  const diff = diffDays(today, date);

  const active = tt.activeLessons(day);
  let summary;
  if (!day) summary = 'rozvrh zatím není načtený';
  else if (!active.length) summary = `bez vyučování${day.description || DAY_OFF_TYPES[day.dayType] ? ` – ${day.description || DAY_OFF_TYPES[day.dayType]}` : ''}`;
  else summary = `${active.length} ${lessonsWord(active.length)} · ${active[0].begin}–${active[active.length - 1].end}`;

  // alerts for the coming week
  const until = addDays(today, ALERT_DAYS);
  const alerts = [];
  for (const ev of tt.extractChangeEvents(days, today)) {
    if (ev.date > until) continue;
    alerts.push({
      date: ev.date, kind: ev.category === 'cancelled' ? 'cancelled' : 'change', text: alertText(ev),
    });
  }
  for (const d of Object.keys(days).sort()) {
    if (d < today || d > until) continue;
    const wd = weekday(d);
    const off = days[d].dayType !== 'WorkDay' && wd >= 1 && wd <= 5;
    if (off) {
      const why = days[d].description || DAY_OFF_TYPES[days[d].dayType] || 'bez vyučování';
      alerts.push({ date: d, kind: 'dayoff', text: /volno|prázdnin/i.test(why) ? why : `volno – ${why}` });
    }
  }
  for (const e of events || []) {
    if (!e.startDate || e.endDate < today || e.startDate > until) continue;
    if (tt.isDayOffEvent(e) && days[e.startDate < today ? today : e.startDate]
      && days[e.startDate < today ? today : e.startDate].offEvent) continue; // already listed as a day off
    const time = !e.wholeDay && e.start ? `${hhmm(e.start, tz)}${e.end ? `–${hhmm(e.end, tz)}` : ''} ` : '';
    alerts.push({
      date: e.startDate < today ? today : e.startDate,
      kind: 'event',
      text: `${time}${e.title}${e.endDate > e.startDate ? ` (do ${shortDay(e.endDate, today)})` : ''}`.trim(),
    });
  }
  const order = {
    dayoff: 0, cancelled: 1, change: 2, event: 3,
  };
  alerts.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : order[a.kind] - order[b.kind]));

  const openHomework = (homeworks || [])
    .filter((h) => !h.done && !h.closed && (!h.due || h.due >= today))
    .sort((a, b) => (a.due || '9999').localeCompare(b.due || '9999'))
    .map((h) => ({
      subject: h.subject,
      content: h.content.length > 110 ? `${h.content.slice(0, 109).trim()}…` : h.content,
      due: h.due ? shortDay(h.due, today) : '',
      soon: !!h.due && diffDays(today, h.due) <= 1,
      // colour on the page: more than 2 days left → green, 2 days → orange, tomorrow/today/late → red
      level: homeworkLevel(h.due, today),
    }));

  let updated = '';
  if (updatedAt) {
    const upDate = localDate(new Date(updatedAt), tz);
    updated = `${upDate === today ? '' : `${dm(upDate)} `}${hhmm(new Date(updatedAt).toISOString(), tz)}`;
  }

  return {
    name,
    className,
    day: {
      date,
      title: diff === 0 ? 'Dnes' : diff === 1 ? 'Zítra' : capitalize(WD_CS[weekday(date)]),
      subtitle: `${WD_CS[weekday(date)]} ${dm(date)}`,
      summary,
      lessons: day ? day.lessons.map(lessonRow) : [],
    },
    alerts: alerts.map((a) => ({ ...a, when: shortDay(a.date, today) })),
    homework: openHomework,
    updated,
    problem,
  };
}

/** Whole page payload for /data. */
function buildPageData({
  students, now, tz, theme = 'dark',
}) {
  const today = localDate(now, tz);
  const mins = localMinutes(now, tz);
  const [, m, d] = today.split('-').map(Number);
  let resolved = theme === 'light' ? 'light' : 'dark';
  if (theme === 'auto') resolved = mins >= 20 * 60 || mins < 6 * 60 ? 'dark' : 'light';
  return {
    now: now.toISOString(),
    clock: `${Math.floor(mins / 60)}:${String(mins % 60).padStart(2, '0')}`,
    date: `${WD_CS[weekday(today)]} ${d}. ${MONTHS_CS[m - 1]}`,
    theme: resolved,
    students,
  };
}

function normalizeEvents(list) {
  return (list || []).map((e) => {
    const times = Array.isArray(e.Times) ? e.Times : [];
    const starts = times.map((t) => t.StartTime).filter(Boolean).sort();
    const ends = times.map((t) => t.EndTime).filter(Boolean).sort();
    const start = starts[0] || '';
    const end = ends[ends.length - 1] || start;
    return {
      id: clean(e.Id),
      title: clean(e.Title),
      type: clean(e.EventType && e.EventType.Name),
      start,
      end,
      startDate: String(start).slice(0, 10),
      endDate: String(end).slice(0, 10),
      wholeDay: times.length ? times.every((t) => t.WholeDay) : true,
    };
  }).filter((e) => e.id && e.title && e.startDate);
}

module.exports = {
  buildStudentView,
  buildPageData,
  normalizeEvents,
  pickDate,
  homeworkLevel,
};
