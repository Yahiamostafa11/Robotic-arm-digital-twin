/**
 * lib/ai.js
 * ----------------------------------------------------------------------------
 * [YAHIA] Generative diagnosis layer.
 *
 * SCOPE - read this before changing anything here.
 * This module does NOT decide whether the machine is healthy. lib/status.js
 * already did that, deterministically, before this module is ever called. What
 * this does is turn a verdict plus its supporting numbers into the prose a
 * technician would act on: probable cause and a recommended action.
 *
 * That boundary is deliberate and it is the answer to "why is the AI part not
 * just a gimmick": the LLM is used for the one thing it is genuinely better at
 * than a rule (writing a contextual explanation), and kept away from the thing
 * a rule is better at (classification).
 *
 * ----------------------------------------------------------------------------
 * PROVIDERS
 *   stub    (default) - no network, no key, deterministic. The dashboard is
 *                       fully functional offline and during the demo even if
 *                       the lab Wi-Fi or the API is down. Clearly labelled as
 *                       'stub' in the UI so it is never mistaken for the LLM.
 *   grok              - xAI, POST https://api.x.ai/v1/chat/completions
 *   gemini            - kept because Oday's original server.js used it
 *
 * Set AI_PROVIDER in .env. The contract below is identical for all three, so
 * whoever writes the real integration only fills in one function.
 *
 * ----------------------------------------------------------------------------
 * WHY THE COOLDOWN AND THE TRANSITION GATE
 * The original code called the model inside the MQTT message handler on every
 * anomalous packet. At 1 Hz with a fault present that is 3,600 calls an hour,
 * each one blocking the ingest loop for 1-3 seconds - so telemetry stops being
 * recorded while the model thinks. Here: only a CONFIRMED TRANSITION into a
 * bad state triggers a call, at most once per cooldown per device, and the
 * call never blocks ingest (it is fired and awaited off the hot path).
 */

'use strict';

const PROVIDER   = (process.env.AI_PROVIDER || 'stub').toLowerCase();
const TIMEOUT_MS = Number(process.env.AI_TIMEOUT_MS || 15000);
const COOLDOWN_MS= Number(process.env.AI_COOLDOWN_MS || 120000);   // 2 minutes

// ---------------------------------------------------------------------------
// [YAHIA] GROQ and GROK ARE NOT THE SAME THING. This cost us a wrong
// integration, so it is worth being explicit:
//
//   Groq  (api.groq.com)  keys start "gsk_"  env GROQ_API_KEY
//         An inference provider that serves open models (Llama, GPT-OSS)
//         extremely fast. This is what Oday's key is.
//
//   Grok  (api.x.ai)      keys start "xai-"  env GROK_API_KEY
//         xAI's own model. Different company, different endpoint.
//
// Both are OpenAI-compatible so the request shape is identical; only the URL,
// the key and the model names differ. The guard at the bottom of this block
// catches the mix-up at startup instead of at the first alarm.
// ---------------------------------------------------------------------------
const GROQ_URL   = process.env.GROQ_API_URL || 'https://api.groq.com/openai/v1/chat/completions';
const GROQ_MODEL = process.env.GROQ_MODEL   || 'llama-3.3-70b-versatile';
const GROQ_KEY   = process.env.GROQ_API_KEY;

const GROK_URL   = process.env.GROK_API_URL || 'https://api.x.ai/v1/chat/completions';
const GROK_MODEL = process.env.GROK_MODEL   || 'grok-4';
const GROK_KEY   = process.env.GROK_API_KEY || process.env.XAI_API_KEY;

const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-2.0-flash';
const GEMINI_KEY   = process.env.GEMINI_API_KEY;

// Startup sanity check on the Groq/Grok confusion. Warn, do not throw: a
// misconfigured provider must never stop the monitoring system from running.
if (PROVIDER === 'grok' && !GROK_KEY && GROQ_KEY) {
  console.warn(
    '[ai] AI_PROVIDER=grok (xAI) but only GROQ_API_KEY is set.\n' +
    '     Groq and Grok are different services. You almost certainly want AI_PROVIDER=groq.'
  );
}
if (PROVIDER === 'groq' && GROQ_KEY && !GROQ_KEY.startsWith('gsk_')) {
  console.warn('[ai] GROQ_API_KEY does not start with "gsk_" - check you have not pasted an xAI key.');
}

