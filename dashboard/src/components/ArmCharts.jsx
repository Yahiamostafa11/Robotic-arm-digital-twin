import React, { useMemo } from 'react';
import {
  LineChart, Line, XAxis, YAxis, CartesianGrid, Tooltip,
  ResponsiveContainer, ReferenceLine, ReferenceArea,
} from 'recharts';

/**
 * [YAHIA] Trend charts for the arm rig's electrical/thermal/acoustic
 * channels - current_a, bus_voltage_v, surface_temp_c, acoustic_level.
 *
 * A separate file from Charts.jsx, not more exports bolted onto it: these are
 * a different asset class with different units, and Charts.jsx's own header
 * comment already argues against combining unrelated units on one chart
 * (rule 1, no dual axis) - current (A), voltage (V), temperature (C) and an
 * uncalibrated 0-1 acoustic level have no business sharing an axis, so each
 * gets its own small chart, same as CrestChart got its own next to
 * VibrationChart for exactly this reason.
 *
 * Local copies of Charts.jsx's tiny helpers (fmtTime/cssVar/ChartTooltip/
 * axisProps) rather than a shared import - two small files each staying
 * self-contained beats a shared utils module for four one-line functions.
 */

const fmtTime = (t) => {
  const d = new Date(t);
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
};

function cssVar(name, fallback) {
  if (typeof window === 'undefined') return fallback;
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback;
}

function ChartTooltip({ active, payload, label, unit = '', digits = 2 }) {
  if (!active || !payload || payload.length === 0) return null;
  return (
    <div className="tt">
      <div className="tt-t">{fmtTime(label)}</div>
      {payload.map((p) => (
        <div className="tt-r" key={p.dataKey}>
          <span className="sw" style={{ background: p.color }} />
          <span className="lb">{p.name}</span>
          <span className="vl">
            {p.value === null || p.value === undefined ? '—' : Number(p.value).toFixed(digits)}{unit}
          </span>
        </div>
      ))}
    </div>
  );
}

const axisProps = (muted, grid) => ({
  stroke: grid,
  tick: { fill: muted, fontSize: 11 },
  tickLine: false,
});

/* ------------------------------------------------------------------------ */

export function CurrentChart({ data, thresholds, rangeMinutes }) {
  const c = useMemo(() => ({
    s1: cssVar('--series-1', '#2a78d6'),
    grid: cssVar('--grid', '#e1e0d9'),
    axis: cssVar('--axis', '#c3c2b7'),
    muted: cssVar('--text-muted', '#898781'),
    warn: cssVar('--status-warning', '#fab219'),
    crit: cssVar('--status-critical', '#d03b3b'),
  }), []);

  const warn = thresholds?.currentWarn ?? 0.6;
  const crit = thresholds?.currentCritical ?? 1.0;
  const maxSeen = data.reduce((m, d) => Math.max(m, d.current_a ?? 0), 0);
  const top = Math.max(maxSeen * 1.15, crit * 1.25);

  return (
    <div className="card">
      <h2>Current draw</h2>
      <p className="hint">
        ACS712 · last {rangeMinutes} min · a sustained rise toward {crit} A is a
        stall or mechanical jam, not sensor noise.
      </p>
      <ResponsiveContainer width="100%" height={150}>
        <LineChart data={data} margin={{ top: 6, right: 14, bottom: 0, left: -14 }}>
          <ReferenceArea y1={crit} y2={top} fill={c.crit} fillOpacity={0.055} strokeOpacity={0} />
          <CartesianGrid stroke={c.grid} vertical={false} />
          <XAxis dataKey="t" tickFormatter={fmtTime} minTickGap={54} {...axisProps(c.muted, c.axis)} />
          <YAxis domain={[0, top]} tickFormatter={(v) => v.toFixed(2)}
                 width={54} {...axisProps(c.muted, c.axis)} />
          <Tooltip content={<ChartTooltip unit=" A" />} cursor={{ stroke: c.axis, strokeWidth: 1 }} />
          <ReferenceLine y={warn} stroke={c.warn} strokeDasharray="5 4" strokeWidth={1.5} />
          <ReferenceLine y={crit} stroke={c.crit} strokeDasharray="5 4" strokeWidth={1.5} />
          <Line type="monotone" dataKey="current_a" name="Current"
                stroke={c.s1} strokeWidth={2} dot={false} isAnimationActive={false} connectNulls={false} />
        </LineChart>
      </ResponsiveContainer>
    </div>
  );
}

/* ------------------------------------------------------------------------ */

