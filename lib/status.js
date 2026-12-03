/**
 * lib/status.js
 * ----------------------------------------------------------------------------
 * [YAHIA] The deterministic condition-assessment engine.
 *
 * THIS, NOT THE LLM, DECIDES WHETHER THE MACHINE IS HEALTHY.
 *
 * That separation is the most important design decision in the backend, and it
 * is worth being able to defend out loud:
 *
 *   1. An alerting threshold must be REPRODUCIBLE. Ask this module the same
 *      question twice and you get the same answer. An LLM does not guarantee
 *      that, and "the AI said it was fine yesterday" is not an acceptable
 *      answer for a system whose purpose is to catch failures.
 *   2. It must be INSTANT. This runs in microseconds on every reading. An API
 *      round trip is 1-3 seconds and can fail, rate-limit, or time out - all
 *      of which would mean no status at all.
 *   3. It must be EXPLAINABLE. Every verdict returns the rule that produced it
 *      in plain words, so the dashboard can show WHY something is red.
 *   4. It costs nothing. The previous design called an LLM on every anomalous
 *      packet; at 1 Hz with a fault present that is 3,600 API calls an hour,
 *      which will rate-limit mid-demo.
 *
 * The LLM's job is to write the maintenance narrative ABOUT this verdict - the
 * probable cause and the recommended action. That is genuinely a language task.
 * Classification is not.
 *
 * ----------------------------------------------------------------------------
 * ON THE THRESHOLD VALUES
 *
 * These are EMPIRICAL, set against this specific test rig, and they are
 * configurable via .env. They are deliberately NOT presented as ISO 10816 /
 * 20816 limits: that standard is defined in mm/s of velocity measured at the
 * bearing housing, whereas we measure acceleration in g on a hobby motor. If
 * anyone asks whether this is ISO-compliant, the honest answer is no - it is a
 * calibrated relative trend for this machine, which is what condition
 * monitoring actually relies on in practice. Absolute limits would require
 * integrating acceleration to velocity and a proper accelerometer mount.
 *
 * Calibrate them by running the healthy motor for a few minutes and reading
 * the observed baseline off the dashboard: warn at roughly 2.5x baseline,
 * critical at roughly 5x.
 */

'use strict';

const cfg = {
  rmsWarn:      Number(process.env.RMS_WARN_G      || 0.25),
  rmsCritical:  Number(process.env.RMS_CRITICAL_G  || 0.50),

  // Crest factor is a SHAPE metric, not an energy metric. High crest with
  // modest RMS means the energy is concentrated in short impacts - the
  // classic early signature of bearing or gear damage, which an RMS-only
  // threshold misses entirely. (Measured on our simulator: a bearing fault
  // raises RMS 0.08 -> 0.14 g, which stays under rmsWarn, while crest goes
  // 2.2 -> 4.9. RMS alone would call that healthy.)
  crestWarn:     Number(process.env.CREST_WARN     || 4.0),
  crestCritical: Number(process.env.CREST_CRITICAL || 6.0),

  // Below this RMS the machine is essentially at rest and the crest factor is
  // just a ratio of noise to noise - meaningless and prone to false spikes.
  // Gate the crest rules behind it.
  crestMinRms:   Number(process.env.CREST_MIN_RMS  || 0.08),

  // ---------------------------------------------------------------------
  // Debounce. A single window crossing a threshold is not a fault - it can
  // be someone bumping the bench. Escalation requires N consecutive
  // confirming windows; de-escalation requires more, so the status does not
  // flicker between colours on the dashboard (and, critically, does not
  // re-trigger the AI on every flicker).
  //
  // Asymmetric on purpose: be quick to worry, slow to relax. That is the
  // correct bias for a system whose failure mode is a missed fault.
  // ---------------------------------------------------------------------
  confirmWindows: Number(process.env.STATUS_CONFIRM_WINDOWS || 3),
  clearWindows:   Number(process.env.STATUS_CLEAR_WINDOWS   || 8),

  // ---------------------------------------------------------------------
  // [YAHIA] Electrical rules for the arm/sensor rig (ACS712 + DC voltage
  // sensor). Additive: these only ever fire on a reading that actually HAS
  // current_a / bus_voltage_v, so they are a no-op for motor readings and
  // change nothing about the vibration rules above. See ARM_INTEGRATION.md
  // section 6 - this is the deterministic-rule half of the diagnostic-engine
  // writeup (load/friction via current drift, stall/jam protection,
  // under/over-voltage), same "classification is not the LLM's job" argument
  // the vibration rules already make.
  //
  // Defaults are placeholders sized for 1-3 SG90 servos on a 5V rail, not a
  // datasheet absolute limit - calibrate against the actual rig the same way
  // the vibration thresholds are calibrated: run it normally, read the
  // baseline current off the dashboard, set warn/critical from that.
  // ---------------------------------------------------------------------
  currentWarn:     Number(process.env.ARM_CURRENT_WARN_A     || 0.6),
  currentCritical: Number(process.env.ARM_CURRENT_CRITICAL_A || 1.0),

  // A supply rail that sags or spikes stresses every servo on it at once -
  // "prevent any over or less current and voltage" from a locked rotor is
  // exactly what these two bracket.
  voltageWarnLow:      Number(process.env.ARM_VOLTAGE_WARN_LOW_V      || 4.5),
  voltageCriticalLow:  Number(process.env.ARM_VOLTAGE_CRITICAL_LOW_V  || 4.2),
  voltageWarnHigh:     Number(process.env.ARM_VOLTAGE_WARN_HIGH_V     || 5.5),
  voltageCriticalHigh: Number(process.env.ARM_VOLTAGE_CRITICAL_HIGH_V || 6.0),
};

