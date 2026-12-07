'use strict';

const { relativeDay } = require('./texts');

/**
 * Ready-made sentences for a speaker (Nest Hub, Sonos…) or a notification.
 * Written to sound natural when read by Czech TTS: "5. hodina" instead of
 * "5. hod", "jednička mínus" instead of "1-", no HTML, limited length.
 */

// "Cast a text to Google" reads at most 200 characters per call
const MAX_LENGTH = 200;
// Komens messages: one announcement, shortened, ending with "Víc v Bakalářích."
const MESSAGE_MAX_LENGTH = MAX_LENGTH;

const MARK_WORDS = {
  1: 'jednička', 2: 'dvojka', 3: 'trojka', 4: 'čtyřka', 5: 'pětka',
};

function tidy(text) {
  return String(text || '').replace(/\s+/g, ' ').trim();
}

function shorten(text, max) {
  const s = tidy(text);
  if (s.length <= max) return { text: s, cut: false };
  const cut = s.slice(0, max);
  const space = cut.lastIndexOf(' ');
  return { text: `${(space > max * 0.6 ? cut.slice(0, space) : cut).replace(/[,.;:\s]+$/, '')}…`, cut: true };
}

function finish(text, max = MAX_LENGTH) {
  let s = tidy(text);
  if (!/[.!?…]$/.test(s)) s += '.';
  return s.length > max ? shorten(s, max).text : s;
}

/**
 * Splits a long announcement into parts of at most `max` characters, at
 * sentence ends where possible (then commas, then spaces), so each part can be
 * cast on its own.
 */
function splitForSpeech(text, max = MAX_LENGTH) {
  const s = tidy(text);
  if (s.length <= max) return s ? [s] : [];
  const parts = [];
  let rest = s;
  while (rest.length > max) {
    const window = rest.slice(0, max + 1);
    let at = -1;
    const sentence = /[.!?…](?=\s)/g;
    let m;
    while ((m = sentence.exec(window)) !== null) if (m.index + 1 <= max) at = m.index + 1;
    if (at < max * 0.4) {
      const comma = window.lastIndexOf(', ');
      if (comma >= max * 0.4) at = comma + 1;
    }
    if (at < max * 0.4) {
      const space = window.lastIndexOf(' ');
      at = space >= max * 0.4 ? space : max;
    }
    parts.push(rest.slice(0, at).trim());
    rest = rest.slice(at).trim();
  }
  if (rest) parts.push(rest);
  return parts;
}

function joinList(items, lang) {
  const and = lang === 'en' ? 'and' : 'a';
  if (items.length <= 1) return items.join('');
  return `${items.slice(0, -1).join(', ')} ${and} ${items[items.length - 1]}`;
}

function spokenMark(lang, mark) {
  if (mark.isPoints && mark.maxPoints) {
    return lang === 'en' ? `${mark.text} of ${mark.maxPoints} points` : `${mark.text} ze ${mark.maxPoints} bodů`;
  }
  const m = /^([1-5])\s*([-+]?)$/.exec(mark.text);
  if (!m) return mark.text;
  if (lang === 'en') return `${m[1]}${m[2] === '-' ? ' minus' : ''}${m[2] === '+' ? ' plus' : ''}`;
  return `${MARK_WORDS[m[1]]}${m[2] === '-' ? ' mínus' : ''}${m[2] === '+' ? ' plus' : ''}`;
}

/** "5. hodina", "1. až 3. hodina", "2. a 4. hodina" / "lesson 5", "lessons 1 to 3" */
function hoursPhrase(lang, captions) {
  const nums = captions.map(Number).filter((n) => Number.isFinite(n)).sort((a, b) => a - b);
  if (!nums.length) return lang === 'en' ? 'a lesson' : 'hodina';
  const consecutive = nums.length > 2 && nums.every((n, i) => i === 0 || n === nums[i - 1] + 1);
  if (lang === 'en') {
    if (nums.length === 1) return `lesson ${nums[0]}`;
    if (consecutive) return `lessons ${nums[0]} to ${nums[nums.length - 1]}`;
    return `lessons ${joinList(nums.map(String), lang)}`;
  }
  if (nums.length === 1) return `${nums[0]}. hodina`;
  if (consecutive) return `${nums[0]}. až ${nums[nums.length - 1]}. hodina`;
  return `${joinList(nums.map((n) => `${n}.`), lang)} hodina`;
}

function cancelledDetail(lang, ev) {
  const d = tidy(ev.description);
  if (!d) return '';
  if (ev.type === 'Canceled' && !/^odpadl[áa] hodina$/i.test(d)) return lang === 'en' ? ` Reason: ${d}.` : ` Důvod: ${d}.`;
  if (ev.type === 'Removed' && /^přesun/i.test(d)) return ` ${d.replace(/\s*\([^()]*\)\s*$/, '')}.`;
  return '';
}

