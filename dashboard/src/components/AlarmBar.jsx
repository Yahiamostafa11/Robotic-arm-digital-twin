import React, { useEffect, useRef, useState } from 'react';
import { StatusIcon } from './Status.jsx';

/**
 * [YAHIA] The alarm annunciator.
 *
 * This is the part Oday asked for: "give us alarm when its danger". It is
 * deliberately NOT just a red colour somewhere on the page — a condition
 * monitor that only changes colour requires somebody to already be looking at
 * it, which defeats the purpose.
 *
 * Three channels, because the operator may not be at the screen:
 *   1. A bar pinned to the top that cannot be scrolled past.
 *   2. An audible two-tone siren, synthesised in WebAudio (no asset file, so
 *      it works with no network and nothing to forget to copy).
 *   3. A browser notification, which reaches them in another tab or app.
 *
 * ACKNOWLEDGEMENT IS THE ONLY THING THAT SILENCES IT.
 * Not the condition going away — a fault that came and went at 3am must still
 * be waiting when somebody arrives at 8am. That is the whole reason alarms
 * latch, and it is why "Acknowledge" says "I have seen this", not "this is
 * fixed". The bar stays until both are true.
 *
 * ON THE SOUND BEING OPT-IN
 * Browsers block audio until the user has interacted with the page, so an
 * autoplaying siren would simply fail silently — the worst possible outcome
 * for an alarm. The toggle makes the arming explicit and its state visible, so
 * nobody is left believing the alarm will sound when it cannot.
 */

const STORE_KEY = 'pdm.alarm.sound';

/* --------------------------------------------------------------------------
 * Siren, synthesised. Two alternating tones, a pattern people read as "alarm"
 * rather than as a notification chirp. Critical is faster and higher than
 * warning, so severity is audible without looking.
 * -------------------------------------------------------------------------- */
function useSiren(enabled, severity) {
  const ctxRef = useRef(null);
  const timerRef = useRef(null);

  useEffect(() => {
    if (!enabled || !severity) {
      if (timerRef.current) { clearInterval(timerRef.current); timerRef.current = null; }
      return;
    }

    let ctx = ctxRef.current;
    if (!ctx) {
      try {
        ctx = new (window.AudioContext || window.webkitAudioContext)();
        ctxRef.current = ctx;
      } catch (_) { return; }   // no WebAudio: the visual channels still work
    }
    if (ctx.state === 'suspended') ctx.resume().catch(() => {});

    const critical = severity === 'CRITICAL';
    const tones = critical ? [880, 660] : [620, 480];
    const beepMs = critical ? 180 : 260;
    const periodMs = critical ? 900 : 2200;
    let toneIndex = 0;

    const beep = () => {
      if (!ctxRef.current || ctxRef.current.state === 'closed') return;
      const c = ctxRef.current;
      const now = c.currentTime;
      const osc = c.createOscillator();
      const gain = c.createGain();
      osc.type = 'square';
      osc.frequency.value = tones[toneIndex % tones.length];
      toneIndex++;
      // Short attack/decay ramps: a raw square wave switched on and off clicks
      // audibly, which sounds broken rather than urgent.
      gain.gain.setValueAtTime(0.0001, now);
      gain.gain.exponentialRampToValueAtTime(0.09, now + 0.012);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + beepMs / 1000);
      osc.connect(gain).connect(c.destination);
      osc.start(now);
      osc.stop(now + beepMs / 1000 + 0.02);
    };

    beep();
    timerRef.current = setInterval(beep, periodMs);
    return () => { if (timerRef.current) clearInterval(timerRef.current); timerRef.current = null; };
  }, [enabled, severity]);

  useEffect(() => () => {
    if (timerRef.current) clearInterval(timerRef.current);
    if (ctxRef.current) ctxRef.current.close().catch(() => {});
  }, []);
}

