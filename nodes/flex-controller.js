'use strict';

const flex = require('../lib/flex');

module.exports = function (RED) {
  function FlexControllerNode(config) {
    RED.nodes.createNode(this, config);
    const node = this;

    const assets = flex.parseAssets(config.assets && config.assets.length ? config.assets : flex.DEFAULT_CONFIG.assets);
    const surplusSource = config.surplusSource || flex.DEFAULT_CONFIG.surplusSource;
    const tickInterval = Number(config.tickInterval);

    // runtime state
    const socByName = {};
    const enabledByName = {};
    const lastStep = {};
    let surplus = 0;
    let prodNow = null;
    let loadNow = null;

    for (const a of assets) socByName[a.name] = a.soc;

    const currentSurplus = () => {
      if (surplusSource === 'compute' && prodNow != null && loadNow != null) {
        return Math.max(0, prodNow - loadNow);
      }
      return surplus;
    };

    const compute = () =>
      flex.dispatch(assets, { surplus: currentSurplus(), soc: socByName, enabled: enabledByName, last: lastStep });

    const emit = (send, incoming) => {
      const r = compute();
      for (const c of r.commands) lastStep[c.name] = c.stepIndex; // hysteresis memory

      const base = incoming ? { ...incoming } : {};
      const cmdMsg = { ...base, topic: 'flex/commands', payload: r.commands };
      const stateMsg = {
        ...base,
        topic: 'flex/state',
        payload: {
          surplus: currentSurplus(),
          controllable_power: r.controllablePower,
          firm_wh: r.firmWh,
          remaining_surplus: r.remainingSurplus,
          tier: r.tier,
          ts: new Date().toISOString(),
        },
      };
      send([cmdMsg, stateMsg]);

      const on = r.commands.filter((c) => c.on).map((c) => `${c.name}:${c.step}`);
      node.status({
        fill: r.tier > 0 ? 'blue' : 'grey',
        shape: 'dot',
        text: `surplus ${flex.round0(currentSurplus())}W → ${on.length ? on.join(',') : 'idle'} · firm ${(r.firmWh / 1000).toFixed(1)}kWh`,
      });
    };

    node.on('input', function (msg, send, done) {
      send = send || function () { node.send.apply(node, arguments); };
      done = done || function (err) { if (err) node.error(err, msg); };
      const topic = (msg.topic || '').toLowerCase();
      try {
        switch (topic) {
          case 'surplus':
            surplus = Number(msg.payload) || 0;
            emit(send, msg);
            break;
          case 'production':
          case 'pv':
            prodNow = Number(msg.payload);
            emit(send, msg);
            break;
          case 'load':
          case 'consumption':
            loadNow = Number(msg.payload);
            emit(send, msg);
            break;
          case 'carsoc':
          case 'soc': {
            const p = msg.payload;
            const val = typeof p === 'number' ? p : Number(p && p.soc);
            const name = p && typeof p === 'object' ? p.name : undefined;
            for (const a of assets) {
              if (!a.socDriven) continue;
              if (name && a.name !== name) continue;
              socByName[a.name] = Number.isFinite(val) ? val : null;
            }
            emit(send, msg);
            break;
          }
          case 'enable':
          case 'disable':
            enabledByName[typeof msg.payload === 'string' ? msg.payload : msg.payload && msg.payload.name] =
              topic === 'enable';
            emit(send, msg);
            break;
          case 'tick':
          case '':
          case 'recompute':
          default:
            emit(send, msg);
            break;
        }
        done();
      } catch (err) {
        done(err);
      }
    });

    let timer = null;
    if (Number.isFinite(tickInterval) && tickInterval > 0) {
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
