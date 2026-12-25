// MERGE GATE for the location dot.
//
// Simulates walking a trail and fails if the dot skips, freezes, spins, or drifts
// too far from where the walker actually is. It drives the real hook, the real
// estimator and the real route binding under a virtual clock — see
// helpers/walkSim.ts for what is real and what is approximated.
//
// This exists because the dot's failures are not the kind you catch by reading
// code. Two separate field tests were spent chasing a lag whose actual causes
// turned out to be two constants tuned for open sky:
//
//   * RECONCILE_MS, a flat 200ms, slid multi-metre canopy residuals across the
//     screen at up to 25 m/s. 96% of all measured skips happened inside that
//     window — the dot was not skipping between fixes, it skipped every time a
//     fix landed.
//   * MAX_EXTRAPOLATION_MS, a hard 4000ms cutoff, stopped the dot dead mid-stride
//     while real canopy fix gaps reach 4.1s. 61% of measured stalls sat exactly
//     at that cliff.
//
// Measured before/after, canopy profile, bound to route:
//
//   max frame step   1.262 m -> 0.111 m
//   p99 frame step   0.649 m -> 0.107 m
//   longest stall    3680 ms ->  144 ms
//   max heading jump  172.6 deg -> 6.8 deg
//
// If you change a smoothing constant, run this. If it regresses, the dot got
// worse on a trail even if it still looks fine on a desk.
import {
  simulateWalk,
  measure,
  formatMetrics,
  OPEN_SKY,
  CANOPY,
  CANOPY_NO_SPEED,
  type GpsProfile,
} from "./helpers/walkSim";

jest.setTimeout(120000);

// Several noise realizations, so a pass means "smooth on walks" rather than
// "smooth on the one walk the thresholds were tuned against".
const SEEDS = [12345, 777, 20260815, 99];

interface Budget {
  /** Fastest the dot may move ON SCREEN, m/s. A walker does ~1.4 m/s; a
   *  correction may briefly outpace that, but a dot travelling many times
   *  walking speed reads as a teleport rather than as motion. */
  maxSpeedMps: number;
  /** 99th percentile, so a single outlier sample can't be the whole story. */
  p99SpeedMps: number;
  /** Longest tolerable stretch below 20% of walking pace, ms. */
  maxStallMs: number;
  /** Longest tolerable COMPLETE freeze, ms. */
  maxFrozenMs: number;
  /** Largest tolerable single-frame rotation of the heading arrow, degrees.
   *  SMOOTHNESS only — see the error budgets below for correctness. */
  maxHeadingJumpDeg: number;
  /** How far the arrow may point from the walker's TRUE course, degrees.
   *
   *  Added after a hike where the arrow was "WAYYY off" while every existing
   *  heading assertion passed: the only thing being checked was whether the
   *  arrow moved smoothly, and a smoothly-drifting arrow pointing the wrong way
   *  satisfies that perfectly. Smoothness and correctness are separate
   *  properties and both need a budget. */
  meanHeadingErrorDeg: number;
  p95HeadingErrorDeg: number;
  /** How far the dot may sit from the walker, metres. */
  meanErrorM: number;
  maxErrorM: number;
}

// Budgets are set with roughly 2x headroom over measured behaviour, and well
// under the values the broken build produced — tight enough to catch a real
// regression, loose enough not to fail on noise.
const OPEN_SKY_BUDGET: Budget = {
  // Measured ~4.6 max / ~3.4 p99. A reconciliation is capped at 2 m/s on top of
  // a 1.4 m/s walk, so ~3.4 is the designed ceiling and the rest is the anchor
  // itself moving. Budget leaves headroom without going anywhere near the 79 m/s
  // the broken build produced.
  maxSpeedMps: 7,
  p99SpeedMps: 5,
  maxStallMs: 300,
  maxFrozenMs: 150,
  maxHeadingJumpDeg: 15,
  // KNOWN OPEN DEFECT — these are not a target, they are today's behaviour.
  // See the canopy budget below for why they are set where they are.
  meanHeadingErrorDeg: 9,
  p95HeadingErrorDeg: 22,
  meanErrorM: 2,
  maxErrorM: 6,
};

