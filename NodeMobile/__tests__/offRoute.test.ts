import {
  ON_ROUTE_COLOR,
  OFF_ROUTE_COLOR,
  bindToRouteFactor,
  createRouteBindTracker,
  distanceToPolylineMeters,
  distanceToSegmentsMeters,
  nearestPointOnSegments,
  offRouteColor,
  offRouteFactor,
} from "../src/utils/offRoute";

// A straight east-west line at 43°N. ~1e-5° of latitude is ~1.11 m, so offsets
// are easy to state in metres by perturbing latitude.
const LINE: [number, number][] = [
  [43.0, -87.0],
  [43.0, -86.99],
];
const M_PER_DEG_LAT = 111_195;

describe("distanceToPolylineMeters", () => {
  test("zero on the line", () => {
    expect(distanceToPolylineMeters({ lat: 43.0, lng: -86.995 }, LINE)).toBeCloseTo(0, 1);
  });

  test("perpendicular offset from the middle of a segment, not to a vertex", () => {
    // Halfway along the segment and 20 m north. The nearest VERTEX is ~400 m
    // away; the nearest point on the SEGMENT is 20 m away. Vertex-only distance
    // would colour the dot amber while walking straight down the trail.
    const p = { lat: 43.0 + 20 / M_PER_DEG_LAT, lng: -86.995 };
    expect(distanceToPolylineMeters(p, LINE)).toBeCloseTo(20, 0);
  });

  test("beyond an endpoint clamps to that endpoint", () => {
    const p = { lat: 43.0, lng: -87.001 }; // ~81 m west of the start
    const d = distanceToPolylineMeters(p, LINE);
    expect(d).toBeGreaterThan(70);
    expect(d).toBeLessThan(95);
  });

  test("a polyline with fewer than two points has no segments", () => {
    expect(distanceToPolylineMeters({ lat: 43, lng: -87 }, [])).toBe(Infinity);
    expect(distanceToPolylineMeters({ lat: 43, lng: -87 }, [[43, -87]])).toBe(Infinity);
  });
});

describe("distanceToSegmentsMeters", () => {
  test("takes the closest of several segments", () => {
    const far: [number, number][] = [
      [43.01, -87.0],
      [43.01, -86.99],
    ];
    const p = { lat: 43.0 + 15 / M_PER_DEG_LAT, lng: -86.995 };
    expect(distanceToSegmentsMeters(p, [far, LINE])).toBeCloseTo(15, 0);
  });

  test("does not bridge disjoint segments", () => {
    // Two segments a long way apart. A point midway between them must NOT read
    // as near-zero, which is what concatenating them into one polyline would do.
    const west: [number, number][] = [
      [43.0, -87.01],
      [43.0, -87.0],
    ];
    const east: [number, number][] = [
      [43.0, -86.9],
      [43.0, -86.89],
    ];
    const midway = { lat: 43.0, lng: -86.95 };
    expect(distanceToSegmentsMeters(midway, [west, east])).toBeGreaterThan(3000);
  });

  test("no segments at all — nothing loaded", () => {
    expect(distanceToSegmentsMeters({ lat: 43, lng: -87 }, [])).toBe(Infinity);
  });
});

describe("nearestPointOnSegments / distanceToSegmentsMeters consistency", () => {
  // MapLibreMap.tsx merged two separate per-fix scans (the off-route colour's
  // distanceToSegmentsMeters and the route-bind snap's nearestPointOnSegments)
  // into one, since nearestPointOnSegments already computes the distance the
  // other one recomputes separately. These lock in that the merge is a true
  // no-op for offRouteFactor's output — same distance, same colour factor.
  const far: [number, number][] = [
    [43.01, -87.0],
    [43.01, -86.99],
  ];

  test("nearestPointOnSegments' distance matches distanceToSegmentsMeters, across several points/accuracies", () => {
    const points = [
      { lat: 43.0, lng: -86.995 }, // on the line
      { lat: 43.0 + 20 / M_PER_DEG_LAT, lng: -86.995 }, // 20m off
      { lat: 43.0 + 15 / M_PER_DEG_LAT, lng: -86.995 }, // 15m off, closer segment present
      { lat: 43.0, lng: -87.001 }, // beyond an endpoint
    ];
    for (const p of points) {
      const viaDistance = distanceToSegmentsMeters(p, [far, LINE]);
      const viaNearest = nearestPointOnSegments(p, [far, LINE])!.distanceM;
      expect(viaNearest).toBeCloseTo(viaDistance, 6);
      for (const acc of [5, 15, 40]) {
        expect(offRouteFactor(viaNearest, acc)).toBeCloseTo(offRouteFactor(viaDistance, acc), 9);
      }
    }
  });
});

