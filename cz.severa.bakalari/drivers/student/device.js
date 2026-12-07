'use strict';

const Homey = require('homey');
const { BakalariClient } = require('../../lib/BakalariClient');
const tt = require('../../lib/timetable');
const school = require('../../lib/school');
const announce = require('../../lib/announce');
const readout = require('../../lib/readout');
const dashboard = require('../../lib/dashboard');
const texts = require('../../lib/texts');
const util = require('../../lib/util');

const MINUTE = 60 * 1000;
const RECENT_DAYS = 8; // marks/messages kept for the "today's news" read-out
const MAX_TRIGGERS_PER_POLL = 10; // safety net against a flood after a data reset

const CAPABILITIES = [
  'bakalari_next_lesson',
  'bakalari_lessons_today',
  'bakalari_school_start',
  'bakalari_school_end',
  'bakalari_cancelled_today',
  'bakalari_lessons_tomorrow',
  'bakalari_tomorrow_start',
  'bakalari_cancelled_tomorrow',
  'bakalari_average',
  'bakalari_last_mark',
  'bakalari_unread_messages',
  'bakalari_open_homework',
  'bakalari_summary_today',
  'bakalari_summary_next',
];

class StudentDevice extends Homey.Device {

  async onInit() {
    this._pollTimer = null;
    this._polling = null;
    this._authFailed = false;
    this._problem = null;

    for (const cap of CAPABILITIES) {
      if (!this.hasCapability(cap)) await this.addCapability(cap).catch((err) => this.error(cap, err.message));
    }

    if (!this.getSetting('spoken_name')) {
      // Bakaláři names are "Surname Firstname" → announce just the first name
      const parts = this.getName().trim().split(/\s+/);
      await this.setSettings({ spoken_name: parts[parts.length - 1] || this.getName() })
        .catch((err) => this.error('spoken_name', err.message));
    }

    this._createClient();
    this._tick = this.homey.setInterval(() => {
      this._updateLiveCapabilities().catch((err) => this.error('tick', err.message));
    }, MINUTE);
    await this._updateLiveCapabilities().catch((err) => this.error(err.message));
    this._schedulePoll(5 * 1000);
    this.log(`${this.getName()} initialized (${this.getStoreValue('baseUrl')})`);
  }

  async onDeleted() {
    this._stop();
  }

  async onUninit() {
    this._stop();
  }

  _stop() {
    if (this._pollTimer) this.homey.clearTimeout(this._pollTimer);
    if (this._tick) this.homey.clearInterval(this._tick);
    this._pollTimer = null;
    this._tick = null;
  }

  async onSettings({ changedKeys }) {
    if (changedKeys.includes('poll_interval')) this._schedulePoll(5 * 1000);
    if (changedKeys.includes('text_language') || changedKeys.includes('spoken_name')) {
      // settings are stored after onSettings resolves
      this.homey.setTimeout(() => this._updateLiveCapabilities().catch((err) => this.error(err.message)), 1000);
    }
  }

  async onRenamed() {
    this.homey.setTimeout(() => this._updateLiveCapabilities().catch((err) => this.error(err.message)), 1000);
  }

  // ---- setup ---------------------------------------------------------------

  _createClient() {
    const store = this.getStore();
    this.client = new BakalariClient({
      baseUrl: store.baseUrl,
      username: store.username,
      password: store.password,
      tokens: store.tokens,
      onTokens: async (tokens) => {
        // the refresh token rotates: always keep the newest one
        await this.setStoreValue('tokens', tokens);
      },
      log: (...args) => this.log(...args),
    });
  }

  /** Called from the repair flow with freshly verified credentials. */
  async updateCredentials({
    baseUrl, username, password, tokens,
  }) {
    await this.setStoreValue('baseUrl', baseUrl);
    await this.setStoreValue('username', username);
    await this.setStoreValue('password', password);
    await this.setStoreValue('tokens', tokens);
    await this.setSettings({ school_url: baseUrl, username }).catch((err) => this.error(err.message));
    this._authFailed = false;
    this._problem = null;
    this._createClient();
    await this.setAvailable();
    this._schedulePoll(1000);
  }

  /** Name used in Flow tags, announcements and the day summary. */
  _studentName() {
    return String(this.getSetting('spoken_name') || '').trim() || this.getName();
  }

