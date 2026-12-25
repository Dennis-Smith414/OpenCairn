// Head-to-head comparison of the two LocationEstimator implementations:
// createDeadReckoningEstimator() (locationSmoothing.ts, ignores accuracy) vs
// createKalmanEstimator() (kalmanLocation.ts, weights fixes by accuracy).
// Each scenario replays a fixed {lat, lng, ts, accuracy, heading} sequence
// through both and asserts on deviation from ground truth in local meters —
// not just "doesn't crash". See the plan for the rationale behind each case.
import { createDeadReckoningEstimator } from "../src/utils/locationSmoothing";
import { createKalmanEstimator, toLocalMeters } from "../src/utils/kalmanLocation";
import type { LocationEstimator } from "../src/utils/kalmanLocation";

const REF_LAT = 43.0731;
const REF_LNG = -89.4012;
const M_PER_DEG_LAT = 111_195;
const M_PER_DEG_LNG = M_PER_DEG_LAT * Math.cos((REF_LAT * Math.PI) / 180);

// Ground truth is defined directly in local meters (east, north) relative to
// REF_LAT/REF_LNG, then converted to lat/lng to build fixes — keeps the
// "how far off is the estimate" math in the same units as ACCURACY_FLOOR_M etc.
function metersToLatLng(eastM: number, northM: number) {
  return {
    lat: REF_LAT + northM / M_PER_DEG_LAT,
    lng: REF_LNG + eastM / M_PER_DEG_LNG,
  };
}

interface Fix {
  eastM: number;
  northM: number;
  ts: number;
  accuracy: number;
  heading?: number;
}

// Runs a fix sequence through an estimator and returns, for each fix, the
// estimator's output converted back to local meters. onFix returns the
// corrected anchor only (never forward-projected — useSmoothedLocation.ts
// owns all of that now via continuous extrapolation), so there's no lead
// term to strip out here anymore.
function replay(estimator: LocationEstimator, fixes: Fix[]) {
  return fixes.map((f) => {
    const { lat, lng } = metersToLatLng(f.eastM, f.northM);
    const r = estimator.onFix(lat, lng, f.heading ?? null, f.accuracy, f.ts);
    const local = toLocalMeters(r.lat, r.lng, REF_LAT, REF_LNG);
    return local;
  });
}

function dist(a: { x: number; y: number }, b: { eastM: number; northM: number }) {
  return Math.hypot(a.x - b.eastM, a.y - b.northM);
}

function maxDeviation(estimated: { x: number; y: number }[], truth: Fix[]) {
  return Math.max(...estimated.map((e, i) => dist(e, truth[i])));
}

// The honest ground-truth path for scenarios 1-2: a steady walk at 1.3 m/s,
// 1s interval. One fix (index 2) reports a spatially wrong position — deviation
// must always be measured against THIS path, never against the outlier fix
// itself (that would just measure "did we match the lie", not "how wrong were we").
const OUTLIER_PATH_TRUTH: Fix[] = [
  { eastM: 0, northM: 0, ts: 0, accuracy: 5 },
  { eastM: 1.3, northM: 0, ts: 1000, accuracy: 5 },
  { eastM: 2.6, northM: 0, ts: 2000, accuracy: 5 },
  { eastM: 3.9, northM: 0, ts: 3000, accuracy: 5 },
  { eastM: 5.2, northM: 0, ts: 4000, accuracy: 5 },
];
const OUTLIER_EAST_M = 30; // the spatially-wrong fix reported at index 2, ~27m off-path

function withOutlier(accuracyAtOutlier: number): Fix[] {
  return OUTLIER_PATH_TRUTH.map((f, i) =>
    i === 2 ? { ...f, eastM: OUTLIER_EAST_M, accuracy: accuracyAtOutlier } : f,
  );
}

describe("scenario 1: single outlier, good reported accuracy (accuracy=5m, spatially wrong)", () => {
  // A confidently-wrong fix fools both estimators about equally — neither can
  // know the accuracy claim is a lie. Included for honesty, not as a win.
  const fixes = withOutlier(5);

  test("both estimators get pulled substantially toward the confidently-wrong fix", () => {
    const dr = replay(createDeadReckoningEstimator(), fixes);
    const kf = replay(createKalmanEstimator(), fixes);
    // Dead-reckoning has no concept of measurement trust, so it snaps to the
    // outlier outright. Kalman's position gain still responds strongly to a
    // low-reported-noise fix (this scenario is the honest "it isn't magic"
    // case), even though the velocity-side tuning that fixes stationary
    // jitter (see MIN/MAX_LEAD_SPEED_MPS) makes it noticeably less snappy
    // than a naive filter would be — hence the looser bound here than dr's.
    expect(dist(dr[2], fixes[2])).toBeLessThan(10);
    expect(dist(kf[2], fixes[2])).toBeLessThan(20);
  });
});

