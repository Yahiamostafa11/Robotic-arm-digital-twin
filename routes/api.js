/**
 * routes/api.js
 * ----------------------------------------------------------------------------
 * [YAHIA] All HTTP surface for the dashboard, in one router so server.js keeps
 * a minimal diff against Oday's original.
 *
 *   GET  /api/health              backend + broker + database liveness
 *   GET  /api/config              thresholds and AI provider, so the UI can
 *                                 display the rules instead of hardcoding them
 *   GET  /api/devices             known devices with their live status
 *   GET  /api/latest              latest reading per device (or ?device=)
 *   GET  /api/history             downsampled time series for the chart
 *   GET  /api/stream              SSE - the live channel
 *   GET  /api/diagnostics         past AI diagnoses for a device
 *   POST /api/diagnose            ask for a diagnosis now (technician button)
 */

'use strict';

const express = require('express');
const bus = require('../lib/bus');
const store = require('../lib/store');
const status = require('../lib/status');
const alarms = require('../lib/alarms');
const ai = require('../lib/ai');

const router = express.Router();

/** Wrap an async handler so a rejected promise becomes a 500 instead of an
 *  unhandled rejection that takes the whole process down. */
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

// ---------------------------------------------------------------------------
router.get('/health', (req, res) => {
  res.json({
    ok: true,
    uptime_s: Math.round(process.uptime()),
    sse_clients: bus.clientCount(),
    devices: bus.listDevices(),
    database: store.health(),
    ai: ai.config,
  });
});

// The dashboard renders the actual threshold values next to the reading, so a
// viewer can see WHY something is amber without reading the source. Serving
// them from here means changing .env changes the UI too - the numbers can
// never drift out of sync between backend and frontend.
router.get('/config', (req, res) => {
  res.json({
    thresholds: status.thresholds,
    ai: ai.config,
    // [YAHIA] web_video_server usually runs on the ROS2 machine, not this
    // backend's host - could be a different box entirely (e.g. WSL2/Linux
    // running Gazebo while this serves the dashboard on Windows). Same
    // "never hardcode it in the frontend" rule as the thresholds above:
    // unset by default so the dashboard panel explains how to configure it
    // rather than silently pointing at a URL that does not exist here.
    simStream: {
      baseUrl: process.env.SIM_STREAM_URL || null,
      topic: process.env.SIM_STREAM_TOPIC || '/arm_camera/image_raw',
    },
  });
});

// ---------------------------------------------------------------------------
router.get('/devices', wrap(async (req, res) => {
  const live = status.snapshot();
  const liveIds = bus.listDevices();

  let persisted = [];
  try { persisted = await store.devices(); }
  catch (_) { /* degraded mode: fall back to live-only */ }

  const byId = new Map();
  for (const row of persisted) {
    byId.set(row.device_id, {
      device_id: row.device_id,
      last_seen: row.last_seen,
      readings: Number(row.readings),
      is_simulated: !!row.is_simulated,
      status: 'UNKNOWN',
      online: false,
    });
  }
  for (const id of liveIds) {
    const latest = bus.getLatest(id);
    const st = live[id];
    byId.set(id, {
      ...(byId.get(id) || { device_id: id, readings: null }),
      device_id: id,
      last_seen: latest?.received_at ?? byId.get(id)?.last_seen ?? null,
      is_simulated: !!latest?.is_simulated,
      status: st?.confirmed ?? 'UNKNOWN',
      status_reason: st?.confirmedReason ?? null,
      online: st ? Date.now() - st.lastSeen < 10000 : false,
    });
  }
  res.json([...byId.values()]);
}));

// ---------------------------------------------------------------------------
router.get('/latest', (req, res) => {
  const device = req.query.device;
  if (device) {
    const r = bus.getLatest(device);
    if (!r) return res.status(404).json({ error: `no live reading for ${device}` });
    return res.json(r);
  }
  res.json(bus.getLatest());
});

