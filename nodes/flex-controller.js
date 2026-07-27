'use strict';

const flex = require('../lib/flex');

module.exports = function (RED) {
  function FlexControllerNode(config) {
    RED.nodes.createNode(this, config);
    const node = this;

    const num = (v, d) => {
      const n = Number(v);
      return Number.isFinite(n) ? n : d;
    };
    const D = flex.DEFAULT_CONFIG;

    const assets = flex.parseAssets(config.assets && config.assets.length ? config.assets : D.assets);
    const cfg = {
      assets,
      socMinSteer: num(config.socMinSteer, D.socMinSteer),
      socHigh: num(config.socHigh, D.socHigh),
      batteryMaxCharge: num(config.batteryMaxCharge, D.batteryMaxCharge),
      chargeBand: num(config.chargeBand, D.chargeBand),
      marginUp: num(config.marginUp, D.marginUp),
      marginDown: num(config.marginDown, D.marginDown),
      maxStepW: num(config.maxStepW, D.maxStepW),
    };
    const tickInterval = num(config.tickInterval, 5);
    const vpOf = (name) => {
      const a = assets.find((x) => x.name === name);
      return a ? Math.max(1, a.voltage * a.phases) : 230;
    };

    // runtime inputs + state
    const inputs = { batteryW: 0, gridW: 0, soc: null, socByName: {}, connected: {}, actual: {}, enabled: {} };
    let setpoints = {};
    let battFresh = false; // a fresh battery reading arrived since the last ramp-up
    const lastSent = {}; // per-asset last command (JSON) for change detection
    for (const a of assets) if (a.soc != null) inputs.socByName[a.name] = a.soc;

    const emit = (send, incoming) => {
      inputs.allowRampUp = battFresh; // only ramp up after fresh battery feedback
      const r = flex.regulate({ setpoints }, inputs, cfg);
      setpoints = r.setpoints;
      if (r.steppedUp) battFresh = false; // consumed → wait for the next battery report

      const base = incoming ? { ...incoming } : {};
      const cmdMsg = { ...base, topic: 'flex/commands', payload: r.commands };
      const stateMsg = {
        ...base,
        topic: 'flex/state',
        payload: {
          headroom: r.headroom,
          reserve_charge: r.reserveCharge,
          controllable_power: r.controllablePower,
          firm_wh: r.firmWh,
          tier: r.tier,
          battery: inputs.batteryW,
          grid: inputs.gridW,
          soc: inputs.soc,
          ts: new Date().toISOString(),
        },
      };
      // one output per asset (config order), only on change
      const perAsset = assets.map((a) => {
        const c = r.commands.find((x) => x.name === a.name) || { name: a.name, on: false, power: 0 };
        const key = JSON.stringify(c);
        if (lastSent[a.name] === key) return null;
        lastSent[a.name] = key;
        return { ...base, topic: `flex/${a.name}`, payload: c };
      });
      send([cmdMsg, stateMsg, ...perAsset]);

      const on = r.commands.filter((c) => c.on).map((c) => `${c.name}:${c.step}`);
      node.status({
        fill: r.headroom > cfg.marginUp ? 'blue' : r.headroom < -cfg.marginDown ? 'yellow' : 'green',
        shape: 'dot',
        text: `headroom ${r.headroom}W → ${on.length ? on.join(',') : 'idle'} · firm ${(r.firmWh / 1000).toFixed(1)}kWh`,
      });
    };

    node.on('input', function (msg, send, done) {
      send = send || function () { node.send.apply(node, arguments); };
      done = done || function (err) { if (err) node.error(err, msg); };
      const topic = (msg.topic || '').toLowerCase();
      const p = msg.payload;
      try {
        switch (topic) {
          case 'battery':
            inputs.batteryW = Number(p) || 0;
            battFresh = true; // enables the next ramp-up step
            break;
          case 'grid':
          case 'meter':
            inputs.gridW = Number(p) || 0;
            break;
          case 'soc':
            inputs.soc = Number.isFinite(Number(p)) ? Number(p) : null;
            break;
          case 'carsoc':
          case 'evsoc': {
            const val = typeof p === 'number' ? p : Number(p && p.soc);
            const name = p && typeof p === 'object' ? p.name : undefined;
            for (const a of assets) {
              if (!a.socDriven) continue;
              if (name && a.name !== name) continue;
              inputs.socByName[a.name] = Number.isFinite(val) ? val : null;
            }
            break;
          }
          case 'connected':
          case 'plugged': {
            if (p && typeof p === 'object' && p.name !== undefined) {
              const v = p.connected !== undefined ? p.connected : p.plugged !== undefined ? p.plugged : p.value;
              inputs.connected[p.name] = v === true || v === 'on' || v === 'true' || v === 1 || v === '1';
            }
            break;
          }
          case 'actual': {
            // { name, amps } or { name, power } — actual draw of a controllable load
            if (p && typeof p === 'object' && p.name !== undefined) {
              const w = p.power !== undefined ? Number(p.power) : Number(p.amps) * vpOf(p.name);
              inputs.actual[p.name] = Number.isFinite(w) ? w : 0;
            }
            break;
          }
          case 'enable':
          case 'disable':
            inputs.enabled[typeof p === 'string' ? p : p && p.name] = topic === 'enable';
            break;
          case 'tick':
          case '':
          case 'recompute':
          default:
            break;
        }
        emit(send, msg);
        done();
      } catch (err) {
        done(err);
      }
    });

    let timer = null;
    if (tickInterval > 0) {
      timer = setInterval(() => {
        try {
          emit((...a) => node.send(...a), null);
        } catch (e) {
          node.error(`flex-controller tick: ${e.message}`);
        }
      }, tickInterval * 1000);
    }

    node.on('close', function () {
      if (timer) clearInterval(timer);
      node.status({});
    });
  }

  RED.nodes.registerType('flex-controller', FlexControllerNode);
};