  _announce(kind, announcement) {
    if (!this.homey.app || typeof this.homey.app.announce !== 'function') return;
    this.homey.app.announce(
      { announcement, student: this._studentName(), kind: announce.kindLabel(this._lang(), kind) },
      { kind },
    );
  }

  _tz() {
    return this.homey.clock.getTimezone();
  }

  _lang() {
    return this.getSetting('text_language') === 'en' ? 'en' : 'cs';
  }

  _today() {
    return util.localDate(new Date(), this._tz());
  }

  _dateFor(dayArg) {
    const today = this._today();
    return dayArg === 'tomorrow' ? util.addDays(today, 1) : today;
  }

  /** Timetable with days off from the school calendar applied (see tt.applyEventDaysOff). */
  _days() {
    return tt.applyEventDaysOff(this.getStoreValue('days') || {}, this.getStoreValue('events') || []);
  }

  // ---- polling -------------------------------------------------------------

  _nextInterval() {
    if (this._authFailed) return 6 * 60 * MINUTE; // don't hammer the login with a wrong password
    const base = Math.min(240, Math.max(10, Number(this.getSetting('poll_interval')) || 30));
    const mins = util.localMinutes(new Date(), this._tz());
    const night = mins < 5 * 60 + 30 || mins >= 22 * 60;
    return (night ? Math.max(base, 120) : base) * MINUTE;
  }

  _schedulePoll(delay) {
    if (this._pollTimer) this.homey.clearTimeout(this._pollTimer);
    this._pollTimer = this.homey.setTimeout(async () => {
      this._pollTimer = null;
      try {
        await this.poll();
      } catch (err) {
        // already logged in _doPoll
      }
      if (!this._pollTimer) this._schedulePoll(this._nextInterval());
    }, delay);
  }

  /** Fetches everything once. Concurrent calls share one run. */
  poll() {
    if (!this._polling) {
      this._polling = this._doPoll().finally(() => {
        this._polling = null;
      });
    }
    return this._polling;
  }

  async _doPoll() {
    const failed = [];
    const run = async (name, fn) => {
      try {
        await fn();
      } catch (err) {
        if (err.code === 'auth') throw err;
        if (err.code === 'unavailable') {
          this.log(`${name}: module not available for this account (${err.message})`);
          return;
        }
        this.error(`${name} failed:`, err.message);
        failed.push(name);
      }
    };

    try {
      await run('timetable', () => this._updateTimetable());
      await run('marks', () => this._updateMarks());
      if (this.getSetting('komens_enabled') !== false) await run('komens', () => this._updateMessages());
      if (this.getSetting('homework_enabled') !== false) await run('homework', () => this._updateHomework());
      if (this.getSetting('events_enabled') !== false) await run('events', () => this._updateEvents());
    } catch (err) {
      this.error('Login failed:', err.message);
      this._authFailed = true;
      this._problem = this.homey.__('error.auth_device');
      await this.setUnavailable(this.homey.__('error.auth_device')).catch(() => {});
      throw new Error(this.homey.__('error.auth_device'));
    }

    this._authFailed = false;
    this._problem = failed.length ? this.homey.__('error.partial', { modules: failed.join(', ') }) : null;
    await this.setStoreValue('lastSuccess', Date.now()).catch(() => {});
    if (!this.getAvailable()) await this.setAvailable().catch(() => {});
    if (failed.length) {
      await this.setWarning(this.homey.__('error.partial', { modules: failed.join(', ') })).catch(() => {});
    } else {
      await this.unsetWarning().catch(() => {});
    }
  }

  // ---- timetable -----------------------------------------------------------

  async _updateTimetable() {
    const today = this._today();
    const thisWeek = await this.client.getTimetable(today);
    const nextWeek = await this.client.getTimetable(util.addDays(today, 7));
    const w1 = tt.normalizeWeek(thisWeek);
    const w2 = tt.normalizeWeek(nextWeek);
    const days = tt.mergeDays([w1.days, w2.days]);
    const prevDays = this.getStoreValue('days') || {};
    tt.enrichFromPrevious(days, prevDays);

    const initialized = !!this.getStoreValue('init_timetable');
    const known = new Set((this.getStoreValue('changeKeys') || []).filter((k) => k.slice(0, 10) >= today));
    const events = tt.extractChangeEvents(days, today);
    const daysOff = initialized ? tt.detectDaysOff(days, prevDays, today) : [];

    if (initialized) {
      const fresh = events.filter((ev) => !known.has(ev.key)).slice(0, MAX_TRIGGERS_PER_POLL);
      for (const ev of fresh) await this._fireChange(ev, today);
      for (const d of daysOff.filter((x) => !known.has(x.key))) await this._fireDayOff(d, today);
    }
    for (const ev of events) known.add(ev.key);
    for (const d of daysOff) known.add(d.key);

    const keep = {};
    for (const [date, day] of Object.entries(days)) if (date >= today) keep[date] = day;
    await this.setStoreValue('days', keep);
    await this.setStoreValue('changeKeys', [...known]);
    await this.setStoreValue('subjects', tt.mergeSubjects(w1.subjects, w2.subjects, this.getStoreValue('subjects')));
    await this.setStoreValue('init_timetable', true);
    await this._updateLiveCapabilities();
  }

