// A headless walk simulator for the location dot.
//
// The point of this file is to answer "does the dot skip, stall, or lag?"
// WITHOUT going outside and walking, and without re-implementing the motion
// model. It drives the REAL useSmoothedLocation hook, the REAL estimator, and
// the REAL route binding, under a virtual clock — so what it measures is the
// production code path, not a paraphrase of it.
//
// That distinction is the whole reason this exists. An earlier attempt at
// diagnosing the same lag used a hand-rolled simulation of the motion model,
// "confirmed" a theory that was wrong, and cost two field tests. Anything that
// reimplements tick()/pushFix() here would be able to do that again. It does
// not; it mocks only the clock and the frame scheduler.
//
// What IS approximated is the outside world: ground truth, GPS error, fix
// cadence, and delivery latency. Those approximations are stated explicitly
// below so a passing run can be read honestly.
import { renderHook, act } from "@testing-library/react-native";
import { useSmoothedLocation, SnapToRoute } from "../../src/hooks/useSmoothedLocation";
import { createKalmanEstimator } from "../../src/utils/kalmanLocation";
import { createRouteBindTracker, nearestPointOnSegments } from "../../src/utils/offRoute";
import type { LatLng } from "../../src/components/MapLibre/MapLibreMap";

export const REF_LAT = 43.0731;
export const REF_LNG = -89.4012;
export const M_PER_DEG_LAT = 111_195;
export const M_PER_DEG_LNG = M_PER_DEG_LAT * Math.cos((REF_LAT * Math.PI) / 180);

export const FRAME_MS = 16; // ~60fps, matching a real animation frame budget

export function toLatLng(eastM: number, northM: number) {
  return { lat: REF_LAT + northM / M_PER_DEG_LAT, lng: REF_LNG + eastM / M_PER_DEG_LNG };
}

export function metersBetween(
  a: { lat: number; lng: number },
  b: { lat: number; lng: number },
): number {
  const dNorth = (a.lat - b.lat) * M_PER_DEG_LAT;
  const dEast = (a.lng - b.lng) * M_PER_DEG_LNG;
  return Math.hypot(dNorth, dEast);
}

// --- Ground truth path ----------------------------------------------------

export interface PathPoint {
  eastM: number;
  northM: number;
}

/**
 * Where the walker truly is at elapsed time `tMs`, walking at a constant speed
 * along a polyline. Constant speed matters: any stutter the metrics find is then
 * unambiguously the dot's, never the simulated walker's.
 */
export function makeWalker(path: PathPoint[], speedMps: number) {
  const cumulative: number[] = [0];
  for (let i = 1; i < path.length; i++) {
    const d = Math.hypot(path[i].eastM - path[i - 1].eastM, path[i].northM - path[i - 1].northM);
    cumulative.push(cumulative[i - 1] + d);
  }
  const total = cumulative[cumulative.length - 1];

  return {
    totalDistanceM: total,
    durationMs: (total / speedMps) * 1000,
    at(tMs: number): PathPoint {
      const dist = Math.min(Math.max((tMs / 1000) * speedMps, 0), total);
      let i = 1;
      while (i < cumulative.length - 1 && cumulative[i] < dist) i++;
      const segLen = cumulative[i] - cumulative[i - 1];
      const t = segLen === 0 ? 0 : (dist - cumulative[i - 1]) / segLen;
      return {
        eastM: path[i - 1].eastM + (path[i].eastM - path[i - 1].eastM) * t,
        northM: path[i - 1].northM + (path[i].northM - path[i - 1].northM) * t,
      };
    },
  };
}

/** A straight leg, then a sweeping 90-degree bend, then another straight leg.
 *  The bend is the interesting part: route binding projects onto segments, and a
 *  curve is where a snapped point and a straight-line velocity disagree. */
