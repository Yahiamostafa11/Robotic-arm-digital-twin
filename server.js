/**
 * server.js
 * ============================================================================
 *  IoT Predictive Maintenance - backend
 * ============================================================================
 *
 *  [YAHIA] Reworked from Oday's original. Structure and stack are unchanged
 *  (Express + mqtt + mysql2), and every change is marked and justified below.
 *  The heavy lifting moved into lib/ so this file stays readable.
 *
 *  WHAT CHANGED AND WHY
 *
 *  1. The MQTT handler no longer awaits anything on the hot path.
 *     Original: parse -> maybe await an LLM call (1-3 s) -> await an INSERT.
 *     While the model was thinking, NO further telemetry was processed. A
 *     "predictive maintenance" system that stops recording precisely when a
 *     fault appears has failed at its one job. Now: parse, classify (µs),
 *     broadcast, queue the write, and fire the AI call off the path.
 *
 *  2. Classification moved out of this file into lib/status.js and is no
 *     longer done by the LLM. See the long comment there for the reasoning.
 *
 *  3. The AI call is gated on a confirmed STATE TRANSITION plus a cooldown,
 *     not on every anomalous packet.
 *
 *  4. Added the SSE stream, the static hosting of the React dashboard, and a
 *     watchdog that notices when a node goes silent. The original had no way
 *     to serve a frontend at all - express.static was never wired up.
 * ============================================================================
 */

const path = require('path');
const express = require('express');
const mqtt = require('mqtt');
require('dotenv').config();

const db = require('./database');
const { normalize } = require('./lib/normalize');
const { normalizeArm } = require('./lib/normalizeArm');
const status = require('./lib/status');
const bus = require('./lib/bus');
const store = require('./lib/store');
const alarms = require('./lib/alarms');
const ai = require('./lib/ai');
const apiRoutes = require('./routes/api');

const app = express();
app.use(express.json());

// ---------------------------------------------------------------------------
// [YAHIA] Serve the built React dashboard.
//
// The original never called express.static, so there was no way to reach a
// frontend even though the docs described one at localhost:3000. Build the UI
// with `npm run build:dashboard` and it is served from here - one process, one
// port, one thing to start on demo day.
// ---------------------------------------------------------------------------
const DASHBOARD_DIR = path.join(__dirname, 'dashboard', 'dist');
app.use(express.static(DASHBOARD_DIR));

app.use('/api', apiRoutes);

// ---------------------------------------------------------------------------
// MQTT ingest
// ---------------------------------------------------------------------------
const BROKER = process.env.MQTT_BROKER || 'mqtt://localhost:1883';
const TOPIC = process.env.MQTT_TOPIC || 'factory/motor/telemetry';
// [YAHIA] A separate topic for the arm/sensor rig, not a second shape on the
// motor's topic - see lib/normalizeArm.js's header for why. Same broker,
// same backend process, independent subscription.
const ARM_TOPIC = process.env.ARM_MQTT_TOPIC || 'factory/arm/telemetry';

const mqttClient = mqtt.connect(BROKER, {
  // [YAHIA] The original passed no options, so a broker that was not yet
  // running at startup produced an error and no useful diagnostics. These make
  // the failure mode obvious and self-healing.
  reconnectPeriod: 3000,
  connectTimeout: 10000,
  clientId: `pdm-backend-${process.pid}`,
});

mqttClient.on('connect', () => {
  console.log(`[mqtt] connected to ${BROKER}`);
  mqttClient.subscribe(TOPIC, (err) => {
    if (err) console.error(`[mqtt] subscribe to ${TOPIC} failed:`, err.message);
    else console.log(`[mqtt] subscribed to ${TOPIC}`);
  });
  mqttClient.subscribe(ARM_TOPIC, (err) => {
    if (err) console.error(`[mqtt] subscribe to ${ARM_TOPIC} failed:`, err.message);
    else console.log(`[mqtt] subscribed to ${ARM_TOPIC}`);
  });
});
mqttClient.on('reconnect', () => console.log('[mqtt] reconnecting...'));
mqttClient.on('error', (err) => console.error('[mqtt] error:', err.message));
mqttClient.on('offline', () => console.warn('[mqtt] broker offline'));