/** device_id -> epoch ms of the last successful/attempted call */
const lastCallAt = new Map();

// ---------------------------------------------------------------------------
// The prompt.
//
// Note what it is given: not a raw sample, but the derived engineering
// features (RMS, peak, crest) plus the rule that fired. Giving the model the
// deterministic verdict and asking it to EXPLAIN that verdict keeps it from
// inventing a different one, which is the usual failure mode when you hand an
// LLM raw numbers and ask "is this bad?".
// ---------------------------------------------------------------------------
// [YAHIA] Asset-aware, not motor-only. The arm/sensor rig genuinely HAS a
// current sensor, a real surface-temperature probe, and a microphone - the
// motor node does not. Hardcoding "not measured - no current sensor fitted"
// here would make the prompt lie to the model the moment an arm reading came
// through it. Same honesty policy the rest of the project already applies to
// imu_temp_c vs a real motor temperature - it just now has to be conditional
// on what this particular reading actually carries, not on this file's
// motor-only origin.
function buildPrompt(reading, verdict) {
  const f = (v, d = 3) => (v === null || v === undefined ? 'not measured' : Number(v).toFixed(d));
  const has = (v) => v !== null && v !== undefined;
  const isArm = reading.asset_type === 'arm';

  const sensorLine = isArm
    ? 'MPU-6050 triaxial accelerometer on the arm rig; ACS712 current sense; DS18B20 surface probe; MAX9814 microphone'
    : 'MPU-6050 triaxial accelerometer, bonded to the motor housing';
  const tempLine = isArm
    ? `Surface temp........ ${f(reading.surface_temp_c, 1)} C  (DS18B20, a real surface reading)`
    : `Sensor die temp..... ${f(reading.imu_temp_c, 1)} C  (this is the ACCELEROMETER's own temperature, NOT the motor's)`;
  const currentLine = has(reading.current_a)
    ? `${f(reading.current_a, 2)} A (ACS712)`
    : 'not measured - no current sensor fitted';
  const acousticLine = has(reading.acoustic_level)
    ? `${f(reading.acoustic_level, 2)} (MAX9814, uncalibrated 0-1 envelope level, not a dB SPL figure)`
    : 'not measured - no microphone fitted';
  const voltageLine = has(reading.bus_voltage_v)
    ? `\n  Supply voltage....... ${f(reading.bus_voltage_v, 2)} V`
    : '';
  const servoLine = (has(reading.servo_base_deg) || has(reading.servo_pitch_deg) || has(reading.servo_gripper_deg))
    ? `\n  Commanded servo angles Base ${f(reading.servo_base_deg, 0)} deg | Pitch ${f(reading.servo_pitch_deg, 0)} deg | Gripper ${f(reading.servo_gripper_deg, 0)} deg (open-loop - commanded, not sensed position)`
    : '';

  return `You are an industrial rotating-machinery vibration analyst writing a maintenance work order.

MACHINE
  Asset ID............ ${reading.device_id}
  Sensor.............. ${sensorLine}
  Measurement......... broadband acceleration, gravity removed, ${reading.window_ms ?? 1000} ms windows at ${f(reading.sample_rate_hz, 0)} Hz
  Usable bandwidth.... ~${Math.round((reading.sample_rate_hz || 500) / 2)} Hz (Nyquist)

MEASURED FEATURES
  Overall RMS......... ${f(reading.vibration_rms)} g
  Peak................ ${f(reading.vibration_peak)} g
  Crest factor........ ${f(reading.crest_factor, 2)}
  Per-axis RMS........ X ${f(reading.rms_x)} g | Y ${f(reading.rms_y)} g | Z ${f(reading.rms_z)} g
  ${tempLine}
  Current draw........ ${currentLine}${voltageLine}
  Acoustic level...... ${acousticLine}${servoLine}

DETERMINISTIC VERDICT (already decided by the monitoring system - do not contradict it)
  Status.............. ${verdict.status}
  Rule that fired..... ${verdict.reason}

INTERPRETATION GUIDE
  Crest factor near 1.2-2.0 with elevated RMS => energy concentrated at running
  speed; suggests mass unbalance, misalignment or looseness.
  Crest factor above 4 => energy concentrated in short impacts; suggests rolling-
  element bearing damage, gear tooth defect, or mechanical rubbing.

CONSTRAINTS
  - Reason only from the features listed. Do not invent temperature, current,
    acoustic, speed or load data - most of it is not measured here.
  - We have no frequency spectrum, so do not claim a specific bearing defect
    frequency. Say what further measurement would be needed.
  - Be concise and specific. A technician reads this at the machine.

Reply with ONLY a JSON object, no markdown fence, in exactly this shape:
{
  "severity": "NORMAL" | "WARNING" | "CRITICAL",
  "probable_cause": "one or two sentences naming the most likely mechanical cause and the evidence for it",
  "action_plan": "two to four short imperative steps a technician should take, in order",
  "confidence": "low" | "medium" | "high"
}`;
}

