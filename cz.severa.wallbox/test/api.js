'use strict';
// Stub https.request to check auth, token reuse, 401 retry, 429 and payloads
const assert = require('assert');
const https = require('https');
const { EventEmitter } = require('events');
const { PassThrough } = require('stream');
const zlib = require('zlib');
const log = [];
let script = [];
https.request = (opts, cb) => {
  const req = new EventEmitter();
  let body = '';
  req.write = (d) => { body += d; };
  req.destroy = () => {};
  req.end = () => {
    const step = script.shift();
    assert.ok(step, `unexpected request ${opts.method} ${opts.path}`);
    log.push({ method: opts.method, host: opts.host, path: opts.path, auth: opts.headers.Authorization, partner: opts.headers.Partner, ae: opts.headers['Accept-Encoding'], body });
    const res = new PassThrough();
    res.statusCode = step.status;
    res.headers = step.headers || {};
    let payload = Buffer.from(step.body ? (typeof step.body === 'string' ? step.body : JSON.stringify(step.body)) : '');
    if (res.headers['content-encoding'] === 'gzip') payload = zlib.gzipSync(payload);
    setImmediate(() => { cb(res); res.end(payload); });
  };
  return req;
};
const { WallboxApi, AuthError, RateLimitError } = require('../lib/wallbox-api');
const signin = (t) => ({ status: 200, body: { data: { attributes: { token: t, refresh_token: 'R', ttl: Date.now() + 3600e3, refresh_token_ttl: Date.now() + 86400e3 } } } });
(async () => {
  const api = new WallboxApi({ user: 'me@x.cz', pass: 'pw' });
  script = [signin('T1'), { status: 200, body: { status_id: 194 } }, { status: 200, body: { status_id: 194 } }];
  await api.getChargerStatus(42);
  await api.getChargerStatus(42);
  assert.strictEqual(log[0].path, '/users/signin');
  assert.strictEqual(log[0].auth, 'Basic ' + Buffer.from('me@x.cz:pw').toString('base64'));
  assert.strictEqual(log[0].partner, 'wallbox');
  assert.strictEqual(log[1].auth, 'Bearer T1');
  assert.strictEqual(log.length, 3, 'token reused, single sign-in');

  // 401 -> sign in again -> retry
  script = [{ status: 401 }, signin('T2'), { status: 200, body: {} }];
  await api.pauseCharging(42);
  assert.strictEqual(log[3].path, '/v3/chargers/42/remote-action');
  assert.strictEqual(log[3].body, '{"action":2}');
  assert.strictEqual(log[4].path, '/users/signin');
  assert.strictEqual(log[5].auth, 'Bearer T2');

  // expired token -> refresh token used
  api._tokenExp = Date.now() - 1;
  script = [signin('T3'), { status: 200, body: {} }];
  await api.setLocked(42, true);
  assert.strictEqual(log[6].path, '/users/refresh-token');
  assert.strictEqual(log[6].auth, 'Bearer R');
  assert.strictEqual(log[7].method, 'PUT');
  assert.strictEqual(log[7].path, '/v2/charger/42');
  assert.strictEqual(log[7].body, '{"locked":1}');

  // eco-smart + current payloads
  script = [{ status: 200, body: {} }, { status: 200, body: {} }];
  await api.setEcoSmart(42, 'full_solar');
  await api.setMaxChargingCurrent(42, 16);
  assert.strictEqual(log[8].path, '/v4/chargers/42/eco-smart');
  assert.deepStrictEqual(JSON.parse(log[8].body), { data: { attributes: { enabled: 1, mode: 1 }, type: 'eco_smart' } });
  assert.strictEqual(log[9].body, '{"maxChargingCurrent":16}');

  // 429
  script = [{ status: 429 }];
  await assert.rejects(() => api.getChargerStatus(42), RateLimitError);

  // bad credentials
  const bad = new WallboxApi({ user: 'me@x.cz', pass: 'wrong' });
  script = [{ status: 401 }];
  await assert.rejects(() => bad.login(), AuthError);

  // charger list
  script = [signin('T4'), { status: 200, body: { result: { groups: [{ chargers: [{ id: 1, name: 'Garáž' }] }, { chargers: [{ id: 2 }] }] } } }];
  const list = await new WallboxApi({ user: 'a', pass: 'b' }).getChargers();
  assert.deepStrictEqual(list, [{ id: 1, name: 'Garáž' }, { id: 2, name: 'Wallbox 2' }]);
  // gzip response is decoded, Accept-Encoding is sent
  log.length = 0;
  script = [{ status: 200, headers: { 'content-encoding': 'gzip' }, body: { data: { attributes: { token: 'G', ttl: Date.now() + 3600e3 } } } }];
  const gz = new WallboxApi({ user: 'a', pass: 'b' });
  await gz.login();
  assert.strictEqual(gz._token, 'G');
  assert.strictEqual(log[0].ae, 'gzip, deflate');

  // accented password: UTF-8 rejected -> Latin-1 variant accepted
  log.length = 0;
  const acc = new WallboxApi({ user: 'me@x.cz', pass: 'Heslo§é1' });
  script = [{ status: 401, body: { errors: [{ title: 'Invalid credentials' }] } }, signin('L1')];
  await acc.login();
  assert.strictEqual(log[0].auth, 'Basic ' + Buffer.from('me@x.cz:Heslo§é1', 'utf8').toString('base64'));
  assert.strictEqual(log[1].auth, 'Basic ' + Buffer.from('me@x.cz:Heslo§é1', 'latin1').toString('base64'));
  assert.strictEqual(acc._token, 'L1');

  // plain ASCII password: one attempt, error carries status + Wallbox message
  log.length = 0;
  script = [{ status: 403, body: { errors: [{ title: 'Forbidden', detail: 'Blocked by WAF' }] } }];
  const err = await new WallboxApi({ user: 'a@b.c', pass: 'plain' }).login().catch((e) => e);
  assert.ok(err instanceof AuthError);
  assert.strictEqual(err.status, 403);
  assert.strictEqual(err.detail, 'Blocked by WAF');
  assert.strictEqual(log.length, 1);

  // HTML error page -> readable text, not an AuthError
  script = [{ status: 500, body: '<html><body><h1>Internal error</h1></body></html>' }];
  const e500 = await new WallboxApi({ user: 'a@b.c', pass: 'plain' }).login().catch((e) => e);
  assert.ok(!(e500 instanceof AuthError));
  assert.match(e500.message, /HTTP 500.*Internal error/);

  console.log('api tests ok');
})().catch((e) => { console.error(e); process.exit(1); });