describe("nearestPointOnSegments", () => {
  test("projects onto the segment, not the nearest vertex", () => {
    const p = { lat: 43.0 + 20 / M_PER_DEG_LAT, lng: -86.995 };
    const nearest = nearestPointOnSegments(p, [LINE]);
    expect(nearest).not.toBeNull();
    expect(nearest!.distanceM).toBeCloseTo(20, 0);
    expect(nearest!.point.lat).toBeCloseTo(43.0, 4);
    expect(nearest!.point.lng).toBeCloseTo(-86.995, 4);
  });

  test("picks the closest of several disjoint segments, keeps its own point", () => {
    const far: [number, number][] = [
      [43.01, -87.0],
      [43.01, -86.99],
    ];
    const p = { lat: 43.0 + 15 / M_PER_DEG_LAT, lng: -86.995 };
    const nearest = nearestPointOnSegments(p, [far, LINE]);
    expect(nearest!.distanceM).toBeCloseTo(15, 0);
    expect(nearest!.point.lat).toBeCloseTo(43.0, 4); // on LINE, not `far`
  });

  test("no segments at all returns null", () => {
    expect(nearestPointOnSegments({ lat: 43, lng: -87 }, [])).toBeNull();
  });

  test("segments with fewer than two points are skipped, not thrown on", () => {
    const degenerate: [number, number][] = [[43.0, -87.0]];
    const nearest = nearestPointOnSegments({ lat: 43.0, lng: -86.995 }, [degenerate, LINE]);
    expect(nearest).not.toBeNull();
    expect(nearest!.distanceM).toBeCloseTo(0, 1);
  });
});

describe("offRouteFactor — accuracy-scaled gradient", () => {
  test("on the line is always fully normal, at any accuracy", () => {
    expect(offRouteFactor(0, 5)).toBe(0);
    expect(offRouteFactor(0, 40)).toBe(0);
    expect(offRouteFactor(0, null)).toBe(0);
  });

  // POLICY (changed deliberately): "on the trail" now means within ~25 yards
  // (23 m), matching the dot's binding radius — see NEAR_FLOOR_M. Previously a
  // 30 m offset with a tight fix was most of the way to amber; it is now barely
  // into the ramp, because the dot is drawn on the line at that distance and the
  // colour must not contradict it.
  test("a 30 m offset is only just entering the ramp with a tight fix", () => {
    const f = offRouteFactor(30, 5);
    expect(f).toBeGreaterThan(0); // past 23 m, so no longer 'definitely on trail'
    expect(f).toBeLessThan(0.3); // but nowhere near amber
  });

  test("a clearly-off-trail offset still reads as off-route with a tight fix", () => {
    // Well beyond the 25-yard "this is just GPS error" allowance.
    expect(offRouteFactor(60, 5)).toBeGreaterThan(0.9);
  });

  test("nothing inside the 25-yard allowance is flagged at all", () => {
    for (const acc of [3, 5, 15, 30]) {
      expect(offRouteFactor(22, acc)).toBe(0);
    }
  });

  test("the same 30 m offset is explained away by a poor fix", () => {
    // ±40 m under canopy: 30 m is inside the uncertainty, so no amber at all.
    expect(offRouteFactor(30, 40)).toBe(0);
  });

  test("monotonic in distance", () => {
    const acc = 8;
    const samples = [0, 10, 20, 30, 40, 60, 100].map((d) => offRouteFactor(d, acc));
    for (let i = 1; i < samples.length; i++) {
      expect(samples[i]).toBeGreaterThanOrEqual(samples[i - 1]);
    }
  });

  test("worse accuracy never increases the factor at a fixed distance", () => {
    const d = 45;
    const samples = [3, 10, 20, 40, 80].map((a) => offRouteFactor(d, a));
    for (let i = 1; i < samples.length; i++) {
      expect(samples[i]).toBeLessThanOrEqual(samples[i - 1]);
    }
  });

  test("eases rather than flipping — no single step carries most of the ramp", () => {
    // Sampled every metre across the whole ramp for a ±5 m fix, the largest
    // single-metre jump must stay small. A binary threshold would show a 1.0 step.
    const acc = 5;
    let maxStep = 0;
    let prev = offRouteFactor(0, acc);
    for (let d = 1; d <= 60; d++) {
      const cur = offRouteFactor(d, acc);
      maxStep = Math.max(maxStep, cur - prev);
      prev = cur;
    }
    expect(maxStep).toBeLessThan(0.1);
  });

  test("clamped to [0,1] and saturates far out", () => {
    expect(offRouteFactor(5000, 5)).toBe(1);
    expect(offRouteFactor(5000, 200)).toBe(1);
  });

  test("a non-finite distance (nothing loaded) is not off-route", () => {
    expect(offRouteFactor(Infinity, 5)).toBe(0);
    expect(offRouteFactor(NaN, 5)).toBe(0);
  });

  test("missing or nonsense accuracy falls back, not to hair-trigger", () => {
    // Unknown accuracy must not behave like a perfect fix.
    expect(offRouteFactor(14, null)).toBe(0);
    expect(offRouteFactor(14, undefined)).toBe(0);
    expect(offRouteFactor(14, -1)).toBe(0);
    expect(offRouteFactor(14, NaN)).toBe(0);
  });
});

