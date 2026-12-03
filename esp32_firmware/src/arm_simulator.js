/**
 * ============================================================================
 *  Hardware-in-the-loop SIMULATOR - stands in for the STM32F401CC + ESP32-S3
 *  arm/sensor rig, before the real hardware exists.
 *  Publishes to factory/arm/telemetry (see ARM_INTEGRATION.md)
 * ============================================================================
 *
 *  [YAHIA] Same role as esp32_firmware/src/simulator.js plays for the motor
 *  node: exercise the WHOLE downstream pipeline - lib/normalizeArm.js,
 *  lib/status.js's current/voltage rules, lib/store.js's arm_telemetry
 *  writes, the SSE stream, the dashboard - with realistic, physically
 *  plausible numbers, before a single wire is soldered.
 *
 *  This does not synthesise a raw 500 Hz waveform the way the motor
 *  simulator does, because there is no firmware-side windowing algorithm on
 *  this rig to mirror yet - the STM32 firmware that will eventually compute
 *  these numbers does not exist. Once it does, this file's payload shape is
 *  the contract it needs to match.
 *
 *  FAULT LIBRARY (press the number key to switch live)
 *
 *   1  idle       servos holding position, baseline draw      NORMAL
 *   2  sweep      normal back-and-forth motion                NORMAL
 *   3  jam        servo stalled against an obstruction         CRITICAL (current)
 *   4  brownout   supply rail sagging under load                CRITICAL (voltage)
 *   5  overvolt   supply rail spiking high                       CRITICAL (voltage)
 *   q  quit
 *
 *  USAGE
 *    node esp32_firmware/src/arm_simulator.js
 *    node esp32_firmware/src/arm_simulator.js --mode=jam
 *    npm run sim:arm
 * ============================================================================
 */

require("dotenv").config();
const mqtt = require("mqtt");

const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const [k, v] = a.replace(/^--/, "").split("=");
    return [k, v === undefined ? true : v];
  })
);

const BROKER_URL = process.env.MQTT_BROKER || "mqtt://localhost:1883";
const TOPIC = process.env.ARM_MQTT_TOPIC || "factory/arm/telemetry";
const DEVICE_ID = args.device || process.env.SIM_ARM_DEVICE_ID || "ARM_RIG_SIM";
const WINDOW_MS = 1000;

const gaussian = () => {
  let u = 0, v = 0;
  while (u === 0) u = Math.random();
  while (v === 0) v = Math.random();
  return Math.sqrt(-2.0 * Math.log(u)) * Math.cos(2.0 * Math.PI * v);
};
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

// ---------------------------------------------------------------------------
// Modes. Each one is a small state machine step, not a static distribution -
// the servo sweep and jam ramp are dynamic over time, same as real hardware.
// ---------------------------------------------------------------------------
const MODES = {
  idle: {
    label: "Idle - holding position",
    expect: "NORMAL",
  },
  sweep: {
    label: "Normal sweep motion (Base/Pitch/Gripper cycling)",
    expect: "NORMAL - brief current/vibration bumps at direction reversals",
  },
  jam: {
    label: "Servo JAM - stalled against a physical obstruction",
    expect: "CRITICAL - via the current rule (sustained stall current)",
  },
  brownout: {
    label: "Supply rail sagging under load",
    expect: "CRITICAL - via the voltage rule (low)",
  },
  overvolt: {
    label: "Supply rail spiking high",
    expect: "CRITICAL - via the voltage rule (high)",
  },
};
const KEY_TO_MODE = { 1: "idle", 2: "sweep", 3: "jam", 4: "brownout", 5: "overvolt" };

let mode = args.mode && MODES[args.mode] ? args.mode : "sweep";
let t = 0; // seconds since start, advances one WINDOW_MS per tick

// Slow-drifting state so a fault ramps in rather than teleporting - more
// realistic, and it exercises the debounce the same way the motor simulator
// does for vibration.
let current = 0.15;
let voltage = 5.05;
let surfaceTempC = 29.0;
let acoustic = 0.05;

function stepServos() {
  // Base sweeps slowly +-60 deg, pitch a smaller +-30 deg, gripper opens/
  // closes on its own slower cycle. Purely kinematic - this rig is open-loop,
  // so "commanded" is all there is (see ARM_INTEGRATION.md section 7).
  // Both centred on 90 deg - the standard SG90 neutral position, and what
  // arduinobot_arm_bridge.py assumes by default when mapping a commanded
  // angle onto a URDF joint's zero position. Keep this centring convention
  // if you change the sweep, or update the bridge's *_center_deg params too.
  const base = mode === "idle" ? 90 : 90 + 60 * Math.sin(t * 0.25);
  const pitch = mode === "idle" ? 90 : 90 + 30 * Math.sin(t * 0.4 + 1.2);
  const gripper = mode === "idle" ? 0 : clamp(45 + 45 * Math.sin(t * 0.15), 0, 90);
  // Rate of change drives the current/vibration bump at reversals.
  const movingSpeed = mode === "idle" ? 0 : Math.abs(Math.cos(t * 0.25)) + Math.abs(Math.cos(t * 0.4 + 1.2));
  return { base, pitch, gripper, movingSpeed };
}

function stepElectrical(movingSpeed) {
  const target = {
    idle:     { current: 0.15, voltage: 5.05 },
    sweep:    { current: 0.22 + 0.15 * movingSpeed, voltage: 5.0 - 0.03 * movingSpeed },
    jam:      { current: 1.35, voltage: 4.55 },
    brownout: { current: 0.30, voltage: 4.0 },
    overvolt: { current: 0.20, voltage: 6.3 },
  }[mode];

  current += (target.current - current) * 0.35 + gaussian() * 0.015;
  voltage  += (target.voltage  - voltage)  * 0.25 + gaussian() * 0.02;
  current = Math.max(0.02, current);
  voltage = Math.max(0.5, voltage);
  return { current, voltage };
}

