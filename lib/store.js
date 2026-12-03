/**
 * lib/store.js
 * ----------------------------------------------------------------------------
 * [YAHIA] Persistence. Buffered writes on the way in, downsampled reads on the
 * way out.
 *
 * TWO PROBLEMS THIS SOLVES
 *
 * 1. The write path must never stall ingest.
 *    The original code awaited a single-row INSERT inside the MQTT message
 *    handler. One slow query, one lock, one dropped connection, and telemetry
 *    stops being processed - including the SSE broadcast, so the dashboard
 *    freezes because the DATABASE is slow, which the user experiences as "the
 *    live view is broken". Here, readings go into an in-memory buffer that is
 *    flushed as a single multi-row INSERT on a timer. The broadcast happens
 *    first and does not wait for MySQL at all.
 *
 * 2. The read path must not ship 86,400 rows to a browser.
 *    At 1 Hz a device produces 86,400 rows a day. "Show me the last 6 hours"
 *    is 21,600 points into a chart that is maybe 1,200 pixels wide - 18 points
 *    per pixel, all of which the browser draws and then throws away. The
 *    history query buckets server-side instead.
 *
 * DEGRADED MODE
 * If MySQL is unreachable the system stays UP: live streaming, status
 * evaluation and AI diagnosis all keep working from memory, and only history
 * is unavailable. On demo day a database problem should cost you the history
 * panel, not the whole dashboard.
 */

'use strict';

const pool = require('../database');

const FLUSH_MS   = Number(process.env.DB_FLUSH_MS || 2000);
const MAX_BUFFER = Number(process.env.DB_MAX_BUFFER || 500);

let buffer = [];
let dbHealthy = true;
let lastDbError = null;
let writtenRows = 0;
let droppedRows = 0;

function noteDbError(err, context) {
  if (dbHealthy) {
    // Log the transition only. Logging every failed flush at 1 Hz fills the
    // terminal and hides everything else that matters during a demo.
    console.error(`[store] DEGRADED - ${context}: ${err.message}`);
  }
  dbHealthy = false;
  lastDbError = { at: new Date(), context, message: err.message };
}

function noteDbOk() {
  if (!dbHealthy) console.log('[store] database recovered');
  dbHealthy = true;
  lastDbError = null;
}

/** Queue an enriched reading. Never throws, never awaits. */
function enqueue(enriched) {
  buffer.push(enriched);
  if (buffer.length > MAX_BUFFER) {
    // Bounded buffer. If MySQL has been down for a while, drop the OLDEST
    // rows rather than growing without limit until the process dies. Losing
    // old history is recoverable; an OOM kill mid-demo is not.
    droppedRows += buffer.length - MAX_BUFFER;
    buffer = buffer.slice(-MAX_BUFFER);
  }
}

const INSERT_SQL = `
  INSERT INTO sensor_telemetry
    (device_id, vibration_x, vibration_y, vibration_z, temperature, current, sound_level,
     anomaly_detected, vibration_rms, vibration_peak, crest_factor, rms_x, rms_y, rms_z,
     sample_count, sample_rate_hz, window_ms, schema_version, is_simulated,
     status, status_reason)
  VALUES ?`;

function rowFor(r) {
  return [
    r.device_id,
    // Legacy columns keep receiving values so anything already written
    // against the v1 schema continues to work unchanged.
    r.rms_x, r.rms_y, r.rms_z, r.imu_temp_c, r.current, r.sound_level,
    r.status === 'WARNING' || r.status === 'CRITICAL' ? 1 : 0,
    r.vibration_rms, r.vibration_peak, r.crest_factor, r.rms_x, r.rms_y, r.rms_z,
    r.sample_count, r.sample_rate_hz, r.window_ms, r.schema_version,
    r.is_simulated ? 1 : 0,
    r.status, (r.status_reason || '').slice(0, 120),
  ];
}

async function flush() {
  if (buffer.length === 0) return;
  const batch = buffer;
  buffer = [];
  try {
    await pool.query(INSERT_SQL, [batch.map(rowFor)]);
    writtenRows += batch.length;
    noteDbOk();
  } catch (err) {
    noteDbError(err, 'telemetry flush');
    // Put them back at the front so a transient failure does not lose data,
    // but let the bounded-buffer rule above cap the damage if it persists.
    buffer = batch.concat(buffer).slice(-MAX_BUFFER);
  }
}

