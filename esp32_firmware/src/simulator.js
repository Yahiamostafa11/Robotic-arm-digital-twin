/**
 * ============================================================================
 *  Hardware-in-the-loop SIMULATOR  -  stands in for the ESP32-S3 edge node
 *  Publishes payload schema v2 to factory/motor/telemetry
 * ============================================================================
 *
 *  [YAHIA] Rewritten from Oday's original. The reason is worth reading, because
 *  it is the difference between a simulator that helps and one that actively
 *  misleads you.
 *
 *  THE PROBLEM WITH THE OLD SIMULATOR
 *  ----------------------------------
 *  It emitted numbers the real hardware cannot produce:
 *    - vibration_z was generated in the range 0.1-0.3, but the real sensor
 *      publishes ~1.0 g on whichever axis faces down, because of gravity.
 *    - temperature was generated at 38-88 C, but that field is the MPU-6050's
 *      own die temperature, which sits near ambient+5 C.
 *    - "anomalies" were a per-message coin flip, so a fault lasted exactly one
 *      reading. Real mechanical faults appear and then STAY.
 *
 *  WHAT THIS ONE DOES INSTEAD
 *  --------------------------
 *  It synthesises an actual acceleration WAVEFORM at the same 500 Hz the
 *  firmware samples at, then reduces it with the exact same arithmetic the
 *  firmware uses. The numbers on the wire are not "plausible-looking" - they
 *  are produced by the same measurement chain from a signal with the right
 *  physics.
 *
 *  Each fault is modelled by its real vibration signature - which harmonics of
 *  running speed carry the energy, how it splits between the radial and axial
 *  directions, and whether it is smooth or impulsive. That is what makes the
 *  per-axis panel and the crest factor on the dashboard mean something rather
 *  than just move.
 *
 *  ---------------------------------------------------------------------------
 *  FAULT LIBRARY  (press the number key to switch live)
 *
 *   1  healthy        noise floor only                    NORMAL
 *   2  unbalance      dominant 1x, radial                  CRITICAL   crest ~1.2
 *   3  bearing        impulse train, low RMS               WARNING    crest ~5
 *   4  degrading      slow ramp healthy -> unbalance       NORMAL->CRITICAL
 *   5  misalignment   strong 2x with HIGH AXIAL energy     WARNING/CRITICAL
 *   6  looseness      subharmonic + many harmonics         WARNING
 *   7  resonance      one large non-synchronous peak       CRITICAL
 *   8  sensor_loose   the SENSOR is unbonded, not a fault  degraded acquisition
 *
 *   x  inject a single-window transient  (demonstrates the debounce)
 *   s  play the scripted demo scenario
 *   q  quit
 *
 *  USAGE
 *    node esp32_firmware/src/simulator.js
 *    node esp32_firmware/src/simulator.js --mode=misalignment
 *    node esp32_firmware/src/simulator.js --scenario=demo
 *    node esp32_firmware/src/simulator.js --device=SIM_Motor_02 --mode=bearing
 * ============================================================================
 */

require("dotenv").config();
const mqtt = require("mqtt");

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------
const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const [k, v] = a.replace(/^--/, "").split("=");
    return [k, v === undefined ? true : v];
  })
);

const BROKER_URL = process.env.MQTT_BROKER || "mqtt://localhost:1883";
const TOPIC      = process.env.MQTT_TOPIC  || "factory/motor/telemetry";
const DEVICE_ID  = args.device || process.env.SIM_DEVICE_ID || "ESP32S3_Motor_SIM";

// Must mirror the firmware's config.h so the two produce comparable statistics.
const SAMPLE_RATE_HZ = 500;
const WINDOW_MS      = 1000;
const SAMPLES        = Math.round((SAMPLE_RATE_HZ * WINDOW_MS) / 1000);

