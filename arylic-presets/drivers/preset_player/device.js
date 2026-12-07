'use strict';

const Homey = require('homey');
const {
  LinkPlayClient, presetSlotCount, deviceIdFromStatus, modelFromStatus, scanSubnet, splitAddress,
} = require('../../lib/linkplay');
const { discoveredAddresses } = require('../../lib/discovery');
const { parseSta, parseUart } = require('../../lib/tcpapi');
const sources = require('../../lib/sources');
const { EMPTY_ID, isPlaylist, stationAutocomplete } = require('../../lib/stations');
const board = require('../../lib/board');
const { loopToShuffleRepeat, shuffleRepeatToLoop } = require('../../lib/player');
const { fetchImage } = require('../../lib/fetch');

const REFRESH_INTERVAL = 10 * 60 * 1000; // device info + preset names
const RETRY_INTERVAL = 60 * 1000;
const BOARD_INTERVAL = 30 * 60 * 1000; // base-board settings
const POLL_ON = 5 * 1000; // player status while on
const POLL_IDLE = 30 * 1000; // while off or unreachable
const POLL_FAILS_UNAVAILABLE = 3;
const SCAN_THROTTLE = 30 * 60 * 1000;
const WAKE_SETTLE = 1500;
const REBOOT_GRACE = 120 * 1000;
const TCP_GAP = 400;
const TCP_RETRY_DELAY = 800;
const TITLE_MAX = 24;
const DIAG_MAX = 220;
const VOLUME_STEP = 5;
const POWER_MODES = ['standby', 'output', 'soft'];
const ART_PLACEHOLDER = '/assets/images/art.png';

/** All capabilities, in display order. Older devices get the missing ones added. */
const CAPABILITIES = [
  'onoff',
  'speaker_playing', 'speaker_prev', 'speaker_next',
  'volume_set', 'volume_mute', 'volume_up', 'volume_down',
  'speaker_shuffle', 'speaker_repeat',
  'speaker_track', 'speaker_artist', 'speaker_album', 'speaker_duration', 'speaker_position',
  'arylic_source', 'arylic_preset', 'arylic_station',
  'button.refresh_presets', 'button.test_control', 'button.reboot',
];

/**
 * Sound of the base board as capabilities (wall panels, the Homey app), each only when the
 * board has it: bass, treble and the crossover of 2.1 boards (speakers high-pass, subwoofer low-pass).
 */
const TONE_CAPS = {
  arylic_bass: 'bass', arylic_treble: 'treble', arylic_crossover: 'crossfilter', arylic_crossover_freq: 'crossfilter_freq',
};

const BUTTON_OPTIONS = {
  'button.refresh_presets': {
    maintenanceAction: true,
    title: { en: 'Reload presets', de: 'Presets neu laden', cs: 'Znovu načíst presety' },
    desc: {
      en: 'Read the preset names from the device again (after you change them in the 4STREAM app).',
      de: 'Preset-Namen erneut vom Gerät lesen (nach Änderungen in der 4STREAM-App).',
      cs: 'Znovu načte názvy presetů ze zařízení (po změně v aplikaci 4STREAM).',
    },
  },
  'button.test_control': {
    maintenanceAction: true,
    title: { en: 'Test power control', de: 'Ein/Aus-Steuerung testen', cs: 'Otestovat ovládání' },
    desc: {
      en: 'Asks the device board for its status over port 8899. Does not switch anything.',
      de: 'Fragt den Status der Geräteplatine über Port 8899 ab. Schaltet nichts.',
      cs: 'Vyžádá si od desky přístroje stav přes port 8899. Nic nevypíná.',
    },
  },
  'button.reboot': {
    maintenanceAction: true,
    title: { en: 'Restart device', de: 'Gerät neu starten', cs: 'Restartovat přístroj' },
    desc: {
      en: 'Restarts the Arylic device. It is back after about a minute.',
      de: 'Startet das Arylic-Gerät neu. Nach etwa einer Minute ist es wieder da.',
      cs: 'Restartuje Arylic. Asi za minutu je zpátky.',
    },
  },
};

class PresetPlayerDevice extends Homey.Device {

  async onInit() {
    this.client = new LinkPlayClient({
      address: this.getSetting('address'),
      scheme: this.getStoreValue('scheme'),
      log: this.log.bind(this),
    });
    this.presets = this.getStoreValue('presets') || [];
    this.boardInfo = this.getStoreValue('boardInfo') || {};
    this._failures = 0;
    this._pollFailures = 0;
    this._tcpChain = Promise.resolve();
    this._lastPs = null;
    this._toneListeners = new Set();

    if (typeof this.getClass === 'function' && this.getClass() !== 'speaker') {
      try {
        await this.setClass('speaker');
      } catch (err) {
        this.error('Could not change class to speaker', err);
      }
    }
    await this._ensureCapabilities();
    this._registerListeners();
    await this._syncToneCaps(this.boardInfo).catch(err => this.error('Tone', err.message));
    await this.applyStations().catch(err => this.error('Stations', err.message));

    if (this.hasCapability('onoff') && this.getCapabilityValue('onoff') === null) {
      await this.setCapabilityValue('onoff', true).catch(this.error);
    }

    await this._initArt();
    this._armSleepTimer();

    this._schedule(5 * 1000);
    this._schedulePoll(2 * 1000);
    this._scheduleBoard(8 * 1000);
    this.log(`Initialised ${this.getName()} at ${this.getSetting('address')}`);
  }

  async _ensureCapabilities() {
    for (const cap of CAPABILITIES) {
      if (this.hasCapability(cap)) continue;
      try {
        await this.addCapability(cap);
        this.log(`Added capability ${cap}`);
        if (BUTTON_OPTIONS[cap]) {
          await this.setCapabilityOptions(cap, BUTTON_OPTIONS[cap])
            .catch(err => this.error(`Could not set options for ${cap}`, err));
        }
      } catch (err) {
        this.error(`Could not add ${cap}`, err);
      }
    }
  }

  _listen(cap, fn) {
    if (this.hasCapability(cap)) this.registerCapabilityListener(cap, fn);
  }

