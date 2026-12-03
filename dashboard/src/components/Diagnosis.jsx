import React, { useState } from 'react';
import { StatusIcon } from './Status.jsx';

/**
 * [YAHIA] AI diagnosis panel.
 *
 * The framing here is deliberate and it is the honest description of what the
 * system does: the STATUS above was decided by a deterministic rule, and this
 * panel is the language model's explanation OF that status. The header says so
 * in plain words, so nobody watching the demo can come away thinking an LLM is
 * doing the fault detection.
 *
 * The provider is always shown. If the model call failed and the deterministic
 * fallback produced the text instead, that is stated rather than hidden -
 * silently substituting fallback prose for model output would be exactly the
 * kind of thing this project is trying not to do.
 */

function parseSteps(actionPlan) {
  if (!actionPlan) return [];
  // Models number their steps inconsistently ("1." / "1)" / newline-separated).
  // Split on any of those rather than trusting one format.
  return actionPlan
    .split(/(?:^|\s)\d+[.)]\s*/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export function DiagnosisPanel({ device, latest, diagnoses, onDiagnosed, aiConfig }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);

  const current = diagnoses?.[0] || null;

  async function requestDiagnosis() {
    if (!device) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch('/api/diagnose', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ device, force: true }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`);
      onDiagnosed?.(json);
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }

  const steps = parseSteps(current?.action_plan);

  return (
    <div className="card">
      <h2>AI maintenance assessment</h2>
      <p className="hint">
        The status above is decided by a deterministic threshold rule, not by a
        model. This panel is the model’s written explanation of that verdict and
        the recommended action.
      </p>

      <div style={{ display: 'flex', gap: 10, alignItems: 'center', marginBottom: 14, flexWrap: 'wrap' }}>
        <button className="primary" onClick={requestDiagnosis} disabled={busy || !latest}>
          {busy ? 'Analysing…' : 'Run diagnosis now'}
        </button>
        {aiConfig && (
          <span style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
            provider: <strong style={{ color: 'var(--text-secondary)' }}>{aiConfig.provider}</strong>
            {aiConfig.model ? ` · ${aiConfig.model}` : ''}
            {aiConfig.keyConfigured === false && ' · no API key configured'}
          </span>
        )}
      </div>

      {aiConfig?.provider === 'stub' && (
        <div className="banner info">
          <span style={{ fontWeight: 700 }}>i</span>
          <span className="body">
            <strong>Offline analyst.</strong> No language model is configured, so
            diagnoses come from the built-in deterministic analyst. It applies the
            same diagnostic reasoning but writes fixed prose. Set{' '}
            <code>AI_PROVIDER=grok</code> and <code>GROK_API_KEY</code> in{' '}
            <code>.env</code> to use the live model.
          </span>
        </div>
      )}

      {error && (
        <div className="banner crit">
          <span style={{ fontWeight: 700 }}>!</span>
          <span className="body">{error}</span>
        </div>
      )}

      {!current && (
        <div className="empty">
          No assessment yet. One is generated automatically the moment the status
          changes to WARNING or CRITICAL, or you can request one now.
        </div>
      )}

      {current && (
        <div className="diagnosis">
          <div className="meta">
            <span className={`badge ${current.severity || current.status}`}
                  style={{ padding: '4px 10px', fontSize: 12 }}>
              <StatusIcon status={current.severity || current.status} size={14} />
              {current.severity || current.status}
            </span>
            <span>{new Date(current.triggered_at).toLocaleTimeString()}</span>
            <span>·</span>
            <span>{current.trigger_source === 'manual' ? 'requested' : 'automatic'}</span>
            <span>·</span>
            <span>{current.provider}{current.model ? ` (${current.model})` : ''}</span>
            {current.latency_ms != null && <><span>·</span><span>{current.latency_ms} ms</span></>}
            {current.confidence && <><span>·</span><span>confidence: {current.confidence}</span></>}
          </div>

          {current.error && (
            <div className="banner warn">
              <span style={{ fontWeight: 700 }}>!</span>
              <span className="body">
                <strong>Model call failed</strong> ({current.error}). The text below
                came from the deterministic fallback analyst, not from the model.
              </span>
            </div>
          )}

          <div style={{
            fontSize: 12, color: 'var(--text-muted)', padding: '8px 0',
            borderTop: '1px solid var(--border)', borderBottom: '1px solid var(--border)',
            marginBottom: 12,
          }}>
            Assessed from: RMS {current.vibration_rms?.toFixed(3) ?? '—'} g ·
            peak {current.vibration_peak?.toFixed(3) ?? '—'} g ·
            crest {current.crest_factor?.toFixed(2) ?? '—'}
            {current.status_reason ? ` — ${current.status_reason}` : ''}
          </div>

          <h3>Probable cause</h3>
          <p>{current.probable_cause || 'Not provided.'}</p>

          <h3>Recommended action</h3>
          {steps.length > 1
            ? <ol>{steps.map((s, i) => <li key={i}>{s}</li>)}</ol>
            : <p>{current.action_plan || 'Not provided.'}</p>}
        </div>
      )}

      {diagnoses && diagnoses.length > 1 && (
        <details style={{ marginTop: 16 }}>
          <summary style={{ cursor: 'pointer', fontSize: 12.5, color: 'var(--text-muted)' }}>
            {diagnoses.length - 1} earlier assessment{diagnoses.length > 2 ? 's' : ''}
          </summary>
          <div style={{ marginTop: 10, display: 'flex', flexDirection: 'column', gap: 10 }}>
            {diagnoses.slice(1).map((d, i) => (
              <div key={i} style={{
                fontSize: 12.5, color: 'var(--text-secondary)',
                paddingLeft: 11, borderLeft: '2px solid var(--border)',
              }}>
                <div style={{ color: 'var(--text-muted)', fontSize: 11.5, marginBottom: 3 }}>
                  {new Date(d.triggered_at).toLocaleTimeString()} · {d.severity || d.status} · {d.provider}
                </div>
                {d.probable_cause}
              </div>
            ))}
          </div>
        </details>
      )}
    </div>
  );
}
