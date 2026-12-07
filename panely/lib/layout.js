'use strict';

/**
 * Builds the openHASP objects (jsonl lines) for one 480 x 480 panel.
 *
 * Pages
 *   0     header (room name, all-lights button, clock) and tab bar, on top of every page
 *   1..4  the user's pages: a grid of tiles (lights, switches, thermostats, sensors,
 *         radio, presets, flow buttons)
 *   5     radio: now playing, presets, play/power and volume (opened from a radio tile)
 *   6     light page: brightness, colours and whites of one light or a group (opened by holding the tile)
 *   7     thermostat: temperature and target with - / + (opened from a thermostat tile)
 *   8     screen saver while the panel is dimmed: clock, date, temperature, humidity
 *   9     bass and treble with - / + (opened from a "Basy a výšky" tile)
 *
 * Object ids
 *   p0b1 header background   p0b2 title    p0b3 clock    p0b4 all-lights button
 *   p0b10 tab bar background p0b11..14 tabs  p0b15 tab indicator
 *   pNb19 "nothing here" text
 *   pNb20+i tile i, 60+i icon, 80+i name, 100+i state text; a volume tile also has
 *   140+i (-) and 160+i (+) buttons
 *   p5b1 now playing card  p5b2 icon  p5b3 title  p5b4 subtitle  p5b5 back  p5b6 input (Wi-Fi / LINE…)
 *   p5b20+i preset button i
 *   p5b40 play / power button  p5b41 volume -  p5b42 volume bar  p5b43 volume text  p5b44 volume +
 *   p6b1 back  p6b2 light name  p6b3 percent  p6b4 slider  p6b5 on/off button
 *   p6b10+i colour i (SWATCHES)  p6b18+i white i (WHITES)
 *   p7b1 back  p7b2 name  p7b3 measured temperature  p7b4 target  p7b5 minus  p7b6 plus
 *   p9b1 back  p9b2 title  p9b10..13 bass: name, -, value, +  p9b20..23 treble  p9b50..53 crossover frequency
 *   p9b30 back to 0  p9b31 crossover on / off
 *   p8b1 clock  p8b2 date  p8b3 thermometer icon  p8b4 temperature  p8b5 humidity icon  p8b6 humidity  p8b7 room
 */

const { clean } = require('./text');
const { describe, windText } = require('./weather');

/**
 * On an input, does the device say what plays there (a central radio on LINE IN, mirrored by
 * Arylic Plus)? Not when it only repeats the input's name, nor the song left from before the switch.
 */
function inputTrack(speaker, input) {
  const track = speaker && speaker.track ? String(speaker.track).trim() : '';
  return !!track && track !== input && track !== speaker.staleTrack;
}
const { isNetworkSource, splitPresetTitle } = require('./model');

const SCREEN = 480;
const HEADER_H = 64;
const TABBAR_H = 64;
const MARGIN = 12;
const GAP = 10;
const MAX_LIGHTS = 12; // tiles per page
const MAX_PAGES = 4;
const RADIO_PAGE = 5;
const ART_ID = 200; // album art in a Now playing tile: ART_ID + tile index
const RADIO_ART = 56; // album art on the radio page
const DIMMER_PAGE = 6;
const THERMO_PAGE = 7;
const SAVER_PAGE = 8;
const TONE_PAGE = 9;
/** Big sizes come from the TrueType font of openHASP on the ESP32-S3 (FreeType). */
const SAVER_FONT = { clock: 112, value: 48 };

/**
 * Line heights of the built-in openHASP fonts (robotocondensed_regular_*_all).
 * A label lower than one line makes openHASP (LVGL 7, mode "dots") cut the last
 * letters off even when the text fits, so every label is at least this high.
 */
const LINE = { 12: 18, 16: 23, 24: 32, 32: 43, 48: 58, 112: 132 };
const MAX_PRESETS = 12; // buttons on the radio page; a longer list has pages (the last button: Další)
const MAX_ENTRIES = 66;

/** Material Design icons built into openHASP (MDI code point F0xxx is served at Exxx). */
const ICON_CODES = {
  'weather-fog': 'E591',
  'weather-hail': 'E592',
  'weather-lightning': 'E593',
  'weather-lightning-rainy': 'E67E',
  'weather-partly-cloudy': 'E595',
  'weather-pouring': 'E596',
  'weather-rainy': 'E597',
  'weather-snowy': 'E598',
  'weather-snowy-rainy': 'E67F',
  'weather-windy': 'E59D',
  'lightbulb': 'E335',
  'lightbulb-on': 'E6E8',
  'music': 'E75A',
  'play': 'E40A',
  'pause': 'E3E4',
  'stop': 'E4DB',
  'power': 'E425',
  'minus': 'E374',
  'plus': 'E415',
  'chevron-left': 'E141',
  'volume-high': 'E57E',
  'volume-medium': 'E580',
  'volume-mute': 'E75F',
  'arrow-right-box': 'E6C2',
  'speaker': 'E4C3',
  'power-plug': 'E6A5',
  'fan': 'E210',
  'television': 'E502',
  'radiator': 'E438',
  'kettle': 'E5FA',
  'coffee': 'E176',
  'washing-machine': 'E72A',
  'dishwasher': 'EAAC',
  'air-conditioner': 'E01B',
  'robot-vacuum': 'E70D',
  'stove': 'E4DE',
  'thermometer': 'E50F',
  'water-percent': 'E58E',
  'water': 'E58C',
  'leaf': 'E32A',
  'weather-sunny': 'E599',
  'weather-cloudy': 'E590',
  'weather-night': 'E594',
  'run': 'E70E',
  'fire': 'E238',
  'snowflake': 'E717',
  'door-open': 'E81C',
  'door-closed': 'E81B',
  'sofa': 'E4B9',
  'home': 'E2DC',
  'bed': 'E2E3',
  'lock': 'E33E',
  'blinds': 'E0AC',
  'silverware-fork-knife': 'EA70',
  'shower': 'E9A0',
  'bell': 'E09A',
  'car': 'E10B',
  'check': 'E12C',
  'cog': 'E493',
};

const ICON = {};
for (const [name, hex] of Object.entries(ICON_CODES)) ICON[name] = String.fromCharCode(parseInt(hex, 16));

/** Icons offered for flow buttons, with their Czech names for the settings page. */
const BUTTON_ICONS = [
  ['play', 'Spustit'], ['television', 'Televize'], ['music', 'Hudba'], ['sofa', 'Gauč'],
  ['home', 'Domov'], ['bed', 'Postel'], ['weather-night', 'Noc'], ['weather-sunny', 'Den'],
  ['power', 'Vypínač'], ['lightbulb', 'Světlo'], ['fan', 'Větrák'], ['blinds', 'Žaluzie'],
  ['lock', 'Zámek'], ['coffee', 'Káva'], ['silverware-fork-knife', 'Jídlo'], ['shower', 'Sprcha'],
  ['bell', 'Zvonek'], ['car', 'Auto'], ['fire', 'Topení'], ['snowflake', 'Chlazení'], ['check', 'Hotovo'],
];

const COLOR = {
  page: '#0D1116',
  header: '#12171D',
  line: '#232A33',
  title: '#F2F4F7',
  muted: '#8B96A5',
  clock: '#AAB4C0',
  tile: '#1E252E',
  tilePressed: '#2A333E',
  tileText: '#E6EAF0',
  tileIcon: '#8B96A5',
  on: '#F2B33D',
  onPressed: '#D99A28',
  onText: '#1B1406',
  onIcon: '#3A2A05',
  accent: '#3D8BFD',
  accentPressed: '#2F6FD0',
  white: '#FFFFFF',
  card: '#161C24',
  heat: '#FF8A4C',
  mute: '#F25C54',
};

/** Colours a tile can have (for lights and switches when on, active radio/preset/button, icons). */
const TILE_COLORS = [
  ['yellow', 'Žlutá', '#F2B33D'],
  ['orange', 'Oranžová', '#FF8A4C'],
  ['red', 'Červená', '#F25C54'],
  ['pink', 'Růžová', '#F06292'],
  ['purple', 'Fialová', '#A77BF3'],
  ['blue', 'Modrá', '#3D8BFD'],
  ['cyan', 'Tyrkysová', '#2EC4D6'],
  ['green', 'Zelená', '#4CC38A'],
  ['white', 'Bílá', '#E6EAF0'],
];
const TILE_COLOR = Object.fromEntries(TILE_COLORS.map(([id, , hex]) => [id, hex]));

