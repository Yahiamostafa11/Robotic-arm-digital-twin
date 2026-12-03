/**
 * lib/alarms.js
 * ----------------------------------------------------------------------------
 * [YAHIA] Latching alarms with acknowledgement.
 *
 * WHY THIS IS NOT THE SAME THING AS `status`
 *
 * The dashboard already shows a status, and a status is a CONTINUOUS property:
 * it is whatever the machine's condition is right now, and it disappears the
 * moment the condition changes. That is fine for a screen someone is watching,
 * and useless for everything else:
 *
 *   - If the motor goes CRITICAL at 3am and recovers by 8am, the status is
 *     NORMAL when you walk in and you never learn it happened.
 *   - Nothing records that a human ever SAW the problem.
 *   - There is no difference between "nobody has looked at this yet" and
 *     "someone looked and is dealing with it".
 *
 * An alarm is a LATCHED EVENT. It is raised once when the condition appears,
 * it survives the condition going away, and it is only retired when a person
 * acknowledges it. That is the difference between a status indicator and an
 * alarm system, and it is the thing Oday actually asked for.
 *
 * ----------------------------------------------------------------------------
 * THE STATE MODEL  (following the shape of ISA-18.2, the industrial alarm
 * management standard, without claiming compliance with it)
 *
 * Two INDEPENDENT axes, which is the part people usually get wrong:
 *
 *   condition:        ACTIVE  -> CLEARED     (the machine)
 *   acknowledgement:  UNACK   -> ACKED       (the human)
 *
 * So there are four real states, and all four matter:
 *
 *   ACTIVE + UNACK    something is wrong and nobody has noticed   <- annunciate
 *   ACTIVE + ACKED    something is wrong, someone is on it        <- silence
 *   CLEARED + UNACK   it fixed itself and nobody ever saw it      <- STILL SHOW
 *   CLEARED + ACKED   done                                        <- archive
 *
 * The third state is the one that justifies the whole design. Acknowledging is
 * NOT the same as fixing, and a fault that came and went unobserved is exactly
 * the kind of thing predictive maintenance exists to catch.
 *
 * ----------------------------------------------------------------------------
 * FLOOD SUPPRESSION
 *
 * At 1 Hz, a naive "alarm on every bad reading" produces 3,600 alarms an hour
 * and the operator stops reading them. That failure mode has a name - alarm
 * flooding - and it has killed people in real plants. Here: one alarm per
 * device per episode. A worsening condition ESCALATES the existing alarm
 * (and re-annunciates, because worse is news); a steady condition adds
 * nothing.
 */

'use strict';

const ALARM_ON_WARNING = String(process.env.ALARM_ON_WARNING || 'true') === 'true';
const RING = Number(process.env.ALARM_BUFFER_SIZE || 100);

const SEVERITY_RANK = { WARNING: 1, CRITICAL: 2 };

/** Alarms held in process, newest first. The database is the durable record;
 *  this keeps the dashboard working when MySQL is absent. */
const alarms = [];
let nextLocalId = 1;

/** device_id -> the currently ACTIVE alarm for that device, if any. */
const activeByDevice = new Map();

function isAlarmWorthy(status) {
  if (status === 'CRITICAL') return true;
  if (status === 'WARNING') return ALARM_ON_WARNING;
  return false;
}

function record(alarm) {
  alarms.unshift(alarm);
  if (alarms.length > RING) alarms.length = RING;
  return alarm;
}

/**
 * Feed a confirmed status transition in. Returns what happened so the caller
 * can broadcast it, or null when nothing did.
 *
 * @param {object} reading  the enriched reading that caused the transition
 * @param {object} verdict  from status.evaluate()
 * @returns {{type:'raised'|'escalated'|'cleared', alarm:object}|null}
 */