export function curvingTrail(): PathPoint[] {
  const pts: PathPoint[] = [];
  for (let n = 0; n <= 60; n += 5) pts.push({ eastM: 0, northM: n });
  const R = 30;
  for (let deg = 0; deg <= 90; deg += 5) {
    const rad = (deg * Math.PI) / 180;
    pts.push({ eastM: R * (1 - Math.cos(rad)), northM: 60 + R * Math.sin(rad) });
  }
  for (let e = 5; e <= 60; e += 5) pts.push({ eastM: R + e, northM: 60 + R });
  return pts;
}

// --- Simulated GPS --------------------------------------------------------

export interface GpsProfile {
  /** Nominal gap between fixes, ms. The app asks for ~1 Hz. */
  fixGapMs: number;
  /** Random extra gap on top, ms. Canopy stretches this badly. */
  fixGapJitterMs: number;
  /** Reported accuracy radius, metres. ~5 open sky, 15-40 under canopy. */
  accuracyM: number;
  /** Delivery latency: platform compute -> JS effect, ms. */
  latencyMs: number;
  latencyJitterMs: number;
  /** Does the platform report ground speed and course on each fix? Android's
   *  fused provider often does not while walking, and the dot must cope either
   *  way — so both are exercised. */
  reportsSpeed: boolean;
  /** Noise on the platform's reported course, degrees (1 sigma).
   *
   *  The chip derives speed and bearing from Doppler shift on the carrier, not
   *  by differencing positions, so they are far cleaner than anything computed
   *  from the fixes themselves — but they are NOT exact, and a test fed a
   *  perfect course would prove nothing about preferring them. */
  courseNoiseDeg: number;
  /** Noise on the platform's reported ground speed, m/s (1 sigma). */
  speedNoiseMps: number;
}

export const OPEN_SKY: GpsProfile = {
  fixGapMs: 1000,
  fixGapJitterMs: 200,
  accuracyM: 5,
  latencyMs: 150,
  latencyJitterMs: 100,
  reportsSpeed: true,
  courseNoiseDeg: 5,
  speedNoiseMps: 0.15,
};

// Canopy degrades three things at once, which is why it is the hard case: fixes
// arrive further apart AND less accurately AND later.
export const CANOPY: GpsProfile = {
  fixGapMs: 1800,
  fixGapJitterMs: 2500,
  accuracyM: 30,
  latencyMs: 400,
  latencyJitterMs: 500,
  reportsSpeed: true,
  // Degraded under canopy along with everything else, but still far better than
  // differencing two fixes 30m of noise apart.
  courseNoiseDeg: 12,
  speedNoiseMps: 0.35,
};

/** Canopy, on a provider that volunteers no speed or bearing at all — the case
 *  that leaves the dot with nothing but differenced fixes to work from. */
export const CANOPY_NO_SPEED: GpsProfile = { ...CANOPY, reportsSpeed: false };

/** Deterministic PRNG — a flaky simulation would be worse than none, since the
 *  whole point is a merge gate somebody can trust. */
export function makeRng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

export interface SimFix {
  /** When the platform computed it (virtual epoch ms). */
  fixTs: number;
  /** When the JS effect sees it (virtual epoch ms). Always >= fixTs. */
  deliverAt: number;
  lat: number;
  lng: number;
  accuracy: number;
  /** Platform-reported ground speed (m/s), or null when it reports none. */
  speed: number | null;
  /** Platform-reported course (deg), or null. Only meaningful with speed. */
  heading: number | null;
}