// ---------------------------------------------------------------------------
// Response parsing. Models wrap JSON in prose or code fences no matter how
// firmly you ask them not to, so extract the first balanced object rather than
// trusting the whole body to parse.
// ---------------------------------------------------------------------------
function extractJson(text) {
  if (!text) return null;
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const body = fenced ? fenced[1] : text;
  const start = body.indexOf('{');
  if (start === -1) return null;
  let depth = 0;
  for (let i = start; i < body.length; i++) {
    if (body[i] === '{') depth++;
    else if (body[i] === '}') {
      depth--;
      if (depth === 0) {
        try { return JSON.parse(body.slice(start, i + 1)); }
        catch (_) { return null; }
      }
    }
  }
  return null;
}

async function withTimeout(fn) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try { return await fn(ctrl.signal); }
  finally { clearTimeout(timer); }
}

// ---------------------------------------------------------------------------
// Provider: Groq Cloud  (OpenAI-compatible chat completions)
//
// Default model is llama-3.3-70b-versatile: it reasons well enough for a
// diagnostic write-up, and Groq serves it at a few hundred tokens/second, so
// an assessment comes back in about a second rather than the 3-8 s a hosted
// frontier model takes. For an operator staring at a red alarm banner that
// difference is the whole experience.
//
// Alternatives if you want to trade quality for speed or vice versa:
//   llama-3.1-8b-instant   much faster, noticeably shallower reasoning
//   openai/gpt-oss-120b    stronger, still fast
// ---------------------------------------------------------------------------
async function callGroq(prompt) {
  if (!GROQ_KEY) throw new Error('GROQ_API_KEY is not set');

  const body = {
    model: GROQ_MODEL,
    messages: [
      { role: 'system', content: 'You are a precise industrial vibration analyst. You reply with a single JSON object and nothing else.' },
      { role: 'user', content: prompt },
    ],
    temperature: 0.2,   // low: consistent engineering language across runs,
                        // not creative variety
    max_tokens: 700,
    stream: false,
    // Groq honours OpenAI's JSON mode on most models. It REQUIRES the word
    // "JSON" to appear in the prompt, which ours does. If a given model
    // rejects it we retry without - see the catch below - because a working
    // diagnosis in prose beats a hard failure, and extractJson() copes.
    response_format: { type: 'json_object' },
  };

  const post = (payload) => withTimeout((signal) =>
    fetch(GROQ_URL, {
      method: 'POST',
      signal,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${GROQ_KEY}`,
      },
      body: JSON.stringify(payload),
    })
  );

  let res = await post(body);

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    // Retry once without JSON mode if that is what the model objected to.
    if (/response_format|json_object|json_validate/i.test(errText)) {
      const { response_format, ...plain } = body;
      res = await post(plain);
      if (!res.ok) {
        const e2 = await res.text().catch(() => '');
        throw new Error(`Groq ${res.status}: ${e2.slice(0, 200)}`);
      }
    } else {
      // Make the two most common failures self-explanatory rather than
      // leaving someone to decode a bare status code at 2am.
      if (res.status === 401) {
        throw new Error('Groq 401: invalid or revoked GROQ_API_KEY');
      }
      if (res.status === 429) {
        throw new Error('Groq 429: rate limit or quota exhausted - raise AI_COOLDOWN_MS');
      }
      if (res.status === 404) {
        throw new Error(`Groq 404: model "${GROQ_MODEL}" not available on this account`);
      }
      throw new Error(`Groq ${res.status}: ${errText.slice(0, 200)}`);
    }
  }

  const json = await res.json();
  return json?.choices?.[0]?.message?.content ?? '';
}

// ---------------------------------------------------------------------------
// Provider: xAI Grok  (OpenAI-compatible chat completions)
// ---------------------------------------------------------------------------
async function callGrok(prompt) {
  if (!GROK_KEY) throw new Error('GROK_API_KEY is not set');
  const res = await withTimeout((signal) =>
    fetch(GROK_URL, {
      method: 'POST',
      signal,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${GROK_KEY}`,
      },
      body: JSON.stringify({
        model: GROK_MODEL,
        messages: [
          { role: 'system', content: 'You are a precise industrial vibration analyst. You reply with JSON only.' },
          { role: 'user', content: prompt },
        ],
        temperature: 0.2,   // low: we want consistent engineering language,
                            // not creative variety, across repeated runs
        stream: false,
      }),
    })
  );
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`xAI ${res.status}: ${body.slice(0, 200)}`);
  }
  const json = await res.json();
  return json?.choices?.[0]?.message?.content ?? '';
}

