# IoT Predictive Maintenance — full-stack monitoring layer

ESP32-S3 edge node → MQTT → Node.js → MySQL → live SSE dashboard → AI diagnosis.

This document covers the **backend, dashboard and firmware measurement layer**
(Yahia's scope). Read the "What changed and why" section before reviewing the
diff — several changes are corrections to real bugs, not preferences.

---

## Quick start

```bash
cp .env.example .env          # then edit MYSQL_* to match your MySQL
npm run setup                 # installs backend + dashboard, builds the UI

# three terminals:
npm run broker                # local MQTT broker (or use your Mosquitto)
npm start                     # backend + dashboard on http://localhost:3000
npm run sim                   # simulated edge node
```

Open <http://localhost:3000>. **No `.env` and no MySQL are needed to start** —
the backend runs in degraded mode and only the history panel is unavailable.

Press a key in the simulator's terminal to change the machine's condition live.
Measured values below are what the dashboard actually shows:

| key | mode | RMS | crest | axial Z | status | what it demonstrates |
|---|---|---|---|---|---|---|
| `1` | healthy | 0.077 | 2.27 | 0.043 | NORMAL | the baseline |
| `2` | unbalance | 0.626 | 1.25 | 0.058 | CRITICAL | 1x radial force, almost no axial |
| `3` | bearing | 0.145 | **4.79** | 0.061 | **WARNING** | **RMS is under the 0.25 g limit — only crest catches this** |
| `4` | degrading | ramps | — | — | NORMAL→CRITICAL | the trend crossing both limits |
| `5` | misalignment | 0.593 | 1.75 | **0.368** | CRITICAL | **6× the axial energy of unbalance** — how you tell them apart |
| `6` | looseness | 0.504 | 2.29 | 0.137 | CRITICAL | 0.5x subharmonic + many harmonics |
| `7` | resonance | 0.904 | 1.28 | 0.141 | CRITICAL | highest RMS, lowest crest — big but smooth |
| `8` | sensor_loose | 0.533 | 6.06 | 0.278 | *degraded* | **a MEASUREMENT fault, not a machine fault** |

Two more keys:

- **`x`** injects a single severe window. The dashboard shows the spike on the
  chart and reports *"1 of 3 windows confirming CRITICAL"* — and does **not**
  alarm. That is the debounce, and it is much easier to show than to explain.
- **`s`** plays a scripted scenario on a loop: baseline → degradation →
  unbalance → repair → bearing → misalignment → looseness → resonance → sensor
  fault → recovery. Start it and leave it running during the defence, or while
  recording the backup video. `--scenario=demo` starts in it.

Three of these are worth pausing on:

**`3` bearing** is the case that justifies the whole crest-factor addition. RMS
0.145 g sits *below* the 0.25 g warning limit, so an RMS-only threshold —
which is what the original design had — reports a healthy machine. The crest
rule catches it.

**`5` misalignment vs `2` unbalance** have almost identical RMS, and the
per-axis panel is the only thing that separates them: unbalance is a rotating
radial force (axial 0.058 g), misalignment pushes energy along the shaft
(axial 0.368 g). That is why the dashboard shows a per-axis breakdown at all.

**`8` sensor_loose** is not a machine fault. The accelerometer has come
unbonded, so it reads high, erratic, and spiky — indistinguishable from severe
damage if you only look at the numbers. The provenance panel raises *Degraded
acquisition* (301 Hz achieved against a 500 Hz target) and the recommended
action leads with "verify the sensor is still rigidly bonded". Telling a broken
machine from a broken measurement is a real skill and this is where the
dashboard demonstrates it.

Run `npm test` for the unit tests (no database, broker or network needed).

---

## What changed and why

### 1. The firmware was not measuring vibration

`loop()` took **one** accelerometer sample and then `delay(2000)`. Vibration on
this motor lives at tens-to-hundreds of Hz; sampling it at 0.5 Hz does not
measure it, it aliases it. Two consecutive readings from a healthy motor could
differ by more than the anomaly threshold purely by chance.

The firmware now samples at **500 Hz for 1 s** and publishes the statistics of
that window — RMS, peak, crest factor — which is what a real condition monitor
reports. Gravity is removed with a slow EMA (a ~0.16 Hz high-pass), so the node
self-calibrates to any mounting orientation.

> Note: the project PDF gives `RMS = √((ax²+ay²+az²)/3)`. That `/3` is wrong —
> it computes mean per-axis energy and understates the true resultant by √3.
> The firmware uses the resultant, `√(rmsX² + rmsY² + rmsZ²)`.

### 2. Three of the six "sensor" fields were not real

| field | what it was |
|---|---|
| `current` | the hardcoded literal `2.4`. No current sensor is fitted. |
| `sound_level` | the hardcoded literal `45.0`. No microphone is fitted. |
| `temperature` | the **MPU-6050's own die temperature**, presented as the motor's. It sits near ambient+5 °C and cannot reach the 75 °C threshold `server.js` tested against — that branch of the anomaly rule was dead code. |

`current` and `sound_level` are now published as `null`; the die temperature is
renamed `imu_temp_c`. The dashboard's **Measurement provenance** panel states
for every field whether it is measured, derived, or not fitted.

### 3. Two bugs that would have broken the demo silently

- **PubSubClient's default buffer is 256 bytes** and `publish()` returns false
  and sends *nothing* above it. The v2 payload is ~330 bytes. The ESP32 would
  have connected fine, printed nothing you'd notice, and never delivered a
  message. Fixed with `client.setBufferSize()`.
- **`ArduinoJson StaticJsonDocument<256>`** would have silently truncated the
  payload into invalid JSON. Raised to 512.

### 4. Classification moved out of the LLM

The old handler called Gemini inside the MQTT message callback on every
anomalous packet — blocking ingest for 1–3 s each time, so telemetry stopped
being recorded exactly when a fault appeared. At 1 Hz that is 3,600 API calls
an hour.

Now: **`lib/status.js` decides the status deterministically** (microseconds,
reproducible, and it prints the rule that fired), and the model is asked only
to write the maintenance narrative *about* that verdict — on a confirmed status
transition, subject to a per-device cooldown, never on the ingest path.

That separation is the answer to "isn't the AI just a gimmick?": the LLM does
the language task it is good at, and a rule does the classification a rule is
good at.

### 5. Crest factor — the diagnostic that pays for itself

`crest = peak / RMS` describes the *shape* of the vibration, not its size.

- ~1.2–2.0 → energy smooth and concentrated at running speed → **unbalance**
- above 4 → energy in short repeated impacts → **bearing or gear damage**

This matters because **a bearing fault barely moves the RMS**. Measured on the
simulator: RMS goes 0.080 → 0.141 g (still under the 0.25 g warning limit)
while crest goes 2.24 → 4.89. An RMS-only threshold calls that healthy. The
crest rule catches it, and it costs one division per window.

### 6. Debounce, so alarms mean something

Escalation requires 3 consecutive confirming windows; clearing requires 8.
Asymmetric on purpose — quick to worry, slow to relax. Without it a single
bench knock flips the dashboard red and fires an API call.

---

## Architecture

```
ESP32-S3 + MPU-6050          500 Hz sampling, 1 s windows
   │                         gravity-removed RMS / peak / crest computed AT THE EDGE
   │ MQTT  factory/motor/telemetry
   ▼
Mosquitto (or npm run broker)
   │
   ▼
server.js ──▶ lib/normalize.js   validate + canonicalise (trust boundary)
          ──▶ lib/status.js      deterministic NORMAL / WARNING / CRITICAL
          ──▶ lib/bus.js         SSE push to every open dashboard  ← never blocked
          ──▶ lib/store.js       batched INSERT, degrades gracefully
          ──▶ lib/ai.js          narrative only, on transition + cooldown
   │
   ▼
dashboard/ (React + Vite)   EventSource → live charts, status, provenance
```

### Why SSE and not polling

The project docs specify polling `/api/telemetry` every 500 ms. That is 172,800
HTTP requests and database queries per day per open tab, to deliver data that
arrives once a second — and a new reading still waits up to 500 ms to appear.
SSE inverts it: one connection, zero database load, sub-millisecond latency.
The browser reconnects on its own. WebSockets would add a dependency and a
reconnection state machine for a channel that only ever flows one way.

### Failure modes, deliberately

| what breaks | what still works |
|---|---|
| MySQL down | live stream, status, AI, dashboard. Only history is lost. |
| Model API down/slow | deterministic fallback analyst writes the text; the UI says the call failed. |
| Backend down | dashboard shows a red "not connected" banner instead of stale numbers. |
| ESP32 goes silent | watchdog marks the node **OFFLINE** after 10 s. A dead node must never keep showing green. |
| Malformed MQTT payload | discarded, logged at 1-in-100 to avoid flooding the terminal. |
| Hostile MQTT payload | `device_id` is stripped of markup and length-capped; NaN/Infinity/negative values are rejected. |

---

## API

| method | route | purpose |
|---|---|---|
| GET | `/api/stream` | **SSE.** Events: `snapshot`, `reading`, `status`, `diagnosis`, `device_offline`, `device_online` |
| GET | `/api/health` | backend, broker, database, AI provider state |
| GET | `/api/config` | thresholds + AI config (the UI reads these, never hardcodes them) |
| GET | `/api/devices` | known devices with live status |
| GET | `/api/latest?device=` | latest reading |
| GET | `/api/history?device=&minutes=&maxPoints=` | server-side downsampled time series |
| GET | `/api/diagnostics?device=&limit=` | past AI assessments |
| POST | `/api/diagnose` | `{ device }` — request an assessment now |

`/api/history` buckets server-side because a device produces 86,400 rows a day.
Note the aggregation choice: **RMS is averaged, peak and crest are maxed.**
Averaging a peak smooths away the exact transient that peak detection exists to
catch.

---

## Payload contract (schema v2)

```json
{
  "device_id": "ESP32S3_Motor_01",
  "schema": 2,
  "vibration_rms": 0.142,     "vibration_peak": 0.694,  "crest_factor": 4.89,
  "rms_x": 0.091, "rms_y": 0.089, "rms_z": 0.061,
  "sample_count": 500, "sample_rate_hz": 497.6, "window_ms": 1000,
  "imu_temp_c": 32.4,
  "vibration_x": 0.091, "vibration_y": 0.089, "vibration_z": 0.061,
  "temperature": 32.4,
  "current": null, "sound_level": null
}
```

All vibration values are **g, gravity removed**. `vibration_x/y/z` and
`temperature` are backward-compatibility aliases so a v1 backend keeps working
during the migration; delete them once v2 is on main. `sample_rate_hz` is the
rate the node *achieved* — the dashboard marks a reading degraded below 400 Hz,
because an under-sampled RMS is a number without a meaning.

---

## For Oday — the Grok integration

There is no Grok code in the repo (`git grep -i grok` across all history returns
nothing), so `lib/ai.js` defines the contract and ships a working offline stub.
To plug in the real call you only need to fill in one function:

1. Set `AI_PROVIDER=grok` and `GROK_API_KEY` in `.env`.
2. `callGrok()` already posts to `https://api.x.ai/v1/chat/completions` with
   `Authorization: Bearer <key>`, OpenAI-compatible body, `temperature: 0.2`.
3. The prompt asks for JSON `{severity, probable_cause, action_plan, confidence}`
   and `extractJson()` parses it out of fences or surrounding prose.
4. Anything that fails — timeout, 429, bad JSON — falls back to the stub and
   records the error, which the UI shows honestly rather than hiding.

Please **don't** move classification into the model. `lib/status.js` has the
reasoning in its header comment.

---

## Known limits — state these before the panel finds them

- **250 Hz usable bandwidth** (Nyquist at 500 Hz). Covers running speed and low
  harmonics. Bearing defect frequencies often sit above 1 kHz, so this system
  reports a **broadband severity trend**, not a bearing defect classifier. The
  crest factor indicates *impacting is present*; confirming *which* defect needs
  a spectrum.
- The MPU-6050's anti-alias filter is at its widest (260 Hz), so energy above
  that folds back attenuated rather than being removed.
- Thresholds are calibrated to this rig, not ISO 10816 — that standard is
  defined in mm/s of velocity at the bearing housing, and we measure
  acceleration in g on a hobby motor.
- Gravity removal is statistical (EMA), which is valid only because the sensor
  is rigidly bonded and its orientation is fixed.
- The MQTT broker is unauthenticated on the LAN. Fine for a lab; `lib/normalize.js`
  treats every payload as untrusted input regardless.

---

## Layout

```
server.js                      MQTT ingest, static hosting, watchdog
database.js                    pool + idempotent self-migration
lib/normalize.js               validation and trust boundary
lib/status.js                  deterministic condition assessment  ← read this one
lib/bus.js                     SSE hub + in-memory ring buffer
lib/store.js                   batched writes, downsampled reads
lib/ai.js                      grok | gemini | offline stub
routes/api.js                  HTTP surface
migrations/002_*.sql           additive schema change (also applied automatically)
tools/broker.js                dev MQTT broker, removes the Mosquitto dependency
tests/status.test.js           17 unit tests, no external services
esp32_firmware/src/main.cpp    windowed vibration acquisition
esp32_firmware/src/simulator.js  physically realistic stand-in for the node
dashboard/                     React + Vite
```