export function generateFixes(
  walker: ReturnType<typeof makeWalker>,
  profile: GpsProfile,
  t0: number,
  rng: () => number,
): SimFix[] {
  const fixes: SimFix[] = [];
  let elapsed = 0;
  // The walker moves at a constant pace, so this is its true ground speed —
  // what a platform's Doppler-derived speed would report.
  const speedMps = walker.totalDistanceM / (walker.durationMs / 1000);
  // Gaussian-ish (sum of uniforms), so the reported accuracy radius reads as a
  // ~2-sigma bound rather than a hard wall — which is how GPS accuracy is
  // actually specified.
  const g = () => (rng() + rng() + rng() + rng() - 2) / 2;
  const sigma = profile.accuracyM / 2;

  // GPS error is modelled as a slowly-drifting BIAS plus small independent
  // jitter, not as independent noise per fix.
  //
  // This matters more than it sounds. Under canopy the dominant error is
  // multipath — the signal bouncing off trees and terrain — which changes slowly
  // as the walker moves, so consecutive fixes are wrong in nearly the same
  // direction. Modelling it as independent scatter makes the DIFFERENCE between
  // consecutive fixes far noisier than reality, and velocity is computed from
  // exactly that difference. An earlier version of this file did that and made
  // the velocity estimate look hopeless under canopy for reasons that were an
  // artefact of the model rather than a property of the code.
  const BIAS_RETENTION = 0.9; // how much of the bias carries to the next fix
  const BIAS_SHARE = 0.85; // fraction of total error that is bias, not jitter
  let biasE = g() * sigma * BIAS_SHARE;
  let biasN = g() * sigma * BIAS_SHARE;

  while (elapsed <= walker.durationMs) {
    const truth = walker.at(elapsed);
    const drift = Math.sqrt(1 - BIAS_RETENTION * BIAS_RETENTION);
    biasE = BIAS_RETENTION * biasE + drift * g() * sigma * BIAS_SHARE;
    biasN = BIAS_RETENTION * biasN + drift * g() * sigma * BIAS_SHARE;
    const jitter = sigma * (1 - BIAS_SHARE);
    const p = toLatLng(
      truth.eastM + biasE + g() * jitter,
      truth.northM + biasN + g() * jitter,
    );
    // True course at this instant, from the walker's own path — the platform
    // derives these from Doppler, not from the noisy position, so they are much
    // cleaner than anything differencing consecutive fixes could produce.
    const ahead = walker.at(elapsed + 200);
    const dE = ahead.eastM - truth.eastM;
    const dN = ahead.northM - truth.northM;
    const course = ((Math.atan2(dE, dN) * 180) / Math.PI + 360) % 360;

    const fixTs = t0 + elapsed;
    fixes.push({
      speed: profile.reportsSpeed
        ? Math.max(speedMps + g() * profile.speedNoiseMps, 0)
        : null,
      heading: profile.reportsSpeed
        ? ((course + g() * profile.courseNoiseDeg) % 360 + 360) % 360
        : null,
      fixTs,
      deliverAt: fixTs + profile.latencyMs + rng() * profile.latencyJitterMs,
      lat: p.lat,
      lng: p.lng,
      accuracy: profile.accuracyM,
    });
    elapsed += profile.fixGapMs + rng() * profile.fixGapJitterMs;
  }
  // Delivery is in order: the platform does not hand back an older fix after a
  // newer one under normal operation.
  fixes.sort((a, b) => a.deliverAt - b.deliverAt);
  for (let i = 1; i < fixes.length; i++) {
    fixes[i].deliverAt = Math.max(fixes[i].deliverAt, fixes[i - 1].deliverAt + 1);
  }
  return fixes;
}

// --- Route binding, as MapLibreMap wires it -------------------------------

/**
 * Replicates the committed snapToRoute in MapLibreMap.tsx: bind toward the
 * nearest point on the loaded route, with the blend damped across fixes by
 * createRouteBindTracker, scanning from the RAW fix.
 *
 * It is a replica of the wiring, not of the logic — bindTracker and
 * nearestPointOnSegments are the real implementations. Kept in step with the
 * component by hand; if that wiring changes, this must too.
 */
export function makeSnapToRoute(segments: LatLng[][]): SnapToRoute {
  const tracker = createRouteBindTracker();
  return (lat, lng, accuracy) => {
    const nearest = nearestPointOnSegments({ lat, lng }, segments);
    if (!nearest) {
      tracker.reset();
      return { lat, lng, blend: 0 };
    }
    const blend = tracker.update(nearest.distanceM, accuracy);
    return { lat: nearest.point.lat, lng: nearest.point.lng, blend };
  };
}

