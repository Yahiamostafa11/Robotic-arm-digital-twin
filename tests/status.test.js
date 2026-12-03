/**
 * tests/status.test.js
 * ----------------------------------------------------------------------------
 * [YAHIA] Unit tests for the two modules that decide what the dashboard says.
 * Run with `npm test` (needs no database, no broker, no network).
 *
 * These exist because the threshold engine is the part of the system a panel
 * is most likely to poke at ("what if it spikes once?", "what if the sensor
 * disconnects?"), and because a rule you can test is exactly the argument for
 * not letting an LLM do the classifying.
 */

const test = require('node:test');
const assert = require('node:assert');

const { classify, evaluate } = require('../lib/status');
const { normalize } = require('../lib/normalize');

const reading = (over = {}) => ({
  device_id: 'TEST_NODE',
  vibration_rms: 0.05,
  vibration_peak: 0.15,
  crest_factor: 3.0,
  rms_x: 0.03, rms_y: 0.03, rms_z: 0.02,
  ...over,
});

// ---------------------------------------------------------------------------
test('healthy vibration classifies NORMAL', () => {
  assert.strictEqual(classify(reading()).status, 'NORMAL');
});

test('RMS above the critical limit classifies CRITICAL', () => {
  assert.strictEqual(classify(reading({ vibration_rms: 0.8 })).status, 'CRITICAL');
});

test('RMS between the limits classifies WARNING', () => {
  assert.strictEqual(classify(reading({ vibration_rms: 0.3, crest_factor: 1.5 })).status, 'WARNING');
});

test('THE KEY CASE: a bearing fault is caught by crest factor even though RMS looks normal', () => {
  // This is the fault the original RMS-only design could not detect at all.
  // Measured from the simulator: a bearing fault moves RMS 0.08 -> 0.14 g,
  // which stays under the 0.25 g warning limit, while crest goes 2.2 -> 4.9.
  const r = reading({ vibration_rms: 0.14, crest_factor: 4.9 });
  const v = classify(r);
  assert.strictEqual(v.status, 'WARNING');
  assert.match(v.reason, /[Cc]rest/);
});

test('crest factor is ignored below the minimum RMS (machine at rest)', () => {
  // At rest the crest factor is a ratio of noise to noise. Acting on it would
  // raise an alarm on a stopped machine.
  assert.strictEqual(classify(reading({ vibration_rms: 0.02, crest_factor: 9 })).status, 'NORMAL');
});

test('a reading with no vibration value is UNKNOWN, never NORMAL', () => {
  // Silently treating "no data" as "healthy" is the most dangerous possible
  // default for a condition monitor.
  assert.strictEqual(classify(reading({ vibration_rms: null })).status, 'UNKNOWN');
});

// ---------------------------------------------------------------------------
test('debounce: a single spike does not escalate the confirmed status', () => {
  const id = `SPIKE_${Date.now()}`;
  evaluate(reading({ device_id: id }));                             // adopt NORMAL
  const spike = evaluate(reading({ device_id: id, vibration_rms: 0.9 }));
  assert.strictEqual(spike.instant, 'CRITICAL', 'the spike is seen');
  assert.strictEqual(spike.status, 'NORMAL', 'but the confirmed status holds');
});

test('debounce: a sustained fault does escalate', () => {
  const id = `SUSTAINED_${Date.now()}`;
  evaluate(reading({ device_id: id }));
  let v;
  for (let i = 0; i < 6; i++) v = evaluate(reading({ device_id: id, vibration_rms: 0.9 }));
  assert.strictEqual(v.status, 'CRITICAL');
});

test('debounce is asymmetric: clearing takes longer than escalating', () => {
  const id = `ASYM_${Date.now()}`;
  evaluate(reading({ device_id: id }));
  for (let i = 0; i < 8; i++) evaluate(reading({ device_id: id, vibration_rms: 0.9 }));

  // Escalation needed confirmWindows (3 by default); recovery needs
  // clearWindows (8). After only 3 good readings we must still be CRITICAL.
  let v;
  for (let i = 0; i < 3; i++) v = evaluate(reading({ device_id: id }));
  assert.strictEqual(v.status, 'CRITICAL', 'must not relax as fast as it worries');

  for (let i = 0; i < 8; i++) v = evaluate(reading({ device_id: id }));
  assert.strictEqual(v.status, 'NORMAL', 'but it does eventually clear');
});

// ---------------------------------------------------------------------------
test('normalize rejects non-JSON without throwing', () => {
  assert.strictEqual(normalize('not json').ok, false);
});

test('normalize rejects a JSON array (payload must be an object)', () => {
  assert.strictEqual(normalize('[1,2,3]').ok, false);
});

test('normalize strips markup from device_id (untrusted MQTT input)', () => {
  const { reading: r } = normalize(JSON.stringify({
    device_id: '<script>alert(1)</script>', vibration_rms: 0.1,
  }));
  assert.ok(!r.device_id.includes('<'), 'no angle brackets survive');
  assert.ok(r.device_id.length <= 50, 'fits the VARCHAR(50) column');
});

test('normalize rejects a physically impossible negative RMS', () => {
  const { reading: r } = normalize(JSON.stringify({ device_id: 'X', vibration_rms: -5 }));
  assert.strictEqual(r.vibration_rms, null);
});

