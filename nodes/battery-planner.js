'use strict';

const planner = require('../lib/planner');

module.exports = function (RED) {
  function BatteryPlannerNode(config) {
    RED.nodes.createNode(this, config);
    const node = this;

    // --- Resolve configuration (editor values are strings) ---------------
    const num = (v, d) => {
      const n = Number(v);
      return Number.isFinite(n) ? n : d;
    };

    const cfg = {
      minSoc: num(config.minSoc, planner.DEFAULT_CONFIG.minSoc),
      resumeSoc: num(config.resumeSoc, planner.DEFAULT_CONFIG.resumeSoc),
      dischargePower: num(config.dischargePower, planner.DEFAULT_CONFIG.dischargePower),

      enableThreshold: config.enableThreshold !== false,
      priceThreshold: num(config.priceThreshold, planner.DEFAULT_CONFIG.priceThreshold),

      enableRank: config.enableRank !== false,
      rankMode: config.rankMode || planner.DEFAULT_CONFIG.rankMode,
      topNHours: num(config.topNHours, planner.DEFAULT_CONFIG.topNHours),
      percentile: num(config.percentile, planner.DEFAULT_CONFIG.percentile),
      forecastWindow: num(config.forecastWindow, planner.DEFAULT_CONFIG.forecastWindow),

      combine: config.combine || planner.DEFAULT_CONFIG.combine,

      useNetForecast: config.useNetForecast !== false,
      batteryCapacityWh: num(config.batteryCapacityWh, planner.DEFAULT_CONFIG.batteryCapacityWh),
      netHorizonHours: num(config.netHorizonHours, planner.DEFAULT_CONFIG.netHorizonHours),
      loadField: config.loadField || planner.DEFAULT_CONFIG.loadField,
    };

    const timeField = config.timeField || 'start';
    const valueField = config.valueField || 'value';
    const outputProperty = config.outputProperty || 'payload';
    // Only emit when the mode changes (default), or on every trigger.
    const emitOnChange = config.emitOnChange !== false;

    // --- Persistent state across messages ---------------------------------
    let state = { soc: null, prices: [], latch: false, production: [], load: [], externalReserveWh: 0 };
    let lastMode = null;

    const setStatus = (result) => {
      const socTxt = result.soc === null ? '?' : `${result.soc}%`;
      const floor = result.net ? ` floor ${result.net.injectFloor}%` : '';
      if (result.mode === 'passive') {
        node.status({
          fill: 'yellow',
          shape: 'dot',
          text: `passive / inject ${Math.abs(result.setpoint)}W (soc ${socTxt}${floor})`,
        });
      } else {
        node.status({
          fill: 'green',
          shape: 'dot',
          text: `self_use (soc ${socTxt}${floor})`,
        });
      }
    };

    const evaluate = (send, incoming) => {
      const result = planner.decide(state, cfg, Date.now());
      state.latch = result.latch;
      setStatus(result);

      if (emitOnChange && result.mode === lastMode) return;
      lastMode = result.mode;

      const msg = incoming ? { ...incoming } : {};
      RED.util.setMessageProperty(
        msg,
        outputProperty,
        {
          mode: result.mode,
          setpoint: result.setpoint,
          injecting: result.injecting,
          soc: result.soc,
          price: result.price,
          net: result.net,
          reason: result.reason,
          ts: new Date().toISOString(),
        },
        true
      );
      msg.topic = 'battery-mode';
      send(msg);
    };

    node.on('input', function (msg, send, done) {
      // Back-compat for Node-RED < 1.0
      send = send || function () { node.send.apply(node, arguments); };
      done = done || function (err) { if (err) node.error(err, msg); };

      try {
        const topic = (msg.topic || '').toLowerCase();

        switch (topic) {
          case 'prices':
          case 'price':
            state.prices = planner.normalizePrices(msg.payload, timeField, valueField);
            if (state.prices.length === 0) {
              node.warn('battery-planner: received "prices" but no valid buckets were parsed');
            }
            evaluate(send, msg);
            break;

          case 'soc':
          case 'battery':
            state.soc = Number(msg.payload);
            if (!Number.isFinite(state.soc)) {
              node.warn(`battery-planner: "soc" payload is not a number: ${msg.payload}`);
              state.soc = null;
            }
            evaluate(send, msg);
            break;

          case 'production':
          case 'pv':
            state.production = Array.isArray(msg.payload) ? msg.payload : [];
            evaluate(send, msg);
            break;

          case 'load':
          case 'consumption':
            state.load = Array.isArray(msg.payload) ? msg.payload : [];
            evaluate(send, msg);
            break;

          case 'reserve': {
            // firm flexible demand (Wh) from the flex-controller — number, or
            // { firm_wh } / { controllable... } object.
            const p = msg.payload;
            state.externalReserveWh = typeof p === 'number' ? p : Number(p && (p.firm_wh !== undefined ? p.firm_wh : p.wh)) || 0;
            evaluate(send, msg);
            break;
          }

          case 'tick':
          case '':
          case 'recompute':
            evaluate(send, msg);
            break;

          default:
            node.warn(`battery-planner: unknown topic "${msg.topic}" (expected prices|soc|production|load|reserve|tick)`);
        }

        done();
      } catch (err) {
        done(err);
      }
    });

    node.on('close', function () {
      node.status({});
    });
  }

  RED.nodes.registerType('battery-planner', BatteryPlannerNode);
};
