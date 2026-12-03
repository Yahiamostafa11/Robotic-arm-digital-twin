import React from 'react';
import { StatusBadge, StatusIcon } from './Status.jsx';

/**
 * [YAHIA] The arm/sensor rig's condition card - same role as StatusHero
 * plays for the motor, but for the STM32+ESP32-S3 rig's electrical +
 * vibration channels (ACS712, DC voltage sensor, DS18B20, MAX9814, MPU6050)
 * instead of a single vibration figure. Kept as a separate component rather
 * than branching inside StatusHero: the two asset classes show fundamentally
 * different headline numbers (current/voltage here, vibration RMS there),
 * and a component that tries to be both ends up explaining neither well.
 */

const fmt = (v, d = 2) =>
  v === null || v === undefined || Number.isNaN(v) ? '—' : Number(v).toFixed(d);

export function ArmPanel({ reading, isOffline, thresholds }) {
  if (!reading) {
    return (
      <div className="card">
        <h2>Arm rig condition</h2>
        <div className="empty">Waiting for the first reading from this node…</div>
      </div>
    );
  }

  const status = isOffline ? 'UNKNOWN' : reading.status || 'UNKNOWN';
  const label = isOffline ? 'NODE OFFLINE' : status;
  const reason = isOffline
    ? 'This node has stopped publishing. The values below are the last received and are NOT current.'
    : (reading.status_instant === status && reading.status_instant_reason)
      ? reading.status_instant_reason
      : reading.status_reason;

  const pending =
    !isOffline && reading.status_pending && reading.status_pending !== reading.status
      ? `${reading.status_pending_count} of ${reading.status_pending_needed} windows confirming ${reading.status_pending}`
      : null;

  const dim = { opacity: isOffline ? 0.45 : 1 };

  return (
    <div className="card">
      <h2>Arm rig condition</h2>
      <div className="hero">
        <div style={{ minWidth: 210 }}>
          <StatusBadge status={status} label={label} />
          <div className="hero-figure" style={dim}>
            {fmt(reading.current_a)}
            <span className="unit">A</span>
          </div>
          <div className="hero-label">
            electrical draw (ACS712)
            {thresholds ? ` · warn ≥ ${thresholds.currentWarn} A · stall/jam ≥ ${thresholds.currentCritical} A` : ''}
          </div>
        </div>

        <div className="stat-row" style={{ flex: 1, ...dim }}>
          <div className="stat">
            <div className="k">Supply voltage</div>
            <div className="v">{fmt(reading.bus_voltage_v)}<span style={{ fontSize: 12, color: 'var(--text-muted)' }}> V</span></div>
          </div>
          <div className="stat">
            <div className="k">Surface temp</div>
            <div className="v">{fmt(reading.surface_temp_c, 1)}<span style={{ fontSize: 12, color: 'var(--text-muted)' }}> °C</span></div>
          </div>
          <div className="stat">
            <div className="k">Acoustic level</div>
            <div className="v">{fmt(reading.acoustic_level)}</div>
          </div>
          <div className="stat">
            <div className="k">Vibration RMS</div>
            <div className="v">{fmt(reading.vibration_rms, 3)}<span style={{ fontSize: 12, color: 'var(--text-muted)' }}> g</span></div>
          </div>
        </div>
      </div>

      {reason && <div className="hero-reason">{reason}</div>}

      {pending && (
        <div className="pending-note">
          <StatusIcon status={reading.status_pending} size={13} />
          {pending} — the status changes only after the change is sustained, so a
          single stray window cannot raise a false alarm.
        </div>
      )}

      <div className="armservo-row">
        <div className="armservo">
          <div className="k">Base</div>
          <div className="v">{fmt(reading.servo_base_deg, 0)}°</div>
        </div>
        <div className="armservo">
          <div className="k">Pitch</div>
          <div className="v">{fmt(reading.servo_pitch_deg, 0)}°</div>
        </div>
        <div className="armservo">
          <div className="k">Gripper</div>
          <div className="v">{fmt(reading.servo_gripper_deg, 0)}°</div>
        </div>
        <div className="armservo-note">
          commanded angle, open-loop — not sensed position (no encoders fitted)
        </div>
      </div>

      {/* [YAHIA] Raw MPU6050 accel, sent on every report unlike vibration_rms
          (which only lands once every VIB_WINDOW_SAMPLES samples - see
          arm_gateway.ino). This updates every message so it visibly moves in
          real time, the same numbers the ESP32's own serial monitor shows -
          it is gravity-included and NOT gravity-removed/windowed, so treat it
          as "is the sensor alive and reacting right now", not a vibration
          severity figure. */}
      <div className="armservo-row" style={{ marginTop: 10 }}>
        <div className="armservo">
          <div className="k">Accel X</div>
          <div className="v">{fmt(reading.accel_x, 3)}<span style={{ fontSize: 11, color: 'var(--text-muted)' }}> g</span></div>
        </div>
        <div className="armservo">
          <div className="k">Accel Y</div>
          <div className="v">{fmt(reading.accel_y, 3)}<span style={{ fontSize: 11, color: 'var(--text-muted)' }}> g</span></div>
        </div>
        <div className="armservo">
          <div className="k">Accel Z</div>
          <div className="v">{fmt(reading.accel_z, 3)}<span style={{ fontSize: 11, color: 'var(--text-muted)' }}> g</span></div>
        </div>
        <div className="armservo-note">
          raw MPU6050 reading, live every report — gravity included, not the
          windowed vibration RMS above
        </div>
      </div>
    </div>
  );
}
