'use strict';

/**
 * Pure load (consumption) forecasting logic.
 *
 * Design (per the user's choices):
 *  - Measure the house load from instantaneous power streams via an energy
 *    balance:  load = pv + grid_import + battery_discharge
 *                     − grid_export − battery_charge.
 *  - Learn a baseload profile per hour-of-day × day-type (week / weekend) with
 *    an exponential moving average. The known scheduled components (pool, hot
 *    water, heating) are subtracted from the measured load first, so the
 *    learned profile is the *residual* baseload — no double counting.
 *  - Forecast 24–48h as a band: best (low), expected (mid), worst (high). The
 *    scheduled "certain" components are added to all cases; "opportunistic"
 *    loads (the cars) only widen the worst case.
 *
 * No Node-RED dependency (testable + reusable), like the other lib modules.
 */

const TZ = 'Europe/Brussels';

// ---------------------------------------------------------------------------
// time helpers (Brussels-local, DST-aware)
// ---------------------------------------------------------------------------
function parts(ts) {
  const f = new Intl.DateTimeFormat('en-GB', {
    timeZone: TZ,
    weekday: 'short',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    hourCycle: 'h23',
  });
  const o = {};
  for (const p of f.formatToParts(new Date(ts))) o[p.type] = p.value;
  return o;
}
function dayType(ts) {
  const w = parts(ts).weekday;
  return w === 'Sat' || w === 'Sun' ? 'weekend' : 'week';
}
function hourOf(ts) {
  return Number(parts(ts).hour);
}
function hourKey(ts) {
  const p = parts(ts);
  return `${p.year}-${p.month}-${p.day}-${p.hour}`;
}

// ---------------------------------------------------------------------------
function round0(x) {
  return Math.round(Number(x) || 0);
}
function num(x) {
  if (x === undefined || x === null || x === '') return NaN;
  return Number(String(x).replace(',', '.'));
}

const DEFAULT_CONFIG = {
  alpha: 0.2, // EMA learning rate for the baseload profile
  bandK: 1.5, // band width = mean ± bandK × spread
  defaultBaseload: 300, // W assumed for hours never learned yet
  defaultSpreadFrac: 0.4, // spread as a fraction of baseload for unlearned hours
  forecastHours: 48,
  // Firm (uncontrollable) scheduled loads only. A "certain" load is always in
  // the band; an "opportunistic" load only widens the worst case. Controllable
  // loads (EV, heat-pump boost, dump loads) do NOT belong here — they are owned
  // by the flex-controller; feed their actual power back via topic "control" so
  // it is excluded from the learned intrinsic baseload.
  components: [
    { name: 'zwembad', power: 1800, startHour: 8, endHour: 20, days: 'all', kind: 'certain', enabled: true },
    { name: 'warm water', power: 1500, startHour: 10, endHour: 15, days: 'all', kind: 'certain', enabled: true },
  ],
};

// ---------------------------------------------------------------------------
// state
// ---------------------------------------------------------------------------
function emptyBuckets() {
  return Array.from({ length: 24 }, () => ({ mean: 0, spread: 0, count: 0 }));
}
function makeState() {
  return {
    profile: { week: emptyBuckets(), weekend: emptyBuckets() },
    accum: null, // { key, ts, sum, n } running average for the current hour
    currentLoad: 0,
    residualNow: 0,
    lastTs: 0,
  };
}
/** Repair a state object loaded from disk so all fields exist. */
function ensureState(state) {
  const s = state && state.profile ? state : makeState();
  s.profile = s.profile || {};
  for (const dt of ['week', 'weekend']) {
    if (!Array.isArray(s.profile[dt]) || s.profile[dt].length !== 24) s.profile[dt] = emptyBuckets();
  }
  return s;
}

// ---------------------------------------------------------------------------
// components
// ---------------------------------------------------------------------------
function parseComponents(list) {
  let arr = list;
  if (typeof list === 'string') {
    try {
      arr = JSON.parse(list);
    } catch (e) {
      arr = [];
    }
  }
  if (!Array.isArray(arr)) return [];
  return arr.map((c) => ({
    name: c.name || '',
    power: num(c.power) || 0,
    startHour: Number.isFinite(num(c.startHour)) ? num(c.startHour) : 0,
    endHour: Number.isFinite(num(c.endHour)) ? num(c.endHour) : 24,
    days: c.days || 'all',
    kind: c.kind === 'opportunistic' ? 'opportunistic' : 'certain',
    enabled: c.enabled !== false,
  }));
}

function componentActive(c, ts) {
  if (!c || c.enabled === false) return false;
  const dt = dayType(ts);
  if (c.days === 'week' && dt !== 'week') return false;
  if (c.days === 'weekend' && dt !== 'weekend') return false;
  const h = hourOf(ts);
  const s = Number(c.startHour);
  const e = Number(c.endHour);
  if (!Number.isFinite(s) || !Number.isFinite(e)) return true;
  if (s === e) return false;
  return s < e ? h >= s && h < e : h >= s || h < e; // supports wrap past midnight
}

function sumActive(components, ts, kind) {
  let sum = 0;
  for (const c of components || []) {
    if ((!kind || c.kind === kind) && componentActive(c, ts)) sum += Number(c.power) || 0;
  }
  return sum;
}