function cancelledLesson(lang, { name, ev, today }) {
  const day = relativeDay(lang, ev.date, today);
  const subjects = ev.subjects.length ? `, ${joinList(ev.subjects, lang)}` : '';
  const from = ev.begin ? (lang === 'en' ? `, from ${ev.begin}` : `, od ${ev.begin}`) : '';
  const hours = hoursPhrase(lang, ev.captions);
  if (lang === 'en') {
    const verb = ev.captions.length > 1 ? 'are' : 'is';
    return finish(`${name}: ${hours} ${verb} cancelled ${day}${subjects}${from}.${cancelledDetail(lang, ev)}`);
  }
  const verb = ev.captions.length > 1 ? 'odpadají' : 'odpadá';
  return finish(`${name}: ${day} ${verb} ${hours}${subjects}${from}.${cancelledDetail(lang, ev)}`);
}

function timetableChange(lang, { name, ev, today }) {
  const day = relativeDay(lang, ev.date, today);
  const hours = hoursPhrase(lang, ev.captions);
  const subjects = ev.subjects.length ? ` (${joinList(ev.subjects, lang)})` : '';
  const desc = tidy(ev.description).replace(/\s*\([^()]*\)\s*$/, '');
  if (lang === 'en') {
    const what = { substitution: 'substitution', room: 'different room', added: 'added lesson' }[ev.category] || 'change';
    return finish(`${name}: ${day} ${hours}${subjects}: ${what}${desc ? ` – ${desc}` : ''}.`);
  }
  switch (ev.category) {
    case 'substitution': return finish(`${name}: ${day} se supluje ${hours}${subjects}.${desc ? ` ${desc}.` : ''}`);
    case 'room': return finish(`${name}: ${day} je ${hours}${subjects} v jiné učebně.${desc ? ` ${desc}.` : ''}`);
    case 'added': return finish(`${name}: ${day} je navíc ${hours}${subjects}.`);
    default: return finish(`${name}: ${day} změna, ${hours}${subjects}.${desc ? ` ${desc}.` : ''}`);
  }
}

function dayOff(lang, { name, date, today, reason }) {
  const day = relativeDay(lang, date, today);
  return lang === 'en'
    ? finish(`${name}: no school ${day}${reason ? `, ${reason}` : ''}.`)
    : finish(`${name}: ${day} nebude vyučování${reason ? `, ${reason}` : ''}.`);
}

function newMark(lang, { name, mark }) {
  const detail = [mark.typeNote, mark.caption || mark.theme].map(tidy).filter(Boolean).join(', ');
  return lang === 'en'
    ? finish(`${name} – new mark in ${mark.subject}: ${spokenMark(lang, mark)}${detail ? `, ${detail}` : ''}.`)
    : finish(`${name} – nová známka z předmětu ${mark.subject}: ${spokenMark(lang, mark)}${detail ? `, ${detail}` : ''}.`);
}

function newHomework(lang, { name, homework, today }) {
  const due = homework.due ? relativeDay(lang, homework.due, today) : '';
  const head = lang === 'en'
    ? `${name} – new homework in ${homework.subject}: `
    : `${name} – nový úkol z předmětu ${homework.subject}: `;
  const tail = due ? (lang === 'en' ? `Due ${due}.` : `Termín ${due}.`) : '';
  const content = shorten(homework.content, Math.max(20, MAX_LENGTH - head.length - tail.length - 2)).text
    .replace(/[.\s]+$/, '');
  const sep = content.endsWith('…') ? ' ' : '. ';
  return finish(`${head}${content}${tail ? `${sep}${tail}` : ''}`);
}

function newMessage(lang, { name, message }) {
  const max = MESSAGE_MAX_LENGTH;
  const title = tidy(message.title);
  let body = tidy(message.text);
  if (title && body.toLowerCase().startsWith(title.toLowerCase())) body = tidy(body.slice(title.length));
  const head = lang === 'en'
    ? `${name} – new message from ${message.sender || 'school'}: ${title}.`
    : `${name} – nová zpráva${message.sender ? `, píše ${message.sender}` : ''}: ${title}.`;
  const more = lang === 'en' ? ' More in Bakaláři.' : ' Víc v Bakalářích.';
  if (!body) return finish(head, max);
  const room = max - head.length - 1;
  if (body.length <= room) return finish(`${head} ${body}`, max);
  const budget = room - more.length;
  if (budget < 25) return finish(`${shorten(head, max - more.length).text}${more}`, max);
  return finish(`${head} ${shorten(body, budget).text}${more}`, max);
}

const KIND_LABELS = {
  cs: {
    mark: 'známka', homework: 'úkol', message: 'zpráva', cancelled: 'odpadá', change: 'změna rozvrhu',
  },
  en: {
    mark: 'mark', homework: 'homework', message: 'message', cancelled: 'cancelled', change: 'timetable change',
  },
};

function kindLabel(lang, kind) {
  return (KIND_LABELS[lang] || KIND_LABELS.cs)[kind] || kind;
}

/** Which announcement kinds the trigger's "what" argument lets through. */
function kindMatches(filter, kind) {
  if (filter === 'all') return true;
  if (filter === 'important') return ['mark', 'homework', 'message', 'cancelled'].includes(kind);
  return filter === kind;
}

module.exports = {
  MAX_LENGTH,
  MESSAGE_MAX_LENGTH,
  splitForSpeech,
  cancelledLesson,
  timetableChange,
  dayOff,
  newMark,
  newHomework,
  newMessage,
  kindLabel,
  kindMatches,
  spokenMark,
  hoursPhrase,
};