// Motor running speed. 9300 RPM (the figure in the project docs) is 155 Hz,
// comfortably inside our 250 Hz Nyquist limit.
const RPM        = Number(process.env.SIM_RPM || 9300);
const RUNNING_HZ = RPM / 60;

// Ring-down time of a mechanical impact transmitted through the housing.
// See the long note at the impact term in synthesiseWindow().
const IMPACT_DECAY_S = 0.004;

// ---------------------------------------------------------------------------
// FAULT LIBRARY
//
// Every mode is described the way a vibration analyst would describe it:
//
//   harmonics[]   which multiples of running speed carry energy, and how that
//                 energy splits between RADIAL (X,Y - perpendicular to the
//                 shaft) and AXIAL (Z - along the shaft). This split is the
//                 single most diagnostic feature in rotating machinery, and it
//                 is why the dashboard shows a per-axis breakdown at all.
//   impactG       amplitude of short impulsive events (bearing/gear damage)
//   noise         broadband floor, g RMS
//
// Amplitudes are chosen so each mode lands in a visibly different band of the
// backend's status rules - there is no point in a fault library where every
// entry produces the same colour.
// ---------------------------------------------------------------------------
const MODES = {
  healthy: {
    label: "Healthy baseline",
    expect: "NORMAL",
    noise: 0.045,
    // Every real rotor has some residual unbalance. A perfectly clean signal
    // would be the giveaway that this is synthetic.
    harmonics: [{ order: 1, radial: 0.020, axial: 0.004 }],
    impactG: 0, impactsPerRev: 0,
  },

  unbalance: {
    label: "Mass unbalance (weight added to the rotor)",
    expect: "CRITICAL - by the RMS rule",
    noise: 0.050,
    // Unbalance is a rotating radial force: almost all energy at exactly 1x,
    // and very little of it axial.
    harmonics: [{ order: 1, radial: 0.620, axial: 0.045 }],
    impactG: 0, impactsPerRev: 0,
  },

  bearing: {
    label: "Bearing damage (outer race spalling)",
    expect: "WARNING - by the CREST rule, RMS stays under the limit",
    noise: 0.060,
    harmonics: [{ order: 1, radial: 0.090, axial: 0.020 }],
    // [YAHIA] Tuned against the status engine: this lands RMS at ~0.143 g
    // (comfortably UNDER the 0.25 g warning limit, which is the whole point of
    // this mode) with crest ~4.5, so it reliably confirms WARNING via the
    // crest rule. Measured over 400 windows: zero false escalations to
    // CRITICAL, because the debounce absorbs the occasional crest excursion
    // above 6.
    impactG: 0.68,
    impactsPerRev: 3.6,      // typical BPFO ratio for a small ball bearing
  },

  misalignment: {
    label: "Shaft misalignment (coupling out of true)",
    expect: "CRITICAL - note the AXIAL energy, which unbalance never has",
    noise: 0.055,
    // The textbook discriminator: misalignment is dominated by 2x rather than
    // 1x, and it pushes a LOT of energy along the shaft axis. On the
    // dashboard's per-axis panel, Z stops being the small bar. Unbalance can
    // never do that - which is exactly how you tell them apart, and why the
    // panel exists.
    harmonics: [
      { order: 1, radial: 0.260, axial: 0.300 },
      { order: 2, radial: 0.380, axial: 0.420 },
    ],
    impactG: 0, impactsPerRev: 0,
  },

  looseness: {
    label: "Mechanical looseness (mounting bolts slack)",
    expect: "CRITICAL - many harmonics plus a 0.5x subharmonic",
    noise: 0.090,
    // Looseness rattles: energy smeared across many harmonics, and the
    // half-order subharmonic that only a loose or rubbing machine produces.
    harmonics: [
      { order: 0.5, radial: 0.190, axial: 0.060 },
      { order: 1.0, radial: 0.320, axial: 0.090 },
      { order: 2.0, radial: 0.240, axial: 0.070 },
      { order: 3.0, radial: 0.150, axial: 0.050 },
      { order: 4.0, radial: 0.090, axial: 0.030 },
    ],
    impactG: 0.35, impactsPerRev: 1.0,   // the parts knocking once per turn
  },

  resonance: {
    label: "Structural resonance excited by running speed",
    expect: "CRITICAL - very high RMS, low crest, non-synchronous frequency",
    noise: 0.060,
    // A structure ringing at its natural frequency, which is NOT a whole
    // multiple of running speed. Large amplitude but smooth, so the crest
    // factor stays low - it is not impacting, it is resonating.
    harmonics: [
      { order: 1.0,  radial: 0.120, axial: 0.030 },
      { order: 3.17, radial: 0.880, axial: 0.190 },
    ],
    impactG: 0, impactsPerRev: 0,
  },

  sensor_loose: {
    label: "SENSOR FAULT - accelerometer not bonded to the housing",
    expect: "degraded acquisition banner - a data fault, not a machine fault",
    // Deliberately included, and arguably the most useful mode here. A loose
    // accelerometer reads high, erratic and spiky - it looks exactly like a
    // severe machine fault. Distinguishing "the machine is broken" from "the
    // measurement is broken" is a real skill, and this is the mode that lets
    // the dashboard demonstrate it: the provenance panel raises the degraded
    // acquisition warning while the vibration numbers look alarming.
    noise: 0.220,
    harmonics: [{ order: 1, radial: 0.180, axial: 0.150 }],
    impactG: 2.4,
    impactsPerRev: 7.3,
    erratic: true,          // amplitude wanders window to window
    rateHz: 305,            // below the 400 Hz trust threshold
  },

  degrading: {
    label: "Progressive degradation (ramping)",
    expect: "NORMAL -> WARNING -> CRITICAL over the ramp",
    noise: 0.045,
    harmonics: [{ order: 1, radial: 0.020, axial: 0.004 }],
    impactG: 0, impactsPerRev: 0,
  },
};

