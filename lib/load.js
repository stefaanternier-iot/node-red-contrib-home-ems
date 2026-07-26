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
  // Neutral example loads — edit for your home. A "certain" load is scheduled
  // and always in the band; an "opportunistic" load only widens the worst case.
  // A "SoC-driven" load (e.g. an EV) is modulated by a fed-in battery SoC:
  //   soc >= socWish            -> excluded (no need to charge)
  //   socMust <= soc < socWish  -> "wish": worst case only
  //   soc <  socMust            -> "must": expected too (planner reserves for it)
  // chargeHours = how many hours of charging to assume when it does charge.
  components: [
    { name: 'ev', power: 3680, startHour: 0, endHour: 24, days: 'all', kind: 'opportunistic', socDriven: true, socWish: 60, socMust: 40, chargeHours: 4, enabled: true },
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
    // SoC-driven (e.g. EV) — optional
    socDriven: c.socDriven === true,
    socWish: Number.isFinite(num(c.socWish)) ? num(c.socWish) : 60,
    socMust: Number.isFinite(num(c.socMust)) ? num(c.socMust) : 40,
    chargeHours: Number.isFinite(num(c.chargeHours)) ? num(c.chargeHours) : 4,
    soc: c.soc === null || c.soc === undefined || c.soc === '' ? null : num(c.soc),
  }));
}

/**
 * Effective tier of a component right now, honouring the global EV switch and
 * (for SoC-driven loads) the fed-in battery SoC.
 * @returns {'certain'|'opportunistic'|'off'}
 */
function effectiveTier(c, evEnabled) {
  if (!c.socDriven) return c.kind;
  if (evEnabled === false) return 'off'; // holiday / manually disabled
  if (c.soc === null || c.soc === undefined) return c.kind; // unknown -> base kind
  if (c.soc < c.socMust) return 'certain'; // must charge -> reserve for it
  if (c.soc < c.socWish) return 'opportunistic'; // wish
  return 'off'; // full enough
}

/** Status of each SoC-driven load, for the current output / a dashboard. */
function evStatus(components, evEnabled) {
  return (components || [])
    .filter((c) => c.socDriven)
    .map((c) => {
      let tier;
      if (evEnabled === false) tier = 'off';
      else if (c.soc === null || c.soc === undefined) tier = 'unknown';
      else if (c.soc < c.socMust) tier = 'must';
      else if (c.soc < c.socWish) tier = 'wish';
      else tier = 'idle';
      return { name: c.name, soc: c.soc, tier };
    });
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
function ingest(state, load, ts, components, cfg) {
  const c = { ...DEFAULT_CONFIG, ...cfg };
  ensureState(state);
  // Subtract only fixed scheduled loads (not SoC-driven ones, whose timing is
  // unpredictable) so the learned residual baseload stays clean.
  let scheduled = 0;
  for (const comp of components || []) {
    if (comp.kind === 'certain' && !comp.socDriven && componentActive(comp, ts)) {
      scheduled += Number(comp.power) || 0;
    }
  }
  const residual = Math.max(0, load - scheduled);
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

function forecast(state, components, nowMs, cfg, evEnabled = true) {
  const c = { ...DEFAULT_CONFIG, ...cfg };
  ensureState(state);
  const hours = c.forecastHours;
  const start = nowMs - (nowMs % 3600000);
  const comps = components || [];

  // SoC-driven loads (EV) charge for a limited number of hours, front-loaded.
  // Track a per-component budget of remaining charge-hours across the horizon.
  const budget = new Map();
  for (const comp of comps) {
    if (comp.socDriven && evEnabled !== false && comp.soc !== null && comp.soc !== undefined) {
      const tier = effectiveTier(comp, evEnabled);
      budget.set(comp, tier === 'off' ? 0 : Math.max(0, Math.round(comp.chargeHours)));
    }
  }

  const out = [];
  for (let i = 0; i < hours; i++) {
    const ts = start + i * 3600000;
    const { mean, spread, learned } = bucketFor(state, c, ts);

    let certain = 0;
    let opp = 0;
    for (const comp of comps) {
      if (!componentActive(comp, ts)) continue;
      const p = Number(comp.power) || 0;
      if (comp.socDriven && comp.soc !== null && comp.soc !== undefined) {
        if (evEnabled === false) continue;
        const tier = effectiveTier(comp, evEnabled); // 'certain'|'opportunistic'|'off'
        if (tier === 'off') continue;
        const rem = budget.get(comp) || 0;
        if (rem <= 0) continue; // charge-hours used up
        budget.set(comp, rem - 1);
        if (tier === 'certain') certain += p;
        else opp += p;
      } else if (comp.socDriven && evEnabled === false) {
        continue; // holiday: SoC-driven load off
      } else {
        // plain load (incl. SoC-driven with unknown SoC -> its base kind)
        if (comp.kind === 'certain') certain += p;
        else opp += p;
      }
    }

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
function currentSummary(state, components, nowMs, evEnabled = true) {
  return {
    ts: nowMs,
    start: new Date(nowMs).toISOString(),
    load: round0(state.currentLoad || 0),
    residual_baseload: round0(state.residualNow || 0),
    components_active: activeNames(components, nowMs),
    ev_enabled: evEnabled !== false,
    ev: evStatus(components, evEnabled),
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
  effectiveTier,
  evStatus,
  computeLoad,
  foldAccum,
  ingest,
  forecast,
  currentSummary,
};
