'use strict';

const { clean, parseTime, addDays } = require('./util');

/**
 * Bakaláři marks changes on single lessons ("atoms") with Change.ChangeType:
 *   Canceled      – lesson cancelled (also used for whole-class absence)
 *   Removed       – lesson removed from the timetable (incl. "moved to …")
 *   Substitution  – another teacher
 *   RoomChanged   – different room
 *   Added         – lesson added / moved here
 * We group them into categories used by the Flow cards.
 */
function categoryOf(changeType) {
  switch (changeType) {
    case 'Canceled':
    case 'Removed':
      return 'cancelled';
    case 'Substitution':
      return 'substitution';
    case 'RoomChanged':
      return 'room';
    case 'Added':
      return 'added';
    default:
      return 'other';
  }
}

function byId(list) {
  const map = new Map();
  for (const item of list || []) {
    if (item && item.Id !== undefined && item.Id !== null) map.set(String(item.Id), item);
  }
  return map;
}

/**
 * Removed lessons come without SubjectId; the subject is only in the
 * description, e.g. "Vyjmuto z rozvrhu (NJ, Novák)" or
 * "Přesun na 26.2., 4. hod (NJ, V. Jitka)".
 */
function subjectFromDescription(description, subjectsByAbbrev) {
  const m = /\(([^()]*)\)\s*$/.exec(description || '');
  if (!m) return { name: '', abbrev: '' };
  const abbrev = m[1].split(',')[0].trim();
  if (!abbrev) return { name: '', abbrev: '' };
  const subj = subjectsByAbbrev.get(abbrev.toLowerCase());
  return subj ? { name: clean(subj.Name), abbrev: clean(subj.Abbrev) } : { name: abbrev, abbrev };
}

