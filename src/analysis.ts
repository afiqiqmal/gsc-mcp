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
    ctr: round(row?.ctr ?? 0),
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

/** Expects rows with keys [query, page]. */
export function cannibalization(rows: Row[], opts: { minImpressions: number; limit: number }) {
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
      return {
        query,
        totalImpressions: total,
        totalClicks: pages.reduce((s, p) => s + p.m.clicks, 0),
        pages: pages
          .sort((a, b) => b.m.impressions - a.m.impressions)
          .map((p) => ({ page: p.page, impressionShare: round(p.m.impressions / total, 3), ...p.m })),
      };
    })
    .sort((a, b) => b.totalImpressions - a.totalImpressions)
    .slice(0, opts.limit);
}
