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
    let evEnabled = true; // global EV-charging switch (holiday toggle)
    try {
      if (fs.existsSync(cacheFile)) {
        const loaded = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
        if (loaded && loaded.state) state = load.ensureState(loaded.state);
        if (loaded && Array.isArray(loaded.components) && loaded.components.length) {
          components = load.parseComponents(loaded.components);
        }
        if (loaded && typeof loaded.evEnabled === 'boolean') evEnabled = loaded.evEnabled;
      }
    } catch (err) {
      node.warn(`load-forecast: could not read cache: ${err.message}`);
    }
    const saveCache = () => {
      try {
        fs.writeFileSync(cacheFile, JSON.stringify({ state, components, evEnabled }));
      } catch (err) {
        node.warn(`load-forecast: could not write cache: ${err.message}`);
      }
    };

    // --- emit helpers -----------------------------------------------------
    const currentMsg = (incoming) => ({
      ...(incoming ? { ...incoming } : {}),
      topic: 'load/current',
      payload: load.currentSummary(state, components, Date.now(), evEnabled),
    });
    const forecastMsg = (incoming) => ({
      ...(incoming ? { ...incoming } : {}),
      topic: 'load',
      payload: load.forecast(state, components, Date.now(), cfg, evEnabled),
    });

    const setStatus = () => {
      const fc = load.forecast(state, components, Date.now(), cfg, evEnabled);
      const peak = fc.reduce((m, b) => Math.max(m, b.worst), 0);
      const learnedHours = ['week', 'weekend'].reduce(
        (s, dt) => s + state.profile[dt].filter((b) => b.count > 0).length,
        0
      );
      const ev = load.evStatus(components, evEnabled);
      const evTxt = ev.length ? ` · ev ${ev.map((e) => `${e.name}:${e.tier}`).join(',')}` : '';
      node.status({
        fill: 'green',
        shape: 'dot',
        text: `load ${load.round0(state.currentLoad)}W · fc peak ${(peak / 1000).toFixed(1)}kW${evTxt}`,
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
            // update/add a single component by name: { name, enabled?, power?, soc?, ... }
            const upd = msg.payload || {};
            const idx = components.findIndex((c) => c.name === upd.name);
            if (idx >= 0) components[idx] = load.parseComponents([{ ...components[idx], ...upd }])[0];
            else components.push(load.parseComponents([upd])[0]);
            saveCache();
            setStatus();
            send([currentMsg(msg), forecastMsg(msg)]);
            break;
          }

          case 'enable':
          case 'disable': {
            // toggle any component on/off by name (e.g. pool, a specific car).
            // payload: the component name (string) or { name }.
            const on = topic === 'enable';
            const p = msg.payload;
            const name = typeof p === 'string' ? p : p && p.name;
            const idx = components.findIndex((c) => c.name === name);
            if (idx >= 0) {
              components[idx].enabled = on;
              saveCache();
            } else {
              node.warn(`load-forecast: ${topic} unknown component "${name}"`);
            }
            setStatus();
            send([currentMsg(msg), forecastMsg(msg)]);
            break;
          }

          case 'carsoc':
          case 'evsoc': {
            // set the car SoC: { name, soc } for one, or a bare number for all SoC-driven loads
            const p = msg.payload;
            const soc = typeof p === 'number' ? p : Number(p && p.soc);
            const name = p && typeof p === 'object' ? p.name : undefined;
            let hit = false;
            for (const c of components) {
              if (!c.socDriven) continue;
              if (name && c.name !== name) continue;
              c.soc = Number.isFinite(soc) ? soc : null;
              hit = true;
            }
            if (!hit) node.warn(`load-forecast: carsoc had no matching SoC-driven load (name: ${name})`);
            saveCache();
            setStatus();
            send([currentMsg(msg), forecastMsg(msg)]);
            break;
          }

          case 'evcharging':
          case 'ev': {
            // global EV switch (dashboard / holiday). payload boolean or on/off.
            const p = msg.payload;
            evEnabled = p === true || p === 'on' || p === 'true' || p === 1 || p === '1';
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
