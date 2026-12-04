export interface Row {
  keys?: string[] | null;
  clicks?: number | null;
  impressions?: number | null;
  ctr?: number | null;
  position?: number | null;
}

export interface Metrics {
  clicks: number;
  impressions: number;
  ctr: number;
  position: number;
}

const DAY = 86_400_000;
const round = (n: number, d = 4) => Math.round(n * 10 ** d) / 10 ** d;
const parse = (s: string) => Date.parse(`${s}T00:00:00Z`);
const fmt = (t: number) => new Date(t).toISOString().slice(0, 10);

export function metrics(row?: Row): Metrics {
  return {
    clicks: row?.clicks ?? 0,
    impressions: row?.impressions ?? 0,
    ctr: round(row?.ctr ?? (row?.impressions ? (row.clicks ?? 0) / row.impressions : 0)),
    position: round(row?.position ?? 0, 2),
  };
}

/** Same-length period ending the day before startDate. */
export function previousPeriod(startDate: string, endDate: string) {
  const start = parse(startDate);
  const end = parse(endDate);
  if (Number.isNaN(start) || Number.isNaN(end) || end < start) {
    throw new Error(`Invalid range ${startDate}..${endDate}`);
  }
  const prevEnd = start - DAY;
  return { startDate: fmt(prevEnd - (end - start)), endDate: fmt(prevEnd) };
}

/** Deltas are current minus previous. A negative position delta means ranking improved. */
export function diff(current: Metrics, previous: Metrics) {
  const pct = (c: number, p: number) => (p === 0 ? null : round(((c - p) / p) * 100, 1));
  return {
    clicks: current.clicks - previous.clicks,
    clicksPct: pct(current.clicks, previous.clicks),
    impressions: current.impressions - previous.impressions,
    impressionsPct: pct(current.impressions, previous.impressions),
    ctr: round(current.ctr - previous.ctr),
    position: round(current.position - previous.position, 2),
  };
}

export function compareRows(current: Row[], previous: Row[], limit: number) {
  const key = (r: Row) => JSON.stringify(r.keys ?? []);
  const prev = new Map(previous.map((r) => [key(r), r]));
  const seen = new Set<string>();
  const out = current.map((r) => {
    const k = key(r);
    seen.add(k);
    const c = metrics(r);
    const p = metrics(prev.get(k));
    return { keys: r.keys ?? [], current: c, previous: p, delta: diff(c, p), status: prev.has(k) ? "both" : "new" };
  });
  for (const [k, r] of prev) {
    if (seen.has(k)) continue;
    const p = metrics(r);
    const c = metrics();
    out.push({ keys: r.keys ?? [], current: c, previous: p, delta: diff(c, p), status: "lost" });
  }
  return out.sort((a, b) => Math.abs(b.delta.clicks) - Math.abs(a.delta.clicks)).slice(0, limit);
}

export function quickWins(
  rows: Row[],
  opts: { minPosition: number; maxPosition: number; minImpressions: number; maxCtr?: number; limit: number },
) {
  return rows
    .map((r) => ({ keys: r.keys ?? [], ...metrics(r) }))
    .filter(
      (r) =>
        r.position >= opts.minPosition &&
        r.position <= opts.maxPosition &&
        r.impressions >= opts.minImpressions &&
        (opts.maxCtr === undefined || r.ctr <= opts.maxCtr),
    )
    .sort((a, b) => b.impressions - a.impressions)
    .slice(0, opts.limit);
}

export type DateGrain = "day" | "week" | "month";
export type PageGroup = "url" | "host" | "pathPrefix" | "regex";

/** week = Monday of the ISO week; month = YYYY-MM. */
export function bucketDate(day: string, grain: DateGrain): string {
  if (grain === "month") return day.slice(0, 7);
  if (grain === "day") return day;
  const t = parse(day);
  const weekday = (new Date(t).getUTCDay() + 6) % 7;
  return fmt(t - weekday * DAY);
}