  _eventTokens(ev, today) {
    const lang = this._lang();
    let hours = ev.hours;
    if (!hours && ev.captions.length) hours = ev.captions.map((c) => `${c}.`).join(', ');
    return {
      student: this._studentName(),
      subject: ev.subjects.join(', '),
      hours: hours || '',
      time: ev.time || (ev.begin && ev.end ? `${ev.begin} - ${ev.end}` : ''),
      date: texts.formatDate(lang, ev.date),
      day: texts.relativeDay(lang, ev.date, today),
      days_ahead: util.diffDays(today, ev.date),
      description: ev.description || ev.typeName || '',
    };
  }

  async _fireChange(ev, today) {
    const tokens = this._eventTokens(ev, today);
    const state = { category: ev.category };
    this.log(`Timetable change: ${ev.date} ${ev.type} ${ev.hours} ${ev.description}`);
    if (ev.category === 'cancelled') {
      await this.driver.triggers.lessonCancelled.trigger(this, tokens, state)
        .catch((err) => this.error('lesson_cancelled', err.message));
    }
    await this.driver.triggers.timetableChanged
      .trigger(this, { ...tokens, type: texts.changeLabel(this._lang(), ev.category) }, state)
      .catch((err) => this.error('timetable_changed', err.message));

    const ctx = { name: this._studentName(), ev, today };
    if (ev.category === 'cancelled') this._announce('cancelled', announce.cancelledLesson(this._lang(), ctx));
    else this._announce('change', announce.timetableChange(this._lang(), ctx));
  }

  async _fireDayOff(d, today) {
    const lang = this._lang();
    this.log(`Day off: ${d.date} ${d.dayType} ${d.description}`);
    const reason = d.description || texts.dayTypeLabel(lang, d.dayType);
    await this.driver.triggers.dayOff.trigger(this, {
      student: this._studentName(),
      date: texts.formatDate(lang, d.date),
      day: texts.relativeDay(lang, d.date, today),
      days_ahead: util.diffDays(today, d.date),
      reason,
    }).catch((err) => this.error('day_off', err.message));
    this._announce('cancelled', announce.dayOff(lang, {
      name: this._studentName(), date: d.date, today, reason,
    }));
  }

  // ---- marks ---------------------------------------------------------------

  async _updateMarks() {
    const { marks, overall } = school.normalizeMarks(await this.client.getMarks());
    const initialized = !!this.getStoreValue('init_marks');
    const known = new Set(this.getStoreValue('markIds') || []);

    if (initialized) {
      const fresh = marks.filter((m) => !known.has(m.id)).slice(0, MAX_TRIGGERS_PER_POLL).reverse();
      for (const m of fresh) {
        this.log(`New mark: ${m.subject} ${m.text}`);
        await this.driver.triggers.newMark.trigger(this, {
          student: this._studentName(),
          subject: m.subject,
          mark: school.formatMark(m),
          caption: m.caption || m.theme,
          mark_type: m.typeNote,
          weight: m.weight === null ? 0 : m.weight,
          date: m.date ? texts.formatDate(this._lang(), m.date) : '',
          average: m.averageText,
        }).catch((err) => this.error('new_mark', err.message));
        this._announce('mark', announce.newMark(this._lang(), { name: this._studentName(), mark: m }));
      }
    }

    await this.setStoreValue('markIds', marks.map((m) => m.id));
    const since = Date.now() - RECENT_DAYS * 24 * 60 * MINUTE;
    await this.setStoreValue('recentMarks', marks.filter((m) => m.editTime >= since).slice(0, 40).map((m) => ({
      subject: m.subject,
      subjectAbbrev: m.subjectAbbrev,
      text: m.text,
      caption: m.caption,
      theme: m.theme,
      typeNote: m.typeNote,
      isPoints: m.isPoints,
      maxPoints: m.maxPoints,
      editTime: m.editTime,
    })));
    await this.setStoreValue('init_marks', true);
    await this._setCap('bakalari_average', overall);
    const last = marks[0];
    await this._setCap('bakalari_last_mark', last
      ? `${last.subjectAbbrev || last.subject}: ${school.formatMark(last)}`
      : texts.none(this._lang()));
  }