const RANK = { NORMAL: 0, WARNING: 1, CRITICAL: 2, UNKNOWN: -1 };

/** The vibration/crest rules - the motor node's whole classification, and
 *  still the whole story for a reading that has no electrical channel. */
function classifyVibration(reading) {
  const { vibration_rms: rms, crest_factor: crest } = reading;

  if (rms === null || rms === undefined) {
    return { status: 'UNKNOWN', reason: 'No vibration value in reading' };
  }

  // Energy rules first - they dominate.
  if (rms >= cfg.rmsCritical) {
    return {
      status: 'CRITICAL',
      reason: `Vibration RMS ${rms.toFixed(3)} g at or above critical limit ${cfg.rmsCritical} g`,
    };
  }

  // Shape rules. Only meaningful once the machine is actually running.
  if (crest !== null && crest !== undefined && rms >= cfg.crestMinRms) {
    if (crest >= cfg.crestCritical) {
      return {
        status: 'CRITICAL',
        reason: `Crest factor ${crest.toFixed(2)} at or above ${cfg.crestCritical} - severe impacting`,
      };
    }
    if (crest >= cfg.crestWarn) {
      return {
        status: 'WARNING',
        reason: `Crest factor ${crest.toFixed(2)} at or above ${cfg.crestWarn} - impacting, possible bearing damage`,
      };
    }
  }

  if (rms >= cfg.rmsWarn) {
    return {
      status: 'WARNING',
      reason: `Vibration RMS ${rms.toFixed(3)} g at or above warning limit ${cfg.rmsWarn} g`,
    };
  }

  return {
    status: 'NORMAL',
    reason: `Vibration RMS ${rms.toFixed(3)} g within normal limits (< ${cfg.rmsWarn} g)`,
  };
}

/** Current-draw rules: locked-rotor/jam protection and load-drift detection.
 *  Returns null (not CRITICAL/WARNING/NORMAL) when the reading has no
 *  current_a at all, so this is a true no-op for motor readings. */
function classifyCurrent(reading) {
  const { current_a: current } = reading;
  if (current === null || current === undefined) return null;

  if (current >= cfg.currentCritical) {
    return {
      status: 'CRITICAL',
      reason: `Current draw ${current.toFixed(2)} A at or above stall/jam limit ${cfg.currentCritical} A`,
    };
  }
  if (current >= cfg.currentWarn) {
    return {
      status: 'WARNING',
      reason: `Current draw ${current.toFixed(2)} A at or above warning limit ${cfg.currentWarn} A`,
    };
  }
  return { status: 'NORMAL', reason: `Current draw ${current.toFixed(2)} A within normal limits` };
}

/** Supply-rail rules: both directions matter. A sagging rail (brownout under
 *  load) and an overvoltage spike both stress every servo on it at once. */
