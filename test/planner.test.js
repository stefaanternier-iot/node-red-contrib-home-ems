'use strict';

const test = require('node:test');
const assert = require('node:assert');
const planner = require('../lib/planner');

const HOUR = 3600 * 1000;

// Build an hourly forecast starting at `start` from a list of values.
function forecast(start, values) {
  return values.map((v, i) => ({ start: start + i * HOUR, value: v }));
}

test('normalizePrices tolerates common field names and sorts', () => {
  const raw = [
    { startsAt: '2026-01-01T02:00:00Z', total: 0.2 },
    { startsAt: '2026-01-01T01:00:00Z', total: 0.1 },
  ];
  const out = planner.normalizePrices(raw, 'start', 'value');
  assert.equal(out.length, 2);
  assert.ok(out[0].start < out[1].start);
  assert.equal(out[0].value, 0.1);
});

test('no soc -> safe self_use default', () => {
  const r = planner.decide({ soc: null, prices: [], latch: false }, {}, 0);
  assert.equal(r.mode, 'self_use');
});

test('below minSoc forces self_use and sets latch', () => {
  const r = planner.decide({ soc: 15, prices: [], latch: false }, { minSoc: 20 }, 0);
  assert.equal(r.mode, 'self_use');
  assert.equal(r.latch, true);
});

test('hysteresis: stays in self_use until resumeSoc reached', () => {
  const cfg = { minSoc: 20, resumeSoc: 40, enableThreshold: false, enableRank: false };
  // still recovering at 30%
  const r1 = planner.decide({ soc: 30, prices: [], latch: true }, cfg, 0);
  assert.equal(r1.mode, 'self_use');
  assert.equal(r1.latch, true);
  // recovered at 45%
  const r2 = planner.decide({ soc: 45, prices: [], latch: true }, cfg, 0);
  assert.equal(r2.latch, false);
});

test('threshold OR rank: injects during a top-N hour', () => {
  const now = 0;
  const prices = forecast(now, [0.1, 0.5, 0.2, 0.05]); // current hour is 0.1
  const cfg = {
    minSoc: 20,
    enableThreshold: false,
    enableRank: true,
    rankMode: 'topN',
    topNHours: 1, // only the single most expensive hour (0.5) qualifies
    forecastWindow: 24,
    combine: 'or',
  };
  // current hour 0.1 is NOT the top-1 -> self_use
  const r1 = planner.decide({ soc: 80, prices, latch: false }, cfg, now);
  assert.equal(r1.mode, 'self_use');

  // move now to the 0.5 hour -> passive
  const r2 = planner.decide({ soc: 80, prices, latch: false }, cfg, now + HOUR);
  assert.equal(r2.mode, 'passive');
  assert.ok(r2.setpoint < 0);
});

test('AND combine requires both threshold and rank', () => {
  const now = 0;
  const prices = forecast(now, [0.4, 0.5, 0.1]);
  const cfg = {
    minSoc: 20,
    enableThreshold: true,
    priceThreshold: 0.45,
    enableRank: true,
    rankMode: 'topN',
    topNHours: 2,
    combine: 'and',
  };
  // hour 0 = 0.4: rank ok (top2) but below threshold 0.45 -> self_use
  const r0 = planner.decide({ soc: 80, prices, latch: false }, cfg, now);
  assert.equal(r0.mode, 'self_use');
  // hour 1 = 0.5: rank ok AND >= threshold -> passive
  const r1 = planner.decide({ soc: 80, prices, latch: false }, cfg, now + HOUR);
  assert.equal(r1.mode, 'passive');
});

test('percentile mode', () => {
  const now = 0;
  const prices = forecast(now, [0.1, 0.2, 0.3, 0.4]);
  const cfg = {
    minSoc: 20,
    enableThreshold: false,
    enableRank: true,
    rankMode: 'percentile',
    percentile: 75,
    combine: 'or',
  };
  // top quartile is 0.4 (hour 3)
  assert.equal(planner.decide({ soc: 80, prices, latch: false }, cfg, now).mode, 'self_use');
  assert.equal(
    planner.decide({ soc: 80, prices, latch: false }, cfg, now + 3 * HOUR).mode,
    'passive'
  );
});

