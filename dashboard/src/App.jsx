import React, { useEffect, useMemo, useState } from 'react';
import { useTelemetryStream } from './hooks/useTelemetryStream.js';
import { StatusHero, StatusIcon } from './components/Status.jsx';
import { VibrationChart, CrestChart, AxisBreakdown } from './components/Charts.jsx';
import { CurrentChart, VoltageChart, TempAcousticChart } from './components/ArmCharts.jsx';
import { Provenance } from './components/Provenance.jsx';
import { DiagnosisPanel } from './components/Diagnosis.jsx';
import { AlarmBar } from './components/AlarmBar.jsx';
import { ArmPanel } from './components/ArmPanel.jsx';
import { SimulationView } from './components/SimulationView.jsx';

const RANGES = [1, 5, 15, 60];

export default function App() {
  const {
    connection, latest, series, diagnoses, offline, addDiagnosis,
    alarmSummary, alarmsOutstanding, alarmError, refreshAlarms,
  } = useTelemetryStream();

  const [device, setDevice] = useState(null);
  const [range, setRange] = useState(5);
  const [config, setConfig] = useState(null);
  const [history, setHistory] = useState(null);
  const [pastDiagnoses, setPastDiagnoses] = useState({});

  const devices = useMemo(() => Object.keys(latest).sort(), [latest]);

  // Auto-select the first device that appears, so the dashboard is useful with
  // zero interaction the moment a node starts publishing.
  useEffect(() => {
    if (!device && devices.length) setDevice(devices[0]);
  }, [devices, device]);

  // Thresholds come from the backend rather than being hardcoded here, so
  // changing .env changes both the rule and its on-screen label together and
  // they can never silently disagree.
  useEffect(() => {
    fetch('/api/config').then((r) => r.json()).then(setConfig).catch(() => {});
  }, []);

  // [YAHIA] Two asset classes, two history tables (sensor_telemetry vs
  // arm_telemetry - see ARM_INTEGRATION.md section 6), two endpoints. Reading
  // asset_type straight off the live snapshot rather than waiting for the
  // `reading`/`isArm` computed below, so this effect can depend on it too -
  // without this an arm device switched to the 1h range would silently query
  // the motor's table and come back empty.
  const deviceIsArm = device && latest[device]?.asset_type === 'arm';

  // The live buffer covers ~15 minutes. Longer ranges come from the database,
  // downsampled server-side.
  useEffect(() => {
    if (!device || range <= 15) { setHistory(null); return; }
    const endpoint = deviceIsArm ? '/api/arm/history' : '/api/history';
    let cancelled = false;
    const load = () => fetch(`${endpoint}?device=${encodeURIComponent(device)}&minutes=${range}`)
      .then((r) => r.json())
      .then((d) => { if (!cancelled) setHistory(d); })
      .catch(() => {});
    load();
    const t = setInterval(load, 30000);
    return () => { cancelled = true; clearInterval(t); };
  }, [device, range, deviceIsArm]);

  // Backfill past assessments from the database when a device is selected.
  // The SSE stream only carries diagnoses generated while this page was open,
  // so without this a dashboard opened after a fault appeared would show
  // "no assessment yet" even though one exists.
  useEffect(() => {
    if (!device) return;
    let cancelled = false;
    fetch(`/api/diagnostics?device=${encodeURIComponent(device)}&limit=20`)
      .then((r) => r.json())
      .then((rows) => {
        if (!cancelled && Array.isArray(rows)) {
          setPastDiagnoses((p) => ({ ...p, [device]: rows }));
        }
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [device]);

  const reading = device ? latest[device] : null;
  const isOffline = device ? !!offline[device] : false;
  // [YAHIA] Two asset classes share this page now (motor + arm rig). The
  // reading itself says which one it is (normalize.js/normalizeArm.js both
  // stamp asset_type) - branch the panel layout on that rather than
  // maintaining a second device list or a mode toggle the user has to set.
  const isArm = reading?.asset_type === 'arm';

  // Live diagnoses first, then anything from the database that the live stream
  // has not already delivered (deduplicated on the trigger timestamp).
  const deviceDiagnoses = useMemo(() => {
    if (!device) return null;
    const live = diagnoses[device] || [];
    const past = pastDiagnoses[device] || [];
    const seen = new Set(live.map((d) => new Date(d.triggered_at).getTime()));
    return [...live, ...past.filter((d) => !seen.has(new Date(d.triggered_at).getTime()))]
      .sort((a, b) => new Date(b.triggered_at) - new Date(a.triggered_at))
      .slice(0, 20);
  }, [device, diagnoses, pastDiagnoses]);

  const chartData = useMemo(() => {
    if (range > 15 && history?.points) {
      return history.points.map((p) => ({ ...p, t: new Date(p.t).getTime() }));
    }
    const live = (device && series[device]) || [];
    const cutoff = Date.now() - range * 60_000;
    return live
      .map((r) => ({ ...r, t: new Date(r.received_at).getTime() }))
      .filter((r) => r.t >= cutoff);
  }, [series, device, range, history]);

  // [YAHIA] The motor node computes vibration_rms on-MCU every single report,
  // so it is never null in chartData. The arm gateway's coarse windowed
  // estimate (arm_gateway.ino's accumulateVibration()) only completes a
  // window every VIB_WINDOW_SAMPLES samples - every other point in chartData
  // has vibration_rms/crest_factor as null (correctly - "no new point yet",
  // not "sensor error"). Fed straight into VibrationChart/CrestChart with
  // connectNulls={false}, every real point ends up flanked by nulls on both
  // sides, so Recharts draws each one as an isolated zero-length moveto+close
  // with no visible line at all - not a data problem, a charting one.
  // Pre-filtering to only the completed-window points here fixes it without
  // touching connectNulls (which should stay false for a genuine dropout on
  // current/voltage/etc - those really do mean "no reading").
  const vibrationChartData = useMemo(
    () => chartData.filter((d) => d.vibration_rms !== null && d.vibration_rms !== undefined),
    [chartData]
  );

  const connLabel = { live: 'Live', connecting: 'Reconnecting…', down: 'Disconnected' }[connection];

  return (
    <div className="app">
      <header className="topbar">
        <div>
          <h1>Predictive Maintenance — Condition Monitor</h1>
          <div className="sub">
            ESP32-S3 edge node · MQTT · MySQL time series · generative diagnosis
          </div>
        </div>

        <div className="spacer" />

        {devices.length > 1 && (
          <select value={device || ''} onChange={(e) => setDevice(e.target.value)}
                  aria-label="Select device">
            {devices.map((d) => (
              <option key={d} value={d}>
                {d}{offline[d] ? ' (offline)' : ''}
              </option>
            ))}
          </select>
        )}

        <div className="range-picker" role="group" aria-label="Time range">
          {RANGES.map((m) => (
            <button key={m} aria-pressed={range === m} onClick={() => setRange(m)}>
              {m < 60 ? `${m}m` : '1h'}
            </button>
          ))}
        </div>

        <span className="link-conn">
          <span className={`dot ${connection === 'live' ? 'live' : connection === 'down' ? 'down' : 'connecting'}`} />
          {connLabel}
        </span>
      </header>

      {/* Pinned above everything. Alarms are not device-scoped on purpose:
          a fault on the motor you are NOT currently looking at is exactly the
          one you must not miss. */}
      <AlarmBar
        summary={alarmSummary}
        outstanding={alarmsOutstanding}
        error={alarmError}
        onAcknowledged={refreshAlarms}
      />

      {connection === 'down' && (
        <div className="banner crit">
          <span style={{ fontWeight: 700 }}>!</span>
          <span className="body">
            <strong>Not connected to the backend.</strong> Everything below is the
            last data received and is not current. Check that{' '}
            <code>node server.js</code> is running.
          </span>
        </div>
      )}

      {devices.length === 0 && connection === 'live' && (
        <div className="banner info">
          <span style={{ fontWeight: 700 }}>i</span>
          <span className="body">
            Connected to the backend, but no node is publishing yet. Start the
            simulator with <code>npm run sim</code>, or power up the ESP32.
          </span>
        </div>
      )}

      <div className="grid" style={{ marginBottom: 16 }}>
        {isArm
          ? <ArmPanel reading={reading} isOffline={isOffline} thresholds={config?.thresholds} />
          : <StatusHero reading={reading} isOffline={isOffline} thresholds={config?.thresholds} />}
      </div>

      <div className="grid cols-2" style={{ marginBottom: 16 }}>
        <VibrationChart data={vibrationChartData} thresholds={config?.thresholds} rangeMinutes={range} />
        <AxisBreakdown reading={reading} />
      </div>

      <div className="grid cols-2" style={{ marginBottom: 16 }}>
        <CrestChart data={vibrationChartData} thresholds={config?.thresholds} rangeMinutes={range} />
        <DiagnosisPanel
          device={device}
          latest={reading}
          diagnoses={deviceDiagnoses}
          onDiagnosed={addDiagnosis}
          aiConfig={config?.ai}
        />
      </div>

      {/* [YAHIA] The arm rig's electrical/thermal/acoustic trends - the gap
          this used to have: only instantaneous numbers in ArmPanel, no
          history, even though /api/arm/history already returned all four
          fields. See ArmCharts.jsx for why each gets its own small chart
          rather than sharing an axis. */}
      {isArm && (
        <div className="grid cols-2" style={{ marginBottom: 16 }}>
          <CurrentChart data={chartData} thresholds={config?.thresholds} rangeMinutes={range} />
          <VoltageChart data={chartData} thresholds={config?.thresholds} rangeMinutes={range} />
        </div>
      )}
      {isArm && (
        <div className="grid" style={{ marginBottom: 16 }}>
          <TempAcousticChart data={chartData} rangeMinutes={range} />
        </div>
      )}

      {/* [YAHIA] Provenance is written specifically about the motor node's
          history of invented fields (current/sound_level/temperature) - it
          would be describing a bug the arm rig never had. The arm's own
          honesty note ("commanded angle, open-loop") lives in ArmPanel
          instead, next to the numbers it qualifies. */}
      {!isArm && (
        <div className="grid">
          <Provenance reading={reading} />
        </div>
      )}

      <footer style={{
        marginTop: 28, paddingTop: 16, borderTop: '1px solid var(--border)',
        fontSize: 12, color: 'var(--text-muted)', display: 'flex', gap: 16, flexWrap: 'wrap',
      }}>
        <span>
          Status rule: RMS ≥ {config?.thresholds?.rmsWarn ?? '—'} g warns,
          ≥ {config?.thresholds?.rmsCritical ?? '—'} g is critical;
          crest ≥ {config?.thresholds?.crestWarn ?? '—'} warns.
        </span>
        <span>
          Confirmed over {config?.thresholds?.confirmWindows ?? '—'} windows before escalating,
          {' '}{config?.thresholds?.clearWindows ?? '—'} before clearing.
        </span>
      </footer>

      {/* [YAHIA] Persistent, not tied to the selected device - this shows
          Mahmoud's Gazebo simulation, not per-device telemetry, so it stays
          visible regardless of which node the dropdown above is showing. */}
      <SimulationView simStream={config?.simStream} />
    </div>
  );
}
