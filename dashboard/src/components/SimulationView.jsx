import React, { useState, useEffect, useRef } from 'react';

/**
 * [YAHIA] The "live simulation" panel - a corner box showing Mahmoud's
 * Gazebo simulation mirroring the arm rig in real time, click to fullscreen,
 * click again to minimize back to the corner.
 *
 * The feed is served by web_video_server as MJPEG (multipart/x-mixed-
 * replace), a simulated camera sensor inside Gazebo, no physical camera -
 * see ARM_INTEGRATION.md section 8.
 *
 * NOT a plain <img src=".../stream"> - verified against this exact backend
 * (curl confirmed valid, continuous multipart/x-mixed-replace data) that
 * Chromium-based browsers do not reliably render that content type through
 * an <img> tag; the element just stays blank with no error anywhere. The
 * fix used everywhere this bites people: poll .../snapshot on an interval
 * and swap the <img>'s src each tick. Slightly higher overhead than a true
 * push stream, universally compatible.
 */
const SNAPSHOT_INTERVAL_MS = 500; // ~2 fps - plenty for a status/condition view

export function SimulationView({ simStream }) {
  const [expanded, setExpanded] = useState(false);
  const [frameUrl, setFrameUrl] = useState(null);
  const [lost, setLost] = useState(false);
  const timerRef = useRef(null);
  const prevObjectUrl = useRef(null);
  const inFlight = useRef(false);

  const configured = !!simStream?.baseUrl;
  // [YAHIA] encodeURIComponent() escapes '/' to %2F - and web_video_server's
  // query parser does not URL-decode the topic parameter before matching it
  // against the registered topic name, so an encoded slash never matches and
  // the server just drops the connection (net::ERR_EMPTY_RESPONSE, no HTTP
  // error to react to). Confirmed directly: the exact same fetch succeeds
  // with a literal '/' and fails every time with '%2F'. encodeURI() is the
  // right tool here - it escapes what actually needs escaping in a query
  // value while leaving '/' alone, matching what this server expects.
  const snapshotUrl = configured
    ? `${simStream.baseUrl.replace(/\/$/, '')}/snapshot?topic=${encodeURI(simStream.topic)}`
    : null;

  // [YAHIA] Pointing <img src> directly at the network URL was unreliable
  // against this backend: repeated net::ERR_EMPTY_RESPONSE from the <img>
  // element's own load path, while a plain fetch() to the exact same URL,
  // at the same moment, from the same page, succeeded every single time
  // (verified directly in the browser console). Whatever the browser's
  // image loader does differently, fetch()-then-object-URL sidesteps it
  // entirely - the <img> just renders a local blob, no further network
  // involvement of its own.
  useEffect(() => {
    if (!snapshotUrl) return undefined;
    let cancelled = false;

    const tick = async () => {
      if (inFlight.current) return; // do not pile up requests if one is slow
      inFlight.current = true;
      // [YAHIA] A request that stalls (rather than erroring) used to freeze
      // the whole polling loop forever - inFlight never cleared, so every
      // later tick was a silent no-op and the panel stuck on its last frame
      // with no visible error. Abort anything slower than one tick interval;
      // the next tick tries a fresh connection either way.
      const controller = new AbortController();
      const abortTimer = setTimeout(() => controller.abort(), SNAPSHOT_INTERVAL_MS * 4);
      try {
        const resp = await fetch(`${snapshotUrl}&_t=${Date.now()}`, {
          cache: 'no-store',
          signal: controller.signal,
        });
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        const blob = await resp.blob();
        if (cancelled) return;
        const url = URL.createObjectURL(blob);
        setFrameUrl(url);
        setLost(false);
        if (prevObjectUrl.current) URL.revokeObjectURL(prevObjectUrl.current);
        prevObjectUrl.current = url;
      } catch (_) {
        if (!cancelled) setLost(true);
      } finally {
        clearTimeout(abortTimer);
        inFlight.current = false;
      }
    };

    tick();
    timerRef.current = setInterval(tick, SNAPSHOT_INTERVAL_MS);
    return () => {
      cancelled = true;
      clearInterval(timerRef.current);
      if (prevObjectUrl.current) URL.revokeObjectURL(prevObjectUrl.current);
    };
  }, [snapshotUrl]);

  if (!simStream) return null;

  return (
    <div
      className={`simview ${expanded ? 'expanded' : 'corner'}`}
      role="region"
      aria-label="Live simulation view"
    >
      <div className="simview-head">
        <span className="simview-title">Live simulation</span>
        <button
          className="simview-toggle"
          onClick={() => setExpanded((e) => !e)}
          aria-label={expanded ? 'Minimize' : 'Expand to fullscreen'}
          title={expanded ? 'Minimize' : 'Expand to fullscreen'}
        >
          {expanded ? '×' : '⤢'}
        </button>
      </div>

      <div className="simview-body" onClick={() => !expanded && setExpanded(true)}>
        {!configured ? (
          <div className="simview-empty">
            Simulation stream not configured.
            <br />
            Set <code>SIM_STREAM_URL</code> in the backend's <code>.env</code> to
            the ROS2 machine's <code>web_video_server</code> address.
          </div>
        ) : lost && !frameUrl ? (
          <div className="simview-empty">
            Cannot reach the simulation stream.
            <br />
            Check that Gazebo and <code>web_video_server</code> are running on
            the ROS2 machine, and that <code>SIM_STREAM_URL</code> still points
            at it - WSL2 reassigns its IP on every restart.
          </div>
        ) : (
          <>
            <img src={frameUrl} alt="Live Gazebo simulation feed" />
            {/* [YAHIA] A stale frame must never look like a live one - this
                is what closes the "worked for a while then silently froze"
                gap: the panel now says so instead of just sitting there. */}
            {lost && (
              <div className="simview-stale">
                Feed lost — showing last known frame
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}