test('normalize never lets NaN or Infinity through', () => {
  const { reading: r } = normalize('{"device_id":"X","vibration_rms":"abc","crest_factor":null}');
  assert.strictEqual(r.vibration_rms, null);
  assert.ok(!Number.isNaN(r.vibration_rms));
});

test('normalize accepts a v2 payload and marks it trusted', () => {
  const { reading: r } = normalize(JSON.stringify({
    device_id: 'ESP32S3_Motor_01', schema: 2,
    vibration_rms: 0.12, vibration_peak: 0.4, crest_factor: 3.3,
    rms_x: 0.07, rms_y: 0.07, rms_z: 0.05,
    sample_count: 500, sample_rate_hz: 498, window_ms: 1000, imu_temp_c: 32.1,
    current: null, sound_level: null,
  }));
  assert.strictEqual(r.trusted, true);
  assert.deepStrictEqual(r.quality, []);
  assert.strictEqual(r.schema_version, 2);
});

test('normalize flags a legacy v1 payload as untrusted for trending', () => {
  // A v1 node sends instantaneous samples that still contain gravity. Those
  // are not comparable to a v2 RMS and must never be plotted on the same
  // trend line as one.
  const { reading: r } = normalize(JSON.stringify({
    device_id: 'OLD_NODE', vibration_x: 0.2, vibration_y: 0.1, vibration_z: 0.98,
    temperature: 31,
  }));
  assert.strictEqual(r.schema_version, 1);
  assert.strictEqual(r.trusted, false);
  assert.ok(r.quality.includes('legacy_instantaneous_sample'));
});

test('normalize flags a node that failed to reach its sample rate', () => {
  const { reading: r } = normalize(JSON.stringify({
    device_id: 'SLOW', schema: 2, vibration_rms: 0.1, sample_count: 90, sample_rate_hz: 90,
  }));
  assert.strictEqual(r.trusted, false);
  assert.ok(r.quality.includes('low_sample_rate'));
});

// ---------------------------------------------------------------------------
// Arm/sensor rig: current + voltage rules. Additive - none of the tests above
// touch current_a or bus_voltage_v, so this is the whole surface that's new.
const { normalizeArm } = require('../lib/normalizeArm');

test('a reading with only current_a is classified on current alone', () => {
  const r = reading({ vibration_rms: null, current_a: 0.3 });
  const v = classify(r);
  assert.strictEqual(v.status, 'NORMAL');
  assert.match(v.reason, /Current draw/);
});

test('current at or above the critical limit is CRITICAL (stall/jam)', () => {
  const v = classify(reading({ current_a: 1.2 }));
  assert.strictEqual(v.status, 'CRITICAL');
  assert.match(v.reason, /stall\/jam/);
});

test('current between warn and critical is WARNING', () => {
  const v = classify(reading({ current_a: 0.7 }));
  assert.strictEqual(v.status, 'WARNING');
});

test('a brownout (low supply voltage) is CRITICAL', () => {
  const v = classify(reading({ bus_voltage_v: 4.0 }));
  assert.strictEqual(v.status, 'CRITICAL');
  assert.match(v.reason, /brownout/);
});

test('an overvoltage spike is CRITICAL, same as a brownout', () => {
  const v = classify(reading({ bus_voltage_v: 6.5 }));
  assert.strictEqual(v.status, 'CRITICAL');
  assert.match(v.reason, /overvoltage/);
});

test('the worst rule wins: a current stall outranks merely-elevated vibration', () => {
  const v = classify(reading({ vibration_rms: 0.3, crest_factor: 1.5, current_a: 1.5 }));
  assert.strictEqual(v.status, 'CRITICAL');
  assert.match(v.reason, /stall\/jam/, 'the current rule, not the vibration WARNING, must win');
});

test('normalizeArm clamps a servo angle outside 0-180 and flags it', () => {
  const { reading: r } = normalizeArm(JSON.stringify({
    device_id: 'ARM_01', servo_base_deg: 220, current_a: 0.3, bus_voltage_v: 5.0,
  }));
  assert.strictEqual(r.servo_base_deg, 180);
  assert.ok(r.quality.includes('servo_base_out_of_range'));
  assert.strictEqual(r.trusted, false);
});

test('normalizeArm rejects a physically impossible negative current', () => {
  const { reading: r } = normalizeArm(JSON.stringify({ device_id: 'ARM_01', current_a: -2 }));
  assert.strictEqual(r.current_a, null);
  assert.ok(r.quality.includes('negative_current'));
});

test('normalizeArm accepts a well-formed reading and marks it trusted', () => {
  const { reading: r } = normalizeArm(JSON.stringify({
    device_id: 'ARM_01', schema: 1,
    vibration_rms: 0.04, vibration_peak: 0.09, crest_factor: 2.2,
    current_a: 0.35, bus_voltage_v: 5.0, surface_temp_c: 29.4, acoustic_level: 0.12,
    servo_base_deg: 90, servo_pitch_deg: 45, servo_gripper_deg: 0,
  }));
  assert.strictEqual(r.asset_type, 'arm');
  assert.strictEqual(r.trusted, true);
  assert.deepStrictEqual(r.quality, []);
});