// ---------------------------------------------------------------------------
router.get('/history', wrap(async (req, res) => {
  const device = req.query.device;
  if (!device) return res.status(400).json({ error: 'device query parameter is required' });

  const minutes = Math.min(1440, Math.max(1, Number(req.query.minutes) || 15));
  const maxPoints = Math.min(2000, Math.max(50, Number(req.query.maxPoints) || 600));

  try {
    const data = await store.history(device, { minutes, maxPoints });
    // If the database has nothing yet (fresh install, or degraded mode) fall
    // back to the in-memory ring so the chart still paints something true.
    if (data.points.length === 0) {
      const ring = bus.getRing(device);
      return res.json({
        device_id: device, since: null, bucket_seconds: 1, source: 'memory',
        points: ring.map((r) => ({ ...r, t: r.received_at })),
      });
    }
    res.json({ ...data, source: 'database' });
  } catch (err) {
    const ring = bus.getRing(device);
    res.json({
      device_id: device, since: null, bucket_seconds: 1, source: 'memory',
      warning: `database unavailable (${err.message}); showing in-memory buffer only`,
      points: ring.map((r) => ({ ...r, t: r.received_at })),
    });
  }
}));

// ---------------------------------------------------------------------------
// The live channel.
router.get('/stream', (req, res) => {
  bus.subscribe(req, res, req.query.device || null);
});

// ---------------------------------------------------------------------------
// [YAHIA] Arm/sensor rig. Mirrors /history and /devices above but reads from
// arm_telemetry - a separate table, separate asset class. /latest and
// /stream need no arm-specific equivalent: bus.js is already keyed by
// device_id regardless of asset type, so an arm device's live reading and
// SSE events already flow through the existing generic routes.
router.get('/arm/history', wrap(async (req, res) => {
  const device = req.query.device;
  if (!device) return res.status(400).json({ error: 'device query parameter is required' });

  const minutes = Math.min(1440, Math.max(1, Number(req.query.minutes) || 15));
  const maxPoints = Math.min(2000, Math.max(50, Number(req.query.maxPoints) || 600));

  try {
    const data = await store.armHistory(device, { minutes, maxPoints });
    if (data.points.length === 0) {
      const ring = bus.getRing(device);
      return res.json({
        device_id: device, since: null, bucket_seconds: 1, source: 'memory',
        points: ring.map((r) => ({ ...r, t: r.received_at })),
      });
    }
    res.json({ ...data, source: 'database' });
  } catch (err) {
    const ring = bus.getRing(device);
    res.json({
      device_id: device, since: null, bucket_seconds: 1, source: 'memory',
      warning: `database unavailable (${err.message}); showing in-memory buffer only`,
      points: ring.map((r) => ({ ...r, t: r.received_at })),
    });
  }
}));

router.get('/arm/devices', wrap(async (req, res) => {
  let persisted = [];
  try { persisted = await store.armDevices(); }
  catch (_) { /* degraded mode: fall back to live-only */ }

  const live = status.snapshot();
  const byId = new Map();
  for (const row of persisted) {
    byId.set(row.device_id, {
      device_id: row.device_id, last_seen: row.last_seen,
      readings: Number(row.readings), is_simulated: !!row.is_simulated,
      status: 'UNKNOWN', online: false,
    });
  }
  for (const id of bus.listDevices()) {
    const latest = bus.getLatest(id);
    if (!latest || latest.asset_type !== 'arm') continue;
    const st = live[id];
    byId.set(id, {
      ...(byId.get(id) || { device_id: id, readings: null }),
      device_id: id,
      last_seen: latest.received_at ?? byId.get(id)?.last_seen ?? null,
      is_simulated: !!latest.is_simulated,
      status: st?.confirmed ?? 'UNKNOWN',
      status_reason: st?.confirmedReason ?? null,
      online: st ? Date.now() - st.lastSeen < 10000 : false,
    });
  }
  res.json([...byId.values()]);
}));