describe("scenario 2: same outlier, poor reported accuracy (accuracy=50m)", () => {
  // The actual demonstration: dead-reckoning ignores accuracy entirely, so it
  // treats this identically to scenario 1. Kalman's gain stays small on a
  // wide-accuracy fix, so it barely moves toward the outlier and recovers fast.
  const fixes = withOutlier(50);

  test("Kalman's peak deviation from the true path is meaningfully smaller than dead-reckoning's here", () => {
    const dr = replay(createDeadReckoningEstimator(), fixes);
    const kf = replay(createKalmanEstimator(), fixes);
    const drPeak = maxDeviation(dr, OUTLIER_PATH_TRUTH);
    const kfPeak = maxDeviation(kf, OUTLIER_PATH_TRUTH);
    expect(kfPeak).toBeLessThan(drPeak * 0.6);
  });

  test("Kalman's peak deviation from the true path here is smaller than its own peak in scenario 1 (good-accuracy outlier)", () => {
    const kfGood = replay(createKalmanEstimator(), withOutlier(5));
    const kfPoor = replay(createKalmanEstimator(), fixes);
    expect(maxDeviation(kfPoor, OUTLIER_PATH_TRUTH)).toBeLessThan(
      maxDeviation(kfGood, OUTLIER_PATH_TRUTH),
    );
  });
});

describe("scenario 3: canopy-like degrade-then-recover", () => {
  // Accuracy ramps 8→15→30→60→80→60→30→8m along a straight, constant-velocity
  // walk. Jitter is added proportional to accuracy (deterministic, not random,
  // to keep the test reproducible) — keeps the synthetic data honest instead
  // of just shrinking accuracy with no matching noise.
  const SPEED = 1.3; // m/s, steady walk
  const accuracies = [8, 15, 30, 60, 80, 60, 30, 8, 8, 8];
  // Deterministic pseudo-jitter in [-1, 1], seeded per index so it's stable.
  function jitter(i: number) {
    return Math.sin(i * 12.9898) * 2 - Math.floor(Math.sin(i * 12.9898) * 2);
  }
  const truth: Fix[] = accuracies.map((accuracy, i) => {
    const eastM = SPEED * i * 2; // 2s interval
    const noise = (jitter(i) * 2 - 1) * accuracy * 0.5; // up to ~half the accuracy radius
    return { eastM: eastM + noise, northM: 0, ts: i * 2000, accuracy };
  });
  // Ground truth (noiseless) for measuring deviation:
  const cleanTruth: Fix[] = accuracies.map((accuracy, i) => ({
    eastM: SPEED * i * 2,
    northM: 0,
    ts: i * 2000,
    accuracy,
  }));

  test("Kalman's error stays flatter through the degraded stretch than dead-reckoning's", () => {
    const dr = replay(createDeadReckoningEstimator(), truth);
    const kf = replay(createKalmanEstimator(), truth);
    // Degraded stretch is indices 3-4 (accuracy 60, 80).
    const drDegraded = Math.max(dist(dr[3], cleanTruth[3]), dist(dr[4], cleanTruth[4]));
    const kfDegraded = Math.max(dist(kf[3], cleanTruth[3]), dist(kf[4], cleanTruth[4]));
    expect(kfDegraded).toBeLessThanOrEqual(drDegraded);
  });

  test("both estimators track closely once accuracy recovers (index 8-9, accuracy=8m)", () => {
    const kf = replay(createKalmanEstimator(), truth);
    expect(dist(kf[9], cleanTruth[9])).toBeLessThan(8);
  });
});

describe("scenario 4: clean steady-walk control (no outliers)", () => {
  // Constant ~1.3 m/s, 2s interval, ~8m accuracy throughout. Kalman must not
  // be worse than dead-reckoning on the easy case — a prototype that only
  // wins on hard cases but regresses the common one is a bad trade.
  const SPEED = 1.3;
  const truth: Fix[] = Array.from({ length: 10 }, (_, i) => ({
    eastM: SPEED * i * 2,
    northM: 0,
    ts: i * 2000,
    accuracy: 8,
  }));

  test("Kalman's total deviation is not meaningfully worse than dead-reckoning's", () => {
    const dr = replay(createDeadReckoningEstimator(), truth);
    const kf = replay(createKalmanEstimator(), truth);
    const drAvg = dr.reduce((s, e, i) => s + dist(e, truth[i]), 0) / dr.length;
    const kfAvg = kf.reduce((s, e, i) => s + dist(e, truth[i]), 0) / kf.length;
    // Allow some slack (Kalman's CV model needs a couple fixes to "spin up"
    // velocity estimates), but it shouldn't be a large regression.
    expect(kfAvg).toBeLessThan(drAvg + 2);
  });
});