function onStatusTransition(reading, verdict) {
  const device = reading.device_id;
  const existing = activeByDevice.get(device);
  const worthy = isAlarmWorthy(verdict.status);

  // ---- condition has returned to normal -----------------------------------
  if (!worthy) {
    if (!existing) return null;
    existing.cleared_at = new Date();
    existing.cleared_status = verdict.status;
    activeByDevice.delete(device);
    // NOTE: deliberately NOT removed from the list. If it was never
    // acknowledged it stays visible - see the state model above.
    return { type: 'cleared', alarm: existing };
  }

  // ---- condition is bad ----------------------------------------------------
  if (existing) {
    const worse = SEVERITY_RANK[verdict.status] > SEVERITY_RANK[existing.severity];
    if (!worse) return null;   // flood suppression: same or better, say nothing

    // Escalation. Re-annunciate by clearing the acknowledgement: a technician
    // who accepted a WARNING has not accepted a CRITICAL.
    existing.severity = verdict.status;
    existing.reason = verdict.reason;
    existing.escalated_at = new Date();
    existing.acked_at = null;
    existing.acked_by = null;
    existing.vibration_rms = reading.vibration_rms;
    existing.vibration_peak = reading.vibration_peak;
    existing.crest_factor = reading.crest_factor;
    return { type: 'escalated', alarm: existing };
  }

  const alarm = record({
    id: `local-${nextLocalId++}`,
    db_id: null,
    device_id: device,
    severity: verdict.status,
    reason: verdict.reason,
    raised_at: new Date(),
    escalated_at: null,
    acked_at: null,
    acked_by: null,
    cleared_at: null,
    cleared_status: null,
    // Snapshot of what tripped it. Denormalised on purpose: an alarm must stay
    // readable even after the telemetry rows behind it are pruned.
    vibration_rms: reading.vibration_rms,
    vibration_peak: reading.vibration_peak,
    crest_factor: reading.crest_factor,
    is_simulated: !!reading.is_simulated,
  });
  activeByDevice.set(device, alarm);
  return { type: 'raised', alarm };
}

/** Acknowledge one alarm. Returns the alarm, or null if not found. */
function acknowledge(id, who = 'operator') {
  const alarm = alarms.find((a) => a.id === id || String(a.db_id) === String(id));
  if (!alarm) return null;
  if (alarm.acked_at) return alarm;          // idempotent
  alarm.acked_at = new Date();
  alarm.acked_by = String(who).slice(0, 50);
  return alarm;
}

/** Acknowledge everything outstanding - the "silence all" button. */
function acknowledgeAll(who = 'operator') {
  const changed = [];
  for (const a of alarms) {
    if (!a.acked_at) {
      a.acked_at = new Date();
      a.acked_by = String(who).slice(0, 50);
      changed.push(a);
    }
  }
  return changed;
}

/**
 * Alarms that still need a human: anything unacknowledged, plus anything
 * acknowledged but still active. This is what drives the banner.
 */
function outstanding(device = null) {
  return alarms.filter((a) =>
    (!a.acked_at || !a.cleared_at) && (!device || a.device_id === device)
  );
}

function list({ device = null, limit = 50, includeResolved = true } = {}) {
  return alarms
    .filter((a) => (!device || a.device_id === device))
    .filter((a) => includeResolved || !(a.acked_at && a.cleared_at))
    .slice(0, limit);
}

/** Counts for the banner: how loud should this be? */
function summary(device = null) {
  const rel = alarms.filter((a) => !device || a.device_id === device);
  const unackedCritical = rel.filter((a) => !a.acked_at && a.severity === 'CRITICAL').length;
  const unackedWarning  = rel.filter((a) => !a.acked_at && a.severity === 'WARNING').length;
  const activeCount     = rel.filter((a) => !a.cleared_at).length;
  return {
    unacked: unackedCritical + unackedWarning,
    unacked_critical: unackedCritical,
    unacked_warning: unackedWarning,
    active: activeCount,
    // The dashboard should make noise only while something is unacknowledged.
    // Once a human has accepted it, the audible alarm stops even though the
    // condition may persist - that is what acknowledgement MEANS, and an alarm
    // you cannot silence is one people learn to ignore.
    should_annunciate: unackedCritical + unackedWarning > 0,
    highest_unacked: unackedCritical ? 'CRITICAL' : unackedWarning ? 'WARNING' : null,
  };
}

/** Rehydrate from the database at startup so a restart does not lose alarms
 *  a technician has not yet acknowledged. */
function hydrate(rows) {
  for (const r of rows.reverse()) {
    const alarm = {
      id: `db-${r.id}`,
      db_id: r.id,
      device_id: r.device_id,
      severity: r.severity,
      reason: r.reason,
      raised_at: r.raised_at,
      escalated_at: r.escalated_at,
      acked_at: r.acked_at,
      acked_by: r.acked_by,
      cleared_at: r.cleared_at,
      cleared_status: null,
      vibration_rms: r.vibration_rms,
      vibration_peak: r.vibration_peak,
      crest_factor: r.crest_factor,
      is_simulated: !!r.is_simulated,
    };
    record(alarm);
    if (!alarm.cleared_at) activeByDevice.set(alarm.device_id, alarm);
  }
}

module.exports = {
  onStatusTransition, acknowledge, acknowledgeAll,
  outstanding, list, summary, hydrate,
  config: { alarmOnWarning: ALARM_ON_WARNING },
};
