import React, { useMemo } from 'react';
import {
  LineChart, Line, XAxis, YAxis, CartesianGrid, Tooltip,
  ResponsiveContainer, ReferenceLine, ReferenceArea,
} from 'recharts';

/**
 * [YAHIA] Charts.
 *
 * DESIGN RULES APPLIED HERE, and why each one matters for this dashboard:
 *
 * 1. NO DUAL AXIS. RMS and peak share a chart because they are the same
 *    quantity in the same unit (g) on a comparable scale. Crest factor is
 *    dimensionless and lives on a completely different scale, so it gets its
 *    OWN chart rather than a second y-axis. A second y-axis lets you place two
 *    unrelated scales side by side and invent a visual correlation that is not
 *    in the data - it is the most common way a chart lies.
 *
 * 2. THRESHOLDS ARE DRAWN, NOT IMPLIED. The warning and critical limits appear
 *    as labelled dashed reference lines, so a viewer can see how much margin is
 *    left without reading the status text. A trend line with no limit on it
 *    tells you the number, not whether it is bad.
 *
 * 3. THE Y-AXIS INCLUDES THE THRESHOLD. The domain is forced to contain the
 *    warning limit even when the machine is healthy. Otherwise the axis
 *    auto-scales to the noise floor and normal variation fills the panel,
 *    making a perfectly healthy machine look alarming.
 *
 * 4. RECESSIVE CHROME. Hairline grid, muted axes, 2px data lines, no dot per
 *    point. The data is the only thing with visual weight.
 */

const fmtTime = (t) => {
  const d = new Date(t);
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
};

function cssVar(name, fallback) {
  if (typeof window === 'undefined') return fallback;
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback;
}

