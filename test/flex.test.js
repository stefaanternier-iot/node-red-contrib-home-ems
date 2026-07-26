'use strict';

const test = require('node:test');
const assert = require('node:assert');
const flex = require('../lib/flex');

const ASSETS = [
  { name: 'ev', priority: 1, modulate: true, minAmps: 6, maxAmps: 16, voltage: 230, phases: 1, socDriven: true, socWish: 60, socMust: 40, capacityWh: 60000, targetSoc: 80 },
  { name: 'warmtepomp', priority: 2, steps: [{ label: 'boost', power: 1500 }] },
];
const cmd = (r, name) => r.commands.find((c) => c.name === name);

// Iterate the regulator with a simple physical model: battery+grid = the total
// PV surplus (before reserve) minus what the loads currently draw.
function settle(opts, ticks = 10) {
  const cfg = { assets: opts.assets || ASSETS, ...(opts.cfg || {}) };
  let prev = { setpoints: {}, controllablePower: 0 };
  let r;
  for (let t = 0; t < ticks; t++) {
    const bg = opts.totalAvailable - (prev.controllablePower || 0); // battery+grid
    r = flex.regulate(prev, { batteryW: 0, gridW: bg, soc: opts.soc, socByName: opts.socByName || {}, connected: opts.connected || {} }, cfg);
    prev = r;
  }
  return r;
}

test('parseSteps + parseAssets basics', () => {
  assert.deepEqual(flex.parseSteps('15A:3450, 7A:1600'), [
    { label: '7A', power: 1600 },
    { label: '15A', power: 3450 },
  ]);
  assert.equal(flex.parseAssets([{ name: 'x', steps: '1500' }])[0].steps[0].power, 1500);
});

test('batteryReserve follows the SoC policy', () => {
  assert.equal(flex.batteryReserve(25, {}), 10000); // < socMinSteer -> reserve full charging
  assert.equal(flex.batteryReserve(50, {}), 4000); // normal band
  assert.equal(flex.batteryReserve(85, {}), 0); // >= socHigh -> no reservation
});

test('mid-band: EV takes surplus beyond the charge reservation', () => {
  const r = settle({ totalAvailable: 7000, soc: 50, socByName: { ev: 50 } });
  // 7000 − 4000 reserve ≈ 3000 → ~13A on the EV, heat pump off
  assert.equal(cmd(r, 'ev').on, true);
  assert.ok(cmd(r, 'ev').amps >= 12 && cmd(r, 'ev').amps <= 14);
  assert.equal(cmd(r, 'warmtepomp').on, false);
});

test('big surplus: EV to max, then the heat pump (priority order)', () => {
  const r = settle({ totalAvailable: 9500, soc: 50, socByName: { ev: 50 } });
  assert.equal(cmd(r, 'ev').amps, 16);
  assert.equal(cmd(r, 'warmtepomp').on, true);
});

test('SoC < socMinSteer: loads only run on surplus beyond battery charging', () => {
  // reserve = 10000; 8000 total → no loads
  assert.equal(cmd(settle({ totalAvailable: 8000, soc: 25, socByName: { ev: 50 } }), 'ev').on, false);
  // 13000 total → 3000 beyond the 10 kW charge → EV runs
  assert.equal(cmd(settle({ totalAvailable: 13000, soc: 25, socByName: { ev: 50 } }), 'ev').on, true);
});

test('must EV (connected) is force-run even in deficit, and reports firm energy', () => {
  const r = flex.regulate(
    { setpoints: {} },
    { batteryW: -1000, gridW: 0, soc: 25, socByName: { ev: 30 }, connected: { ev: true } },
    { assets: ASSETS }
  );
  assert.equal(cmd(r, 'ev').on, true);
  assert.equal(cmd(r, 'ev').amps, 6); // forced minimum
  assert.equal(cmd(r, 'ev').reason, 'must');
  assert.equal(r.firmWh, 30000); // (80-30)% of 60000 Wh
});

test('a not-connected EV is off and never firm', () => {
  const r = flex.regulate(
    { setpoints: {} },
    { batteryW: 5000, gridW: 5000, soc: 50, socByName: { ev: 30 }, connected: { ev: false } },
    { assets: ASSETS }
  );
  assert.equal(cmd(r, 'ev').on, false);
  assert.equal(cmd(r, 'ev').reason, 'not connected');
  assert.equal(r.firmWh, 0);
});

test('deficit sheds the lowest-priority load first (heat pump before EV)', () => {
  const r = flex.regulate(
    { setpoints: { ev: { on: true, amps: 10 }, warmtepomp: { on: true } } },
    { batteryW: -3000, gridW: -500, soc: 50, socByName: { ev: 50 } },
    { assets: ASSETS }
  );
  assert.equal(cmd(r, 'warmtepomp').on, false); // shed first
  assert.equal(cmd(r, 'ev').on, true); // EV untouched this tick
  assert.equal(cmd(r, 'ev').amps, 10);
});

test('headroom excludes deliberate battery discharge (planner selling)', () => {
  // PV 3000, house 1000, planner discharging 2500 to sell.
  // batteryW = -2500, gridW = 4500 → headroom(no reserve) = 2000 (real PV surplus).
  const r = flex.regulate(
    { setpoints: {} },
    { batteryW: -2500, gridW: 4500, soc: 50, socByName: { ev: 50 } },
    { assets: ASSETS, socHigh: 80, socMinSteer: 30, chargeBand: 0 } // chargeBand 0 → surplus goes to loads
  );
  assert.equal(r.headroom, 2000);
  assert.equal(cmd(r, 'ev').on, true); // runs on the 2000W PV surplus, not the sale
});