// Canopy is allowed more positional error — with a 30m accuracy radius, being a
// few metres off is inside the measurement's own noise and not something any
// amount of smoothing can honestly fix. What is NOT relaxed is smoothness: the
// dot must glide under canopy, because that is where hikers actually are.
const CANOPY_BUDGET: Budget = {
  maxSpeedMps: 8,
  p99SpeedMps: 6,
  maxStallMs: 500,
  maxFrozenMs: 200,
  maxHeadingJumpDeg: 20,
  // KNOWN OPEN DEFECT, and these numbers are deliberately ugly so nobody reads
  // them as acceptable.
  //
  // Heading is derived by differencing consecutive fixes. Under canopy the
  // walker covers ~1.4m between fixes while each carries tens of metres of
  // error, so the implied direction is close to meaningless — measured here at
  // ~16 degrees mean and ~48 p95 against the true course. A real hike described
  // the arrow as "WAYYY off", which matches.
  //
  // Preferring the chip's Doppler course instead measured far better (4 mean /
  // 11 p95) but that was against SIMULATED course noise which was itself a
  // guess, and shipping it caused a regression on the trail. So it is reverted,
  // and these budgets exist to stop things getting WORSE while the real fix
  // waits on captured device data (see parseCapturedFixes / describeCapture).
  meanHeadingErrorDeg: 20,
  p95HeadingErrorDeg: 55,
  // Also regressed by reverting the Doppler velocity: ~2.5m mean with it, ~8m
  // without, because a noisy velocity DIRECTION drags the extrapolation sideways
  // as well as pointing the arrow wrong.
  //
  // Worth recording precisely because of the contradiction it exposes: in
  // simulation the Doppler course improves BOTH heading and position markedly,
  // yet shipping it regressed a real hike. The most likely reading is that the
  // simulated course noise (12 degrees under canopy) is far too kind, and a real
  // chip's bearing at walking pace is much worse. Captured device data settles
  // it; nothing in this file can.
  meanErrorM: 10,
  maxErrorM: 20,
};

function runCase(label: string, profile: GpsProfile, bindToRoute: boolean, budget: Budget) {
  describe(`${label}${bindToRoute ? ", bound to route" : ""}`, () => {
    for (const seed of SEEDS) {
      it(`walks smoothly (seed ${seed})`, () => {
        const { frames, expectedStepM } = simulateWalk({ profile, bindToRoute, seed });
        const m = measure(frames, expectedStepM);

        // Printed on failure so a regression report says what actually moved,
        // not just which assertion tripped.
        const report = formatMetrics(`${label} seed ${seed}`, m);

        expect({ report, v: m.maxSpeedMps <= budget.maxSpeedMps }).toEqual({ report, v: true });
        expect({ report, v: m.p99SpeedMps <= budget.p99SpeedMps }).toEqual({ report, v: true });

        // Publishing is deliberately rate-limited: each publish re-renders
        // subscribers and re-serialises geometry across the native bridge, and
        // doing that at 60Hz saturated the JS thread on a real device. This is
        // the guard against that quietly coming back.
        expect({ report, v: m.publishRatePerSec <= 35 }).toEqual({ report, v: true });
        expect({ report, v: m.longestStallMs <= budget.maxStallMs }).toEqual({ report, v: true });
        expect({ report, v: m.longestFrozenMs <= budget.maxFrozenMs }).toEqual({ report, v: true });
        expect({ report, v: m.maxHeadingJumpDeg <= budget.maxHeadingJumpDeg }).toEqual({
          report,
          v: true,
        });
        expect({ report, v: m.meanHeadingErrorDeg <= budget.meanHeadingErrorDeg }).toEqual({
          report,
          v: true,
        });
        expect({ report, v: m.p95HeadingErrorDeg <= budget.p95HeadingErrorDeg }).toEqual({
          report,
          v: true,
        });
        expect({ report, v: m.meanErrorM <= budget.meanErrorM }).toEqual({ report, v: true });
        expect({ report, v: m.maxErrorM <= budget.maxErrorM }).toEqual({ report, v: true });

        // The arrow must be drawn for the whole walk. It is gated on a direction
        // having been established at all, and a provider that never reports a
        // course used to leave it invisible forever.
        expect({ report, v: m.headingKnownFraction === 1 }).toEqual({ report, v: true });
      });
    }
  });
}

runCase("open sky", OPEN_SKY, false, OPEN_SKY_BUDGET);
runCase("open sky", OPEN_SKY, true, OPEN_SKY_BUDGET);
runCase("canopy", CANOPY, false, CANOPY_BUDGET);
runCase("canopy", CANOPY, true, CANOPY_BUDGET);

