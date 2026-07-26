'use strict';

/**
 * Pure ENTSO-E day-ahead price logic: URL building, XML-object parsing and a
 * configurable cost model that turns the raw market price (BELPEX / EPEX,
 * €/MWh) into consumption ("afname") and injection ("injectie") prices.
 *
 * Like lib/planner.js this module has no Node-RED dependency so it can be unit
 * tested and reused. The Node-RED node handles the actual HTTP fetch, XML
 * parsing (fast-xml-parser) and caching.
 *
 * Price unit convention: cost-model outputs are in **cent per kWh** (c€/kWh),
 * matching common Belgian tariff sheets. 1 €/MWh = 0.1 c€/kWh.
 */

const TZ = 'Europe/Brussels';

// ---------------------------------------------------------------------------
// small helpers
// ---------------------------------------------------------------------------
function asArray(x) {
  return Array.isArray(x) ? x : x === undefined || x === null ? [] : [x];
}
function first(x) {
  return Array.isArray(x) ? x[0] : x;
}
function num(x) {
  if (x === undefined || x === null) return NaN;
  return Number(String(x).replace(',', '.'));
}
function round4(x) {
  return Number(Number(x).toFixed(4));
}
function pad(n) {
  return String(n).padStart(2, '0');
}

function resolutionToMinutes(resStr) {
  switch (resStr) {
    case 'PT15M':
      return 15;
    case 'PT30M':
      return 30;
    case 'PT60M':
    case 'PT1H':
      return 60;
    default:
      return 60;
  }
}

// Local (Brussels) date key 'YYYY-MM-DD' for an epoch-ms timestamp.
function dateKey(ms) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(ms));
}

// Local (Brussels) hour 0..23 for an epoch-ms timestamp (DST-aware).
function localHour(ms) {
  return Number(
    new Intl.DateTimeFormat('en-GB', {
      timeZone: TZ,
      hour: '2-digit',
      hourCycle: 'h23',
    }).format(new Date(ms))
  );
}

// ---------------------------------------------------------------------------
// request URL
// ---------------------------------------------------------------------------
function fmtUTC(d) {
  return (
    '' +
    d.getUTCFullYear() +
    pad(d.getUTCMonth() + 1) +
    pad(d.getUTCDate()) +
    pad(d.getUTCHours()) +
    '00'
  );
}

/**
 * period window covering today + tomorrow (CET), expressed in the
 * `yyyymmddHH00` UTC format the ENTSO-E API expects.
 */
function periodBounds(nowMs) {
  const now = new Date(nowMs);
  const day = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 0, 0, 0)
  );
  const start = new Date(day);
  const end = new Date(day);
  end.setUTCDate(end.getUTCDate() + 2);
  return { periodStart: fmtUTC(start), periodEnd: fmtUTC(end) };
}

function buildRequestUrl(o) {
  const base = o.apiBase || 'https://web-api.tp.entsoe.eu/api';
  const q = [
    'securityToken=' + encodeURIComponent(o.token || ''),
    'documentType=' + (o.documentType || 'A44'),
    'processType=' + (o.processType || 'A01'),
    'in_Domain=' + encodeURIComponent(o.inDomain),
    'out_Domain=' + encodeURIComponent(o.outDomain || o.inDomain),
    'periodStart=' + o.periodStart,
    'periodEnd=' + o.periodEnd,
  ];
  return base + '?' + q.join('&');
}

// ---------------------------------------------------------------------------
// parse an already-XML-parsed ENTSO-E Publication_MarketDocument
// ---------------------------------------------------------------------------
/**
 * @param {object} doc  the value of `Publication_MarketDocument`
 * @returns {{hourly: Array<{ts:number, belpex_eur_mwh:number}>,
 *            resolutions: string[]}}
 */