// [YAHIA] Shared by both topics: normalize -> classify -> broadcast -> queue
// -> (on transition) alarm + AI. `enqueueReading` is the one thing that
// differs per asset class (which table it lands in) - everything else is the
// exact same pipeline the motor node always had, now parameterised instead
// of duplicated.
function ingest(parsed, malformed, logTag, enqueueReading) {
  if (!parsed.ok) {
    // Do not log every bad message - a misconfigured publisher would flood the
    // terminal at the publish rate. Log the first, then every 100th.
    if (malformed.count++ % 100 === 0) {
      console.warn(`[mqtt] discarded malformed ${logTag} payload (#${malformed.count}): ${parsed.error}`);
    }
    return;
  }

  const reading = parsed.reading;
  const verdict = status.evaluate(reading);

  const enriched = {
    ...reading,
    status: verdict.status,
    status_reason: verdict.reason,
    status_instant: verdict.instant,
    // [YAHIA] status_reason is frozen at the moment the status was confirmed
    // (it is the rule that fired). The dashboard also wants the rule evaluated
    // against THIS reading, so the headline figure and the sentence under it
    // never quote different numbers.
    status_instant_reason: verdict.instantReason,
    status_pending: verdict.pending,
    status_pending_count: verdict.pendingCount,
    status_pending_needed: verdict.pendingNeeded,
  };

  // 1. Push to every open dashboard FIRST. Nothing downstream can delay it.
  bus.publishReading(enriched);

  // 2. Queue the durable write. Returns immediately; flushed in batches.
  enqueueReading(enriched);

  // 3. Announce a confirmed status change as its own event, so the UI can
  //    react (toast, sound, row highlight) without diffing the stream itself.
  if (verdict.transitioned) {
    console.log(`[status] ${reading.device_id}: ${verdict.previous} -> ${verdict.status} (${verdict.reason})`);
    bus.broadcast('status', {
      device_id: reading.device_id,
      status: verdict.status,
      previous: verdict.previous,
      reason: verdict.reason,
      at: new Date(),
    });

    // 4. Alarm handling. Separate from status on purpose: a status is a
    //    continuous property that vanishes when the condition does, while an
    //    alarm latches until a human acknowledges it. See lib/alarms.js.
    const alarmEvent = alarms.onStatusTransition(enriched, verdict);
    if (alarmEvent) {
      const { type, alarm } = alarmEvent;
      console.log(`[alarm] ${type.toUpperCase()} ${alarm.device_id} ${alarm.severity}: ${alarm.reason}`);
      bus.broadcast('alarm', { type, alarm, summary: alarms.summary() });

      // Persist. Not awaited on the ingest path - the operator must see the
      // alarm immediately whether or not MySQL is reachable.
      (async () => {
        if (type === 'raised') {
          const id = await store.saveAlarm(alarm);
          if (id) alarm.db_id = id;
        } else {
          await store.updateAlarm(alarm);
        }
      })().catch((e) => console.error('[alarm] persist failed:', e.message));
    }

    // 5. AI diagnosis, fired ONLY on a confirmed transition into a bad state,
    //    subject to the per-device cooldown inside lib/ai.js. Deliberately not
    //    awaited: a slow or failing model call must not touch ingest. The
    //    prompt itself is asset-aware (see lib/ai.js buildPrompt), so this is
    //    correct for the arm's current/voltage/acoustic fields too.
    if (verdict.status === 'WARNING' || verdict.status === 'CRITICAL') {
      ai.diagnose(enriched, verdict, { source: 'auto' })
        .then(async (diagnosis) => {
          if (!diagnosis) return;                // suppressed by cooldown
          // [YAHIA] Remember it in-process BEFORE attempting to store it, so
          // the dashboard still shows the assessment when MySQL is absent.
          bus.publishDiagnosis(diagnosis);
          await store.saveDiagnosis(diagnosis);
          console.log(`[ai] ${diagnosis.provider} diagnosed ${reading.device_id} in ${diagnosis.latency_ms} ms` +
                      (diagnosis.error ? ` (fell back: ${diagnosis.error})` : ''));
        })
        .catch((e) => console.error('[ai] unexpected failure:', e.message));
    }
  }
}

const malformedMotor = { count: 0 };
const malformedArm = { count: 0 };

mqttClient.on('message', (topic, message) => {
  // [YAHIA] Note: NOT an async handler any more. Everything on this path is
  // synchronous and completes in microseconds. Slow work is queued.
  if (topic === ARM_TOPIC) {
    ingest(normalizeArm(message), malformedArm, 'arm', store.enqueueArm);
  } else {
    ingest(normalize(message), malformedMotor, 'motor', store.enqueue);
  }
});

