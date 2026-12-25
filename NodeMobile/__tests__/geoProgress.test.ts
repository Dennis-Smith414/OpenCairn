import fs from "fs";
import path from "path";
import {
  projectOntoSegment,
  advanceTrackProgress,
  INITIAL_TRACK_PROGRESS_STATE,
  LL,
  TrackProgressState,
  remainingDistanceMeters,
} from "../src/utils/geoProgress";

describe("projectOntoSegment", () => {
  const a = { lat: 43.0, lng: -87.0 };
  const b = { lat: 43.0, lng: -87.002 }; // due west, same latitude

  test("point beside the middle projects to the middle (t≈0.5)", () => {
    // slightly north of the segment midpoint
    const p = { lat: 43.0005, lng: -87.001 };
    const { point, t } = projectOntoSegment(p, a, b);
    expect(t).toBeCloseTo(0.5, 3);
    expect(point.lng).toBeCloseTo(-87.001, 6);
    expect(point.lat).toBeCloseTo(43.0, 6);
  });

  test("point before a clamps to a (t=0)", () => {
    const p = { lat: 43.0, lng: -86.999 }; // east of a
    const { t, point } = projectOntoSegment(p, a, b);
    expect(t).toBe(0);
    expect(point.lng).toBeCloseTo(-87.0, 9);
  });

  test("point past b clamps to b (t=1)", () => {
    const p = { lat: 43.0, lng: -87.003 }; // west of b
    const { t, point } = projectOntoSegment(p, a, b);
    expect(t).toBe(1);
    expect(point.lng).toBeCloseTo(-87.002, 9);
  });

  test("zero-length segment returns a with t=0", () => {
    const { t, point } = projectOntoSegment({ lat: 43.1, lng: -87.1 }, a, a);
    expect(t).toBe(0);
    expect(point.lat).toBeCloseTo(43.0, 9);
    expect(point.lng).toBeCloseTo(-87.0, 9);
  });

  test("t maps linearly onto the interpolated point", () => {
    const p = { lat: 43.0, lng: -87.0005 }; // a quarter of the way toward b
    const { t, point } = projectOntoSegment(p, a, b);
    expect(t).toBeCloseTo(0.25, 3);
    expect(point.lng).toBeCloseTo(-87.0005, 6);
  });
});