/**
 * host = hostname; pathPrefix = host + first `depth` path segments, e.g. example.com/moe-school/;
 * regex = first capture group (or whole match) of `regex`, "(other)" when it does not match.
 */
export function groupPage(url: string, group: PageGroup, depth: number, regex?: RegExp): string {
  if (group === "url") return url;
  if (group === "regex") {
    const m = regex ? url.match(regex) : null;
    return m ? (m[1] ?? m[0]) : "(other)";
  }
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return url;
  }
  if (group === "host") return u.hostname;
  const segments = u.pathname.split("/").filter(Boolean);
  const prefix = segments.slice(0, depth);
  const isDeeper = segments.length > depth || u.pathname.endsWith("/");
  return `${u.hostname}/${prefix.join("/")}${prefix.length && isDeeper ? "/" : ""}`;
}

/** Re-buckets rows by coarser date or page keys. CTR is recomputed; position is impression-weighted. */
export function regroup(
  rows: Row[],
  dimensions: string[],
  opts: { dateGrain: DateGrain; pageGroup: PageGroup; pathDepth: number; regex?: RegExp },
): Row[] {
  const dateIdx = dimensions.indexOf("date");
  const pageIdx = dimensions.indexOf("page");
  const acc = new Map<string, { keys: string[]; clicks: number; impressions: number; weighted: number }>();
  for (const r of rows) {
    const keys = [...(r.keys ?? [])];
    if (dateIdx >= 0) keys[dateIdx] = bucketDate(keys[dateIdx], opts.dateGrain);
    if (pageIdx >= 0) keys[pageIdx] = groupPage(keys[pageIdx], opts.pageGroup, opts.pathDepth, opts.regex);
    const k = JSON.stringify(keys);
    const a = acc.get(k) ?? { keys, clicks: 0, impressions: 0, weighted: 0 };
    a.clicks += r.clicks ?? 0;
    a.impressions += r.impressions ?? 0;
    a.weighted += (r.position ?? 0) * (r.impressions ?? 0);
    acc.set(k, a);
  }
  return [...acc.values()].map((a) => ({
    keys: a.keys,
    clicks: a.clicks,
    impressions: a.impressions,
    ctr: a.impressions ? a.clicks / a.impressions : 0,
    position: a.impressions ? a.weighted / a.impressions : 0,
  }));
}

/** Date-keyed rows in date order, everything else by clicks, like the API. */
export function sortRows(rows: Row[], dimensions: string[]): Row[] {
  const dateIdx = dimensions.indexOf("date");
  return [...rows].sort((a, b) =>
    dateIdx >= 0
      ? (a.keys?.[dateIdx] ?? "").localeCompare(b.keys?.[dateIdx] ?? "") || (b.clicks ?? 0) - (a.clicks ?? 0)
      : (b.clicks ?? 0) - (a.clicks ?? 0),
  );
}

/** Column-oriented, rounded output: roughly a third of the size of the default rows. */
export function compactRows(rows: Row[], dimensions: string[]) {
  return {
    columns: [...dimensions, "clicks", "impressions", "ctr", "position"],
    rows: rows.map((r) => {
      const m = metrics(r);
      return [...(r.keys ?? []), m.clicks, m.impressions, m.ctr, Math.round(m.position * 10) / 10];
    }),
  };
}

/**
 * Google drops rare/anonymized queries from query-level rows but keeps them in totals.
 * `exact` is false when not every query row was returned, so the hidden share is overstated.
 */