function ChartTooltip({ active, payload, label, unit = '', digits = 3 }) {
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

export function VibrationChart({ data, thresholds, rangeMinutes }) {
  const c = useMemo(() => ({
    s1: cssVar('--series-1', '#2a78d6'),
    s2: cssVar('--series-2', '#eb6834'),
    grid: cssVar('--grid', '#e1e0d9'),
    axis: cssVar('--axis', '#c3c2b7'),
    muted: cssVar('--text-muted', '#898781'),
    warn: cssVar('--status-warning', '#fab219'),
    crit: cssVar('--status-critical', '#d03b3b'),
  }), []);

  const warn = thresholds?.rmsWarn ?? 0.25;
  const crit = thresholds?.rmsCritical ?? 0.5;

  // Rule 3: keep the warning line on screen even when everything is quiet.
  const maxSeen = data.reduce(
    (m, d) => Math.max(m, d.vibration_peak ?? 0, d.vibration_rms ?? 0), 0
  );
  const top = Math.max(maxSeen * 1.15, warn * 1.35);

  return (
    <div className="card">
      <h2>Vibration trend</h2>
      <p className="hint">
        Broadband acceleration, gravity removed · last {rangeMinutes} min · one point per published window
      </p>

      <div className="legend">
        <span className="item"><span className="swatch" style={{ background: c.s1 }} />Overall RMS</span>
        <span className="item"><span className="swatch" style={{ background: c.s2 }} />Peak</span>
        <span className="item" style={{ color: c.warn }}>
          <span className="swatch dash" style={{ width: 14 }} />
          <span style={{ color: 'var(--text-secondary)' }}>Warning {warn} g</span>
        </span>
        <span className="item" style={{ color: c.crit }}>
          <span className="swatch dash" style={{ width: 14 }} />
          <span style={{ color: 'var(--text-secondary)' }}>Critical {crit} g</span>
        </span>
      </div>

      <ResponsiveContainer width="100%" height={260}>
        <LineChart data={data} margin={{ top: 6, right: 14, bottom: 0, left: -14 }}>
          {/* A faint wash above the critical limit. Reads instantly as "this
              region is bad" without adding another line to the chart. */}
          <ReferenceArea y1={crit} y2={top} fill={c.crit} fillOpacity={0.055} strokeOpacity={0} />

          <CartesianGrid stroke={c.grid} strokeDasharray="0" vertical={false} />
          <XAxis dataKey="t" tickFormatter={fmtTime} minTickGap={54} {...axisProps(c.muted, c.axis)} />
          <YAxis domain={[0, top]} tickFormatter={(v) => v.toFixed(2)}
                 width={54} {...axisProps(c.muted, c.axis)} />
          <Tooltip content={<ChartTooltip unit=" g" />}
                   cursor={{ stroke: c.axis, strokeWidth: 1 }} />

          <ReferenceLine y={warn} stroke={c.warn} strokeDasharray="5 4" strokeWidth={1.5} />
          <ReferenceLine y={crit} stroke={c.crit} strokeDasharray="5 4" strokeWidth={1.5} />

          <Line type="monotone" dataKey="vibration_peak" name="Peak"
                stroke={c.s2} strokeWidth={1.5} dot={false} isAnimationActive={false}
                connectNulls={false} />
          <Line type="monotone" dataKey="vibration_rms" name="Overall RMS"
                stroke={c.s1} strokeWidth={2} dot={false} isAnimationActive={false}
                connectNulls={false} />
        </LineChart>
      </ResponsiveContainer>
    </div>
  );
}

/* ------------------------------------------------------------------------ */

export function CrestChart({ data, thresholds, rangeMinutes }) {
  const c = useMemo(() => ({
    s3: cssVar('--series-3', '#1baf7a'),
    grid: cssVar('--grid', '#e1e0d9'),
    axis: cssVar('--axis', '#c3c2b7'),
    muted: cssVar('--text-muted', '#898781'),
    warn: cssVar('--status-warning', '#fab219'),
  }), []);

  const warn = thresholds?.crestWarn ?? 4;
  const maxSeen = data.reduce((m, d) => Math.max(m, d.crest_factor ?? 0), 0);
  const top = Math.max(maxSeen * 1.15, warn * 1.4);

  return (
    <div className="card">
      <h2>Crest factor</h2>
      <p className="hint">
        Peak ÷ RMS. Near 1.4 means smooth energy at running speed (unbalance);
        above {warn} means short repeated impacts (bearing or gear damage).
        This catches faults the RMS trend alone does not.
      </p>

      <ResponsiveContainer width="100%" height={150}>
        <LineChart data={data} margin={{ top: 6, right: 14, bottom: 0, left: -14 }}>
          <CartesianGrid stroke={c.grid} vertical={false} />
          <XAxis dataKey="t" tickFormatter={fmtTime} minTickGap={54} {...axisProps(c.muted, c.axis)} />
          <YAxis domain={[0, top]} tickFormatter={(v) => v.toFixed(1)}
                 width={54} {...axisProps(c.muted, c.axis)} />
          <Tooltip content={<ChartTooltip unit="" digits={2} />}
                   cursor={{ stroke: c.axis, strokeWidth: 1 }} />
          <ReferenceLine y={warn} stroke={c.warn} strokeDasharray="5 4" strokeWidth={1.5}
                         label={{ value: `impacting ≥ ${warn}`, position: 'insideTopRight',
                                  fill: c.muted, fontSize: 10.5 }} />
          {/* Single series: no legend box needed - the chart title names it. */}
          <Line type="monotone" dataKey="crest_factor" name="Crest factor"
                stroke={c.s3} strokeWidth={2} dot={false} isAnimationActive={false} />
        </LineChart>
      </ResponsiveContainer>
    </div>
  );
}

/* ------------------------------------------------------------------------ */

/**
 * Per-axis breakdown.
 *
 * All three bars use ONE colour on purpose. X, Y and Z are the same quantity
 * measured on three axes, not three different measures - giving them three
 * categorical hues would imply they are unrelated series. Identity is carried
 * by the row label, and every bar is directly labelled with its value, so
 * there is no legend to read and no colour to decode.
 */
export function AxisBreakdown({ reading }) {
  const s1 = cssVar('--series-1', '#2a78d6');
  if (!reading) return null;

  const axes = [
    { k: 'X', v: reading.rms_x, note: 'radial' },
    { k: 'Y', v: reading.rms_y, note: 'radial' },
    { k: 'Z', v: reading.rms_z, note: 'axial' },
  ];
  const max = Math.max(0.001, ...axes.map((a) => a.v ?? 0));

  return (
    <div className="card">
      <h2>Per-axis RMS</h2>
      <p className="hint">
        Radial energy well above axial points to unbalance; strong axial energy
        points to misalignment or a thrust problem.
      </p>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 11, marginTop: 4 }}>
        {axes.map((a) => (
          <div key={a.k} style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <span style={{ width: 14, fontWeight: 600, fontSize: 13 }}>{a.k}</span>
            <span style={{ width: 44, fontSize: 11, color: 'var(--text-muted)' }}>{a.note}</span>
            <div style={{ flex: 1, height: 8, background: 'var(--surface-2)', borderRadius: 4 }}>
              <div style={{
                width: `${Math.min(100, ((a.v ?? 0) / max) * 100)}%`,
                height: '100%', background: s1, borderRadius: 4,
                transition: 'width 220ms ease',
              }} />
            </div>
            <span style={{
              width: 62, textAlign: 'right', fontVariantNumeric: 'tabular-nums', fontSize: 13,
            }}>
              {a.v === null || a.v === undefined ? '—' : a.v.toFixed(3)}
            </span>
            <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>g</span>
          </div>
        ))}
      </div>
    </div>
  );
}
