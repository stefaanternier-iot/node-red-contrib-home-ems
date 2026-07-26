'use strict';

/**
 * Pure PV production-forecast logic for two providers:
 *
 *  - 'open-meteo'     : free, no key. Fetches global tilted irradiance (GTI,
 *                       W/m²) per plane and converts to power with a simple
 *                       model:  watts = kWp × GTI × systemEfficiency,
 *                       optionally capped at the inverter AC max.
 *  - 'forecast-solar' : PV-specific, returns AC watts / watt-hours directly;
 *                       the model coefficients are ignored (only the optional
 *                       inverter cap is applied).
 *
 * Azimuth convention (verified against both APIs): 0 = south, -90 = east,
 * +90 = west, ±180 = north. Both providers use the same convention, so the
 * node's per-plane azimuth is passed through unchanged.
 *
 * Like lib/planner.js and lib/entsoe.js this module has no Node-RED dependency.
 */

const DEFAULT_CONFIG = {
  provider: 'open-meteo',
  latitude: 50.85,
  longitude: 4.35,
  // one entry per string / roof plane
  planes: [
    { name: 'oost', tilt: 35, azimuth: -90, kwp: 2.5 },
    { name: 'west', tilt: 35, azimuth: 90, kwp: 2.5 },
  ],
  systemEfficiency: 0.9, // open-meteo model only
  inverterAcMax: 0, // W, 0 = no cap (applied to the summed total)
  refreshHours: 3, // re-fetch the forecast at most this often
  retryMinutes: 15, // back-off between failed attempts
  forecastDays: 3, // days requested (covers 48h from now)
  forecastHours: 48, // how many upcoming hours to emit
};

// ---------------------------------------------------------------------------
function round0(x) {
  return Math.round(Number(x) || 0);
}
function num(x) {
  if (x === undefined || x === null) return NaN;
  return Number(String(x).replace(',', '.'));
}

/** Accept planes as an array or a JSON string. */
function parsePlanes(planes) {
  let arr = planes;
  if (typeof planes === 'string') {
    try {
      arr = JSON.parse(planes);
    } catch (e) {
      arr = [];
    }
  }
  if (!Array.isArray(arr)) return [];
  return arr
    .map((p) => ({
      name: p.name || '',
      tilt: num(p.tilt),
      azimuth: num(p.azimuth),
      kwp: num(p.kwp),
    }))
    .filter((p) => Number.isFinite(p.tilt) && Number.isFinite(p.azimuth) && Number.isFinite(p.kwp));
}

// ---------------------------------------------------------------------------
// request URLs
// ---------------------------------------------------------------------------
function buildOpenMeteoUrl(o) {
  const days = o.forecastDays || DEFAULT_CONFIG.forecastDays;
  return (
    'https://api.open-meteo.com/v1/forecast' +
    '?latitude=' + o.lat +
    '&longitude=' + o.lon +
    '&hourly=global_tilted_irradiance' +
    '&tilt=' + o.tilt +
    '&azimuth=' + o.azimuth +
    '&forecast_days=' + days +
    '&timezone=UTC&timeformat=unixtime'
  );
}

function buildForecastSolarUrl(o) {
  const base = 'https://api.forecast.solar';
  const keyPart = o.apiKey ? '/' + encodeURIComponent(o.apiKey) : '';
  return (
    base + keyPart + '/estimate/' + o.lat + '/' + o.lon + '/' + o.tilt + '/' + o.azimuth + '/' + o.kwp + '?time=utc'
  );
}

// ---------------------------------------------------------------------------
// parse provider responses into per-plane hourly [{ts, watts, wh}]
// ---------------------------------------------------------------------------
function parseOpenMeteo(json, plane, cfg) {
  const c = { ...DEFAULT_CONFIG, ...cfg };
  const h = json && json.hourly;
  if (!h || !Array.isArray(h.time)) return [];
  const g = h.global_tilted_irradiance || [];
  const out = [];
  for (let i = 0; i < h.time.length; i++) {
    const ts = Number(h.time[i]) * 1000;
    const gti = Number(g[i]) || 0;
    const watts = plane.kwp * gti * c.systemEfficiency; // kWp × W/m² × eff = W
    out.push({ ts, watts, wh: watts });
  }
  return out;
}