function activeNames(components, ts) {
  return (components || []).filter((c) => componentActive(c, ts)).map((c) => c.name);
}

// ---------------------------------------------------------------------------
// measure + learn
// ---------------------------------------------------------------------------
/** House load from an energy balance (falls back to a direct `load`). */
function computeLoad(p) {
  if (p && typeof p.load === 'number') return Math.max(0, p.load);
  const g = (k, alt) => {
    if (!p) return 0;
    if (p[k] !== undefined) return Number(p[k]) || 0;
    if (alt && p[alt] !== undefined) return Number(p[alt]) || 0;
    return 0;
  };
  const load =
    g('pv') +
    g('grid_import', 'import') +
    g('battery_discharge', 'batt_discharge') -
    g('grid_export', 'export') -
    g('battery_charge', 'batt_charge');
  return Math.max(0, load);
}

function foldAccum(state, cfg) {
  const a = state.accum;
  if (!a || a.n === 0) return;
  const avg = a.sum / a.n;
  const dt = dayType(a.ts);
  const h = hourOf(a.ts);
  const b = state.profile[dt][h];
  if (b.count === 0) {
    b.mean = avg;
    b.spread = Math.abs(avg) * 0.2;
  } else {
    const old = b.mean;
    b.mean = old + cfg.alpha * (avg - old);
    b.spread = b.spread + cfg.alpha * (Math.abs(avg - old) - b.spread);
  }
  b.count++;
}

/**
 * Ingest one measurement. Accumulates a per-hour average of the residual
 * baseload; when the hour rolls over, folds that average into the EMA profile.
 * @returns {boolean} true if a fold happened (profile changed → persist).
 */
function ingest(state, load, ts, components, cfg, controllablePower) {
  const c = { ...DEFAULT_CONFIG, ...cfg };
  ensureState(state);
  // Subtract the scheduled certain loads AND the current controllable-load power
  // (EV etc., from the flex-controller) so the learned residual is the clean
  // intrinsic baseload — not polluted by control-activated consumption.
  let scheduled = 0;
  for (const comp of components || []) {
    if (comp.kind === 'certain' && componentActive(comp, ts)) scheduled += Number(comp.power) || 0;
  }
  const ctrl = Number(controllablePower) || 0;
  const residual = Math.max(0, load - scheduled - ctrl);
  const key = hourKey(ts);
  let folded = false;
  if (!state.accum || state.accum.key !== key) {
    if (state.accum && state.accum.n > 0) {
      foldAccum(state, c);
      folded = true;
    }
    state.accum = { key, ts, sum: 0, n: 0 };
  }
  state.accum.sum += residual;
  state.accum.n++;
  state.currentLoad = load;
  state.residualNow = residual;
  state.lastTs = ts;
  return folded;
}

// ---------------------------------------------------------------------------
// forecast
// ---------------------------------------------------------------------------
function bucketFor(state, cfg, ts) {
  const dt = dayType(ts);
  const h = hourOf(ts);
  const b = state.profile[dt][h];
  const learned = b && b.count > 0;
  const mean = learned ? b.mean : cfg.defaultBaseload;
  const spread = learned ? b.spread : cfg.defaultBaseload * cfg.defaultSpreadFrac;
  return { mean, spread, learned };
}

function forecast(state, components, nowMs, cfg) {
  const c = { ...DEFAULT_CONFIG, ...cfg };
  ensureState(state);
  const hours = c.forecastHours;
  const start = nowMs - (nowMs % 3600000);
  const comps = components || [];
  const out = [];
  for (let i = 0; i < hours; i++) {
    const ts = start + i * 3600000;
    const { mean, spread, learned } = bucketFor(state, c, ts);
    const certain = sumActive(comps, ts, 'certain');
    const opp = sumActive(comps, ts, 'opportunistic');
    const best = round0(Math.max(0, mean - c.bandK * spread) + certain);
    const expected = round0(mean + certain);
    const worst = round0(mean + c.bandK * spread + certain + opp);
    out.push({
      ts,
      start: new Date(ts).toISOString(),
      best,
      expected,
      worst,
      baseload: round0(mean),
      learned,
      components: activeNames(comps, ts),
      value: expected,
    });
  }
  return out;
}

/** Snapshot of the current moment for the "current" output. */
function currentSummary(state, components, nowMs) {
  const total = round0(state.currentLoad || 0);
  const ctrl = round0(state.controllablePower || 0);
  return {
    ts: nowMs,
    start: new Date(nowMs).toISOString(),
    load: total, // total measured house load (W)
    controllable_power: ctrl, // control-activated loads excluded from learning
    intrinsic_load: Math.max(0, total - ctrl),
    residual_baseload: round0(state.residualNow || 0),
    components_active: activeNames(components, nowMs),
  };
}

module.exports = {
  TZ,
  DEFAULT_CONFIG,
  num,
  round0,
  dayType,
  hourOf,
  hourKey,
  makeState,
  ensureState,
  parseComponents,
  componentActive,
  sumActive,
  activeNames,
  computeLoad,
  foldAccum,
  ingest,
  forecast,
  currentSummary,
};