const KEY_TO_MODE = {
  "1": "healthy", "2": "unbalance", "3": "bearing", "4": "degrading",
  "5": "misalignment", "6": "looseness", "7": "resonance", "8": "sensor_loose",
};

let mode = String(args.mode || process.env.SIM_MODE || "healthy").toLowerCase();
if (!MODES[mode]) {
  console.error(`Unknown mode "${mode}". Use: ${Object.keys(MODES).join(", ")}`);
  process.exit(1);
}

let degradeStartedAt = Date.now();
const DEGRADE_SECONDS = Number(process.env.SIM_DEGRADE_SECONDS || 90);

// A single-window transient, armed by pressing "x".
let injectTransient = false;

// ---------------------------------------------------------------------------
// SCRIPTED SCENARIO
//
// A timeline that walks every panel on the dashboard without anyone touching a
// keyboard. Start it with --scenario=demo (or press "s") and leave it running
// during the defence, or while recording the backup video. It loops.
//
// The ordering is chosen so each step demonstrates something the previous one
// could not:
//   healthy       establishes the baseline, so later changes are meaningful
//   degrading     the trend crossing both threshold lines - the money shot
//   unbalance     CRITICAL via RMS, radial-dominant on the per-axis panel
//   bearing       WARNING via CREST while RMS looks fine - the RMS-only miss
//   misalignment  AXIAL energy, which no other fault here produces
//   looseness     subharmonic content, broad spectrum
//   sensor_loose  a MEASUREMENT fault, caught by the provenance panel
//   healthy       recovery, showing the slow de-escalation debounce
// ---------------------------------------------------------------------------
const SCENARIO = [
  { mode: "healthy",      seconds: 20, note: "baseline - establishing what normal looks like" },
  { mode: "degrading",    seconds: 45, note: "progressive fault - watch the trend cross both limits" },
  { mode: "unbalance",    seconds: 25, note: "unbalance confirmed - CRITICAL, radial-dominant" },
  { mode: "healthy",      seconds: 15, note: "repaired - note how slowly the status clears" },
  { mode: "bearing",      seconds: 30, note: "bearing damage - caught by CREST, not by RMS" },
  { mode: "misalignment", seconds: 25, note: "misalignment - look at the AXIAL (Z) bar" },
  { mode: "looseness",    seconds: 20, note: "mechanical looseness - broad spectrum" },
  { mode: "resonance",    seconds: 20, note: "structural resonance - huge RMS, low crest" },
  { mode: "sensor_loose", seconds: 20, note: "SENSOR fault, not a machine fault - see the provenance panel" },
  { mode: "healthy",      seconds: 20, note: "sensor re-bonded - back to baseline" },
];