describe("advanceTrackProgress", () => {
  // Real fixture: a 45-point LOOP trail (start/end ~1.7m apart) — this is the
  // exact shape that exposed the original bug (seeding onto the loop-closing
  // tail instead of the true start, permanently freezing progress). Loaded
  // via a plain regex over the raw GPX text; no GPX-parsing dependency needed
  // for a static fixture.
  const gpxPath = path.join(__dirname, "Downer_Woods.gpx");
  const gpxText = fs.readFileSync(gpxPath, "utf8");
  const TRAIL: LL[] = [...gpxText.matchAll(/lat="([\-0-9.]+)"\s+lon="([\-0-9.]+)"/g)].map((m) => ({
    lat: parseFloat(m[1]),
    lng: parseFloat(m[2]),
  }));

  function offset(p: LL, dLatM: number, dLngM: number): LL {
    const M_PER_DEG_LAT = 111_195;
    const mPerDegLng = M_PER_DEG_LAT * Math.cos((p.lat * Math.PI) / 180);
    return { lat: p.lat + dLatM / M_PER_DEG_LAT, lng: p.lng + dLngM / mPerDegLng };
  }

  function run(fixes: LL[], initial: TrackProgressState = INITIAL_TRACK_PROGRESS_STATE): TrackProgressState {
    let state = initial;
    for (const fix of fixes) state = advanceTrackProgress(fix, TRAIL, state);
    return state;
  }

  // A plain straight-line trail (no self-proximity anywhere), for testing
  // generic algorithm behavior (monotonic/no-rewind, jump corroboration)
  // independent of the real loop fixture's OWN topology — Downer Woods turns
  // out to pass close to itself at more than one point (not just start/end),
  // which is real and fine for the route but makes it a poor choice for
  // isolating "does backward-walking hold position" from "does this loop
  // trail's second near-self-intersection also need corroboration".
  const M_PER_DEG_LNG_43N = 111_195 * Math.cos((43.0 * Math.PI) / 180);
  const STRAIGHT: LL[] = Array.from({ length: 15 }, (_, i) => ({
    lat: 43.0,
    lng: -87.0 - i * (20 / M_PER_DEG_LNG_43N), // ~20m spacing due west
  }));

  test("sanity: the fixture is a loop (start and end are close together)", () => {
    expect(TRAIL.length).toBe(45);
    const startEndM =
      Math.hypot(
        (TRAIL[0].lat - TRAIL[44].lat) * 111_195,
        (TRAIL[0].lng - TRAIL[44].lng) * 111_195 * Math.cos((TRAIL[0].lat * Math.PI) / 180),
      );
    expect(startEndM).toBeLessThan(5);
  });

  test("a single fix does not commit a seed — it only stages one", () => {
    const state = advanceTrackProgress(TRAIL[0], TRAIL, INITIAL_TRACK_PROGRESS_STATE);
    expect(state.seeded).toBe(false);
    expect(state.pendingSeed).not.toBeNull();
  });

  test("two agreeing fixes commit the seed at the true start, not the loop-closing tail", () => {
    // Small offset — the loop-closing tail is only ~1.7m from the true start
    // here, so this must stay well inside that margin to unambiguously test
    // "two normal fixes at the start seed correctly", not re-probe the
    // ambiguity itself (that's what the "single fix near the loop closure"
    // test above is for).
    const state = run([TRAIL[0], offset(TRAIL[0], 0.5, -0.5)]);
    expect(state.seeded).toBe(true);
    expect(state.progress!.seedSeg).toBeLessThanOrEqual(2);
  });

  test("a single fix near the loop closure doesn't wrongly commit before the true start corroborates", () => {
    // First fix reads as ambiguous — right at the tail (this IS the scenario
    // that used to seed wrong on the very first fix, pre-fix).
    let state = advanceTrackProgress(TRAIL[44], TRAIL, INITIAL_TRACK_PROGRESS_STATE);
    expect(state.seeded).toBe(false); // staged, not committed
    // The very next fix is genuinely at the true start instead — since it
    // doesn't agree with the staged tail candidate, it does NOT commit onto
    // the tail; it re-stages toward the true start.
    state = advanceTrackProgress(TRAIL[0], TRAIL, state);
    expect(state.seeded).toBe(false);
    // Now a second fix near the true start agrees, and THAT commits correctly.
    state = advanceTrackProgress(offset(TRAIL[0], 1, 1), TRAIL, state);
    expect(state.seeded).toBe(true);
    expect(state.progress!.seedSeg).toBeLessThanOrEqual(2);
  });

  test("REGRESSION: even a fully-committed wrong seed (both agreeing fixes on the loop-closing tail) recovers and eventually shows grey once the user actually walks the trail forward", () => {
    // Worst case: GPS noise nudges BOTH of the first two fixes onto the
    // loop-closing tail instead of the true start — a genuine ambiguity
    // (they're ~1.7m apart), not a metric bug, so corroboration alone commits
    // the wrong seed here. This is the scenario stuck-seed recovery exists for.
    let state = run([TRAIL[44], offset(TRAIL[44], 1, -1)]);
    expect(state.seeded).toBe(true);
    expect(state.progress!.seedSeg).toBeGreaterThanOrEqual(42); // seeded onto the tail

    // The user now genuinely walks the trail forward from the true start —
    // real trackpoints 1, 2, 3, ... (repeated fixes per point to model a
    // real ~1s fix rate vs. walking pace, giving stuck-seed recovery time to
    // trigger within its tick budget).
    for (let i = 1; i <= 10 && !(state.progress && state.progress.seg > state.progress.seedSeg + 2); i++) {
      for (let rep = 0; rep < 3; rep++) {
        state = advanceTrackProgress(TRAIL[i], TRAIL, state);
      }
    }

    expect(state.seeded).toBe(true);
    expect(state.reseedCount).toBeGreaterThan(0); // confirms recovery actually fired
    expect(state.progress!.seg).toBeGreaterThan(state.progress!.seedSeg + 2); // grey now shows
    expect(state.progress!.seedSeg).toBeLessThanOrEqual(3); // reseeded onto the TRUE start
  });

  test("progress advances monotonically forward while walking the trail normally", () => {
    let state = run([TRAIL[0], offset(TRAIL[0], 1, 1)]); // clean seed at the start
    const segsSeen: number[] = [];
    for (let i = 1; i < 10; i++) {
      state = advanceTrackProgress(TRAIL[i], TRAIL, state);
      segsSeen.push(state.progress!.seg);
    }
    for (let i = 1; i < segsSeen.length; i++) {
      expect(segsSeen[i]).toBeGreaterThanOrEqual(segsSeen[i - 1]);
    }
    expect(segsSeen[segsSeen.length - 1]).toBeGreaterThan(0);
  });

  test("does not rewind: walking backward along the trail holds position instead", () => {
    let state = advanceTrackProgress(STRAIGHT[0], STRAIGHT, INITIAL_TRACK_PROGRESS_STATE);
    state = advanceTrackProgress(offset(STRAIGHT[0], 0.5, 0.5), STRAIGHT, state);
    for (let i = 1; i <= 5; i++) state = advanceTrackProgress(STRAIGHT[i], STRAIGHT, state);
    const segAtPeak = state.progress!.seg;
    expect(segAtPeak).toBeGreaterThan(0);
    // Now feed fixes walking back toward the start.
    for (let i = 4; i >= 1; i--) state = advanceTrackProgress(STRAIGHT[i], STRAIGHT, state);
    expect(state.progress!.seg).toBe(segAtPeak); // held, not rewound
  });

  test("a large forward jump needs a second, corroborating fix before it commits", () => {
    let state = advanceTrackProgress(STRAIGHT[0], STRAIGHT, INITIAL_TRACK_PROGRESS_STATE);
    state = advanceTrackProgress(offset(STRAIGHT[0], 0.5, 0.5), STRAIGHT, state);
    // Jump straight to a point far ahead in the window (bigger than
    // jumpConfirmSegs) — should stage, not commit, on the first sighting.
    state = advanceTrackProgress(STRAIGHT[10], STRAIGHT, state);
    expect(state.progress!.seg).toBeLessThan(5);
    expect(state.pendingJump).not.toBeNull();
    // A second fix near the same jumped-ahead spot corroborates it.
    state = advanceTrackProgress(offset(STRAIGHT[10], 0.5, 0.5), STRAIGHT, state);
    expect(state.progress!.seg).toBeGreaterThanOrEqual(8);
  });

  test("stuck-seed reseeding is capped — a user who never actually walks the trail stays frozen, not stuck reseeding forever", () => {
    // Seed wrong (both fixes on the tail) and then keep feeding fixes at that
    // SAME wrong spot forever — nothing ever corroborates a real walk away
    // from it, so this must NOT resolve, and reseeding must stop.
    let state = run([TRAIL[44], offset(TRAIL[44], 1, -1)]);
    for (let i = 0; i < 60; i++) {
      state = advanceTrackProgress(offset(TRAIL[44], 2, 2), TRAIL, state);
    }
    expect(state.reseedCount).toBeLessThanOrEqual(2);
    expect(state.progress!.seg).toBe(state.progress!.seedSeg); // still no grey — correctly so
  });

  test("too far from the route entirely: no progress, no crash", () => {
    const farAway: LL = { lat: TRAIL[0].lat + 1, lng: TRAIL[0].lng + 1 }; // ~100km away
    const state = run([farAway, farAway, farAway]);
    expect(state.seeded).toBe(false);
    expect(state.progress).toBeNull();
  });
});