// ---------------------------------------------------------------------------
// Provider: Google Gemini (kept for continuity with Oday's original server.js)
// ---------------------------------------------------------------------------
async function callGemini(prompt) {
  if (!GEMINI_KEY) throw new Error('GEMINI_API_KEY is not set');
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`;
  const res = await withTimeout((signal) =>
    fetch(url, {
      method: 'POST',
      signal,
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': GEMINI_KEY },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: { temperature: 0.2 },
      }),
    })
  );
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Gemini ${res.status}: ${body.slice(0, 200)}`);
  }
  const json = await res.json();
  return json?.candidates?.[0]?.content?.parts?.map((p) => p.text).join('') ?? '';
}

// ---------------------------------------------------------------------------
// Provider: offline stub.
//
// Not a placeholder that returns "TODO" - it encodes the same diagnostic
// reasoning the prompt describes, so the dashboard is genuinely usable with no
// API key and no internet. It is always labelled 'stub' in the response and in
// the UI, so nobody can mistake it for model output.
// ---------------------------------------------------------------------------
function callStub(reading, verdict) {
  const rms = reading.vibration_rms ?? 0;
  const crest = reading.crest_factor ?? 0;
  const axial = reading.rms_z ?? 0;
  const radial = Math.max(reading.rms_x ?? 0, reading.rms_y ?? 0);

  let probable_cause, action_plan, confidence = 'medium';

  // [YAHIA] The verdict can now come from the current/voltage rules in
  // lib/status.js, not just vibration - see which rule actually fired
  // (verdict.reason says so) rather than always narrating vibration, which
  // would be incoherent for a reading that tripped on a stall current with
  // an unremarkable RMS.
  const electrical = /current draw|supply voltage/i.test(verdict.reason || '');

  if (electrical && verdict.status !== 'NORMAL') {
    const overCurrent = /current draw/i.test(verdict.reason);
    if (overCurrent) {
      probable_cause =
        `Current draw ${(reading.current_a ?? 0).toFixed(2)} A tripped the ${verdict.status.toLowerCase()} ` +
        `limit. Sustained high current on a servo/motor circuit points to a mechanical jam, a locked rotor, ` +
        `or a load the actuator was not sized for - not a sensor fault, since current is measured directly.`;
      action_plan =
        '1. Stop commanding motion and de-energize the affected actuator. ' +
        '2. Check for a physical obstruction or bind through the joint\'s full range by hand. ' +
        '3. Verify the supply rail is not sagging under load (see supply voltage reading). ' +
        '4. If the jam clears and current returns to baseline, resume at reduced duty and keep trending.';
      confidence = 'medium';
    } else {
      const low = /brownout|below/i.test(verdict.reason);
      probable_cause = low
        ? `Supply voltage ${(reading.bus_voltage_v ?? 0).toFixed(2)} V has sagged toward brownout. Likely an ` +
          `undersized supply, a bad connection under load, or too many actuators drawing from one rail at once.`
        : `Supply voltage ${(reading.bus_voltage_v ?? 0).toFixed(2)} V is above the safe band for this rig. ` +
          `Likely a misconfigured supply or a regulator fault - continued operation risks damaging every ` +
          `component on this rail, not just the one being monitored.`;
      action_plan = low
        ? '1. Check the power adapter rating against total connected load. 2. Inspect supply wiring and connectors for a high-resistance joint. 3. Reduce simultaneous actuator load and re-check.'
        : '1. De-energize the rail immediately. 2. Verify the power adapter output with a multimeter before reconnecting. 3. Do not resume operation until voltage reads within the normal band.';
      confidence = 'high';
    }
    return JSON.stringify({ severity: verdict.status, probable_cause, action_plan, confidence });
  }

  if (verdict.status === 'NORMAL') {
    probable_cause =
      `No fault indicated. Overall RMS ${rms.toFixed(3)} g and crest factor ${crest.toFixed(2)} ` +
      `are both inside the baseline envelope for this asset.`;
    action_plan =
      '1. No action required. 2. Continue trending; investigate any sustained rise above the warning limit.';
    confidence = 'high';
  } else if (crest >= 4.0) {
    probable_cause =
      `Crest factor ${crest.toFixed(2)} against a modest overall RMS of ${rms.toFixed(3)} g means the ` +
      `energy is concentrated in short repetitive impacts rather than spread across the waveform. ` +
      `That pattern is characteristic of rolling-element bearing damage, a gear tooth defect, or a ` +
      `mechanical rub, rather than unbalance.`;
    action_plan =
      '1. Listen at the bearing housings with a stethoscope or probe for a repetitive tick. ' +
      '2. Check for shaft end-float and housing looseness by hand with the motor stopped. ' +
      '3. Capture a frequency spectrum before scheduling replacement - the current setup measures ' +
      'broadband level only and cannot confirm a bearing defect frequency. ' +
      '4. If the crest factor keeps climbing, plan a bearing change at the next stoppage.';
  } else if (radial > axial * 2.5 && rms > 0) {
    probable_cause =
      `Overall RMS ${rms.toFixed(3)} g is dominated by the radial axes (${radial.toFixed(3)} g) with a ` +
      `low crest factor of ${crest.toFixed(2)}, i.e. smooth energy concentrated near running speed. ` +
      `That is the classic signature of rotor mass unbalance; misalignment or soft foot are the ` +
      `next most likely candidates.`;
    action_plan =
      '1. Stop the motor and inspect the rotor and swing arm for an added, lost or displaced mass. ' +
      '2. Check mounting bolt torque and shim the base if the frame rocks. ' +
      '3. Re-run and confirm the RMS returns toward baseline. ' +
      '4. If it does not, check shaft alignment to the driven load.';
  } else {
    probable_cause =
      `Overall vibration RMS ${rms.toFixed(3)} g exceeds the configured limit with crest factor ` +
      `${crest.toFixed(2)}. Energy is broadband rather than impulsive, which points to a general ` +
      `increase in mechanical excitation - looseness, mounting degradation or increased load.`;
    action_plan =
      '1. Verify the sensor is still rigidly bonded - a loose accelerometer reads high and erratic. ' +
      '2. Check mounting hardware and the motor mounts for movement. ' +
      '3. Trend for the next 30 minutes and escalate if the level keeps rising.';
    confidence = 'low';
  }

  return JSON.stringify({ severity: verdict.status, probable_cause, action_plan, confidence });
}

