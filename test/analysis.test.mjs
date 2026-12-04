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

import { bucketDate, cannibalization as cannib, compactRows, groupPage, hiddenQueries, regroup, sortRows } from "../dist/analysis.js";

test("bucketDate groups by ISO week (Monday) and month", () => {
  assert.equal(bucketDate("2026-12-03", "week"), "2026-11-30");
  assert.equal(bucketDate("2026-11-30", "week"), "2026-11-30");
  assert.equal(bucketDate("2026-12-06", "week"), "2026-11-30");
  assert.equal(bucketDate("2026-12-03", "month"), "2026-12");
});

test("groupPage by host and path prefix", () => {
  assert.equal(groupPage("https://app.e.com/x/y", "host", 1), "app.e.com");
  assert.equal(groupPage("https://e.com/moe-school/a/b", "pathPrefix", 1), "e.com/moe-school/");
  assert.equal(groupPage("https://e.com/moe-school", "pathPrefix", 1), "e.com/moe-school");
  assert.equal(groupPage("https://e.com/", "pathPrefix", 1), "e.com/");
  assert.equal(groupPage("https://e.com/a/b/c", "pathPrefix", 2), "e.com/a/b/");
});

test("regroup sums clicks and weights position by impressions", () => {
  const out = regroup(
    [
      { keys: ["https://e.com/s/a", "2026-12-01"], clicks: 10, impressions: 100, position: 2 },
      { keys: ["https://e.com/s/b", "2026-12-03"], clicks: 5, impressions: 300, position: 6 },
    ],
    ["page", "date"],
    { dateGrain: "week", pageGroup: "pathPrefix", pathDepth: 1 },
  );
  assert.equal(out.length, 1);
  assert.deepEqual(out[0].keys, ["e.com/s/", "2026-11-30"]);
  assert.equal(out[0].clicks, 15);
  assert.equal(out[0].impressions, 400);
  assert.equal(out[0].position, 5);
  assert.equal(out[0].ctr, 15 / 400);
});

test("sortRows orders by date when present, else clicks", () => {
  const r = [{ keys: ["2026-12-02"], clicks: 1 }, { keys: ["2026-12-01"], clicks: 9 }];
  assert.deepEqual(sortRows(r, ["date"]).map((x) => x.keys[0]), ["2026-12-01", "2026-12-02"]);
  assert.deepEqual(sortRows(r, ["query"]).map((x) => x.clicks), [9, 1]);
});

test("compactRows is column-oriented", () => {
  assert.deepEqual(compactRows([{ keys: ["q"], clicks: 1, impressions: 3, ctr: 0.333333, position: 4.56 }], ["query"]), {
    columns: ["query", "clicks", "impressions", "ctr", "position"],
    rows: [["q", 1, 3, 0.3333, 4.6]],
  });
});

test("hiddenQueries reports anonymized share", () => {
  const h = hiddenQueries({ clicks: 100, impressions: 1000 }, [{ clicks: 60, impressions: 400 }], true);
  assert.equal(h.hiddenImpressions, 600);
  assert.equal(h.hiddenImpressionShare, 0.6);
  assert.equal(h.hiddenClickShare, 0.4);
  assert.equal(h.note, undefined);
  assert.ok(hiddenQueries({ clicks: 1, impressions: 1 }, [], false).note);
});

test("cannibalization caps pages per query", () => {
  const rows = ["/a", "/b", "/c"].map((p, i) => ({ keys: ["q", p], impressions: 100 - i }));
  const [r] = cannib(rows, { minImpressions: 0, limit: 5, maxPagesPerQuery: 2 });
  assert.equal(r.pages.length, 2);
  assert.equal(r.pageCount, 3);
  assert.equal(r.pagesOmitted, 1);
});

import { wilson95 } from "../dist/analysis.js";

test("wilson95 gives a sane interval", () => {
  assert.deepEqual(wilson95(3, 10), [0.108, 0.603]);
  assert.deepEqual(wilson95(0, 0), [0, 0]);
  const [lo, hi] = wilson95(100, 100);
  assert.ok(lo > 0.96 && hi === 1);
});

import { brandSplit, ctrAnomalies, toCsv, topWithOthers } from "../dist/analysis.js";

test("groupPage regex uses the first capture group", () => {
  const re = /\/(en\/)?(moe-school)\//i;
  assert.equal(groupPage("https://e.com/en/moe-school/x", "regex", 1, /\/((?:en\/)?moe-school)\//i), "en/moe-school");
  assert.equal(groupPage("https://e.com/about", "regex", 1, re), "(other)");
});

test("topWithOthers folds the tail", () => {
  const rows = [{ keys: ["a"], clicks: 5, impressions: 10, position: 1 }, { keys: ["b"], clicks: 2, impressions: 10, position: 3 }, { keys: ["c"], clicks: 1, impressions: 30, position: 7 }];
  const r = topWithOthers(rows, ["query"], 1);
  assert.equal(r.othersCount, 2);
  assert.deepEqual(r.rows[1].keys, ["(others)"]);
  assert.equal(r.rows[1].clicks, 3);
  assert.equal(r.rows[1].impressions, 40);
  assert.equal(r.rows[1].position, 6);
  assert.equal(topWithOthers(rows, ["query"], 5).othersCount, 0);
});

test("brandSplit separates brand, non-brand and hidden", () => {
  const r = brandSplit(
    [{ keys: ["skoolbeez login"], clicks: 10, impressions: 20 }, { keys: ["school system"], clicks: 1, impressions: 50 }],
    /skool ?beez/i,
    { clicks: 15, impressions: 100 },
  );
  assert.equal(r.brand.clicks, 10);
  assert.equal(r.nonBrand.impressions, 50);
  assert.deepEqual(r.hidden, { clicks: 4, impressions: 30 });
});

test("ctrAnomalies flags rows far below their position bucket", () => {
  const rows = [
    { keys: ["good"], clicks: 300, impressions: 1000, position: 1.2 },
    { keys: ["bad"], clicks: 10, impressions: 1000, position: 1.4 },
    { keys: ["tiny"], clicks: 0, impressions: 5, position: 1 },
  ];
  const r = ctrAnomalies(rows, { minImpressions: 100, ratio: 0.5, limit: 10 });
  assert.equal(r.baseline["1"].ctr, 0.1546);
  assert.deepEqual(r.rows.map((x) => x.keys[0]), ["bad"]);
  assert.equal(r.rows[0].missedClicks, 145);
});

test("toCsv escapes quotes, commas, newlines", () => {
  assert.equal(toCsv(["a", "b"], [["x,y", 'say "hi"'], [1, null]]), 'a,b\n"x,y","say ""hi"""\n1,\n');
});