describe("bindToRouteFactor — regression: must be much tighter than offRouteFactor", () => {
  // The bug: reusing offRouteFactor's lenient, accuracy-scaled ramp to decide
  // whether to visually BIND the dot's position to the line bound it onto the
  // trail even tens of meters off — offRouteFactor exists to avoid a false
  // amber warning under poor accuracy, which is the opposite bias binding
  // needs. These lock in that bindToRouteFactor stays tight regardless.

  test("on the line is always fully bound, at any accuracy", () => {
    expect(bindToRouteFactor(0, 5)).toBe(0);
    expect(bindToRouteFactor(0, 40)).toBe(0);
  });

  // POLICY (changed deliberately): the dot stays bound out to ~25 yards (23 m),
  // because at that distance on a real trail the offset is GPS error and a dot
  // wandering off the line reads as broken. What must NOT change is that binding
  // still fades, and still fades faster than the colour goes amber — the test
  // below this one locks that in and is the actual safety property.
  test("stays bound within the 25-yard allowance, at any accuracy", () => {
    for (const acc of [3, 5, 15, 30, 40]) {
      expect(bindToRouteFactor(22, acc)).toBe(0); // 0 = fully bound
    }
  });

  test("has fully released well before the colour reaches amber", () => {
    const acc = 15;
    // By 45 m the dot is no longer glued to the line...
    expect(bindToRouteFactor(45, acc)).toBeGreaterThan(0.9);
    // ...while the colour is still only part-way to amber, so the user sees the
    // dot leave the trail BEFORE the map has finished warning them, never after.
    expect(offRouteFactor(45, acc)).toBeLessThan(0.9);
  });

  test("never binds more than off-route factor would flag amber, at any distance/accuracy", () => {
    for (const acc of [5, 10, 15, 25, 40, 80]) {
      for (const d of [0, 5, 10, 15, 20, 30, 50, 80, 120]) {
        // 1 - bindFactor is the bind STRENGTH; it must never exceed
        // 1 - offRouteFactor (the colour's "still fully on-route" strength).
        expect(1 - bindToRouteFactor(d, acc)).toBeLessThanOrEqual(1 - offRouteFactor(d, acc) + 1e-9);
      }
    }
  });

  test("monotonic in distance", () => {
    const acc = 10;
    const samples = [0, 3, 6, 9, 12, 20, 40].map((d) => bindToRouteFactor(d, acc));
    for (let i = 1; i < samples.length; i++) {
      expect(samples[i]).toBeGreaterThanOrEqual(samples[i - 1]);
    }
  });

  test("fully released (blend = 0) well within off-route-color territory", () => {
    // 70 m off with a poor 40 m fix: offRouteFactor's ramp (near=40, far=120)
    // is still well short of amber here, but bind must already be fully
    // released (bind's far bound at acc=40 is 60m).
    expect(bindToRouteFactor(70, 40)).toBeGreaterThan(0.95);
  });

  test("clamped to [0,1]", () => {
    expect(bindToRouteFactor(-5, 10)).toBe(0);
    expect(bindToRouteFactor(10000, 10)).toBe(1);
  });

  test("a non-finite distance is not bound", () => {
    expect(bindToRouteFactor(Infinity, 10)).toBe(0);
    expect(bindToRouteFactor(NaN, 10)).toBe(0);
  });
});