  _registerListeners() {
    this._listen('arylic_preset', async value => this.playPreset(Number(value)));
    this._listen('arylic_station', async value => this.playStation(value));
    this._listen('button.refresh_presets', async () => this.refreshPresets({ throwOnError: true }));
    this._listen('button.test_control', async () => this.testControl());
    this._listen('button.reboot', async () => this.reboot());
    this._listen('onoff', async value => {
      if (value) await this.powerOn();
      else await this.powerOff();
    });

    this._listen('speaker_playing', async value => this.setPlaying(value));
    this._listen('speaker_next', async () => this._run(() => this.client.next()));
    this._listen('speaker_prev', async () => this._run(() => this.client.prev()));
    this._listen('volume_set', async value => {
      this._fadeToken = null;
      await this.setVolume(Math.round(value * 100), { fromCapability: true });
    });
    this._listen('volume_mute', async value => this._run(() => this.client.setMute(value)));
    this._listen('volume_up', async () => this.changeVolume(VOLUME_STEP));
    this._listen('volume_down', async () => this.changeVolume(-VOLUME_STEP));
    this._listen('speaker_shuffle', async value => {
      const repeat = this.getCapabilityValue('speaker_repeat') || 'none';
      await this._run(() => this.client.setLoop(shuffleRepeatToLoop(value, repeat)));
    });
    this._listen('speaker_repeat', async value => {
      const shuffle = !!this.getCapabilityValue('speaker_shuffle');
      await this._run(() => this.client.setLoop(shuffleRepeatToLoop(shuffle, value)));
    });
    this._listen('arylic_source', async value => this.setSource(value, { fromCapability: true }));
  }

  // ---------------------------------------------------------------- helpers

  _schedule(delay) {
    if (this._timer) this.homey.clearTimeout(this._timer);
    this._timer = this.homey.setTimeout(async () => {
      try {
        await this.refreshPresets();
        this._schedule(REFRESH_INTERVAL);
      } catch (err) {
        this._schedule(RETRY_INTERVAL);
      }
    }, delay);
  }

  _wait(ms) {
    return new Promise(resolve => this.homey.setTimeout(resolve, ms));
  }

  _isOff() {
    return this.hasCapability('onoff') && this.getCapabilityValue('onoff') === false;
  }

  _powerMode() {
    const mode = this.getSetting('power_mode');
    return POWER_MODES.includes(mode) ? mode : 'standby';
  }

  _lang() {
    try {
      const lang = this.homey.i18n.getLanguage();
      return ['cs', 'de', 'en'].includes(lang) ? lang : 'en';
    } catch (err) {
      return 'en';
    }
  }

  _host() {
    return splitAddress(this.getSetting('address')).host;
  }

  async _setCap(cap, value) {
    if (!this.hasCapability(cap)) return;
    if (this.getCapabilityValue(cap) === value) return;
    await this.setCapabilityValue(cap, value).catch(err => this.error(`set ${cap}`, err.message));
  }

  _notReachable() {
    return new Error(this.homey.__('errors.not_reachable', { address: this.getSetting('address') }));
  }

  /** Runs an HTTP control command; a rejected command becomes a readable error. */
  async _run(fn) {
    try {
      const result = await fn();
      this._markAvailable();
      this._schedulePoll(800);
      return result;
    } catch (err) {
      this.log(`Command failed: ${err.message}`);
      if (err.code === 'EUNSUPPORTED') throw new Error(this.homey.__('errors.unsupported_command'));
      throw this._notReachable();
    }
  }

  /** Commands that make sound switch the device on first. */
  async _ensureOn() {
    if (!this._isOff()) return;
    await this.powerOn({ afterAction: false });
    await this.setCapabilityValue('onoff', true).catch(this.error);
  }

  // --------------------------------------------------------------- polling

  _schedulePoll(delay) {
    if (this._pollTimer) this.homey.clearTimeout(this._pollTimer);
    this._pollTimer = this.homey.setTimeout(() => this._poll(), delay);
  }

  async _poll() {
    let next = this._isOff() || !this.getAvailable() ? POLL_IDLE : POLL_ON;
    try {
      const ps = await this.client.getPlayerStatus();
      this._pollFailures = 0;
      this._diag = { at: Date.now(), ok: true, status: ps.status, mode: ps.mode, guest: ps.guest, title: ps.title };
      this._markAvailable();
      await this._applyPlayerStatus(ps);
      next = this._isOff() ? POLL_IDLE : POLL_ON;
    } catch (err) {
      this._diag = { at: Date.now(), ok: false, code: err.code || null, error: err.message };
      if (err.code === 'EBADSTATUS') {
        this._markAvailable(); // it answered, so it's there
      } else if (!this._isOff() && !(this._rebootUntil && Date.now() < this._rebootUntil)) {
        this._pollFailures += 1;
        if (this._pollFailures === POLL_FAILS_UNAVAILABLE) {
          this.log(`Player status failed ${this._pollFailures}x: ${err.message}`);
          const moved = await this._rediscover().catch(() => false);
          if (!moved) await this.setUnavailable(this._notReachable().message).catch(this.error);
        }
      }
      next = POLL_IDLE;
    }
    this._schedulePoll(next);
  }

