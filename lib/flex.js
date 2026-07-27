'use strict';

/**
 * Pure flex-control logic — a **balance-regulated** controller for the
 * controllable loads (EV charger, heat-pump boost, dump loads).
 *
 * Instead of computing a surplus and allocating it once (feed-forward), it
 * regulates on the measured power balance and nudges the loads incrementally,
 * by priority. The error signal is:
 *
 *     headroom = batteryPower + gridPower − batteryReserve(soc)
 *
 * where batteryPower is + charging / − discharging, gridPower is + export /
 * − import, and batteryReserve reserves charge power for the home battery based
 * on SoC. Because batteryPower + gridPower = PV − intrinsic − controllable, the
 * signal is independent of the planner's deliberate battery charge/discharge
 * (e.g. selling at a good price never appears as headroom), and it needs no
 * per-device metering — an unmetered heat-pump relay is handled automatically.
 *
 * Control law each tick:
 *   headroom >  marginUp   → raise the highest-priority load one step
 *   headroom < −marginDown → shed the lowest-priority active load first
 *   otherwise              → hold
 *
 * A critically-low EV (soc < socMust) that is connected is force-run (firm) and
 * its remaining energy is reported so the battery planner can reserve for it.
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
  // SoC-based battery charge reservation (W held back for the home battery)
  socMinSteer: 30, // below this SoC, reserve full charging → loads only run on surplus beyond it
  socHigh: 80, // at/above this SoC, drop the reservation (battery ~full)
  batteryMaxCharge: 10000, // inverter max battery charge power
  chargeBand: 4000, // normal-band battery charge reservation
  // regulator deadband + ramp
  marginUp: 150, // W of headroom before adding load
  marginDown: 150, // W of deficit before shedding load
  rampAmps: 1, // amps to raise a modulating load per step
  rampAmpsFast: 2, // amps per step when headroom is high
  fastStepHeadroom: 3000, // W of headroom above which the fast step is used
  assets: [
    {
      name: 'ev',
      priority: 1,
      modulate: true, // continuous current between min/max amps
      minAmps: 6,
      maxAmps: 16,
      voltage: 230,
      phases: 1,
      socDriven: true,
      socWish: 60,
      socMust: 40,
      capacityWh: 60000,
      targetSoc: 80,
      enabled: true,
    },
    {
      name: 'warmtepomp',
      priority: 2,
      steps: [{ label: 'boost', power: 1500 }],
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
      modulate: a.modulate === true,
      minAmps: Number.isFinite(num(a.minAmps)) ? num(a.minAmps) : 6,
      maxAmps: Number.isFinite(num(a.maxAmps)) ? num(a.maxAmps) : 16,
      voltage: Number.isFinite(num(a.voltage)) ? num(a.voltage) : 230,
      phases: Number.isFinite(num(a.phases)) ? num(a.phases) : 1,
      socDriven: a.socDriven === true,
      soc: a.soc === null || a.soc === undefined || a.soc === '' ? null : num(a.soc),
      socWish: Number.isFinite(num(a.socWish)) ? num(a.socWish) : 60,
      socMust: Number.isFinite(num(a.socMust)) ? num(a.socMust) : 40,
      capacityWh: Number.isFinite(num(a.capacityWh)) ? num(a.capacityWh) : 0,
      targetSoc: Number.isFinite(num(a.targetSoc)) ? num(a.targetSoc) : 80,
      enabled: a.enabled !== false,
    }))
    .filter((a) => a.name && (a.steps.length || a.modulate));
}

/** Firm energy (Wh) a must-charging EV still needs to reach its target. */
function firmEnergy(asset, soc) {
  if (!asset.socDriven || !asset.capacityWh || soc == null) return 0;
  return Math.max(0, ((asset.targetSoc - soc) / 100) * asset.capacityWh);
}

function vpOf(a) {
  return Math.max(1, a.voltage * a.phases);
}
function nominalPower(a) {
  return a.modulate ? a.maxAmps * vpOf(a) : a.steps.length ? a.steps[a.steps.length - 1].power : 0;
}
function commandedPower(a, sp) {
  if (!sp || !sp.on) return 0;
  return a.modulate ? (sp.amps || 0) * vpOf(a) : nominalPower(a);
}

/** SoC-dependent charge power reserved for the home battery. */
function batteryReserve(soc, cfg) {
  const c = { ...DEFAULT_CONFIG, ...cfg };
  if (soc == null) return c.chargeBand;
  if (soc < c.socMinSteer) return c.batteryMaxCharge;
  if (soc >= c.socHigh) return 0;
  return c.chargeBand;
}

/**
 * One regulation step.
 *
 * @param {object} prev    { setpoints: { name: {on, amps} } } (previous output)
 * @param {object} inputs  { batteryW, gridW, soc, socByName, connected, actual, enabled }
 * @param {object} cfg     see DEFAULT_CONFIG (incl. assets)
 * @returns {{commands, controllablePower, firmWh, headroom, reserveCharge, tier, setpoints}}
 */