  // ---- Komens messages -----------------------------------------------------

  async _updateMessages() {
    const unread = await this.client.getUnreadMessageCount();
    await this._setCap('bakalari_unread_messages', unread);

    const initialized = !!this.getStoreValue('init_komens');
    // Always fetch the list: a message read in the Bakaláři app before our poll
    // never raises the unread count, so the count alone would miss it.
    const messages = school.normalizeMessages(await this.client.getReceivedMessages());
    const known = new Set(this.getStoreValue('messageIds') || []);
    if (initialized) {
      const fresh = messages.filter((m) => !known.has(m.id)).slice(0, MAX_TRIGGERS_PER_POLL).reverse();
      for (const m of fresh) {
        this.log(`New message: ${m.title}`);
        await this.driver.triggers.newMessage.trigger(this, {
          student: this._studentName(),
          title: m.title,
          sender: m.sender,
          text: m.text,
        }).catch((err) => this.error('new_message', err.message));
        this._announce('message', announce.newMessage(this._lang(), { name: this._studentName(), message: m }));
      }
    }
    await this.setStoreValue('messageIds', messages.map((m) => m.id));
    const since = Date.now() - RECENT_DAYS * 24 * 60 * MINUTE;
    await this.setStoreValue('recentMessages', messages.filter((m) => m.sentTime >= since).slice(0, 30));
    await this.setStoreValue('init_komens', true);
  }

  // ---- homework ------------------------------------------------------------

  async _updateHomework() {
    const today = this._today();
    const homeworks = school.normalizeHomeworks(await this.client.getHomeworks(util.addDays(today, -30)));
    const initialized = !!this.getStoreValue('init_homework');
    const known = new Set(this.getStoreValue('homeworkIds') || []);
    if (initialized) {
      const fresh = homeworks.filter((h) => !known.has(h.id)).slice(0, MAX_TRIGGERS_PER_POLL);
      for (const h of fresh) {
        this.log(`New homework: ${h.subject}`);
        await this.driver.triggers.newHomework.trigger(this, {
          student: this._studentName(),
          subject: h.subject,
          content: h.content,
          due: h.due ? texts.formatDate(this._lang(), h.due) : '',
        }).catch((err) => this.error('new_homework', err.message));
        this._announce('homework', announce.newHomework(this._lang(), { name: this._studentName(), homework: h, today }));
      }
    }
    await this.setStoreValue('homeworkIds', homeworks.map((h) => h.id));
    // details for the wall page: open ones and those due in the last few days
    await this.setStoreValue('homeworks', homeworks
      .filter((h) => h.assigned === today || (!h.done && !h.closed && (!h.due || h.due >= util.addDays(today, -3))))
      .slice(0, 30)
      .map((h) => ({ ...h, content: h.content.slice(0, 300) })));
    await this.setStoreValue('init_homework', true);
    const open = homeworks.filter((h) => !h.done && !h.closed && (!h.due || h.due >= today)).length;
    await this._setCap('bakalari_open_homework', open);
  }

  // ---- school events ---------------------------------------------------------

  async _updateEvents() {
    const today = this._today();
    const events = dashboard.normalizeEvents(await this.client.getEvents(today))
      .filter((e) => e.endDate >= today && e.startDate <= util.addDays(today, 21))
      .slice(0, 30);
    await this.setStoreValue('events', events);
    await this._checkEventDaysOff(today, events);
  }

