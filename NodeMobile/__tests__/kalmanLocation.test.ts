import {
  predict1d,
  update1d,
  clamp,
  toLocalMeters,
  fromLocalMeters,
  Axis1D,
  createKalmanEstimator,
} from "../src/utils/kalmanLocation";
import { approxDistanceMeters } from "../src/utils/locationSmoothing";

const origin: Axis1D = { pos: 0, vel: 0, varPos: 25, varVel: 100, covPosVel: 0 };

type Point = { lat: number; lng: number };
const dist = (a: Point, b: Point) => approxDistanceMeters(a.lat - b.lat, a.lng - b.lng, a.lat);

describe("clamp", () => {
  test("clamps below min and above max", () => {
    expect(clamp(-5, 3, 100)).toBe(3);
    expect(clamp(500, 3, 100)).toBe(100);
    expect(clamp(50, 3, 100)).toBe(50);
  });
});

describe("predict1d", () => {
  test("pure predict with constant velocity advances exactly x + v*dt", () => {
    const a: Axis1D = { pos: 10, vel: 2, varPos: 1, varVel: 1, covPosVel: 0 };
    const p = predict1d(a, 3);
    expect(p.pos).toBeCloseTo(10 + 2 * 3, 12);
    expect(p.vel).toBe(2); // velocity itself is unchanged by CV predict
  });

  test("dt = 0 is a no-op on position and variances", () => {
    const p = predict1d(origin, 0);
    expect(p.pos).toBe(origin.pos);
    expect(p.varPos).toBe(origin.varPos);
    expect(p.covPosVel).toBe(origin.covPosVel);
    expect(p.varVel).toBe(origin.varVel);
  });

  test("uncertainty only grows (process noise is strictly additive)", () => {
    const p = predict1d(origin, 1);
    expect(p.varPos).toBeGreaterThan(origin.varPos);
    expect(p.varVel).toBeGreaterThanOrEqual(origin.varVel);
  });

  test("covariance stays symmetric/PSD (varPos*varVel >= covPosVel^2)", () => {
    let a = origin;
    for (let i = 0; i < 5; i++) {
      a = predict1d(a, 1.7);
      expect(a.varPos * a.varVel).toBeGreaterThanOrEqual(a.covPosVel * a.covPosVel - 1e-9);
    }
  });
});

describe("update1d", () => {
  test("measurementVar -> 0 snaps position fully to the measurement", () => {
    const predicted = predict1d(origin, 1);
    const u = update1d(predicted, 42, 1e-9);
    expect(u.pos).toBeCloseTo(42, 3);
    expect(u.varPos).toBeCloseTo(0, 3);
  });

  test("measurementVar -> infinity leaves the prediction essentially unchanged", () => {
    const predicted = predict1d(origin, 1);
    const u = update1d(predicted, 999, 1e12);
    expect(u.pos).toBeCloseTo(predicted.pos, 3);
    expect(u.varPos).toBeCloseTo(predicted.varPos, 3);
  });

  test("update never increases position variance", () => {
    const predicted = predict1d(origin, 1);
    const u = update1d(predicted, 5, 25);
    expect(u.varPos).toBeLessThanOrEqual(predicted.varPos);
  });

  test("covariance stays symmetric/PSD across repeated predict/update cycles", () => {
    let a = origin;
    for (let i = 0; i < 10; i++) {
      a = predict1d(a, 1);
      a = update1d(a, i, 25);
      expect(a.varPos * a.varVel).toBeGreaterThanOrEqual(a.covPosVel * a.covPosVel - 1e-9);
      expect(a.varPos).toBeGreaterThanOrEqual(0);
      expect(a.varVel).toBeGreaterThanOrEqual(0);
    }
  });
});