function regulate(prev, inputs, cfg) {
  const c = { ...DEFAULT_CONFIG, ...cfg };
  const assets = parseAssets(c.assets);
  const sorted = [...assets].sort((a, b) => a.priority - b.priority);

  const soc = inputs.soc == null ? null : Number(inputs.soc);
  const batteryW = Number(inputs.batteryW) || 0;
  const gridW = Number(inputs.gridW) || 0;
  const connected = inputs.connected || {};
  const actual = inputs.actual || {};
  const socByName = inputs.socByName || {};
  const enabledByName = inputs.enabled || {};
  const prevSp = (prev && prev.setpoints) || {};

  const reserve = batteryReserve(soc, c);
  const headroom = batteryW + gridW - reserve;

  // 1) start from previous setpoints, apply hard constraints
  const sp = {};
  for (const a of sorted) {
    const p = prevSp[a.name] || { on: false, amps: 0 };
    const s = a.name in socByName ? socByName[a.name] : a.soc;
    // socDriven assets (EV) are treated as NOT connected until told otherwise
    const conn = a.name in connected ? connected[a.name] : !a.socDriven;

    if (a.enabled === false || enabledByName[a.name] === false) {
      sp[a.name] = { on: false, amps: 0, reason: 'disabled' };
    } else if (a.socDriven && !conn) {
      sp[a.name] = { on: false, amps: 0, reason: 'not connected' };
    } else if (a.socDriven && s != null && s >= a.socWish) {
      sp[a.name] = { on: false, amps: 0, reason: 'soc full' };
    } else if (a.socDriven && s != null && s < a.socMust) {
      // must: keep at least minAmps on (firm demand)
      sp[a.name] = { on: true, amps: a.modulate ? Math.max(a.minAmps, p.on ? p.amps : 0) : 0, reason: 'must' };
    } else {
      sp[a.name] = { on: !!p.on, amps: p.amps || 0, reason: p.on ? 'hold' : 'off' };
    }
  }

  // 2) incremental adjust — raise the highest-priority load ONE step (paced by
  // feedback), or shed the lowest-priority active load first on a deficit.
  let steppedUp = false;
  const allowRampUp = inputs.allowRampUp !== false; // the node gates this on fresh battery feedback
  if (allowRampUp && headroom > c.marginUp) {
    const step = headroom >= c.fastStepHeadroom ? c.rampAmpsFast : c.rampAmps;
    for (const a of sorted) {
      const ns = sp[a.name];
      if (['disabled', 'not connected', 'soc full'].includes(ns.reason)) continue;
      if (a.modulate) {
        const vp = vpOf(a);
        if (!ns.on) {
          if (headroom >= a.minAmps * vp) {
            sp[a.name] = { on: true, amps: a.minAmps, reason: ns.reason === 'must' ? 'must' : 'surplus' };
            steppedUp = true;
            break;
          }
          continue; // not enough surplus to start at min amps -> let a smaller load run
        }
        if (ns.amps >= a.maxAmps) continue; // at max -> let the next asset get surplus
        // wait until the charger has (roughly) reached the current command
        const actA = a.name in actual ? Math.round((Number(actual[a.name]) || 0) / vp) : ns.amps;
        if (actA < ns.amps - 1) break; // charger not caught up -> hold (keeps its priority)
        if (headroom < vp * step) break; // not enough surplus for the next amp(s)
        sp[a.name] = { on: true, amps: Math.min(a.maxAmps, ns.amps + step), reason: ns.reason === 'must' ? 'must' : 'surplus' };
        steppedUp = true;
        break;
      }
      // binary relay: turn on if off and it fits the headroom
      if (!ns.on && headroom >= nominalPower(a)) {
        sp[a.name] = { on: true, amps: 0, reason: 'surplus' };
        steppedUp = true;
        break;
      }
    }
  } else if (headroom < -c.marginDown) {
    for (let i = sorted.length - 1; i >= 0; i--) {
      const a = sorted[i];
      const ns = sp[a.name];
      if (!ns.on || ns.reason === 'must') continue; // never shed a firm EV
      if (a.modulate) {
        const vp = vpOf(a);
        const sub = Math.max(1, Math.ceil(-headroom / vp)); // shed enough to clear the deficit
        const na = ns.amps - sub;
        sp[a.name] = na < a.minAmps ? { on: false, amps: 0, reason: 'shed' } : { on: true, amps: na, reason: 'shed' };
        break;
      }
      sp[a.name] = { on: false, amps: 0, reason: 'shed' };
      break;
    }
  }

  // 3) build commands + totals
  const commands = [];
  let controllable = 0;
  let firmWh = 0;
  let tier = 0;
  for (const a of sorted) {
    const ns = sp[a.name];
    const cmdP = commandedPower(a, ns);
    const actP = a.name in actual ? Number(actual[a.name]) || 0 : cmdP;
    controllable += actP;
    if (ns.on) tier += 1;
    const s = a.name in socByName ? socByName[a.name] : a.soc;
    const conn = a.name in connected ? connected[a.name] : !a.socDriven;
    if (ns.reason === 'must' && conn) firmWh += firmEnergy(a, s);
    commands.push({
      name: a.name,
      on: ns.on,
      amps: a.modulate ? (ns.on ? ns.amps : 0) : undefined,
      step: a.modulate ? (ns.on ? `${ns.amps}A` : null) : ns.on ? 'on' : 'off',
      power: round0(cmdP),
      actual: round0(actP),
      reason: ns.reason,
    });
  }

  return {
    commands,
    controllablePower: round0(controllable),
    firmWh: round0(firmWh),
    headroom: round0(headroom),
    reserveCharge: round0(reserve),
    tier,
    steppedUp,
    setpoints: sp,
  };
}

module.exports = {
  DEFAULT_CONFIG,
  num,
  round0,
  parseSteps,
  parseAssets,
  firmEnergy,
  batteryReserve,
  regulate,
};