function rgb(hex) {
  const n = parseInt(String(hex).slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

/** Lighter (amount > 0) or darker (amount < 0) shade of a colour. */
function shade(hex, amount) {
  const out = rgb(hex).map(c => Math.round(amount < 0 ? c * (1 + amount) : c + (255 - c) * amount));
  return `#${out.map(c => Math.max(0, Math.min(255, c)).toString(16).padStart(2, '0')).join('').toUpperCase()}`;
}

/** Whether dark text reads better on this colour than white. */
function isLight(hex) {
  const [r, g, b] = rgb(hex).map(c => {
    const v = c / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.3;
}

/** Rows and columns for n tiles in an area, chosen so tiles stay large. */
function lightGrid(n) {
  if (n <= 1) return { cols: 1, rows: 1 };
  if (n === 2) return { cols: 1, rows: 2 };
  if (n === 3) return { cols: 1, rows: 3 };
  if (n === 4) return { cols: 2, rows: 2 };
  if (n <= 6) return { cols: 2, rows: 3 };
  if (n <= 9) return { cols: 3, rows: 3 };
  return { cols: 3, rows: 4 };
}

/**
 * Buttons of the radio page: My radio stations of the radio (Arylic Plus 2.1+) or its presets,
 * as model.radio.list says ('auto': the stations when there are any).
 */
function radioEntries(radio) {
  if (!radio) return [];
  const presets = (radio.presets || []).map(p => ({ id: String(p.id), title: p.title, kind: 'preset' }));
  const stations = (radio.stations || []).map(x => ({ id: String(x.id), title: x.title, kind: 'station' }));
  if (radio.list === 'presets') return presets.length ? presets : stations;
  return stations.length ? stations : presets;
}

/** Text of a radio page button: "STATION - channel" shows the channel. */
function entryName(entry) {
  return splitPresetTitle(entry.title).name;
}

function presetGrid(n) {
  if (n <= 2) return { cols: 2, rows: 1 };
  if (n <= 4) return { cols: 2, rows: 2 };
  if (n <= 6) return { cols: 3, rows: 2 };
  if (n <= 9) return { cols: 3, rows: 3 };
  return { cols: 4, rows: 3 };
}

/** Cell rectangles for a grid filling the given area. */
function cells(area, cols, rows, count) {
  const w = Math.floor((area.w - GAP * (cols - 1)) / cols);
  const h = Math.floor((area.h - GAP * (rows - 1)) / rows);
  const out = [];
  for (let i = 0; i < count; i++) {
    const c = i % cols;
    const r = Math.floor(i / cols);
    out.push({ x: area.x + c * (w + GAP), y: area.y + r * (h + GAP), w, h });
  }
  return out;
}

/** Where the tiles go when a wide one (now playing) takes a whole row: [{ r, c, span }] and the rows. */
function placeTiles(wide, cols) {
  const spots = [];
  let r = 0;
  let c = 0;
  wide.forEach(w => {
    if (w) {
      if (c > 0) { r++; c = 0; }
      spots.push({ r, c: 0, span: cols });
      r++;
    } else {
      spots.push({ r, c, span: 1 });
      c++;
      if (c >= cols) { c = 0; r++; }
    }
  });
  return { spots, rows: c > 0 ? r + 1 : r };
}

/** Tile rectangles of a page; "now playing" is a whole row wide when the page has room for it. */
function pageCells(area, tiles) {
  const n = tiles.length;
  const wide = tiles.map(t => t.kind === 'nowplaying');
  const g = lightGrid(n);
  if (g.cols > 1 && wide.some(Boolean)) {
    const g2 = lightGrid(n + wide.filter(Boolean).length * (g.cols - 1));
    const plan = placeTiles(wide, g2.cols);
    if (g2.cols > 1 && plan.rows <= 4) {
      const w = Math.floor((area.w - GAP * (g2.cols - 1)) / g2.cols);
      const h = Math.floor((area.h - GAP * (plan.rows - 1)) / plan.rows);
      return plan.spots.map(p => ({
        x: area.x + p.c * (w + GAP), y: area.y + p.r * (h + GAP), w: p.span > 1 ? area.w : w, h, wide: p.span > 1,
      }));
    }
  }
  return cells(area, g.cols, g.rows, n);
}

/** -3, 0, +2 */
function signed(n) {
  return n > 0 ? `+${n}` : String(n);
}

/** Rough number of lines a text wraps to (Roboto Condensed is about 0.46 em per letter). */
function estimateLines(text, size, width) {
  const cw = size * 0.46;
  let lines = 1;
  let cur = 0;
  for (const word of String(text).split(/\s+/).filter(Boolean)) {
    const wl = [...word].length * cw;
    if (cur === 0) {
      cur = wl;
    } else if (cur + cw + wl <= width) {
      cur += cw + wl;
    } else {
      lines++;
      cur = wl;
    }
    while (cur > width) {
      lines++;
      cur -= width;
    }
  }
  return lines;
}

/** The biggest built-in font size at which all texts fit their buttons. */
function fitFont(texts, w, h, sizes = [24, 16]) {
  for (const size of sizes) {
    if (texts.every(t => estimateLines(t, size, w - 14) * size * 1.2 <= h - 6)) return size;
  }
  return sizes[sizes.length - 1];
}

function percent(dim) {
  if (dim === null || dim === undefined || Number.isNaN(Number(dim))) return null;
  return Math.max(0, Math.min(100, Math.round(Number(dim) * 100)));
}

class Layout {

  /**
   * @param {object} model
   * @param {string} model.title
   * @param {Array<{name:string, tiles:Array<object>}>} model.pages  tiles with kind and state:
   *   light {key,name,dimmable,on,dim}  switch {key,name,icon,on}
   *   thermostat {key,name,target,temperature,min,max,step,units}  sensor {key,name,values:[{cap,value,text}]}
   *   radio {key}  preset {key,preset,name}  button {key,name,icon,flash}
   * @param {?{presets:Array<{id:string,title:string}>, current:?string, power:?boolean}} model.radio
   * @param {?{playing:?boolean, volume:?number, track:?string, artist:?string,
   *           canPlay:boolean, canVolume:boolean}} model.speaker
   */
  constructor(model) {
    this.model = model;
    this.flat = { bg_grad_dir: 0 };
    this.userPages = (model.pages && model.pages.length ? model.pages : [{ name: '', tiles: [] }])
      .slice(0, MAX_PAGES)
      .map(p => (p.kind === 'weather' ? { name: p.name, kind: 'weather', tiles: [] } : { name: p.name, tiles: (p.tiles || []).slice(0, MAX_LIGHTS) }));
    this.hasTabs = this.userPages.length > 1;
    this.weatherPages = this.userPages.map((p, i) => (p.kind === 'weather' ? i : -1)).filter(i => i >= 0);
    const presets = radioEntries(model.radio);
    this.hasRadio = presets.length > 0 && this.allTiles().some(({ tile }) => tile.kind === 'radio');
    // all stations / presets; more than fit on the radio page are shown a page at a time,
    // in the same buttons (a page turn only changes their texts, nothing is created)
    this.entries = this.hasRadio ? presets.slice(0, MAX_ENTRIES) : [];
    this.paged = this.entries.length > MAX_PRESETS;
    this.perPage = this.paged ? MAX_PRESETS - 1 : MAX_PRESETS;
    this.listPages = Math.max(1, Math.ceil(this.entries.length / this.perPage));
    this.slotCount = this.paged ? MAX_PRESETS : this.entries.length;
    this.setListPage(model.radioListPage || 0);
    this.hasThermostat = this.allTiles().some(({ tile }) => tile.kind === 'thermostat');
    this.hasTone = !!model.tone && this.allTiles().some(({ tile }) => tile.kind === 'tone');
    this.hasSaver = !!(model.saver && model.saver.enabled);
    this.sources = this.hasRadio && model.radio.sources && model.radio.sources.length > 1 ? model.radio.sources : [];
    const bottom = this.hasTabs ? SCREEN - TABBAR_H - GAP : SCREEN - MARGIN;
    this.content = { x: MARGIN, y: HEADER_H + GAP, w: SCREEN - 2 * MARGIN, h: bottom - (HEADER_H + GAP) };
    this.cellsByPage = this.userPages.map(p => pageCells(this.content, p.tiles));
  }

  /** Every tile with its page index (0 based) and position. */
  allTiles() {
    const out = [];
    this.userPages.forEach((p, page) => p.tiles.forEach((tile, index) => out.push({ tile, page, index })));
    return out;
  }

  /** Where the tiles with this key are (the same device can be on several pages). */
  find(key) {
    return this.allTiles().filter(t => t.tile.key === key);
  }

  /**
   * The lights of the panel for the all-lights button: light tiles and groups of lights,
   * each once (the same light may be on more pages). Groups that switch on at 100 % are left
   * out, their lights are usually in other tiles already.
   */
  get lights() {
    const seen = new Set();
    return this.allTiles().filter(({ tile }) => {
      const unit = tile.kind === 'light' || (tile.kind === 'group' && tile.light && tile.mode === 'toggle');
      if (!unit || seen.has(tile.key)) return false;
      seen.add(tile.key);
      return true;
    }).map(t => t.tile);
  }

  /** openHASP page numbers that exist. */
  get pages() {
    const out = this.userPages.map((p, i) => i + 1);
    if (this.hasRadio) out.push(RADIO_PAGE);
    out.push(DIMMER_PAGE);
    if (this.hasThermostat) out.push(THERMO_PAGE);
    if (this.hasSaver) out.push(SAVER_PAGE);
    if (this.hasTone) out.push(TONE_PAGE);
    return out;
  }

  /** All objects for a full redraw, in drawing order (page 0 last so it stays on top). */
  build() {
    const objs = [];
    objs.push(...this.pageObjects());
    this.userPages.forEach((p, pi) => objs.push(...this.userPage(pi)));
    if (this.hasRadio) objs.push(...this.radioPage());
    objs.push(...this.dimmerPage(null));
    if (this.hasThermostat) objs.push(...this.thermostatPage(null));
    if (this.hasSaver) objs.push(...this.saverPage());
    if (this.hasTone) objs.push(...this.tonePage());
    objs.push(...this.header());
    if (this.hasTabs) objs.push(...this.tabBar(1));
    return objs;
  }

  pageObjects() {
    const n = this.userPages.length;
    const objs = this.userPages.map((p, i) => {
      const page = i + 1;
      const nav = n > 1
        ? { prev: page === 1 ? n : page - 1, next: page === n ? 1 : page + 1, back: 1, swipe: 1 }
        : { prev: 1, next: 1, back: 1 };
      return { page, id: 0, bg_color: COLOR.page, ...nav };
    });
    const sub = { bg_color: COLOR.page, prev: 1, next: 1, back: 1 };
    if (this.hasRadio) objs.push({ page: RADIO_PAGE, id: 0, ...sub });
    objs.push({ page: DIMMER_PAGE, id: 0, ...sub });
    if (this.hasThermostat) objs.push({ page: THERMO_PAGE, id: 0, ...sub });
    if (this.hasTone) objs.push({ page: TONE_PAGE, id: 0, ...sub });
    if (this.hasSaver) objs.push({ page: SAVER_PAGE, id: 0, bg_color: '#000000', prev: SAVER_PAGE, next: SAVER_PAGE, back: SAVER_PAGE });
    return objs;
  }

  // ---------------------------------------------------------------- header

  header() {
    const objs = [
      {
        page: 0, id: 1, obj: 'obj', x: 0, y: 0, w: SCREEN, h: HEADER_H, radius: 0,
        bg_color: COLOR.header, ...this.flat, border_width: 1, border_side: 1, border_color: COLOR.line, click: 0,
      },
      this.titleLabel(),
      {
        page: 0, id: 3, obj: 'label', x: 350, y: Math.round((HEADER_H - LINE[32]) / 2), w: 114, h: LINE[32], align: 'right',
        text: this.model.clock || '', text_font: 32, text_color: COLOR.clock,
      },
    ];
    if (this.lights.length >= 2) {
      objs.push({
        page: 0, id: 4, obj: 'btn', x: 290, y: 8, w: 56, h: 48, radius: 14,
        bg_color: COLOR.tile, bg_color02: COLOR.tilePressed, ...this.flat, border_width: 0,
        text_font: 32, ...this.allLightsStyle(),
      });
    }
    return objs;
  }

  /** Room name: as large as fits next to the all-lights button, never cut short. */
  titleLabel() {
    const text = clean(this.model.title, 24) || 'Panel';
    const w = this.lights.length >= 2 ? 266 : 326;
    const font = estimateLines(text, 32, w) > 1 ? 24 : 32;
    return {
      page: 0, id: 2, obj: 'label', mode: 'dots', text_font: font, text,
      x: 16, y: Math.round((HEADER_H - LINE[font]) / 2), w, h: LINE[font], text_color: COLOR.title,
    };
  }

  allLightsStyle() {
    const anyOn = this.lights.some(l => l.on);
    return { text: anyOn ? ICON['lightbulb-on'] : ICON.lightbulb, text_color: anyOn ? COLOR.on : COLOR.tileIcon };
  }

  /** The header button and the "all lights" tiles. */
  allLightsUpdate() {
    const out = this.lights.length >= 2 ? [{ page: 0, id: 4, ...this.allLightsStyle() }] : [];
    return out.concat(this.kindUpdate(['lights']));
  }

  /** Updates for all tiles of these kinds. */
  kindUpdate(kinds) {
    return this.allTiles()
      .filter(({ tile }) => kinds.includes(tile.kind))
      .flatMap(({ page, index }) => this.tileUpdate(page, index));
  }

  clockUpdate(text) {
    return [{ page: 0, id: 3, text: text || '' }];
  }

  // --------------------------------------------------------------- tab bar

  get tabWidth() {
    return Math.floor(SCREEN / this.userPages.length);
  }

  tabBar(activePage) {
    const n = this.userPages.length;
    const w = this.tabWidth;
    const objs = [{
      page: 0, id: 10, obj: 'obj', x: 0, y: SCREEN - TABBAR_H, w: SCREEN, h: TABBAR_H, radius: 0,
      bg_color: COLOR.header, ...this.flat, border_width: 1, border_side: 2, border_color: COLOR.line, click: 0,
    }];
    const names = this.userPages.map((p, i) => clean(p.name, 16) || `${i + 1}`);
    const font = names.every(t => estimateLines(t, 24, w - 16) === 1) ? 24 : 16;
    names.forEach((text, i) => {
      objs.push({
        page: 0, id: 11 + i, obj: 'btn', x: i * w, y: SCREEN - TABBAR_H, w: i === n - 1 ? SCREEN - i * w : w, h: TABBAR_H, radius: 0,
        bg_opa: 0, bg_color02: COLOR.tile, ...this.flat, border_width: 0, shadow_width: 0,
        text, text_font: font, mode: 'dots', align: 'center', action: { up: `page ${i + 1}` },
      });
    });
    objs.push({
      page: 0, id: 15, obj: 'obj', y: SCREEN - TABBAR_H, w: Math.min(120, w - 40), h: 4, radius: 2,
      bg_color: COLOR.on, ...this.flat, border_width: 0, click: 0,
    });
    objs.push(...this.tabsUpdate(activePage));
    return objs;
  }

  /** Highlights the tab of a user page (1..4); sub pages keep the tab they were opened from. */
  tabsUpdate(page) {
    if (!this.hasTabs) return [];
    const active = Math.max(1, Math.min(this.userPages.length, Number(page) || 1));
    const w = this.tabWidth;
    const iw = Math.min(120, w - 40);
    const out = this.userPages.map((p, i) => ({ page: 0, id: 11 + i, text_color: i + 1 === active ? COLOR.on : COLOR.muted }));
    out.push({ page: 0, id: 15, x: (active - 1) * w + Math.round((w - iw) / 2) });
    return out;
  }

  // ----------------------------------------------------------------- tiles

  /**
   * Geometry of the tiles on a page. Normal tiles are a centred stack: icon, name
   * (one or two lines), state. All tiles of a page share it, so icons, names and
   * states line up from tile to tile.
   */
  pageGeometry(pi) {
    const cellsOf = this.cellsByPage[pi];
    const tiles = this.userPages[pi].tiles.filter((tile, i) => !(cellsOf[i] && cellsOf[i].wide));
    const t = cellsOf.find(c => !c.wide) || cellsOf[0];
    if (!t) return null;
    const nameFont = t.w < 180 ? 16 : 24;
    const nameLineH = LINE[nameFont];
    const textW = t.w - 16;
    const views = tiles.map(tile => this.tileView(tile));
    let stateFont = views.some(v => v.big) ? 24 : 16;
    let lines = tiles.some(tile => estimateLines(clean(tile.name, 30), nameFont, textW) > 1) ? 2 : 1;
    // the icon glyph fills about 30 px of its 43 px line, starting 6 px down
    const ICON_H = 30;
    const stack = () => ICON_H + 4 + lines * nameLineH + 2 + LINE[stateFont];
    if (stack() > t.h - 8 && lines === 2) lines = 1;
    if (stack() > t.h - 8 && stateFont === 24) stateFont = 16;
    const top = Math.max(2, Math.round((t.h - stack()) / 2));
    return {
      nameFont, nameLineH, textW, lines, stateFont,
      iconY: top - 6,
      nameY: top + ICON_H + 4,
      stateY: top + ICON_H + 4 + lines * nameLineH + 2,
    };
  }

  userPage(pi) {
    const page = pi + 1;
    if (this.userPages[pi].kind === 'weather') return this.weatherPage(pi);
    const tiles = this.userPages[pi].tiles;
    if (!tiles.length) {
      return [{
        page, id: 19, obj: 'label', x: MARGIN, y: this.content.y + this.content.h / 2 - 40, w: this.content.w, h: 80,
        align: 'center', mode: 'break', text_font: 24, text_color: COLOR.muted,
        text: this.model.emptyText || 'Na této stránce\nnic není',
      }];
    }
    const objs = [];
    this.geometry = this.geometry || {};
    this.geometry[pi] = this.pageGeometry(pi);
    tiles.forEach((tile, i) => objs.push(...this.tile(pi, i)));
    return objs;
  }

  /**
   * The objects of one tile: a plain object as the tile (a button would stack its
   * children in a column on its own), icon, name and state labels inside it.
   */
  tile(pi, i) {
    const page = pi + 1;
    const tile = this.userPages[pi].tiles[i];
    const t = this.cellsByPage[pi][i];
    const g = (this.geometry && this.geometry[pi]) || this.pageGeometry(pi);
    const view = this.tileView(tile);
    const box = {
      page, id: 20 + i, obj: 'obj', x: t.x, y: t.y, w: t.w, h: t.h, radius: 16,
      ...this.flat, border_width: 0, shadow_width: 0,
    };
    const icon = { page, id: 60 + i, obj: 'label', parentid: 20 + i, text_font: 32, click: 0, h: LINE[32] };
    const name = {
      page, id: 80 + i, obj: 'label', parentid: 20 + i, mode: 'dots', click: 0, text: clean(tile.name, 30),
    };
    const state = { page, id: 100 + i, obj: 'label', parentid: 20 + i, mode: 'dots', click: 0 };
    const hero = t.w >= 300 && t.h >= 180;
    const compact = t.h < 90;
    let nowArt = null;
    if (tile.kind === 'nowplaying') {
      // what plays: icon left, song big, artist / station below; a touch does nothing
      box.click = 0;
      const big = t.h >= 140;
      const nf = big ? 32 : 24;
      const sf = big ? 24 : 16;
      const top = Math.max(2, Math.round((t.h - LINE[nf] - LINE[sf] - 2) / 2));
      Object.assign(icon, { x: 12, y: Math.round((t.h - LINE[32]) / 2), w: 44, align: 'center' });
      const art = this.artSlot(t);
      const src = art && this.model.art && this.model.art[art.s];
      const tx = src ? art.x : 66;
      Object.assign(name, { x: tx, y: top, w: t.w - tx - 12, h: LINE[nf], text_font: nf });
      Object.assign(state, { x: tx, y: top + LINE[nf] + 2, w: t.w - tx - 12, h: LINE[sf], text_font: sf });
      if (src) icon.hidden = 1;
      if (art) {
        nowArt = { page, id: ART_ID + i, obj: 'img', parentid: 20 + i, x: 10, y: Math.round((t.h - art.s) / 2), click: 0, hidden: src ? 0 : 1 };
        if (src) nowArt.src = src;
      }
    } else if (hero) {
      // one or two big tiles: everything centred and larger
      const cy = Math.round(t.h / 2);
      Object.assign(icon, { x: 14, y: cy - 66, w: t.w - 28, align: 'center' });
      Object.assign(name, { x: 14, y: cy - 20, w: t.w - 28, h: LINE[32], text_font: 32, align: 'center' });
      Object.assign(state, { x: 14, y: cy + 28, w: t.w - 28, h: LINE[24], text_font: 24, align: 'center' });
    } else if (compact && t.w < 220) {
      // many narrow tiles (three columns, four rows): icon left, name and state under each other
      Object.assign(icon, { x: 6, y: Math.round((t.h - LINE[32]) / 2), w: 40, align: 'center' });
      const top = Math.round((t.h - LINE[16] * 2) / 2);
      Object.assign(name, { x: 48, y: top, w: t.w - 54, h: LINE[16], text_font: 16 });
      Object.assign(state, { x: 48, y: top + LINE[16], w: t.w - 54, h: LINE[16], text_font: 16 });
    } else if (compact) {
      // many tiles on a page: one row, icon left, name, state right
      const lineH = LINE[g.nameFont];
      Object.assign(icon, { x: 12, y: Math.round((t.h - LINE[32]) / 2), w: 40 });
      Object.assign(name, { x: 58, y: Math.round((t.h - lineH) / 2), w: t.w - 58 - 96, h: lineH, text_font: g.nameFont });
      Object.assign(state, { x: t.w - 92, y: Math.round((t.h - LINE[16]) / 2), w: 80, h: LINE[16], text_font: 16, align: 'right' });
    } else {
      // centred stack: icon, name, state
      const own = estimateLines(name.text, g.nameFont, g.textW) > 1 ? 2 : 1;
      const lines = Math.min(own, g.lines);
      // a one-line name in a two-line page sits in the middle of the box
      const nameY = g.nameY + Math.round(((g.lines - lines) * g.nameLineH) / 2);
      const stateFont = view.big && g.stateFont === 24 && estimateLines(clean(view.state, 40), 24, g.textW) === 1 ? 24 : 16;
      const stateY = g.stateY + (stateFont === 16 && g.stateFont === 24 ? Math.round((LINE[24] - LINE[16]) / 2) : 0);
      Object.assign(icon, { x: 8, y: Math.max(0, g.iconY), w: t.w - 16, align: 'center' });
      Object.assign(name, { x: 8, y: nameY, w: g.textW, h: lines * g.nameLineH, text_font: g.nameFont, align: 'center' });
      Object.assign(state, { x: 8, y: stateY, w: g.textW, h: LINE[stateFont], text_font: stateFont, align: 'center' });
    }
    const objs = [box, icon, name, state];
    if (nowArt) objs.push(nowArt);
    if (tile.kind === 'volume') {
      // the - and + signs at the edges, and two invisible halves over the whole tile:
      // a tap anywhere on the left half is quieter, on the right half louder
      const bw = Math.min(72, Math.round(t.w / 3));
      const sign = { obj: 'label', parentid: 20 + i, y: Math.round((t.h - LINE[32]) / 2), w: bw, h: LINE[32],
        align: 'center', click: 0, text_font: 32, text_color: COLOR.tileText };
      objs.push({ page, id: 120 + i, x: 0, text: ICON.minus, ...sign });
      objs.push({ page, id: 180 + i, x: t.w - bw, text: ICON.plus, ...sign });
      const left = Math.floor(t.w / 2);
      const half = { obj: 'btn', parentid: 20 + i, y: 0, h: t.h, radius: 16, bg_opa: 0, bg_color02: COLOR.tilePressed,
        ...this.flat, border_width: 0, shadow_width: 0, text: '' };
      objs.push({ page, id: 140 + i, x: 0, w: left, ...half });
      objs.push({ page, id: 160 + i, x: left, w: t.w - left, ...half });
    }
    // apply the current state to the freshly created objects
    this.tileUpdate(pi, i).forEach(u => {
      const target = objs.find(o => o.id === u.id);
      if (target) Object.assign(target, u);
    });
    return objs;
  }

  /** How a tile looks in its current state; a tile may have its own colour. */
  tileView(tile) {
    const color = tile.color && TILE_COLOR[tile.color] ? TILE_COLOR[tile.color] : null;
    const base = {
      bg: COLOR.tile, bgPressed: COLOR.tilePressed, icon: ICON.power, iconColor: color || COLOR.tileIcon,
      nameColor: COLOR.tileText, state: '', stateColor: COLOR.muted, big: false,
    };
    const filled = (bg, dflt) => {
      const c = bg || dflt;
      const dark = isLight(c);
      return {
        bg: c,
        bgPressed: shade(c, -0.14),
        iconColor: dark ? shade(c, -0.72) : COLOR.white,
        nameColor: dark ? shade(c, -0.82) : COLOR.white,
        stateColor: dark ? shade(c, -0.72) : COLOR.white,
      };
    };
    const onStyle = filled(color, COLOR.on);
    const activeStyle = filled(color, COLOR.accent);
    switch (tile.kind) {
      case 'light':
      case 'switch': {
        const on = !!tile.on;
        const p = percent(tile.dim);
        let state = on ? 'Zap' : 'Vyp';
        if (on && tile.dimmable && p !== null) state = `${p} %`;
        const icon = tile.kind === 'light'
          ? (on ? ICON['lightbulb-on'] : ICON.lightbulb)
          : ICON[tile.icon] || ICON.power;
        return { ...base, ...(on ? onStyle : {}), icon, state };
      }
      case 'thermostat': {
        const measured = tile.temperature !== null && tile.temperature !== undefined;
        const target = tile.target !== null && tile.target !== undefined;
        const heating = measured && target && tile.target > tile.temperature + 0.2;
        let state = '-';
        if (measured && target) state = `${formatTemp(tile.temperature)} °C, cíl ${formatTemp(tile.target)}`;
        else if (measured) state = `${formatTemp(tile.temperature)} °C`;
        else if (target) state = `cíl ${formatTemp(tile.target)} °C`;
        return {
          ...base,
          icon: ICON.thermometer,
          iconColor: heating ? COLOR.heat : (color || COLOR.tileIcon),
          big: true,
          state,
          stateColor: heating ? COLOR.heat : COLOR.title,
        };
      }
      case 'sensor': {
        const values = tile.values || [];
        const main = values[0] || { cap: '', text: '-' };
        const alarm = /^alarm_/.test(main.cap) && !!main.value;
        let icon = ICON.thermometer;
        if (main.cap === 'alarm_contact') icon = main.value ? ICON['door-open'] : ICON['door-closed'];
        else if (SENSOR_ICONS[main.cap]) icon = ICON[SENSOR_ICONS[main.cap]];
        return {
          ...base,
          bgPressed: COLOR.tile,
          icon,
          iconColor: alarm ? COLOR.heat : (color || COLOR.accent),
          big: true,
          state: values.slice(0, 2).map(v => v.text).join('  •  ') || '-',
          stateColor: alarm ? COLOR.heat : COLOR.title,
        };
      }
      case 'radio': {
        // "Rádia": opens the choice of stations; below what plays
        // another input (LINE…) plays: the radio is not in use, the input tile shows it
        const r = this.radioInfo();
        const active = r.playing && r.network;
        let state = r.playing ? 'Hraje' : 'Pauza';
        if (r.now) state = entryName(r.now);
        if (!r.network) state = '';
        if (r.off) state = 'Vyp';
        return {
          ...base,
          ...(active ? activeStyle : {}),
          icon: ICON.speaker,
          iconColor: active ? activeStyle.iconColor : (color || COLOR.accent),
          state,
        };
      }
      case 'nowplaying': {
        const np = this.nowPlaying();
        return {
          ...base,
          bgPressed: base.bg,
          icon: ICON.music,
          iconColor: np.playing ? (color || COLOR.accent) : COLOR.muted,
          name: np.title,
          nameColor: np.playing ? COLOR.title : COLOR.muted,
          state: np.subtitle,
        };
      }
      case 'tone': {
        const tone = this.model.tone || {};
        const parts = [];
        if (tone.bass !== null && tone.bass !== undefined) parts.push(`B ${signed(tone.bass)}`);
        if (tone.treble !== null && tone.treble !== undefined) parts.push(`V ${signed(tone.treble)}`);
        return { ...base, icon: ICON.cog, iconColor: color || COLOR.accent, state: parts.join(' • ') };
      }
      case 'preset': {
        const r = this.radioInfo();
        const active = !r.off && r.network && !r.stationId && r.current === String(tile.preset);
        return {
          ...base,
          ...(active ? activeStyle : {}),
          icon: active ? ICON.music : ICON.play,
          iconColor: active ? activeStyle.iconColor : (color || COLOR.accent),
          state: active ? (r.playing ? 'Hraje' : 'Pauza') : clean(tile.station || '', 30),
        };
      }
      case 'station': {
        const r = this.radioInfo();
        const active = !r.off && r.network && r.stationId === String(tile.station);
        return {
          ...base,
          ...(active ? activeStyle : {}),
          icon: active ? ICON.music : ICON.play,
          iconColor: active ? activeStyle.iconColor : (color || COLOR.accent),
          state: active ? (r.playing ? 'Hraje' : 'Pauza') : clean(tile.sub || '', 30),
        };
      }
      case 'button': {
        // lit for a moment after a tap, or as long as its state device is on
        const lit = !!tile.flash || !!tile.on;
        return {
          ...base,
          ...(lit ? activeStyle : {}),
          icon: ICON[tile.icon] || ICON.play,
          iconColor: lit ? activeStyle.iconColor : (color || COLOR.accent),
          state: tile.on ? 'Zapnuto' : '',
        };
      }
      case 'source': {
        const r = this.radioInfo();
        const active = !r.off && r.sourceId === String(tile.source);
        return {
          ...base,
          ...(active ? activeStyle : {}),
          icon: ICON['arrow-right-box'],
          iconColor: active ? activeStyle.iconColor : (color || COLOR.accent),
          state: active ? 'Zap' : '',
        };
      }
      case 'volume': {
        const s = this.model.speaker || {};
        const vol = percent(s.volume);
        return {
          ...base,
          icon: s.muted ? ICON['volume-mute'] : ICON['volume-high'],
          iconColor: s.muted ? COLOR.muted : (color || COLOR.accent),
          state: s.muted ? 'Ztlumeno' : (vol === null ? '' : `${vol} %`),
          stateColor: COLOR.title,
          big: true,
        };
      }
      case 'voldown':
      case 'volup':
        return {
          ...base,
          icon: tile.kind === 'volup' ? ICON.plus : ICON.minus,
          iconColor: color || COLOR.accent,
          state: '',
        };
      case 'mute': {
        const s = this.model.speaker || {};
        const muted = !!s.muted;
        const style = muted ? filled(color, COLOR.mute) : {};
        return {
          ...base,
          ...style,
          icon: muted ? ICON['volume-mute'] : ICON['volume-high'],
          iconColor: muted ? style.iconColor : (color || COLOR.tileIcon),
          // the level shows here, so a row "Ztišit | Ztlumit | Zesílit" tells it in the middle
          state: muted ? 'Ztlumeno' : (percent(s.volume) === null ? 'Zvuk zap' : `${percent(s.volume)} %`),
        };
      }
      case 'group': {
        if (tile.mode === 'scene') {
          const active = !!tile.active;
          return {
            ...base,
            ...(active ? onStyle : {}),
            icon: active ? ICON['lightbulb-on'] : ICON.lightbulb,
            iconColor: active ? onStyle.iconColor : (color || COLOR.on),
            state: active ? 'Svítí' : '',
          };
        }
        const on = !!tile.on;
        const p = percent(tile.dim);
        let state = 'Vyp';
        if (on) {
          const part = tile.onCount < tile.total ? `${tile.onCount} z ${tile.total}` : '';
          const level = tile.dimmable && p !== null ? `${p} %` : (part ? '' : 'Zap');
          state = [part, level].filter(Boolean).join(' • ');
        }
        const icon = tile.light ? (on ? ICON['lightbulb-on'] : ICON.lightbulb) : ICON['power-plug'];
        return { ...base, ...(on ? onStyle : {}), icon, state };
      }
      case 'alloff': {
        const n = tile.onCount || 0;
        return {
          ...base,
          icon: ICON.power,
          iconColor: n ? (color || COLOR.on) : COLOR.tileIcon,
          state: n ? `Svítí ${n}` : (tile.scope === 'home' ? 'V domě je tma' : 'Zhasnuto'),
          stateColor: n ? COLOR.title : COLOR.muted,
        };
      }
      case 'play': {
        const s = this.model.speaker || {};
        const playing = !!s.playing;
        const track = [s.track, s.artist].filter(x => x && String(x).trim() && String(x).trim() !== '-').join(' • ');
        return {
          ...base,
          ...(playing ? activeStyle : {}),
          icon: playing ? ICON.pause : ICON.play,
          iconColor: playing ? activeStyle.iconColor : (color || COLOR.accent),
          state: playing ? (track || 'Hraje') : 'Pauza',
        };
      }
      case 'lights': {
        const lights = this.lights;
        const on = lights.filter(l => l.on).length;
        return {
          ...base,
          ...(on ? onStyle : {}),
          icon: on ? ICON['lightbulb-on'] : ICON.lightbulb,
          state: on ? `Svítí ${on} z ${lights.length}` : 'Zhasnuto',
        };
      }
      default:
        return base;
    }
  }

  // ---------------------------------------------------------------- weather

  /**
   * The weather page: now (big temperature and the sky), four values of the weather station,
   * and four days of forecast. this.model.weather = { station, forecast, stationName }
   */
  weatherPage(pi) {
    const page = pi + 1;
    const c = this.content;
    const card = { obj: 'obj', radius: 16, bg_color: COLOR.card, ...this.flat, border_width: 0, shadow_width: 0, click: 0 };
    const label = { obj: 'label', click: 0, mode: 'dots' };
    const g = WEATHER_GEOMETRY(c);
    const objs = [
      { page, id: 1, ...card, x: c.x, y: g.now.y, w: c.w, h: g.now.h },
      { page, id: 2, ...label, parentid: 1, x: 14, y: Math.round((g.now.h - LINE[32]) / 2) - 12, w: 48, h: LINE[32], text_font: 32, align: 'center', text: '' },
      { page, id: 3, ...label, parentid: 1, x: 70, y: 10, w: 210, h: LINE[48], text_font: 48, text_color: COLOR.title, text: '' },
      { page, id: 4, ...label, parentid: 1, x: 70, y: 10 + LINE[48] + 2, w: 230, h: LINE[16], text_font: 16, text_color: COLOR.muted, text: '' },
      { page, id: 5, ...label, parentid: 1, x: 290, y: 16, w: c.w - 290 - 14, h: LINE[24], text_font: 24, text_color: COLOR.title, align: 'right', text: '' },
      { page, id: 6, ...label, parentid: 1, x: 290, y: 16 + LINE[24] + 4, w: c.w - 290 - 14, h: LINE[16], text_font: 16, text_color: COLOR.muted, align: 'right', text: '' },
      { page, id: 7, ...label, parentid: 1, x: 14, y: g.now.h - LINE[16] - 8, w: 56, h: LINE[16], text_font: 16, align: 'center', text_color: COLOR.muted, text: '' },
    ];
    // four values of the station: label above, value below
    g.cells.forEach((cell, i) => {
      objs.push({ page, id: 10 + i, ...card, x: cell.x, y: cell.y, w: cell.w, h: cell.h });
      objs.push({ page, id: 20 + i, ...label, parentid: 10 + i, x: 6, y: 8, w: cell.w - 12, h: LINE[16], text_font: 16, align: 'center', text_color: COLOR.muted, text: WEATHER_CELLS[i] });
      objs.push({ page, id: 30 + i, ...label, parentid: 10 + i, x: 4, y: 8 + LINE[16] + 2, w: cell.w - 8, h: LINE[24], text_font: 24, align: 'center', text_color: COLOR.title, text: '' });
    });
    // four days: name, sky, temperatures, rain
    g.days.forEach((d, i) => {
      objs.push({ page, id: 40 + i, ...card, x: d.x, y: d.y, w: d.w, h: d.h });
      objs.push({ page, id: 50 + i, ...label, parentid: 40 + i, x: 4, y: 4, w: d.w - 8, h: LINE[16], text_font: 16, align: 'center', text_color: COLOR.muted, text: '' });
      objs.push({ page, id: 60 + i, ...label, parentid: 40 + i, x: 4, y: 4 + LINE[16], w: d.w - 8, h: LINE[32], text_font: 32, align: 'center', text: '' });
      objs.push({ page, id: 70 + i, ...label, parentid: 40 + i, x: 2, y: 4 + LINE[16] + LINE[32], w: d.w - 4, h: LINE[16], text_font: 16, align: 'center', text_color: COLOR.title, text: '' });
      objs.push({ page, id: 80 + i, ...label, parentid: 40 + i, x: 2, y: d.h - LINE[16] - 2, w: d.w - 4, h: LINE[16], text_font: 16, align: 'center', text_color: COLOR.accent, text: '' });
    });
    objs.push(...this.weatherUpdate().filter(u => u.page === page));
    return objs;
  }

  /** Texts and icons of the weather page(s) for the current data. */
  weatherUpdate() {
    if (!this.weatherPages.length) return [];
    const w = this.model.weather || {};
    const st = w.station || null;
    const fc = w.forecast || null;
    const now = (fc && fc.current) || {};
    const pick = (a, b) => (a !== null && a !== undefined ? a : (b !== null && b !== undefined ? b : null));
    const temp = pick(st && st.temperature, now.temperature);
    const feels = pick(st && st.feelsLike, now.feelsLike);
    const sky = fc && now.code !== null && now.code !== undefined ? describe(now.code, now.isDay) : null;
    // after midnight the forecast still starts with yesterday until it is fetched again
    const days = fc && fc.days ? fc.days.filter(d => !w.today || d.date >= w.today) : [];
    const today = days[0] && (!w.today || days[0].date === w.today) ? days[0] : null;
    const hum = pick(st && st.humidity, now.humidity);
    const pres = pick(st && st.pressure, now.pressure);
    const wind = pick(st && st.wind, now.wind);
    const gust = pick(st && st.gust, now.gust);
    const dir = st && (st.windAngle !== null || st.windLetters) ? windText(st.windAngle, st.windLetters) : windText(now.windAngle);
    const rainToday = st && st.rainTotal !== null ? st.rainTotal : (today ? today.rain : null);
    const sub = [feels !== null && temp !== null && Math.round(feels) !== Math.round(temp) ? `pocitově ${formatTemp(feels)} °C` : '', sky ? sky.text : '']
      .filter(Boolean).join(' • ');
    const values = [
      hum !== null ? `${Math.round(hum)} %` : '–',
      pres !== null ? `${Math.round(pres)} hPa` : '–',
      wind !== null ? `${Math.round(wind)} km/h${dir ? ` ${dir}` : ''}` : '–',
      rainToday !== null ? `${formatRain(rainToday)} mm` : '–',
    ];
    const out = [];
    for (const pi of this.weatherPages) {
      const page = pi + 1;
      out.push({ page, id: 2, text: sky ? ICON[sky.icon] : ICON.thermometer, text_color: sky ? WEATHER_TONE[sky.tone] : COLOR.muted });
      out.push({ page, id: 3, text: temp !== null ? `${formatTemp(temp)} °C` : '–' });
      out.push({ page, id: 4, text: clean(sub, 40) });
      out.push({ page, id: 5, text: today && today.max !== null ? `${Math.round(today.max)}° / ${Math.round(today.min)}°` : '' });
      out.push({ page, id: 6, text: gust !== null && wind !== null && gust > wind + 5 ? `nárazy ${Math.round(gust)} km/h` : (st && st.rainRate ? `prší ${formatRain(st.rainRate)} mm/h` : '') });
      out.push({ page, id: 7, text: st ? '' : '' });
      values.forEach((v, i) => out.push({ page, id: 30 + i, text: v }));
      for (let i = 0; i < 4; i++) {
        const d = days[i];
        if (!d) {
          out.push({ page, id: 50 + i, text: i === 0 && !fc ? 'Předpověď' : '' }, { page, id: 60 + i, text: '' },
            { page, id: 70 + i, text: i === 0 && !fc ? 'načítám' : '' }, { page, id: 80 + i, text: '' });
          continue;
        }
        const sk = describe(d.code, true);
        out.push(
          { page, id: 50 + i, text: dayName(d.date, d === today) },
          { page, id: 60 + i, text: ICON[sk.icon], text_color: WEATHER_TONE[sk.tone] },
          { page, id: 70 + i, text: d.max !== null ? `${Math.round(d.max)}° / ${Math.round(d.min)}°` : '' },
          { page, id: 80 + i, text: d.rain !== null && d.rain >= 0.1 ? `${formatRain(d.rain)} mm` : (d.prob !== null && d.prob >= 20 ? `${Math.round(d.prob)} %` : 'sucho'), text_color: d.rain !== null && d.rain >= 0.1 ? COLOR.accent : COLOR.muted },
        );
      }
    }
    return out;
  }

  // ------------------------------------------------------------- album art

  /** Where album art fits in a Now playing tile: a square at the left (none in a low tile). */
  artSlot(t) {
    if (!this.model.artOn) return null;
    const s = Math.min(t.h - 16, 120);
    return s >= 40 ? { s, x: 10 + s + 12 } : null;
  }

  /** Sizes of album art this panel shows: [{ size, bg }] (Now playing tiles, the radio page). */
  artSizes() {
    const out = new Map();
    this.userPages.forEach((p, pi) => p.tiles.forEach((tile, i) => {
      if (tile.kind !== 'nowplaying') return;
      const slot = this.artSlot(this.cellsByPage[pi][i]);
      // a transparent logo lies on the tile's own colour
      if (slot) out.set(slot.s, this.tileView(tile).bg || COLOR.tile);
    }));
    if (this.hasRadio && this.model.artOn) out.set(RADIO_ART, COLOR.card);
    return [...out].map(([size, bg]) => ({ size, bg }));
  }

  /** Shows the album art (model.art: { size: url }) or the note icon again. */
  artUpdate() {
    const art = this.model.art || null;
    const out = [];
    this.userPages.forEach((p, pi) => p.tiles.forEach((tile, i) => {
      if (tile.kind !== 'nowplaying') return;
      const t = this.cellsByPage[pi][i];
      const slot = this.artSlot(t);
      if (!slot) return;
      const page = pi + 1;
      const src = art && art[slot.s];
      const tx = src ? slot.x : 66;
      out.push(src ? { page, id: ART_ID + i, src, hidden: 0 } : { page, id: ART_ID + i, hidden: 1 });
      out.push({ page, id: 60 + i, hidden: src ? 1 : 0 });
      out.push({ page, id: 80 + i, x: tx, w: t.w - tx - 12 });
      out.push({ page, id: 100 + i, x: tx, w: t.w - tx - 12 });
    }));
    if (this.hasRadio && this.radioCard && this.model.artOn) {
      const P = RADIO_PAGE;
      const src = art && art[RADIO_ART];
      const { x, w } = this.radioCard;
      out.push(src ? { page: P, id: 7, src, hidden: 0 } : { page: P, id: 7, hidden: 1 });
      out.push({ page: P, id: 2, hidden: src ? 1 : 0 });
      out.push({ page: P, id: 3, x: src ? x + 72 : x + 62, w: src ? w - 84 : w - 76 });
      out.push({ page: P, id: 4, x: src ? x + 72 : x + 62, w: src ? w - 84 : w - 76 });
    }
    return out;
  }

  /** Colours and texts of tile i on user page pi for its current state. */
  tileUpdate(pi, i) {
    const page = pi + 1;
    const tile = this.userPages[pi] && this.userPages[pi].tiles[i];
    if (!tile) return [];
    const v = this.tileView(tile);
    const out = [
      { page, id: 20 + i, bg_color: v.bg, bg_color02: v.bgPressed },
      { page, id: 60 + i, text: v.icon, text_color: v.iconColor },
      { page, id: 80 + i, text_color: v.nameColor },
      { page, id: 100 + i, text: clean(v.state, tile.kind === 'nowplaying' ? 80 : 40), text_color: v.stateColor },
    ];
    if (v.name !== undefined) out[2].text = clean(v.name, tile.kind === 'nowplaying' ? 80 : 30);
    return out;
  }

  /** Updates for every tile with this key (it may be on more pages). */
  keyUpdate(key) {
    return this.find(key).flatMap(({ page, index }) => this.tileUpdate(page, index));
  }

  /** Updates for the radio and preset tiles on the user pages. */
  radioTilesUpdate() {
    return this.kindUpdate(['radio', 'preset', 'station', 'source', 'volume', 'voldown', 'volup', 'mute', 'play', 'nowplaying']);
  }

  // ----------------------------------------------------------------- radio

  /** Radio state as the tiles and the radio page show it. */
  radioInfo() {
    const radio = this.model.radio || { presets: [], current: null, power: null };
    const speaker = this.model.speaker || {};
    const current = radio.current !== null && radio.current !== undefined ? String(radio.current) : null;
    const stationId = radio.station !== null && radio.station !== undefined ? String(radio.station) : null;
    const station = stationId ? (radio.stations || []).find(x => String(x.id) === stationId) || null : null;
    const preset = stationId ? null : (radio.presets || []).find(p => String(p.id) === current) || null;
    // what plays: a station or a preset, as a radio page entry
    let now = null;
    if (station) now = { id: station.id, title: station.title, kind: 'station' };
    else if (preset) now = { id: String(preset.id), title: preset.title, kind: 'preset' };
    const off = radio.power === false;
    const playing = !off && (speaker.canPlay ? !!speaker.playing : true);
    // input: Wi-Fi (presets, streaming) or an external one like LINE; unknown counts as Wi-Fi
    const sources = radio.sources || [];
    const sourceId = radio.source !== null && radio.source !== undefined ? String(radio.source) : null;
    const src = sources.find(s => s.id === sourceId) || null;
    const network = !src || isNetworkSource(src.id);
    return {
      off, playing, current, preset, stationId, station, now, network, sourceId, sourceTitle: src ? src.title : '',
    };
  }

  /** Song, artist / station and whether it plays, for the "now playing" tile. */
  nowPlaying() {
    const s = this.model.speaker || {};
    const r = this.radioInfo();
    if (this.model.radio && r.off) return { title: 'Vypnuto', subtitle: '', playing: false };
    const track = clean(s.track, 80);
    const artist = clean(s.artist, 80);
    if (!r.network) {
      // an input: what the device says plays there (a central radio on LINE IN), else its name
      const input = r.sourceTitle || 'Vstup';
      const own = inputTrack(s, input);
      return {
        title: own ? track : input,
        subtitle: own ? (artist || input) : (r.playing ? 'Hraje ze vstupu' : ''),
        playing: r.playing,
      };
    }
    const station = r.now ? clean(r.now.title, 80) : '';
    const playing = s.canPlay ? !!s.playing : (this.model.radio ? r.playing : false);
    const title = track || station || (playing ? 'Hraje' : 'Nic nehraje');
    let subtitle = artist || (track && station && track !== station ? station : '');
    if (!playing && (track || station)) subtitle = subtitle ? `Pozastaveno • ${subtitle}` : 'Pozastaveno';
    return { title, subtitle, playing };
  }

  get controlsY() {
    return this.content.y + this.content.h - 64;
  }

  /** Which part of a long station list the radio page shows (0 = the first). */
  setListPage(n) {
    const page = Number.isInteger(n) && n >= 0 && n < this.listPages ? n : 0;
    this.listPage = page;
    this.presets = this.entries.slice(page * this.perPage, (page + 1) * this.perPage);
    return page;
  }

  /** The list page with this station or preset on it (null: not in the list). */
  listPageOf(id) {
    const i = this.entries.findIndex(e => e.id === String(id));
    return i < 0 ? null : Math.floor(i / this.perPage);
  }

  /** The button that turns to the next part of a long list: the last one. */
  get moreId() {
    return this.paged ? 20 + this.perPage : null;
  }

  radioPage() {
    const P = RADIO_PAGE;
    const top = this.content.y;
    const cardX = MARGIN + 64 + GAP;
    const srcW = 104;
    const cardW = SCREEN - MARGIN - cardX - (this.sources.length ? srcW + GAP : 0);
    const objs = [
      {
        page: P, id: 5, obj: 'btn', x: MARGIN, y: top, w: 64, h: 70, radius: 16,
        bg_color: COLOR.tile, bg_color02: COLOR.tilePressed, ...this.flat, border_width: 0, shadow_width: 0,
        text: ICON['chevron-left'], text_font: 32, text_color: COLOR.tileText,
      },
      { page: P, id: 1, obj: 'obj', x: cardX, y: top, w: cardW, h: 70, radius: 16, bg_color: COLOR.card, ...this.flat, border_width: 0, click: 0 },
      { page: P, id: 2, obj: 'label', x: cardX + 14, y: top + 14, w: 40, h: LINE[32], text: ICON.music, text_font: 32, text_color: COLOR.accent },
      { page: P, id: 3, obj: 'label', mode: 'dots', text_font: 24, text: '', x: cardX + 62, y: top + 6, w: cardW - 76, h: LINE[24], text_color: COLOR.title },
      { page: P, id: 4, obj: 'label', mode: 'dots', text_font: 16, text: '', x: cardX + 62, y: top + 40, w: cardW - 76, h: LINE[16], text_color: COLOR.muted },
    ];
    // album art / station logo instead of the note
    if (this.model.artOn) {
      const rsrc = this.model.art && this.model.art[RADIO_ART];
      const rimg = { page: P, id: 7, obj: 'img', x: cardX + 7, y: top + 7, click: 0, hidden: rsrc ? 0 : 1 };
      if (rsrc) {
        rimg.src = rsrc;
        objs[2].hidden = 1;
        Object.assign(objs[3], { x: cardX + 72, w: cardW - 84 });
        Object.assign(objs[4], { x: cardX + 72, w: cardW - 84 });
      }
      objs.push(rimg);
    }
    this.radioCard = { x: cardX, w: cardW };
    if (this.sources.length) {
      // one line in 24 (Wi-Fi, LINE); longer names (Centrální rádio) on two lines in 16
      const fits = (size, n) => this.sources.every(x => estimateLines(clean(x.title, 24), size, srcW - 16) <= n);
      const font = fits(24, 1) ? 24 : 16;
      objs.push({
        page: P, id: 6, obj: 'btn', x: SCREEN - MARGIN - srcW, y: top, w: srcW, h: 70, radius: 16,
        bg_color: COLOR.tile, bg_color02: COLOR.tilePressed, ...this.flat, border_width: 0, shadow_width: 0,
        text_font: font, mode: font === 16 && fits(16, 2) ? 'break' : 'dots', align: 'center', text: '',
      });
    }

    const area = { x: MARGIN, y: top + 70 + GAP, w: this.content.w, h: this.controlsY - GAP - (top + 70 + GAP) };
    const g = presetGrid(this.slotCount);
    this.presetCells = cells(area, g.cols, g.rows, this.slotCount);
    // one font for every page of the list, so a page turn needs no new buttons
    const texts = this.entries.map(p => clean(entryName(p), 32));
    if (this.paged) texts.push(this.moreText());
    const first = this.presetCells[0];
    const presetFont = first ? fitFont(texts, first.w, first.h) : 24;
    for (let i = 0; i < this.slotCount; i++) {
      const c = this.presetCells[i];
      const entry = this.presets[i];
      objs.push({
        page: P, id: 20 + i, obj: 'btn', x: c.x, y: c.y, w: c.w, h: c.h, radius: 14,
        ...this.flat, border_width: 0, shadow_width: 0, toggle: 0, mode: 'break', align: 'center',
        text_font: presetFont,
        text: entry ? clean(entryName(entry), 32) : '',
      });
    }

    objs.push(...this.controls());
    this.radioPageUpdate().forEach(u => {
      const target = objs.find(o => o.page === u.page && o.id === u.id);
      if (target) Object.assign(target, u);
    });
    return objs;
  }

  /** Text of the page-turn button: "Další 1/2". */
  moreText() {
    return `Další ${this.listPage + 1}/${this.listPages}`;
  }

  /** What the play button does: pause/play the speaker, or switch the radio on/off. */
  get playMode() {
    const s = this.model.speaker;
    if (s && s.canPlay) return 'play';
    const r = this.model.radio;
    if (r && r.power !== null && r.power !== undefined) return 'power';
    return null;
  }

  get hasVolume() {
    const s = this.model.speaker;
    return !!(s && s.canVolume);
  }

  controls() {
    const P = RADIO_PAGE;
    const y = this.controlsY;
    const objs = [];
    const btnBase = { obj: 'btn', h: 64, radius: 18, border_width: 0, shadow_width: 0, text_font: 32, bg_color: COLOR.tile, bg_color02: COLOR.tilePressed, ...this.flat };
    const play = this.playMode;
    if (play) {
      objs.push({ page: P, id: 40, x: MARGIN, y, w: this.hasVolume ? 84 : this.content.w, ...btnBase });
    }
    if (this.hasVolume) {
      const left = play ? MARGIN + 84 + GAP : MARGIN;
      const right = SCREEN - MARGIN;
      objs.push({ page: P, id: 41, x: left, y, w: 72, ...btnBase, text: ICON.minus, text_color: COLOR.tileText });
      objs.push({ page: P, id: 44, x: right - 72, y, w: 72, ...btnBase, text: ICON.plus, text_color: COLOR.tileText });
      const barX = left + 72 + 14;
      const barW = right - 72 - 14 - barX;
      objs.push({
        page: P, id: 42, obj: 'bar', x: barX, y: y + 14, w: barW, h: 14, min: 0, max: 100, val: 0,
        radius: 7, bg_color: COLOR.tile, bg_color10: COLOR.accent, border_width: 0, click: 0,
      });
      objs.push({
        page: P, id: 43, obj: 'label', x: barX, y: y + 36, w: barW, h: LINE[16], align: 'center',
        text_font: 16, text_color: COLOR.muted, text: '', click: 0,
      });
    }
    return objs;
  }

  /** Radio page and radio/preset tiles for the current state. */
  radioUpdate() {
    return [...this.radioPageUpdate(), ...this.radioTilesUpdate()];
  }

  /** Now playing, highlighted preset, play button and volume on the radio page. */
  radioPageUpdate() {
    if (!this.hasRadio) return [];
    const P = RADIO_PAGE;
    const speaker = this.model.speaker || {};
    const { off, playing, current, stationId, now, network, sourceTitle } = this.radioInfo();

    let title = '';
    let subtitle = '';
    if (off) {
      title = now && network ? now.title : 'Rádio';
      subtitle = 'Vypnuto';
    } else if (!network) {
      const track = clean(speaker.track, 60);
      const own = inputTrack(speaker, sourceTitle);
      title = own ? track : sourceTitle;
      const wifi = this.sources.find(x => isNetworkSource(x.id));
      const what = this.presets.length && this.presets[0].kind === 'station' ? 'Stanice' : 'Preset';
      subtitle = own ? (clean(speaker.artist, 60) || sourceTitle) : (wifi ? `${what} přepne na ${wifi.title}` : '');
    } else {
      const track = clean(speaker.track, 60);
      const artist = clean(speaker.artist, 60);
      title = track || (now ? now.title : 'Vyber stanici');
      if (artist) subtitle = artist;
      else if (track && now && track !== clean(now.title, 60)) subtitle = now.title;
      else if (speaker.canPlay) subtitle = playing ? 'Hraje' : 'Pozastaveno';
    }

    const out = [
      { page: P, id: 2, text_color: off || !playing ? COLOR.muted : COLOR.accent },
      { page: P, id: 3, text: clean(title, 48) },
      { page: P, id: 4, text: clean(subtitle, 60) },
    ];
    if (this.sources.length) {
      out.push({ page: P, id: 6, text: sourceTitle || 'Vstup', text_color: network ? COLOR.tileText : COLOR.accent });
    }
    const slots = this.paged ? this.perPage : this.presets.length;
    for (let i = 0; i < slots; i++) {
      const preset = this.presets[i];
      if (!preset) {
        out.push({ page: P, id: 20 + i, hidden: 1 }); // the last page of the list is shorter
        continue;
      }
      const active = !off && network && (preset.kind === 'station'
        ? preset.id === stationId
        : !stationId && preset.id === current);
      out.push({
        page: P, id: 20 + i,
        ...(this.paged ? { text: clean(entryName(preset), 32), hidden: 0 } : {}),
        bg_color: active ? COLOR.accent : COLOR.tile,
        bg_color02: active ? COLOR.accentPressed : COLOR.tilePressed,
        text_color: active ? COLOR.white : COLOR.tileText,
      });
    }
    if (this.paged) {
      // the station that plays is on another page: the Další button says so with its colour
      const here = new Set(this.presets.map(p => p.id));
      const playing = !off && network && (stationId || current);
      const elsewhere = playing && !here.has(String(stationId || current)) && this.listPageOf(stationId || current) !== null;
      out.push({
        page: P, id: this.moreId, text: this.moreText(),
        bg_color: COLOR.card, bg_color02: COLOR.tilePressed, text_color: elsewhere ? COLOR.accent : COLOR.muted,
      });
    }

    const mode = this.playMode;
    if (mode === 'play') {
      out.push({ page: P, id: 40, text: playing ? ICON.pause : ICON.play, text_color: playing ? COLOR.accent : COLOR.tileText });
    } else if (mode === 'power') {
      out.push({ page: P, id: 40, text: ICON.power, text_color: off ? COLOR.tileText : COLOR.accent });
    }
    if (this.hasVolume) {
      const vol = percent(speaker.volume);
      out.push({ page: P, id: 42, val: vol === null ? 0 : vol });
      out.push({ page: P, id: 43, text: vol === null ? '' : `Hlasitost ${vol} %` });
    }
    return out;
  }

  // ---------------------------------------------------------------- dimmer

  backButton(page) {
    return {
      page, id: 1, obj: 'btn', x: MARGIN, y: this.content.y, w: 64, h: 56, radius: 14,
      bg_color: COLOR.tile, bg_color02: COLOR.tilePressed, ...this.flat, border_width: 0, shadow_width: 0,
      text: ICON['chevron-left'], text_font: 32, text_color: COLOR.tileText,
    };
  }

  subTitle(page) {
    return {
      page, id: 2, obj: 'label', mode: 'dots', text_font: 32, text: '',
      x: 88, y: this.content.y + 6, w: SCREEN - 88 - MARGIN, h: LINE[32], text_color: COLOR.title,
    };
  }

  dimmerPage(light) {
    const P = DIMMER_PAGE;
    const y = this.content.y;
    const swatch = { obj: 'btn', w: 48, h: 48, radius: 24, ...this.flat, border_width: 0, shadow_width: 0, text: '', hidden: true };
    const sx = Math.round((SCREEN - (SWATCHES.length * 48 + (SWATCHES.length - 1) * 10)) / 2);
    const colours = SWATCHES.map((c, i) => ({
      page: P, id: 10 + i, x: sx + i * 58, y: y + 170, ...swatch, bg_color: c.hex, bg_color02: shade(c.hex, -0.2),
    }));
    const whites = WHITES.map((c, i) => ({
      page: P, id: 18 + i, obj: 'btn', x: MARGIN + i * 80, y: y + 234, w: 72, h: 56, radius: 28, ...this.flat,
      border_width: 0, shadow_width: 0, hidden: true, text: c.label, text_font: 16, text_color: COLOR.onText,
      bg_color: c.hex, bg_color02: shade(c.hex, -0.2),
    }));
    return [
      this.backButton(P),
      this.subTitle(P),
      {
        page: P, id: 3, obj: 'label', x: MARGIN, y: this.content.y + 84, w: this.content.w, h: LINE[32],
        align: 'center', text_font: 32, text_color: COLOR.on, text: '',
      },
      {
        page: P, id: 4, obj: 'slider', x: 40, y: this.content.y + 146, w: SCREEN - 80, h: 48, min: 1, max: 100, val: 50,
        radius: 24, bg_color: COLOR.tile, bg_color10: COLOR.on, bg_color20: COLOR.white, border_width: 0,
      },
      {
        page: P, id: 5, obj: 'btn', x: 140, y: this.content.y + 226, w: 200, h: 64, radius: 32,
        ...this.flat, border_width: 0, shadow_width: 0, text_font: 24, text: '',
        bg_color: COLOR.tile, bg_color02: COLOR.tilePressed, text_color: COLOR.tileText,
      },
      ...colours,
      ...whites,
      ...(light ? this.dimmerUpdate(light) : []),
    ];
  }

  /**
   * Fills the light page for one light or a group. With colours the page is tighter:
   * percent, slider, a row of colours, then whites next to the on / off button.
   */
  dimmerUpdate(light) {
    const P = DIMMER_PAGE;
    const y = this.content.y;
    const on = !!light.on;
    const p = percent(light.dim);
    const colourful = !!(light.colors || light.whites);
    const pos = colourful
      ? { pct: y + 58, slider: y + 110, btn: { x: 256, y: y + 234, w: 212, h: 56, radius: 28 } }
      : { pct: y + 84, slider: y + 146, btn: { x: 140, y: y + 226, w: 200, h: 64, radius: 32 } };
    return [
      { page: P, id: 2, text: clean(light.name, 30) },
      { page: P, id: 3, y: pos.pct, text: on ? (p !== null ? `${p} %` : 'Zapnuto') : 'Vypnuto', text_color: on ? COLOR.on : COLOR.muted },
      { page: P, id: 4, y: pos.slider, val: p === null ? 100 : Math.max(1, p), hidden: !light.dimmable },
      {
        page: P, id: 5, ...pos.btn, text: on ? 'Vypnout' : 'Zapnout',
        bg_color: on ? COLOR.tile : COLOR.on,
        bg_color02: on ? COLOR.tilePressed : COLOR.onPressed,
        text_color: on ? COLOR.tileText : COLOR.onText,
      },
      ...SWATCHES.map((c, i) => ({ page: P, id: 10 + i, hidden: !light.colors })),
      ...WHITES.map((c, i) => ({ page: P, id: 18 + i, hidden: !light.whites })),
    ];
  }

  /** Only the percent text, while the slider is being dragged. */
  dimmerPercent(value) {
    return [{ page: DIMMER_PAGE, id: 3, text: `${Math.round(value)} %`, text_color: COLOR.on }];
  }

  // ------------------------------------------------------------ thermostat

  thermostatPage(tile) {
    const P = THERMO_PAGE;
    const y = this.content.y;
    const btn = {
      obj: 'btn', w: 112, h: 96, radius: 24, ...this.flat, border_width: 0, shadow_width: 0,
      text_font: 32, bg_color: COLOR.tile, bg_color02: COLOR.tilePressed, text_color: COLOR.tileText,
    };
    return [
      this.backButton(P),
      this.subTitle(P),
      {
        page: P, id: 3, obj: 'label', x: MARGIN, y: y + 78, w: this.content.w, h: LINE[24],
        align: 'center', text_font: 24, text_color: COLOR.muted, text: '',
      },
      {
        page: P, id: 4, obj: 'label', x: 40 + 112, y: y + 150 + Math.round((96 - LINE[32]) / 2), w: SCREEN - 2 * (40 + 112), h: LINE[32],
        align: 'center', text_font: 32, text_color: COLOR.heat, text: '',
      },
      { page: P, id: 5, x: 40, y: y + 150, ...btn, text: ICON.minus },
      { page: P, id: 6, x: SCREEN - 40 - 112, y: y + 150, ...btn, text: ICON.plus },
      ...(tile ? this.thermostatUpdate(tile) : []),
    ];
  }

  // ---------------------------------------------------------- bass / treble

  /** The rows of the tone page: [key, name, first object id] for what the device has. */
  get toneRows() {
    const t = this.model.tone || {};
    return [
      ['bass', 'Basy', 10],
      ['treble', 'Výšky', 20],
      ['xfreq', 'Subwoofer: dělicí frekvence', 50],
    ].filter(([k]) => t[k] !== null && t[k] !== undefined);
  }

  get hasCrossover() {
    const t = this.model.tone || {};
    return t.xover !== null && t.xover !== undefined;
  }

  tonePage() {
    const P = TONE_PAGE;
    const rows = this.toneRows;
    const top = this.content.y + 66;
    const bottom = this.content.y + this.content.h;
    const pitch = Math.min(96, Math.floor((bottom - 62 - top) / Math.max(1, rows.length)));
    const btnH = Math.min(80, pitch - 10);
    const valueFont = pitch >= 90 ? 32 : 24;
    const btn = {
      obj: 'btn', w: 104, h: btnH, radius: 20, ...this.flat, border_width: 0, shadow_width: 0,
      text_font: 32, bg_color: COLOR.tile, bg_color02: COLOR.tilePressed, text_color: COLOR.tileText,
    };
    const midX = 40 + 104;
    const midW = SCREEN - 2 * midX;
    const objs = [this.backButton(P), { ...this.subTitle(P), text: 'Basy a výšky' }];
    rows.forEach(([, name, id], i) => {
      const y = top + i * pitch;
      const ty = y + Math.max(0, Math.round((btnH - LINE[16] - LINE[valueFont]) / 2));
      objs.push({ page: P, id: id + 1, x: 40, y, ...btn, text: ICON.minus });
      objs.push({
        page: P, id, obj: 'label', x: midX - 20, y: ty, w: midW + 40, h: LINE[16], align: 'center', mode: 'dots',
        text_font: 16, text_color: COLOR.muted, text: name, click: 0,
      });
      objs.push({
        page: P, id: id + 2, obj: 'label', x: midX, y: ty + LINE[16], w: midW, h: LINE[valueFont], align: 'center',
        text_font: valueFont, text_color: COLOR.title, text: '', click: 0,
      });
      objs.push({ page: P, id: id + 3, x: SCREEN - 40 - 104, y, ...btn, text: ICON.plus });
    });
    const by = top + rows.length * pitch + 4;
    const bh = Math.min(52, bottom - by);
    const flatBtn = {
      obj: 'btn', y: by, h: bh, radius: 16, ...this.flat, border_width: 0, shadow_width: 0,
      bg_color: COLOR.tile, bg_color02: COLOR.tilePressed, text_font: 24, text_color: COLOR.muted,
    };
    if (this.hasCrossover) {
      const half = Math.floor((SCREEN - 80 - GAP) / 2);
      objs.push({ page: P, id: 30, x: 40, w: half, ...flatBtn, text: 'Vyrovnat na 0' });
      objs.push({ page: P, id: 31, x: 40 + half + GAP, w: SCREEN - 80 - half - GAP, ...flatBtn, text: '' });
    } else {
      objs.push({ page: P, id: 30, x: 40, w: SCREEN - 80, ...flatBtn, text: 'Vyrovnat na 0' });
    }
    objs.push(...this.toneUpdate().filter(u => u.page === P));
    return objs;
  }

  /** Values on the tone page and the tone tiles. */
  toneUpdate() {
    if (!this.hasTone) return [];
    const t = this.model.tone || {};
    const out = this.toneRows.map(([k, , id]) => {
      if (k === 'xfreq') {
        return { page: TONE_PAGE, id: id + 2, text: `${t.xfreq} Hz`, text_color: t.xover === false ? COLOR.muted : COLOR.title };
      }
      return { page: TONE_PAGE, id: id + 2, text: signed(t[k]) };
    });
    if (this.hasCrossover) {
      out.push({
        page: TONE_PAGE, id: 31, text: t.xover ? 'Subwoofer filtr zap' : 'Subwoofer filtr vyp',
        bg_color: t.xover ? COLOR.accent : COLOR.tile, bg_color02: t.xover ? COLOR.accentPressed : COLOR.tilePressed,
        text_color: t.xover ? COLOR.white : COLOR.muted,
      });
    }
    return [...out, ...this.kindUpdate(['tone'])];
  }

  // ---------------------------------------------------------- screen saver

  saverPage() {
    const P = SAVER_PAGE;
    const label = { page: P, obj: 'label', click: 0, align: 'center' };
    const col = { y: 290, w: 190 };
    return [
      { ...label, id: 1, x: 0, y: 64, w: SCREEN, h: LINE[SAVER_FONT.clock], text_font: SAVER_FONT.clock, text_color: '#E6EAF0', text: '' },
      { ...label, id: 2, x: 0, y: 212, w: SCREEN, h: LINE[32], text_font: 32, text_color: COLOR.muted, text: '' },
      { ...label, id: 3, x: 40, y: col.y, w: col.w, h: LINE[32], text_font: 32, text_color: COLOR.heat, text: ICON.thermometer },
      { ...label, id: 4, x: 40, y: col.y + 42, w: col.w, h: LINE[SAVER_FONT.value], text_font: SAVER_FONT.value, text_color: COLOR.title, text: '' },
      { ...label, id: 5, x: 250, y: col.y, w: col.w, h: LINE[32], text_font: 32, text_color: COLOR.accent, text: ICON['water-percent'] },
      { ...label, id: 6, x: 250, y: col.y + 42, w: col.w, h: LINE[SAVER_FONT.value], text_font: SAVER_FONT.value, text_color: COLOR.title, text: '' },
      { ...label, id: 7, x: 0, y: 420, w: SCREEN, h: LINE[24], mode: 'dots', text_font: 24, text_color: '#4A5563', text: clean(this.model.title || '', 40) },
      // "doma" / "venku" under the two temperatures
      { ...label, id: 8, x: 40, y: col.y + 42 + LINE[SAVER_FONT.value], w: col.w, h: LINE[16], text_font: 16, text_color: COLOR.muted, text: 'doma', hidden: 1 },
      { ...label, id: 9, x: 250, y: col.y + 42 + LINE[SAVER_FONT.value], w: col.w, h: LINE[16], text_font: 16, text_color: COLOR.muted, text: 'venku', hidden: 1 },
      ...this.saverUpdate(this.model.clock, this.model.date),
    ];
  }

  /** Clock, date and values of the screen saver; one value sits in the middle, two side by side. */
  saverUpdate(clock, date) {
    if (!this.hasSaver) return [];
    const P = SAVER_PAGE;
    const s = this.model.saver || {};
    const hasT = typeof s.temperature === 'number';
    // the right value: the temperature outside (weather station), else the humidity in the room
    const hasO = typeof s.outside === 'number';
    const hasH = !hasO && typeof s.humidity === 'number';
    const hasR = hasO || hasH;
    const both = hasT && hasR;
    const xT = both ? 40 : 145;
    const xH = both ? 250 : 145;
    const sky = hasO && s.sky ? describe(s.sky.code, s.sky.isDay) : null;
    const icon = hasO
      ? { text: ICON[sky ? sky.icon : 'weather-partly-cloudy'], text_color: sky ? WEATHER_TONE[sky.tone] : COLOR.muted }
      : { text: ICON['water-percent'], text_color: COLOR.accent };
    return [
      { page: P, id: 1, text: clock || '' },
      { page: P, id: 2, text: clean(date || '', 40) },
      { page: P, id: 3, x: xT, hidden: !hasT },
      { page: P, id: 4, x: xT, hidden: !hasT, text: hasT ? `${formatTemp(s.temperature)} °C` : '' },
      { page: P, id: 5, x: xH, hidden: !hasR, ...icon },
      { page: P, id: 6, x: xH, hidden: !hasR, text: hasO ? `${formatTemp(s.outside)} °C` : (hasH ? `${Math.round(s.humidity)} %` : '') },
      { page: P, id: 8, x: xT, hidden: !(hasT && hasO) },
      { page: P, id: 9, x: xH, hidden: !(hasT && hasO) },
    ];
  }

  /** Header and tab bar (page 0, over every page) hidden for the screen saver, or shown again. */
  chrome(hidden) {
    const ids = [1, 2, 3];
    if (this.lights.length >= 2) ids.push(4);
    if (this.hasTabs) ids.push(10, ...this.userPages.map((p, i) => 11 + i), 15);
    return ids.map(id => ({ page: 0, id, hidden }));
  }

  /** Fills the thermostat page for one thermostat. */
  thermostatUpdate(tile) {
    const P = THERMO_PAGE;
    const measured = tile.temperature !== null && tile.temperature !== undefined;
    return [
      { page: P, id: 2, text: clean(tile.name, 30) },
      { page: P, id: 3, text: measured ? `V místnosti ${formatTemp(tile.temperature)} °C` : '' },
      { page: P, id: 4, text: tile.target === null || tile.target === undefined ? '-' : `${formatTemp(tile.target)} °C` },
    ];
  }
}

/** Colours on the light page: Homey hue and saturation (0..1) and how the button looks. */
const SWATCHES = [
  { hex: '#FF3B30', hue: 0, sat: 1 },
  { hex: '#FF9500', hue: 0.08, sat: 1 },
  { hex: '#FFD60A', hue: 0.14, sat: 1 },
  { hex: '#34C759', hue: 0.33, sat: 1 },
  { hex: '#32D7E6', hue: 0.5, sat: 1 },
  { hex: '#2F6BFF', hue: 0.64, sat: 1 },
  { hex: '#A35BFF', hue: 0.76, sat: 1 },
  { hex: '#FF6FB5', hue: 0.9, sat: 0.75 },
];

/** Whites: Homey light_temperature, 1 = warm, 0 = cold. */
const WHITES = [
  { hex: '#FFB45C', temp: 1, label: 'Teplá' },
  { hex: '#FFE3BF', temp: 0.5, label: 'Denní' },
  { hex: '#D6E6FF', temp: 0, label: 'Studená' },
];

/** Sensor icon by capability. */
const SENSOR_ICONS = {
  measure_temperature: 'thermometer',
  measure_humidity: 'water-percent',
  measure_power: 'power-plug',
  measure_co2: 'leaf',
  measure_luminance: 'weather-sunny',
  measure_pressure: 'weather-cloudy',
  measure_noise: 'speaker',
  alarm_motion: 'run',
  alarm_water: 'water',
  alarm_smoke: 'fire',
};

/** 21.5 -> "21,5", 22 -> "22" (half degrees are the usual thermostat step). */
/** 0.04 -> "0", 1.26 -> "1,3", 12.4 -> "12" */
function formatRain(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0.05) return '0';
  return n >= 10 ? String(Math.round(n)) : n.toFixed(1).replace('.', ',');
}

const DAY_NAMES = ['Ne', 'Po', 'Út', 'St', 'Čt', 'Pá', 'So'];

/** "2026-12-07" -> "Po 7." (today "Dnes") */
function dayName(date, isToday) {
  if (isToday) return 'Dnes';
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(date || ''));
  if (!m) return '';
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return `${DAY_NAMES[d.getUTCDay()]} ${Number(m[3])}.`;
}

/** Where the parts of the weather page go in the content area. */
function WEATHER_GEOMETRY(c) {
  const nowH = 120;
  const cellH = 78;
  const y2 = c.y + nowH + GAP;
  const y3 = y2 + cellH + GAP;
  const dayH = Math.max(100, c.y + c.h - y3);
  const col = n => {
    const w = Math.floor((c.w - (n - 1) * 8) / n);
    return i => ({ x: c.x + i * (w + 8), w: i === n - 1 ? c.w - i * (w + 8) : w });
  };
  const c4 = col(4);
  return {
    now: { y: c.y, h: nowH },
    cells: [0, 1, 2, 3].map(i => ({ ...c4(i), y: y2, h: cellH })),
    days: [0, 1, 2, 3].map(i => ({ ...c4(i), y: y3, h: dayH })),
  };
}

const WEATHER_CELLS = ['Vlhkost', 'Tlak', 'Vítr', 'Srážky dnes'];
const WEATHER_TONE = { sun: '#F2B33D', night: '#AAB4C0', cloud: '#AAB4C0', rain: '#3D8BFD', snow: '#E6EAF0', storm: '#F2B33D' };

function formatTemp(v) {
  const n = Math.round(Number(v) * 10) / 10;
  return Number.isInteger(n) ? String(n) : n.toFixed(1).replace('.', ',');
}

/** Turns objects into a JSON line each; icons are written as \uXXXX as openHASP recommends. */
function toJsonl(obj) {
  return JSON.stringify(obj).replace(/[-]/g, ch => `\\u${ch.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}`);
}

/**
 * Packs json lines into payloads below openHASP's 2 kB MQTT buffer
 * (the limit counts bytes, so Czech letters count double).
 */
function chunkLines(lines, maxBytes = 1800) {
  const out = [];
  let cur = [];
  let size = 0;
  for (const line of lines) {
    const len = Buffer.byteLength(line, 'utf8') + 1;
    if (len > maxBytes) throw new Error(`jsonl line too long (${len} bytes): ${line.slice(0, 80)}`);
    if (size + len > maxBytes && cur.length) {
      out.push(cur.join('\n'));
      cur = [];
      size = 0;
    }
    cur.push(line);
    size += len;
  }
  if (cur.length) out.push(cur.join('\n'));
  return out;
}

module.exports = {
  Layout,
  toJsonl,
  chunkLines,
  lightGrid,
  presetGrid,
  radioEntries,
  fitFont,
  estimateLines,
  ICON,
  ICON_CODES,
  BUTTON_ICONS,
  TILE_COLORS,
  COLOR,
  SCREEN,
  LINE,
  MAX_LIGHTS,
  MAX_PAGES,
  MAX_PRESETS,
  RADIO_PAGE,
  DIMMER_PAGE,
  SAVER_PAGE,
  SWATCHES,
  WHITES,
  THERMO_PAGE,
  TONE_PAGE,
  pageCells,
  formatTemp,
};
