'use strict';

/**
 * Small date/text helpers. All "date strings" are local calendar dates in the
 * form YYYY-MM-DD; times are "H:MM" strings as Bakaláři returns them.
 */

function pad(n) {
  return String(n).padStart(2, '0');
}

function localParts(date, timeZone) {
  const fmt = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  const parts = {};
  for (const p of fmt.formatToParts(date)) parts[p.type] = p.value;
  return parts;
}

/** Local calendar date (YYYY-MM-DD) of `date` in `timeZone`. */
function localDate(date, timeZone) {
  const p = localParts(date, timeZone);
  return `${p.year}-${p.month}-${p.day}`;
}

/** Minutes since local midnight of `date` in `timeZone`. */
function localMinutes(date, timeZone) {
  const p = localParts(date, timeZone);
  return (Number(p.hour) % 24) * 60 + Number(p.minute);
}

/** "2026-11-12T09:00:00+01:00" → "9:00" in `timeZone`, invalid → "" */
function formatHm(iso, timeZone) {
  const t = Date.parse(iso || '');
  if (!Number.isFinite(t)) return '';
  const m = localMinutes(new Date(t), timeZone);
  return `${Math.floor(m / 60)}:${pad(m % 60)}`;
}

function toUtc(dateStr) {
  const [y, m, d] = String(dateStr).split('-').map(Number);
  return Date.UTC(y, m - 1, d);
}

function addDays(dateStr, n) {
  const t = new Date(toUtc(dateStr) + n * 86400000);
  return `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`;
}

/** Whole days from `a` to `b` (b - a). */
function diffDays(a, b) {
  return Math.round((toUtc(b) - toUtc(a)) / 86400000);
}

/** 0 = Sunday … 6 = Saturday */
function weekday(dateStr) {
  return new Date(toUtc(dateStr)).getUTCDay();
}

/** "8:05" → 485, invalid → null */
function parseTime(str) {
  const m = /^(\d{1,2}):(\d{2})/.exec(String(str || '').trim());
  if (!m) return null;
  return Number(m[1]) * 60 + Number(m[2]);
}

/** "2,86 " → 2.86, "" → null */
function toNumber(str) {
  if (typeof str === 'number') return Number.isFinite(str) ? str : null;
  const s = String(str || '').trim().replace(',', '.');
  if (!s) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

function clean(value) {
  if (value === null || value === undefined) return '';
  return String(value).trim();
}

const ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
};

/** Turns Bakaláři's HTML message bodies into plain text. */
function stripHtml(html, maxLength = 1000) {
  let s = String(html || '')
    .replace(/<\s*br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|h\d)>/gi, '\n')
    .replace(/<[^>]*>/g, '')
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, code) => {
      if (code[0] === '#') {
        const n = code[1].toLowerCase() === 'x' ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
        return Number.isFinite(n) ? String.fromCodePoint(n) : m;
      }
      return ENTITIES[code.toLowerCase()] !== undefined ? ENTITIES[code.toLowerCase()] : m;
    })
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n+/g, '\n')
    .trim();
  if (s.length > maxLength) s = `${s.slice(0, maxLength - 1)}…`;
  return s;
}

function capitalize(s) {
  const str = String(s || '');
  return str ? str[0].toUpperCase() + str.slice(1) : str;
}

module.exports = {
  localDate,
  localMinutes,
  formatHm,
  addDays,
  diffDays,
  weekday,
  parseTime,
  toNumber,
  clean,
  stripHtml,
  capitalize,
};