// ---------------------------------------------------------------------------
// [YAHIA] Node watchdog.
//
// Without this, a dead ESP32 looks exactly like a healthy one that simply is
// not vibrating: the last reading stays on screen, green, forever. For a
// condition-monitoring system that is the most dangerous possible UI state.
// If a device stops reporting we mark it offline and say so.
// ---------------------------------------------------------------------------
const OFFLINE_AFTER_MS = Number(process.env.DEVICE_OFFLINE_MS || 10000);
const offlineAnnounced = new Set();

setInterval(() => {
  const now = Date.now();
  for (const [deviceId, st] of Object.entries(status.snapshot())) {
    const silentFor = now - (st.lastSeen || 0);
    if (silentFor > OFFLINE_AFTER_MS && !offlineAnnounced.has(deviceId)) {
      offlineAnnounced.add(deviceId);
      console.warn(`[watchdog] ${deviceId} silent for ${Math.round(silentFor / 1000)} s`);
      bus.broadcast('device_offline', { device_id: deviceId, silent_ms: silentFor, at: new Date() });
    } else if (silentFor <= OFFLINE_AFTER_MS && offlineAnnounced.has(deviceId)) {
      offlineAnnounced.delete(deviceId);
      bus.broadcast('device_online', { device_id: deviceId, at: new Date() });
    }
  }
}, 5000).unref();

// ---------------------------------------------------------------------------
// [YAHIA] SPA fallback, LAST so it never shadows /api.
//
// Gotcha worth knowing: package.json pins Express ^5, where the old
// app.get('*', ...) wildcard throws at startup because path-to-regexp v8 no
// longer accepts a bare '*'. A pathless app.use() works on both 4 and 5.
// ---------------------------------------------------------------------------
app.use((req, res, next) => {
  if (req.method !== 'GET' || req.path.startsWith('/api')) return next();

  // [YAHIA] Do NOT serve index.html for anything that looks like a static
  // asset. A naive SPA fallback answers a missing /assets/app.css with 200 and
  // a page of HTML, so the browser reports no error and you get a silently
  // unstyled page with no clue why. Found this the hard way: a leftover
  // service worker from another localhost:3000 project was serving its own
  // cached HTML, and this fallback was quietly answering 200 to its asset
  // requests instead of the 404 that would have made the cause obvious.
  // Only extensionless paths are real SPA routes.
  if (/\.[a-z0-9]+$/i.test(req.path)) {
    return res.status(404).type('txt').send(`Not found: ${req.path}`);
  }

  res.sendFile(path.join(DASHBOARD_DIR, 'index.html'), (err) => {
    if (err) {
      res.status(404).send(
        'Dashboard has not been built yet. Run:  npm --prefix dashboard install && npm --prefix dashboard run build'
      );
    }
  });
});

// Express error handler, so a thrown route never kills the process.
app.use((err, req, res, next) => {
  console.error('[http]', err.message);
  res.status(500).json({ error: err.message });
});

// ---------------------------------------------------------------------------
const PORT = process.env.PORT || 3000;
store.start();

// [YAHIA] Rehydrate unresolved alarms from the database at startup. Without
// this, restarting the backend silently discards every alarm a technician has
// not yet acknowledged - which is the one category of information the alarm
// system exists to preserve.
store.openAlarms()
  .then((rows) => {
    if (rows.length) {
      alarms.hydrate(rows);
      console.log(`[alarm] restored ${rows.length} unresolved alarm(s) from the database`);
    }
  })
  .catch(() => { /* degraded mode: start with an empty alarm list */ });

const server = app.listen(PORT, () => {
  console.log(`[http] dashboard + API on http://localhost:${PORT}`);
  console.log(`[ai]   provider: ${ai.config.provider} (cooldown ${ai.config.cooldownMs / 1000}s)`);
  console.log(`[rules] warn >= ${status.thresholds.rmsWarn} g | critical >= ${status.thresholds.rmsCritical} g | crest warn >= ${status.thresholds.crestWarn}`);
});

// [YAHIA] Graceful shutdown - flush whatever is still buffered instead of
// losing the last couple of seconds of telemetry on every Ctrl-C.
async function shutdown(signal) {
  console.log(`\n[${signal}] shutting down...`);
  server.close();
  mqttClient.end(true);
  await store.stop();
  try { await db.end(); } catch (_) {}
  process.exit(0);
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
