'use strict';

const fs = require('fs');
const path = require('path');
const { XMLParser } = require('fast-xml-parser');
const entsoe = require('../lib/entsoe');

// Keep element text as strings; the lib's num() handles number parsing.
const xmlParser = new XMLParser({
  ignoreAttributes: true,
  parseTagValue: false,
  trimValues: true,
});

module.exports = function (RED) {
  function EntsoePricesNode(config) {
    RED.nodes.createNode(this, config);
    const node = this;

    const num = (v, d) => {
      const n = Number(v);
      return Number.isFinite(n) ? n : d;
    };
    const D = entsoe.DEFAULT_CONFIG;

    const cfg = {
      inDomain: (config.inDomain || D.inDomain).trim(),
      documentType: config.documentType || D.documentType,
      processType: config.processType || D.processType,
      tomorrowAfterHour: num(config.tomorrowAfterHour, D.tomorrowAfterHour),
      retryMinutes: num(config.retryMinutes, D.retryMinutes),

      energyFactor: num(config.energyFactor, D.energyFactor),
      energyAdder: num(config.energyAdder, D.energyAdder),
      energyMultiplier: num(config.energyMultiplier, D.energyMultiplier),

      netNormal: num(config.netNormal, D.netNormal),
      netNight: num(config.netNight, D.netNight),
      useNight: config.useNight === true || config.useNight === 'true',
      nightStart: num(config.nightStart, D.nightStart),
      nightEnd: num(config.nightEnd, D.nightEnd),

      taxes: num(config.taxes, D.taxes),

      injectionFactor: num(config.injectionFactor, D.injectionFactor),
      injectionAdder: num(config.injectionAdder, D.injectionAdder),

      forecastPriceField: config.forecastPriceField || D.forecastPriceField,
      forecastHours: num(config.forecastHours, D.forecastHours),
    };

    const tickInterval = num(config.tickInterval, 60); // seconds; 0 = disabled
    const apiBase = config.apiBase || 'https://web-api.tp.entsoe.eu/api';

    // --- persistent cache (survives restart -> fewer API calls) -----------
    const userDir = (RED.settings && RED.settings.userDir) || '.';
    const cacheFile = path.join(userDir, `entsoe-prices-${node.id}.json`);

    let state = { pricesByDate: {}, lastFetchAt: 0, lastFetchOk: false, lastError: null };
    try {
      if (fs.existsSync(cacheFile)) {
        const loaded = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
        if (loaded && loaded.pricesByDate) state = { ...state, ...loaded };
      }
    } catch (err) {
      node.warn(`entsoe-prices: could not read cache: ${err.message}`);
    }

    const saveCache = () => {
      try {
        fs.writeFileSync(cacheFile, JSON.stringify(state));
      } catch (err) {
        node.warn(`entsoe-prices: could not write cache: ${err.message}`);
      }
    };

    const token = () =>
      (node.credentials && node.credentials.token) || process.env.ENTSOE_TOKEN || '';

    // --- fetch + parse ----------------------------------------------------
    async function doFetch(nowMs) {
      if (!token()) {
        state.lastError = 'no ENTSO-E token (set it on the node or ENTSOE_TOKEN env)';
        node.error(state.lastError);
        return false;
      }
      const { periodStart, periodEnd } = entsoe.periodBounds(nowMs);
      const url = entsoe.buildRequestUrl({
        apiBase,
        token: token(),
        inDomain: cfg.inDomain,
        documentType: cfg.documentType,
        processType: cfg.processType,
        periodStart,
        periodEnd,
      });

      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 30000);
      try {
        const res = await fetch(url, { signal: ctrl.signal });
        const text = await res.text();
        state.lastFetchAt = nowMs;

        if (!res.ok) {
          state.lastError = `HTTP ${res.status}`;
          node.warn(`entsoe-prices: fetch failed (HTTP ${res.status})`);
          return false;
        }

        const obj = xmlParser.parse(text);
        if (obj.Acknowledgement_MarketDocument) {
          const reason =
            obj.Acknowledgement_MarketDocument.Reason &&
            obj.Acknowledgement_MarketDocument.Reason.text;
          state.lastError = `ENTSO-E: ${reason || 'no matching data'}`;
          node.warn(`entsoe-prices: ${state.lastError}`);
          return false;
        }

        const { hourly } = entsoe.parsePublication(obj.Publication_MarketDocument);
        if (!hourly.length) {
          state.lastError = 'no price points in response';
          node.warn(`entsoe-prices: ${state.lastError}`);
          return false;
        }

        const byDate = entsoe.splitByDate(hourly);
        state.pricesByDate = entsoe.pruneByDate(
          { ...state.pricesByDate, ...byDate },
          nowMs
        );
        state.lastFetchOk = true;
        state.lastError = null;
        saveCache();
        return true;
      } catch (err) {
        state.lastFetchAt = nowMs;
        state.lastError = err.message;
        node.warn(`entsoe-prices: fetch error: ${err.message}`);
        return false;
      } finally {
        clearTimeout(timer);
      }
    }

    // --- emit -------------------------------------------------------------
    function emit(send, incoming) {
      const nowMs = Date.now();
      const hourly = entsoe.combinedHourly(state.pricesByDate, nowMs);
      const buckets = entsoe.enrich(hourly, cfg);

      const cur = entsoe.currentBucket(buckets, nowMs);
      const fore = entsoe.upcoming(buckets, nowMs, cfg.forecastHours);

      const base = incoming ? { ...incoming } : {};

      const currentMsg = { ...base, topic: 'price/current', payload: cur || null };
      const forecastMsg = { ...base, topic: 'prices', payload: fore };
      send([currentMsg, forecastMsg]);

      // node status
      if (cur) {
        node.status({
          fill: 'green',
          shape: 'dot',
          text: `afname ${cur.afname_cent_kwh} / inject ${cur.injectie_cent_kwh} c€/kWh · ${fore.length}h`,
        });
      } else if (state.lastError) {
        node.status({ fill: 'red', shape: 'ring', text: state.lastError });
      } else {
        node.status({ fill: 'yellow', shape: 'ring', text: 'no price for current hour' });
      }
    }

    // --- tick: maybe fetch, then emit ------------------------------------
    let running = false;
    async function tick(send, incoming, force) {
      if (running) return; // avoid overlapping fetches
      running = true;
      try {
        const nowMs = Date.now();
        const decision = force
          ? { fetch: true, reason: 'forced refresh' }
          : entsoe.needFetch(state, nowMs, cfg);
        if (decision.fetch) {
          node.status({ fill: 'blue', shape: 'dot', text: `fetching (${decision.reason})` });
          await doFetch(nowMs);
        }
        emit(send, incoming);
      } finally {
        running = false;
      }
    }

    // --- input handling ---------------------------------------------------
    node.on('input', function (msg, send, done) {
      send = send || function () { node.send.apply(node, arguments); };
      done = done || function (err) { if (err) node.error(err, msg); };
      const topic = (msg.topic || '').toLowerCase();
      let p;
      if (topic === 'emit') {
        emit(send, msg); // never touches the API
        p = Promise.resolve();
      } else if (topic === 'refresh' || topic === 'fetch') {
        p = tick(send, msg, true);
      } else {
        p = tick(send, msg, false); // tick|poll|'' -> maybe fetch + emit
      }
      Promise.resolve(p).then(() => done()).catch((err) => done(err));
    });

    // --- internal timer + startup kick -----------------------------------
    let timer = null;
    if (tickInterval > 0) {
      timer = setInterval(() => {
        tick((...a) => node.send(...a), null, false).catch((e) =>
          node.error(`entsoe-prices tick: ${e.message}`)
        );
      }, tickInterval * 1000);
    }
    // initial kick shortly after deploy
    const kick = setTimeout(() => {
      tick((...a) => node.send(...a), null, false).catch((e) =>
        node.error(`entsoe-prices init: ${e.message}`)
      );
    }, 1500);

    node.on('close', function () {
      if (timer) clearInterval(timer);
      clearTimeout(kick);
      node.status({});
    });
  }

  RED.nodes.registerType('entsoe-prices', EntsoePricesNode, {
    credentials: {
      token: { type: 'password' },
    },
  });
};
