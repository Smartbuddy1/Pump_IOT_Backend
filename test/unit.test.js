const { test } = require('node:test');
const assert = require('node:assert/strict');
const { measurement, waterReading, parseTelemetryCsv } = require('../utils/readings');
const { tenantRooms, publicMachine } = require('../utils/tenantEvents');
const { smokeState } = require('../services/smokeAlerts');

test('smoke samples have exactly one level, including both threshold boundaries', () => {
  const machine = { smoke_limit_low: '100', smoke_limit_danger: '300' };
  for (const [value, expected] of [[99, null], [100, 'Low'], [299, 'Low'], [300, 'Danger'], [355, 'Danger'], [150, 'Low'], [0, null]]) {
    assert.equal(smokeState({ ...machine, live_smoke: value }).severity, expected);
  }
  assert.equal(smokeState({ ...machine, live_smoke: null }), null);
  assert.equal(smokeState({ ...machine, live_smoke: 'invalid' }), null);
});

test('push does not query devices or start delivery without explicit opt-in', t => {
  const db = require('../config/db');
  const { notifyOutlet } = require('../services/outletPush');
  const query = t.mock.method(db, 'query', async () => ({ rows: [] }));
  const previous = process.env.FCM_ENABLED;
  try {
    delete process.env.FCM_ENABLED;
    notifyOutlet(7, 'Danger');
    process.env.FCM_ENABLED = 'false';
    notifyOutlet(7, 'Danger');
    assert.equal(query.mock.callCount(), 0);
  } finally {
    if (previous === undefined) delete process.env.FCM_ENABLED;
    else process.env.FCM_ENABLED = previous;
  }
});

function pushRegistration(t, fid, expiresIn = '1h') {
  const previous = process.env.JWT_REFRESH_SECRET;
  process.env.JWT_REFRESH_SECRET = require('node:crypto').randomBytes(32).toString('hex');
  t.after(() => {
    if (previous === undefined) delete process.env.JWT_REFRESH_SECRET;
    else process.env.JWT_REFRESH_SECRET = previous;
  });
  const token = require('jsonwebtoken').sign({id: 19}, process.env.JWT_REFRESH_SECRET, {expiresIn});
  return {fid, user_id: 19, refresh_token: token, session_id: require('../utils/session').sessionId(token)};
}

test('push uses the active session and sends no customer or machine details', async t => {
  const db = require('../config/db');
  const { sessionId } = require('../utils/session');
  const { sendForMachine } = require('../services/outletPush');
  const sent = [];
  const current = pushRegistration(t, 'current');
  t.mock.method(db, 'query', async (_, args) => {
    assert.deepEqual(args, [7, true]);
    return { rows: [
      current,
      { ...current, user_id: 20, fid: 'wrong user' },
      { fid: 'stale', refresh_token: 'new', session_id: sessionId('old') },
    ] };
  });
  await sendForMachine(7, 'Danger', () => ({ send: async data => sent.push(data) }));
  assert.equal(sent.length, 1);
  assert.equal(sent[0].fid, 'current');
  assert.equal(sent[0].android.priority, 'high');
  assert.deepEqual(sent[0].data, { kind: 'outlet-alert' });
});

test('a session past its refresh expiry cannot receive push or retain its device registration', async t => {
  const db = require('../config/db');
  const { sendForMachine } = require('../services/outletPush');
  const expired = pushRegistration(t, 'expired', -5);
  const query = t.mock.method(db, 'query', async () => ({ rows: [expired] }));
  const transport = t.mock.fn();
  await sendForMachine(7, 'Danger', transport);
  assert.equal(transport.mock.callCount(), 0);
  assert.equal(query.mock.callCount(), 2);
  assert.deepEqual(query.mock.calls[1].arguments[1], [expired.fid, expired.session_id]);
});