let scenarioActive = false;
let scenarioStep = 0;
let scenarioStepStartedAt = 0;

function startScenario() {
  scenarioActive = true;
  scenarioStep = 0;
  scenarioStepStartedAt = Date.now();
  applyScenarioStep();
}

function applyScenarioStep() {
  const step = SCENARIO[scenarioStep];
  mode = step.mode;
  if (mode === "degrading") degradeStartedAt = Date.now();
  const total = SCENARIO.reduce((a, s) => a + s.seconds, 0);
  console.log(
    `\n>> [scenario ${scenarioStep + 1}/${SCENARIO.length}, loop is ${total}s] ` +
    `${step.mode} for ${step.seconds}s - ${step.note}`
  );
}

function tickScenario() {
  if (!scenarioActive) return;
  const step = SCENARIO[scenarioStep];
  if ((Date.now() - scenarioStepStartedAt) / 1000 >= step.seconds) {
    scenarioStep = (scenarioStep + 1) % SCENARIO.length;
    scenarioStepStartedAt = Date.now();
    applyScenarioStep();
  }
}

// ---------------------------------------------------------------------------
// Signal synthesis
// ---------------------------------------------------------------------------

/** Box-Muller gaussian. Real sensor noise is gaussian; Math.random() is
 *  uniform and has a crest factor far too low to be realistic. */
