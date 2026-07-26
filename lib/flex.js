'use strict';

/**
 * Pure flex-dispatch logic for the surplus controller.
 *
 * Owns the *controllable* loads (assets): EV chargers, heat-pump boost, dump
 * loads, … Each asset has one or more power **steps** (e.g. EV 7A≈1600W /
 * 15A≈3450W). Given the currently available surplus, the controller enables
 * assets by priority, choosing the highest affordable step (with hysteresis to
 * avoid flapping). A SoC-driven asset (EV) that is critically low is force-run
 * (firm demand) regardless of surplus; the energy it still needs is reported so
 * the battery planner can reserve for it.
 *
 * No Node-RED dependency (testable + reusable), like the other lib modules.
 */

function num(x) {
  if (x === undefined || x === null || x === '') return NaN;
  return Number(String(x).replace(',', '.'));
}
function round0(x) {
  return Math.round(Number(x) || 0);
}

const DEFAULT_CONFIG = {
  // how the current surplus is obtained: 'input' (topic surplus) or
  // 'compute' (production_now - load_now)
  surplusSource: 'input',
  assets: [
    {
      name: 'ev',
      priority: 1,
      steps: [{ label: '7A', power: 1600 }, { label: '15A', power: 3450 }],
      socDriven: true,
      soc: null,
      socWish: 60,
      socMust: 40,
      capacityWh: 60000,
      targetSoc: 80,
      hysteresis: 300,
      enabled: true,
    },
  ],
};

/** Parse `steps` from an array of {label,power} or a "label:power,…" string. */
function parseSteps(steps, fallbackPower) {
  let arr = steps;
  if (typeof steps === 'string') {
    arr = steps
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .map((s) => {
        const [a, b] = s.split(':');
        return b === undefined ? { label: String(num(a)), power: num(a) } : { label: a.trim(), power: num(b) };
      });
  }
  if (!Array.isArray(arr) || !arr.length) {
    const p = num(fallbackPower);
    arr = Number.isFinite(p) ? [{ label: String(p), power: p }] : [];
  }
  return arr
    .map((s) => ({ label: s.label != null ? String(s.label) : String(s.power), power: num(s.power) }))
    .filter((s) => Number.isFinite(s.power) && s.power >= 0)
    .sort((a, b) => a.power - b.power);
}

function parseAssets(list) {
  let arr = list;
  if (typeof list === 'string') {
    try {
      arr = JSON.parse(list);
    } catch (e) {
      arr = [];
    }
  }
  if (!Array.isArray(arr)) return [];
  return arr
    .map((a) => ({
      name: a.name || '',
      priority: Number.isFinite(num(a.priority)) ? num(a.priority) : 0,
      steps: parseSteps(a.steps, a.power),
      socDriven: a.socDriven === true,
      soc: a.soc === null || a.soc === undefined || a.soc === '' ? null : num(a.soc),
      socWish: Number.isFinite(num(a.socWish)) ? num(a.socWish) : 60,
      socMust: Number.isFinite(num(a.socMust)) ? num(a.socMust) : 40,
      capacityWh: Number.isFinite(num(a.capacityWh)) ? num(a.capacityWh) : 0,
      targetSoc: Number.isFinite(num(a.targetSoc)) ? num(a.targetSoc) : 80,
      hysteresis: Number.isFinite(num(a.hysteresis)) ? num(a.hysteresis) : 0,
      enabled: a.enabled !== false,
    }))
    .filter((a) => a.name && a.steps.length);
}

/** Firm energy (Wh) a must-charging EV still needs to reach its target. */
function firmEnergy(asset, soc) {
  if (!asset.socDriven || !asset.capacityWh || soc == null) return 0;
  return Math.max(0, ((asset.targetSoc - soc) / 100) * asset.capacityWh);
}

function off(asset, reason) {
  return { name: asset.name, on: false, stepIndex: -1, step: null, power: 0, reason };
}

/**
 * Decide the dispatch for all assets.
 *
 * @param {Array} assets  parsed assets
 * @param {object} ctx    { surplus:number, soc:{name:soc}, enabled:{name:bool}, last:{name:stepIndex} }
 * @returns {{commands:Array, controllablePower:number, firmWh:number,
 *            remainingSurplus:number, tier:number}}
 */
function dispatch(assets, ctx) {
  const soc = ctx.soc || {};
  const enabled = ctx.enabled || {};
  const last = ctx.last || {};
  const sorted = [...assets].sort((a, b) => a.priority - b.priority);

  let remaining = Math.max(0, Number(ctx.surplus) || 0);
  let controllable = 0;
  let firmWh = 0;
  let tier = 0;
  const commands = [];

  const affordableStep = (steps, base, budget, lastIdx, hyst, minIdx) => {
    // highest step index >= minIdx whose (power - base) fits the budget,
    // allowing an extra `hyst` margin when holding at/below the last level.
    for (let i = steps.length - 1; i >= Math.max(minIdx, 0); i--) {
      const extra = steps[i].power - base;
      const margin = i <= lastIdx ? hyst : 0;
      if (extra <= budget + margin) return i;
    }
    return -1;
  };

  for (const a of sorted) {
    if (enabled[a.name] === false || a.enabled === false) {
      commands.push(off(a, 'disabled'));
      continue;
    }
    const s = a.name in soc ? soc[a.name] : a.soc;
    const lastIdx = a.name in last ? last[a.name] : -1;

    // SoC gating for EV-type assets
    if (a.socDriven && s != null && s >= a.socWish) {
      commands.push(off(a, 'soc full'));
      continue;
    }
    const must = a.socDriven && s != null && s < a.socMust;

    let base = -1; // forced base step index
    let baseP = 0;
    if (must) {
      base = 0;
      baseP = a.steps[0].power;
    }

    const idx = affordableStep(a.steps, baseP, remaining, lastIdx, a.hysteresis, Math.max(base, 0));
    let chosen = must ? Math.max(base, idx) : idx;

    if (chosen < 0) {
      commands.push(off(a, must ? 'must' : 'no surplus'));
      continue;
    }

    const power = a.steps[chosen].power;
    const fromSurplus = must ? Math.max(0, power - baseP) : power;
    remaining = Math.max(0, remaining - fromSurplus);
    controllable += power;
    if (must) firmWh += firmEnergy(a, s);
    tier += 1;
    commands.push({
      name: a.name,
      on: true,
      stepIndex: chosen,
      step: a.steps[chosen].label,
      power,
      reason: must ? 'must' : a.socDriven ? 'wish/surplus' : 'surplus',
    });
  }

  return {
    commands,
    controllablePower: round0(controllable),
    firmWh: round0(firmWh),
    remainingSurplus: round0(remaining),
    tier,
  };
}

module.exports = {
  DEFAULT_CONFIG,
  num,
  round0,
  parseSteps,
  parseAssets,
  firmEnergy,
  dispatch,
};