test('an unregistered Firebase installation is removed only for its original session', async t => {
  const db = require('../config/db');
  const { sendForMachine } = require('../services/outletPush');
  const row = pushRegistration(t, 'retired-fid');
  const query = t.mock.method(db, 'query', async () => ({ rows: [row] }));
  await sendForMachine(7, 'Danger', () => ({ send: async () => {
    throw Object.assign(new Error('Installation retired'), { code: 'messaging/installation-id-not-registered' });
  } }));
  assert.equal(query.mock.callCount(), 2);
  const [sql, params] = query.mock.calls[1].arguments;
  assert.match(sql, /DELETE FROM outlet_push_devices WHERE fid=\$1 AND session_id=\$2/);
  assert.deepEqual(params, [row.fid, row.session_id]);
});

test('a retired device is removed only for the session that received the failure', async t => {
  const db = require('../config/db');
  const { sendForMachine } = require('../services/outletPush');
  const row = pushRegistration(t, 'retired');
  const query = t.mock.method(db, 'query', async () => ({ rows: [row] }));
  await sendForMachine(7, 'Low', () => ({ send: async () => {
    throw Object.assign(new Error('Device retired'), { code: 'messaging/registration-token-not-registered' });
  } }));
  assert.equal(query.mock.callCount(), 2);
  const [sql, params] = query.mock.calls[1].arguments;
  assert.match(sql, /DELETE FROM outlet_push_devices WHERE fid=\$1 AND session_id=\$2/);
  assert.deepEqual(params, [row.fid, row.session_id]);
});

test('missing, malformed and out-of-range sensor values remain unavailable', () => {
  for (const raw of [null, undefined, '', 'sensor error', '110°C']) {
    assert.equal(measurement(raw, -40, 100), null);
  }
  assert.equal(measurement('0°C', -40, 100), 0);
  assert.equal(measurement('-2.5°C', -40, 100), -2.5);
});
test('binary water states, percentage readings and absent samples stay distinct', () => {
  assert.deepEqual(waterReading(0), {status:'Low',numeric:10});
  assert.deepEqual(waterReading(1), {status:'Normal',numeric:85});
  assert.deepEqual(waterReading('1%'), {status:'Low',numeric:1});
  assert.deepEqual(waterReading('0%'), {status:'Low',numeric:0});
  assert.deepEqual(waterReading(''), {status:null,numeric:null});
});
test('machine events carry tenant destinations and omit network passwords', () => {
  assert.deepEqual(tenantRooms(2,3), ['super_admin','ro_2','omc_3']);
  assert.deepEqual(tenantRooms(null,null), ['super_admin']);
  assert.deepEqual(publicMachine({id:5,wifi_name:'unit-test',wifi_password:'fixture'}),
    {id:5,wifi_name:'unit-test'});
});

test('CSV hardware frames preserve humidity, gas readings and water flags with or without smoke', () => {
  const common = { rawTemp:'26', rawHum:'55%', rawOdour:'17', rawNh3:'2', rawH2s:'3' };
  for (const [suffix, rawWater, rawSmoke] of [
    ['', undefined, undefined], [',0', '0', undefined], [',112,1', '1', '112'], [',0,112', '0', '112']
  ]) {
    assert.deepEqual(parseTelemetryCsv(('26,55%,17,2,3' + suffix).split(',')), { ...common, rawWater, rawSmoke });
  }
});
test('legacy water before humidity is retained on old CSV formats', () => {
  for (const [csv, expected] of [
    ['26,80,55,17', ['80','55','17']],
    ['26,80%,55,17,2,3', ['80%','55','17','2','3']],
    ['26,low,55,17,2,0', ['low','55','17','2','0']],
    ['26,80%,55%,17,2,0,1', ['80%','55%','17','2','0','1']]
  ]) {
    const { rawWater, rawHum, rawOdour, rawNh3, rawH2s, rawSmoke } = parseTelemetryCsv(csv.split(','));
    assert.deepEqual([rawWater, rawHum, rawOdour, rawNh3, rawH2s, rawSmoke].filter(v => v != null), expected);
  }
});