  async _applyPlayerStatus(ps) {
    const prev = this._lastPs;
    this._lastPs = ps;

    await this._setCap('volume_set', ps.volume / 100);
    await this._setCap('volume_mute', ps.mute);
    await this._setCap('speaker_playing', ps.playing);
    const { shuffle, repeat } = loopToShuffleRepeat(ps.loop);
    await this._setCap('speaker_shuffle', shuffle);
    await this._setCap('speaker_repeat', repeat);

    let source = ps.guest ? (this.getCapabilityValue('arylic_source') || 'NET') : sources.fromMode(ps.mode);
    // a stream just started: the first status may still name the old input
    if (source !== 'NET' && !ps.guest && this._netUntil && Date.now() < this._netUntil) source = 'NET';
    await this._updateSource(source, { initial: !prev });

    const station = source === 'NET' && !ps.guest ? this._currentStation() : null;
    let track = ps.title;
    let artist = ps.artist || '';
    let album = ps.album || (station ? station.name : '');
    // LINE IN fed by another Arylic (a central radio): what that one plays
    const line = source === 'LINE-IN' && !ps.guest ? this._lineIn() : null;
    if (line && line.source && line.source !== this) {
      const up = cap => (line.source.hasCapability(cap) ? line.source.getCapabilityValue(cap) : null);
      track = up('speaker_track') || '';
      artist = up('speaker_artist') || '';
      album = line.name;
      const key = `${track}|${artist}|${line.source._artUrl || ''}`;
      if (key !== this._lineKey) {
        this._lineKey = key;
        this._artDirty = true;
      }
    }
    // right after a station starts, the device may go on naming what played before it
    // (an old vTuner title): until it reports something new, the station's own name
    const stale = station ? this.getStoreValue('staleTitle') : null;
    // "vTuner" as the artist names a vTuner preset; a station that is not a vTuner link is not it
    const notVtuner = station && /vtuner/i.test(ps.artist || '') && !/vtuner/i.test(station.url || '');
    if (notVtuner) {
      track = station.name;
      artist = '';
      album = station.name;
    } else if (stale && stale.station === station.id) {
      if (ps.title === stale.title && (ps.artist || '') === stale.artist) {
        track = station.name;
        artist = '';
        album = station.name;
      } else {
        await this.unsetStoreValue('staleTitle').catch(this.error);
      }
    }
    if (!track && source && source !== 'NET') track = this._sourceTitle(source);
    if (!track && station) track = station.name;
    await this._setCap('speaker_track', track || '');
    await this._setCap('speaker_artist', artist);
    await this._setCap('speaker_album', album);
    // devices whose LINE IN this one feeds show the new song right away
    const shown = `${track || ''}|${artist}`;
    if (shown !== this._shownKey) {
      this._shownKey = shown;
      if (prev && this.homey.app && typeof this.homey.app.lineSourceChanged === 'function') this.homey.app.lineSourceChanged(this);
    }
    await this._setCap('speaker_duration', ps.duration > 0 ? ps.duration : null);
    await this._setCap('speaker_position', ps.duration > 0 ? ps.position : null);

    // "Pause and mute" mode: notice when someone switched the device on by hand
    if (this._isOff() && this._powerMode() === 'soft' && ps.playing && !ps.mute) {
      await this.setCapabilityValue('onoff', true).catch(this.error);
    }

    const trackChanged = !prev || prev.title !== ps.title || prev.artist !== ps.artist || prev.mode !== ps.mode;
    const artDirty = this._artDirty;
    this._artDirty = false;
    if (trackChanged || artDirty) this._updateArt(ps, source).catch(err => this.log(`Art: ${err.message}`));
  }

  async _updateSource(id, { initial = false } = {}) {
    if (!id || !this.hasCapability('arylic_source')) return;
    if (id !== 'NET') await this._clearStation(); // another input: no station plays
    const current = this.getCapabilityValue('arylic_source');
    if (current === id) return;
    const values = this._sourceValues || [];
    if (values.length && !values.some(v => v.id === id)) {
      await this._applySources(null, id);
    }
    await this.setCapabilityValue('arylic_source', id).catch(err => this.error('set source', err.message));
    if (!initial && current !== null) {
      const tokens = { source: this._sourceTitle(id), source_id: id };
      await this.homey.flow.getDeviceTriggerCard('source_changed').trigger(this, tokens, {})
        .catch(err => this.error('source trigger', err.message));
    }
  }

  // ------------------------------------------------------------ album art

  async _initArt() {
    try {
      this._art = await this.homey.images.createImage();
      this._art.setPath(ART_PLACEHOLDER);
      await this.setAlbumArtImage(this._art);
      this._artUrl = null;
    } catch (err) {
      this.error('Album art not available', err.message);
      this._art = null;
    }
  }

