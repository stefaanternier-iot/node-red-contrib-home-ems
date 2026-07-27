'use strict';

const test = require('node:test');
const assert = require('node:assert');
const status = require('../lib/status');

test('PV status composes current + forecast', () => {
  const s = status.render({
    'pv/current': { watts: 1843, wh_rest_today: 4219 },
    production: [{ value: 1843, wh: 1843 }, { value: 3267, wh: 3267 }],
  });
  assert.match(s.text, /^PV/);
  assert.match(s.text, /nu 1843W/);
  assert.match(s.text, /rest vandaag 4\.2kWh/);
  assert.match(s.text, /piek 3\.3kW/);
});

test('price status shows afname / injectie + 48h range', () => {
  const s = status.render({
    'price/current': { afname_cent_kwh: 21.64, injectie_cent_kwh: 5.31 },
    prices: [{ value: 3 }, { value: 12 }, { value: 8 }],
  });
  assert.match(s.text, /afn 21\.64/);
  assert.match(s.text, /inj 5\.31/);
  assert.match(s.text, /3\.0–12\.0/);
});

test('price status can focus on one field with its own 48h min/max', () => {
  const byTopic = {
    'price/current': { afname_cent_kwh: 21.64, injectie_cent_kwh: 5.31 },
    prices: [
      { afname_cent_kwh: 18, injectie_cent_kwh: 3 },
      { afname_cent_kwh: 30, injectie_cent_kwh: 12 },
    ],
  };
  const af = status.render(byTopic, { priceField: 'afname' });
  assert.match(af.text, /^afname c€\/kWh · nu 21\.64 · 48u 18\.0–30\.0/);
  const inj = status.render(byTopic, { priceField: 'injectie' });
  assert.match(inj.text, /^injectie c€\/kWh · nu 5\.31 · 48u 3\.0–12\.0/);
});

test('load status shows intrinsic + flex + peak', () => {
  const s = status.render({
    'load/current': { load: 5000, intrinsic_load: 1550, controllable_power: 3450 },
    load: [{ worst: 5960 }, { worst: 4160 }],
  });
  assert.match(s.text, /nu 5000W/);
  assert.match(s.text, /intr 1550W/);
  assert.match(s.text, /flex 3450W/);
});

test('loadBlocks groups the forecast into clock-aligned 6h blocks', () => {
  const base = Date.parse('2026-07-26T22:00:00Z'); // 00:00 Brussels (summer)
  const fc = Array.from({ length: 12 }, (_, i) => ({ ts: base + i * 3600000, expected: 1000 }));
  const blocks = status.loadBlocks(fc, 6);
  assert.equal(blocks.length, 2);
  assert.equal(blocks[0].startHour, 0);
  assert.equal(blocks[0].kWh, 6);
  assert.equal(blocks[1].startHour, 6);
});

test('sparkline maps values to bars', () => {
  const s = status.sparkline([1, 2, 3, 4]);
  assert.equal(s.length, 4);
  assert.equal(s[3], '█');
  assert.equal(status.sparkline([]), '');
});

test('load view: blocks + sparkline', () => {
  const base = Date.parse('2026-07-26T22:00:00Z');
  const fc = Array.from({ length: 12 }, (_, i) => ({ ts: base + i * 3600000, expected: 1000 }));
  const byTopic = { 'load/current': { load: 1240 }, load: fc };
  assert.match(status.render(byTopic, { loadView: 'blocks' }).text, /per 6u 0u:6\.0 6u:6\.0/);
  assert.match(status.render(byTopic, { loadView: 'sparkline' }).text, /verbruik [▁-█]/u);
});

test('planner status shows reserve energy when present', () => {
  const s = status.render({ 'battery-mode': { mode: 'self_use', soc: 99, net: { injectFloor: 79, reserveWh: 12300 } } });
  assert.match(s.text, /floor 79% \(reserve 12\.3kWh\)/);
});

test('flex status shows headroom + active assets + firm', () => {
  const s = status.render({
    'flex/state': { headroom: 2820, firm_wh: 30000 },
    'flex/commands': [{ name: 'ev', on: true, step: '16A' }, { name: 'warmtepomp', on: false }],
  });
  assert.match(s.text, /headroom 2820W/);
  assert.match(s.text, /ev:16A/);
  assert.match(s.text, /firm 30\.0kWh/);
  assert.equal(s.fill, 'blue');
});

test('planner status reflects mode + floor', () => {
  assert.match(status.render({ 'battery-mode': { mode: 'self_use', soc: 60, net: { injectFloor: 70 } } }).text, /self_use · soc 60% floor 70%/);
  const p = status.render({ 'battery-mode': { mode: 'passive', setpoint: -2500, soc: 80, net: { injectFloor: 20 } } });
  assert.match(p.text, /PASSIVE inject 2500W/);
  assert.equal(p.fill, 'yellow');
});

test('no data yet -> waiting', () => {
  assert.match(status.render({}).text, /wachten/);
});
