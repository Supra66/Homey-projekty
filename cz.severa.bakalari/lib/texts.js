'use strict';

const {
  weekday, diffDays, capitalize, parseTime,
} = require('./util');
const { activeLessons } = require('./timetable');

/**
 * Texts the app generates (Flow tokens, capability values, spoken summary).
 * Homey has no Czech UI language, so these follow the device setting
 * "Language of generated texts" (cs / en) instead of Homey's language.
 */
const T = {
  cs: {
    weekdays: ['neděle', 'pondělí', 'úterý', 'středa', 'čtvrtek', 'pátek', 'sobota'],
    weekdaysOn: ['v neděli', 'v pondělí', 'v úterý', 've středu', 've čtvrtek', 'v pátek', 'v sobotu'],
    today: 'dnes',
    tomorrow: 'zítra',
    yesterday: 'včera',
    changes: {
      cancelled: 'odpadá',
      substitution: 'suplování',
      room: 'změna učebny',
      added: 'přidaná hodina',
      other: 'změna',
    },
    dayTypes: {
      Holiday: 'prázdniny',
      Celebration: 'svátek',
      DirectorDay: 'ředitelské volno',
      Weekend: 'víkend',
    },
    now: 'teď',
    until: 'do',
    none: '–',
  },
  en: {
    weekdays: ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'],
    weekdaysOn: ['on Sunday', 'on Monday', 'on Tuesday', 'on Wednesday', 'on Thursday', 'on Friday', 'on Saturday'],
    today: 'today',
    tomorrow: 'tomorrow',
    yesterday: 'yesterday',
    changes: {
      cancelled: 'cancelled',
      substitution: 'substitution',
      room: 'room change',
      added: 'added lesson',
      other: 'change',
    },
    dayTypes: {
      Holiday: 'holidays',
      Celebration: 'public holiday',
      DirectorDay: 'school day off',
      Weekend: 'weekend',
    },
    now: 'now',
    until: 'until',
    none: '–',
  },
};

function t(lang) {
  return T[lang] || T.cs;
}

function formatDate(lang, date) {
  const [y, m, d] = date.split('-').map(Number);
  if (lang === 'en') return `${d}/${m}/${y}`;
  return `${d}. ${m}. ${y}`;
}

function shortDate(lang, date) {
  const [, m, d] = date.split('-').map(Number);
  return lang === 'en' ? `${d}/${m}` : `${d}. ${m}.`;
}

/** "dnes", "zítra", "ve čtvrtek", "v pondělí 23. 11." */
function relativeDay(lang, date, today) {
  const tx = t(lang);
  const diff = diffDays(today, date);
  if (diff === 0) return tx.today;
  if (diff === 1) return tx.tomorrow;
  if (diff === -1) return tx.yesterday;
  const wd = tx.weekdaysOn[weekday(date)];
  if (diff > 1 && diff < 7) return wd;
  return `${wd} ${shortDate(lang, date)}`;
}

function changeLabel(lang, category) {
  const tx = t(lang);
  return tx.changes[category] || tx.changes.other;
}

function dayTypeLabel(lang, dayType) {
  return t(lang).dayTypes[dayType] || '';
}

function lessonsWordCs(n) {
  if (n === 1) return 'hodinu';
  if (n >= 2 && n <= 4) return 'hodiny';
  return 'hodin';
}

function changePhrase(lang, lesson) {
  const c = lesson.change;
  const subj = lesson.subject ? ` (${lesson.subject})` : '';
  if (lang === 'en') {
    const which = lesson.caption ? `lesson ${lesson.caption}` : (c.time || 'a lesson');
    switch (c.category) {
      case 'cancelled': return `${which} cancelled${subj}`;
      case 'substitution': return `${which} substitution${subj}`;
      case 'room': return `${which} in another room${lesson.room ? ` (${lesson.room})` : ''}`;
      case 'added': return `extra ${which}${subj}`;
      default: return `${which}: ${c.description || c.typeName || 'change'}`;
    }
  }
  const which = lesson.caption ? `${lesson.caption}. hodina` : (c.time || 'hodina');
  switch (c.category) {
    case 'cancelled': return `${which} odpadá${subj}`;
    case 'substitution': return `${which} se supluje${subj}`;
    case 'room': return `${which} v jiné učebně${lesson.room ? ` (${lesson.room})` : ''}`;
    case 'added': return `navíc ${which}${subj}`;
    default: return `${which}: ${c.description || c.typeName || 'změna'}`;
  }
}

// "Cast a text to Google" reads at most 200 characters
const SUMMARY_MAX = 200;

function uniq(list) {
  return [...new Set(list.filter(Boolean))];
}

function joinAnd(lang, items) {
  const and = lang === 'en' ? 'and' : 'a';
  if (items.length <= 1) return items.join('');
  return `${items.slice(0, -1).join(', ')} ${and} ${items[items.length - 1]}`;
}

/**
 * Picks optional parts in priority order as long as the text stays within
 * `max` characters (each part has shorter fallbacks), then puts them in
 * reading order.
 */
