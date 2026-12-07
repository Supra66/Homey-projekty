'use strict';

/**
 * Longer texts for the "Read out" action (e.g. a button on a remote): the next
 * school day in detail and today's news with full messages. The app splits
 * them into parts the speaker can take (see app.readOut).
 */

const {
  addDays, weekday, localDate, capitalize,
} = require('./util');
const { activeLessons } = require('./timetable');
const texts = require('./texts');
const { spokenMark } = require('./announce');

const READOUT_MAX = 2500;
const PE_RE = /t[ěe]lesn|t[ěe]locvi/i;

function tidy(s) {
  return String(s || '').replace(/\s+/g, ' ').trim();
}

function sentence(s) {
  const t = tidy(s);
  if (!t) return '';
  return /[.!?…]$/.test(t) ? t : `${t}.`;
}

function cap(s, max) {
  const t = tidy(s);
  if (t.length <= max) return t;
  const cut = t.slice(0, max);
  const space = cut.lastIndexOf(' ');
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).replace(/[,.;:\s]+$/, '')}…`;
}

function isPE(lesson) {
  return PE_RE.test(lesson.subject || '') || /^tv$/i.test(tidy(lesson.subjectAbbrev));
}

/** Tomorrow on weekdays; on Friday and at the weekend the coming Monday (next weekday). */
function nextReadDate(today) {
  let d = addDays(today, 1);
  for (let i = 0; i < 7; i++) {
    const wd = weekday(d);
    if (wd >= 1 && wd <= 5) return d;
    d = addDays(d, 1);
  }
  return addDays(today, 1);
}

function lessonsWordCs(n) {
  if (n === 1) return 'hodinu';
  if (n >= 2 && n <= 4) return 'hodiny';
  return 'hodin';
}

function finishText(parts) {
  const text = parts.map(sentence).filter(Boolean).join(' ');
  return text.length > READOUT_MAX ? cap(text, READOUT_MAX) : text;
}

/**
 * The next school day: timetable, changes, events, homework to hand in, PE kit.
 * @param {object} p
 * @param {Array} p.events     [{ title, time }]
 * @param {Array} p.homework   [{ subject, content }]
 */
function nextDayText(lang, {
  name, date, today, day, events = [], homework = [],
}) {
  const en = lang === 'en';
  const label = capitalize(texts.relativeDay(lang, date, today));
  const out = [];
  const eventText = events.length
    ? `${en ? 'Events' : 'Akce'}: ${events.map((e) => `${tidy(e.title)}${e.time ? (en ? ` at ${e.time}` : ` od ${e.time}`) : ''}`).join('; ')}`
    : '';
  const hwText = homework.length
    ? `${en ? 'Homework to hand in' : 'Úkoly k odevzdání'}: ${homework.map((h) => `${h.subject}${h.content ? ` – ${cap(h.content, 300).replace(/[.\s]+$/, '')}` : ''}`).join('; ')}`
    : '';

  if (!day) {
    out.push(en ? `${label}: no timetable for ${name} yet` : `${label}: rozvrh pro ${name} zatím nemám`);
    out.push(eventText, hwText);
    return finishText(out);
  }

  const active = activeLessons(day);
  if (!active.length) {
    const reason = day.description || texts.dayTypeLabel(lang, day.dayType);
    out.push(en
      ? `${label} ${name} has no school${reason ? ` (${reason})` : ''}`
      : `${label} nemá ${name} vyučování${reason ? ` (${reason})` : ''}`);
    out.push(eventText, hwText);
    return finishText(out);
  }

  const first = active[0];
  const last = active[active.length - 1];
  out.push(en
    ? `${label} ${name} has ${active.length} ${active.length === 1 ? 'lesson' : 'lessons'}, from ${first.begin} to ${last.end}`
    : `${label} má ${name} ${active.length} ${lessonsWordCs(active.length)}, od ${first.begin} do ${last.end}`);
  const list = active.map((l) => `${l.caption ? `${l.caption}. ` : `${l.begin} `}${l.subject || l.subjectAbbrev || '?'}`);
  out.push(`${en ? 'Timetable' : 'Rozvrh'}: ${list.join(', ')}`);

  const changed = day.lessons.filter((l) => l.change);
  if (changed.length) {
    const phrases = [...new Set(changed.map((l) => texts.changePhrase(lang, l)))];
    out.push(`${en ? 'Changes' : 'Změny'}: ${phrases.join(', ')}`);
  }
  out.push(eventText, hwText);
  if (active.some(isPE)) out.push(en ? "Don't forget your PE kit" : 'Nezapomeň cvičební úbor na tělocvik');
  return finishText(out);
}

/**
 * Today's news: marks entered today, homework given today, messages received
 * today (full text, incl. ratings/notes sent through Komens).
 */
function todayText(lang, {
  name, today, tz, marks = [], homeworks = [], messages = [],
}) {
  const en = lang === 'en';
  const isToday = (ms) => !!ms && localDate(new Date(ms), tz) === today;
  const newMarks = marks.filter((m) => isToday(m.editTime)).sort((a, b) => a.editTime - b.editTime);
  const newHw = homeworks.filter((h) => h.assigned === today);
  const newMsgs = messages.filter((m) => isToday(m.sentTime)).sort((a, b) => a.sentTime - b.sentTime);

  if (!newMarks.length && !newHw.length && !newMsgs.length) {
    return en
      ? `${name}: no new marks, homework or messages today.`
      : `${name}: dnes žádné nové známky, úkoly ani zprávy.`;
  }
  const out = [en ? `${name} – today's news` : `${name} – dnešní novinky`];
  if (newMarks.length) {
    const items = newMarks.map((m) => {
      const detail = [m.typeNote, m.caption || m.theme].map(tidy).filter(Boolean).join(', ');
      return `${m.subject} – ${spokenMark(lang, m)}${detail ? `, ${detail}` : ''}`;
    });
    out.push(`${en ? (items.length === 1 ? 'Mark' : 'Marks') : (items.length === 1 ? 'Známka' : 'Známky')}: ${items.join('; ')}`);
  }
  if (newHw.length) {
    const items = newHw.map((h) => {
      const due = h.due ? (en ? `, due ${texts.relativeDay(lang, h.due, today)}` : `, termín ${texts.relativeDay(lang, h.due, today)}`) : '';
      return `${h.subject}${h.content ? ` – ${cap(h.content, 400).replace(/[.\s]+$/, '')}` : ''}${due}`;
    });
    out.push(`${en ? 'New homework' : (items.length === 1 ? 'Nový úkol' : 'Nové úkoly')}: ${items.join('; ')}`);
  }
  for (const m of newMsgs) {
    const rating = /rating|hodnocen/i.test(m.type || '');
    const title = tidy(m.title);
    let body = tidy(m.text);
    if (title && body.toLowerCase().startsWith(title.toLowerCase())) body = tidy(body.slice(title.length));
    const who = m.sender ? (en ? ` from ${m.sender}` : `, píše ${m.sender}`) : '';
    const kind = rating ? (en ? 'Rating' : 'Hodnocení') : (en ? 'Message' : 'Zpráva');
    out.push(`${kind}${who}: ${title || (en ? 'no subject' : 'bez předmětu')}`);
    if (body) out.push(cap(body, 1000));
  }
  return finishText(out);
}

module.exports = {
  READOUT_MAX,
  nextReadDate,
  nextDayText,
  todayText,
  isPE,
};
