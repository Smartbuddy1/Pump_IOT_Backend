const { test } = require('node:test');
const assert = require('node:assert/strict');
const { measurement, waterReading, parseTelemetryCsv } = require('../utils/readings');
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