export function pathToSegments(path: PathPoint[]): LatLng[][] {
  return [path.map((p) => {
    const ll = toLatLng(p.eastM, p.northM);
    return [ll.lat, ll.lng] as LatLng;
  })];
}

// --- The simulation itself ------------------------------------------------

export interface Frame {
  /** Virtual epoch ms this frame was painted. */
  t: number;
  lat: number;
  lng: number;
  heading: number;
  headingKnown: boolean;
  /** Metres moved on screen since the previous painted frame. */
  stepM: number;
  /** Metres between the drawn dot and where the walker truly is right now. */
  errorM: number;
  /** The direction the walker is ACTUALLY travelling, degrees from north. */
  trueHeadingDeg: number;
  /** Shortest-arc difference between the drawn arrow and the true course.
   *  Measures whether the arrow is RIGHT, which is a different question from
   *  whether it is smooth — and the one that actually matters to a hiker. */
  headingErrorDeg: number;
}

/** True course of travel at elapsed time `tMs`, from the walker's own path. */
export function trueCourseAt(
  walker: ReturnType<typeof makeWalker>,
  elapsedMs: number,
): number {
  const a = walker.at(elapsedMs);
  const b = walker.at(elapsedMs + 250);
  const dE = b.eastM - a.eastM;
  const dN = b.northM - a.northM;
  if (Math.hypot(dE, dN) < 1e-9) return 0;
  return ((Math.atan2(dE, dN) * 180) / Math.PI + 360) % 360;
}

/** Shortest-arc absolute difference between two bearings, degrees. */
export function bearingErrorDeg(a: number, b: number): number {
  let d = Math.abs(a - b) % 360;
  if (d > 180) d = 360 - d;
  return d;
}

export interface SimOptions {
  profile?: GpsProfile;
  seed?: number;
  speedMps?: number;
  path?: PathPoint[];
  /** Bind the dot to the route, as the app does when routes are loaded. */
  bindToRoute?: boolean;
  /** Simulate a device compass, in degrees of error (1 sigma) around the true
   *  course. Null means no compass — the dot falls back to a GPS-derived course.
   *
   *  A real compass measures where the device POINTS, which while walking
   *  normally tracks the direction of travel. Modelled here as true course plus
   *  magnetometer noise, which is a few degrees and — crucially, unlike anything
   *  derived from GPS — does not degrade as the walker slows down. */
  compassNoiseDeg?: number | null;
}

/**
 * Runs a full walk and returns every painted frame.
 *
 * The clock and the frame scheduler are mocked so time is fully deterministic:
 * Date.now() reads a virtual clock, and requestAnimationFrame queues callbacks
 * that only fire when the simulation advances a frame. Everything else — the
 * hook, the Kalman estimator, the velocity tracker, the route binding — is the
 * real thing.
 */
