'use strict';

const fs = require('fs');
const path = require('path');
const pv = require('../lib/pv');

module.exports = function (RED) {
  function PvForecastNode(config) {
    RED.nodes.createNode(this, config);
    const node = this;

    const num = (v, d) => {
      const n = Number(v);
      return Number.isFinite(n) ? n : d;
    };
    const D = pv.DEFAULT_CONFIG;

    const cfg = {
      provider: config.provider || D.provider,
      latitude: num(config.latitude, D.latitude),
      longitude: num(config.longitude, D.longitude),
      systemEfficiency: num(config.systemEfficiency, D.systemEfficiency),
      inverterAcMax: num(config.inverterAcMax, D.inverterAcMax),
      refreshHours: num(config.refreshHours, D.refreshHours),
      retryMinutes: num(config.retryMinutes, D.retryMinutes),
      forecastDays: num(config.forecastDays, D.forecastDays),
      forecastHours: num(config.forecastHours, D.forecastHours),
    };
    const planes = pv.parsePlanes(config.planes);
    const tickInterval = num(config.tickInterval, 300); // seconds; 0 = disabled

    const apiKey = () => (node.credentials && node.credentials.apiKey) || process.env.FORECAST_SOLAR_KEY || '';

    // --- persistent cache -------------------------------------------------
    const userDir = (RED.settings && RED.settings.userDir) || '.';
    const cacheFile = path.join(userDir, `pv-forecast-${node.id}.json`);
    let state = { buckets: [], lastFetchAt: 0, lastFetchOk: false, lastError: null };
    try {
      if (fs.existsSync(cacheFile)) {
        const loaded = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
        if (loaded && Array.isArray(loaded.buckets)) state = { ...state, ...loaded };
      }
    } catch (err) {
      node.warn(`pv-forecast: could not read cache: ${err.message}`);
    }
    const saveCache = () => {
      try {
        fs.writeFileSync(cacheFile, JSON.stringify(state));
      } catch (err) {
        node.warn(`pv-forecast: could not write cache: ${err.message}`);
      }
    };

    // --- fetch a single plane --------------------------------------------
    async function fetchPlane(plane) {
      const url =
        cfg.provider === 'forecast-solar'
          ? pv.buildForecastSolarUrl({
              lat: cfg.latitude,
              lon: cfg.longitude,
              tilt: plane.tilt,
              azimuth: plane.azimuth,
              kwp: plane.kwp,
              apiKey: apiKey(),
            })
          : pv.buildOpenMeteoUrl({
              lat: cfg.latitude,
              lon: cfg.longitude,
              tilt: plane.tilt,
              azimuth: plane.azimuth,
              forecastDays: cfg.forecastDays,
            });

      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 30000);
      try {
        const res = await fetch(url, { signal: ctrl.signal });
        const json = await res.json().catch(() => null);
        if (!res.ok) {
          const reason = (json && (json.reason || (json.message && json.message.text))) || `HTTP ${res.status}`;
          throw new Error(reason);
        }
        if (json && json.error) throw new Error(json.reason || 'provider error');
        return cfg.provider === 'forecast-solar'
          ? pv.parseForecastSolar(json)
          : pv.parseOpenMeteo(json, plane, cfg);
      } finally {
        clearTimeout(timer);
      }
    }

    // --- fetch all planes + merge ----------------------------------------
    async function doFetch(nowMs) {
      if (!planes.length) {
        state.lastError = 'no planes configured';
        node.error(state.lastError);
        return false;
      }
      try {
        const perPlane = await Promise.all(planes.map((p) => fetchPlane(p)));
        const merged = pv.mergePlanes(perPlane);
        if (!merged.length) throw new Error('empty forecast');
        state.buckets = pv.enrich(merged, cfg);
        state.lastFetchAt = nowMs;
        state.lastFetchOk = true;
        state.lastError = null;
        saveCache();
        return true;
      } catch (err) {
        state.lastFetchAt = nowMs;
        state.lastError = err.message;
        node.warn(`pv-forecast: fetch failed: ${err.message}`);
        return false;
      }
    }

    // --- emit -------------------------------------------------------------
    function emit(send, incoming) {
      const nowMs = Date.now();
      const buckets = state.buckets || [];
      const cur = pv.currentBucket(buckets, nowMs);
      const fore = pv.upcoming(buckets, nowMs, cfg.forecastHours);

      const base = incoming ? { ...incoming } : {};
      const currentMsg = {
        ...base,
        topic: 'pv/current',
        payload: cur
          ? {
              ...cur,
              wh_rest_today: pv.sumWhRestOfToday(buckets, nowMs),
              wh_forecast_total: pv.sumWh(fore),
            }
          : null,
      };
      const forecastMsg = { ...base, topic: 'production', payload: fore };
      send([currentMsg, forecastMsg]);

      if (cur) {
        node.status({
          fill: 'green',
          shape: 'dot',
          text: `now ${cur.watts}W · next ${fore.length}h ≈ ${(pv.sumWh(fore) / 1000).toFixed(1)}kWh`,
        });
      } else if (state.lastError) {
        node.status({ fill: 'red', shape: 'ring', text: state.lastError });
      } else {
        node.status({ fill: 'yellow', shape: 'ring', text: 'no data for current hour' });
      }
    }

    // --- tick -------------------------------------------------------------
    let running = false;
    async function tick(send, incoming, force) {
      if (running) return;
      running = true;
      try {
        const nowMs = Date.now();
        const decision = force ? { fetch: true, reason: 'forced' } : pv.needFetch(state, nowMs, cfg);
        if (decision.fetch) {
          node.status({ fill: 'blue', shape: 'dot', text: `fetching (${decision.reason})` });
          await doFetch(nowMs);
        }
        emit(send, incoming);
      } finally {
        running = false;
      }
    }

    // --- input ------------------------------------------------------------
    node.on('input', function (msg, send, done) {
      send = send || function () { node.send.apply(node, arguments); };
      done = done || function (err) { if (err) node.error(err, msg); };
      const topic = (msg.topic || '').toLowerCase();
      let p;
      if (topic === 'emit') {
        emit(send, msg);
        p = Promise.resolve();
      } else if (topic === 'refresh' || topic === 'fetch') {
        p = tick(send, msg, true);
      } else {
        p = tick(send, msg, false);
      }
      Promise.resolve(p).then(() => done()).catch((err) => done(err));
    });

    // --- timers -----------------------------------------------------------
    let timer = null;
    if (tickInterval > 0) {
      timer = setInterval(() => {
        tick((...a) => node.send(...a), null, false).catch((e) => node.error(`pv-forecast tick: ${e.message}`));
      }, tickInterval * 1000);
    }
    const kick = setTimeout(() => {
      tick((...a) => node.send(...a), null, false).catch((e) => node.error(`pv-forecast init: ${e.message}`));
    }, 1500);

    node.on('close', function () {
      if (timer) clearInterval(timer);
      clearTimeout(kick);
      node.status({});
    });
  }

  RED.nodes.registerType('pv-forecast', PvForecastNode, {
    credentials: {
      apiKey: { type: 'password' }, // optional (forecast.solar personal/pro)
    },
  });
};
