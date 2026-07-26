'use strict';

const test = require('node:test');
const assert = require('node:assert');
const flex = require('../lib/flex');

test('parseSteps from string / array / single power, sorted ascending', () => {
  assert.deepEqual(flex.parseSteps('15A:3450, 7A:1600'), [
    { label: '7A', power: 1600 },
    { label: '15A', power: 3450 },
  ]);
  assert.deepEqual(flex.parseSteps('1600'), [{ label: '1600', power: 1600 }]);
  assert.deepEqual(flex.parseSteps(undefined, 1500), [{ label: '1500', power: 1500 }]);
});

const evAsset = (over = {}) =>
  flex.parseAssets([
    {
      name: 'ev',
      priority: 1,
      steps: [{ label: '7A', power: 1600 }, { label: '15A', power: 3450 }],
      socDriven: true,
      socWish: 60,
      socMust: 40,
      capacityWh: 60000,
      targetSoc: 80,
      hysteresis: 300,
      ...over,
    },
  ]);

test('picks the highest affordable step from surplus', () => {
  const a = evAsset();
  assert.equal(flex.dispatch(a, { surplus: 4000, soc: { ev: 50 } }).commands[0].step, '15A');
  assert.equal(flex.dispatch(a, { surplus: 2000, soc: { ev: 50 } }).commands[0].step, '7A');
  const none = flex.dispatch(a, { surplus: 500, soc: { ev: 50 } });
  assert.equal(none.commands[0].on, false);
});

test('SoC ≥ wish% → off; SoC < must% → force-run + firm energy', () => {
  const a = evAsset();
  assert.equal(flex.dispatch(a, { surplus: 9000, soc: { ev: 70 } }).commands[0].on, false);

  const must = flex.dispatch(a, { surplus: 0, soc: { ev: 30 } });
  assert.equal(must.commands[0].on, true);
  assert.equal(must.commands[0].step, '7A'); // forced lowest step, no surplus
  assert.equal(must.commands[0].reason, 'must');
  assert.equal(must.firmWh, 30000); // (80-30)% of 60000 Wh
  assert.equal(must.controllablePower, 1600);
});

test('must-charge steps up when surplus allows', () => {
  const r = flex.dispatch(evAsset(), { surplus: 5000, soc: { ev: 30 } });
  assert.equal(r.commands[0].step, '15A');
  assert.equal(r.remainingSurplus, 3150); // only the extra 1850W (7A→15A) came from surplus
});

test('priority: higher-priority asset takes surplus first', () => {
  const assets = flex.parseAssets([
    { name: 'ev', priority: 1, steps: '3450', socDriven: true, socWish: 60, socMust: 40 },
    { name: 'heatpump', priority: 2, steps: '1500' },
  ]);
  const r = flex.dispatch(assets, { surplus: 4000, soc: { ev: 50 } });
  const ev = r.commands.find((c) => c.name === 'ev');
  const hp = r.commands.find((c) => c.name === 'heatpump');
  assert.equal(ev.on, true); // 3450 from 4000
  assert.equal(hp.on, false); // only 550 left, needs 1500
  assert.equal(r.controllablePower, 3450);
});

test('hysteresis holds a level through a small surplus dip', () => {
  const assets = flex.parseAssets([{ name: 'hp', steps: '1500', hysteresis: 300 }]);
  // was on (last step 0), surplus dips to 1300 -> stays on thanks to 300W margin
  assert.equal(flex.dispatch(assets, { surplus: 1300, last: { hp: 0 } }).commands[0].on, true);
  // no memory of being on -> turns off
  assert.equal(flex.dispatch(assets, { surplus: 1300, last: { hp: -1 } }).commands[0].on, false);
});

test('disabled asset is never dispatched', () => {
  const r = flex.dispatch(evAsset(), { surplus: 9000, soc: { ev: 30 }, enabled: { ev: false } });
  assert.equal(r.commands[0].on, false);
  assert.equal(r.commands[0].reason, 'disabled');
});