export function simulateWalk(opts: SimOptions = {}) {
  const profile = opts.profile ?? OPEN_SKY;
  const speedMps = opts.speedMps ?? 1.4;
  const path = opts.path ?? curvingTrail();
  const rng = makeRng(opts.seed ?? 12345);
  const t0 = 1_700_000_000_000;

  const walker = makeWalker(path, speedMps);
  const fixes = generateFixes(walker, profile, t0, rng);

  const realNow = Date.now;
  const realRaf = globalThis.requestAnimationFrame;
  const realCaf = globalThis.cancelAnimationFrame;

  let virtualNow = t0;
  let nextRafId = 1;
  let rafQueue: { id: number; cb: (t: number) => void }[] = [];

  Date.now = () => virtualNow;
  globalThis.requestAnimationFrame = ((cb: (t: number) => void) => {
    const id = nextRafId++;
    rafQueue.push({ id, cb });
    return id;
  }) as typeof globalThis.requestAnimationFrame;
  globalThis.cancelAnimationFrame = (id: number) => {
    rafQueue = rafQueue.filter((e) => e.id !== id);
  };

  const frames: Frame[] = [];

  try {
    const snap = opts.bindToRoute ? makeSnapToRoute(pathToSegments(path)) : null;
    const estimator = createKalmanEstimator();

    // Compass reading for the CURRENT simulated instant, updated per frame.
    let compassDeg: number | null = null;
    const { result, rerender } = renderHook(
      ({ c }: { c: number | null }) =>
        useSmoothedLocation(true, estimator, snap, null, c),
      { initialProps: { c: null as number | null } },
    );

    let fixIdx = 0;
    let prev: { lat: number; lng: number } | null = null;
    const endAt = t0 + walker.durationMs;

    while (virtualNow < endAt) {
      virtualNow += FRAME_MS;

      if (opts.compassNoiseDeg != null) {
        const trueCourse = trueCourseAt(walker, virtualNow - t0);
        const noise = (rng() + rng() + rng() + rng() - 2) / 2;
        compassDeg = ((trueCourse + noise * opts.compassNoiseDeg) % 360 + 360) % 360;
        act(() => {
          rerender({ c: compassDeg });
        });
      }

      // Deliver any fixes whose latency has elapsed, exactly as the effect in
      // MapLibreMap would on the render following setLocation.
      while (fixIdx < fixes.length && fixes[fixIdx].deliverAt <= virtualNow) {
        const f = fixes[fixIdx++];
        act(() => {
          result.current.pushFix(f.lat, f.lng, f.heading, f.accuracy, f.fixTs, f.speed);
        });
      }

      // Paint one frame: run whatever rAF callbacks are pending.
      const due = rafQueue;
      rafQueue = [];
      if (due.length > 0) {
        act(() => {
          due.forEach((e) => e.cb(virtualNow));
        });
      }

      const s = result.current.smoothed;
      if (!s) continue;

      const truth = walker.at(virtualNow - t0);
      const truthLL = toLatLng(truth.eastM, truth.northM);
      const stepM = prev ? metersBetween(prev, s) : 0;

      const trueHeadingDeg = trueCourseAt(walker, virtualNow - t0);
      frames.push({
        t: virtualNow,
        lat: s.lat,
        lng: s.lng,
        heading: s.heading,
        headingKnown: s.headingKnown,
        stepM,
        errorM: metersBetween(s, truthLL),
        trueHeadingDeg,
        headingErrorDeg: bearingErrorDeg(s.heading, trueHeadingDeg),
      });
      prev = { lat: s.lat, lng: s.lng };
    }
  } finally {
    Date.now = realNow;
    globalThis.requestAnimationFrame = realRaf;
    globalThis.cancelAnimationFrame = realCaf;
  }

  return { frames, fixes, walker, expectedStepM: (speedMps * FRAME_MS) / 1000 };
}

// --- Metrics --------------------------------------------------------------

