'use strict';

const test = require('node:test');
const assert = require('node:assert');
const pv = require('../lib/pv');

const HOUR = 3600 * 1000;
const T0 = Date.parse('2026-07-26T10:00:00Z');

test('parsePlanes accepts array or JSON string and drops invalid rows', () => {
  const arr = pv.parsePlanes('[{"name":"o","tilt":35,"azimuth":-90,"kwp":2.5},{"tilt":"x"}]');
  assert.equal(arr.length, 1);
  assert.equal(arr[0].azimuth, -90);
  assert.equal(pv.parsePlanes([{ tilt: 30, azimuth: 90, kwp: 3 }]).length, 1);
});

test('buildOpenMeteoUrl uses tilt/azimuth + UTC unixtime', () => {
  const url = pv.buildOpenMeteoUrl({ lat: 50.85, lon: 4.35, tilt: 35, azimuth: -90 });
  assert.ok(url.includes('global_tilted_irradiance'));
  assert.ok(url.includes('tilt=35'));
  assert.ok(url.includes('azimuth=-90'));
  assert.ok(url.includes('timeformat=unixtime'));
});

test('buildForecastSolarUrl path form + optional key', () => {
  assert.equal(
    pv.buildForecastSolarUrl({ lat: 50.85, lon: 4.35, tilt: 35, azimuth: 90, kwp: 2.5 }),
    'https://api.forecast.solar/estimate/50.85/4.35/35/90/2.5?time=utc'
  );
  assert.ok(pv.buildForecastSolarUrl({ lat: 1, lon: 2, tilt: 3, azimuth: 4, kwp: 5, apiKey: 'K' }).includes('/K/estimate/'));
});

test('parseOpenMeteo applies watts = kWp × GTI × efficiency', () => {
  const json = { hourly: { time: [T0 / 1000, T0 / 1000 + 3600], global_tilted_irradiance: [800, 0] } };
  const out = pv.parseOpenMeteo(json, { kwp: 5 }, { systemEfficiency: 0.9 });
  assert.equal(out.length, 2);
  assert.equal(out[0].ts, T0);
  assert.equal(out[0].watts, 5 * 800 * 0.9); // 3600 W
  assert.equal(out[1].watts, 0);
});

test('parseForecastSolar reads watt_hours_period (UTC ISO keys)', () => {
  const json = {
    result: {
      watt_hours_period: {
        '2026-07-26T10:00:00+00:00': 1200,
        '2026-07-26T11:00:00+00:00': 1500,
      },
    },
  };
  const out = pv.parseForecastSolar(json);
  assert.equal(out.length, 2);
  assert.equal(out[0].ts, T0);
  assert.equal(out[0].wh, 1200);
});

test('mergePlanes sums strings per hour', () => {
  const east = [{ ts: T0, watts: 1000, wh: 1000 }];
  const west = [{ ts: T0, watts: 400, wh: 400 }, { ts: T0 + HOUR, watts: 900, wh: 900 }];
  const merged = pv.mergePlanes([east, west]);
  assert.equal(merged.length, 2);
  assert.equal(merged[0].watts, 1400);
  assert.equal(merged[1].watts, 900);
});

test('enrich caps at inverter AC and sets value', () => {
  const buckets = pv.enrich([{ ts: T0, watts: 6000, wh: 6000 }], { inverterAcMax: 5000 });
  assert.equal(buckets[0].watts, 5000);
  assert.equal(buckets[0].value, 5000);
  assert.equal(typeof buckets[0].start, 'string');
});

test('currentBucket / upcoming / sumWh', () => {
  const buckets = pv.enrich(
    [0, 1, 2].map((i) => ({ ts: T0 + i * HOUR, watts: 1000 * (i + 1), wh: 1000 * (i + 1) })),
    {}
  );
  assert.equal(pv.currentBucket(buckets, T0 + 30 * 60000).ts, T0);
  assert.equal(pv.upcoming(buckets, T0, 2).length, 2);
  assert.equal(pv.sumWh(buckets), 6000);
});

test('sumWhRestOfToday only counts remaining buckets on the local day', () => {
  // T0 = 12:00 Brussels on 2026-07-26; make 3 hourly buckets from now.
  const buckets = pv.enrich(
    [0, 1, 2].map((i) => ({ ts: T0 + i * HOUR, watts: 1000, wh: 1000 })),
    {}
  );
  // a past bucket (yesterday) must be excluded
  buckets.unshift({ ts: T0 - 24 * HOUR, watts: 500, wh: 500, start: '', value: 500 });
  const rest = pv.sumWhRestOfToday(buckets, T0 + 30 * 60000);
  assert.equal(rest, 3000); // the 3 buckets today, not yesterday's 500
});

test('needFetch: empty -> fetch; fresh -> no; stale -> fetch', () => {
  assert.equal(pv.needFetch({ buckets: [] }, T0, {}).fetch, true);

  const fresh = { buckets: [{ ts: T0 + HOUR }], lastFetchAt: T0 - 60 * 1000 };
  assert.equal(pv.needFetch(fresh, T0, { refreshHours: 3 }).fetch, false);

  const stale = { buckets: [{ ts: T0 + HOUR }], lastFetchAt: T0 - 4 * HOUR };
  assert.equal(pv.needFetch(stale, T0, { refreshHours: 3 }).fetch, true);
});