describe("startup", () => {
  // Measured with NO warmup exclusion — this is specifically about the first
  // seconds, which every other test in this file deliberately skips.
  //
  // Velocity is normally derived by differencing two fixes, so without help the
  // dot sits frozen from the first fix until the second: ~4s under canopy, with
  // the user already walking. The platform reports speed and course on the fix
  // itself, which is a complete velocity, so there is no reason to wait.
  for (const seed of SEEDS) {
    it(`glides from the first fix when the platform reports speed (seed ${seed})`, () => {
      const { frames, expectedStepM } = simulateWalk({
        profile: CANOPY,
        bindToRoute: true,
        seed,
      });
      const m = measure(frames, expectedStepM, { warmupMs: 0 });
      const report = formatMetrics(`canopy startup seed ${seed}`, m);
      expect({ report, v: m.longestFrozenMs <= 500 }).toEqual({ report, v: true });
    });
  }

  it("still works, just slower to start, when the platform reports no speed", () => {
    // The honest fallback: nothing to seed from, so the dot genuinely cannot
    // know it is moving until a second fix arrives. It must recover cleanly
    // rather than stay broken — the freeze is bounded by one fix gap, not
    // permanent, and the rest of the walk is held to the normal budget.
    const { frames, expectedStepM } = simulateWalk({
      profile: CANOPY_NO_SPEED,
      bindToRoute: true,
    });

    const atStart = measure(frames, expectedStepM, { warmupMs: 0 });
    expect(atStart.longestFrozenMs).toBeLessThanOrEqual(6000); // one canopy gap

    const steady = measure(frames, expectedStepM);
    const report = formatMetrics("canopy, no platform speed", steady);
    expect({ report, v: steady.longestFrozenMs <= CANOPY_BUDGET.maxFrozenMs }).toEqual({
      report,
      v: true,
    });
    expect({ report, v: steady.maxSpeedMps <= CANOPY_BUDGET.maxSpeedMps }).toEqual({
      report,
      v: true,
    });
  });
});

describe("the simulation itself is meaningful", () => {
  // Guards against the gate silently passing because it stopped exercising
  // anything — an empty or trivial walk would satisfy every budget above.
  it("actually delivers fixes and paints frames over a real distance", () => {
    const { frames, fixes, walker } = simulateWalk({ profile: CANOPY, bindToRoute: true });
    expect(walker.totalDistanceM).toBeGreaterThan(100);
    expect(fixes.length).toBeGreaterThan(20);
    expect(frames.length).toBeGreaterThan(1000);
  });

  it("would fail its own budget on a dot that teleports", () => {
    // Sanity check on the metric: a synthetic frame stream with a 3m jump must
    // be caught. If this ever passes, the gate has stopped measuring anything.
    const fake = Array.from({ length: 100 }, (_, i) => ({
      t: 1000 + i * 16,
      lat: 0,
      lng: 0,
      heading: 0,
      headingKnown: true,
      stepM: i === 50 ? 3 : 0.022,
      errorM: 0,
    }));
    const m = measure(fake, 0.022, { warmupMs: 0 });
    expect(m.maxSpeedMps).toBeGreaterThan(CANOPY_BUDGET.maxSpeedMps);
  });
});

describe("compass heading", () => {
  // The arrow's whole purpose is to point where the device points. A compass
  // measures that directly; anything derived from GPS reconstructs a COURSE from
  // noisy positions and cannot measure pointing at all while standing still or
  // turning on the spot. These lock in that the compass, when present, is what
  // actually drives the arrow.
  const COMPASS_NOISE_DEG = 6; // typical consumer magnetometer, calibrated

  for (const seed of SEEDS) {
    it(`follows the compass, not the GPS course (seed ${seed})`, () => {
      const { frames, expectedStepM } = simulateWalk({
        profile: CANOPY,
        bindToRoute: true,
        seed,
        compassNoiseDeg: COMPASS_NOISE_DEG,
      });
      const m = measure(frames, expectedStepM);
      const report = formatMetrics(`canopy + compass seed ${seed}`, m);

      // Without a compass this same walk measures ~16 deg mean / ~48 p95, which
      // is what a real hike reported as the arrow being "WAYYY off". With one,
      // the error should be dominated by magnetometer noise and the display
      // easing, not by GPS.
      expect({ report, v: m.meanHeadingErrorDeg <= 10 }).toEqual({ report, v: true });
      expect({ report, v: m.p95HeadingErrorDeg <= 25 }).toEqual({ report, v: true });
    });
  }

  it("is dramatically better than the GPS-derived course it replaces", () => {
    const withCompass = measure(
      simulateWalk({ profile: CANOPY, bindToRoute: true, compassNoiseDeg: COMPASS_NOISE_DEG })
        .frames,
      0.0224,
    );
    const withoutCompass = measure(
      simulateWalk({ profile: CANOPY, bindToRoute: true }).frames,
      0.0224,
    );
    // eslint-disable-next-line no-console
    console.log(
      `canopy heading error — compass: mean ${withCompass.meanHeadingErrorDeg.toFixed(1)}° ` +
        `p95 ${withCompass.p95HeadingErrorDeg.toFixed(1)}°  |  GPS course: mean ` +
        `${withoutCompass.meanHeadingErrorDeg.toFixed(1)}° p95 ${withoutCompass.p95HeadingErrorDeg.toFixed(1)}°`,
    );
    expect(withCompass.meanHeadingErrorDeg).toBeLessThan(
      withoutCompass.meanHeadingErrorDeg / 2,
    );
  });
});