describe("local-meter projection round-trip", () => {
  test("toLocalMeters/fromLocalMeters is a round trip near the reference point", () => {
    const refLat = 43.0731;
    const refLng = -89.4012;
    const lat = 43.0745;
    const lng = -89.398;
    const { x, y } = toLocalMeters(lat, lng, refLat, refLng);
    const back = fromLocalMeters(x, y, refLat, refLng);
    expect(back.lat).toBeCloseTo(lat, 9);
    expect(back.lng).toBeCloseTo(lng, 9);
  });

  test("the reference point itself projects to the origin", () => {
    const { x, y } = toLocalMeters(43.0, -89.0, 43.0, -89.0);
    expect(x).toBeCloseTo(0, 9);
    expect(y).toBeCloseTo(0, 9);
  });
});

describe("createKalmanEstimator — first fix", () => {
  test("first fix passes the raw coordinates straight through", () => {
    const est = createKalmanEstimator();
    const r = est.onFix(43.0, -89.0, 90, 8, 1000);
    expect(r.lat).toBe(43.0);
    expect(r.lng).toBe(-89.0);
    expect(r.heading).toBe(90);
  });

  test("reset() clears state so the next fix is treated as a first fix again", () => {
    const est = createKalmanEstimator();
    est.onFix(43.0, -89.0, 90, 8, 1000);
    est.onFix(43.001, -89.001, 90, 8, 2000);
    est.reset();
    const r = est.onFix(50.0, 10.0, 0, 8, 3000);
    expect(r.lat).toBe(50.0);
    expect(r.lng).toBe(10.0);
  });
});

describe("createKalmanEstimator — convergence", () => {
  test("a stationary receiver converges on the true point", () => {
    const est = createKalmanEstimator();
    const truth: Point = { lat: 43.08, lng: -87.88 };
    let r!: { lat: number; lng: number };
    for (let i = 0; i < 30; i++) {
      // deterministic +-4 m alternating jitter
      const jitter = (i % 2 ? 1 : -1) * 4 * 9e-6;
      r = est.onFix(truth.lat + jitter, truth.lng, null, 5, 1000 + i * 1000);
    }
    expect(dist(r, truth)).toBeLessThan(3);
  });
});

describe("createKalmanEstimator — outlier rejection", () => {
  test("a single outlier does not drag the anchor its full distance", () => {
    const est = createKalmanEstimator();
    const truth: Point = { lat: 43.08, lng: -87.88 };
    for (let i = 0; i < 10; i++) est.onFix(truth.lat, truth.lng, null, 5, 1000 + i * 1000);
    const outlier: Point = { lat: truth.lat + 100 * 9e-6, lng: truth.lng }; // 100 m off
    const r = est.onFix(outlier.lat, outlier.lng, null, 5, 11000);
    expect(dist(r, truth)).toBeLessThan(dist(outlier, truth));
  });
});

describe("createKalmanEstimator — onFix never re-adds a forward-projection step", () => {
  test("a subsequent fix's returned position matches predict1d/update1d/fromLocalMeters exactly", () => {
    const est = createKalmanEstimator();
    est.onFix(43.0, -89.0, 90, 8, 1000); // first fix: seeds refLat/refLng at (43.0,-89.0)

    const lat = 43.0001;
    const lng = -89.0001;
    const accuracy = 10;
    const ts = 2000;
    const dt = (ts - 1000) / 1000;
    const measurementVar = clamp(accuracy, 3, 100) ** 2;

    // Replicate the filter's own math independently, starting from the
    // exact same first-fix initial state createKalmanEstimator uses.
    const initial: Axis1D = { pos: 0, vel: 0, varPos: clamp(8, 3, 100) ** 2, varVel: 4, covPosVel: 0 };
    const meas = toLocalMeters(lat, lng, 43.0, -89.0);
    const expectedX = update1d(predict1d(initial, dt), meas.x, measurementVar);
    const expectedY = update1d(predict1d(initial, dt), meas.y, measurementVar);
    const expected = fromLocalMeters(expectedX.pos, expectedY.pos, 43.0, -89.0);

    const r = est.onFix(lat, lng, 90, accuracy, ts);
    expect(r.lat).toBeCloseTo(expected.lat, 12);
    expect(r.lng).toBeCloseTo(expected.lng, 12);
  });
});
