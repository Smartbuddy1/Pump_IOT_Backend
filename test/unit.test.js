const { test } = require('node:test');
const assert = require('node:assert/strict');
const { measurement, waterReading } = require('../utils/readings');
const { tenantRooms, publicMachine } = require('../utils/tenantEvents');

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
  assert.deepEqual(waterReading('0%'), {status:'Low',numeric:0});
  assert.deepEqual(waterReading(''), {status:null,numeric:null});
});
test('machine events carry tenant destinations and omit network passwords', () => {
  assert.deepEqual(tenantRooms(2,3), ['super_admin','ro_2','omc_3']);
  assert.deepEqual(tenantRooms(null,null), ['super_admin']);
  assert.deepEqual(publicMachine({id:5,wifi_name:'unit-test',wifi_password:'fixture'}),
    {id:5,wifi_name:'unit-test'});
});
