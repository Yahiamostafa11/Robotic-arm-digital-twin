/**
 * lib/bus.js
 * ----------------------------------------------------------------------------
 * [YAHIA] In-process fan-out hub + Server-Sent Events transport.
 *
 * WHY SSE AND NOT POLLING
 * The project docs specify a browser setInterval polling /api/telemetry every
 * 500 ms. With one dashboard open that is 172,800 HTTP requests a day, each
 * running a SELECT against the telemetry table, to deliver data that arrives
 * once per second - so most requests return something the browser already has,
 * and a genuinely new reading waits up to 500 ms to be seen. SSE inverts it:
 * the MQTT handler pushes to every open browser the instant a reading lands.
 * One TCP connection per client, zero database load, sub-millisecond latency.
 *
 * WHY SSE AND NOT WEBSOCKETS
 * The browser never sends anything upstream on this channel - commands go over
 * normal POST routes. SSE is one-directional, is plain HTTP (so it survives
 * proxies and needs no extra dependency), and reconnects automatically in the
 * browser with no client code. WebSockets would be a dependency and a
 * reconnection state machine bought for nothing.
 *
 * The hub also keeps a short in-memory ring buffer per device so a newly
 * opened dashboard can paint a populated chart immediately, before its history
 * request comes back from MySQL.
 */

'use strict';

const RING_SIZE = Number(process.env.LIVE_BUFFER_SIZE || 900);   // 15 min at 1 Hz
const HEARTBEAT_MS = Number(process.env.SSE_HEARTBEAT_MS || 15000);

/** @type {Set<{res: import('http').ServerResponse, id: number, device: string|null}>} */
const clients = new Set();
let clientSeq = 0;

/** device_id -> array of recent enriched readings (oldest first) */
const rings = new Map();
/** device_id -> most recent enriched reading */
const latest = new Map();

/**
 * device_id -> recent AI diagnoses, newest first.
 *
 * [YAHIA] These are also written to MySQL, so why keep them here too? Because
 * the automatic diagnosis is the headline feature, and without this it is
 * invisible to anyone running the system the way it runs out of the box.
 *
 * The sequence that exposed it: a fault appears, the status transitions, a
 * diagnosis is generated and stored — but with no MySQL configured the store
 * fails silently by design, and the SSE stream only carries events that
 * happened while a browser was already open. Open the dashboard a minute later
 * and the AI panel reads "No assessment yet" under a CRITICAL banner, which is
 * both wrong and the exact opposite of reassuring.
 *
 * Bounded and in-process, like the reading ring above: history still belongs
 * to the database, this is just enough to keep the panel honest.
 */
const diagnoses = new Map();
const DIAGNOSIS_RING = Number(process.env.DIAGNOSIS_BUFFER_SIZE || 20);

function ringFor(deviceId) {
  if (!rings.has(deviceId)) rings.set(deviceId, []);
  return rings.get(deviceId);
}

/** Record a reading and push it to every interested SSE client. */
function publishReading(enriched) {
  const ring = ringFor(enriched.device_id);
  ring.push(enriched);
  // Bounded on purpose. An unbounded array here is a slow memory leak that
  // only shows up after the process has been running for a day - i.e. exactly
  // during a long demo.
  if (ring.length > RING_SIZE) ring.splice(0, ring.length - RING_SIZE);

  latest.set(enriched.device_id, enriched);
  broadcast('reading', enriched);
}

/** Push an arbitrary named event (status change, ai result, node offline...). */
function broadcast(event, payload) {
  if (clients.size === 0) return;
  const frame = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const c of clients) {
    // Only send device-scoped events to clients watching that device (or all).
    if (c.device && payload && payload.device_id && payload.device_id !== c.device) continue;
    try {
      c.res.write(frame);
    } catch (e) {
      // A client that has gone away throws on write. Drop it rather than
      // letting the error propagate into the MQTT handler and kill ingest.
      removeClient(c);
    }
  }
}

function removeClient(c) {
  clients.delete(c);
  try { c.res.end(); } catch (_) { /* already closed */ }
}

/**
 * Attach an Express response as an SSE client.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @param {string|null} device  optional device filter
 */
function subscribe(req, res, device = null) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    // Without this, nginx and most reverse proxies buffer the stream and the
    // dashboard appears frozen for 30+ seconds at a time. Harmless locally,
    // essential the moment this sits behind anything.
    'X-Accel-Buffering': 'no',
  });

  // Tell the browser's EventSource how fast to reconnect if we drop.
  res.write('retry: 3000\n\n');

  const client = { res, id: ++clientSeq, device };
  clients.add(client);

  // Immediately hand the new client everything needed to render a full
  // dashboard on first paint, so it never shows an empty chart while waiting
  // for the first live reading (which could be a whole second away).
  const seed = {
    devices: [...latest.keys()],
    latest: Object.fromEntries(latest),
    history: device
      ? { [device]: ringFor(device) }
      : Object.fromEntries([...rings].map(([k, v]) => [k, v.slice(-RING_SIZE)])),
    // Recent assessments, so a dashboard opened after a fault appeared shows
    // the diagnosis that was already generated instead of "no assessment yet".
    diagnoses: device
      ? { [device]: diagnoses.get(device) || [] }
      : Object.fromEntries(diagnoses),
    // Outstanding alarms, so a browser opened at 8am immediately shows the
    // 3am alarm nobody acknowledged - which is the entire point of latching.
    alarms: {
      summary: require('./alarms').summary(device),
      outstanding: require('./alarms').outstanding(device),
    },
  };
  res.write(`event: snapshot\ndata: ${JSON.stringify(seed)}\n\n`);

  // Comment-frame heartbeat. Keeps intermediaries from closing an idle
  // connection, and lets the browser notice a dead backend quickly.
  const hb = setInterval(() => {
    try { res.write(`: ping ${Date.now()}\n\n`); }
    catch (_) { clearInterval(hb); removeClient(client); }
  }, HEARTBEAT_MS);

  req.on('close', () => {
    clearInterval(hb);
    removeClient(client);
  });

  return client;
}

/** Remember a diagnosis and push it to every open dashboard. */
function publishDiagnosis(diagnosis) {
  if (!diagnosis || !diagnosis.device_id) return;
  const arr = diagnoses.get(diagnosis.device_id) || [];
  arr.unshift(diagnosis);
  if (arr.length > DIAGNOSIS_RING) arr.length = DIAGNOSIS_RING;
  diagnoses.set(diagnosis.device_id, arr);
  broadcast('diagnosis', diagnosis);
}

const getLatest = (deviceId) => (deviceId ? latest.get(deviceId) : Object.fromEntries(latest));
const getRing = (deviceId) => ringFor(deviceId).slice();
const getDiagnoses = (deviceId) => (diagnoses.get(deviceId) || []).slice();
const listDevices = () => [...latest.keys()];
const clientCount = () => clients.size;

module.exports = {
  subscribe, publishReading, publishDiagnosis, broadcast,
  getLatest, getRing, getDiagnoses, listDevices, clientCount,
};
