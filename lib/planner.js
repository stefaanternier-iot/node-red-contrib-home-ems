'use strict';

/**
 * Pure battery-dispatch decision logic.
 *
 * This module has no dependency on the Node-RED runtime so it can be unit
 * tested in isolation and reused by future nodes (consumption / production
 * forecasting).
 *
 * Conventions
 * -----------
 * - Mode is one of 'self_use' or 'passive'.
 *     'self_use'  -> inverter covers home load from battery/solar (eco mode).
 *     'passive'   -> inverter follows an external power setpoint.
 * - setpoint is in watts. Sign convention:
 *     negative -> discharge to grid (inject / sell)
 *     0        -> no external control (self_use)
 */

/**
 * Normalise a raw price forecast into a sorted array of
 * `{ start: <epoch ms>, value: <number> }` buckets.
 *
 * Accepts an array of objects and is tolerant about field names: the
 * configured field names are tried first, then a set of common fallbacks
 * (works out of the box with Nordpool / ENTSO-E / Tibber style payloads).
 *
 * @param {Array} raw
 * @param {string} timeField  preferred key holding the bucket start time
 * @param {string} valueField preferred key holding the price
 * @returns {Array<{start:number, value:number}>}
 */
function normalizePrices(raw, timeField, valueField) {
  if (!Array.isArray(raw)) return [];

  const timeKeys = [timeField, 'start', 'time', 'startsAt', 'from', 'timestamp'];
  const valueKeys = [valueField, 'value', 'price', 'total', 'amount'];

  const pick = (obj, keys) => {
    for (const k of keys) {
      if (k && obj[k] !== undefined && obj[k] !== null) return obj[k];
    }
    return undefined;
  };

  const out = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const rawStart = pick(entry, timeKeys);
    const rawValue = pick(entry, valueKeys);
    if (rawStart === undefined || rawValue === undefined) continue;

    const start = typeof rawStart === 'number' ? rawStart : Date.parse(rawStart);
    const value = Number(rawValue);
    if (!Number.isFinite(start) || !Number.isFinite(value)) continue;

    out.push({ start, value });
  }

  out.sort((a, b) => a.start - b.start);
  return out;
}

/**
 * Return the price bucket that is active at `nowMs` (the latest bucket whose
 * start is <= now). Returns null if none applies.
 */
function currentBucket(prices, nowMs) {
  let found = null;
  for (const p of prices) {
    if (p.start <= nowMs) found = p;
    else break;
  }
  return found;
}

/**
 * Buckets from `nowMs` up to `nowMs + windowHours` (inclusive of the active
 * bucket). This is the horizon used to rank "how expensive is now".
 */
function windowBuckets(prices, nowMs, windowHours) {
  const cur = currentBucket(prices, nowMs);
  const horizon = nowMs + windowHours * 3600 * 1000;
  const upcoming = prices.filter((p) => p.start >= nowMs && p.start <= horizon);
  // Make sure the currently-active bucket is part of the comparison set.
  if (cur && !upcoming.some((p) => p.start === cur.start)) {
    upcoming.unshift(cur);
  }
  return upcoming;
}

/**
 * Is the current bucket among the N most expensive in the window?
 */
function isTopN(window, current, n) {
  if (!current || window.length === 0 || n <= 0) return false;
  const sorted = [...window].sort((a, b) => b.value - a.value);
  const top = sorted.slice(0, n);
  return top.some((p) => p.start === current.start);
}

/**
 * Is the current price at or above the given percentile of the window?
 * `percentile` is 0..100.
 */
function isAbovePercentile(window, current, percentile) {
  if (!current || window.length === 0) return false;
  const values = window.map((p) => p.value).sort((a, b) => a - b);
  const idx = Math.min(
    values.length - 1,
    Math.max(0, Math.ceil((percentile / 100) * values.length) - 1)
  );
  const threshold = values[idx];
  return current.value >= threshold;
}

/**
 * Default configuration. The Node-RED node fills these from the editor.
 */
const DEFAULT_CONFIG = {
  minSoc: 20, // % — below this, force self_use and enter recovery lockout
  resumeSoc: 40, // % — while in lockout, only allow injecting again at/above this
  dischargePower: 2500, // W — discharge setpoint used when injecting

  enableThreshold: true,
  priceThreshold: 0.3, // same unit as the price forecast (e.g. €/kWh)

  enableRank: true,
  rankMode: 'topN', // 'topN' | 'percentile'
  topNHours: 4,
  percentile: 80,
  forecastWindow: 24, // hours to look ahead when ranking

  combine: 'and', // how to combine threshold & rank: 'and' | 'or'

  // --- net-forecast reserve (optional; needs production + load forecasts) ---
  useNetForecast: true,
  batteryCapacityWh: 10000, // usable battery capacity (Wh)
  netHorizonHours: 12, // look-ahead for the expected deficit to reserve for
  loadField: 'expected', // which load-forecast field to use: expected | worst | best
};

/** Floor an epoch-ms timestamp to the start of its hour. */
function hourFloor(ms) {
  return ms - (ms % 3600000);
}
function bucketTs(b) {
  if (typeof b.ts === 'number') return b.ts;
  const t = Date.parse(b.start || b.time || '');
  return Number.isFinite(t) ? t : NaN;
}

/**
 * Expected energy balance over the horizon, from the production and load
 * forecasts. Positive net = surplus, negative = deficit.
 *
 * Production buckets use `value`/`watts`; load buckets use the configured field
 * (expected/worst/best) then `value`. Both are hourly (W over the hour = Wh).
 *
 * @returns {{deficitWh:number, surplusWh:number}}
 */
