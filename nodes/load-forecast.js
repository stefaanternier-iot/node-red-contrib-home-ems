'use strict';

const fs = require('fs');
const path = require('path');
const load = require('../lib/load');

module.exports = function (RED) {
  function LoadForecastNode(config) {
    RED.nodes.createNode(this, config);
    const node = this;

    const num = (v, d) => {
      const n = Number(v);
      return Number.isFinite(n) ? n : d;
    };
    const D = load.DEFAULT_CONFIG;

    const cfg = {
      alpha: num(config.alpha, D.alpha),
      bandK: num(config.bandK, D.bandK),
      defaultBaseload: num(config.defaultBaseload, D.defaultBaseload),
      defaultSpreadFrac: num(config.defaultSpreadFrac, D.defaultSpreadFrac),
      forecastHours: num(config.forecastHours, D.forecastHours),
    };
    const tickInterval = num(config.tickInterval, 60); // seconds; 0 = disabled

    // components: config baseline, overridable at runtime
    let components = load.parseComponents(config.components && config.components.length ? config.components : D.components);

    // --- persistent state (learned profile + components) ------------------
    const userDir = (RED.settings && RED.settings.userDir) || '.';
    const cacheFile = path.join(userDir, `load-forecast-${node.id}.json`);
    let state = load.makeState();
    try {
      if (fs.existsSync(cacheFile)) {
        const loaded = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
        if (loaded && loaded.state) state = load.ensureState(loaded.state);
        if (loaded && Array.isArray(loaded.components) && loaded.components.length) {
          components = load.parseComponents(loaded.components);
        }
      }
    } catch (err) {
      node.warn(`load-forecast: could not read cache: ${err.message}`);
    }
    const saveCache = () => {
      try {
        fs.writeFileSync(cacheFile, JSON.stringify({ state, components }));
      } catch (err) {
        node.warn(`load-forecast: could not write cache: ${err.message}`);
      }
    };

    // --- emit helpers -----------------------------------------------------
    const currentMsg = (incoming) => ({
      ...(incoming ? { ...incoming } : {}),
      topic: 'load/current',
      payload: load.currentSummary(state, components, Date.now()),
    });
    const forecastMsg = (incoming) => ({
      ...(incoming ? { ...incoming } : {}),
      topic: 'load',
      payload: load.forecast(state, components, Date.now(), cfg),
    });

    const setStatus = () => {
      const fc = load.forecast(state, components, Date.now(), cfg);
      const peak = fc.reduce((m, b) => Math.max(m, b.worst), 0);
      const learnedHours = ['week', 'weekend'].reduce(
        (s, dt) => s + state.profile[dt].filter((b) => b.count > 0).length,
        0
      );
      node.status({
        fill: 'green',
        shape: 'dot',
        text: `load ${load.round0(state.currentLoad)}W · fc peak ${(peak / 1000).toFixed(1)}kW · learned ${learnedHours}/48h`,
      });
    };

    // --- input ------------------------------------------------------------
    node.on('input', function (msg, send, done) {
      send = send || function () { node.send.apply(node, arguments); };
      done = done || function (err) { if (err) node.error(err, msg); };
      const topic = (msg.topic || '').toLowerCase();

      try {
        switch (topic) {
          case 'measure':
          case 'power': {
            const l = load.computeLoad(msg.payload);
            const folded = load.ingest(state, l, Date.now(), components, cfg);
            if (folded) saveCache();
            setStatus();
            send([currentMsg(msg), null]); // only the current output on each measurement
            break;
          }

          case 'component': {
            // update/add a single component by name: { name, enabled?, power?, startHour?, endHour?, kind?, days? }
            const upd = msg.payload || {};
            const idx = components.findIndex((c) => c.name === upd.name);
            if (idx >= 0) components[idx] = { ...components[idx], ...load.parseComponents([{ ...components[idx], ...upd }])[0] };
            else components.push(load.parseComponents([upd])[0]);
            saveCache();
            setStatus();
            send([currentMsg(msg), forecastMsg(msg)]);
            break;
          }

          case 'components': {
            // replace the whole list
            components = load.parseComponents(msg.payload);
            saveCache();
            setStatus();
            send([currentMsg(msg), forecastMsg(msg)]);
            break;
          }

          case 'reset':
            state = load.makeState();
            saveCache();
            setStatus();
            send([currentMsg(msg), forecastMsg(msg)]);
            break;

          case 'emit':
          case 'tick':
          case '':
          default:
            setStatus();
            send([currentMsg(msg), forecastMsg(msg)]);
            break;
        }
        done();
      } catch (err) {
        done(err);
      }
    });

    // --- internal tick ----------------------------------------------------
    let timer = null;
    if (tickInterval > 0) {
      timer = setInterval(() => {
        try {
          setStatus();
          node.send([currentMsg(null), forecastMsg(null)]);
        } catch (e) {
          node.error(`load-forecast tick: ${e.message}`);
        }
      }, tickInterval * 1000);
    }

    node.on('close', function () {
      if (timer) clearInterval(timer);
      saveCache();
      node.status({});
    });
  }

  RED.nodes.registerType('load-forecast', LoadForecastNode);
};
