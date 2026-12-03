import { useEffect, useRef, useState, useCallback } from 'react';

/**
 * useTelemetryStream
 * ----------------------------------------------------------------------------
 * [YAHIA] The single live data source for the whole dashboard.
 *
 * One EventSource for the entire page, not one per component. Every card reads
 * from this hook's state, so there is exactly one connection, one buffer, and
 * one definition of "now" - no chance of the hero number and the chart
 * disagreeing because they polled at different moments.
 *
 * EventSource handles reconnection itself (the backend sends `retry: 3000`), so
 * there is no reconnect state machine here. What we DO track is whether we are
 * currently connected, because a dashboard that silently shows stale numbers
 * after the backend dies is worse than one that says "disconnected".
 */

const MAX_POINTS = 900;   // 15 minutes at 1 Hz - matches the backend ring

export function useTelemetryStream() {
  const [connection, setConnection] = useState('connecting'); // connecting|live|down
  const [latest, setLatest] = useState({});      // device_id -> reading
  const [series, setSeries] = useState({});      // device_id -> reading[]
  const [diagnoses, setDiagnoses] = useState({});// device_id -> diagnosis[]
  const [offline, setOffline] = useState({});    // device_id -> bool
  const [lastEventAt, setLastEventAt] = useState(null);
  const [alarmSummary, setAlarmSummary] = useState(null);
  const [alarmsOutstanding, setAlarmsOutstanding] = useState([]);
  // null = the alarm channel is healthy. A string = we could not reach it, and
  // the bar must say so rather than implying all is well.
  const [alarmError, setAlarmError] = useState(null);

  // Buffer incoming readings and commit them to React state on an animation
  // frame. Without this, a device publishing at 1 Hz is fine but four devices
  // (or a faster node) would trigger a full re-render per message. Batching
  // keeps the chart smooth regardless of ingest rate.
  const pending = useRef([]);
  const frame = useRef(null);

  const commit = useCallback(() => {
    frame.current = null;
    const batch = pending.current;
    if (batch.length === 0) return;
    pending.current = [];

    setLatest((prev) => {
      const next = { ...prev };
      for (const r of batch) next[r.device_id] = r;
      return next;
    });

    setSeries((prev) => {
      const next = { ...prev };
      for (const r of batch) {
        const arr = next[r.device_id] ? next[r.device_id].slice() : [];
        arr.push(r);
        if (arr.length > MAX_POINTS) arr.splice(0, arr.length - MAX_POINTS);
        next[r.device_id] = arr;
      }
      return next;
    });
  }, []);

  const push = useCallback((reading) => {
    pending.current.push(reading);
    if (frame.current === null) frame.current = requestAnimationFrame(commit);
  }, [commit]);

  useEffect(() => {
    const es = new EventSource('/api/stream');

    es.onopen = () => setConnection('live');
    es.onerror = () => setConnection((c) => (c === 'live' ? 'connecting' : 'down'));

    // The backend sends a full snapshot the instant a client connects, so the
    // dashboard paints a populated chart immediately instead of showing an
    // empty axis for up to a second while it waits for the first reading.
    es.addEventListener('snapshot', (e) => {
      try {
        const snap = JSON.parse(e.data);
        setLatest(snap.latest || {});
        setSeries(
          Object.fromEntries(
            Object.entries(snap.history || {}).map(([k, v]) => [k, v.slice(-MAX_POINTS)])
          )
        );
        // Assessments generated before this browser connected.
        if (snap.diagnoses) setDiagnoses(snap.diagnoses);
        // Alarms raised before this browser connected — including the 3am one
        // nobody acknowledged, which is the whole reason alarms latch.
        if (snap.alarms) {
          setAlarmSummary(snap.alarms.summary || null);
          setAlarmsOutstanding(snap.alarms.outstanding || []);
        }
        setConnection('live');
        setLastEventAt(Date.now());
      } catch (_) { /* malformed snapshot: keep whatever we already had */ }
    });

    es.addEventListener('reading', (e) => {
      try {
        push(JSON.parse(e.data));
        setLastEventAt(Date.now());
        setConnection('live');
      } catch (_) {}
    });

    es.addEventListener('status', (e) => {
      try {
        const s = JSON.parse(e.data);
        setOffline((o) => ({ ...o, [s.device_id]: false }));
      } catch (_) {}
    });

    es.addEventListener('diagnosis', (e) => {
      try {
        const d = JSON.parse(e.data);
        setDiagnoses((prev) => ({
          ...prev,
          [d.device_id]: [d, ...(prev[d.device_id] || [])].slice(0, 20),
        }));
      } catch (_) {}
    });

    // Every alarm event carries the current summary, so the banner never has
    // to recompute counts client-side and can never disagree with the server.
    es.addEventListener('alarm', (e) => {
      try {
        const ev = JSON.parse(e.data);
        if (ev.summary) setAlarmSummary(ev.summary);
        // Refresh the outstanding list from the server rather than patching it
        // locally: acknowledgement can come from ANOTHER browser, and a list
        // reconstructed from deltas would drift out of sync with it.
        fetch('/api/alarms')
          .then((r) => r.json())
          .then((d) => {
            setAlarmSummary(d.summary);
            setAlarmsOutstanding(d.outstanding || []);
          })
          .catch(() => {});
      } catch (_) {}
    });

    es.addEventListener('device_offline', (e) => {
      try { setOffline((o) => ({ ...o, [JSON.parse(e.data).device_id]: true })); } catch (_) {}
    });
    es.addEventListener('device_online', (e) => {
      try { setOffline((o) => ({ ...o, [JSON.parse(e.data).device_id]: false })); } catch (_) {}
    });

    return () => {
      es.close();
      if (frame.current) cancelAnimationFrame(frame.current);
    };
  }, [push]);

  // If nothing at all has arrived for a while the connection is effectively
  // dead even if the browser has not fired onerror yet (a half-open TCP
  // connection can look healthy for minutes). The backend's 15 s heartbeat
  // does not reach us as an event, so we watch the reading cadence instead.
  useEffect(() => {
    const t = setInterval(() => {
      if (lastEventAt && Date.now() - lastEventAt > 30000) setConnection('down');
    }, 5000);
    return () => clearInterval(t);
  }, [lastEventAt]);

  const addDiagnosis = useCallback((d) => {
    setDiagnoses((prev) => ({
      ...prev,
      [d.device_id]: [d, ...(prev[d.device_id] || [])].slice(0, 20),
    }));
  }, []);

  const refreshAlarms = useCallback(() => {
    fetch('/api/alarms')
      .then((r) => {
        // [YAHIA] A 404 here means the backend predates the alarm system -
        // i.e. server.js was not restarted after the update. Treat it as
        // "unknown", never as "no alarms".
        if (!r.ok) throw new Error(`/api/alarms returned ${r.status}`);
        return r.json();
      })
      .then((d) => {
        setAlarmSummary(d.summary);
        setAlarmsOutstanding(d.outstanding || []);
        setAlarmError(null);
      })
      .catch((e) => setAlarmError(e.message));
  }, []);

  // [YAHIA] Fetch on mount and poll as a safety net.
  //
  // The SSE snapshot and the live `alarm` events should keep this current on
  // their own. Polling anyway costs one tiny request every 10 s and closes the
  // gap if an event is ever missed - a dropped frame during a reconnect, an
  // alarm raised in the instant between the page loading and the stream
  // opening. For a status indicator that would be over-engineering; for the
  // thing that tells you the machine is on fire, a redundant path is cheap.
  useEffect(() => {
    refreshAlarms();
    const t = setInterval(refreshAlarms, 10000);
    return () => clearInterval(t);
  }, [refreshAlarms]);

  return {
    connection, latest, series, diagnoses, offline, addDiagnosis,
    alarmSummary, alarmsOutstanding, alarmError, refreshAlarms,
  };
}
