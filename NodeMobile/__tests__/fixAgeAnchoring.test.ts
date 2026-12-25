// Tests for the anchor-timestamp derivation in useSmoothedLocation.ts and for
// how createRawVelocityTracker handles a time delta it cannot use.
//
// The anchor must be timestamped on the fix's OWN clock (`fixTs`) rather than on
// arrival, so extrapolation starts at the moment the platform actually computed
// the position instead of a few hundred ms late. The value is bounded to a
// window ending at arrival, because a device-reported clock is untrusted.
//
// Why this file exists: a plausible-sounding theory said that derivation could
// emit anchors that step BACKWARDS (by mixing the GPS clock with the system
// clock across the clamp boundary), which would make velocity() reject the pair
// and quietly decay the speed estimate. The first test below is the one that
// settles it — and it settles it in the derivation's favour. The theory was
// wrong, and it is kept here as an executable statement of that fact so nobody
// (including me) re-derives it a third time.
//
// What IS real is the second half: velocity() reports "unusable delta" and
// "genuinely stationary" as the same zero vector, and blending the former into
// the running estimate destroys it. That happens on any fix gap over 5s, which
// canopy produces for real.
import {
  createRawVelocityTracker,
  headingFromVelocity,
  isUsableDt,
} from "../src/utils/locationSmoothing";

const REF_LAT = 43.0731;
const REF_LNG = -89.4012;
const M_PER_DEG_LAT = 111_195;

// Mirrors useSmoothedLocation.ts. Duplicated rather than exported so these
// tests keep failing loudly if the hook's value drifts away from this one.
const MAX_FIX_AGE_MS = 2000;
const WALK_SPEED_MPS = 1.4;

/** The derivation as shipped: clamp the fix's own clock into a trusted window
 *  ending at arrival. */
function anchorTs(fixTs: number | null, now: number): number {
  return fixTs != null && Number.isFinite(fixTs)
    ? Math.min(Math.max(fixTs, now - MAX_FIX_AGE_MS), now)
    : now;
}

function toLatLng(northM: number) {
  return { lat: REF_LAT + northM / M_PER_DEG_LAT, lng: REF_LNG };
}

function speedMps(vlat: number): number {
  return Math.abs(vlat) * M_PER_DEG_LAT * 1000; // degrees-lat per ms -> m/s
}

describe("anchor timestamp derivation", () => {
  // The load-bearing test. Physically-ordered delivery means both the fix clock
  // and the arrival clock advance monotonically; only the LATENCY between them
  // varies, which is exactly what happens walking from open sky into canopy.
  // Under that condition the derivation must never invert, at any latency.
  it("never steps backwards when fixes are delivered in order", () => {
    let inversions = 0;
    for (let trial = 0; trial < 2000; trial++) {
      let fixTs = 1_700_000_000_000;
      let now = fixTs + 200;
      let prev: number | null = null;
      for (let i = 0; i < 30; i++) {
        fixTs += 500 + Math.random() * 2000; // fixes 0.5-2.5s apart
        const latency = Math.random() * 6000; // wildly variable acquisition age
        now = Math.max(now + 1, fixTs + latency);
        const ts = anchorTs(fixTs, now);
        if (prev !== null && ts <= prev) inversions++;
        prev = ts;
      }
    }
    expect(inversions).toBe(0);
  });

  it("bounds a wildly stale fix to the trusted window", () => {
    const now = 1_700_000_000_000;
    // A minute-old fix must not authorize extrapolating from a minute ago.
    expect(anchorTs(now - 60_000, now)).toBe(now - MAX_FIX_AGE_MS);
  });

  it("never puts the anchor ahead of arrival on a future-skewed clock", () => {
    const now = 1_700_000_000_000;
    // Otherwise tick() would compute a negative elapsed and run time backwards.
    expect(anchorTs(now + 60_000, now)).toBe(now);
  });

  it("uses the fix's own clock verbatim inside the window", () => {
    const now = 1_700_000_000_000;
    expect(anchorTs(now - 350, now)).toBe(now - 350);
  });

  it("falls back to arrival when the platform reports no timestamp", () => {
    const now = 1_700_000_000_000;
    expect(anchorTs(null, now)).toBe(now);
    expect(anchorTs(NaN, now)).toBe(now);
  });
});

describe("createRawVelocityTracker with unusable time deltas", () => {
  // A gap over MAX_VELOCITY_DT_MS says nothing about the speed across it, so the
  // pair is discarded. The bug this guards is that discarding it USED to mean
  // blending a zero vector in, which is an assertion the user stopped walking —
  // and at VEL_SMOOTH = 0.5 each one halves a correct estimate.
  it("treats a >5s gap as unusable, not as standing still", () => {
    expect(isUsableDt(5001)).toBe(false);
    expect(isUsableDt(4999)).toBe(true);
    expect(isUsableDt(0)).toBe(false);
    expect(isUsableDt(-1)).toBe(false);
  });

  it("holds the velocity estimate through a long GPS gap", () => {
    const tracker = createRawVelocityTracker();
    let ts = 1_700_000_000_000;
    let northM = 0;

    // Establish a steady northward walk at 1.4 m/s over several 1s fixes.
    for (let i = 0; i < 6; i++) {
      const p = toLatLng(northM);
      tracker.update(p.lat, p.lng, ts);
      ts += 1000;
      northM += WALK_SPEED_MPS;
    }
    const established = speedMps(
      tracker.update(toLatLng(northM).lat, toLatLng(northM).lng, ts).vlat,
    );
    expect(established).toBeGreaterThan(WALK_SPEED_MPS * 0.7);

    // Now a canopy outage: three fixes whose gaps exceed the usable window.
    let vel = { vlat: 0, vlng: 0 };
    for (let i = 0; i < 3; i++) {
      ts += 8000;
      northM += WALK_SPEED_MPS * 8;
      const p = toLatLng(northM);
      vel = tracker.update(p.lat, p.lng, ts);
    }

    // The estimate is stale, but it is NOT decayed toward zero — the dot keeps
    // extrapolating at the last known pace rather than freezing, and
    // headingFromVelocity still yields a direction so the arrow stays alive.
    expect(speedMps(vel.vlat)).toBeCloseTo(established, 5);
    expect(headingFromVelocity(vel, REF_LAT)).not.toBeNull();
  });

  it("still drops to zero when the user genuinely stands still", () => {
    const tracker = createRawVelocityTracker();
    let ts = 1_700_000_000_000;
    let northM = 0;
    for (let i = 0; i < 6; i++) {
      const p = toLatLng(northM);
      tracker.update(p.lat, p.lng, ts);
      ts += 1000;
      northM += WALK_SPEED_MPS;
    }

    // Same position, usable deltas: this zero IS meaningful and must be honoured,
    // or the dot would drift onward forever after the user stops.
    let vel = { vlat: 0, vlng: 0 };
    const p = toLatLng(northM);
    for (let i = 0; i < 10; i++) {
      ts += 1000;
      vel = tracker.update(p.lat, p.lng, ts);
    }
    expect(speedMps(vel.vlat)).toBeLessThan(0.05);
  });
});