test('no strategy enabled -> never injects', () => {
  const prices = forecast(0, [1, 2, 3]);
  const cfg = { minSoc: 20, enableThreshold: false, enableRank: false };
  assert.equal(planner.decide({ soc: 90, prices, latch: false }, cfg, HOUR).mode, 'self_use');
});

test('computeReserve sums the expected deficit over the horizon', () => {
  const now = 0;
  // hour 0: prod 2000, load 500 -> +1500 surplus
  // hour 1: prod 0,    load 800 -> -800 deficit
  // hour 2: prod 0,    load 1200 -> -1200 deficit
  const production = [
    { ts: 0, value: 2000 },
    { ts: HOUR, value: 0 },
    { ts: 2 * HOUR, value: 0 },
  ];
  const load = [
    { ts: 0, expected: 500 },
    { ts: HOUR, expected: 800 },
    { ts: 2 * HOUR, expected: 1200 },
  ];
  const r = planner.computeReserve(production, load, now, 3, 'expected');
  assert.equal(r.deficitWh, 2000);
  assert.equal(r.surplusWh, 1500);
});

test('external reserve (firm flex demand) raises the injection floor', () => {
  const prices = forecast(0, [0.5, 0.4]); // hour 0 is top price -> priceOK
  const cfg = {
    minSoc: 20, enableThreshold: false, enableRank: true, rankMode: 'topN', topNHours: 1, combine: 'or',
    useNetForecast: true, batteryCapacityWh: 10000, netHorizonHours: 2,
  };
  // no production/load forecast, but the flex-controller reports 3000 Wh firm
  // demand (a critically-low EV) -> reserve 30% -> floor 50%
  const state = { soc: 40, prices, latch: false, externalReserveWh: 3000 };
  const r = planner.decide(state, cfg, 0);
  assert.equal(r.net.reserveWh, 3000);
  assert.equal(r.net.injectFloor, 50);
  assert.equal(r.mode, 'self_use'); // soc 40% < floor 50% -> hold for the car

  const r2 = planner.decide({ ...state, soc: 60 }, cfg, 0);
  assert.equal(r2.mode, 'passive'); // above floor -> may inject
});

test('net reserve blocks injection when a deficit is coming, allows it otherwise', () => {
  const prices = forecast(0, [0.5, 0.4, 0.3]); // hour 0 is the top price -> priceOK
  const cfg = {
    minSoc: 20,
    enableThreshold: false,
    enableRank: true,
    rankMode: 'topN',
    topNHours: 1,
    combine: 'or',
    useNetForecast: true,
    batteryCapacityWh: 10000,
    netHorizonHours: 3,
  };
  // 5000 Wh deficit over the horizon -> reserve 50% -> injectFloor 70%
  const production = [{ ts: 0, value: 0 }, { ts: HOUR, value: 0 }, { ts: 2 * HOUR, value: 0 }];
  const load = [
    { ts: 0, expected: 2000 },
    { ts: HOUR, expected: 1500 },
    { ts: 2 * HOUR, expected: 1500 },
  ];
  const state = { soc: 60, prices, production, load, latch: false };

  // soc 60% < injectFloor 70% -> reserve, stay self_use
  const r1 = planner.decide(state, cfg, 0);
  assert.equal(r1.mode, 'self_use');
  assert.equal(r1.net.injectFloor, 70);

  // soc 80% >= floor -> inject
  const r2 = planner.decide({ ...state, soc: 80 }, cfg, 0);
  assert.equal(r2.mode, 'passive');

  // big surplus instead -> floor stays at minSoc, injects at 60%
  const surplusProd = [{ ts: 0, value: 5000 }, { ts: HOUR, value: 5000 }, { ts: 2 * HOUR, value: 5000 }];
  const r3 = planner.decide({ ...state, soc: 60, production: surplusProd }, cfg, 0);
  assert.equal(r3.net.injectFloor, 20);
  assert.equal(r3.mode, 'passive');
});
