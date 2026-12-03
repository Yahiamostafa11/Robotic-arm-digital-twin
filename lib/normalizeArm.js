/**
 * lib/normalizeArm.js
 * ----------------------------------------------------------------------------
 * [YAHIA] Trust boundary for the arm/sensor rig, same role as lib/normalize.js
 * plays for the motor - kept as a SEPARATE file rather than a branch inside
 * normalize.js because this is a different asset class with a different
 * payload shape (servo angles, current, bus voltage, acoustic level). One
 * shape per consumer, one validator per shape - see normalize.js's header
 * comment for why that separation matters.
 *
 * Published by the ESP32-S3 arm gateway to factory/arm/telemetry, forwarding
 * what the STM32 read over UART. Anything arriving here is still untrusted
 * input - same as the motor topic, just a different broker subject.
 */

'use strict';

const MIN_TRUSTED_SAMPLE_RATE_HZ = Number(process.env.MIN_TRUSTED_SAMPLE_RATE_HZ || 400);
const SERVO_MIN_DEG = 0;
const SERVO_MAX_DEG = 180;

function num(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function deviceId(v) {
  if (typeof v !== 'string' || !v.trim()) return 'unknown_device';
  return v.trim().replace(/[^A-Za-z0-9_.:-]/g, '').slice(0, 50) || 'unknown_device';
}

/** Clamp a commanded servo angle into the SG90's physical range, flagging
 *  when the raw value needed clamping - that is a firmware/calibration bug
 *  worth surfacing, not something to silently swallow. */
function servoAngle(v, quality, label) {
  const n = num(v);
  if (n === null) return null;
  if (n < SERVO_MIN_DEG || n > SERVO_MAX_DEG) {
    quality.push(`${label}_out_of_range`);
    return Math.min(SERVO_MAX_DEG, Math.max(SERVO_MIN_DEG, n));
  }
  return n;
}

/**
 * @param {Buffer|string} raw  the MQTT message
 * @returns {{ok: true, reading: object} | {ok: false, error: string}}
 */
function normalizeArm(raw) {
  let data;
  try {
    data = JSON.parse(raw.toString());
  } catch (e) {
    return { ok: false, error: `invalid JSON: ${e.message}` };
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return { ok: false, error: 'payload is not a JSON object' };
  }

  const id = deviceId(data.device_id);
  const schema = num(data.schema) || 1;
  const quality = [];

  let rms = num(data.vibration_rms);
  let peak = num(data.vibration_peak);
  let crest = num(data.crest_factor);
  if (rms !== null && rms < 0) rms = null;
  if (peak !== null && peak < 0) peak = null;
  if (crest === null && rms && peak) crest = peak / rms;
  if (crest !== null && (crest < 0 || crest > 100)) crest = null;

  const sampleCount = num(data.sample_count);
  const sampleRate = num(data.sample_rate_hz);
  if (sampleRate !== null && sampleRate < MIN_TRUSTED_SAMPLE_RATE_HZ) {
    quality.push('low_sample_rate');
  }

  // Electrical channels. Negative current/voltage is physically impossible
  // for these sensors as wired (unidirectional current, single-rail supply) -
  // treat it as a bad reading rather than plotting a number that cannot occur.
  let current = num(data.current_a);
  if (current !== null && current < 0) { current = null; quality.push('negative_current'); }
  let busVoltage = num(data.bus_voltage_v);
  if (busVoltage !== null && busVoltage < 0) { busVoltage = null; quality.push('negative_voltage'); }

  return {
    ok: true,
    reading: {
      device_id: id,
      asset_type: 'arm',
      schema_version: schema,
      received_at: new Date(),

      vibration_rms: rms,
      vibration_peak: peak,
      crest_factor: crest,
      rms_x: num(data.rms_x),
      rms_y: num(data.rms_y),
      rms_z: num(data.rms_z),
      sample_count: sampleCount,
      sample_rate_hz: sampleRate,
      window_ms: num(data.window_ms),

      current_a: current,
      bus_voltage_v: busVoltage,
      // Raw instantaneous accelerometer reading (gravity included), sent on
      // every report - NOT the same thing as rms_x/y/z, which are the
      // gravity-removed, windowed values vibration_rms is built from. This
      // is purely a "does the sensor look alive right now" live readout;
      // never fed into classify()/lib/status.js.
      accel_x: num(data.accel_x),
      accel_y: num(data.accel_y),
      accel_z: num(data.accel_z),
      // Honestly named: a real DS18B20 surface reading, unlike the motor
      // node's imu_temp_c (which is the accelerometer's own die temperature).
      surface_temp_c: num(data.surface_temp_c),
      // Normalized 0..1 envelope level from the MAX9814, not a calibrated dB
      // SPL figure - the mic has no calibrated reference, so don't imply one.
      acoustic_level: num(data.acoustic_level),

      servo_base_deg: servoAngle(data.servo_base_deg, quality, 'servo_base'),
      servo_pitch_deg: servoAngle(data.servo_pitch_deg, quality, 'servo_pitch'),
      servo_gripper_deg: servoAngle(data.servo_gripper_deg, quality, 'servo_gripper'),

      is_simulated: data.simulated === true,
      sim_mode: typeof data.sim_mode === 'string' ? data.sim_mode.slice(0, 24) : null,

      quality,
      trusted: quality.length === 0,
    },
  };
}

module.exports = { normalizeArm };