function assemble(head, optional, readingOrder, max) {
  const chosen = {};
  let len = head.length;
  for (const opt of optional) {
    for (const variant of opt.variants) {
      if (len + 1 + variant.length <= max) {
        chosen[opt.key] = variant;
        len += 1 + variant.length;
        break;
      }
    }
  }
  return [head, ...readingOrder.filter((k) => chosen[k]).map((k) => chosen[k])].join(' ');
}

/**
 * What awaits a student on a day, meant for a speaker or a notification and
 * kept within 200 characters: "Dnes má Tomík 5 hodin, od 8:55 do 13:30.
 * Předměty: … Změny: … Akce: … Odevzdat úkol: …". When everything does not
 * fit, the subject list shrinks to the first lesson and details are dropped
 * in this order: subjects, homework, events, changes.
 *
 * @param {object} p
 * @param {Array<{title: string, time?: string}>} [p.events]   school events that day
 * @param {string[]} [p.homework]                              subjects with homework due that day
 */
function daySummary(lang, {
  name, date, today, day, events = [], homework = [], max = SUMMARY_MAX,
}) {
  const en = lang === 'en';
  const label = capitalize(relativeDay(lang, date, today));
  if (!day) {
    return en
      ? `${label}: no timetable available for ${name}.`
      : `${label}: rozvrh pro ${name} není k dispozici.`;
  }

  const eventTexts = events.map((e) => `${e.title}${e.time ? (en ? ` at ${e.time}` : ` od ${e.time}`) : ''}`);
  const eventPart = eventTexts.length ? {
    key: 'events',
    variants: [
      `${en ? 'Events' : 'Akce'}: ${eventTexts.join('; ')}.`,
      `${en ? 'Events' : 'Akce'}: ${events.map((e) => e.title).join('; ')}.`,
    ],
  } : null;

  const active = activeLessons(day);
  if (!active.length) {
    const reason = day.description || dayTypeLabel(lang, day.dayType);
    const head = en
      ? `${label} ${name} has no school${reason ? ` (${reason})` : ''}.`
      : `${label} nemá ${name} vyučování${reason ? ` (${reason})` : ''}.`;
    return assemble(head, eventPart ? [eventPart] : [], ['events'], max);
  }

  const first = active[0];
  const last = active[active.length - 1];
  const head = en
    ? `${label} ${name} has ${active.length} ${active.length === 1 ? 'lesson' : 'lessons'}, from ${first.begin} to ${last.end}.`
    : `${label} má ${name} ${active.length} ${lessonsWordCs(active.length)}, od ${first.begin} do ${last.end}.`;

  const optional = [];
  const changed = day.lessons.filter((l) => l.change);
  if (changed.length) {
    const word = en ? 'Changes' : 'Změny';
    optional.push({
      key: 'changes',
      variants: [
        `${word}: ${uniq(changed.map((l) => changePhrase(lang, l))).join(', ')}.`,
        `${word}: ${uniq(changed.map((l) => changePhrase(lang, { ...l, subject: '', room: '' }))).join(', ')}.`,
        en ? `Timetable changes: ${changed.length}.` : `Změny v rozvrhu: ${changed.length}.`,
      ],
    });
  }
  if (eventPart) optional.push(eventPart);
  if (homework.length) {
    optional.push({
      key: 'homework',
      variants: [`${en ? 'Homework due' : 'Odevzdat úkol'}: ${joinAnd(lang, uniq(homework))}.`],
    });
  }
  const subjects = uniq(active.map((l) => l.subject || l.subjectAbbrev));
  if (subjects.length) {
    optional.push({
      key: 'subjects',
      variants: [
        `${en ? 'Subjects' : 'Předměty'}: ${joinAnd(lang, subjects)}.`,
        `${en ? 'First lesson' : 'První hodina'}: ${subjects[0]}.`,
      ],
    });
  }
  return assemble(head, optional, ['subjects', 'changes', 'events', 'homework'], max);
}

function lessonLabel(lesson) {
  return `${lesson.begin} ${lesson.subject || lesson.subjectAbbrev || '?'}${lesson.room ? ` (${lesson.room})` : ''}`;
}

/** Value of the "Next lesson" capability. */
function nextLesson(lang, days, today, nowMin) {
  const tx = t(lang);
  for (const l of activeLessons(days[today])) {
    const b = parseTime(l.begin);
    const e = parseTime(l.end);
    if (b === null || e === null) continue;
    if (b <= nowMin && nowMin < e) {
      return `${capitalize(tx.now)}: ${l.subject || l.subjectAbbrev || '?'} (${tx.until} ${l.end})`;
    }
    if (b > nowMin) return lessonLabel(l);
  }
  const future = Object.keys(days).filter((d) => d > today).sort();
  for (const date of future) {
    const active = activeLessons(days[date]);
    if (active.length) return `${relativeDay(lang, date, today)} ${lessonLabel(active[0])}`;
  }
  return tx.none;
}

module.exports = {
  formatDate,
  relativeDay,
  changeLabel,
  dayTypeLabel,
  changePhrase,
  daySummary,
  nextLesson,
  none: (lang) => t(lang).none,
};
