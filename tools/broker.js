/**
 * tools/broker.js
 * ----------------------------------------------------------------------------
 * [YAHIA] A local MQTT broker in ~20 lines, so the whole system can be
 * demonstrated with `npm run broker` and nothing else installed.
 *
 * The project plan assumes Eclipse Mosquitto is installed and running as a
 * Windows service. That is fine on the machine where it was set up, and it is
 * one more thing to install, configure and firewall on every other machine -
 * including whichever one you end up presenting from. This removes that
 * dependency for development and for the demo.
 *
 * It is NOT a replacement for Mosquitto in the real deployment: no
 * authentication, no TLS, no persistence, no bridging. Use Mosquitto when the
 * ESP32 hardware is talking to it over the lab network; use this when you are
 * working from the simulator.
 */

'use strict';

const net = require('net');
const aedes = require('aedes')();

const PORT = Number(process.env.MQTT_PORT || 1883);

const server = net.createServer(aedes.handle);

aedes.on('client', (c) => console.log(`[broker] + ${c.id}`));
aedes.on('clientDisconnect', (c) => console.log(`[broker] - ${c.id}`));
aedes.on('publish', (packet, client) => {
  if (client) console.log(`[broker] ${client.id} -> ${packet.topic} (${packet.payload.length} B)`);
});

server.listen(PORT, () => {
  console.log(`[broker] MQTT listening on mqtt://localhost:${PORT}`);
  console.log('[broker] development use only - no auth, no TLS, no persistence');
});