export function VoltageChart({ data, thresholds, rangeMinutes }) {
  const c = useMemo(() => ({
    s2: cssVar('--series-2', '#eb6834'),
    grid: cssVar('--grid', '#e1e0d9'),
    axis: cssVar('--axis', '#c3c2b7'),
    muted: cssVar('--text-muted', '#898781'),
    warn: cssVar('--status-warning', '#fab219'),
    crit: cssVar('--status-critical', '#d03b3b'),
  }), []);

  const warnLow = thresholds?.voltageWarnLow ?? 4.5;
  const critLow = thresholds?.voltageCriticalLow ?? 4.2;
  const warnHigh = thresholds?.voltageWarnHigh ?? 5.5;
  const critHigh = thresholds?.voltageCriticalHigh ?? 6.0;

  const seen = data.map((d) => d.bus_voltage_v).filter((v) => v !== null && v !== undefined);
  const lo = Math.min(critLow * 0.9, ...(seen.length ? seen : [critLow]));
  const hi = Math.max(critHigh * 1.1, ...(seen.length ? seen : [critHigh]));

  return (
    <div className="card">
      <h2>Supply voltage</h2>
      <p className="hint">
        DC voltage sensor · both directions matter - a sag under load and an
        overvoltage spike both stress every servo on the rail.
      </p>
      <ResponsiveContainer width="100%" height={150}>
        <LineChart data={data} margin={{ top: 6, right: 14, bottom: 0, left: -14 }}>
          <ReferenceArea y1={lo} y2={critLow} fill={c.crit} fillOpacity={0.055} strokeOpacity={0} />
          <ReferenceArea y1={critHigh} y2={hi} fill={c.crit} fillOpacity={0.055} strokeOpacity={0} />
          <CartesianGrid stroke={c.grid} vertical={false} />
          <XAxis dataKey="t" tickFormatter={fmtTime} minTickGap={54} {...axisProps(c.muted, c.axis)} />
          <YAxis domain={[lo, hi]} tickFormatter={(v) => v.toFixed(1)}
                 width={54} {...axisProps(c.muted, c.axis)} />
          <Tooltip content={<ChartTooltip unit=" V" />} cursor={{ stroke: c.axis, strokeWidth: 1 }} />
          <ReferenceLine y={warnLow} stroke={c.warn} strokeDasharray="5 4" strokeWidth={1.5} />
          <ReferenceLine y={critLow} stroke={c.crit} strokeDasharray="5 4" strokeWidth={1.5} />
          <ReferenceLine y={warnHigh} stroke={c.warn} strokeDasharray="5 4" strokeWidth={1.5} />
          <ReferenceLine y={critHigh} stroke={c.crit} strokeDasharray="5 4" strokeWidth={1.5} />
          <Line type="monotone" dataKey="bus_voltage_v" name="Supply voltage"
                stroke={c.s2} strokeWidth={2} dot={false} isAnimationActive={false} connectNulls={false} />
        </LineChart>
      </ResponsiveContainer>
    </div>
  );
}

/* ------------------------------------------------------------------------ */

export function TempAcousticChart({ data, rangeMinutes }) {
  // [YAHIA] Two series that WOULD violate the no-dual-axis rule if drawn
  // together (C vs. an uncalibrated 0-1 level) - so each gets its own small
  // chart stacked in one card instead of one chart with two scales.
  const c = useMemo(() => ({
    s1: cssVar('--series-1', '#2a78d6'),
    s3: cssVar('--series-3', '#1baf7a'),
    grid: cssVar('--grid', '#e1e0d9'),
    axis: cssVar('--axis', '#c3c2b7'),
    muted: cssVar('--text-muted', '#898781'),
  }), []);

  const tempSeen = data.map((d) => d.surface_temp_c).filter((v) => v !== null && v !== undefined);
  const tempLo = tempSeen.length ? Math.min(...tempSeen) - 2 : 20;
  const tempHi = tempSeen.length ? Math.max(...tempSeen) + 2 : 40;

  return (
    <div className="card">
      <h2>Surface temp &amp; acoustic level</h2>
      <p className="hint">
        DS18B20 real surface reading; MAX9814 uncalibrated 0-1 envelope level -
        neither has a configured threshold yet, both worth watching for a trend.
      </p>
      <ResponsiveContainer width="100%" height={110}>
        <LineChart data={data} margin={{ top: 4, right: 14, bottom: 0, left: -14 }}>
          <CartesianGrid stroke={c.grid} vertical={false} />
          <XAxis dataKey="t" tickFormatter={fmtTime} minTickGap={54} {...axisProps(c.muted, c.axis)} />
          <YAxis domain={[tempLo, tempHi]} tickFormatter={(v) => v.toFixed(0)}
                 width={54} {...axisProps(c.muted, c.axis)} />
          <Tooltip content={<ChartTooltip unit=" °C" digits={1} />} cursor={{ stroke: c.axis, strokeWidth: 1 }} />
          <Line type="monotone" dataKey="surface_temp_c" name="Surface temp"
                stroke={c.s1} strokeWidth={2} dot={false} isAnimationActive={false} connectNulls={false} />
        </LineChart>
      </ResponsiveContainer>
      <ResponsiveContainer width="100%" height={110}>
        <LineChart data={data} margin={{ top: 4, right: 14, bottom: 0, left: -14 }}>
          <CartesianGrid stroke={c.grid} vertical={false} />
          <XAxis dataKey="t" tickFormatter={fmtTime} minTickGap={54} {...axisProps(c.muted, c.axis)} />
          <YAxis domain={[0, 1]} tickFormatter={(v) => v.toFixed(1)}
                 width={54} {...axisProps(c.muted, c.axis)} />
          <Tooltip content={<ChartTooltip unit="" digits={2} />} cursor={{ stroke: c.axis, strokeWidth: 1 }} />
          <Line type="monotone" dataKey="acoustic_level" name="Acoustic level"
                stroke={c.s3} strokeWidth={2} dot={false} isAnimationActive={false} connectNulls={false} />
        </LineChart>
      </ResponsiveContainer>
    </div>
  );
}