function computeReserve(production, load, nowMs, horizonHours, loadField) {
  const prod = new Map();
  for (const b of production || []) {
    const t = hourFloor(bucketTs(b));
    if (Number.isFinite(t)) prod.set(t, Number(b.value != null ? b.value : b.watts) || 0);
  }
  const ld = new Map();
  for (const b of load || []) {
    const t = hourFloor(bucketTs(b));
    if (!Number.isFinite(t)) continue;
    const v = b[loadField] != null ? b[loadField] : b.value != null ? b.value : b.expected;
    ld.set(t, Number(v) || 0);
  }
  const start = hourFloor(nowMs);
  let deficitWh = 0;
  let surplusWh = 0;
  for (let i = 0; i < horizonHours; i++) {
    const t = start + i * 3600000;
    const net = (prod.get(t) || 0) - (ld.get(t) || 0);
    if (net < 0) deficitWh += -net;
    else surplusWh += net;
  }
  return { deficitWh, surplusWh };
}

/**
 * Decide the battery mode.
 *
 * @param {object} state  { soc, prices, latch, production?, load? }
 * @param {object} config see DEFAULT_CONFIG
 * @param {number} nowMs  current time (epoch ms)
 * @returns {object} decision with mode/setpoint/soc/price/reason (+ net info)
 */
function decide(state, config, nowMs) {
  const cfg = { ...DEFAULT_CONFIG, ...config };
  const soc = typeof state.soc === 'number' ? state.soc : null;
  const prices = Array.isArray(state.prices) ? state.prices : [];
  let latch = Boolean(state.latch);

  const cur = currentBucket(prices, nowMs);
  const price = cur ? cur.value : null;

  // --- net-forecast reserve: raise the injection floor to cover the expected
  // deficit over the horizon (preserve SoC when a shortfall is coming) --------
  let reserveWh = 0;
  let surplusWh = 0;
  let reserveSoc = 0;
  if (cfg.useNetForecast) {
    if (state.production || state.load) {
      const r = computeReserve(state.production, state.load, nowMs, cfg.netHorizonHours, cfg.loadField);
      reserveWh += r.deficitWh;
      surplusWh = r.surplusWh;
    }
    // firm flexible demand from the flex-controller (e.g. a critically-low EV)
    reserveWh += Math.max(0, Number(state.externalReserveWh) || 0);
    if (cfg.batteryCapacityWh > 0) {
      reserveSoc = Math.min(100, (reserveWh / cfg.batteryCapacityWh) * 100);
    }
  }
  const injectFloor = Math.min(100, cfg.minSoc + reserveSoc);

  const net = { reserveWh: Math.round(reserveWh), surplusWh: Math.round(surplusWh), reserveSoc: Math.round(reserveSoc), injectFloor: Math.round(injectFloor) };

  const selfUse = (reason) => ({
    mode: 'self_use',
    setpoint: 0,
    injecting: false,
    latch,
    soc,
    price,
    net,
    reason,
  });

  // No SoC yet -> safe default.
  if (soc === null) {
    return selfUse('no soc known yet — defaulting to self_use');
  }

  // --- Low-SoC protection with hysteresis -------------------------------
  if (soc < cfg.minSoc) {
    latch = true;
    return selfUse(`soc ${soc}% < minSoc ${cfg.minSoc}% — recovering`);
  }
  if (latch) {
    if (soc < cfg.resumeSoc) {
      return selfUse(`recovering: soc ${soc}% < resumeSoc ${cfg.resumeSoc}%`);
    }
    latch = false; // recovered
  }

  // --- Injection strategy ----------------------------------------------
  if (!cfg.enableThreshold && !cfg.enableRank) {
    return selfUse('no injection strategy enabled');
  }

  const window = windowBuckets(prices, nowMs, cfg.forecastWindow);

  let thresholdOK;
  if (cfg.enableThreshold) {
    thresholdOK = price !== null && price >= cfg.priceThreshold;
  } else {
    thresholdOK = cfg.combine === 'and'; // disabled -> neutral for AND, off for OR
  }

  let rankOK;
  if (cfg.enableRank) {
    rankOK =
      cfg.rankMode === 'percentile'
        ? isAbovePercentile(window, cur, cfg.percentile)
        : isTopN(window, cur, cfg.topNHours);
  } else {
    rankOK = cfg.combine === 'and';
  }

  const priceOK =
    cfg.combine === 'or' ? thresholdOK || rankOK : thresholdOK && rankOK;

  // Even at a good price, only inject above the reserve floor.
  if (priceOK && soc < injectFloor) {
    return selfUse(
      `reserving for forecast deficit: soc ${soc}% < injectFloor ${net.injectFloor}% (reserve ${net.reserveWh}Wh)`
    );
  }

  if (priceOK) {
    return {
      mode: 'passive',
      setpoint: -Math.abs(cfg.dischargePower),
      injecting: true,
      latch,
      soc,
      price,
      net,
      reason: `injecting @ price ${price} (threshold:${thresholdOK} rank:${rankOK}, soc ${soc}% ≥ floor ${net.injectFloor}%)`,
    };
  }

  return selfUse(`price ${price} not favourable (threshold:${thresholdOK} rank:${rankOK})`);
}

module.exports = {
  DEFAULT_CONFIG,
  normalizePrices,
  currentBucket,
  windowBuckets,
  isTopN,
  isAbovePercentile,
  computeReserve,
  decide,
};