/** Converts one /api/3/timetable/actual response into a compact structure. */
function normalizeWeek(raw) {
  const hours = byId(raw && raw.Hours);
  const subjects = byId(raw && raw.Subjects);
  const teachers = byId(raw && raw.Teachers);
  const rooms = byId(raw && raw.Rooms);
  const subjectsByAbbrev = new Map();
  for (const s of (raw && raw.Subjects) || []) subjectsByAbbrev.set(clean(s.Abbrev).toLowerCase(), s);

  const days = [];
  for (const d of (raw && raw.Days) || []) {
    const date = String(d.Date || '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;

    const lessons = [];
    for (const a of d.Atoms || []) {
      const hour = hours.get(String(a.HourId));
      const subj = a.SubjectId !== null && a.SubjectId !== undefined ? subjects.get(String(a.SubjectId)) : null;
      const teacher = a.TeacherId ? teachers.get(String(a.TeacherId)) : null;
      const room = a.RoomId ? rooms.get(String(a.RoomId)) : null;
      const ch = a.Change || null;
      const change = ch ? {
        type: clean(ch.ChangeType) || 'Other',
        category: categoryOf(ch.ChangeType),
        description: clean(ch.Description),
        typeName: clean(ch.TypeName),
        hours: clean(ch.Hours),
        time: clean(ch.Time),
      } : null;

      let subject = subj ? clean(subj.Name) : '';
      let subjectAbbrev = subj ? clean(subj.Abbrev) : '';
      let subjectGuessed = false;
      if (!subject && change && change.category === 'cancelled') {
        const parsed = subjectFromDescription(change.description, subjectsByAbbrev);
        subject = parsed.name;
        subjectAbbrev = parsed.abbrev;
        subjectGuessed = !!subject;
      }

      lessons.push({
        hourId: a.HourId,
        caption: hour ? clean(hour.Caption) : '',
        begin: hour ? clean(hour.BeginTime) : '',
        end: hour ? clean(hour.EndTime) : '',
        subject,
        subjectAbbrev,
        subjectGuessed,
        teacher: teacher ? clean(teacher.Name) : '',
        room: room ? clean(room.Abbrev) : '',
        theme: clean(a.Theme),
        change,
        cancelled: !!(change && change.category === 'cancelled'),
      });
    }
    lessons.sort((x, y) => (parseTime(x.begin) ?? 9999) - (parseTime(y.begin) ?? 9999));
    days.push({
      date,
      dayType: clean(d.DayType) || 'Undefined',
      description: clean(d.DayDescription),
      lessons,
    });
  }

  const subjectList = ((raw && raw.Subjects) || [])
    .map((s) => ({ name: clean(s.Name), abbrev: clean(s.Abbrev) }))
    .filter((s) => s.name);
  return { days, subjects: subjectList };
}

/** Merges several weeks into { 'YYYY-MM-DD': day }. */
function mergeDays(weeks) {
  const out = {};
  for (const days of weeks) {
    for (const day of days || []) {
      if (!out[day.date]) out[day.date] = day;
    }
  }
  return out;
}

function mergeSubjects(...lists) {
  const seen = new Map();
  for (const list of lists) {
    for (const s of list || []) if (!seen.has(s.name)) seen.set(s.name, s);
  }
  return [...seen.values()].sort((a, b) => a.name.localeCompare(b.name, 'cs'));
}

function activeLessons(day) {
  return day ? day.lessons.filter((l) => !l.cancelled) : [];
}

/**
 * A removed lesson has no subject in the API response (at best a guess from
 * the description). If we saw the same hour earlier, before it was removed,
 * take subject/teacher/room from there.
 */
function enrichFromPrevious(days, prevDays) {
  if (!prevDays) return;
  for (const day of Object.values(days)) {
    const prev = prevDays[day.date];
    if (!prev) continue;
    for (const lesson of day.lessons) {
      if (!lesson.cancelled || (lesson.subject && !lesson.subjectGuessed)) continue;
      const old = prev.lessons.find((l) => l.hourId === lesson.hourId && l.subject && !l.subjectGuessed)
        || prev.lessons.find((l) => l.hourId === lesson.hourId && l.subject);
      if (old) {
        lesson.subject = old.subject;
        lesson.subjectAbbrev = old.subjectAbbrev;
        lesson.subjectGuessed = old.subjectGuessed;
        if (!lesson.teacher) lesson.teacher = old.teacher;
        if (!lesson.room) lesson.room = old.room;
      }
    }
  }
}

/**
 * Collects change events from `fromDate` on. Lessons sharing the same change
 * (e.g. "1. - 3. hod, Obecná absence třídy") become a single event.
 */
function extractChangeEvents(days, fromDate) {
  const events = new Map();
  const dates = Object.keys(days).filter((d) => d >= fromDate).sort();
  for (const date of dates) {
    for (const lesson of days[date].lessons) {
      const c = lesson.change;
      if (!c) continue;
      const key = [date, c.type, c.hours || lesson.caption, c.time, c.description].join('|');
      let ev = events.get(key);
      if (!ev) {
        ev = {
          key,
          date,
          type: c.type,
          category: c.category,
          hours: c.hours,
          time: c.time,
          description: c.description,
          typeName: c.typeName,
          captions: [],
          subjects: [],
          begin: lesson.begin,
          end: lesson.end,
        };
        events.set(key, ev);
      }
      if (lesson.caption && !ev.captions.includes(lesson.caption)) ev.captions.push(lesson.caption);
      if (lesson.subject && !ev.subjects.includes(lesson.subject)) ev.subjects.push(lesson.subject);
      if ((parseTime(lesson.begin) ?? 9999) < (parseTime(ev.begin) ?? 9999)) ev.begin = lesson.begin;
      if ((parseTime(lesson.end) ?? -1) > (parseTime(ev.end) ?? -1)) ev.end = lesson.end;
    }
  }
  return [...events.values()];
}

/**
 * A day that had lessons before and now has none (director's day off, class
 * trip, holiday added later…).
 */
function detectDaysOff(days, prevDays, fromDate) {
  const out = [];
  if (!prevDays) return out;
  for (const date of Object.keys(days).sort()) {
    if (date < fromDate) continue;
    const prev = prevDays[date];
    if (!prev) continue;
    if (activeLessons(prev).length > 0 && activeLessons(days[date]).length === 0) {
      out.push({
        key: `${date}|dayoff`,
        date,
        dayType: days[date].dayType,
        description: days[date].description,
      });
    }
  }
  return out;
}

// "Ředitelské volno", "volno vyhlášené ředitelem školy", "Den volna", "Podzimní prázdniny" – not "volnočasová"
const OFF_EVENT_RE = /(^|[^\p{L}])(volno|volna|prázdnin\p{L}*)(?![\p{L}])/iu;

/** A whole-day school event that means there are no lessons. */
function isDayOffEvent(e) {
  return !!e && e.wholeDay !== false && OFF_EVENT_RE.test(String(e.title || ''));
}

/**
 * Schools sometimes announce a day off only in the calendar of events and leave
 * the timetable as it is (e.g. "zkrácená výuka"). Returns the days with such
 * dates turned into days without lessons; `days` itself is not modified.
 */
function applyEventDaysOff(days, events) {
  if (!days || !events || !events.length) return days || {};
  let out = days;
  for (const e of events) {
    if (!isDayOffEvent(e) || !e.startDate) continue;
    const end = e.endDate && e.endDate >= e.startDate ? e.endDate : e.startDate;
    for (let d = e.startDate, n = 0; d <= end && n < 62; d = addDays(d, 1), n += 1) {
      const day = out[d];
      if (!day || day.offEvent) continue;
      if (out === days) out = { ...days };
      out[d] = {
        ...day,
        dayType: !day.dayType || day.dayType === 'WorkDay' || day.dayType === 'Undefined' ? 'DirectorDay' : day.dayType,
        description: e.title,
        lessons: [],
        offEvent: e.title,
      };
    }
  }
  return out;
}

module.exports = {
  isDayOffEvent,
  applyEventDaysOff,
  categoryOf,
  normalizeWeek,
  mergeDays,
  mergeSubjects,
  activeLessons,
  enrichFromPrevious,
  extractChangeEvents,
  detectDaysOff,
};
