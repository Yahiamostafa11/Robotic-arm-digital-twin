import React from 'react';

/**
 * [YAHIA] Status presentation.
 *
 * Every status is carried by THREE redundant channels: a shape (icon), a word,
 * and a colour. Colour alone would be unreadable to a red-green colour-blind
 * viewer - about 8% of men - and unreadable in a greyscale printout of the
 * report. This is the cheapest accessibility win in the whole project and it
 * costs one <svg> per state.
 */

export function StatusIcon({ status, size = 16 }) {
  const s = size;
  if (status === 'NORMAL') {
    return (
      <svg width={s} height={s} viewBox="0 0 16 16" aria-hidden="true">
        <circle cx="8" cy="8" r="7" fill="none" stroke="currentColor" strokeWidth="1.6" />
        <path d="M4.6 8.2l2.2 2.2 4.6-4.8" fill="none" stroke="currentColor"
              strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    );
  }
  if (status === 'WARNING') {
    return (
      <svg width={s} height={s} viewBox="0 0 16 16" aria-hidden="true">
        <path d="M8 1.6l6.6 11.4H1.4z" fill="none" stroke="currentColor"
              strokeWidth="1.6" strokeLinejoin="round" />
        <path d="M8 6v3.4" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
        <circle cx="8" cy="11.4" r="0.95" fill="currentColor" />
      </svg>
    );
  }
  if (status === 'CRITICAL') {
    return (
      <svg width={s} height={s} viewBox="0 0 16 16" aria-hidden="true">
        <path d="M5.4 1.2h5.2L14.8 5.4v5.2L10.6 14.8H5.4L1.2 10.6V5.4z"
              fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />
        <path d="M5.6 5.6l4.8 4.8M10.4 5.6l-4.8 4.8" stroke="currentColor"
              strokeWidth="1.8" strokeLinecap="round" />
      </svg>
    );
  }
  return (
    <svg width={s} height={s} viewBox="0 0 16 16" aria-hidden="true">
      <circle cx="8" cy="8" r="7" fill="none" stroke="currentColor"
              strokeWidth="1.6" strokeDasharray="2.6 2.2" />
      <path d="M8 4.4v4.4" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
      <circle cx="8" cy="11.3" r="0.95" fill="currentColor" />
    </svg>
  );
}

export function StatusBadge({ status, label }) {
  return (
    <span className={`badge ${status}`}>
      <StatusIcon status={status} size={17} />
      {label || status}
    </span>
  );
}

const fmt = (v, d = 3) =>
  v === null || v === undefined || Number.isNaN(v) ? '—' : Number(v).toFixed(d);

export function StatusHero({ reading, isOffline, thresholds }) {
  if (!reading) {
    return (
      <div className="card">
        <h2>Machine condition</h2>
        <div className="empty">Waiting for the first reading from this node…</div>
      </div>
    );
  }

  // An offline node must never keep showing its last green status. A stale
  // reading presented as current is the single most dangerous state a
  // condition monitor can display.
  const status = isOffline ? 'UNKNOWN' : reading.status || 'UNKNOWN';
  const label = isOffline ? 'NODE OFFLINE' : status;

  // Prefer the rule evaluated against THIS reading, so the sentence and the
  // headline figure always quote the same number. Fall back to the reason
  // frozen at the moment the status was confirmed when the two disagree -
  // that disagreement is what the "pending" note below explains.
  const reason = isOffline
    ? 'This node has stopped publishing. The values below are the last received and are NOT current.'
    : (reading.status_instant === status && reading.status_instant_reason)
      ? reading.status_instant_reason
      : reading.status_reason;

  const pending =
    !isOffline && reading.status_pending && reading.status_pending !== reading.status
      ? `${reading.status_pending_count} of ${reading.status_pending_needed} windows confirming ${reading.status_pending}`
      : null;

  return (
    <div className="card">
      <h2>Machine condition</h2>
      <div className="hero">
        <div style={{ minWidth: 210 }}>
          <StatusBadge status={status} label={label} />
          <div className="hero-figure" style={{ opacity: isOffline ? 0.45 : 1 }}>
            {fmt(reading.vibration_rms)}
            <span className="unit">g RMS</span>
          </div>
          <div className="hero-label">
            broadband, gravity removed
            {thresholds ? ` · warn ≥ ${thresholds.rmsWarn} g · critical ≥ ${thresholds.rmsCritical} g` : ''}
          </div>
        </div>

        <div className="stat-row" style={{ flex: 1, opacity: isOffline ? 0.45 : 1 }}>
          <div className="stat">
            <div className="k">Peak</div>
            <div className="v">{fmt(reading.vibration_peak)}<span style={{ fontSize: 12, color: 'var(--text-muted)' }}> g</span></div>
          </div>
          <div className="stat">
            <div className="k">Crest factor</div>
            <div className="v">{fmt(reading.crest_factor, 2)}</div>
          </div>
          <div className="stat">
            <div className="k">Sample rate</div>
            <div className="v">{fmt(reading.sample_rate_hz, 0)}<span style={{ fontSize: 12, color: 'var(--text-muted)' }}> Hz</span></div>
          </div>
          <div className="stat">
            <div className="k">Sensor temp</div>
            <div className="v">{fmt(reading.imu_temp_c, 1)}<span style={{ fontSize: 12, color: 'var(--text-muted)' }}> °C</span></div>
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
    </div>
  );
}