export function hiddenQueries(total: Row | undefined, rows: Row[], exact: boolean) {
  const t = metrics(total);
  const visibleClicks = rows.reduce((s, r) => s + (r.clicks ?? 0), 0);
  const visibleImpressions = rows.reduce((s, r) => s + (r.impressions ?? 0), 0);
  const share = (part: number, whole: number) => (whole ? round(Math.max(part, 0) / whole, 3) : 0);
  return {
    totalClicks: t.clicks,
    totalImpressions: t.impressions,
    hiddenClicks: Math.max(t.clicks - visibleClicks, 0),
    hiddenImpressions: Math.max(t.impressions - visibleImpressions, 0),
    hiddenClickShare: share(t.clicks - visibleClicks, t.clicks),
    hiddenImpressionShare: share(t.impressions - visibleImpressions, t.impressions),
    exact,
    ...(exact ? {} : { note: "Over 100k query rows; shares shown are upper bounds." }),
  };
}

/** Expects rows with keys [query, page]. */
export function cannibalization(rows: Row[], opts: { minImpressions: number; limit: number; maxPagesPerQuery?: number }) {
  const byQuery = new Map<string, { page: string; m: Metrics }[]>();
  for (const r of rows) {
    const [query, page] = r.keys ?? [];
    if (!query || !page) continue;
    const m = metrics(r);
    if (m.impressions < opts.minImpressions) continue;
    byQuery.set(query, [...(byQuery.get(query) ?? []), { page, m }]);
  }
  return [...byQuery]
    .filter(([, pages]) => pages.length > 1)
    .map(([query, pages]) => {
      const total = pages.reduce((s, p) => s + p.m.impressions, 0);
      const max = opts.maxPagesPerQuery ?? pages.length;
      return {
        query,
        totalImpressions: total,
        totalClicks: pages.reduce((s, p) => s + p.m.clicks, 0),
        pageCount: pages.length,
        pages: pages
          .sort((a, b) => b.m.impressions - a.m.impressions)
          .slice(0, max)
          .map((p) => ({ page: p.page, impressionShare: round(p.m.impressions / total, 3), ...p.m })),
        ...(pages.length > max ? { pagesOmitted: pages.length - max } : {}),
      };
    })
    .sort((a, b) => b.totalImpressions - a.totalImpressions)
    .slice(0, opts.limit);
}

/** 95% Wilson interval for a sampled proportion, so small samples show their uncertainty. */
export function wilson95(successes: number, n: number): [number, number] {
  if (!n) return [0, 0];
  const z = 1.96;
  const p = successes / n;
  const denom = 1 + (z * z) / n;
  const centre = p + (z * z) / (2 * n);
  const spread = z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n));
  return [round(Math.max(0, (centre - spread) / denom), 3), round(Math.min(1, (centre + spread) / denom), 3)];
}

/** Sums rows into one: CTR recomputed, position impression-weighted. */
export function aggregate(rows: Row[]): Metrics {
  const clicks = rows.reduce((n, r) => n + (r.clicks ?? 0), 0);
  const impressions = rows.reduce((n, r) => n + (r.impressions ?? 0), 0);
  const weighted = rows.reduce((n, r) => n + (r.position ?? 0) * (r.impressions ?? 0), 0);
  return metrics({ clicks, impressions, ctr: impressions ? clicks / impressions : 0, position: impressions ? weighted / impressions : 0 });
}

/** Keeps the top `n` rows (input order) and folds the rest into one "(others)" row. */
export function topWithOthers(rows: Row[], dimensions: string[], n: number): { rows: Row[]; othersCount: number } {
  if (rows.length <= n) return { rows, othersCount: 0 };
  const rest = rows.slice(n);
  return {
    rows: [...rows.slice(0, n), { keys: dimensions.map(() => "(others)"), ...aggregate(rest) }],
    othersCount: rest.length,
  };
}

/** Splits query rows by a brand regex. Hidden queries can't be classified, so they are reported apart. */
export function brandSplit(queryRows: Row[], brand: RegExp, total?: Row) {
  const isBrand = queryRows.filter((r) => brand.test(r.keys?.[0] ?? ""));
  const nonBrand = queryRows.filter((r) => !brand.test(r.keys?.[0] ?? ""));
  const b = aggregate(isBrand);
  const nb = aggregate(nonBrand);
  const t = metrics(total);
  return {
    brand: { ...b, queries: isBrand.length },
    nonBrand: { ...nb, queries: nonBrand.length },
    ...(total
      ? {
          hidden: {
            clicks: Math.max(t.clicks - b.clicks - nb.clicks, 0),
            impressions: Math.max(t.impressions - b.impressions - nb.impressions, 0),
          },
        }
      : {}),
  };
}

