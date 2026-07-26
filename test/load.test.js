'use strict';

const test = require('node:test');
const assert = require('node:assert');
const load = require('../lib/load');

const HOUR = 3600 * 1000;
// 2026-07-27 is a Monday; 10:00Z = 12:00 Brussels (summer).
const MON_12 = Date.parse('2026-07-27T10:00:00Z');
// 2026-07-26 is a Sunday.
const SUN_12 = Date.parse('2026-07-26T10:00:00Z');

test('dayType / hourOf are Brussels-local', () => {
  assert.equal(load.dayType(MON_12), 'week');
  assert.equal(load.dayType(SUN_12), 'weekend');
  assert.equal(load.hourOf(MON_12), 12);
});

test('computeLoad via energy balance', () => {
  // pv 3000, export 1000, batt charge 500 -> load 1500
  assert.equal(load.computeLoad({ pv: 3000, grid_export: 1000, battery_charge: 500 }), 1500);
  // grid import 800 + battery discharge 200, no pv -> 1000
  assert.equal(load.computeLoad({ grid_import: 800, battery_discharge: 200 }), 1000);
  // direct load wins
  assert.equal(load.computeLoad({ load: 1234, pv: 9999 }), 1234);
  // never negative
  assert.equal(load.computeLoad({ grid_export: 5000 }), 0);
});

test('componentActive respects window, days and enabled', () => {
  const pool = { name: 'pool', power: 1800, startHour: 8, endHour: 20, days: 'all', kind: 'certain', enabled: true };
  assert.equal(load.componentActive(pool, MON_12), true); // 12h in 8–20
  assert.equal(load.componentActive({ ...pool, startHour: 20, endHour: 23 }, MON_12), false);
  assert.equal(load.componentActive({ ...pool, enabled: false }, MON_12), false);
  assert.equal(load.componentActive({ ...pool, days: 'weekend' }, MON_12), false);
});

test('sumActive splits certain vs opportunistic', () => {
  const comps = load.parseComponents([
    { name: 'pool', power: 1800, startHour: 0, endHour: 24, kind: 'certain' },
    { name: 'car', power: 3680, startHour: 0, endHour: 24, kind: 'opportunistic' },
  ]);
  assert.equal(load.sumActive(comps, MON_12, 'certain'), 1800);
  assert.equal(load.sumActive(comps, MON_12, 'opportunistic'), 3680);
  assert.equal(load.sumActive(comps, MON_12), 5480);
});

test('ingest learns residual baseload (certain load subtracted), folds on hour change', () => {
  const comps = load.parseComponents([{ name: 'pool', power: 1800, startHour: 0, endHour: 24, kind: 'certain' }]);
  const s = load.makeState();
  // measured 2500W with pool active -> residual 700W, several samples in hour 12
  load.ingest(s, 2500, MON_12, comps, {});
  load.ingest(s, 2500, MON_12 + 60000, comps, {});
  // next hour triggers the fold of hour 12
  const folded = load.ingest(s, 2500, MON_12 + HOUR, comps, {});
  assert.equal(folded, true);
  const b = s.profile.week[12];
  assert.equal(b.count, 1);
  assert.equal(Math.round(b.mean), 700);
});

test('forecast produces an ordered best <= expected <= worst band', () => {
  const comps = load.parseComponents([
    { name: 'pool', power: 1800, startHour: 0, endHour: 24, kind: 'certain' },
    { name: 'car', power: 3680, startHour: 0, endHour: 24, kind: 'opportunistic' },
  ]);
  const s = load.makeState();
  // seed a learned bucket for Monday 12h: mean 700, spread 100
  s.profile.week[12] = { mean: 700, spread: 100, count: 5 };
  const fc = load.forecast(s, comps, MON_12, { forecastHours: 1, bandK: 1.5 });
  const b = fc[0];
  assert.ok(b.best <= b.expected && b.expected <= b.worst);
  assert.equal(b.expected, 700 + 1800); // baseload + certain
  assert.equal(b.worst, Math.round(700 + 1.5 * 100 + 1800 + 3680)); // + spread + opportunistic
  assert.equal(b.value, b.expected);
  assert.deepEqual(b.components.sort(), ['car', 'pool']);
});

test('unlearned hours fall back to default baseload', () => {
  const s = load.makeState();
  const fc = load.forecast(s, [], MON_12, { forecastHours: 1, defaultBaseload: 300, defaultSpreadFrac: 0.4, bandK: 1.5 });
  assert.equal(fc[0].expected, 300);
  assert.equal(fc[0].learned, false);
  assert.equal(fc[0].best, Math.round(Math.max(0, 300 - 1.5 * 120)));
});