function classifyVoltage(reading) {
  const { bus_voltage_v: v } = reading;
  if (v === null || v === undefined) return null;

  if (v <= cfg.voltageCriticalLow) {
    return { status: 'CRITICAL', reason: `Supply voltage ${v.toFixed(2)} V at or below critical brownout limit ${cfg.voltageCriticalLow} V` };
  }
  if (v >= cfg.voltageCriticalHigh) {
    return { status: 'CRITICAL', reason: `Supply voltage ${v.toFixed(2)} V at or above critical overvoltage limit ${cfg.voltageCriticalHigh} V` };
  }
  if (v <= cfg.voltageWarnLow) {
    return { status: 'WARNING', reason: `Supply voltage ${v.toFixed(2)} V at or below warning low limit ${cfg.voltageWarnLow} V` };
  }
  if (v >= cfg.voltageWarnHigh) {
    return { status: 'WARNING', reason: `Supply voltage ${v.toFixed(2)} V at or above warning high limit ${cfg.voltageWarnHigh} V` };
  }
  return { status: 'NORMAL', reason: `Supply voltage ${v.toFixed(2)} V within normal limits` };
}

/**
 * Instantaneous classification of a single reading, with no memory.
 *
 * Composes every rule family that reading has data for, and returns whichever
 * verdict ranks worst. On a motor reading (vibration only) this is exactly
 * the old classify() - current_a/bus_voltage_v are absent, so their
 * classifiers return null and drop out. On an arm reading it lets a stalled
 * servo's current spike win over a merely-elevated vibration reading, or vice
 * versa, without either rule family knowing the other exists.
 *
 * @returns {{status: string, reason: string}}
 */
function classify(reading) {
  const candidates = [
    classifyVibration(reading),
    classifyCurrent(reading),
    classifyVoltage(reading),
  ].filter(Boolean);

  return candidates.reduce((worst, c) => (RANK[c.status] > RANK[worst.status] ? c : worst));
}

/**
 * Per-device debounced state machine.
 *
 * Kept as a plain Map in process memory on purpose: this is derived state that
 * can be rebuilt from the next few readings, so persisting it would add
 * failure modes for no benefit. It does mean status starts as UNKNOWN after a
 * backend restart, which is correct - we genuinely do not know yet.
 */
const deviceState = new Map();

function stateFor(deviceId) {
  if (!deviceState.has(deviceId)) {
    deviceState.set(deviceId, {
      confirmed: 'UNKNOWN',
      confirmedReason: 'Awaiting first readings',
      candidate: null,
      candidateCount: 0,
      changedAt: null,
      lastSeen: null,
      readings: 0,
    });
  }
  return deviceState.get(deviceId);
}

/**
 * Feed a reading in, get the debounced verdict out.
 * @returns {{status, reason, instant, instantReason, transitioned, previous}}
 */
function evaluate(reading) {
  const st = stateFor(reading.device_id);
  const instant = classify(reading);

  st.lastSeen = Date.now();
  st.readings += 1;

  const previous = st.confirmed;
  let transitioned = false;

  if (instant.status === st.confirmed) {
    // Already there - reset any pending change.
    st.candidate = null;
    st.candidateCount = 0;
  } else {
    if (st.candidate === instant.status) {
      st.candidateCount += 1;
    } else {
      st.candidate = instant.status;
      st.candidateCount = 1;
    }

    // Escalating (getting worse) is fast; de-escalating is slow.
    const escalating = RANK[instant.status] > RANK[st.confirmed];
    const needed = st.confirmed === 'UNKNOWN'
      ? 1                                    // first ever reading: adopt at once
      : escalating ? cfg.confirmWindows : cfg.clearWindows;

    if (st.candidateCount >= needed) {
      st.confirmed = instant.status;
      st.confirmedReason = instant.reason;
      st.changedAt = Date.now();
      st.candidate = null;
      st.candidateCount = 0;
      transitioned = true;
    }
  }

  return {
    status: st.confirmed,
    reason: st.confirmedReason,
    instant: instant.status,
    instantReason: instant.reason,
    transitioned,
    previous,
    // Exposed so the UI can show "2 of 3 windows confirming WARNING" instead
    // of appearing frozen while the debounce is counting.
    pending: st.candidate,
    pendingCount: st.candidateCount,
    pendingNeeded: st.confirmed === 'UNKNOWN'
      ? 1
      : (RANK[st.candidate] > RANK[st.confirmed] ? cfg.confirmWindows : cfg.clearWindows),
  };
}

function snapshot() {
  return Object.fromEntries(deviceState);
}

module.exports = { classify, evaluate, snapshot, thresholds: cfg, RANK };