// ---------------------------------------------------------------------------
// Public entry point
// ---------------------------------------------------------------------------

/** Is this device allowed to make a call right now? */
function cooldownRemainingMs(deviceId) {
  const last = lastCallAt.get(deviceId);
  if (!last) return 0;
  return Math.max(0, COOLDOWN_MS - (Date.now() - last));
}

/**
 * Produce a diagnosis.
 * @param {object} reading   normalized reading
 * @param {object} verdict   from status.evaluate()
 * @param {{source?: 'auto'|'manual', force?: boolean}} opts
 * @returns {Promise<object|null>} null when suppressed by cooldown
 */
async function diagnose(reading, verdict, opts = {}) {
  const source = opts.source || 'auto';

  // Manual requests from the dashboard bypass the cooldown only if explicitly
  // forced, so a technician mashing the button cannot run up the bill either.
  const remaining = cooldownRemainingMs(reading.device_id);
  if (remaining > 0 && !opts.force) {
    return null;
  }
  lastCallAt.set(reading.device_id, Date.now());

  const prompt = buildPrompt(reading, verdict);
  const startedAt = Date.now();

  let raw = '';
  let provider = PROVIDER;
  let error = null;

  try {
    if (PROVIDER === 'groq') raw = await callGroq(prompt);
    else if (PROVIDER === 'grok') raw = await callGrok(prompt);
    else if (PROVIDER === 'gemini') raw = await callGemini(prompt);
    else { provider = 'stub'; raw = callStub(reading, verdict); }
  } catch (e) {
    // A failed model call must NEVER take the monitoring system down with it.
    // Fall back to the deterministic stub, record the error, and carry on -
    // the dashboard still shows a usable diagnosis and an honest banner
    // saying the provider failed.
    error = e.name === 'AbortError' ? `timeout after ${TIMEOUT_MS} ms` : e.message;
    provider = `${PROVIDER}->stub`;
    raw = callStub(reading, verdict);
  }

  const parsed = extractJson(raw) || {};

  return {
    device_id: reading.device_id,
    triggered_at: new Date(),
    trigger_source: source,
    provider,
    model: provider.startsWith('groq') ? GROQ_MODEL
         : provider.startsWith('grok') ? GROK_MODEL
         : provider.startsWith('gemini') ? GEMINI_MODEL
         : null,

    // Snapshot of what the diagnosis was made from.
    vibration_rms: reading.vibration_rms,
    vibration_peak: reading.vibration_peak,
    crest_factor: reading.crest_factor,
    status: verdict.status,
    status_reason: verdict.reason,

    severity: parsed.severity || verdict.status,
    probable_cause: parsed.probable_cause || null,
    action_plan: parsed.action_plan || null,
    confidence: parsed.confidence || null,
    raw_response: raw,

    latency_ms: Date.now() - startedAt,
    error,
  };
}

module.exports = {
  diagnose,
  cooldownRemainingMs,
  config: {
    provider: PROVIDER,
    // null for the stub, so the dashboard never displays a model name for a
    // response no model produced.
    model: PROVIDER === 'groq' ? GROQ_MODEL
         : PROVIDER === 'grok' ? GROK_MODEL
         : PROVIDER === 'gemini' ? GEMINI_MODEL
         : null,
    cooldownMs: COOLDOWN_MS,
    // Surfaced so the UI can warn "provider is groq but no key is configured"
    // at a glance, instead of that only becoming visible on the first alarm.
    keyConfigured: PROVIDER === 'groq' ? !!GROQ_KEY
                 : PROVIDER === 'grok' ? !!GROK_KEY
                 : PROVIDER === 'gemini' ? !!GEMINI_KEY
                 : true,
  },
};
