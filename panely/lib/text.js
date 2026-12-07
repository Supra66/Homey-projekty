'use strict';

/**
 * Text helpers for openHASP labels.
 *
 * The built-in Roboto Condensed font of openHASP 0.7 covers ASCII, Latin-1,
 * Latin-2 (so all Czech letters), Cyrillic, Greek and Vietnamese, plus about
 * 146 Material Design icons in the private use area. Anything else (emoji,
 * symbols) would show as an empty box, so it is removed here.
 */

const MAX_DEFAULT = 40;

// nbsp ¡ £ ° ± ² ³ µ ¿ (the other Latin-1 signs are not in the font)
const LATIN1_SIGNS = new Set([0xa0, 0xa1, 0xa3, 0xb0, 0xb1, 0xb2, 0xb3, 0xb5, 0xbf]);

// characters the font lacks, written with ones it has
const REPLACE = {
  0x2010: '-', 0x2011: '-', 0x2012: '-', 0x2013: '-', 0x2014: '-', 0x2015: '-', 0x2212: '-',
  0x2018: "'", 0x2019: "'", 0x201a: "'", 0x201c: '"', 0x201d: '"', 0x201e: '"', 0xab: '"', 0xbb: '"',
  0xb7: '•', 0x2026: '...',
};

function isSupportedChar(cp) {
  if (cp === 0x0a) return true; // line break
  if (cp < 0x20) return false;
  if (cp <= 0x7e) return true; // ASCII
  if (cp >= 0xa0 && cp <= 0xbf) return LATIN1_SIGNS.has(cp); // only some signs are in the panel font
  if (cp >= 0xc0 && cp <= 0x24f) return true; // Latin-1 letters + Latin Extended-A/B (cs, sk, pl, hu…)
  if (cp >= 0x370 && cp <= 0x3ff) return true; // Greek
  if (cp >= 0x400 && cp <= 0x45f) return true; // Cyrillic
  if (cp >= 0x1ea0 && cp <= 0x1ef9) return true; // Vietnamese
  if (cp === 0x2022) return true; // bullet
  if (cp === 0x20ac || cp === 0x2030 || cp === 0x2031 || cp === 0x20ab) return true; // € ‰ ‱ ₫
  if (cp >= 0xe000 && cp <= 0xf8ff) return true; // icons (private use area)
  return false;
}

/**
 * Cleans a name for display: removes unsupported characters, '#' (openHASP uses
 * it for colouring text), collapses spaces and shortens long text.
 */
function clean(text, max = MAX_DEFAULT) {
  if (text === null || text === undefined) return '';
  let out = '';
  for (const ch of String(text)) {
    const cp = ch.codePointAt(0);
    if (ch === '#') continue;
    if (isSupportedChar(cp)) out += ch;
    else if (REPLACE[cp]) out += REPLACE[cp];
  }
  out = out.replace(/[ \t]+/g, ' ').replace(/ *\n */g, '\n').trim();
  if (max && [...out].length > max) {
    out = `${[...out].slice(0, max - 1).join('').trimEnd()}...`;
  }
  return out;
}

/** Upper-cases the first letter ("světlo" -> "Světlo"). */
function capitalize(text) {
  if (!text) return text;
  const chars = [...text];
  chars[0] = chars[0].toLocaleUpperCase('cs');
  return chars.join('');
}

/**
 * Shortens a device name inside its room: "Kuchyň světlo linka" in the zone
 * "Kuchyň" becomes "Světlo linka". Names that would end up empty stay as they are.
 */
function shortName(name, zoneName) {
  const n = String(name || '').trim();
  const z = String(zoneName || '').trim();
  if (!z || n.length <= z.length) return n;
  const lowerN = n.toLocaleLowerCase('cs');
  const lowerZ = z.toLocaleLowerCase('cs');
  if (!lowerN.startsWith(lowerZ)) return n;
  const rest = n.slice(z.length).replace(/^[\s\-–:,·]+/, '');
  if (!rest) return n;
  return capitalize(rest);
}

/** Reads a Homey title that can be a string or {en: "...", cs: "..."}. */
function titleOf(title, fallback = '') {
  if (title === null || title === undefined) return fallback;
  if (typeof title === 'string') return title;
  if (typeof title === 'object') {
    return title.cs || title.en || Object.values(title).find(v => typeof v === 'string') || fallback;
  }
  return String(title);
}

/** Byte length of a string in UTF-8. */
function utf8Length(text) {
  return Buffer.byteLength(String(text), 'utf8');
}

module.exports = {
  clean,
  capitalize,
  shortName,
  titleOf,
  utf8Length,
  isSupportedChar,
};