const positionBucket = (p: number) => (p <= 10 ? String(Math.max(1, Math.round(p))) : p <= 20 ? "11-20" : p <= 50 ? "21-50" : "51+");

/**
 * Flags rows whose CTR is far below this site's own CTR for the same position bucket.
 * missedClicks = clicks it would have had at the bucket's CTR.
 */
export function ctrAnomalies(rows: Row[], opts: { minImpressions: number; ratio: number; limit: number }) {
  const buckets = new Map<string, { clicks: number; impressions: number }>();
  for (const r of rows) {
    const b = buckets.get(positionBucket(r.position ?? 0)) ?? { clicks: 0, impressions: 0 };
    b.clicks += r.clicks ?? 0;
    b.impressions += r.impressions ?? 0;
    buckets.set(positionBucket(r.position ?? 0), b);
  }
  const expected = (p: number) => {
    const b = buckets.get(positionBucket(p));
    return b?.impressions ? b.clicks / b.impressions : 0;
  };
  return {
    baseline: Object.fromEntries(
      [...buckets].map(([k, b]) => [k, { ctr: round(b.impressions ? b.clicks / b.impressions : 0), impressions: b.impressions }]),
    ),
    rows: rows
      .map((r) => ({ keys: r.keys ?? [], ...metrics(r), expectedCtr: round(expected(r.position ?? 0)) }))
      .filter((r) => r.impressions >= opts.minImpressions && r.expectedCtr > 0 && r.ctr < r.expectedCtr * opts.ratio)
      .map((r) => ({ ...r, missedClicks: Math.round((r.expectedCtr - r.ctr) * r.impressions) }))
      .sort((a, b) => b.missedClicks - a.missedClicks)
      .slice(0, opts.limit),
  };
}

