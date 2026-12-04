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
