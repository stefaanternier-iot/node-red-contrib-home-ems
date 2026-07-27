'use strict';

const status = require('../lib/status');

module.exports = function (RED) {
  function EmsStatusNode(config) {
    RED.nodes.createNode(this, config);
    const node = this;
    const byTopic = {};
    const opts = { priceField: config.priceField || 'auto', loadView: config.loadView || 'summary' };

    node.status({ fill: 'grey', shape: 'ring', text: 'wachten op data…' });

    node.on('input', function (msg, send, done) {
      done = done || function () {};
      try {
        if (msg.topic !== undefined) byTopic[msg.topic] = msg.payload;
        node.status(status.render(byTopic, opts));
        done();
      } catch (err) {
        done(err);
      }
    });

    node.on('close', function () {
      node.status({});
    });
  }

  RED.nodes.registerType('ems-status', EmsStatusNode);
};
