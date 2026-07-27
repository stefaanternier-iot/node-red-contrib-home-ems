'use strict';

/**
 * Pure status-line formatting for the `ems-status` display node.
 *
 * It is fed the outputs of the EMS nodes and, based on the topics it has seen,
 * renders one compact human-readable line for Node-RED's node.status(). One
 * status node is placed per component and wired to that component's outputs;
 * it auto-detects the channel from the topic and composes current + forecast.
 *
 * No Node-RED dependency (testable + reusable), like the other lib modules.
 */

const TZ = 'Europe/Brussels';
const BARS = '▁▂▃▄▅▆▇█';

function n(x) {
  return Math.round(Number(x) || 0);
}
function kW(w) {
  return (Number(w || 0) / 1000).toFixed(1) + 'kW';
}
function kWh(wh) {
  return (Number(wh || 0) / 1000).toFixed(1) + 'kWh';
}
function bucketTs(b) {
  if (typeof b.ts === 'number') return b.ts;
  const t = Date.parse(b.start || b.time || '');
  return Number.isFinite(t) ? t : NaN;
}
function localHour(ts) {
  return Number(
    new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', hourCycle: 'h23' }).format(new Date(ts))
  );
}
function loadOf(b) {
  return Number(b.expected != null ? b.expected : b.value) || 0;
}

/** Group hourly forecast buckets into clock-aligned N-hour blocks (chronological). */
function loadBlocks(buckets, blockH) {
  blockH = blockH || 6;
  const out = [];
  let cur = null;
  for (const b of buckets) {
    const ts = bucketTs(b);
    if (!Number.isFinite(ts)) continue;
    const startHour = Math.floor(localHour(ts) / blockH) * blockH;
    if (!cur || cur.startHour !== startHour) {
      cur = { startHour, wh: 0 };
      out.push(cur);
    }
    cur.wh += loadOf(b);
  }
  return out.map((x) => ({ startHour: x.startHour, kWh: x.wh / 1000 }));
}

/** A unicode bar-chart sparkline for a series of values. */
function sparkline(vals) {
  if (!vals.length) return '';
  const min = Math.min(...vals);
  const span = Math.max(...vals) - min || 1;
  return vals.map((v) => BARS[Math.min(7, Math.floor(((v - min) / span) * 8))]).join('');
}

/**
 * @param {object} byTopic  latest payload keyed by msg.topic
 * @param {object} [opts]   { priceField: 'auto'|'afname'|'injectie'|'belpex' }
 * @returns {{fill:string, shape:string, text:string}}
 */