  async _updateArt(ps, source) {
    if (!this._art) return;
    let url = null;
    if (source === 'NET' && !ps.guest) {
      try {
        const meta = await this.client.getTrackMeta();
        if (meta && /^https?:\/\//i.test(meta.art)) url = meta.art;
      } catch (err) {
        // no UPnP metadata
      }
      const station = this._currentStation();
      if (!url && station) {
        if (station.logo) url = station.logo;
      } else if (!url) {
        const last = Number(this.getStoreValue('lastPreset'));
        const preset = (this.presets || []).find(p => p.number === last);
        if (preset && /^https?:\/\//i.test(preset.picurl || '')) url = preset.picurl;
      }
    }
    const line = source === 'LINE-IN' && !ps.guest ? this._lineIn() : null;
    if (line && line.source && line.source !== this) url = line.source._artUrl || null;
    if (url === this._artUrl) return;
    this._artUrl = url;
    if (url) {
      this._art.setStream(async stream => {
        const { buffer } = await fetchImage(url);
        stream.end(buffer);
      });
    } else {
      this._art.setPath(ART_PLACEHOLDER);
    }
    await this._art.update();
    this.log(`Album art: ${url || 'placeholder'}`);
  }

  // ------------------------------------------------------------- playback

  async setPlaying(play) {
    if (!play) {
      await this._run(() => this.client.pause());
      return;
    }
    await this._ensureOn();
    const last = Number(this.getStoreValue('lastPreset'));
    const stopped = this._lastPs && this._lastPs.status === 'stop';
    const onNetwork = (this.getCapabilityValue('arylic_source') || 'NET') === 'NET';
    const station = this._lastStation();
    if (stopped && onNetwork && station) {
      await this.playStation(station.id);
      return;
    }
    if (stopped && last && onNetwork) {
      await this.playPreset(last);
      return;
    }
    await this._run(() => this.client.resume());
  }

  async setVolume(volume, { fromCapability = false } = {}) {
    const v = Math.max(0, Math.min(100, Math.round(Number(volume))));
    await this._run(() => this.client.setVolume(v));
    if (!fromCapability) await this._setCap('volume_set', v / 100);
  }

  async changeVolume(delta) {
    const current = Math.round((this.getCapabilityValue('volume_set') || 0) * 100);
    this._fadeToken = null;
    await this.setVolume(current + Number(delta));
  }

  /** Ramps the volume to `target` (0–100) over `seconds`. A manual volume change stops it. */
  async fadeVolume(target, seconds) {
    const token = {};
    this._fadeToken = token;
    const start = Math.round((this.getCapabilityValue('volume_set') || 0) * 100);
    const end = Math.max(0, Math.min(100, Math.round(Number(target))));
    const duration = Math.max(1, Math.min(3600, Number(seconds))) * 1000;
    const steps = Math.max(1, Math.min(Math.abs(end - start), Math.round(duration / 500)));
    for (let i = 1; i <= steps; i++) {
      if (this._fadeToken !== token) return;
      const v = Math.round(start + ((end - start) * i) / steps);
      await this.client.setVolume(v).catch(err => this.log(`Fade step failed: ${err.message}`));
      await this._setCap('volume_set', v / 100);
      if (i < steps) await this._wait(duration / steps);
    }
    if (this._fadeToken === token) this._fadeToken = null;
  }

  async setSource(id, { fromCapability = false } = {}) {
    const src = sources.get(id);
    if (!src) throw new Error(this.homey.__('errors.unknown_source', { source: id }));
    await this._ensureOn();
    try {
      await this.client.switchMode(src.switch);
    } catch (err) {
      this.log(`switchmode:${src.switch} failed (${err.message}), trying SRC:${src.uart}`);
      try {
        await this._uart([`SRC:${src.uart}`]);
      } catch (err2) {
        throw this._notReachable();
      }
    }
    this._markAvailable();
    if (src.id !== 'NET') {
      this._netUntil = 0;
      await this._clearStation();
    }
    if (fromCapability) {
      // Homey sets the value itself; still fire the trigger
      const tokens = { source: this._sourceTitle(src.id), source_id: src.id };
      this.homey.flow.getDeviceTriggerCard('source_changed').trigger(this, tokens, {}).catch(() => {});
      this._lastPs = this._lastPs ? { ...this._lastPs, mode: src.modes[0] || 10 } : null;
    } else {
      await this._updateSource(src.id);
    }
    this._schedulePoll(1000);
  }

  async playUrl(url) {
    const clean = String(url).trim();
    await this._ensureOn();
    await this._run(() => this.client.playUrl(clean));
    await this._streamStarted(clean);
  }

  async playPlaylist(url) {
    const clean = String(url).trim();
    await this._ensureOn();
    await this._run(() => this.client.playPlaylist(clean));
    await this._streamStarted(clean);
  }

  /** A stream from a flow: it is one of My radio stations or none of them, and no preset. */
  async _streamStarted(url) {
    const station = this.homey.app.getStations().find(s => s.url === url);
    if (station) {
      await this._setStation(station);
    } else {
      await this._clearStation();
      await this.setStoreValue('lastKind', 'url').catch(this.error);
    }
    await this.setCapabilityValue('arylic_preset', null).catch(this.error);
  }

  // --------------------------------------------------------------- stations

  /** "My radio stations" (app settings) as the values of the station picker. */
  async applyStations() {
    if (!this.hasCapability('arylic_station')) return;
    const stations = this.homey.app.getStations();
    const values = stations.length
      ? stations.map(s => ({ id: s.id, title: { en: s.name } }))
      : [{ id: EMPTY_ID, title: { en: this.homey.__('station.none') } }];
    const signature = JSON.stringify(values.map(v => [v.id, v.title.en]));
    const current = this.getCapabilityValue('arylic_station');
    if (current && !stations.some(s => s.id === current)) {
      await this.setCapabilityValue('arylic_station', null).catch(this.error);
    }
    if (signature === this.getStoreValue('stationsSignature')) return;
    await this.setCapabilityOptions('arylic_station', { values });
    await this.setStoreValue('stationsSignature', signature).catch(this.error);
    this.log(`Stations updated: ${stations.length}`);
  }

  async playStation(id) {
    const station = this.homey.app.getStation(id);
    if (!station) {
      throw new Error(this.homey.__(!id || id === EMPTY_ID ? 'errors.no_stations' : 'errors.unknown_station'));
    }
    await this._ensureOn();
    const play = () => (isPlaylist(station.url) ? this.client.playPlaylist(station.url) : this.client.playUrl(station.url));
    try {
      await play();
    } catch (err) {
      if (err.code === 'EUNSUPPORTED') throw new Error(this.homey.__('errors.unsupported_command'));
      this.log(`Station ${station.name} failed: ${err.message}, trying to locate device again`);
      const moved = await this._rediscover();
      if (!moved) throw this._notReachable();
      await play();
    }
    this._markAvailable();
    await this._setStation(station);
    await this.setCapabilityValue('arylic_preset', null).catch(this.error);
    this._schedulePoll(1500);
    this.log(`Playing station ${station.name}`);
  }

  async _setStation(station) {
    this._netUntil = Date.now() + 6000;
    // what the device named before: if it keeps naming it, that is not this station
    const ps = this._lastPs;
    if (ps && ps.title) {
      await this.setStoreValue('staleTitle', { station: station.id, title: ps.title, artist: ps.artist || '' }).catch(this.error);
    } else {
      await this.unsetStoreValue('staleTitle').catch(this.error);
    }
    await this._updateSource('NET');
    await this.setCapabilityValue('arylic_station', station.id).catch(this.error);
    await this.setStoreValue('lastStation', station.id).catch(this.error);
    await this.setStoreValue('lastKind', 'station').catch(this.error);
    this._artDirty = true;
  }

  async _clearStation() {
    if (!this.hasCapability('arylic_station') || this.getCapabilityValue('arylic_station') === null) return;
    await this.setCapabilityValue('arylic_station', null).catch(this.error);
    this._artDirty = true;
  }

  /** The station now selected (null after a preset, another input or another stream). */
  _currentStation() {
    if (!this.hasCapability('arylic_station')) return null;
    const id = this.getCapabilityValue('arylic_station');
    return id ? this.homey.app.getStation(id) : null;
  }

  /** The station played last, if that was the last thing started (not a preset or a stream). */
  _lastStation() {
    if (this.getStoreValue('lastKind') !== 'station') return null;
    return this.homey.app.getStation(this.getStoreValue('lastStation'));
  }

  getStationAutocomplete(query) {
    return stationAutocomplete(this.homey.app.getStations(), query);
  }

  async playAnnouncement(url) {
    await this._ensureOn();
    await this._run(() => this.client.playPrompt(String(url).trim()));
  }

  async stopPlayback() {
    await this._run(() => this.client.stop());
  }

  async reboot() {
    this._rebootUntil = Date.now() + REBOOT_GRACE;
    try {
      await this.client.reboot();
    } catch (err) {
      this._rebootUntil = null;
      throw this._notReachable();
    }
    this.log('Reboot requested');
    this._schedulePoll(60 * 1000);
  }

  // --------------------------------------------------------- sleep timer

  async setSleepTimer(minutes) {
    const ms = Math.max(1, Math.min(24 * 60, Number(minutes))) * 60 * 1000;
    await this.setStoreValue('sleepAt', Date.now() + ms);
    this._armSleepTimer();
    this.log(`Sleep timer: ${Math.round(ms / 60000)} min`);
  }

  async cancelSleepTimer() {
    await this.setStoreValue('sleepAt', null);
    if (this._sleepTimer) this.homey.clearTimeout(this._sleepTimer);
    this._sleepTimer = null;
  }

  _armSleepTimer() {
    if (this._sleepTimer) this.homey.clearTimeout(this._sleepTimer);
    this._sleepTimer = null;
    const at = Number(this.getStoreValue('sleepAt'));
    if (!at) return;
    const ms = at - Date.now();
    if (ms <= 0) {
      this.setStoreValue('sleepAt', null).catch(this.error);
      return;
    }
    this._sleepTimer = this.homey.setTimeout(async () => {
      this._sleepTimer = null;
      await this.setStoreValue('sleepAt', null).catch(this.error);
      try {
        await this.powerOff();
        await this.setCapabilityValue('onoff', false).catch(this.error);
        this.log('Sleep timer: switched off');
      } catch (err) {
        this.error('Sleep timer could not switch off', err.message);
      }
    }, Math.min(ms, 0x7fffffff));
  }

  // ------------------------------------------------------------ multiroom

  _otherDevices() {
    try {
      return this.driver.getDevices().filter(d => d !== this && d.client);
    } catch (err) {
      return [];
    }
  }

  /** The paired device that hosts this one as a guest, or null. */
  async _findHost() {
    const me = this._host();
    for (const other of this._otherDevices()) {
      try {
        const guests = await other.client.getSlaveList();
        if (guests.some(g => g.ip === me)) return other;
      } catch (err) {
        // unreachable
      }
    }
    return null;
  }

  async joinGroup(host) {
    if (!host || host === this) throw new Error(this.homey.__('errors.group_same_device'));
    await this._ensureOn();
    const hostIp = splitAddress(host.getSetting('address')).host;
    await this._run(() => this.client.joinGroup(hostIp));
    this.log(`Joining group of ${host.getName()} (${hostIp})`);
  }

  async leaveGroup() {
    const host = await this._findHost();
    if (host) {
      await host._run(() => host.client.kickout(this._host()));
      return;
    }
    const guests = await this.client.getSlaveList().catch(() => []);
    if (guests.length) throw new Error(this.homey.__('errors.group_is_host'));
    throw new Error(this.homey.__('errors.group_none'));
  }

  async ungroup() {
    const guests = await this.client.getSlaveList().catch(() => []);
    if (guests.length) {
      await this._run(() => this.client.ungroup());
      return;
    }
    const host = await this._findHost();
    if (host) {
      await host._run(() => host.client.ungroup());
      return;
    }
    throw new Error(this.homey.__('errors.group_none'));
  }

  async isInGroup() {
    const ps = await this.client.getPlayerStatus().catch(() => this._lastPs);
    if (ps && ps.guest) return true;
    const guests = await this.client.getSlaveList().catch(() => []);
    return guests.length > 0;
  }

  // ---------------------------------------------------------------- board

  _scheduleBoard(delay) {
    if (this._boardTimer) this.homey.clearTimeout(this._boardTimer);
    this._boardTimer = this.homey.setTimeout(async () => {
      if (!this._isOff()) await this.readBoard().catch(err => this.log(`Board read: ${err.message}`));
      this._scheduleBoard(BOARD_INTERVAL);
    }, delay);
  }

  /** Reads the base-board settings over port 8899 and shows them in the device settings. */
  async readBoard() {
    const messages = await this._uart(board.readQueries(), { listen: 1500, diag: false });
    const replies = parseUart(messages);
    if (!Object.keys(replies).length) {
      this.log('Board did not answer the settings queries');
      return null;
    }
    const result = board.interpret(replies);
    this.boardInfo = {
      version: result.info.version,
      lst: result.info.lst,
      eqList: result.info.eqList,
      eqActive: result.info.eqActive,
      supported: result.supported,
      unsupported: result.unsupported,
    };
    await this.setStoreValue('boardInfo', this.boardInfo).catch(this.error);

    const next = { ...result.settings };
    next.board_version = result.info.version || '-';
    next.board_unsupported = result.unsupported.length
      ? result.unsupported.map(k => this.homey.__(`board.${k}`)).join(', ')
      : this.homey.__('board.all_supported');
    const changed = Object.keys(next).filter(k => this.getSetting(k) !== next[k]);
    if (changed.length) {
      const patch = {};
      changed.forEach(k => { patch[k] = next[k]; });
      await this.setSettings(patch).catch(err => this.error('Board settings', err.message));
    }
    if (result.info.lst) await this._applySources(null);
    await this._syncToneCaps(this.boardInfo, result.settings).catch(err => this.error('Tone', err.message));
    this.log(`Board read: ${result.supported.length} settings, unsupported: ${result.unsupported.join(', ') || '-'}`);
    return result;
  }

  /** Sends one base-board setting (Flow cards: bass, treble, balance, …). */
  async setBoardValue(key, value) {
    const def = board.BY_KEY.get(key);
    if (!def) throw new Error(`Unknown setting ${key}`);
    const command = board.toCommand(def, value);
    let messages;
    try {
      messages = await this._uart([command, def.uart]);
    } catch (err) {
      throw this._tcpError(err);
    }
    const replies = parseUart(messages);
    const confirmed = board.toSetting(def, replies[def.uart]);
    const shown = confirmed !== undefined ? confirmed : board.toSetting(def, command.split(':')[1]);
    if (shown !== undefined) await this.setSettings({ [key]: shown }).catch(this.error);
    if (shown !== undefined) await this._setToneValue(key, shown);
    return confirmed;
  }

  // ----------------------------------------------------------- bass / treble

  /**
   * Adds arylic_bass / arylic_treble when the board answered them, removes them when
   * it said it has none; unknown (no answer yet) leaves them as they are.
   */
  async _syncToneCaps(info, values = null) {
    if (!info || !Array.isArray(info.supported)) return;
    for (const [cap, key] of Object.entries(TONE_CAPS)) {
      const has = info.supported.includes(key);
      const lacks = Array.isArray(info.unsupported) && info.unsupported.includes(key);
      if (has && !this.hasCapability(cap)) {
        try {
          await this.addCapability(cap);
          this.log(`Added capability ${cap}`);
        } catch (err) {
          this.error(`Could not add ${cap}`, err.message);
          continue;
        }
      } else if (lacks && this.hasCapability(cap)) {
        await this.removeCapability(cap).catch(err => this.error(`Could not remove ${cap}`, err.message));
        this._toneListeners.delete(cap);
        continue;
      }
      if (!this.hasCapability(cap)) continue;
      if (!this._toneListeners.has(cap)) {
        this.registerCapabilityListener(cap, async value => this.setBoardValue(key, value));
        this._toneListeners.add(cap);
      }
      const v = values && values[key] !== undefined ? values[key] : this.getSetting(key);
      if ((typeof v === 'number' || typeof v === 'boolean') && this.getCapabilityValue(cap) !== v) {
        await this.setCapabilityValue(cap, v).catch(this.error);
      }
    }
  }

  async _setToneValue(key, value) {
    const cap = Object.keys(TONE_CAPS).find(c => TONE_CAPS[c] === key);
    if (cap && this.hasCapability(cap) && (typeof value === 'number' || typeof value === 'boolean') && this.getCapabilityValue(cap) !== value) {
      await this.setCapabilityValue(cap, value).catch(this.error);
    }
  }

  async getEqAutocomplete(query) {
    if (!this.boardInfo.eqList || !this.boardInfo.eqList.length) {
      await this.readBoard().catch(() => null);
    }
    const q = String(query || '').toLowerCase();
    return (this.boardInfo.eqList || [])
      .map(eq => ({ id: eq.index, name: eq.name }))
      .filter(item => !q || item.name.toLowerCase().includes(q));
  }

  async setEq(index) {
    try {
      await this._uart(['EQE:1', `EQS:${index}`]);
    } catch (err) {
      throw this._tcpError(err);
    }
    this.boardInfo.eqActive = String(index);
  }

  // ------------------------------------------------------------- sources

  async _applySources(status, extra = null) {
    if (status) this._lastStatus = status;
    const hidden = String(this.getSetting('hidden_sources') || '').split(/[,;\s]+/).filter(Boolean);
    const ids = sources.available(this._lastStatus, {
      lst: this.boardInfo && this.boardInfo.lst,
      hidden,
      current: extra || this.getCapabilityValue('arylic_source'),
    });
    const line = this._lineIn();
    const values = ids.map(id => ({
      id, title: id === 'LINE-IN' && line ? { en: line.name, cs: line.name, de: line.name } : sources.get(id).title,
    }));
    const signature = `${ids.join(',')}${line ? `|${line.name}` : ''}`;
    this._sourceValues = values;
    if (!this.hasCapability('arylic_source') || signature === this.getStoreValue('sourcesSignature')) return;
    try {
      await this.setCapabilityOptions('arylic_source', { values });
      await this.setStoreValue('sourcesSignature', signature);
      this.log(`Sources: ${signature}`);
    } catch (err) {
      this.error('Could not update source values', err.message);
    }
  }

  /** LINE IN fed by another Arylic: { name, source } (app settings), or null. */
  _lineIn() {
    const app = this.homey.app;
    return app && typeof app.lineInOf === 'function' ? app.lineInOf(this.getData().id) : null;
  }

  /** Name of an input; LINE IN carries the name of what feeds it (Centrální rádio). */
  _sourceTitle(id) {
    if (id === 'LINE-IN') {
      const line = this._lineIn();
      if (line) return line.name;
    }
    return sources.title(id, this._lang());
  }

  /** The LINE IN link changed in the app settings: new input name, what plays now. */
  async lineInChanged() {
    await this._applySources(null);
    this._lineKey = null;
    if (this._lastPs) await this._applyPlayerStatus(this._lastPs);
    else await this.mirrorLine();
  }

  /** On LINE IN fed by another Arylic: its song, even before this one has answered a status. */
  async mirrorLine() {
    if (this.getCapabilityValue('arylic_source') !== 'LINE-IN') return;
    const line = this._lineIn();
    if (!line || !line.source || line.source === this) return;
    const up = cap => (line.source.hasCapability(cap) ? line.source.getCapabilityValue(cap) : null);
    await this._setCap('speaker_track', up('speaker_track') || line.name);
    await this._setCap('speaker_artist', up('speaker_artist') || '');
    await this._setCap('speaker_album', line.name);
  }

  /** What the app knows about this device's connection (Arylic Plus settings API /diag). */
  diagnostics() {
    const cap = c => (this.hasCapability(c) ? this.getCapabilityValue(c) : null);
    return {
      name: this.getName(),
      id: this.getData().id,
      address: this.getSetting('address'),
      available: this.getAvailable(),
      on: cap('onoff'),
      source: cap('arylic_source'),
      track: cap('speaker_track'),
      failures: this._pollFailures || 0,
      lastPoll: this._diag || null,
      hasStatus: !!this._lastPs,
    };
  }

  getSourceAutocomplete(query) {
    const lang = this._lang();
    const q = String(query || '').toLowerCase();
    const ids = (this._sourceValues && this._sourceValues.length)
      ? this._sourceValues.map(v => v.id)
      : sources.SOURCES.map(s => s.id);
    return ids
      .map(id => ({ id, name: id === 'LINE-IN' && this._lineIn() ? this._lineIn().name : sources.title(id, lang) }))
      .filter(item => !q || item.name.toLowerCase().includes(q));
  }

  // ---------------------------------------------------------------- presets

  async playPreset(number) {
    if (this._isOff()) {
      await this.powerOn({ afterAction: false });
      await this.setCapabilityValue('onoff', true).catch(this.error);
    }
    try {
      await this.client.playPreset(number);
    } catch (err) {
      this.log(`Preset ${number} failed: ${err.message}, trying to locate device again`);
      const moved = await this._rediscover();
      if (!moved) throw this._notReachable();
      await this.client.playPreset(number);
    }
    this._markAvailable();
    await this.setCapabilityValue('arylic_preset', String(number)).catch(this.error);
    await this.setStoreValue('lastPreset', number).catch(this.error);
    await this.setStoreValue('lastKind', 'preset').catch(this.error);
    await this._clearStation();
    this._schedulePoll(1500);
    this.log(`Playing preset ${number}`);
  }

  /** Reads the device info and preset names and updates the pickers. */
  async refreshPresets({ throwOnError = false } = {}) {
    let status;
    try {
      status = await this.client.getStatusEx();
    } catch (err) {
      if (this._isOff() || (this._rebootUntil && Date.now() < this._rebootUntil)) {
        this.log(`Not reachable while switched off / restarting: ${err.message}`);
        if (throwOnError) throw new Error(this.homey.__('errors.off_unreachable'));
        throw err;
      }
      this._failures += 1;
      this.log(`Status read failed (${this._failures}x): ${err.message}`);
      const moved = await this._rediscover();
      if (moved) {
        status = await this.client.getStatusEx().catch(() => null);
      }
      if (!status) {
        if (this._failures >= 2) {
          await this.setUnavailable(this._notReachable().message).catch(this.error);
        }
        if (throwOnError) throw this._notReachable();
        throw err;
      }
    }
    this._markAvailable();

    if (this.client.scheme && this.client.scheme !== this.getStoreValue('scheme')) {
      await this.setStoreValue('scheme', this.client.scheme).catch(this.error);
    }

    await this._updateInfoSettings(status);
    await this._applySources(status);

    const slots = presetSlotCount(status);
    const result = await this.client.getPresets();
    const list = result ? result.list : null;
    if (result && result.method !== this._presetMethod) {
      this._presetMethod = result.method;
      this.log(`Reading presets via ${result.method}`);
    }

    let presets;
    if (list && list.length) {
      presets = list.map(p => ({
        number: p.number,
        name: p.name || this.homey.__('preset.generic', { n: p.number }),
        source: p.source,
        picurl: p.picurl || '',
      }));
    } else {
      presets = Array.from({ length: slots }, (_, i) => ({
        number: i + 1,
        name: this.homey.__('preset.generic', { n: i + 1 }),
        source: '',
        picurl: '',
      }));
    }

    await this._applyPresets(presets);
    return presets;
  }

  async _applyPresets(presets) {
    const signature = JSON.stringify(presets.map(p => [p.number, p.name]));
    const applied = this.getStoreValue('presetsSignature');
    this.presets = presets;
    await this.setStoreValue('presets', presets).catch(this.error);
    if (signature === applied) return;

    const values = presets.map(p => ({ id: String(p.number), title: { en: this._title(p) } }));
    const current = this.getCapabilityValue('arylic_preset');
    if (current && !values.some(v => v.id === current)) {
      await this.setCapabilityValue('arylic_preset', null).catch(this.error);
    }
    try {
      await this.setCapabilityOptions('arylic_preset', { values });
      await this.setStoreValue('presetsSignature', signature);
      this.log(`Presets updated: ${presets.map(p => `${p.number}=${p.name}`).join(', ')}`);
    } catch (err) {
      this.error('Could not update picker values', err);
    }
  }

  _title(preset) {
    let name = preset.name || '';
    if (name.length > TITLE_MAX) name = `${name.slice(0, TITLE_MAX - 1).trim()}…`;
    return `${preset.number} · ${name}`;
  }

  getPresetAutocomplete(query) {
    const q = String(query || '').toLowerCase();
    return (this.presets || [])
      .map(p => ({ id: String(p.number), name: `${p.number} · ${p.name}`, description: p.source || undefined }))
      .filter(item => !q || item.name.toLowerCase().includes(q));
  }

  // ------------------------------------------------------------------ power

  /**
   * UART commands via the TCP API, one connection at a time (the device accepts
   * only one per client IP). Logged to the "last board answer" setting.
   */
  _uart(commands, opts = {}) {
    const { diag = true, ...rest } = opts;
    const run = async () => {
      const gap = TCP_GAP - (Date.now() - (this._lastTcpEnd || 0));
      if (gap > 0) await this._wait(gap);
      const term = this.getStoreValue('uartTerm') || '';
      for (let attempt = 0; ; attempt++) {
        try {
          const messages = await this.client.uart(commands, { term, ...rest });
          this._lastTcpEnd = Date.now();
          if (diag) await this._setDiag(commands, messages);
          return messages;
        } catch (err) {
          this._lastTcpEnd = Date.now();
          if (attempt === 0 && (err.code === 'ECONNRESET' || err.code === 'EPIPE')) {
            this.log(`TCP ${err.code}, retrying once`);
            await this._wait(TCP_RETRY_DELAY);
            continue;
          }
          if (diag) await this._setDiag(commands, null, err);
          throw err;
        }
      }
    };
    const result = this._tcpChain.then(run, run);
    this._tcpChain = result.catch(() => {});
    return result;
  }

  _tcpError(err) {
    const code = err && err.code;
    if (code === 'ECONNREFUSED') return new Error(this.homey.__('errors.tcp_refused'));
    if (code === 'ECONNRESET' || code === 'EPIPE') return new Error(this.homey.__('errors.tcp_busy'));
    return this._notReachable();
  }

  async _http(fn, optional = false) {
    try {
      return await fn();
    } catch (err) {
      this.log(`HTTP command failed: ${err.message}`);
      if (optional) return null;
      throw this._notReachable();
    }
  }

  async powerOff() {
    const mode = this._powerMode();
    this.log(`Power off (${mode})`);
    this._fadeToken = null;

    if (mode === 'soft') {
      await this._http(() => this.client.playerCmd('pause'), true);
      await this._http(() => this.client.playerCmd('mute:1'));
      return;
    }
    if (mode === 'output') {
      await this._http(() => this.client.playerCmd('pause'), true);
    }
    let messages;
    try {
      messages = await this._uart(['STA', mode === 'standby' ? 'SYS:STANDBY' : 'AUD:0']);
    } catch (err) {
      throw this._tcpError(err);
    }
    const sta = parseSta(messages);
    if (sta && sta.source) await this.setStoreValue('lastSource', sta.source).catch(this.error);
  }

  async powerOn({ afterAction = true } = {}) {
    const mode = this._powerMode();
    this.log(`Power on (${mode})`);

    if (mode === 'soft') {
      await this._http(() => this.client.playerCmd('mute:0'));
    } else if (mode === 'output') {
      try {
        await this._uart(['AUD:1']);
      } catch (err) {
        throw this._tcpError(err);
      }
    } else {
      const source = this.getStoreValue('lastSource') || 'NET';
      let messages;
      try {
        messages = await this._uart([`SRC:${source}`, 'AUD:1', 'STA'], { listen: 1500 });
      } catch (err) {
        this.log(`Wake failed: ${err.code || err.message}`);
        throw new Error(this.homey.__('errors.wake_failed'));
      }
      if (!parseSta(messages)) this.log('No status reply after wake attempt');
      await this._wait(WAKE_SETTLE);
    }

    this._markAvailable();
    this._schedulePoll(1000);
    if (afterAction) await this._afterPowerOn();
  }

  async _afterPowerOn() {
    const action = this.getSetting('on_action') || 'resume';
    if (action === 'none') return;
    const last = Number(this.getStoreValue('lastPreset'));
    const station = this._lastStation();
    try {
      if (action === 'last_preset' && station) {
        await (isPlaylist(station.url) ? this.client.playPlaylist(station.url) : this.client.playUrl(station.url));
        await this._setStation(station);
      } else if (action === 'last_preset' && last) {
        await this.client.playPreset(last);
        await this.setCapabilityValue('arylic_preset', String(last)).catch(this.error);
      } else {
        await this.client.playerCmd('resume');
      }
    } catch (err) {
      this.log(`After power-on action failed: ${err.message}`);
    }
  }

  /** Safe check: asks the board for STA. Learns whether ';' is needed. */
  async testControl() {
    const stored = this.getStoreValue('uartTerm') || '';
    const variants = [stored, stored ? '' : ';'];
    let lastError = null;
    let connected = false;
    for (const term of variants) {
      try {
        const messages = await this._uart(['STA'], { term, listen: 1500 });
        connected = true;
        const sta = parseSta(messages);
        if (sta) {
          if (term !== stored) await this.setStoreValue('uartTerm', term).catch(this.error);
          this.log(`Control test OK (term "${term}"): ${sta.raw}`);
          return true;
        }
      } catch (err) {
        lastError = err;
      }
    }
    if (!connected && lastError) throw this._tcpError(lastError);
    throw new Error(this.homey.__('errors.no_mcu_reply'));
  }

  async _setDiag(commands, messages, err) {
    let time;
    try {
      time = new Date().toLocaleTimeString('en-GB', { hour12: false, timeZone: this.homey.clock.getTimezone() });
    } catch (e) {
      time = new Date().toISOString().slice(11, 19);
    }
    let got;
    if (err) got = `ERR ${err.code || err.message}`;
    else got = messages && messages.length ? messages.join(' | ') : '—';
    let text = `${time} ${commands.join(', ')} → ${got}`;
    if (text.length > DIAG_MAX) text = `${text.slice(0, DIAG_MAX - 1)}…`;
    this.log(`TCP ${text}`);
    await this.setSettings({ power_diag: text }).catch(this.error);
  }

  // ------------------------------------------------------------------ misc

  async _updateInfoSettings(status) {
    const next = {
      model: modelFromStatus(status) || '-',
      firmware: String(status.firmware || '-'),
      preset_count: String(presetSlotCount(status)),
    };
    const changed = Object.keys(next).some(key => this.getSetting(key) !== next[key]);
    if (changed) await this.setSettings(next).catch(this.error);
  }

  _markAvailable() {
    this._failures = 0;
    this._pollFailures = 0;
    if (!this.getAvailable()) this.setAvailable().catch(this.error);
  }

  /**
   * Looks for this device among mDNS/SSDP results and a subnet scan (matching by
   * uuid/MAC) and updates the IP address when it has moved. Returns true when found.
   */
  async _rediscover() {
    const myId = this.getData().id;
    const current = this.getSetting('address');

    const moveTo = async address => {
      this.log(`Device moved from ${current} to ${address}`);
      await this.setSettings({ address });
      this.client.setAddress(address);
      return true;
    };

    for (const address of discoveredAddresses(this.homey)) {
      if (address === current) continue;
      try {
        const status = await new LinkPlayClient({ address, timeout: 3000 }).getStatusEx();
        if (deviceIdFromStatus(status) === myId) return moveTo(address);
      } catch (err) {
        // not this one
      }
    }

    const now = Date.now();
    if (this._lastScan && now - this._lastScan < SCAN_THROTTLE) return false;
    this._lastScan = now;
    try {
      const local = await this.homey.cloud.getLocalAddress();
      const found = await scanSubnet(local, { log: this.log.bind(this) });
      const hit = found.find(f => deviceIdFromStatus(f.status) === myId && f.address !== current);
      if (hit) return moveTo(hit.address);
    } catch (err) {
      this.log(`Scan failed: ${err.message}`);
    }
    return false;
  }

  async onSettings({ newSettings, changedKeys }) {
    if (changedKeys.includes('address')) {
      const address = String(newSettings.address || '').trim();
      if (!address) throw new Error(this.homey.__('errors.invalid_ip'));
      const probe = new LinkPlayClient({ address });
      let status;
      try {
        status = await probe.getStatusEx();
      } catch (err) {
        throw new Error(this.homey.__('errors.not_reachable', { address }));
      }
      if (deviceIdFromStatus(status) !== this.getData().id) {
        throw new Error(this.homey.__('errors.other_device', { name: status.DeviceName || address }));
      }
      this.client.setAddress(address);
      this.client.scheme = probe.scheme;
      this._schedule(1000);
      this._schedulePoll(1500);
    }

    // Base-board settings: send what changed, then read it back
    const boardDefs = changedKeys.map(k => board.BY_KEY.get(k)).filter(Boolean);
    if (boardDefs.length) {
      const commands = boardDefs.map(def => board.toCommand(def, newSettings[def.key]));
      let messages;
      try {
        messages = await this._uart([...commands, ...boardDefs.map(d => d.uart)], { listen: 1200 });
      } catch (err) {
        throw this._tcpError(err);
      }
      const replies = parseUart(messages);
      const silent = boardDefs.filter(def => replies[def.uart] === undefined);
      if (silent.length === boardDefs.length) {
        throw new Error(this.homey.__('errors.board_no_confirm', {
          names: silent.map(d => this.homey.__(`board.${d.key}`)).join(', '),
        }));
      }
      this.log(`Board settings sent: ${commands.join(', ')}`);
      for (const def of boardDefs) {
        const confirmed = board.toSetting(def, replies[def.uart]);
        await this._setToneValue(def.key, confirmed !== undefined ? confirmed : newSettings[def.key]);
      }
    }

    if (changedKeys.includes('hidden_sources')) {
      this.homey.setTimeout(() => this._applySources(null).catch(this.error), 500);
    }
    return undefined;
  }

  async onUninit() {
    this._stopTimers();
  }

  async onDeleted() {
    this._stopTimers();
  }

  _stopTimers() {
    [this._timer, this._pollTimer, this._boardTimer, this._sleepTimer].forEach(t => {
      if (t) this.homey.clearTimeout(t);
    });
    this._fadeToken = null;
  }

}

module.exports = PresetPlayerDevice;
