// Does animating the dot re-render the map?
//
// This is the desk test for a defect that only ever showed up on a phone: the
// user reported the WHOLE APP as sluggish — panning, zoom, buttons — not merely
// a laggy dot. Cause: useSmoothedLocation publishes a new position on every
// animation frame, and MapLibreMap owned it, so a ~1000-line component
// re-rendered at 60Hz and re-serialised the dot's GeoJSON across the React
// Native bridge each time, for a dot moving about 2cm per frame.
//
// walkSim.test.ts cannot catch this — it drives the hook directly and never
// mounts a component tree, so it measures motion, not render cost. That gap is
// exactly why "smooth in simulation" and "slow on the phone" were both true.
//
// Two parents are mounted: LEGACY reproduces the old arrangement (parent owns
// the hook), ISOLATED is the fix (parent delegates to SmoothedUserDot). The test
// asserts the fix is quiet AND that the legacy arrangement is loud — without the
// second half, the first would pass for any reason at all, including the dot
// having silently stopped working.
//
// MapLibre's native components are stubbed on purpose: what is under test is
// React's render behaviour, not MapLibre's.
import React from "react";
import { render, act } from "@testing-library/react-native";

// Records the id and style of every layer, in render order, so the tests below
// can assert on layer ORDER — which is the whole of the heading-arrow bug.
const renderedLayers: { id: string; style: any }[] = [];

jest.mock("@maplibre/maplibre-react-native", () => {
  const R = require("react");
  const stub =
    (name: string) =>
    ({ children }: any) =>
      R.createElement(name, null, children ?? null);
  const layer =
    (name: string) =>
    ({ id, style }: any) => {
      renderedLayers.push({ id, style });
      return R.createElement(name, null);
    };
  return {
    ShapeSource: stub("ShapeSource"),
    CircleLayer: layer("CircleLayer"),
    SymbolLayer: layer("SymbolLayer"),
  };
});

import SmoothedUserDot, { HEADING_GEOMETRY } from "../src/components/MapLibre/SmoothedUserDot";
import { useSmoothedLocation } from "../src/hooks/useSmoothedLocation";
import { createKalmanEstimator } from "../src/utils/kalmanLocation";
import type { LocationEstimator } from "../src/utils/kalmanLocation";

const REF_LAT = 43.0731;
const REF_LNG = -89.4012;
const M_PER_DEG_LAT = 111_195;
const FRAME_MS = 16;
const WALK_MPS = 1.4;
const T0 = 1_700_000_000_000;

interface FixProps {
  lat: number;
  lng: number;
  ts: number;
  estimator: LocationEstimator;
  onRender: () => void;
}

/** The fix: the parent hands fixes down and never subscribes to the per-frame
 *  position, so publishing cannot re-render it. */
const IsolatedParent: React.FC<FixProps> = ({ lat, lng, ts, estimator, onRender }) => {
  onRender();
  return (
    <SmoothedUserDot
      enabled
      userLocation={[lat, lng]}
      userAccuracy={10}
      userHeading={0}
      userTs={ts}
      userSpeed={WALK_MPS}
      estimator={estimator}
      snapToRoute={null}
      dotColor="#1E88E5"
    />
  );
};

/** Stands in for whatever the legacy parent rendered from `smoothed`. */
const LegacyDotStub: React.FC<{ lat: number }> = () => null;

/** The old arrangement, kept ONLY so this test can prove it can fail. The parent
 *  reads `smoothed`, so every published frame re-renders it and its whole tree. */
const LegacyParent: React.FC<FixProps> = ({ lat, lng, ts, estimator, onRender }) => {
  onRender();
  const { smoothed, pushFix } = useSmoothedLocation(true, estimator, null);
  React.useEffect(() => {
    pushFix(lat, lng, null, 10, ts, WALK_MPS);
  }, [lat, lng, ts, pushFix]);
  return <LegacyDotStub lat={smoothed?.lat ?? 0} />;
};

/** Mocked clock + frame scheduler so a "walk" runs deterministically. */
function installClock() {
  const realNow = Date.now;
  const realRaf = globalThis.requestAnimationFrame;
  const realCaf = globalThis.cancelAnimationFrame;
  let now = T0;
  let nextId = 1;
  let queue: { id: number; cb: (t: number) => void }[] = [];

  Date.now = () => now;
  globalThis.requestAnimationFrame = ((cb: (t: number) => void) => {
    const id = nextId++;
    queue.push({ id, cb });
    return id;
  }) as typeof globalThis.requestAnimationFrame;
  globalThis.cancelAnimationFrame = (id: number) => {
    queue = queue.filter((e) => e.id !== id);
  };

  return {
    get now() {
      return now;
    },
    advanceFrame() {
      now += FRAME_MS;
      const due = queue;
      queue = [];
      if (due.length > 0) act(() => due.forEach((e) => e.cb(now)));
    },
    restore() {
      Date.now = realNow;
      globalThis.requestAnimationFrame = realRaf;
      globalThis.cancelAnimationFrame = realCaf;
    },
  };
}

const SECONDS = 20;
const FIX_GAP_MS = 1000;
const TOTAL_FRAMES = Math.floor((SECONDS * 1000) / FRAME_MS);
const FIXES = Math.floor((SECONDS * 1000) / FIX_GAP_MS);

/** Walks north for SECONDS, delivering a fix every FIX_GAP_MS, and returns how
 *  many times the given parent rendered. */