/* -------------------------------------------------------------------------- */
function timeAgo(d) {
  const s = Math.floor((Date.now() - new Date(d).getTime()) / 1000);
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

export function AlarmBar({ summary, outstanding, error, onAcknowledged }) {
  const [soundOn, setSoundOn] = useState(() => {
    try { return localStorage.getItem(STORE_KEY) === '1'; } catch (_) { return false; }
  });
  const [expanded, setExpanded] = useState(false);
  const [busy, setBusy] = useState(false);
  const notifiedRef = useRef(new Set());

  const annunciate = !!summary?.should_annunciate;
  const severity = summary?.highest_unacked || null;

  useSiren(soundOn && annunciate, severity);

  // Browser notification, one per alarm, so it reaches the operator in
  // another tab. Fails quietly if permission was never granted.
  useEffect(() => {
    if (!annunciate || typeof Notification === 'undefined') return;
    if (Notification.permission !== 'granted') return;
    for (const a of outstanding || []) {
      if (a.acked_at || notifiedRef.current.has(a.id)) continue;
      notifiedRef.current.add(a.id);
      try {
        new Notification(`${a.severity}: ${a.device_id}`, {
          body: a.reason,
          tag: String(a.id),
        });
      } catch (_) { /* not supported in this context */ }
    }
  }, [annunciate, outstanding]);

  async function enableSound() {
    // Must happen inside the click handler: this user gesture is what unlocks
    // audio playback for the rest of the session.
    const next = !soundOn;
    setSoundOn(next);
    try { localStorage.setItem(STORE_KEY, next ? '1' : '0'); } catch (_) {}
    if (next && typeof Notification !== 'undefined' && Notification.permission === 'default') {
      Notification.requestPermission().catch(() => {});
    }
  }

  async function ack(id) {
    setBusy(true);
    try {
      const res = await fetch('/api/alarms/ack', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(id ? { id } : { all: true }),
      });
      const json = await res.json();
      onAcknowledged?.(json.summary);
    } catch (_) { /* the SSE broadcast will correct us anyway */ }
    finally { setBusy(false); }
  }

  const unresolved = (outstanding || []).length;

  // [YAHIA] The alarm channel itself is unreachable. This MUST NOT look like
  // "no alarms" - a silent alarm system is worse than no alarm system, because
  // people trust it. The commonest cause is server.js not having been
  // restarted after the alarm feature was added, so say that outright.
  if (error) {
    return (
      <div className="alarmbar crit">
        <div className="ab-head">
          <StatusIcon status="UNKNOWN" size={18} />
          <span className="ab-title">Alarm status unavailable</span>
          <span className="ab-spacer" />
          <button onClick={onAcknowledged}>Retry</button>
        </div>
        <div className="ab-note">
          Could not reach the alarm service ({error}). <strong>You are not being
          warned about anything right now</strong> — the machine condition below
          may be current, but no alarm will be raised.
          {' '}If this says 404, the backend is running an older build: stop it
          and run <code>npm start</code> again.
        </div>
      </div>
    );
  }

  // Nothing outstanding: show a quiet confirmation that the alarm channel is
  // armed, rather than nothing at all. "No alarms" and "alarms are broken"
  // must not look identical.
  if (unresolved === 0) {
    return (
      <div className="alarmbar quiet">
        <StatusIcon status="NORMAL" size={15} />
        <span className="ab-title">No active alarms</span>
        <span className="ab-spacer" />
        <button className="ab-sound" onClick={enableSound} title="Audible alarm">
          {soundOn ? '● Sound armed' : '○ Sound off'}
        </button>
      </div>
    );
  }

  return (
    <div className={`alarmbar ${severity === 'CRITICAL' ? 'crit' : severity === 'WARNING' ? 'warn' : 'stale'} ${annunciate ? 'pulsing' : ''}`}>
      <div className="ab-head">
        <StatusIcon status={severity || 'UNKNOWN'} size={18} />
        <span className="ab-title">
          {summary.unacked > 0
            ? `${summary.unacked} unacknowledged alarm${summary.unacked > 1 ? 's' : ''}`
            : `${unresolved} active alarm${unresolved > 1 ? 's' : ''} — acknowledged`}
        </span>
        {summary.unacked_critical > 0 && (
          <span className="ab-chip crit">{summary.unacked_critical} critical</span>
        )}
        {summary.unacked_warning > 0 && (
          <span className="ab-chip warn">{summary.unacked_warning} warning</span>
        )}

        <span className="ab-spacer" />

        <button className="ab-sound" onClick={enableSound}
                title="Browsers block audio until you enable it">
          {soundOn ? '● Sound armed' : '○ Sound off'}
        </button>
        <button onClick={() => setExpanded((e) => !e)}>
          {expanded ? 'Hide' : 'Details'}
        </button>
        {summary.unacked > 0 && (
          <button className="primary" disabled={busy} onClick={() => ack(null)}>
            Acknowledge all
          </button>
        )}
      </div>

      {!soundOn && summary.unacked > 0 && (
        <div className="ab-note">
          Audible alarm is off. Browsers block sound until you turn it on, so it
          will stay silent until you do.
        </div>
      )}

      {expanded && (
        <ul className="ab-list">
          {outstanding.map((a) => (
            <li key={a.id}>
              <span className={`ab-sev ${a.severity}`}>
                <StatusIcon status={a.severity} size={13} /> {a.severity}
              </span>
              <span className="ab-dev">{a.device_id}</span>
              <span className="ab-reason">{a.reason}</span>
              <span className="ab-meta">
                raised {timeAgo(a.raised_at)}
                {a.escalated_at && ' · escalated'}
                {a.cleared_at
                  ? ' · condition cleared'
                  : ' · still active'}
                {a.acked_at && ` · acknowledged by ${a.acked_by}`}
                {a.is_simulated && ' · simulated'}
              </span>
              {!a.acked_at && (
                <button disabled={busy} onClick={() => ack(a.id)}>Acknowledge</button>
              )}
            </li>
          ))}
        </ul>
      )}

      {expanded && (
        <div className="ab-note">
          Acknowledging records that someone has seen the alarm and silences the
          audible warning. It does not clear the fault — an alarm disappears
          only once it has been acknowledged <em>and</em> the machine has
          returned to normal.
        </div>
      )}
    </div>
  );
}