// ---------------------------------------------------------------------------
// [YAHIA] Arm/sensor rig telemetry - a second buffered-write path, same
// shape of solution as the motor's, into a separate table (arm_telemetry).
// Sharing dbHealthy/lastDbError with the motor path on purpose: there is one
// MySQL instance behind both, so one health signal for "is the database up"
// is the honest model - forking it per table would let the dashboard show
// two different answers to the same question.
// ---------------------------------------------------------------------------
let armBuffer = [];
let armWrittenRows = 0;
let armDroppedRows = 0;

function enqueueArm(enriched) {
  armBuffer.push(enriched);
  if (armBuffer.length > MAX_BUFFER) {
    armDroppedRows += armBuffer.length - MAX_BUFFER;
    armBuffer = armBuffer.slice(-MAX_BUFFER);
  }
}

const ARM_INSERT_SQL = `
  INSERT INTO arm_telemetry
    (device_id, vibration_rms, vibration_peak, crest_factor, rms_x, rms_y, rms_z,
     sample_count, sample_rate_hz, window_ms, current_a, bus_voltage_v,
     surface_temp_c, acoustic_level, servo_base_deg, servo_pitch_deg, servo_gripper_deg,
     schema_version, is_simulated, status, status_reason)
  VALUES ?`;

function armRowFor(r) {
  return [
    r.device_id, r.vibration_rms, r.vibration_peak, r.crest_factor, r.rms_x, r.rms_y, r.rms_z,
    r.sample_count, r.sample_rate_hz, r.window_ms, r.current_a, r.bus_voltage_v,
    r.surface_temp_c, r.acoustic_level, r.servo_base_deg, r.servo_pitch_deg, r.servo_gripper_deg,
    r.schema_version, r.is_simulated ? 1 : 0, r.status, (r.status_reason || '').slice(0, 120),
  ];
}

async function flushArm() {
  if (armBuffer.length === 0) return;
  const batch = armBuffer;
  armBuffer = [];
  try {
    await pool.query(ARM_INSERT_SQL, [batch.map(armRowFor)]);
    armWrittenRows += batch.length;
    noteDbOk();
  } catch (err) {
    noteDbError(err, 'arm telemetry flush');
    armBuffer = batch.concat(armBuffer).slice(-MAX_BUFFER);
  }
}

/** Same downsampling policy as history(): RMS/peak/crest as before, plus
 *  current/voltage averaged (they are slower-moving than a vibration peak,
 *  so smoothing them over the bucket does not hide anything the way
 *  averaging a vibration peak would) and servo angles as the last value in
 *  the bucket (a mean angle mid-sweep is meaningless; what it was headed to
 *  is what matters for the mirror). */
async function armHistory(deviceId, { minutes = 15, maxPoints = 600 } = {}) {
  const since = new Date(Date.now() - minutes * 60_000);
  const rawPoints = minutes * 60;
  const bucketSec = Math.max(1, Math.ceil(rawPoints / maxPoints));

  const [rows] = await pool.query(
    `SELECT
        FROM_UNIXTIME(FLOOR(UNIX_TIMESTAMP(timestamp)/?)*?)  AS t,
        AVG(vibration_rms)   AS vibration_rms,
        MAX(vibration_peak)  AS vibration_peak,
        MAX(crest_factor)    AS crest_factor,
        AVG(current_a)       AS current_a,
        AVG(bus_voltage_v)   AS bus_voltage_v,
        AVG(surface_temp_c)  AS surface_temp_c,
        AVG(acoustic_level)  AS acoustic_level,
        MAX(is_simulated)    AS is_simulated,
        COUNT(*)             AS n,
        MAX(CASE status WHEN 'CRITICAL' THEN 3 WHEN 'WARNING' THEN 2 WHEN 'NORMAL' THEN 1 ELSE 0 END) AS status_rank
     FROM arm_telemetry
     WHERE device_id = ? AND timestamp >= ?
     GROUP BY t
     ORDER BY t ASC`,
    [bucketSec, bucketSec, deviceId, since]
  );
  noteDbOk();

  const RANK_NAME = { 3: 'CRITICAL', 2: 'WARNING', 1: 'NORMAL', 0: 'UNKNOWN' };
  return {
    device_id: deviceId,
    since,
    bucket_seconds: bucketSec,
    points: rows.map((r) => ({
      t: r.t,
      vibration_rms: r.vibration_rms === null ? null : Number(r.vibration_rms),
      vibration_peak: r.vibration_peak === null ? null : Number(r.vibration_peak),
      crest_factor: r.crest_factor === null ? null : Number(r.crest_factor),
      current_a: r.current_a === null ? null : Number(r.current_a),
      bus_voltage_v: r.bus_voltage_v === null ? null : Number(r.bus_voltage_v),
      surface_temp_c: r.surface_temp_c === null ? null : Number(r.surface_temp_c),
      acoustic_level: r.acoustic_level === null ? null : Number(r.acoustic_level),
      is_simulated: !!r.is_simulated,
      status: RANK_NAME[r.status_rank] || 'UNKNOWN',
      n: Number(r.n),
    })),
  };
}