function gaussian() {
  let u = 0, v = 0;
  while (u === 0) u = Math.random();
  while (v === 0) v = Math.random();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

/**
 * Build one window of gravity-removed acceleration and reduce it with exactly
 * the same arithmetic as the firmware.
 */
function synthesiseWindow(cfg) {
  const dt = 1 / SAMPLE_RATE_HZ;
  const phase0 = Math.random() * 2 * Math.PI;

  // A loose sensor's amplitude wanders between windows; a bolted one does not.
  const gain = cfg.erratic ? 0.55 + Math.random() * 1.5 : 1;

  const impactPeriodS = cfg.impactsPerRev > 0
    ? 1 / (RUNNING_HZ * cfg.impactsPerRev)
    : Infinity;
  let nextImpactAt = Math.random() * impactPeriodS;

  let sumSqX = 0, sumSqY = 0, sumSqZ = 0;
  let peak = 0;

  for (let i = 0; i < SAMPLES; i++) {
    const t = i * dt;
    let dx = 0, dy = 0, dz = 0;

    // Sum the harmonic content. X and Y are in quadrature because the two
    // radial directions see the same rotating force 90 degrees apart - that is
    // what a rotating unbalance force actually does to a pair of orthogonal
    // sensors, and it is why X and Y track each other on the dashboard.
    for (const h of cfg.harmonics) {
      const w = 2 * Math.PI * RUNNING_HZ * h.order * t + phase0 * h.order;
      dx += gain * h.radial * Math.sin(w);
      dy += gain * h.radial * Math.cos(w);
      dz += gain * h.axial  * Math.sin(w + Math.PI / 4);
    }

    // Broadband noise floor on every axis.
    dx += cfg.noise * gaussian();
    dy += cfg.noise * gaussian();
    dz += cfg.noise * gaussian();

    // Impulsive content: sharp, exponentially decaying transients. These drive
    // the crest factor up while barely moving the RMS.
    //
    // [YAHIA] The decay constant matters more than it looks. At 500 Hz we
    // sample every 2 ms, so an impact that rings out in 1.2 ms is often missed
    // entirely and sometimes caught at its peak - which made the measured
    // crest factor swing between 1.9 and 8.2 window to window and the fault
    // classify as anything from NORMAL to CRITICAL. IMPACT_DECAY_S is 4 ms so
    // each impact spans two or three samples and is captured consistently.
    //
    // That is not a fudge for the demo - it is the more physical figure. A
    // mechanical impact transmitted through a motor housing rings for
    // milliseconds, not microseconds; the 1.2 ms value was too fast for the
    // structure. It does illustrate a real limitation worth stating out loud:
    // at 500 Hz we can detect that impacting is happening, but we cannot
    // resolve the shape of an individual impact.
    if (cfg.impactG > 0 && t >= nextImpactAt) {
      const decay = Math.exp(-((t - nextImpactAt) / IMPACT_DECAY_S));
      const kick = gain * cfg.impactG * decay * (0.95 + Math.random() * 0.10);
      dx += kick;
      dy += kick * 0.6;
      dz += kick * 0.3;
      if (t - nextImpactAt > IMPACT_DECAY_S * 3) nextImpactAt += impactPeriodS;
    }

    sumSqX += dx * dx;
    sumSqY += dy * dy;
    sumSqZ += dz * dz;

    const mag = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (mag > peak) peak = mag;
  }

  const rmsX = Math.sqrt(sumSqX / SAMPLES);
  const rmsY = Math.sqrt(sumSqY / SAMPLES);
  const rmsZ = Math.sqrt(sumSqZ / SAMPLES);
  // Resultant RMS - same formula as the firmware (NOT the /3 in the PDF).
  const rmsTotal = Math.sqrt(rmsX ** 2 + rmsY ** 2 + rmsZ ** 2);
  const crest = rmsTotal > 1e-6 ? peak / rmsTotal : 0;

  return { rmsX, rmsY, rmsZ, rmsTotal, peak, crest };
}

/** Interpolate the degrading mode between healthy and unbalance. */
function currentConfig() {
  if (mode !== "degrading") return MODES[mode];
  const elapsed = (Date.now() - degradeStartedAt) / 1000;
  const k = Math.min(1, elapsed / DEGRADE_SECONDS);
  const a = MODES.healthy, b = MODES.unbalance;
  return {
    label: `${MODES.degrading.label} ${(k * 100).toFixed(0)}%`,
    noise: a.noise + k * (b.noise - a.noise),
    harmonics: [{
      order: 1,
      radial: a.harmonics[0].radial + k * (b.harmonics[0].radial - a.harmonics[0].radial),
      axial:  a.harmonics[0].axial  + k * (b.harmonics[0].axial  - a.harmonics[0].axial),
    }],
    impactG: 0, impactsPerRev: 0,
  };
}

// The MPU-6050 die temperature: ambient plus self-heating, drifting slowly.
// Deliberately realistic (~30-36 C). It is NOT a motor temperature and no
// fault mode drives it, because no fault mode CAN drive it.
let imuTempC = 31.5;
function stepTemperature() {
  imuTempC += (33.0 - imuTempC) * 0.02 + gaussian() * 0.05;
  return imuTempC;
}

// ---------------------------------------------------------------------------
// MQTT publishing
// ---------------------------------------------------------------------------
const client = mqtt.connect(BROKER_URL);
let published = 0;

function banner() {
  console.log(`Simulator connected to ${BROKER_URL}`);
  console.log(`  device : ${DEVICE_ID}`);
  console.log(`  topic  : ${TOPIC}`);
  console.log(`  signal : ${SAMPLE_RATE_HZ} Hz x ${WINDOW_MS} ms windows, ${RPM} RPM (${RUNNING_HZ.toFixed(0)} Hz 1x)`);
  console.log("");
  console.log("  FAULT LIBRARY - press a key to switch live");
  for (const [k, m] of Object.entries(KEY_TO_MODE)) {
    console.log(`   ${k}  ${m.padEnd(14)} ${MODES[m].label}`);
    console.log(`      ${" ".repeat(15)}-> ${MODES[m].expect}`);
  }
  console.log("");
  console.log("   x  inject ONE abnormal window (shows the debounce refusing to alarm)");
  console.log("   s  play the scripted demo scenario on a loop");
  console.log("   q  quit");
  console.log("");
}

client.on("connect", () => {
  banner();

  if (args.scenario) {
    startScenario();
  } else {
    console.log(`  mode: ${mode} - ${MODES[mode].label}`);
    console.log(`  expect: ${MODES[mode].expect}`);
    // [YAHIA] The commonest confusion, said plainly: a healthy machine
    // produces no alarms, and that is correct behaviour, not a broken
    // simulator. Point at the modes that do alarm.
    if (mode === 'healthy') {
      console.log('');
      console.log('  NOTE: "healthy" never raises an alarm - that is the point of it.');
      console.log('        For danger data, press 2/3/5/6/7 above, or restart with:');
      console.log('          npm run sim:unbalance    RMS 0.63 g  -> CRITICAL');
      console.log('          npm run sim:bearing      crest 4.8   -> WARNING');
      console.log('          npm run sim:demo         cycles through every fault');
    }
    console.log('');
  }

  setInterval(() => {
    tickScenario();

    let cfg = currentConfig();
    let transientNote = "";

    // ---------------------------------------------------------------------
    // Single-window transient.
    //
    // This is the demo for the debounce. One window of severe vibration - a
    // knock on the bench, someone bumping the cable - is NOT a fault. The
    // dashboard will show the spike on the chart and report "1 of 3 windows
    // confirming CRITICAL", and it will NOT raise the alarm or spend an API
    // call. That is the behaviour the original design did not have, and it is
    // much easier to show than to explain.
    // ---------------------------------------------------------------------
    if (injectTransient) {
      injectTransient = false;
      cfg = {
        ...cfg,
        noise: cfg.noise,
        harmonics: [{ order: 1, radial: 1.10, axial: 0.35 }],
        impactG: 3.2, impactsPerRev: 2,
      };
      transientNote = "  <- one-window transient injected";
    }

    const s = synthesiseWindow(cfg);

    // Achieved sample rate jitters slightly, as it does on real hardware where
    // I2C timing is not perfectly deterministic. A loose sensor drags it down.
    const baseRate = cfg.rateHz || SAMPLE_RATE_HZ;
    const achievedRate = baseRate * (0.985 + Math.random() * 0.02);

    const r3 = (x) => Math.round(x * 1000) / 1000;
    const r2 = (x) => Math.round(x * 100) / 100;
    const r1 = (x) => Math.round(x * 10) / 10;

    const payload = {
      device_id: DEVICE_ID,
      schema: 2,
      uptime_ms: Date.now() - degradeStartedAt,

      vibration_rms:  r3(s.rmsTotal),
      vibration_peak: r3(s.peak),
      crest_factor:   r2(s.crest),
      rms_x: r3(s.rmsX),
      rms_y: r3(s.rmsY),
      rms_z: r3(s.rmsZ),

      sample_count:   Math.round(SAMPLES * (cfg.rateHz ? cfg.rateHz / SAMPLE_RATE_HZ : 1)),
      sample_rate_hz: r1(achievedRate),
      window_ms:      WINDOW_MS,

      imu_temp_c:     r1(stepTemperature()),

      // Backward-compatibility aliases, mirroring the firmware exactly.
      vibration_x: r3(s.rmsX),
      vibration_y: r3(s.rmsY),
      vibration_z: r3(s.rmsZ),
      temperature: r1(imuTempC),

      // No sensor fitted. Explicit null, never an invented constant.
      current: null,
      sound_level: null,

      // Simulation provenance. The dashboard surfaces this so a simulated
      // reading can never be mistaken for a measured one - which matters if
      // anyone screenshots the dashboard for the report.
      simulated: true,
      sim_mode: mode,
    };

    client.publish(TOPIC, JSON.stringify(payload));
    published++;

    if (transientNote) {
      console.log(
        `\n[${published}] TRANSIENT rms=${s.rmsTotal.toFixed(3)}g ` +
        `peak=${s.peak.toFixed(3)}g crest=${s.crest.toFixed(2)}${transientNote}`
      );
    } else {
      process.stdout.write(
        `\r[${String(published).padStart(5)}] ${mode.padEnd(13)} ` +
        `rms=${s.rmsTotal.toFixed(3)}g  peak=${s.peak.toFixed(3)}g  ` +
        `crest=${s.crest.toFixed(2)}  axial=${s.rmsZ.toFixed(3)}g  ` +
        `@${achievedRate.toFixed(0)}Hz    `
      );
    }
  }, WINDOW_MS);
});

client.on("error", (err) => {
  console.error("\nMQTT Client Error:", err.message);
});

// ---------------------------------------------------------------------------
// Live fault injection from the keyboard - this is the demo control.
// ---------------------------------------------------------------------------
// [YAHIA] The keyboard control only works when stdin is a real terminal.
//
// Running through `npm run sim` on Windows spawns the script via cmd.exe, and
// stdin is then NOT a TTY - so this whole block used to be skipped and the
// number keys did nothing at all. No error, no message, just a simulator that
// appeared to ignore the keyboard. Say so loudly and give the way out, rather
// than leaving someone pressing 2 at 4am wondering why nothing happens.
if (!process.stdin.isTTY) {
  console.log('  ┌──────────────────────────────────────────────────────────────┐');
  console.log('  │  KEYBOARD CONTROL UNAVAILABLE                                │');
  console.log('  │  stdin is not a terminal, which happens when npm spawns this │');
  console.log('  │  through cmd.exe. The number keys will not work here.        │');
  console.log('  │                                                              │');
  console.log('  │  Either run it directly:                                     │');
  console.log('  │    node esp32_firmware/src/simulator.js                      │');
  console.log('  │                                                              │');
  console.log('  │  or pick the fault on the command line:                      │');
  console.log('  │    npm run sim:unbalance      (CRITICAL)                     │');
  console.log('  │    npm run sim:bearing        (WARNING, via crest factor)    │');
  console.log('  │    npm run sim:demo           (cycles through everything)    │');
  console.log('  └──────────────────────────────────────────────────────────────┘');
  console.log('');
}

if (process.stdin.isTTY) {
  process.stdin.setRawMode(true);
  process.stdin.resume();
  process.stdin.on("data", (buf) => {
    const key = buf.toString();

    if (KEY_TO_MODE[key]) {
      scenarioActive = false;
      mode = KEY_TO_MODE[key];
      if (mode === "degrading") degradeStartedAt = Date.now();
      console.log(`\n>> ${mode}: ${MODES[mode].label}`);
      console.log(`   expect: ${MODES[mode].expect}`);
    } else if (key === "x" || key === "X") {
      injectTransient = true;
      console.log("\n>> transient armed - the NEXT window only will be severe.");
      console.log("   The dashboard should show the spike but NOT alarm:");
      console.log("   escalation needs 3 consecutive confirming windows.");
    } else if (key === "s" || key === "S") {
      startScenario();
    } else if (key === "q" || key === "") {
      console.log("\nstopping.");
      process.exit(0);
    }
  });
}