export interface Metrics {
  frameCount: number;
  /** Distinct positions published per second. The dot's state updates are rate-
   *  limited on purpose: every publish re-renders subscribers and re-serialises
   *  geometry across the native bridge, and doing that 60x/sec saturated the JS
   *  thread on a real device. Asserting this stops 60Hz publishing creeping back. */
  publishRatePerSec: number;
  /** Fastest the dot moves ON SCREEN, m/s, between consecutive published
   *  positions. THIS is what a skip looks like — a dot briefly travelling far
   *  faster than a person could. Measured as speed rather than as per-frame step
   *  so it stays meaningful no matter what rate positions are published at. */
  maxSpeedMps: number;
  /** 99th percentile of the same — robust to one outlier. */
  p99SpeedMps: number;
  /** Longest stretch, ms, moving at under 20% of walking pace. Includes a
   *  deliberate ease-to-stop, so this is "slow", not necessarily "broken". */
  longestStallMs: number;
  /** Longest stretch, ms, of a COMPLETELY frozen dot — no movement at all.
   *  This is the one that reads as broken: motion stops dead, then resumes. */
  longestFrozenMs: number;
  /** Largest change in on-screen speed between consecutive published positions,
   *  m/s. Smooth motion changes speed gradually; a lurch spikes here even when
   *  the peak speed itself looks reasonable. */
  maxAccelMps: number;
  /** Mean/max distance from ground truth, metres. This is the lag. */
  meanErrorM: number;
  maxErrorM: number;
  /** Largest single-frame heading change, degrees. Measures SMOOTHNESS only. */
  maxHeadingJumpDeg: number;
  /** How far the arrow points from the walker's true course, degrees.
   *
   *  This is the metric that was missing. maxHeadingJumpDeg reported a healthy
   *  6.8 degrees while a real hike showed the arrow "WAYYY off" — because a
   *  smoothly-drifting arrow that points somewhere wrong is smooth AND wrong,
   *  and only one of those was being checked. */
  meanHeadingErrorDeg: number;
  p95HeadingErrorDeg: number;
  /** Fraction of frames where the heading arrow is drawn at all. */
  headingKnownFraction: number;
}

/**
 * Frames before the dot can possibly be moving correctly, excluded from metrics.
 *
 * Velocity comes from differencing consecutive fixes, so after the very first
 * fix there is no velocity yet and the dot legitimately sits still until the
 * second one lands — under canopy that is a ~4s freeze at t=0. It is real, it is
 * unavoidable without inventing motion nobody measured, and it is NOT the
 * trail-lag defect. Left in, it dominated every metric here and hid the fact
 * that steady-state stalls had already dropped to ~3 frames.
 */
export const WARMUP_MS = 10_000;

