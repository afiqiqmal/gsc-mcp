import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { biggestLosses, changePoint, classifyDrop, contentDecay, incidentsNear, lastCompleteMonth, linkOpportunities, metrics, monthRanges, shiftDate } from "../dist/analysis.js";

const day = (i) => shiftDate("2026-10-01", i);

test("changePoint finds the day clicks shift down", () => {
  const daily = Array.from({ length: 28 }, (_, i) => ({ keys: [day(i)], clicks: i < 17 ? 100 : 40 }));
  const cp = changePoint(daily.reverse());
  assert.equal(cp.date, day(17));
  assert.equal(cp.clicksPerDayBefore, 100);
  assert.equal(cp.clicksPerDayAfter, 40);
  assert.equal(cp.changePct, -60);
  assert.equal(changePoint(daily.slice(0, 13)), undefined);
  assert.equal(changePoint(Array.from({ length: 20 }, (_, i) => ({ keys: [day(i)], clicks: 5 }))), undefined);
  const tiny = Array.from({ length: 28 }, (_, i) => ({ keys: [day(i)], clicks: i < 17 ? 1 : 0 }));
  assert.equal(changePoint(tiny), undefined);
  assert.equal(changePoint(tiny, 7, 0.5).date, day(17));
});

test("biggestLosses ranks losers and reports how concentrated the loss is", () => {
  const out = biggestLosses(
    [{ keys: ["a"], clicks: 10 }, { keys: ["b"], clicks: 95 }, { keys: ["new"], clicks: 50 }],
    [{ keys: ["a"], clicks: 100 }, { keys: ["b"], clicks: 100 }, { keys: ["gone"], clicks: 5 }],
    1,
  );
  assert.equal(out.totalLoss, 100);
  assert.equal(out.topShare, 0.9);
  assert.deepEqual(out.rows.map((r) => r.keys[0]), ["a"]);
});

test("classifyDrop names ranking, CTR, seasonal, coverage and no-drop cases", () => {
  const m = (clicks, impressions, position) => metrics({ clicks, impressions, ctr: clicks / impressions, position });
  assert.deepEqual(classifyDrop(m(98, 1000, 5), m(100, 1000, 5)).map((s) => s.cause), ["no_drop"]);
  assert.match(classifyDrop(m(150, 1000, 5), m(100, 1000, 5))[0].evidence, /rose 50%/);
  assert.deepEqual(classifyDrop(m(50, 600, 9), m(100, 1000, 5)).map((s) => s.cause), ["ranking"]);
  assert.deepEqual(classifyDrop(m(50, 1000, 5), m(100, 1000, 5)).map((s) => s.cause), ["ctr"]);
  assert.deepEqual(
    classifyDrop(m(50, 500, 5), m(100, 1000, 5), { lastYear: { current: m(40, 400, 5), previous: m(100, 1000, 5) } }).map((s) => s.cause),
    ["demand_or_seasonal"],
  );
  assert.deepEqual(
    classifyDrop(m(50, 500, 5), m(100, 1000, 5), { pageLoss: { topShare: 0.8, count: 10 } }).map((s) => s.cause),
    ["coverage"],
  );
  assert.deepEqual(classifyDrop(m(50, 500, 5), m(100, 1000, 5), { pageLoss: { topShare: 0.2, count: 10 } }).map((s) => s.cause), [
    "demand_or_seasonal",
  ]);
});

test("incidentsNear keeps overlapping incidents and measures days to the drop", () => {
  const incidents = [
    { name: "old", begin: "2026-01-01T10:00:00+00:00", end: "2026-01-10T00:00:00+00:00", products: ["Ranking"] },
    { name: "core", begin: "2026-11-10T18:06:00+00:00", end: "2026-11-24T14:03:00+00:00", products: ["Ranking"] },
    { name: "ongoing", begin: "2026-11-24T15:02:00+00:00", products: ["Ranking"] },
  ];
  const out = incidentsNear(incidents, "2026-11-01", "2026-11-30", "2026-11-14");
  assert.deepEqual(out.map((i) => [i.name, i.daysFromStartToDrop]), [["core", 4], ["ongoing", -10]]);
  assert.equal(incidentsNear(incidents, "2026-12-01", "2026-12-02").length, 1);
});