function render(byTopic, opts) {
  opts = opts || {};
  const has = (t) => byTopic[t] !== undefined;
  const arr = (t) => (Array.isArray(byTopic[t]) ? byTopic[t] : []);

  // --- PV forecast ------------------------------------------------------
  if (has('pv/current') || has('production')) {
    const cur = byTopic['pv/current'] || {};
    const fc = arr('production');
    const peak = fc.reduce((m, b) => Math.max(m, Number(b.value != null ? b.value : b.watts) || 0), 0);
    const sum48 = fc.reduce((s, b) => s + (Number(b.wh != null ? b.wh : b.value) || 0), 0);
    const parts = [];
    if (cur.watts != null) parts.push('nu ' + n(cur.watts) + 'W');
    if (cur.wh_rest_today != null) parts.push('rest vandaag ' + kWh(cur.wh_rest_today));
    if (fc.length) parts.push('48u ' + kWh(sum48));
    if (fc.length) parts.push('piek ' + kW(peak));
    return { fill: 'green', shape: 'dot', text: 'PV · ' + (parts.join(' · ') || 'geen data') };
  }

  // --- prices -----------------------------------------------------------
  if (has('price/current') || has('prices')) {
    const cur = byTopic['price/current'] || {};
    const buckets = arr('prices');
    const range = (vals) =>
      vals.length ? '48u ' + Math.min(...vals).toFixed(1) + '–' + Math.max(...vals).toFixed(1) : null;

    // focus on one price field (e.g. one status node for afname, one for injectie)
    const FIELD = { afname: 'afname_cent_kwh', injectie: 'injectie_cent_kwh', belpex: 'belpex_cent_kwh' };
    const sel = opts.priceField && FIELD[opts.priceField] ? opts.priceField : null;
    if (sel) {
      const f = FIELD[sel];
      const vals = buckets.map((b) => Number(b[f])).filter(Number.isFinite);
      const parts = [];
      if (cur[f] != null) parts.push('nu ' + cur[f]);
      const r = range(vals);
      if (r) parts.push(r);
      return { fill: 'blue', shape: 'dot', text: sel + ' c€/kWh · ' + (parts.join(' · ') || 'geen data') };
    }

    // default: both current prices + 48h range of the forecast `value`
    const parts = [];
    if (cur.afname_cent_kwh != null) parts.push('afn ' + cur.afname_cent_kwh);
    if (cur.injectie_cent_kwh != null) parts.push('inj ' + cur.injectie_cent_kwh);
    const r = range(buckets.map((b) => Number(b.value)).filter(Number.isFinite));
    if (r) parts.push(r);
    return { fill: 'blue', shape: 'dot', text: 'prijs c€/kWh · ' + (parts.join(' · ') || 'geen data') };
  }

  // --- load forecast ----------------------------------------------------
  if (has('load/current') || has('load')) {
    const cur = byTopic['load/current'] || {};
    const fc = arr('load');
    const view = opts.loadView || 'summary';
    const total24 = fc.slice(0, 24).reduce((s, b) => s + loadOf(b), 0);
    const peak = fc.reduce((m, b) => Math.max(m, Number(b.worst) || 0), 0);

    if (view === 'blocks' && fc.length) {
      const txt = loadBlocks(fc, 6).slice(0, 6).map((b) => `${b.startHour}u:${b.kWh.toFixed(1)}`).join(' ');
      return { fill: 'green', shape: 'dot', text: `verbruik · nu ${n(cur.load)}W · per 6u ${txt}` };
    }
    if (view === 'sparkline' && fc.length) {
      const spark = sparkline(fc.slice(0, 24).map(loadOf));
      return { fill: 'green', shape: 'dot', text: `verbruik ${spark} · nu ${n(cur.load)}W · 24u ${kWh(total24)} · piek ${kW(peak)}` };
    }
    const parts = [];
    if (cur.load != null) parts.push('nu ' + n(cur.load) + 'W');
    if (cur.intrinsic_load != null) parts.push('intr ' + n(cur.intrinsic_load) + 'W');
    if (cur.controllable_power) parts.push('flex ' + n(cur.controllable_power) + 'W');
    if (fc.length) parts.push('24u ' + kWh(total24));
    if (fc.length) parts.push('piek ' + kW(peak));
    return { fill: 'green', shape: 'dot', text: 'verbruik · ' + (parts.join(' · ') || 'geen data') };
  }

  // --- flex controller --------------------------------------------------
  if (has('flex/state') || has('flex/commands')) {
    const st = byTopic['flex/state'] || {};
    const on = arr('flex/commands').filter((c) => c.on).map((c) => c.name + ':' + (c.step || 'on'));
    const parts = [];
    if (st.headroom != null) parts.push('headroom ' + n(st.headroom) + 'W');
    parts.push(on.length ? on.join(',') : 'idle');
    if (st.firm_wh) parts.push('firm ' + kWh(st.firm_wh));
    const h = Number(st.headroom) || 0;
    const fill = h > 0 ? 'blue' : h < 0 ? 'yellow' : 'green';
    return { fill, shape: 'dot', text: 'flex · ' + parts.join(' · ') };
  }

  // --- battery planner --------------------------------------------------
  if (has('battery-mode')) {
    const m = byTopic['battery-mode'] || {};
    const soc = m.soc == null ? '?' : m.soc + '%';
    let floor = '';
    if (m.net && m.net.injectFloor != null) {
      floor = ' floor ' + m.net.injectFloor + '%';
      if (m.net.reserveWh) floor += ' (reserve ' + kWh(m.net.reserveWh) + ')';
    }
    if (m.mode === 'passive') {
      return { fill: 'yellow', shape: 'dot', text: 'planner · PASSIVE inject ' + n(Math.abs(m.setpoint)) + 'W · soc ' + soc + floor };
    }
    return { fill: 'green', shape: 'dot', text: 'planner · self_use · soc ' + soc + floor };
  }

  return { fill: 'grey', shape: 'ring', text: 'wachten op data…' };
}

module.exports = { render, loadBlocks, sparkline };
