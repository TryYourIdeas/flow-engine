// Preloaded (NODE_OPTIONS=--require) into every process the end-to-end harness
// starts: refuses any TCP connection that does not stay on this machine, so a
// forgotten setting cannot send an email or call a real service.
'use strict';
const net = require('node:net');
const fs = require('node:fs');

const LOCAL =
  /^(localhost|127\.\d+\.\d+\.\d+|::1|::ffff:127\.\d+\.\d+\.\d+|0\.0\.0\.0|::)$|\.localhost$/i;
const connect = net.Socket.prototype.connect;

net.Socket.prototype.connect = function (...args) {
  // net.connect() passes its normalised arguments as one array.
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  let host;
  if (first && typeof first === 'object') {
    if (!first.path) host = first.host || 'localhost';
  } else if (typeof first === 'number' || /^\d+$/.test(String(first))) {
    host = typeof args[1] === 'string' ? args[1] : 'localhost';
  }
  if (host !== undefined && !LOCAL.test(host)) {
    if (process.env.E2E_EGRESS_LOG) {
      fs.appendFileSync(
        process.env.E2E_EGRESS_LOG,
        `${process.env.E2E_SERVICE || '?'} ${host}\n`,
      );
    }
    const error = new Error(`e2e: outbound connection to ${host} refused`);
    error.code = 'ECONNREFUSED';
    process.nextTick(() => this.destroy(error));
    return this;
  }
  return connect.apply(this, args);
};
