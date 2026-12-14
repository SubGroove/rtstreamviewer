// The travel-time table against ak135 values from TauP
import { test } from "node:test";
import assert from "node:assert/strict";
import { firstArrivals } from "../www/lib/traveltime.js";

const near = (got, want, tol) => assert.ok(Math.abs(got - want) <= tol, `${got} not within ${tol} of ${want}`);

test("grid points match TauP ak135", () => {
  // surface source
  near(firstArrivals(30, 0).P, 370.3, 0.06);
  near(firstArrivals(90, 0).P, 781.4, 0.06);
  near(firstArrivals(30, 0).S, 669.1, 0.06);
  near(firstArrivals(180, 0).P, 1212.5, 0.06);
  // deep source
  near(firstArrivals(30, 600).P, 321.6, 0.06);
  near(firstArrivals(0, 0).P, 0, 0);
});

test("between grid points it interpolates, and clamps depth", () => {
  const a = firstArrivals(30, 0).P;
  const b = firstArrivals(31, 0).P;
  near(firstArrivals(30.5, 0).P, (a + b) / 2, 1e-9);
  assert.deepEqual(firstArrivals(30, -3), firstArrivals(30, 0));
  assert.deepEqual(firstArrivals(30, 900), firstArrivals(30, 700));
});

test("first arrivals grow with distance, S after P", () => {
  for (const depth of [0, 35, 300, 700]) {
    let last = -1;
    for (let deg = 0; deg <= 180; deg += 0.25) {
      const { P, S } = firstArrivals(deg, depth);
      assert.ok(P !== null && S !== null, `arrivals at ${deg}° ${depth} km`);
      assert.ok(P >= last - 1e-9, `P at ${deg}° ${depth} km`);
      assert.ok(S > P || (deg === 0 && depth === 0), `S after P at ${deg}° ${depth} km`);
      last = P;
    }
  }
});