function parsePublication(doc) {
  const tsList = asArray(doc && doc.TimeSeries);
  const raw = []; // {ts, price}
  const resolutions = new Set();

  for (const ts of tsList) {
    const per = first(asArray(ts && ts.Period));
    if (!per) continue;
    const points = asArray(per.Point);
    if (!points.length) continue;

    const ti = first(asArray(per.timeInterval));
    const startStr = ti && ti.start;
    const resStr = first(asArray(per.resolution)) || 'PT60M';
    if (!startStr) continue;

    const start = Date.parse(startStr);
    if (!Number.isFinite(start)) continue;
    const stepMin = resolutionToMinutes(resStr);
    resolutions.add(resStr);

    for (const p of points) {
      const pos = Number(p && p.position);
      const price = num(p && p['price.amount']);
      if (!Number.isFinite(pos) || !Number.isFinite(price)) continue;
      raw.push({ ts: start + (pos - 1) * stepMin * 60000, price });
    }
  }

  if (!raw.length) return { hourly: [], resolutions: [] };

  // dedup by timestamp (last wins), then aggregate sub-hourly to hourly average
  const byTime = new Map();
  for (const x of raw) byTime.set(x.ts, x.price);

  const buckets = new Map(); // hourStartMs -> prices[]
  for (const [ms, price] of byTime) {
    const hourStart = ms - (ms % 3600000);
    if (!buckets.has(hourStart)) buckets.set(hourStart, []);
    buckets.get(hourStart).push(price);
  }

  const hourly = Array.from(buckets.keys())
    .sort((a, b) => a - b)
    .map((k) => {
      const arr = buckets.get(k);
      const avg = arr.reduce((s, v) => s + v, 0) / arr.length;
      return { ts: k, belpex_eur_mwh: round4(avg) };
    });

  return { hourly, resolutions: Array.from(resolutions) };
}

/** Group hourly points by local (Brussels) date. */
function splitByDate(hourly) {
  const out = {};
  for (const h of hourly) {
    const key = dateKey(h.ts);
    (out[key] = out[key] || []).push(h);
  }
  for (const key of Object.keys(out)) out[key].sort((a, b) => a.ts - b.ts);
  return out;
}

// ---------------------------------------------------------------------------
// cost model
// ---------------------------------------------------------------------------
const DEFAULT_CONFIG = {
  // request
  inDomain: '10YBE----------2', // Belgium bidding zone
  documentType: 'A44',
  processType: 'A01',

  // when tomorrow's prices become available (local hour) + retry backoff
  tomorrowAfterHour: 13,
  retryMinutes: 15,

  // energy component (supplier): (factor*belpex_eur_mwh + adder)*multiplier -> c€/kWh
  // Neutral default = raw market price in c€/kWh (0.1 * belpex_eur_mwh). Add your
  // supplier formula + tariffs. Belgian (Eneco dynamic) example:
  //   energyFactor 0.102, energyAdder 1, energyMultiplier 1.06
  energyFactor: 0.1,
  energyAdder: 0,
  energyMultiplier: 1,

  // net tariff (c€/kWh) — 0 = none. Belgian (Fluvius Limburg) example: 6.80 / 5.63
  netNormal: 0,
  netNight: 0,
  useNight: false,
  nightStart: 22, // local hour night tariff starts
  nightEnd: 7, // local hour night tariff ends

  // fixed levies & taxes (c€/kWh), summed. Belgian example: 6.7571
  // (accijns 5.0329 + energiebijdrage 0.2042 + groen/wkk 1.52)
  taxes: 0,

  // injection: factor*belpex_eur_mwh + adder -> c€/kWh
  // Neutral = raw market price. Belgian (Eneco) example: injectionAdder -1.188
  injectionFactor: 0.1,
  injectionAdder: 0,

  // which price feeds the forecast `value` field (for downstream planners)
  forecastPriceField: 'injectie_cent_kwh',
  forecastHours: 48,
};

function inNightWindow(hour, start, end) {
  if (start === end) return false;
  if (start < end) return hour >= start && hour < end;
  return hour >= start || hour < end; // wraps past midnight
}

/**
 * Apply the cost model to a single raw market price.
 * @param {number} belpex  market price €/MWh
 * @param {object} cfg
 * @param {boolean} night  whether the night net tariff applies
 */
function costModel(belpex, cfg, night) {
  const c = { ...DEFAULT_CONFIG, ...cfg };
  const belpex_cent_kwh = round4(belpex * 0.1);
  const energy = round4((c.energyFactor * belpex + c.energyAdder) * c.energyMultiplier);
  const net = round4(night ? c.netNight : c.netNormal);
  const taxes = round4(c.taxes);
  const afname = round4(energy + net + taxes);
  const injectie = round4(c.injectionFactor * belpex + c.injectionAdder);
  return {
    belpex_cent_kwh,
    energy_cent_kwh: energy,
    net_cent_kwh: net,
    taxes_cent_kwh: taxes,
    afname_cent_kwh: afname,
    injectie_cent_kwh: injectie,
  };
}