function countParentRenders(Parent: React.FC<FixProps>): number {
  const clock = installClock();
  let renders = 0;
  const onRender = () => {
    renders++;
  };
  const estimator = createKalmanEstimator();

  try {
    const view = render(
      <Parent lat={REF_LAT} lng={REF_LNG} ts={T0} estimator={estimator} onRender={onRender} />,
    );

    let northM = 0;
    let nextFixAt = T0 + FIX_GAP_MS;

    for (let i = 0; i < TOTAL_FRAMES; i++) {
      clock.advanceFrame();
      if (clock.now >= nextFixAt) {
        northM += (WALK_MPS * FIX_GAP_MS) / 1000;
        const lat = REF_LAT + northM / M_PER_DEG_LAT;
        const ts = clock.now;
        act(() => {
          view.rerender(
            <Parent
              lat={lat}
              lng={REF_LNG}
              ts={ts}
              estimator={estimator}
              onRender={onRender}
            />,
          );
        });
        nextFixAt = clock.now + FIX_GAP_MS;
      }
    }
    return renders;
  } finally {
    clock.restore();
  }
}

describe("animating the dot must not re-render the map", () => {
  it("isolated: parent renders about once per FIX, not once per frame", () => {
    const renders = countParentRenders(IsolatedParent);

    // Once per fix plus the initial mount and a little slack — a couple of dozen
    // over 20s, against 1250 animation frames.
    expect(renders).toBeLessThanOrEqual(FIXES + 5);
    // Stated separately so a failure says WHICH property broke.
    expect(renders).toBeLessThan(TOTAL_FRAMES / 10);
  });

  it("legacy: the same walk re-renders the parent far more, proving this test can fail", () => {
    const legacy = countParentRenders(LegacyParent);
    const isolated = countParentRenders(IsolatedParent);

    // If this ever stops holding, the assertion above has stopped measuring
    // anything and the isolation could be quietly undone without a red test.
    // eslint-disable-next-line no-console
    console.log(
      `parent renders over ${SECONDS}s / ${TOTAL_FRAMES} frames / ${FIXES} fixes:` +
        `  isolated ${isolated}   legacy ${legacy}`,
    );
    expect(legacy).toBeGreaterThan(isolated * 3);
  });
});

describe("the heading arrow must actually be visible", () => {
  // The bug this locks out: the arrow was drawn at iconSize 0.5 (a ~20px icon)
  // centred on the dot's own point, with the core circle — radius 7 plus a 2.5px
  // stroke, so a 19px opaque disc — registered AFTER it and therefore painted on
  // top. MapLibre has no z-index; a layer paints above whatever registered
  // before it. The arrow rendered and rotated correctly in every build and was
  // completely invisible, which is why it kept being reported as "dead".
  //
  // Both properties below are load-bearing and neither is obvious from reading
  // the JSX, so they are asserted rather than trusted.
  function renderMovingDot() {
    renderedLayers.length = 0;
    countParentRenders(IsolatedParent);
    return renderedLayers;
  }

  it("paints the arrow AFTER the core, not under it", () => {
    const layers = renderMovingDot();
    const core = layers.map((l) => l.id).lastIndexOf("smooth-user-dot-core");
    const arrow = layers.map((l) => l.id).lastIndexOf("smooth-user-dot-heading");

    expect(core).toBeGreaterThanOrEqual(0);
    expect(arrow).toBeGreaterThanOrEqual(0);
    expect(arrow).toBeGreaterThan(core);
  });

  // Both failure modes this has hit, asserted as one range. The arrow must
  // extend PAST the core (or the core paints over it and it is invisible) while
  // still TOUCHING it (or it floats off on its own, which is what "disconnected"
  // meant). iconOffset alone cannot express either: the icon carries a built-in
  // 16.5px bias of its own, and reasoning about the raw offset is exactly how
  // this was got wrong twice. HEADING_GEOMETRY folds the bias in.
  const g = HEADING_GEOMETRY;

  it("is mostly OUTSIDE the core, not swallowed by it", () => {
    // "The tip pokes out" is not enough and was the weaker assertion this
    // replaced: with the original size 0.5 / offset 0, the tip did clear the
    // core while ~60% of the arrow sat inside a 19px opaque disc. What matters
    // is how much of the ink is hidden.
    const nearEdge = g.inkCentreOffsetPt - g.inkHalfHeightPt;
    const buriedPt = Math.max(g.coreOuterRadiusPt - nearEdge, 0);
    const buriedFraction = buriedPt / (g.inkHalfHeightPt * 2);
    expect(buriedFraction).toBeLessThan(0.35);
  });

  it("still touches the core, so it does not float away from the dot", () => {
    const nearEdge = g.inkCentreOffsetPt - g.inkHalfHeightPt;
    expect(nearEdge).toBeLessThanOrEqual(g.coreOuterRadiusPt);
  });

  it("is smaller than the dot it belongs to", () => {
    // At 19pt wide it read as "way too big" — the same width as the whole dot.
    expect(g.inkWidthPt).toBeLessThan(g.coreOuterRadiusPt * 2);
  });

  it("declares an offset that actually scales with icon size", () => {
    const layers = renderMovingDot();
    const arrow = layers.filter((l) => l.id === "smooth-user-dot-heading").pop();
    expect(arrow).toBeDefined();
    expect(arrow!.style.iconSize).toBeGreaterThan(0);
    expect(Math.abs((arrow!.style.iconOffset as number[])[1])).toBeGreaterThan(0);
  });

  it("is drawn at full opacity once a direction is known", () => {
    const layers = renderMovingDot();
    const arrow = layers.filter((l) => l.id === "smooth-user-dot-heading").pop();
    // The walker has been moving for 20s, so a heading is certainly established.
    // Opacity 0 here is the other way this arrow can be invisible.
    expect(arrow!.style.iconOpacity).toBe(1);
  });
});