  /** "volno" in the school calendar on a day that still has lessons in the timetable → day_off. */
  async _checkEventDaysOff(today, events) {
    const raw = this.getStoreValue('days') || {};
    const withOff = tt.applyEventDaysOff(raw, events);
    const initialized = !!this.getStoreValue('init_event_daysoff');
    const known = new Set((this.getStoreValue('changeKeys') || []).filter((k) => k.slice(0, 10) >= today));
    let added = false;
    for (const date of Object.keys(withOff).sort()) {
      if (date < today || !withOff[date].offEvent || !tt.activeLessons(raw[date]).length) continue;
      const key = `${date}|dayoff`; // same key as a day off seen in the timetable → announced once
      if (known.has(key)) continue;
      known.add(key);
      added = true;
      if (initialized) await this._fireDayOff({ date, dayType: withOff[date].dayType, description: withOff[date].offEvent }, today);
    }
    if (added) await this.setStoreValue('changeKeys', [...known]);
    await this.setStoreValue('init_event_daysoff', true);
    await this._updateLiveCapabilities();
  }

  /** Data for this student's half of the wall page (see lib/dashboard.js). */
  getDashboardData(now = new Date()) {
    return dashboard.buildStudentView({
      name: this._studentName(),
      className: this.getSetting('class_name') || '',
      days: this._days(),
      homeworks: this.getStoreValue('homeworks') || [],
      events: this.getStoreValue('events') || [],
      now,
      tz: this._tz(),
      updatedAt: this.getStoreValue('lastSuccess') || null,
      problem: this._problem || null,
    });
  }

  // ---- capabilities --------------------------------------------------------

  async _setCap(cap, value) {
    if (!this.hasCapability(cap)) return;
    if (this.getCapabilityValue(cap) === value) return;
    await this.setCapabilityValue(cap, value).catch((err) => this.error(cap, err.message));
  }

  /** Values derived from the cached timetable; runs every minute without network. */
  async _updateLiveCapabilities() {
    const tz = this._tz();
    const now = new Date();
    const today = util.localDate(now, tz);
    const tomorrow = util.addDays(today, 1);
    const days = this._days();
    const lang = this._lang();
    const none = texts.none(lang);

    const td = days[today];
    const tm = days[tomorrow];
    const activeToday = tt.activeLessons(td);
    const activeTomorrow = tt.activeLessons(tm);

    await this._setCap('bakalari_lessons_today', activeToday.length);
    await this._setCap('bakalari_school_start', activeToday.length ? activeToday[0].begin : none);
    await this._setCap('bakalari_school_end', activeToday.length ? activeToday[activeToday.length - 1].end : none);
    await this._setCap('bakalari_cancelled_today', td ? td.lessons.filter((l) => l.cancelled).length : 0);
    await this._setCap('bakalari_lessons_tomorrow', activeTomorrow.length);
    await this._setCap('bakalari_tomorrow_start', activeTomorrow.length ? activeTomorrow[0].begin : none);
    await this._setCap('bakalari_cancelled_tomorrow', tm ? tm.lessons.filter((l) => l.cancelled).length : 0);
    await this._setCap('bakalari_next_lesson', texts.nextLesson(lang, days, today, util.localMinutes(now, tz)));
    // the day summaries as values, so standard Flows can use them as tags (action-card tags need Advanced Flow)
    await this._setCap('bakalari_summary_today', this.buildSummary('today'));
    await this._setCap('bakalari_summary_next', this.buildSummary('next'));
  }

  // ---- Flow helpers (used by driver.js) -----------------------------------

  hasSchool(dayArg) {
    return tt.activeLessons(this._days()[this._dateFor(dayArg)]).length > 0;
  }

  hasCancelled(dayArg) {
    const day = this._days()[this._dateFor(dayArg)];
    return !!day && day.lessons.some((l) => l.cancelled);
  }

  hasSubject(subjectArg, dayArg) {
    const raw = subjectArg && typeof subjectArg === 'object' ? (subjectArg.id || subjectArg.name) : subjectArg;
    const q = String(raw || '').trim().toLowerCase();
    if (!q) return false;
    return tt.activeLessons(this._days()[this._dateFor(dayArg)])
      .some((l) => l.subject.toLowerCase() === q || l.subjectAbbrev.toLowerCase() === q);
  }

  isAtSchoolNow() {
    const now = new Date();
    const active = tt.activeLessons(this._days()[util.localDate(now, this._tz())]);
    if (!active.length) return false;
    const mins = util.localMinutes(now, this._tz());
    const start = util.parseTime(active[0].begin);
    const end = util.parseTime(active[active.length - 1].end);
    return start !== null && end !== null && mins >= start && mins < end;
  }

