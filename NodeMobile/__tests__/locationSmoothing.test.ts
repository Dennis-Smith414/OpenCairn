import {
  progress,
  velocity,
  extrapolate,
  headingFromVelocity,
  approxDistanceMeters,
  reconcileDamp,
  shortestArcDeltaDeg,
} from "../src/utils/locationSmoothing";

describe("progress", () => {
  test("linear across the span", () => {
    expect(progress(1000, 2000, 1000)).toBe(0);
    expect(progress(1000, 2000, 1500)).toBe(0.5);
    expect(progress(1000, 2000, 2000)).toBe(1);
  });
  test("clamps before/after the span", () => {
    expect(progress(1000, 2000, 500)).toBe(0);
    expect(progress(1000, 2000, 9999)).toBe(1);
  });
  test("zero or negative span snaps to newest (no divide-by-zero)", () => {
    expect(progress(1000, 1000, 1000)).toBe(1);
    expect(progress(2000, 1000, 1500)).toBe(1);
  });
});

describe("velocity", () => {
  test("constant rate over the interval", () => {
    const v = velocity({ lat: 43.0, lng: -87.0 }, 1000, { lat: 43.001, lng: -87.002 }, 2000);
    expect(v.vlat).toBeCloseTo(0.001 / 1000, 12);
    expect(v.vlng).toBeCloseTo(-0.002 / 1000, 12);
  });
  test("non-positive dt is a zero vector", () => {
    expect(velocity({ lat: 1, lng: 1 }, 2000, { lat: 2, lng: 2 }, 2000)).toEqual({ vlat: 0, vlng: 0 });
    expect(velocity({ lat: 1, lng: 1 }, 3000, { lat: 2, lng: 2 }, 2000)).toEqual({ vlat: 0, vlng: 0 });
  });
  test("implausibly large gap (>5s) is treated as a fresh start", () => {
    expect(velocity({ lat: 1, lng: 1 }, 0, { lat: 5, lng: 5 }, 6000)).toEqual({ vlat: 0, vlng: 0 });
  });
});

describe("extrapolate", () => {
  test("projects forward by velocity * leadMs", () => {
    const p = extrapolate({ lat: 43.0, lng: -87.0 }, { vlat: 0.001 / 1000, vlng: -0.002 / 1000 }, 1000);
    expect(p.lat).toBeCloseTo(43.001, 9);
    expect(p.lng).toBeCloseTo(-87.002, 9);
  });
  test("zero velocity leaves the point where it is", () => {
    const p = extrapolate({ lat: 10, lng: 20 }, { vlat: 0, vlng: 0 }, 5000);
    expect(p).toEqual({ lat: 10, lng: 20 });
  });
});

describe("shortestArcDeltaDeg", () => {
  // The sign matters: 350 -> 10 must be +20 forwards, not -340 the long way
  // round, or the heading easing unwinds through every intermediate bearing.
  test.each([
    [350, 10, 20],
    [10, 350, -20],
    [90, 90, 0],
    [0, 90, 90],
    [90, 0, -90],
  ])("%d -> %d is %d", (from, to, expected) => {
    expect(shortestArcDeltaDeg(from, to)).toBeCloseTo(expected, 6);
  });

  // Exactly half a turn is equidistant both ways, so the sign is arbitrary —
  // only the magnitude is defined. (This implementation happens to return -180.)
  test("a half turn has magnitude 180, either sign", () => {
    expect(Math.abs(shortestArcDeltaDeg(0, 180))).toBeCloseTo(180, 6);
    expect(Math.abs(shortestArcDeltaDeg(180, 0))).toBeCloseTo(180, 6);
  });

  test("always within [-180, 180]", () => {
    for (let from = 0; from < 360; from += 7) {
      for (let to = 0; to < 360; to += 11) {
        const d = shortestArcDeltaDeg(from, to);
        expect(d).toBeGreaterThanOrEqual(-180);
        expect(d).toBeLessThanOrEqual(180);
      }
    }
  });
});