export function measure(
  allFrames: Frame[],
  expectedStepM: number,
  opts: { warmupMs?: number } = {},
): Metrics {
  if (allFrames.length === 0) {
    throw new Error("no frames painted — the dot never rendered");
  }
  const warmupMs = opts.warmupMs ?? WARMUP_MS;
  const cutoff = allFrames[0].t + warmupMs;
  const frames = allFrames.filter((f) => f.t >= cutoff);
  if (frames.length === 0) {
    throw new Error(`no frames after ${warmupMs}ms warmup — walk too short to measure`);
  }

  // Everything below works in PUBLISHED positions and real time, not in painted
  // frames. The dot's state updates are deliberately rate-limited, so a sampled
  // frame often repeats the previous position — measuring per-frame step would
  // conflate "publishing less often" with "moving in bigger jumps", and would
  // silently relax the moment that rate changed.
  const walkSpeedMps = (expectedStepM / FRAME_MS) * 1000;
  const published: { t: number; movedM: number; dtMs: number }[] = [];
  let lastPublishT = frames[0].t;
  for (let i = 1; i < frames.length; i++) {
    if (frames[i].stepM <= 0) continue; // same position republished; not a sample
    published.push({
      t: frames[i].t,
      movedM: frames[i].stepM,
      dtMs: frames[i].t - lastPublishT,
    });
    lastPublishT = frames[i].t;
  }

  const spanMs = frames[frames.length - 1].t - frames[0].t;
  const publishRatePerSec = spanMs > 0 ? (published.length / spanMs) * 1000 : 0;

  const speeds = published.map((p) => (p.dtMs > 0 ? (p.movedM / p.dtMs) * 1000 : 0));
  const sortedSpeeds = [...speeds].sort((a, b) => a - b);
  const p99Speed = sortedSpeeds[Math.floor(sortedSpeeds.length * 0.99)] ?? 0;

  let maxAccel = 0;
  for (let i = 1; i < speeds.length; i++) {
    maxAccel = Math.max(maxAccel, Math.abs(speeds[i] - speeds[i - 1]));
  }

  // A stall is a stretch of real time in which the dot covered far less ground
  // than a steady walk would. Computed over a sliding window of wall-clock time
  // so it is independent of publish rate.
  const longestRunMs = (isStalled: (windowSpeedMps: number) => boolean): number => {
    let longest = 0;
    let runStart: number | null = null;
    for (let i = 1; i < frames.length; i++) {
      const dt = frames[i].t - frames[i - 1].t;
      const v = dt > 0 ? (frames[i].stepM / dt) * 1000 : 0;
      if (isStalled(v)) {
        if (runStart === null) runStart = frames[i - 1].t;
      } else {
        if (runStart !== null) longest = Math.max(longest, frames[i].t - runStart);
        runStart = null;
      }
    }
    if (runStart !== null) {
      longest = Math.max(longest, frames[frames.length - 1].t - runStart);
    }
    return longest;
  };

  // Both thresholds allow for the publish interval: between publishes the dot
  // legitimately holds its last position, so a "freeze" only means something if
  // it outlasts that. The budgets in the gate are set well above it.
  const longestStall = longestRunMs((v) => v < walkSpeedMps * 0.2);
  const longestFrozen = longestRunMs((v) => v <= 0);

  let maxHeadingJump = 0;
  for (let i = 1; i < frames.length; i++) {
    let d = Math.abs(frames[i].heading - frames[i - 1].heading);
    if (d > 180) d = 360 - d; // shortest arc; 359->1 is a 2 degree turn
    maxHeadingJump = Math.max(maxHeadingJump, d);
  }

  return {
    frameCount: frames.length,
    publishRatePerSec,
    maxSpeedMps: speeds.length ? Math.max(...speeds) : 0,
    p99SpeedMps: p99Speed,
    longestStallMs: longestStall,
    longestFrozenMs: longestFrozen,
    maxAccelMps: maxAccel,
    meanErrorM: frames.reduce((a, f) => a + f.errorM, 0) / frames.length,
    maxErrorM: Math.max(...frames.map((f) => f.errorM)),
    maxHeadingJumpDeg: maxHeadingJump,
    meanHeadingErrorDeg:
      frames.reduce((a, f) => a + f.headingErrorDeg, 0) / frames.length,
    p95HeadingErrorDeg: (() => {
      const e = frames.map((f) => f.headingErrorDeg).sort((a, b) => a - b);
      return e[Math.floor(e.length * 0.95)] ?? 0;
    })(),
    headingKnownFraction: frames.filter((f) => f.headingKnown).length / frames.length,
  };
}

export function formatMetrics(label: string, m: Metrics): string {
  return [
    `${label}:`,
    `  frames painted     ${m.frameCount}`,
    `  on-screen speed    max ${m.maxSpeedMps.toFixed(2)} m/s (p99 ${m.p99SpeedMps.toFixed(2)}) vs walking 1.40`,
    `  publish rate       ${m.publishRatePerSec.toFixed(1)}/sec`,
    `  longest stall      ${m.longestStallMs} ms  (fully frozen ${m.longestFrozenMs} ms)`,
    `  max speed change   ${m.maxAccelMps.toFixed(2)} m/s between publishes`,
    `  error vs truth     mean ${m.meanErrorM.toFixed(2)} m, max ${m.maxErrorM.toFixed(2)} m`,
    `  heading jump       ${m.maxHeadingJumpDeg.toFixed(1)} deg (smoothness)`,
    `  heading ERROR      mean ${m.meanHeadingErrorDeg.toFixed(1)} deg, p95 ${m.p95HeadingErrorDeg.toFixed(1)} deg (correctness)`,
    `  heading drawn      ${(m.headingKnownFraction * 100).toFixed(0)}% of frames`,
  ].join("\n");
}

// --- Replaying REAL captured fixes ---------------------------------------
//
// Everything above generates a synthetic GPS stream whose noise model, fix
// cadence and course accuracy are assumptions. Those assumptions have been wrong
// more than once, and no amount of care inside the simulator can fix that — the
// only cure is real data.
//
// Capture on a device with:
//   adb logcat -s ReactNativeJS:V | grep -o 'OC_FIX .*' > trail.log
// then feed the file here. The fixes are real; only the clock is simulated.