test("linkOpportunities suggests related pages that don't link yet", () => {
  const pages = [
    { url: "https://x.com/target/", inlinks: 1, depth: 3, outlinks: [] },
    { url: "https://x.com/hub", inlinks: 20, depth: 1, outlinks: [] },
    { url: "https://x.com/linked", inlinks: 5, depth: 1, outlinks: ["https://x.com/target"] },
    { url: "https://x.com/popular", inlinks: 2, depth: 1, outlinks: [] },
  ];
  const rows = [
    { keys: ["https://x.com/target/", "blue widgets"], clicks: 5, impressions: 400, position: 8 },
    { keys: ["https://x.com/target/", "widget size"], clicks: 1, impressions: 100, position: 12 },
    { keys: ["https://x.com/hub", "blue widgets"], clicks: 30, impressions: 300, position: 4 },
    { keys: ["https://x.com/hub", "widget size"], clicks: 3, impressions: 50, position: 9 },
    { keys: ["https://x.com/linked", "blue widgets"], clicks: 50, impressions: 200, position: 6 },
    { keys: ["https://x.com/popular", "red widgets"], clicks: 900, impressions: 5000, position: 1 },
    { keys: ["https://x.com/uncrawled", "blue widgets"], clicks: 1, impressions: 900, position: 10 },
  ];
  const out = linkOpportunities(pages, rows, { minImpressions: 100, minPosition: 3, maxPosition: 20, maxInlinks: 3, sourcesPerPage: 5, limit: 10 });
  assert.equal(out.length, 1);
  assert.equal(out[0].url, "https://x.com/target/");
  assert.equal(out[0].suggestedAnchor, "blue widgets");
  assert.deepEqual(out[0].linkFrom, [{ url: "https://x.com/hub", sharedQueries: ["blue widgets", "widget size"], clicks: 33 }]);
});

test("keyKind tells service-account keys from OAuth clients", async () => {
  const { keyKind } = await import("../dist/auth.js");
  assert.equal(keyKind({ type: "service_account", client_email: "a@b", private_key: "k" }).kind, "service_account");
  const oauth = keyKind({ installed: { client_id: "id", client_secret: "s", project_id: "p" } });
  assert.equal(oauth.kind, "oauth");
  assert.equal(oauth.client.project_id, "p");
  assert.throws(() => keyKind({ foo: 1 }), /not a service-account key/);
});

test("loadCredentials asks for sign-in when an OAuth client has no token", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gsc-mcp-test-"));
  process.env.GSC_TOKEN_FILE = join(dir, "token.json");
  const { loadCredentials } = await import(`../dist/auth.js?t=${Date.now()}`);
  const key = join(dir, "client.json");
  writeFileSync(key, JSON.stringify({ installed: { client_id: "id", client_secret: "s" } }));
  assert.throws(() => loadCredentials(key, true), /Run: npx .*gsc-mcp auth/);
  writeFileSync(process.env.GSC_TOKEN_FILE, JSON.stringify({ access_token: "a" }));
  assert.throws(() => loadCredentials(key, true), /no refresh token/);
  writeFileSync(process.env.GSC_TOKEN_FILE, JSON.stringify({ refresh_token: "r" }));
  const creds = loadCredentials(key, true);
  assert.equal(creds.kind, "oauth");
  assert.equal(creds.client, creds.psiClient);
});

test("contentDecay flags steady decliners, not step drops or growth", () => {
  const page = (url, clicks) => clicks.map((c, i) => ({ i, row: { keys: [url], clicks: c, impressions: c * 10, position: 5 + i } }));
  const series = [
    ...page("decay", [100, 90, 75, 60, 50, 40]),
    ...page("grow", [10, 20, 30, 40, 50, 60]),
    ...page("small", [5, 4, 3, 2, 1, 0]),
    ...page("noisy", [100, 20, 100, 20, 100, 50]),
  ];
  const months = monthRanges("2026-11", 6).map((m, i) => ({ month: m.month, rows: series.filter((x) => x.i === i).map((x) => x.row) }));
  const out = contentDecay(months, { minClicks: 10, minDeclinePct: 30, minSteadiness: 0.5, limit: 10 });
  assert.deepEqual(out.map((r) => r.url), ["decay"]);
  assert.equal(out[0].declinePct, -52.6);
  assert.equal(out[0].clicksLostPerMonth, 50);
  assert.equal(out[0].positionChange, 5);
  assert.equal(out[0].clicksByMonth["2026-06"], 100);
});

test("monthRanges and lastCompleteMonth produce calendar months", () => {
  assert.deepEqual(monthRanges("2026-03", 2), [
    { month: "2026-02", startDate: "2026-02-01", endDate: "2026-02-28" },
    { month: "2026-03", startDate: "2026-03-01", endDate: "2026-03-31" },
  ]);
  assert.equal(monthRanges("2027-01", 3)[0].month, "2026-11");
  assert.throws(() => monthRanges("2026-13", 1));
  assert.equal(lastCompleteMonth(Date.parse("2026-12-02T00:00:00Z")), "2026-10");
  assert.equal(lastCompleteMonth(Date.parse("2026-12-10T00:00:00Z")), "2026-11");
});