async function armDevices() {
  const [rows] = await pool.query(
    `SELECT device_id, MAX(timestamp) AS last_seen, COUNT(*) AS readings, MAX(is_simulated) AS is_simulated
     FROM arm_telemetry GROUP BY device_id ORDER BY last_seen DESC`
  );
  noteDbOk();
  return rows;
}

const armHealth = () => ({ buffered: armBuffer.length, writtenRows: armWrittenRows, droppedRows: armDroppedRows });

let timer = null;
function start() {
  if (timer) return;

  // [YAHIA] Ping once at startup so /api/health reports the truth immediately.
  // Without this the health endpoint claims healthy:true until the first flush
  // happens to fail, which is a confusing thing to see while debugging a
  // connection problem.
  pool.query('SELECT 1')
    .then(() => noteDbOk())
    .catch((err) => noteDbError(err, 'startup ping'));

  timer = setInterval(() => {
    flush().catch(() => {});
    flushArm().catch(() => {});
  }, FLUSH_MS);
  timer.unref?.();
}
async function stop() {
  if (timer) clearInterval(timer);
  timer = null;
  await flush();
  await flushArm();
}

// ---------------------------------------------------------------------------
// AI diagnoses
// ---------------------------------------------------------------------------
async function saveDiagnosis(d) {
  try {
    await pool.query(
      `INSERT INTO ai_diagnostics
        (device_id, triggered_at, vibration_rms, vibration_peak, crest_factor,
         status, status_reason, provider, model, trigger_source,
         severity, probable_cause, action_plan, raw_response, latency_ms, error)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [d.device_id, d.triggered_at, d.vibration_rms, d.vibration_peak, d.crest_factor,
       d.status, (d.status_reason || '').slice(0, 120), d.provider, d.model, d.trigger_source,
       d.severity, d.probable_cause, d.action_plan, d.raw_response, d.latency_ms,
       d.error ? String(d.error).slice(0, 255) : null]
    );
    noteDbOk();
    return true;
  } catch (err) {
    noteDbError(err, 'saveDiagnosis');
    return false;
  }
}

// ---------------------------------------------------------------------------
// Alarms
//
// [YAHIA] Written through immediately rather than batched like telemetry. An
// alarm is a rare, individually significant event, and losing the last two
// seconds of it because the process died is not an acceptable trade - which is
// exactly the trade the telemetry buffer makes on purpose.
// ---------------------------------------------------------------------------
async function saveAlarm(alarm) {
  try {
    const [res] = await pool.query(
      `INSERT INTO alarms
        (device_id, severity, reason, raised_at, vibration_rms, vibration_peak,
         crest_factor, is_simulated)
       VALUES (?,?,?,?,?,?,?,?)`,
      [alarm.device_id, alarm.severity, String(alarm.reason || '').slice(0, 200),
       alarm.raised_at, alarm.vibration_rms, alarm.vibration_peak,
       alarm.crest_factor, alarm.is_simulated ? 1 : 0]
    );
    noteDbOk();
    return res.insertId;      // caller stores this on the in-memory alarm
  } catch (err) {
    noteDbError(err, 'saveAlarm');
    return null;
  }
}

async function updateAlarm(alarm) {
  if (!alarm.db_id) return false;
  try {
    await pool.query(
      `UPDATE alarms
          SET severity = ?, reason = ?, escalated_at = ?, acked_at = ?,
              acked_by = ?, cleared_at = ?
        WHERE id = ?`,
      [alarm.severity, String(alarm.reason || '').slice(0, 200), alarm.escalated_at,
       alarm.acked_at, alarm.acked_by, alarm.cleared_at, alarm.db_id]
    );
    noteDbOk();
    return true;
  } catch (err) {
    noteDbError(err, 'updateAlarm');
    return false;
  }
}

/** Alarms still needing attention, for rehydrating after a restart. */
async function openAlarms(limit = 100) {
  const [rows] = await pool.query(
    `SELECT * FROM alarms
      WHERE acked_at IS NULL OR cleared_at IS NULL
      ORDER BY raised_at DESC
      LIMIT ?`, [limit]);
  noteDbOk();
  return rows;
}

async function alarmHistory(device, limit = 50) {
  const n = Math.min(200, Math.max(1, Number(limit) || 50));
  const params = device ? [device, n] : [n];
  const [rows] = await pool.query(
    `SELECT * FROM alarms ${device ? 'WHERE device_id = ?' : ''}
      ORDER BY raised_at DESC LIMIT ?`, params);
  noteDbOk();
  return rows;
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

/**
 * Downsampled history for the chart.
 *
 * The aggregation choice per column is deliberate:
 *   rms   -> AVG   the trend level over the bucket
 *   peak  -> MAX   NEVER average a peak. Averaging peaks smooths away exactly
 *                  the transient you built peak detection to catch; a bucket
 *                  containing one 3 g impact and 59 quiet seconds must report
 *                  3 g, not 0.05 g.
 *   crest -> MAX   same reasoning
 *   status-> worst status seen in the bucket, for the same reason
 */
async function history(deviceId, { minutes = 15, maxPoints = 600 } = {}) {
  const since = new Date(Date.now() - minutes * 60_000);

  // Choose a bucket size that keeps the series under maxPoints. One reading
  // per second means `minutes * 60` raw points.
  const rawPoints = minutes * 60;
  const bucketSec = Math.max(1, Math.ceil(rawPoints / maxPoints));

  const [rows] = await pool.query(
    `SELECT
        FROM_UNIXTIME(FLOOR(UNIX_TIMESTAMP(timestamp)/?)*?)  AS t,
        AVG(vibration_rms)   AS vibration_rms,
        MAX(vibration_peak)  AS vibration_peak,
        MAX(crest_factor)    AS crest_factor,
        AVG(rms_x) AS rms_x, AVG(rms_y) AS rms_y, AVG(rms_z) AS rms_z,
        AVG(sample_rate_hz)  AS sample_rate_hz,
        AVG(temperature)     AS imu_temp_c,
        MAX(is_simulated)    AS is_simulated,
        COUNT(*)             AS n,
        MAX(CASE status WHEN 'CRITICAL' THEN 3 WHEN 'WARNING' THEN 2 WHEN 'NORMAL' THEN 1 ELSE 0 END) AS status_rank
     FROM sensor_telemetry
     WHERE device_id = ? AND timestamp >= ?
     GROUP BY t
     ORDER BY t ASC`,
    [bucketSec, bucketSec, deviceId, since]
  );
  noteDbOk();

  const RANK_NAME = { 3: 'CRITICAL', 2: 'WARNING', 1: 'NORMAL', 0: 'UNKNOWN' };
  return {
    device_id: deviceId,
    since,
    bucket_seconds: bucketSec,
    points: rows.map((r) => ({
      t: r.t,
      vibration_rms: r.vibration_rms === null ? null : Number(r.vibration_rms),
      vibration_peak: r.vibration_peak === null ? null : Number(r.vibration_peak),
      crest_factor: r.crest_factor === null ? null : Number(r.crest_factor),
      rms_x: r.rms_x === null ? null : Number(r.rms_x),
      rms_y: r.rms_y === null ? null : Number(r.rms_y),
      rms_z: r.rms_z === null ? null : Number(r.rms_z),
      imu_temp_c: r.imu_temp_c === null ? null : Number(r.imu_temp_c),
      sample_rate_hz: r.sample_rate_hz === null ? null : Number(r.sample_rate_hz),
      is_simulated: !!r.is_simulated,
      status: RANK_NAME[r.status_rank] || 'UNKNOWN',
      n: Number(r.n),
    })),
  };
}

async function devices() {
  const [rows] = await pool.query(
    `SELECT device_id,
            MAX(timestamp) AS last_seen,
            COUNT(*)       AS readings,
            MAX(is_simulated) AS is_simulated
     FROM sensor_telemetry
     GROUP BY device_id
     ORDER BY last_seen DESC`
  );
  noteDbOk();
  return rows;
}

async function diagnostics(deviceId, limit = 20) {
  const n = Math.min(100, Math.max(1, Number(limit) || 20));
  const [rows] = await pool.query(
    `SELECT id, device_id, triggered_at, vibration_rms, vibration_peak, crest_factor,
            status, status_reason, provider, model, trigger_source,
            severity, probable_cause, action_plan, latency_ms, error
     FROM ai_diagnostics
     WHERE device_id = ?
     ORDER BY triggered_at DESC
     LIMIT ?`,
    [deviceId, n]
  );
  noteDbOk();
  return rows;
}

const health = () => ({
  healthy: dbHealthy,
  lastError: lastDbError,
  buffered: buffer.length,
  writtenRows,
  droppedRows,
});

module.exports = {
  enqueue, flush, start, stop,
  saveDiagnosis, diagnostics,
  saveAlarm, updateAlarm, openAlarms, alarmHistory,
  history, devices, health,
  enqueueArm, flushArm, armHistory, armDevices, armHealth,
};
