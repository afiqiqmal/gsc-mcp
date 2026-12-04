import { test } from "node:test";
import assert from "node:assert/strict";
import { cannibalization, compareRows, diff, metrics, previousPeriod, quickWins } from "../dist/analysis.js";

test("previousPeriod returns the same-length range right before", () => {
  assert.deepEqual(previousPeriod("2026-11-01", "2026-11-28"), { startDate: "2026-10-04", endDate: "2026-10-31" });
  assert.deepEqual(previousPeriod("2026-03-01", "2026-03-01"), { startDate: "2026-02-28", endDate: "2026-02-28" });
  assert.throws(() => previousPeriod("2026-11-10", "2026-11-01"));
});

test("diff computes deltas and null pct when previous is zero", () => {
  const d = diff(metrics({ clicks: 150, impressions: 0, ctr: 0.05, position: 3 }), metrics({ clicks: 100, impressions: 0, ctr: 0.04, position: 5 }));
  assert.equal(d.clicks, 50);
  assert.equal(d.clicksPct, 50);
  assert.equal(d.impressionsPct, null);
  assert.equal(d.position, -2);
});

test("compareRows marks new and lost keys and sorts by click change", () => {
  const out = compareRows(
    [{ keys: ["a"], clicks: 10 }, { keys: ["b"], clicks: 100 }],
    [{ keys: ["a"], clicks: 8 }, { keys: ["c"], clicks: 30 }],
    10,
  );
  assert.deepEqual(out.map((r) => [r.keys[0], r.status, r.delta.clicks]), [["b", "new", 100], ["c", "lost", -30], ["a", "both", 2]]);
  assert.equal(compareRows([{ keys: ["a"] }, { keys: ["b"] }], [], 1).length, 1);
});

test("quickWins filters by position, impressions, ctr", () => {
  const rows = [
    { keys: ["top"], impressions: 900, position: 2, ctr: 0.3 },
    { keys: ["win"], impressions: 500, position: 8, ctr: 0.01 },
    { keys: ["few"], impressions: 50, position: 8, ctr: 0.01 },
    { keys: ["highctr"], impressions: 800, position: 6, ctr: 0.1 },
  ];
  const r = quickWins(rows, { minPosition: 4, maxPosition: 20, minImpressions: 100, maxCtr: 0.05, limit: 10 });
  assert.deepEqual(r.map((x) => x.keys[0]), ["win"]);
});

test("cannibalization groups queries with 2+ pages", () => {
  const r = cannibalization(
    [
      { keys: ["shoes", "/a"], impressions: 300, clicks: 10 },
      { keys: ["shoes", "/b"], impressions: 100, clicks: 1 },
      { keys: ["solo", "/a"], impressions: 500 },
      { keys: ["noise", "/a"], impressions: 50 },
      { keys: ["noise", "/b"], impressions: 2 },
    ],
    { minImpressions: 10, limit: 10 },
  );
  assert.equal(r.length, 1);
  assert.equal(r[0].query, "shoes");
  assert.equal(r[0].totalImpressions, 400);
  assert.deepEqual(r[0].pages.map((p) => [p.page, p.impressionShare]), [["/a", 0.75], ["/b", 0.25]]);
});