export function toCsv(columns: string[], rows: unknown[][]): string {
  const cell = (v: unknown) => {
    const s = v === null || v === undefined ? "" : String(v);
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [columns, ...rows].map((r) => r.map(cell).join(",")).join("\n") + "\n";
}

/**
 * Day where clicks shift down the most: the largest drop between the `window`-day
 * means before and after it. Expects rows with keys [date]; undefined with too few
 * days or when no window before averages minClicksPerDay.
 */
export function changePoint(daily: Row[], window = 7, minClicksPerDay = 3) {
  const days = [...daily].sort((a, b) => (a.keys?.[0] ?? "").localeCompare(b.keys?.[0] ?? ""));
  if (days.length < window * 2) return undefined;
  const mean = (from: number, to: number) => days.slice(from, to).reduce((n, r) => n + (r.clicks ?? 0), 0) / (to - from);
  let best: { date: string; clicksPerDayBefore: number; clicksPerDayAfter: number; changePct: number | null } | undefined;
  let bestDelta = 0;
  for (let i = window; i <= days.length - window; i++) {
    const before = mean(i - window, i);
    const after = mean(i, i + window);
    // Below minClicksPerDay a "drop" is a handful of clicks: noise, not a date.
    if (before >= minClicksPerDay && after - before < bestDelta) {
      bestDelta = after - before;
      best = {
        date: days[i].keys?.[0] ?? "",
        clicksPerDayBefore: round(before, 1),
        clicksPerDayAfter: round(after, 1),
        changePct: before ? round(((after - before) / before) * 100, 1) : null,
      };
    }
  }
  return best;
}

/** Rows that lost the most clicks, plus the share of the dimension's total loss the top `limit` explain. */
export function biggestLosses(current: Row[], previous: Row[], limit: number) {
  const losers = compareRows(current, previous, Infinity)
    .filter((r) => r.delta.clicks < 0)
    .sort((a, b) => a.delta.clicks - b.delta.clicks);
  const totalLoss = losers.reduce((n, r) => n - r.delta.clicks, 0);
  const top = losers.slice(0, limit);
  const topLoss = top.reduce((n, r) => n - r.delta.clicks, 0);
  return { totalLoss, topShare: totalLoss ? round(topLoss / totalLoss, 3) : 0, rows: top };
}

/** YYYY-MM-DD moved by `days` (negative = earlier). */
export function shiftDate(day: string, days: number): string {
  return fmt(parse(day) + days * DAY);
}

export interface DropSignal {
  cause: "no_drop" | "google_update" | "page_problems" | "ranking" | "demand_or_seasonal" | "coverage" | "ctr" | "concentrated";
  evidence: string;
}

/**
 * Plain-language likely causes, strongest first. `lastYear` is the same two periods a year
 * earlier (to spot seasonality); `concentration` is the page dimension's biggestLosses result.
 */
export function classifyDrop(
  current: Metrics,
  previous: Metrics,
  opts: { lastYear?: { current: Metrics; previous: Metrics }; pageLoss?: { topShare: number; count: number } } = {},
): DropSignal[] {
  const d = diff(current, previous);
  if (d.clicksPct === null || d.clicksPct > -5) {
    const evidence =
      d.clicksPct === null
        ? "There were no clicks in the previous period to compare with."
        : d.clicksPct >= 0
          ? `Clicks rose ${d.clicksPct}%; there is no drop to explain.`
          : `Clicks changed ${d.clicksPct}%, which is within normal noise.`;
    return [{ cause: "no_drop", evidence }];
  }
  const signals: DropSignal[] = [];
  const impPct = d.impressionsPct ?? 0;
  const ctrPct = previous.ctr ? ((current.ctr - previous.ctr) / previous.ctr) * 100 : 0;
  const ly = opts.lastYear;
  const lyPct = ly && ly.previous.clicks ? ((ly.current.clicks - ly.previous.clicks) / ly.previous.clicks) * 100 : undefined;
  if (lyPct !== undefined && lyPct <= d.clicksPct / 2) {
    signals.push({
      cause: "demand_or_seasonal",
      evidence: `The same two periods last year also dropped ${round(lyPct, 1)}% in clicks, so much of this ${d.clicksPct}% drop is likely seasonal.`,
    });
  }
  if (d.position >= 1) {
    signals.push({ cause: "ranking", evidence: `Average position worsened by ${d.position} (${previous.position} → ${current.position}).` });
  }
  if (impPct <= -15 && Math.abs(d.position) < 1 && !signals.some((s) => s.cause === "demand_or_seasonal")) {
    signals.push({
      cause: opts.pageLoss && opts.pageLoss.topShare >= 0.6 ? "coverage" : "demand_or_seasonal",
      evidence:
        opts.pageLoss && opts.pageLoss.topShare >= 0.6
          ? `Impressions fell ${impPct}% with steady position, and a few pages carry most of the loss: check they are still indexed and live.`
          : `Impressions fell ${impPct}% with steady position across many pages: less search demand, or results moved to SERP features.`,
    });
  }
  if (ctrPct <= -15 && Math.abs(d.position) < 0.5) {
    signals.push({
      cause: "ctr",
      evidence: `CTR fell ${round(ctrPct, 1)}% at a steady position: a SERP feature (AI Overview, ads, snippets) or a worse title/description is taking clicks.`,
    });
  }
  if (opts.pageLoss && opts.pageLoss.topShare >= 0.6 && !signals.some((s) => s.cause === "coverage")) {
    signals.push({
      cause: "concentrated",
      evidence: `The top ${opts.pageLoss.count} pages explain ${round(opts.pageLoss.topShare * 100, 0)}% of lost clicks: fix those pages first.`,
    });
  }
  return signals;
}

/** A Google Search Status Dashboard incident (core/spam update, indexing or serving issue). */
export interface SearchIncident {
  name: string;
  begin: string;
  end?: string;
  products: string[];
}

/** Incidents overlapping [from, to] (YYYY-MM-DD), each with the days between its start and the drop. */
export function incidentsNear(incidents: SearchIncident[], from: string, to: string, dropDate?: string) {
  const lo = parse(from);
  const hi = parse(to) + DAY;
  return incidents
    .filter((i) => Date.parse(i.begin) < hi && (i.end ? Date.parse(i.end) : Infinity) >= lo)
    .sort((a, b) => Date.parse(a.begin) - Date.parse(b.begin))
    .map((i) => ({
      ...i,
      ...(dropDate ? { daysFromStartToDrop: Math.round((parse(dropDate) - Date.parse(i.begin.slice(0, 10) + "T00:00:00Z")) / DAY) } : {}),
    }));
}

/** A crawled page as linkOpportunities needs it. */
export interface LinkPage {
  url: string;
  inlinks: number;
  depth: number;
  outlinks: string[];
}

/**
 * Pages Google already shows (impressions, position minPosition..maxPosition) that have
 * few internal links, each with pages to link from: pages ranking for the same queries
 * that do not link to it yet, ordered by clicks. Expects pageQueryRows keys [page, query].
 */
export function linkOpportunities(
  pages: LinkPage[],
  pageQueryRows: Row[],
  opts: { minImpressions: number; minPosition: number; maxPosition: number; maxInlinks: number; sourcesPerPage: number; limit: number },
) {
  const strip = (u: string) => (u.endsWith("/") ? u.slice(0, -1) : u);
  const crawled = new Map(pages.map((p) => [strip(p.url), p]));
  const byPage = new Map<string, { m: Row[]; queries: Map<string, Metrics> }>();
  const byQuery = new Map<string, Map<string, Metrics>>();
  for (const r of pageQueryRows) {
    const [page, query] = r.keys ?? [];
    if (!page || !query) continue;
    const p = strip(page);
    const m = metrics(r);
    const entry = byPage.get(p) ?? { m: [] as Row[], queries: new Map<string, Metrics>() };
    entry.m.push(r);
    entry.queries.set(query, m);
    byPage.set(p, entry);
    const q = byQuery.get(query) ?? new Map<string, Metrics>();
    q.set(p, m);
    byQuery.set(query, q);
  }
  const pageClicks = new Map([...byPage].map(([p, e]) => [p, aggregate(e.m).clicks]));
  const out = [];
  for (const [url, entry] of byPage) {
    const page = crawled.get(url);
    if (!page) continue;
    const total = aggregate(entry.m);
    if (total.impressions < opts.minImpressions || total.position < opts.minPosition || total.position > opts.maxPosition) continue;
    if (page.inlinks > opts.maxInlinks) continue;
    const topQueries = [...entry.queries].sort((a, b) => b[1].impressions - a[1].impressions).slice(0, 5);
    const sources = new Map<string, { shared: string[]; clicks: number }>();
    for (const [query] of topQueries) {
      for (const [other] of byQuery.get(query) ?? []) {
        if (other === url) continue;
        const src = crawled.get(other);
        if (!src || src.outlinks.some((l) => strip(l) === url)) continue;
        const s = sources.get(other) ?? { shared: [], clicks: pageClicks.get(other) ?? 0 };
        s.shared.push(query);
        sources.set(other, s);
      }
    }
    out.push({
      url: page.url,
      ...total,
      inlinks: page.inlinks,
      depth: page.depth,
      topQueries: topQueries.map(([q, m]) => ({ query: q, impressions: m.impressions, position: m.position })),
      suggestedAnchor: topQueries[0]?.[0],
      linkFrom: [...sources]
        .sort((a, b) => b[1].shared.length - a[1].shared.length || b[1].clicks - a[1].clicks)
        .slice(0, opts.sourcesPerPage)
        .map(([u, s]) => ({ url: crawled.get(u)!.url, sharedQueries: s.shared, clicks: s.clicks })),
    });
  }
  return out.sort((a, b) => b.impressions - a.impressions).slice(0, opts.limit);
}

/** Least-squares slope and R² of ys against 0..n-1. */
function trend(ys: number[]) {
  const n = ys.length;
  const mx = (n - 1) / 2;
  const my = ys.reduce((a, b) => a + b, 0) / n;
  let sxy = 0;
  let sxx = 0;
  let syy = 0;
  for (let i = 0; i < n; i++) {
    sxy += (i - mx) * (ys[i] - my);
    sxx += (i - mx) ** 2;
    syy += (ys[i] - my) ** 2;
  }
  const slope = sxx ? sxy / sxx : 0;
  return { slope, r2: sxx && syy ? (sxy * sxy) / (sxx * syy) : 0 };
}

/**
 * Pages whose clicks fall steadily across months (a trend line, not one sudden drop).
 * `months` holds one list of page rows (keys [page]) per month, oldest first.
 * declinePct compares the first and last third of the months; steadiness is the trend's R².
 */
export function contentDecay(
  months: { month: string; rows: Row[] }[],
  opts: { minClicks: number; minDeclinePct: number; minSteadiness: number; limit: number },
) {
  const pages = new Map<string, Metrics[]>();
  months.forEach(({ rows }, i) => {
    for (const r of rows) {
      const page = r.keys?.[0];
      if (!page) continue;
      const series = pages.get(page) ?? months.map(() => metrics());
      series[i] = metrics(r);
      pages.set(page, series);
    }
  });
  const third = Math.max(1, Math.floor(months.length / 3));
  const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
  const out = [];
  for (const [url, series] of pages) {
    const clicks = series.map((m) => m.clicks);
    const early = mean(clicks.slice(0, third));
    const late = mean(clicks.slice(-third));
    if (early < opts.minClicks || late >= early) continue;
    const declinePct = round(((late - early) / early) * 100, 1);
    const t = trend(clicks);
    if (-declinePct < opts.minDeclinePct || t.slope >= 0 || t.r2 < opts.minSteadiness) continue;
    const ranked = series.filter((m) => m.impressions > 0);
    const first = ranked[0];
    const last = ranked[ranked.length - 1];
    const earlyImp = mean(series.slice(0, third).map((m) => m.impressions));
    const lateImp = mean(series.slice(-third).map((m) => m.impressions));
    out.push({
      url,
      declinePct,
      clicksLostPerMonth: round(early - late, 1),
      steadiness: round(t.r2, 2),
      impressionsChangePct: earlyImp ? round(((lateImp - earlyImp) / earlyImp) * 100, 1) : null,
      positionChange: first && last ? round(last.position - first.position, 2) : null,
      clicksByMonth: Object.fromEntries(months.map((m, i) => [m.month, clicks[i]])),
    });
  }
  return out.sort((a, b) => b.clicksLostPerMonth - a.clicksLostPerMonth).slice(0, opts.limit);
}

/** The `count` full calendar months ending with `endMonth` (YYYY-MM), oldest first, as date ranges. */
export function monthRanges(endMonth: string, count: number) {
  const [y, m] = endMonth.split("-").map(Number);
  if (!y || !m || m > 12) throw new Error(`Invalid month ${endMonth}; use YYYY-MM`);
  return Array.from({ length: count }, (_, i) => {
    const start = new Date(Date.UTC(y, m - 1 - (count - 1 - i), 1));
    const end = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 0));
    return { month: fmt(start.getTime()).slice(0, 7), startDate: fmt(start.getTime()), endDate: fmt(end.getTime()) };
  });
}

/** Last full month whose data is final (GSC lags ~3 days), as YYYY-MM. */
export function lastCompleteMonth(now = Date.now()): string {
  const d = new Date(now - 3 * DAY);
  return fmt(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 1, 1)).slice(0, 7);
}