function stepVibration(movingSpeed) {
  const baseNoise = 0.02 + 0.02 * movingSpeed;
  const jamBoost = mode === "jam" ? 0.10 : 0;
  const rmsX = baseNoise * (0.8 + Math.random() * 0.4) + jamBoost * 0.5;
  const rmsY = baseNoise * (0.8 + Math.random() * 0.4) + jamBoost * 0.5;
  const rmsZ = baseNoise * 0.5 * (0.8 + Math.random() * 0.4) + jamBoost * 0.3;
  const rmsTotal = Math.sqrt(rmsX ** 2 + rmsY ** 2 + rmsZ ** 2);
  // Jam produces short repeated impacts against the obstruction - same
  // "high crest, modest RMS" signature the bearing-fault mode uses in the
  // motor simulator, for the same physical reason.
  const peak = rmsTotal * (mode === "jam" ? 4.2 + Math.random() * 1.5 : 1.8 + Math.random() * 0.6);
  const crest = rmsTotal > 1e-6 ? peak / rmsTotal : 0;
  return { rmsX, rmsY, rmsZ, rmsTotal, peak, crest };
}

function stepTemperature() {
  const target = mode === "jam" ? 42 : mode === "sweep" ? 33 : 29;
  surfaceTempC += (target - surfaceTempC) * 0.01 + gaussian() * 0.05;
  return surfaceTempC;
}

function stepAcoustic(movingSpeed) {
  const target = mode === "jam" ? 0.65 : 0.08 + 0.18 * movingSpeed;
  acoustic += (target - acoustic) * 0.3 + Math.abs(gaussian()) * 0.02;
  return clamp(acoustic, 0, 1);
}

// ---------------------------------------------------------------------------
const client = mqtt.connect(BROKER_URL);
let published = 0;

function banner() {
  console.log(`Arm simulator connected to ${BROKER_URL}`);
  console.log(`  device : ${DEVICE_ID}`);
  console.log(`  topic  : ${TOPIC}`);
  console.log("");
  console.log("  FAULT LIBRARY - press a key to switch live");
  for (const [k, m] of Object.entries(KEY_TO_MODE)) {
    console.log(`   ${k}  ${m.padEnd(10)} ${MODES[m].label}`);
    console.log(`      ${" ".repeat(11)}-> ${MODES[m].expect}`);
  }
  console.log("   q  quit");
  console.log("");
  console.log(`  mode: ${mode} - ${MODES[mode].label}`);
  console.log("");
}

client.on("connect", () => {
  banner();

  setInterval(() => {
    t += WINDOW_MS / 1000;
    const { base, pitch, gripper, movingSpeed } = stepServos();
    const elec = stepElectrical(movingSpeed);
    const vib = stepVibration(movingSpeed);
    const temp = stepTemperature();
    const acou = stepAcoustic(movingSpeed);

    const r3 = (x) => Math.round(x * 1000) / 1000;
    const r2 = (x) => Math.round(x * 100) / 100;
    const r1 = (x) => Math.round(x * 10) / 10;
    const r0 = (x) => Math.round(x);

    const payload = {
      device_id: DEVICE_ID,
      schema: 1,

      vibration_rms: r3(vib.rmsTotal),
      vibration_peak: r3(vib.peak),
      crest_factor: r2(vib.crest),
      rms_x: r3(vib.rmsX),
      rms_y: r3(vib.rmsY),
      rms_z: r3(vib.rmsZ),
      sample_count: 500,
      sample_rate_hz: r1(495 + Math.random() * 8),
      window_ms: WINDOW_MS,

      current_a: r2(elec.current),
      bus_voltage_v: r2(elec.voltage),
      surface_temp_c: r1(temp),
      acoustic_level: r2(acou),

      servo_base_deg: r0(base),
      servo_pitch_deg: r0(pitch),
      servo_gripper_deg: r0(gripper),

      simulated: true,
      sim_mode: mode,
    };

    client.publish(TOPIC, JSON.stringify(payload));
    published++;

    process.stdout.write(
      `\r[${String(published).padStart(5)}] ${mode.padEnd(9)} ` +
      `I=${elec.current.toFixed(2)}A  V=${elec.voltage.toFixed(2)}V  ` +
      `rms=${vib.rmsTotal.toFixed(3)}g  crest=${vib.crest.toFixed(2)}  ` +
      `temp=${temp.toFixed(1)}C  base=${base.toFixed(0)} pitch=${pitch.toFixed(0)} grip=${gripper.toFixed(0)}    `
    );
  }, WINDOW_MS);
});

client.on("error", (err) => {
  console.error("\nMQTT Client Error:", err.message);
});

if (!process.stdin.isTTY) {
  console.log('  Keyboard control unavailable (stdin is not a TTY).');
  console.log('  Pick the fault on the command line instead, e.g.:');
  console.log('    node esp32_firmware/src/arm_simulator.js --mode=jam');
  console.log('');
}

if (process.stdin.isTTY) {
  process.stdin.setRawMode(true);
  process.stdin.resume();
  process.stdin.on("data", (buf) => {
    const key = buf.toString();
    if (KEY_TO_MODE[key]) {
      mode = KEY_TO_MODE[key];
      console.log(`\n>> ${mode}: ${MODES[mode].label}`);
      console.log(`   expect: ${MODES[mode].expect}`);
    } else if (key === "q" || key === "") {
      console.log("\nstopping.");
      process.exit(0);
    }
  });
}
