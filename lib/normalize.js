/**
 * lib/normalize.js
 * ----------------------------------------------------------------------------
 * [YAHIA] Turns whatever arrives on MQTT into ONE canonical reading shape.
 *
 * Why this file exists: during the migration we will have a v1 node (Oday's
 * original firmware, instantaneous samples) and a v2 node (windowed statistics)
 * publishing to the same topic, plus the simulator. Every consumer downstream -
 * the status engine, the database writer, the SSE stream, the React app -
 * should deal with exactly one shape and never branch on schema version. That
 * branching happens here, once.
 *
 * It is also the trust boundary. Anything arriving over MQTT is untrusted
 * input: an unauthenticated broker on the lab LAN will happily relay a
 * malformed or hostile payload. Nothing leaves this module unvalidated.
 */

'use strict';

// [YAHIA] The firmware targets 500 Hz. Below this, the RMS is under-sampled
// enough that it should not be trended against earlier readings, and the
// dashboard marks it so. The single source of truth for both.
const MIN_TRUSTED_SAMPLE_RATE_HZ = Number(process.env.MIN_TRUSTED_SAMPLE_RATE_HZ || 400);

/** Coerce to a finite number, or null. NEVER returns NaN or Infinity: a NaN
 *  that reaches the chart renders as a silently broken line, and a NaN that
 *  reaches MySQL becomes an error mid-insert. */
function num(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/** Clamp a device_id to something safe to display and to store. */
function deviceId(v) {
  if (typeof v !== 'string' || !v.trim()) return 'unknown_device';
  // Strip anything that is not a plain identifier character. The dashboard
  // renders this string, so this closes off any HTML/script injection through
  // a spoofed MQTT payload, and the length cap matches the VARCHAR(50) column.
  return v.trim().replace(/[^A-Za-z0-9_.:-]/g, '').slice(0, 50) || 'unknown_device';
}

/**
 * @param {Buffer|string} raw  the MQTT message
 * @returns {{ok: true, reading: object} | {ok: false, error: string}}
 */
function normalize(raw) {
  let data;
  try {
    data = JSON.parse(raw.toString());
  } catch (e) {
    return { ok: false, error: `invalid JSON: ${e.message}` };
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return { ok: false, error: 'payload is not a JSON object' };
  }

  const schema = num(data.schema) || 1;
  const id = deviceId(data.device_id);

  let rms = num(data.vibration_rms);
  let peak = num(data.vibration_peak);
  let crest = num(data.crest_factor);
  const rmsX = num(data.rms_x) ?? num(data.vibration_x);
  const rmsY = num(data.rms_y) ?? num(data.vibration_y);
  const rmsZ = num(data.rms_z) ?? num(data.vibration_z);

  if (rms === null) {
    // ---------------------------------------------------------------------
    // Legacy (schema 1) node. It sends three instantaneous axis samples and
    // no aggregate. We can compute a resultant magnitude from them, but we
    // must be honest about what that is: it is ONE SAMPLE of the waveform,
    // not an RMS, and it still contains gravity. It is not comparable to a
    // v2 reading and must never be plotted on the same trend as one.
    //
    // We therefore compute it, tag the reading as degraded, and let the UI
    // show it as untrusted rather than silently mixing incompatible units
    // into the same chart line.
    // ---------------------------------------------------------------------
    if (rmsX !== null && rmsY !== null && rmsZ !== null) {
      rms = Math.sqrt(rmsX ** 2 + rmsY ** 2 + rmsZ ** 2);
    }
  }

  if (rms !== null && rms < 0) rms = null;      // physically impossible
  if (peak !== null && peak < 0) peak = null;
  if (crest === null && rms && peak) crest = peak / rms;
  if (crest !== null && (crest < 0 || crest > 100)) crest = null;

  const sampleCount = num(data.sample_count);
  const sampleRate = num(data.sample_rate_hz);
  const windowMs = num(data.window_ms);

  // Reading quality. A v1 reading is inherently untrustworthy for trending
  // (see above). A v2 reading is untrustworthy if the node failed to achieve
  // a reasonable share of its target rate.
  const quality = [];
  if (schema < 2) {
    quality.push('legacy_instantaneous_sample');
  }
  if (schema >= 2) {
    if (sampleCount !== null && sampleCount < 50) quality.push('too_few_samples');
    // [YAHIA] ONE definition of "degraded acquisition", used by the backend
    // and read by the dashboard. This was 200 here while the UI's banner used
    // 400, so a node limping along at 300 Hz was called trustworthy by the API
    // and untrustworthy by the screen. Two definitions of trust is worse than
    // either one of them.
    if (sampleRate !== null && sampleRate < MIN_TRUSTED_SAMPLE_RATE_HZ) {
      quality.push('low_sample_rate');
    }
  }
  if (rms === null) quality.push('no_vibration_value');

  return {
    ok: true,
    reading: {
      device_id: id,
      schema_version: schema >= 2 ? 2 : 1,
      received_at: new Date(),

      vibration_rms: rms,
      vibration_peak: peak,
      crest_factor: crest,
      rms_x: rmsX,
      rms_y: rmsY,
      rms_z: rmsZ,

      sample_count: sampleCount,
      sample_rate_hz: sampleRate,
      window_ms: windowMs,

      // Honestly named. See the firmware comments: this is the IMU's own die
      // temperature and is NOT a motor temperature.
      imu_temp_c: num(data.imu_temp_c) ?? num(data.temperature),

      // Fields with no sensor fitted stay null. If someone later fits an
      // ACS712 or a microphone these populate and nothing else changes.
      current: num(data.current),
      sound_level: num(data.sound_level),

      is_simulated: data.simulated === true,
      sim_mode: typeof data.sim_mode === 'string' ? data.sim_mode.slice(0, 24) : null,

      quality,                       // [] means "trust this reading"
      trusted: quality.length === 0,
    },
  };
}

module.exports = { normalize, MIN_TRUSTED_SAMPLE_RATE_HZ };