// ---------------------------------------------------------------------------
router.get('/diagnostics', wrap(async (req, res) => {
  const device = req.query.device;
  if (!device) return res.status(400).json({ error: 'device query parameter is required' });

  // [YAHIA] Merge the durable record with the in-process ring, deduplicating
  // on the trigger timestamp. Either source alone has a hole: the database is
  // absent in degraded mode, and memory is empty after a backend restart.
  const inMemory = bus.getDiagnoses(device);
  let persisted = [];
  try {
    persisted = await store.diagnostics(device, req.query.limit);
  } catch (_) { /* degraded mode: memory only */ }

  const seen = new Set(inMemory.map((d) => new Date(d.triggered_at).getTime()));
  const merged = [...inMemory, ...persisted.filter((d) => !seen.has(new Date(d.triggered_at).getTime()))]
    .sort((a, b) => new Date(b.triggered_at) - new Date(a.triggered_at))
    .slice(0, Math.min(100, Math.max(1, Number(req.query.limit) || 20)));

  res.json(merged);
}));

// ---------------------------------------------------------------------------
// Manual diagnosis: the technician's "explain this" button.
router.post('/diagnose', wrap(async (req, res) => {
  const device = req.body?.device || req.query.device;
  if (!device) return res.status(400).json({ error: 'device is required' });

  const reading = bus.getLatest(device);
  if (!reading) {
    return res.status(409).json({
      error: `no live reading for ${device} - the node is not currently publishing`,
    });
  }

  const remaining = ai.cooldownRemainingMs(device);
  // force=true is allowed here because a human explicitly asked, but we still
  // surface the cooldown so the UI can show a countdown rather than silently
  // making the user wait.
  const force = req.body?.force !== false;
  if (remaining > 0 && !force) {
    return res.status(429).json({ error: 'cooling down', retry_in_ms: remaining });
  }

  const verdict = { status: reading.status, reason: reading.status_reason };
  const diagnosis = await ai.diagnose(reading, verdict, { source: 'manual', force });
  if (!diagnosis) return res.status(429).json({ error: 'cooling down', retry_in_ms: remaining });

  bus.publishDiagnosis(diagnosis);
  await store.saveDiagnosis(diagnosis);
  res.json(diagnosis);
}));

// ---------------------------------------------------------------------------
// Alarms
// ---------------------------------------------------------------------------

/** Everything the banner needs in one call. */
router.get('/alarms', wrap(async (req, res) => {
  const device = req.query.device || null;
  res.json({
    summary: alarms.summary(device),
    outstanding: alarms.outstanding(device),
    recent: alarms.list({ device, limit: Number(req.query.limit) || 50 }),
    config: alarms.config,
  });
}));

/** Full history, database-backed, for the report. */
router.get('/alarms/history', wrap(async (req, res) => {
  try {
    res.json(await store.alarmHistory(req.query.device || null, req.query.limit));
  } catch (_) {
    // Degraded mode: the in-memory ring is all we have, and it is still true.
    res.json(alarms.list({ device: req.query.device || null, limit: 50 }));
  }
}));

/**
 * Acknowledge. This is the human closing the loop, and it is the only thing
 * that silences the audible alarm - acknowledging does NOT clear the
 * condition, it records that somebody saw it.
 */
router.post('/alarms/ack', wrap(async (req, res) => {
  const who = (req.body?.by || 'operator').toString();

  if (req.body?.all) {
    const changed = alarms.acknowledgeAll(who);
    await Promise.all(changed.map((a) => store.updateAlarm(a).catch(() => {})));
    bus.broadcast('alarm', { type: 'acknowledged', alarms: changed, summary: alarms.summary() });
    return res.json({ acknowledged: changed.length, summary: alarms.summary() });
  }

  const id = req.body?.id;
  if (!id) return res.status(400).json({ error: 'id (or all: true) is required' });

  const alarm = alarms.acknowledge(id, who);
  if (!alarm) return res.status(404).json({ error: `no alarm ${id}` });

  await store.updateAlarm(alarm).catch(() => {});
  bus.broadcast('alarm', { type: 'acknowledged', alarms: [alarm], summary: alarms.summary() });
  res.json({ alarm, summary: alarms.summary() });
}));

module.exports = router;