describe("remainingDistanceMeters", () => {
  // Two simple straight, due-west tracks, 5 points each, ~20m spacing —
  // total length of each is exactly 4 segments (80m), easy to reason about.
  const M_PER_DEG_LAT = 111_195;
  const M_PER_DEG_LNG = M_PER_DEG_LAT * Math.cos((43.0 * Math.PI) / 180);
  const SEG_M = 20;
  function straightTrack(id: string, startLng: number): { id: string; coords: [number, number][][] } {
    // Wrapped as ONE segment (coords: Tuple[][], not Tuple[]) to match how
    // this codebase actually distinguishes the two — Array.isArray(coords[0])
    // is true either way a LatLng tuple is itself an array, so a genuinely
    // flat Tuple[] and a single-segment Tuple[][] are indistinguishable by
    // that check; real tracks are always represented pre-wrapped as segments.
    return {
      id,
      coords: [
        Array.from({ length: 5 }, (_, i) => [
          43.0,
          startLng - i * (SEG_M / M_PER_DEG_LNG),
        ]) as [number, number][],
      ],
    };
  }
  const trackA = straightTrack("a", -87.0);
  const trackB = straightTrack("b", -86.0);
  const ptsA = trackA.coords[0]; // flat points, for building progressMap fixtures

  test("no progress on any track: full length of every track counts as remaining", () => {
    const total = remainingDistanceMeters([trackA, trackB], {});
    expect(total).toBeCloseTo(SEG_M * 4 * 2, 0); // 4 segments each, 2 tracks
  });

  test("progress partway through a track: only the remainder counts", () => {
    // Sitting exactly at trackA's vertex 2 (of 4 segments) — 2 segments left.
    const progressMap = { a: { seg: 2, point: ptsA[2] } };
    const total = remainingDistanceMeters([trackA], progressMap);
    expect(total).toBeCloseTo(SEG_M * 2, 0);
  });

  test("progress partway between vertices (not exactly on one): distance from the exact point", () => {
    // Halfway along segment 1 (between vertex 1 and vertex 2).
    const halfway: [number, number] = [43.0, (ptsA[1][1] + ptsA[2][1]) / 2];
    const progressMap = { a: { seg: 1, point: halfway } };
    const total = remainingDistanceMeters([trackA], progressMap);
    // Half of segment 1 remaining, plus segments 2 and 3 in full.
    expect(total).toBeCloseTo(SEG_M * 0.5 + SEG_M * 2, 0);
  });

  test("progress on an earlier track: later tracks with no progress entry count in full", () => {
    const progressMap = { a: { seg: 2, point: ptsA[2] } }; // 2 segs left on A
    const total = remainingDistanceMeters([trackA, trackB], progressMap);
    expect(total).toBeCloseTo(SEG_M * 2 + SEG_M * 4, 0); // A's remainder + all of B
  });

  test("progress at the very last vertex: nothing remaining on that track", () => {
    const progressMap = { a: { seg: 4, point: ptsA[4] } };
    const total = remainingDistanceMeters([trackA], progressMap);
    expect(total).toBeCloseTo(0, 0);
  });

  test("a track with fewer than two points is skipped, not thrown on", () => {
    // One segment containing a single point — flattens to length 1.
    const degenerate = { id: "d", coords: [[[43.0, -87.0]]] as [number, number][][] };
    const total = remainingDistanceMeters([degenerate, trackA], {});
    expect(total).toBeCloseTo(SEG_M * 4, 0);
  });

  test("no tracks at all: zero", () => {
    expect(remainingDistanceMeters([], {})).toBe(0);
  });
});