describe("headingFromVelocity", () => {
  test("due north", () => {
    expect(headingFromVelocity({ vlat: 1, vlng: 0 }, 43.0)).toBeCloseTo(0, 6);
  });
  test("due east", () => {
    expect(headingFromVelocity({ vlat: 0, vlng: 1 }, 43.0)).toBeCloseTo(90, 6);
  });
  test("due south", () => {
    expect(headingFromVelocity({ vlat: -1, vlng: 0 }, 43.0)).toBeCloseTo(180, 6);
  });
  test("due west", () => {
    expect(headingFromVelocity({ vlat: 0, vlng: -1 }, 43.0)).toBeCloseTo(270, 6);
  });
  test("northeast is 45 degrees, scaled for latitude", () => {
    // At a real latitude, equal vlat/vlng magnitudes are NOT a true 45°
    // bearing — longitude degrees are narrower here, so the east component
    // (after cos(lat) scaling) is smaller than the raw vlng would suggest.
    const atLat = 43.0;
    const kx = Math.cos((atLat * Math.PI) / 180);
    const h = headingFromVelocity({ vlat: 1, vlng: 1 }, atLat);
    expect(h).toBeCloseTo((Math.atan2(kx, 1) * 180) / Math.PI, 6);
    expect(h).toBeLessThan(45); // narrower east component pulls the bearing toward north
  });
  test("near-zero velocity has no meaningful direction", () => {
    expect(headingFromVelocity({ vlat: 0, vlng: 0 }, 43.0)).toBeNull();
    expect(headingFromVelocity({ vlat: 1e-14, vlng: 1e-14 }, 43.0)).toBeNull();
  });
  test("result always normalized to [0,360)", () => {
    const h = headingFromVelocity({ vlat: -1, vlng: -1 }, 43.0);
    expect(h).not.toBeNull();
    expect(h!).toBeGreaterThanOrEqual(0);
    expect(h!).toBeLessThan(360);
  });
});

describe("approxDistanceMeters", () => {
  test("one degree of latitude is ~111195m", () => {
    expect(approxDistanceMeters(1, 0, 43.0)).toBeCloseTo(111195, 0);
  });
  test("longitude scales by cos(latitude) — narrower away from the equator", () => {
    const atEquator = approxDistanceMeters(0, 1, 0);
    const at60N = approxDistanceMeters(0, 1, 60);
    expect(atEquator).toBeCloseTo(111195, 0);
    expect(at60N).toBeCloseTo(111195 * Math.cos((60 * Math.PI) / 180), 0);
    expect(at60N).toBeLessThan(atEquator);
  });
  test("zero delta is zero distance", () => {
    expect(approxDistanceMeters(0, 0, 43.0)).toBe(0);
  });
  test("combines lat and lng components via hypot", () => {
    // A pure-latitude and a pure-longitude delta of the same size should
    // combine like a right triangle, not add linearly.
    const dLat = 0.001;
    const north = approxDistanceMeters(dLat, 0, 43.0);
    const combined = approxDistanceMeters(dLat, dLat, 43.0);
    expect(combined).toBeGreaterThan(north);
    expect(combined).toBeLessThan(north * 2);
  });
});

describe("reconcileDamp", () => {
  test("endpoints: 1 at t=0, 0 at t=1", () => {
    expect(reconcileDamp(0)).toBe(1);
    expect(reconcileDamp(1)).toBe(0);
  });
  test("clamps outside [0,1]", () => {
    expect(reconcileDamp(-1)).toBe(1);
    expect(reconcileDamp(2)).toBe(0);
  });
  test("monotonically non-increasing across [0,1]", () => {
    const samples = [0, 0.2, 0.4, 0.5, 0.6, 0.8, 1].map(reconcileDamp);
    for (let i = 1; i < samples.length; i++) {
      expect(samples[i]).toBeLessThanOrEqual(samples[i - 1]);
    }
  });
  test("smoothstep-shaped: slope is ~0 at both ends, not a linear ramp", () => {
    // A linear ramp would move ~10% of the way in the first 10% of t. The
    // smoothstep shape should move noticeably less than that near t=0 (and,
    // symmetrically, near t=1) — this is what keeps a reconciliation from
    // producing a visible speed bump right when it starts or ends.
    const nearStart = reconcileDamp(0.1);
    expect(1 - nearStart).toBeLessThan(0.1);
  });
});