  subjectAutocomplete(query) {
    const q = String(query || '').trim().toLowerCase();
    const subjects = this.getStoreValue('subjects') || [];
    const results = subjects
      .filter((s) => !q || s.name.toLowerCase().includes(q) || s.abbrev.toLowerCase().includes(q))
      .map((s) => ({ name: s.name, description: s.abbrev, id: s.name }));
    if (q && !results.some((r) => r.name.toLowerCase() === q)) {
      results.push({ name: String(query).trim(), id: String(query).trim() });
    }
    return results;
  }

  /** @param {'today'|'tomorrow'|'next'} dayArg */
  buildSummary(dayArg) {
    const lang = this._lang();
    const tz = this._tz();
    const now = new Date();
    const today = util.localDate(now, tz);
    const days = this._days();
    let date = this._dateFor(dayArg);

    if (dayArg === 'next') {
      const activeToday = tt.activeLessons(days[today]);
      const lastEnd = activeToday.length ? util.parseTime(activeToday[activeToday.length - 1].end) : null;
      const todayStillRunning = lastEnd !== null && util.localMinutes(now, tz) < lastEnd;
      const next = Object.keys(days).sort()
        .find((d) => (d > today || (d === today && todayStillRunning)) && tt.activeLessons(days[d]).length > 0);
      if (!next) {
        return lang === 'en'
          ? `No lessons found for ${this._studentName()} in the coming days.`
          : `${this._studentName()} nemá v nejbližších dnech žádné vyučování.`;
      }
      date = next;
    }
    const offEvent = days[date] && days[date].offEvent;
    const events = (this.getStoreValue('events') || [])
      .filter((e) => e.startDate <= date && e.endDate >= date)
      .filter((e) => !(offEvent && tt.isDayOffEvent(e)))
      .map((e) => ({ title: e.title, time: !e.wholeDay && e.startDate === date ? util.formatHm(e.start, tz) : '' }));
    const homework = (this.getStoreValue('homeworks') || [])
      .filter((h) => !h.done && !h.closed && h.due === date)
      .map((h) => h.subject);
    return texts.daySummary(lang, {
      name: this._studentName(), date, today, day: days[date], events, homework,
    });
  }

  // ---- read-out (longer texts, e.g. for a remote button) -------------------

  /** Text for the next school day: tomorrow, or Monday from Friday on. */
  buildNextReadout() {
    const tz = this._tz();
    const today = util.localDate(new Date(), tz);
    const date = readout.nextReadDate(today);
    const days = this._days();
    const day = days[date] || null;
    const offEvent = day && day.offEvent;
    const events = (this.getStoreValue('events') || [])
      .filter((e) => e.startDate <= date && e.endDate >= date)
      .filter((e) => !(offEvent && tt.isDayOffEvent(e)))
      .map((e) => ({ title: e.title, time: !e.wholeDay && e.startDate === date ? util.formatHm(e.start, tz) : '' }));
    const homework = (this.getStoreValue('homeworks') || [])
      .filter((h) => !h.done && !h.closed && h.due === date)
      .map((h) => ({ subject: h.subject, content: h.content }));
    return readout.nextDayText(this._lang(), {
      name: this._studentName(), date, today, day, events, homework,
    });
  }

  /** Today's marks, homework and messages, messages in full. */
  buildTodayReadout() {
    const tz = this._tz();
    return readout.todayText(this._lang(), {
      name: this._studentName(),
      today: util.localDate(new Date(), tz),
      tz,
      marks: this.getStoreValue('recentMarks') || [],
      homeworks: this.getStoreValue('homeworks') || [],
      messages: this.getStoreValue('recentMessages') || [],
    });
  }

  /** Flow action "Read out …": refresh if the data is older than 15 min, then send the text. */
  async readOut(what) {
    const last = this.getStoreValue('lastSuccess') || 0;
    if (Date.now() - last > 15 * MINUTE) {
      // don't keep the button presser waiting for long
      await Promise.race([
        this.poll().catch(() => {}),
        new Promise((resolve) => this.homey.setTimeout(resolve, 10 * 1000)),
      ]);
    }
    const text = what === 'today' ? this.buildTodayReadout() : this.buildNextReadout();
    this.log(`Read-out (${what}): ${text}`);
    this.homey.app.readOut({ text, student: this._studentName(), what });
    return true;
  }

}

module.exports = StudentDevice;