/**
 * Turn raw hourly points into enriched buckets with ISO start, cost-model
 * fields and a `value` alias (per cfg.forecastPriceField).
 */
function enrich(hourly, cfg) {
  const c = { ...DEFAULT_CONFIG, ...cfg };
  return hourly.map((h) => {
    const night = c.useNight && inNightWindow(localHour(h.ts), c.nightStart, c.nightEnd);
    const cm = costModel(h.belpex_eur_mwh, c, night);
    const bucket = {
      ts: h.ts,
      start: new Date(h.ts).toISOString(),
      belpex_eur_mwh: round4(h.belpex_eur_mwh),
      ...cm,
      night,
    };
    bucket.value = bucket[c.forecastPriceField];
    return bucket;
  });
}

/** The bucket that is active at nowMs (hourly buckets). */
function currentBucket(buckets, nowMs) {
  let found = null;
  for (const b of buckets) {
    if (b.ts <= nowMs) found = b;
    else break;
  }
  // Only valid if now is within the hour it covers.
  if (found && nowMs - found.ts >= 3600000 && buckets.some((b) => b.ts > found.ts)) {
    // now is past this bucket's hour but there is a later one that should have matched
    // (defensive; normally the loop already picked the right one)
  }
  return found;
}

/** Buckets from the current hour onward, capped at `hours`. */
function upcoming(buckets, nowMs, hours) {
  const cur = currentBucket(buckets, nowMs);
  const fromTs = cur ? cur.ts : nowMs - (nowMs % 3600000);
  return buckets.filter((b) => b.ts >= fromTs).slice(0, hours);
}

/**
 * Decide whether the API must be called, minimising requests.
 * @param {object} state    { pricesByDate, lastFetchAt }
 * @param {number} nowMs
 * @param {object} cfg
 * @returns {{fetch:boolean, reason:string}}
 */
function needFetch(state, nowMs, cfg) {
  const c = { ...DEFAULT_CONFIG, ...cfg };
  const byDate = state.pricesByDate || {};
  const todayKey = dateKey(nowMs);
  const tomorrowKey = dateKey(nowMs + 24 * 3600000);

  const hasToday = Array.isArray(byDate[todayKey]) && byDate[todayKey].length > 0;
  if (!hasToday) return { fetch: true, reason: 'no data for today' };

  const hasTomorrow = Array.isArray(byDate[tomorrowKey]) && byDate[tomorrowKey].length > 0;
  if (!hasTomorrow && localHour(nowMs) >= c.tomorrowAfterHour) {
    const since = nowMs - (state.lastFetchAt || 0);
    if (since >= c.retryMinutes * 60000) {
      return { fetch: true, reason: "tomorrow's prices not yet cached" };
    }
    return { fetch: false, reason: 'waiting for retry backoff' };
  }
  return { fetch: false, reason: 'cache is current' };
}

/** Keep only today & tomorrow in the by-date cache. */
function pruneByDate(byDate, nowMs) {
  const keep = new Set([dateKey(nowMs), dateKey(nowMs + 24 * 3600000)]);
  const out = {};
  for (const k of Object.keys(byDate)) if (keep.has(k)) out[k] = byDate[k];
  return out;
}

/** Flatten today+tomorrow raw points into one sorted hourly array. */
function combinedHourly(byDate, nowMs) {
  const todayKey = dateKey(nowMs);
  const tomorrowKey = dateKey(nowMs + 24 * 3600000);
  const merged = [...(byDate[todayKey] || []), ...(byDate[tomorrowKey] || [])];
  const byTime = new Map();
  for (const h of merged) byTime.set(h.ts, h.belpex_eur_mwh);
  return Array.from(byTime.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([ts, belpex_eur_mwh]) => ({ ts, belpex_eur_mwh }));
}

module.exports = {
  DEFAULT_CONFIG,
  TZ,
  // helpers (exported for testing)
  asArray,
  first,
  num,
  round4,
  resolutionToMinutes,
  dateKey,
  localHour,
  inNightWindow,
  // request
  periodBounds,
  buildRequestUrl,
  // parse + model
  parsePublication,
  splitByDate,
  costModel,
  enrich,
  currentBucket,
  upcoming,
  needFetch,
  pruneByDate,
  combinedHourly,
};