export interface CapturedFix {
  lat: number;
  lng: number;
  acc: number | null;
  hdg: number | null;
  spd: number | null;
  rawHdg: number | null;
  rawSpd: number | null;
  fixTs: number;
  rxTs: number;
}

/** Parses `OC_FIX {...}` lines out of a logcat dump, ignoring anything else. */
export function parseCapturedFixes(logText: string): CapturedFix[] {
  const out: CapturedFix[] = [];
  for (const line of logText.split("\n")) {
    const i = line.indexOf("OC_FIX ");
    if (i < 0) continue;
    try {
      out.push(JSON.parse(line.slice(i + 7)) as CapturedFix);
    } catch {
      // A truncated final line is normal when a capture is stopped mid-write.
    }
  }
  return out.sort((a, b) => a.rxTs - b.rxTs);
}

/**
 * What the captured stream actually looks like — the answers this whole exercise
 * has been guessing at. No ground truth is available for a real walk, so this
 * reports the INPUT's properties rather than the dot's error.
 */
export function describeCapture(fixes: CapturedFix[]) {
  if (fixes.length < 2) throw new Error("need at least 2 fixes");
  const pct = (arr: number[], p: number) =>
    [...arr].sort((a, b) => a - b)[Math.floor(arr.length * p)] ?? 0;

  const gaps = fixes.slice(1).map((f, i) => f.rxTs - fixes[i].rxTs);
  const fixGaps = fixes.slice(1).map((f, i) => f.fixTs - fixes[i].fixTs);
  const ages = fixes.map((f) => f.rxTs - f.fixTs);
  const accs = fixes.map((f) => f.acc ?? NaN).filter((n) => !Number.isNaN(n));
  const withCourse = fixes.filter((f) => f.hdg !== null).length;
  const withRawCourse = fixes.filter((f) => f.rawHdg !== null && f.rawHdg >= 0).length;
  const speeds = fixes.map((f) => f.rawSpd ?? NaN).filter((n) => !Number.isNaN(n));

  return {
    count: fixes.length,
    durationSec: (fixes[fixes.length - 1].rxTs - fixes[0].rxTs) / 1000,
    deliveryGapMs: { p50: pct(gaps, 0.5), p90: pct(gaps, 0.9), max: Math.max(...gaps) },
    fixClockGapMs: { p50: pct(fixGaps, 0.5), p90: pct(fixGaps, 0.9) },
    // Negative or non-monotonic values here would mean out-of-order delivery.
    deliveryAgeMs: { min: Math.min(...ages), p50: pct(ages, 0.5), max: Math.max(...ages) },
    accuracyM: accs.length
      ? { p50: pct(accs, 0.5), p90: pct(accs, 0.9), max: Math.max(...accs) }
      : null,
    /** How often the app SEES a usable course (needs speed > 0 AND a bearing). */
    courseAvailableFraction: withCourse / fixes.length,
    /** How often the platform reported a bearing at all, before that gating. */
    rawBearingAvailableFraction: withRawCourse / fixes.length,
    speedMps: speeds.length
      ? { p50: pct(speeds, 0.5), p90: pct(speeds, 0.9), max: Math.max(...speeds) }
      : null,
  };
}

/** Turns captured fixes into the SimFix shape, so they drive the same replay
 *  machinery as synthetic ones — same hook, same estimator, same binding. */
export function capturedToSimFixes(fixes: CapturedFix[]): SimFix[] {
  return fixes.map((f) => ({
    fixTs: f.fixTs,
    deliverAt: f.rxTs,
    lat: f.lat,
    lng: f.lng,
    accuracy: f.acc ?? 15,
    speed: f.spd,
    heading: f.hdg,
  }));
}
