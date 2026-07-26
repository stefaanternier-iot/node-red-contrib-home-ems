'use strict';

const test = require('node:test');
const assert = require('node:assert');
const entsoe = require('../lib/entsoe');

const HOUR = 3600 * 1000;
// Fixed reference instants (July -> Brussels = UTC+2).
const T_12H_BXL = Date.parse('2026-07-26T10:00:00Z'); // 12:00 Brussels
const T_14H_BXL = Date.parse('2026-07-26T12:00:00Z'); // 14:00 Brussels

test('localHour / dateKey are Brussels-local', () => {
  assert.equal(entsoe.localHour(T_12H_BXL), 12);
  assert.equal(entsoe.localHour(T_14H_BXL), 14);
  assert.equal(entsoe.dateKey(T_12H_BXL), '2026-07-26');
});

test('periodBounds & buildRequestUrl', () => {
  const { periodStart, periodEnd } = entsoe.periodBounds(T_12H_BXL);
  assert.equal(periodStart.length, 12);
  assert.match(periodStart, /^2026072600\d{2}$/);
  const url = entsoe.buildRequestUrl({
    token: 'abc',
    inDomain: '10YBE----------2',
    periodStart,
    periodEnd,
  });
  assert.ok(url.includes('securityToken=abc'));
  assert.ok(url.includes('documentType=A44'));
  assert.ok(url.includes('in_Domain=10YBE----------2'));
});

test('parsePublication merges points, handles comma decimals', () => {
  const doc = {
    TimeSeries: {
      Period: {
        timeInterval: { start: '2026-07-26T22:00Z', end: '2026-07-27T00:00Z' },
        resolution: 'PT60M',
        Point: [
          { position: '1', 'price.amount': '100.0' },
          { position: '2', 'price.amount': '90,5' },
        ],
      },
    },
  };
  const { hourly } = entsoe.parsePublication(doc);
  assert.equal(hourly.length, 2);
  assert.equal(hourly[0].belpex_eur_mwh, 100);
  assert.equal(hourly[1].belpex_eur_mwh, 90.5);
});

test('parsePublication aggregates sub-hourly to hourly average', () => {
  const doc = {
    TimeSeries: {
      Period: {
        timeInterval: { start: '2026-07-26T22:00Z' },
        resolution: 'PT15M',
        Point: [
          { position: '1', 'price.amount': '100' },
          { position: '2', 'price.amount': '200' },
          { position: '3', 'price.amount': '300' },
          { position: '4', 'price.amount': '400' },
        ],
      },
    },
  };
  const { hourly } = entsoe.parsePublication(doc);
  assert.equal(hourly.length, 1);
  assert.equal(hourly[0].belpex_eur_mwh, 250); // avg of the 4 quarters
});

test('costModel neutral defaults = raw market price (c€/kWh)', () => {
  const cm = entsoe.costModel(100, {}, false);
  assert.equal(cm.belpex_cent_kwh, 10);
  assert.equal(cm.energy_cent_kwh, 10); // (0.1*100+0)*1
  assert.equal(cm.net_cent_kwh, 0);
  assert.equal(cm.taxes_cent_kwh, 0);
  assert.equal(cm.afname_cent_kwh, 10);
  assert.equal(cm.injectie_cent_kwh, 10); // 0.1*100
});

test('costModel with the Belgian (Fluvius/Eneco) preset', () => {
  const be = {
    energyFactor: 0.102, energyAdder: 1, energyMultiplier: 1.06,
    netNormal: 6.8, netNight: 5.63, taxes: 6.7571,
    injectionFactor: 0.1, injectionAdder: -1.188,
  };
  const cm = entsoe.costModel(100, be, false);
  assert.equal(cm.energy_cent_kwh, 11.872); // (0.102*100+1)*1.06
  assert.equal(cm.afname_cent_kwh, 25.4291); // 11.872 + 6.8 + 6.7571
  assert.equal(cm.injectie_cent_kwh, 8.812); // 0.1*100 - 1.188
});

test('night net tariff applies within the window', () => {
  assert.equal(entsoe.inNightWindow(23, 22, 7), true);
  assert.equal(entsoe.inNightWindow(6, 22, 7), true);
  assert.equal(entsoe.inNightWindow(12, 22, 7), false);
  const day = entsoe.costModel(100, { netNormal: 6.8, netNight: 5.63 }, false);
  const night = entsoe.costModel(100, { netNormal: 6.8, netNight: 5.63 }, true);
  assert.equal(day.net_cent_kwh, 6.8);
  assert.equal(night.net_cent_kwh, 5.63);
});

test('enrich sets value from forecastPriceField', () => {
  const hourly = [{ ts: T_12H_BXL, belpex_eur_mwh: 100 }];
  const inj = entsoe.enrich(hourly, {})[0];
  assert.equal(inj.value, inj.injectie_cent_kwh);
  const afn = entsoe.enrich(hourly, { forecastPriceField: 'afname_cent_kwh' })[0];
  assert.equal(afn.value, afn.afname_cent_kwh);
  assert.equal(typeof inj.start, 'string'); // ISO
});

test('needFetch: minimises API calls', () => {
  const today = entsoe.dateKey(T_12H_BXL);
  const withToday = { pricesByDate: { [today]: [{ ts: T_12H_BXL, belpex_eur_mwh: 50 }] }, lastFetchAt: 0 };

  // nothing cached -> fetch
  assert.equal(entsoe.needFetch({ pricesByDate: {} }, T_12H_BXL, {}).fetch, true);

  // today cached, before cutoff -> no fetch
  assert.equal(entsoe.needFetch(withToday, T_12H_BXL, {}).fetch, false);

  // after cutoff, tomorrow missing, no recent attempt -> fetch
  assert.equal(entsoe.needFetch(withToday, T_14H_BXL, {}).fetch, true);

  // after cutoff but a fetch just happened -> backoff, no fetch
  const recent = { ...withToday, lastFetchAt: T_14H_BXL - 60 * 1000 };
  assert.equal(entsoe.needFetch(recent, T_14H_BXL, {}).fetch, false);
});

test('currentBucket & upcoming', () => {
  const buckets = entsoe.enrich(
    [0, 1, 2, 3].map((i) => ({ ts: T_12H_BXL + i * HOUR, belpex_eur_mwh: 10 * i })),
    {}
  );
  const cur = entsoe.currentBucket(buckets, T_12H_BXL + 30 * 60 * 1000); // mid first hour
  assert.equal(cur.ts, T_12H_BXL);
  const fore = entsoe.upcoming(buckets, T_12H_BXL + 30 * 60 * 1000, 2);
  assert.equal(fore.length, 2);
  assert.equal(fore[0].ts, T_12H_BXL);
});