describe("createRouteBindTracker — regression: a single noisy fix must not flip the blend", () => {
  test("a single fix that reads just past the edge only nudges the blend, not snaps it", () => {
    const tracker = createRouteBindTracker();
    // Settle fully bound (many on-line fixes).
    for (let i = 0; i < 10; i++) tracker.update(0, 10);
    const bound = tracker.update(0, 10);
    expect(bound).toBeGreaterThan(0.95);
    // One noisy fix reading as fully off-route (would be blend=0 unsmoothed).
    const afterNoise = tracker.update(200, 10);
    expect(afterNoise).toBeGreaterThan(0.35); // damped, not snapped to 0
    expect(afterNoise).toBeLessThan(bound); // but it did move toward release
  });

  test("sustained off-route fixes do eventually fully release", () => {
    const tracker = createRouteBindTracker();
    for (let i = 0; i < 10; i++) tracker.update(0, 10);
    let blend = 1;
    for (let i = 0; i < 20; i++) blend = tracker.update(200, 10);
    expect(blend).toBeLessThan(0.05);
  });

  test("sustained on-route fixes reach a near-full bind", () => {
    const tracker = createRouteBindTracker();
    let blend = 0;
    for (let i = 0; i < 20; i++) blend = tracker.update(0, 10);
    expect(blend).toBeGreaterThan(0.95);
  });

  test("reset() returns to unbound", () => {
    const tracker = createRouteBindTracker();
    for (let i = 0; i < 10; i++) tracker.update(0, 10);
    tracker.reset();
    // Right after reset, one on-route fix should only partially bind, not snap to 1.
    const blend = tracker.update(0, 10);
    expect(blend).toBeGreaterThan(0);
    expect(blend).toBeLessThan(0.6);
  });
});

describe("offRouteColor", () => {
  test("endpoints are the declared colours", () => {
    expect(offRouteColor(0).toLowerCase()).toBe(ON_ROUTE_COLOR.toLowerCase());
    expect(offRouteColor(1).toLowerCase()).toBe(OFF_ROUTE_COLOR.toLowerCase());
  });

  test("clamps out-of-range factors", () => {
    expect(offRouteColor(-5).toLowerCase()).toBe(ON_ROUTE_COLOR.toLowerCase());
    expect(offRouteColor(9).toLowerCase()).toBe(OFF_ROUTE_COLOR.toLowerCase());
  });

  test("intermediate factors are distinct in-between colours", () => {
    const mid = offRouteColor(0.5);
    expect(mid).toMatch(/^#[0-9a-f]{6}$/);
    expect(mid.toLowerCase()).not.toBe(ON_ROUTE_COLOR.toLowerCase());
    expect(mid.toLowerCase()).not.toBe(OFF_ROUTE_COLOR.toLowerCase());
  });

  test("red channel rises monotonically toward the off-route colour", () => {
    const red = (hex: string) => parseInt(hex.slice(1, 3), 16);
    const steps = [0, 0.25, 0.5, 0.75, 1].map((t) => red(offRouteColor(t)));
    for (let i = 1; i < steps.length; i++) {
      expect(steps[i]).toBeGreaterThan(steps[i - 1]);
    }
  });
});
