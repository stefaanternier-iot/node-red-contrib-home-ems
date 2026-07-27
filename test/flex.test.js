'use strict';

const test = require('node:test');
const assert = require('node:assert');
const flex = require('../lib/flex');

const ASSETS = [
  { name: 'ev', priority: 1, modulate: true, minAmps: 6, maxAmps: 16, voltage: 230, phases: 1, socDriven: true, socWish: 60, socMust: 40, capacityWh: 60000, targetSoc: 80 },
  { name: 'warmtepomp', priority: 2, steps: [{ label: 'boost', power: 1500 }] },
];
const cmd = (r, name) => r.commands.find((c) => c.name === name);

// one regulation step with sensible defaults
function reg(prev, inp) {
  return flex.regulate(prev || { setpoints: {} }, { connected: { ev: true }, socByName: { ev: 50 }, ...inp }, { assets: ASSETS });
}

// iterate to convergence; battery+grid = total PV surplus minus current load
function settle(opts, ticks = 40) {
  const cfg = { assets: opts.assets || ASSETS, ...(opts.cfg || {}) };
  let prev = { setpoints: {}, controllablePower: 0 };
  let r;
  for (let t = 0; t < ticks; t++) {
    const bg = opts.totalAvailable - (prev.controllablePower || 0);
    r = flex.regulate(prev, {
      batteryW: 0, gridW: bg, soc: opts.soc,
      socByName: opts.socByName || {}, connected: opts.connected || { ev: true },
    }, cfg);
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
  assert.equal(flex.batteryReserve(25, {}), 10000);
  assert.equal(flex.batteryReserve(50, {}), 4000);
  assert.equal(flex.batteryReserve(85, {}), 0);
});

test('socDriven asset is NOT connected unless told (safe default)', () => {
  const r = reg(null, { batteryW: 9000, gridW: 0, soc: 50, connected: {} }); // no connected info
  assert.equal(cmd(r, 'ev').on, false);
  assert.equal(cmd(r, 'ev').reason, 'not connected');
});

test('EV ramps gradually, one amp per step (paced)', () => {
  // on at 8A, moderate headroom (< fastStepHeadroom) -> +1A
  const r1 = reg({ setpoints: { ev: { on: true, amps: 8 } } }, { batteryW: 5000, gridW: 0, soc: 50 });
  assert.equal(cmd(r1, 'ev').amps, 9);
  assert.equal(r1.steppedUp, true);
  // high headroom -> +2A
  const r2 = reg({ setpoints: { ev: { on: true, amps: 8 } } }, { batteryW: 7500, gridW: 0, soc: 50 });
  assert.equal(cmd(r2, 'ev').amps, 10);
});

test('EV waits for the charger to catch up before stepping again', () => {
  // commanded 8A but the charger only reports 6A -> hold at 8A
  const r = reg({ setpoints: { ev: { on: true, amps: 8 } } }, { batteryW: 6000, gridW: 0, soc: 50, actual: { ev: 6 * 230 } });
  assert.equal(cmd(r, 'ev').amps, 8);
  assert.equal(r.steppedUp, false);
});

test('no ramp-up until fresh battery feedback (allowRampUp=false)', () => {
  const off = reg({ setpoints: {} }, { batteryW: 9000, gridW: 0, soc: 50, allowRampUp: false });
  assert.equal(cmd(off, 'ev').on, false); // cannot even start
  const held = reg({ setpoints: { ev: { on: true, amps: 8 } } }, { batteryW: 9000, gridW: 0, soc: 50, allowRampUp: false });
  assert.equal(cmd(held, 'ev').amps, 8); // holds, no step
  assert.equal(held.steppedUp, false);
});

test('priority: heat pump only after the EV reaches max', () => {
  // EV not yet at max -> only the EV steps, heat pump stays off
  const a = reg({ setpoints: { ev: { on: true, amps: 8 } } }, { batteryW: 9000, gridW: 0, soc: 50 });
  assert.ok(cmd(a, 'ev').amps > 8);
  assert.equal(cmd(a, 'warmtepomp').on, false);
  // EV at max -> heat pump turns on
  const b = reg({ setpoints: { ev: { on: true, amps: 16 } } }, { batteryW: 6000, gridW: 0, soc: 50 });
  assert.equal(cmd(b, 'ev').amps, 16);
  assert.equal(cmd(b, 'warmtepomp').on, true);
});

test('mid-band settles: EV takes surplus beyond the reservation, heat pump off', () => {
  const r = settle({ totalAvailable: 7000, soc: 50, socByName: { ev: 50 } });
  assert.ok(cmd(r, 'ev').amps >= 12 && cmd(r, 'ev').amps <= 14);
  assert.equal(cmd(r, 'warmtepomp').on, false);
});

test('big surplus settles: EV to max, then the heat pump', () => {
  const r = settle({ totalAvailable: 9500, soc: 50, socByName: { ev: 50 } });
  assert.equal(cmd(r, 'ev').amps, 16);
  assert.equal(cmd(r, 'warmtepomp').on, true);
});

test('SoC < socMinSteer: loads only run on surplus beyond battery charging', () => {
  assert.equal(cmd(settle({ totalAvailable: 8000, soc: 25, socByName: { ev: 50 } }), 'ev').on, false);
  assert.equal(cmd(settle({ totalAvailable: 13000, soc: 25, socByName: { ev: 50 } }), 'ev').on, true);
});

test('must EV (connected) is force-run and reports firm energy', () => {
  const r = reg({ setpoints: {} }, { batteryW: -1000, gridW: 0, soc: 25, socByName: { ev: 30 } });
  assert.equal(cmd(r, 'ev').on, true);
  assert.equal(cmd(r, 'ev').amps, 6);
  assert.equal(cmd(r, 'ev').reason, 'must');
  assert.equal(r.firmWh, 30000);
});

test('deficit sheds the lowest-priority load first (heat pump before EV)', () => {
  const r = reg(
    { setpoints: { ev: { on: true, amps: 10 }, warmtepomp: { on: true } } },
    { batteryW: -3000, gridW: -500, soc: 50 }
  );
  assert.equal(cmd(r, 'warmtepomp').on, false);
  assert.equal(cmd(r, 'ev').on, true);
  assert.equal(cmd(r, 'ev').amps, 10);
});

test('headroom excludes deliberate battery discharge (planner selling)', () => {
  const r = flex.regulate(
    { setpoints: {} },
    { batteryW: -2500, gridW: 4500, soc: 50, socByName: { ev: 50 }, connected: { ev: true } },
    { assets: ASSETS, chargeBand: 0 }
  );
  assert.equal(r.headroom, 2000);
  assert.equal(cmd(r, 'ev').on, true);
});
