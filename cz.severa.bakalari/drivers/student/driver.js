'use strict';

const Homey = require('homey');
const { BakalariClient } = require('../../lib/BakalariClient');

class StudentDriver extends Homey.Driver {

  async onInit() {
    const { flow } = this.homey;

    this.triggers = {
      lessonCancelled: flow.getDeviceTriggerCard('lesson_cancelled'),
      timetableChanged: flow.getDeviceTriggerCard('timetable_changed'),
      dayOff: flow.getDeviceTriggerCard('day_off'),
      newMark: flow.getDeviceTriggerCard('new_mark'),
      newMessage: flow.getDeviceTriggerCard('new_message'),
      newHomework: flow.getDeviceTriggerCard('new_homework'),
    };
    this.triggers.timetableChanged.registerRunListener(
      async (args, state) => args.type === 'any' || args.type === state.category,
    );

    flow.getConditionCard('has_school')
      .registerRunListener(async (args) => args.device.hasSchool(args.day));
    flow.getConditionCard('has_cancelled')
      .registerRunListener(async (args) => args.device.hasCancelled(args.day));
    flow.getConditionCard('at_school')
      .registerRunListener(async (args) => args.device.isAtSchoolNow());
    const hasSubject = flow.getConditionCard('has_subject');
    hasSubject.registerRunListener(async (args) => args.device.hasSubject(args.subject, args.day));
    hasSubject.registerArgumentAutocompleteListener('subject', async (query, args) => args.device.subjectAutocomplete(query));

    flow.getActionCard('refresh')
      .registerRunListener(async (args) => {
        await args.device.poll();
        return true;
      });
    flow.getActionCard('read_out')
      .registerRunListener(async (args) => args.device.readOut(args.what));
    flow.getActionCard('day_summary')
      .registerRunListener(async (args) => ({ summary: args.device.buildSummary(args.day) }));
  }

  /** Verifies credentials and returns everything a device needs to store. */
  async _login(data) {
    const url = String((data && data.url) || '').trim();
    const username = String((data && data.username) || '').trim();
    const password = String((data && data.password) || '');
    if (!url || !username || !password) throw new Error(this.homey.__('pair.missing'));

    let client;
    try {
      client = new BakalariClient({ baseUrl: url, username, password, log: (...a) => this.log(...a) });
      await client.loginWithPassword();
      const user = await client.getUser();
      return {
        client, user, username, password,
      };
    } catch (err) {
      this.error('Login failed:', err.code, err.message);
      throw new Error(this._errorMessage(err));
    }
  }

  _errorMessage(err) {
    switch (err.code) {
      case 'auth': return this.homey.__('error.auth');
      case 'url': return this.homey.__('error.url');
      case 'network': return this.homey.__('error.network');
      default: return err.message;
    }
  }

  async onPair(session) {
    let result = null;

    session.setHandler('login', async (data) => {
      result = await this._login(data);
      return true;
    });

    session.setHandler('list_devices', async () => {
      if (!result) throw new Error(this.homey.__('pair.not_logged_in'));
      const { client, user, username } = result;
      const fullName = String(user.FullName || '').split(',')[0].trim();
      const modules = Array.isArray(user.EnabledModules) ? user.EnabledModules.map((m) => m.Module) : [];
      return [{
        name: fullName || username,
        data: { id: String(user.UserUID || `${client.baseUrl}|${username}`) },
        store: {
          baseUrl: client.baseUrl,
          username,
          password: result.password,
          tokens: client.tokens,
          userType: user.UserType || '',
          modules,
        },
        settings: {
          school_url: client.baseUrl,
          username,
          school_name: String(user.SchoolOrganizationName || ''),
          class_name: String((user.Class && user.Class.Abbrev) || '').trim(),
        },
      }];
    });
  }

  async onRepair(session, device) {
    session.setHandler('login', async (data) => {
      const { client, username, password } = await this._login(data);
      await device.updateCredentials({
        baseUrl: client.baseUrl, username, password, tokens: client.tokens,
      });
      return true;
    });
  }

}

module.exports = StudentDriver;