function parseForecastSolar(json) {
  const result = json && json.result;
  if (!result) return [];
  // Prefer energy per period (Wh); fall back to instantaneous watts.
  const src = result.watt_hours_period || result.watts;
  if (!src) return [];
  const out = [];
  for (const [k, v] of Object.entries(src)) {
    const ts = Date.parse(k);
    const val = Number(v) || 0;
    if (!Number.isFinite(ts)) continue;
    out.push({ ts, watts: val, wh: val });
  }
  return out;
}

// ---------------------------------------------------------------------------
// combine + enrich
// ---------------------------------------------------------------------------
/** Sum per-plane arrays into one hourly total. */
function mergePlanes(planeArrays) {
  const byHour = new Map(); // hourStartMs -> {watts, wh}
  for (const arr of planeArrays) {
    for (const b of arr || []) {
      const hour = b.ts - (b.ts % 3600000);
      const cur = byHour.get(hour) || { watts: 0, wh: 0 };
      cur.watts += b.watts || 0;
      cur.wh += b.wh != null ? b.wh : b.watts || 0;
      byHour.set(hour, cur);
    }
  }
  return Array.from(byHour.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([ts, v]) => ({ ts, watts: v.watts, wh: v.wh }));
}

/** Apply the inverter cap and add ISO start + `value` alias. */
function enrich(buckets, cfg) {
  const c = { ...DEFAULT_CONFIG, ...cfg };
  const cap = c.inverterAcMax > 0 ? c.inverterAcMax : Infinity;
  return buckets.map((b) => {
    const watts = round0(Math.min(b.watts, cap));
    const wh = round0(Math.min(b.wh, cap)); // hourly buckets: Wh ≈ avg W
    return { ts: b.ts, start: new Date(b.ts).toISOString(), watts, wh, value: watts };
  });
}

function currentBucket(buckets, nowMs) {
  let found = null;
  for (const b of buckets) {
    if (b.ts <= nowMs) found = b;
    else break;
  }
  return found;
}

function upcoming(buckets, nowMs, hours) {
  const cur = currentBucket(buckets, nowMs);
  const fromTs = cur ? cur.ts : nowMs - (nowMs % 3600000);
  return buckets.filter((b) => b.ts >= fromTs).slice(0, hours);
}

/** Total forecast energy (Wh) over the given buckets. */
function sumWh(buckets) {
  return round0(buckets.reduce((s, b) => s + (b.wh || 0), 0));
}

/** Remaining energy (Wh) for the rest of the local day at nowMs. */
function sumWhRestOfToday(buckets, nowMs, tz) {
  const today = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz || 'Europe/Brussels',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(nowMs));
  const key = (ms) =>
    new Intl.DateTimeFormat('en-CA', {
      timeZone: tz || 'Europe/Brussels',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date(ms));
  return round0(
    buckets
      .filter((b) => b.ts + 3600000 > nowMs && key(b.ts) === today)
      .reduce((s, b) => s + (b.wh || 0), 0)
  );
}

/**
 * Decide whether to (re)fetch. PV/weather forecasts keep improving, so unlike
 * the fixed day-ahead prices we refresh periodically instead of once-per-day.
 */
function needFetch(state, nowMs, cfg) {
  const c = { ...DEFAULT_CONFIG, ...cfg };
  const buckets = state.buckets || [];
  if (!buckets.length) return { fetch: true, reason: 'no forecast cached' };

  const age = nowMs - (state.lastFetchAt || 0);
  const hasFuture = buckets.some((b) => b.ts + 3600000 > nowMs);
  if (!hasFuture) {
    if (age >= c.retryMinutes * 60000) return { fetch: true, reason: 'forecast fully in the past' };
    return { fetch: false, reason: 'retry backoff' };
  }
  if (age >= c.refreshHours * 3600000) return { fetch: true, reason: 'forecast stale' };
  return { fetch: false, reason: 'cache is current' };
}

module.exports = {
  DEFAULT_CONFIG,
  num,
  round0,
  parsePlanes,
  buildOpenMeteoUrl,
  buildForecastSolarUrl,
  parseOpenMeteo,
  parseForecastSolar,
  mergePlanes,
  enrich,
  currentBucket,
  upcoming,
  sumWh,
  sumWhRestOfToday,
  needFetch,
};