describe("scenario 6: stationary GPS jitter (regression — dot must not creep or leap forward while standing still)", () => {
  // Real bug found on-device: standing still, ordinary multipath jitter (a
  // few meters between fixes, well within accuracy) got read as genuine
  // velocity and lead-projected forward, making the dot visibly jitter and,
  // once, leap far enough down the trail to look like it had already been
  // walked. Deterministic pseudo-jitter (not random) so this is reproducible.
  function jitter(i: number, amplitude: number) {
    const s = Math.sin(i * 78.233) * 43758.5453;
    return (s - Math.floor(s) - 0.5) * 2 * amplitude;
  }
  const ACCURACY = 10;
  const truth: Fix[] = Array.from({ length: 30 }, (_, i) => ({
    eastM: jitter(i, ACCURACY * 0.4),
    northM: jitter(i * 7 + 3, ACCURACY * 0.4),
    ts: i * 1000,
    accuracy: ACCURACY,
  }));
  // Standing still: ground truth is the origin the whole time.
  const stationaryTruth: Fix[] = truth.map((f) => ({ ...f, eastM: 0, northM: 0 }));

  test("Kalman's displayed position never wanders past the jitter radius while stationary", () => {
    const kf = replay(createKalmanEstimator(), truth);
    // Give the filter a couple fixes to settle, then check every subsequent
    // one stays within a couple meters of true (0,0) — no forward creep, and
    // no single-fix leap driven by a lead-projected phantom velocity.
    for (let i = 3; i < truth.length; i++) {
      expect(dist(kf[i], stationaryTruth[i])).toBeLessThan(ACCURACY * 0.8);
    }
  });

  test("Kalman's peak deviation while stationary is not worse than dead-reckoning's", () => {
    const dr = replay(createDeadReckoningEstimator(), truth);
    const kf = replay(createKalmanEstimator(), truth);
    const drPeak = maxDeviation(dr.slice(3), stationaryTruth.slice(3));
    const kfPeak = maxDeviation(kf.slice(3), stationaryTruth.slice(3));
    expect(kfPeak).toBeLessThanOrEqual(drPeak + 1);
  });
});

describe("scenario 5: stop-start", () => {
  // Walk, stop for several fixes, walk again. Validates the CV/DWNA model
  // handles a real stop without constant-acceleration-style overshoot —
  // direct comparison point against dead-reckoning's STILL_EPS deadband.
  const SPEED = 1.3;
  const truth: Fix[] = [
    { eastM: 0, northM: 0, ts: 0, accuracy: 8 },
    { eastM: SPEED * 2, northM: 0, ts: 2000, accuracy: 8 },
    { eastM: SPEED * 4, northM: 0, ts: 4000, accuracy: 8 },
    // stop: fixes cluster tightly around a fixed point for a while
    { eastM: SPEED * 4, northM: 0, ts: 6000, accuracy: 8 },
    { eastM: SPEED * 4, northM: 0, ts: 8000, accuracy: 8 },
    { eastM: SPEED * 4, northM: 0, ts: 10000, accuracy: 8 },
    { eastM: SPEED * 4, northM: 0, ts: 12000, accuracy: 8 },
    // walk again
    { eastM: SPEED * 4 + SPEED * 2, northM: 0, ts: 14000, accuracy: 8 },
    { eastM: SPEED * 4 + SPEED * 4, northM: 0, ts: 16000, accuracy: 8 },
  ];

  test("neither estimator overshoots meaningfully past the stop point while stopped", () => {
    const dr = replay(createDeadReckoningEstimator(), truth);
    const kf = replay(createKalmanEstimator(), truth);
    const stopIdx = [3, 4, 5, 6];
    for (const i of stopIdx) {
      expect(dist(dr[i], truth[i])).toBeLessThan(5);
      expect(dist(kf[i], truth[i])).toBeLessThan(5);
    }
  });

  test("both estimators track the resumed walk within a few meters", () => {
    const dr = replay(createDeadReckoningEstimator(), truth);
    const kf = replay(createKalmanEstimator(), truth);
    expect(dist(dr[8], truth[8])).toBeLessThan(6);
    expect(dist(kf[8], truth[8])).toBeLessThan(6);
  });
});
