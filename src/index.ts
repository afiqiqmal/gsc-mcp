#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { searchconsole } from "@googleapis/searchconsole";
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import {
  aggregate,
  biggestLosses,
  brandSplit,
  changePoint,
  classifyDrop,
  type DropSignal,
  incidentsNear,
  linkOpportunities,
  type SearchIncident,
  shiftDate,
  cannibalization,
  compactRows,
  contentDecay,
  lastCompleteMonth,
  monthRanges,
  ctrAnomalies,
  compareRows,
  diff,
  hiddenQueries,
  metrics,
  previousPeriod,
  quickWins,
  regroup,
  sortRows,
  toCsv,
  topWithOthers,
  type Row,
  wilson95,
} from "./analysis.js";
import { AUTH_COMMAND, type Credentials, defaultKeyFile, findKeyFile, loadCredentials, runAuthFlow } from "./auth.js";
import { crawl } from "./crawl.js";
import {
  collectSitemapUrls,
  GOOGLEBOT_UA,
  mapLimit,
  parseBody,
  parseHead,
  propertyScope,
  robotsAllows,
  sample,
  scopedFetch,
} from "./web.js";

const readOnly = process.env.GSC_READONLY === "true";
const keyFile = findKeyFile();

if (process.argv[2] === "auth") {
  try {
    await runAuthFlow(keyFile, readOnly);
    process.exit(0);
  } catch (err) {
    console.error(`gsc-mcp auth: ${(err as Error).message}`);
    process.exit(1);
  }
}

if (!keyFile) {
  console.error(
    `gsc-mcp: no key found. Put a service-account key or an OAuth client JSON at ${defaultKeyFile}, or set GSC_KEY_FILE to its path. Setup: https://github.com/afiqiqmal/gsc-mcp#setup`,
  );
  process.exit(1);
}

let credentials: Credentials;
try {
  credentials = loadCredentials(keyFile, readOnly);
} catch (err) {
  console.error(`gsc-mcp: ${(err as Error).message}`);
  process.exit(1);
}

const gsc = searchconsole({ version: "v1", auth: credentials.client });
const psiAuth = credentials.psiClient;
const psiKey = process.env.PAGESPEED_API_KEY ?? process.env.GOOGLE_API_KEY;

async function psiRequest(params: Record<string, string>, timeoutMs: number) {
  const api = new URL("https://www.googleapis.com/pagespeedonline/v5/runPagespeed");
  for (const [k, v] of Object.entries(params)) api.searchParams.set(k, v);
  if (psiKey) api.searchParams.set("key", psiKey);
  const headers: Record<string, string> = psiKey ? {} : { Authorization: `Bearer ${(await psiAuth.getAccessToken()).token}` };
  const res = await fetch(api, { headers, signal: AbortSignal.timeout(timeoutMs) });
  return { status: res.status, data: (await res.json()) as Record<string, unknown> & { error?: { message?: string } } };
}

/** How to fix a PageSpeed API error that isn't about the page itself; undefined otherwise. */
function psiFix(status: number, message = ""): string | undefined {
  const project = credentials.projectId ?? "your project";
  const enable = `enable the PageSpeed Insights API for project ${project}: https://console.cloud.google.com/apis/library/pagespeedonline.googleapis.com?project=${project}`;
  const useKey =
    "or create an API key (APIs & Services → Credentials → Create credentials → API key, restricted to PageSpeed Insights API) and add it to the server as PAGESPEED_API_KEY";
  if (status === 403 && /has not been used|is disabled|SERVICE_DISABLED/i.test(message)) {
    return psiKey ? `PageSpeed Insights API is disabled for this API key's project. Enable it there.` : `To use page_speed, ${enable}, ${useKey}.`;
  }
  if (status === 429) return `PageSpeed quota used up. Wait, or ${psiKey ? "raise the key's quota" : `${enable}, ${useKey}`}.`;
  if (status === 400 && /API key not valid/i.test(message)) return "PAGESPEED_API_KEY is not a valid API key.";
  return undefined;
}

/** Quick startup check (an invalid URL is rejected with 400 when the API is usable) so the tool description can warn before a call fails. */
async function probePageSpeed(): Promise<string | undefined> {
  try {
    const { status, data } = await psiRequest({ url: "invalid" }, 3000);
    return psiFix(status, data.error?.message);
  } catch {
    return undefined;
  }
}
const pageSpeedProblem = await probePageSpeed();

const server = new McpServer({ name: "gsc-mcp", version: "0.5.0" });

const exportDir = () => process.env.GSC_EXPORT_DIR ?? join(tmpdir(), "gsc-mcp-exports");
const AUTO_EXPORT_CHARS = 100_000;

function writeExport(name: string, ext: "csv" | "json", content: string): string {
  const dir = exportDir();
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${name}-${new Date().toISOString().replace(/[:.]/g, "-")}.${ext}`);
  writeFileSync(file, content);
  return file;
}

/** Results too large for the conversation go to a file; the reply gives its path. */
const ok = (data: unknown) => {
  let text = JSON.stringify(data ?? { ok: true });
  if (text.length > AUTO_EXPORT_CHARS) {
    const file = writeExport("result", "json", text);
    text = JSON.stringify({
      exported: file,
      chars: text.length,
      note: `Result was over ${AUTO_EXPORT_CHARS} characters, so it was written to this file. Use smaller limits, compact, dateGrain or pageGroup to get it inline.`,
    });
  }
  return { content: [{ type: "text" as const, text }] };
};

async function run(fn: () => Promise<unknown>) {
  try {
    return ok(await fn());
  } catch (err) {
    const e = err as { code?: number; message?: string };
    const message = e.message ?? String(err);
    const hint = /invalid_grant/.test(message) ? ` Sign-in expired or was revoked: run ${AUTH_COMMAND}, then restart the MCP client.` : "";
    return {
      isError: true,
      content: [{ type: "text" as const, text: `${e.code ? `Google API error ${e.code}` : "Error"}: ${message}${hint}` }],
    };
  }
}

const siteUrl = z
  .string()
  .describe('Property as shown in Search Console, e.g. "https://example.com/" or "sc-domain:example.com"');
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD");
const dimension = z.enum(["date", "query", "page", "country", "device", "searchAppearance"]);
const searchType = z.enum(["web", "image", "video", "news", "discover", "googleNews"]).optional();
const filters = z
  .array(
    z.object({
      dimension: z.enum(["query", "page", "country", "device", "searchAppearance"]),
      operator: z.enum(["equals", "notEquals", "contains", "notContains", "includingRegex", "excludingRegex"]),
      expression: z.string(),
    }),
  )
  .optional()
  .describe("ANDed filters");
const dataState = z
  .enum(["final", "all"])
  .optional()
  .describe('"final" (default) = finalized data only; "all" = include fresh data, matches the dashboard');

interface QueryOptions {
  startDate: string;
  endDate: string;
  dimensions?: string[];
  type?: string;
  filters?: z.infer<typeof filters>;
  dataState?: string;
  rowLimit?: number;
  startRow?: number;
}

async function query(siteUrl: string, { filters, ...body }: QueryOptions) {
  const res = await gsc.searchanalytics.query({
    siteUrl,
    requestBody: { ...body, dimensionFilterGroups: filters?.length ? [{ groupType: "and", filters }] : undefined },
  });
  return res.data;
}

const rows = async (siteUrl: string, opts: QueryOptions): Promise<Row[]> => (await query(siteUrl, opts)).rows ?? [];

const API_PAGE = 25_000;

/** Pages through the 25k-row API limit. `complete` is false if maxRows cut it short. */
async function allRows(siteUrl: string, opts: QueryOptions, maxRows = 100_000) {
  const out: Row[] = [];
  let aggregation: string | null | undefined;
  for (let startRow = 0; startRow < maxRows; startRow += API_PAGE) {
    const page = await query(siteUrl, { ...opts, rowLimit: Math.min(API_PAGE, maxRows - startRow), startRow });
    aggregation ??= page.responseAggregationType;
    out.push(...(page.rows ?? []));
    if ((page.rows?.length ?? 0) < API_PAGE) return { rows: out, complete: true, aggregation };
  }
  return { rows: out, complete: false, aggregation };
}

const pageGroup = z
  .enum(["url", "host", "pathPrefix", "regex"])
  .default("url")
  .describe('With the page dimension: "host" = one row per (sub)domain, "pathPrefix" = one row per path prefix (see pathDepth), "regex" = one row per pageRegex match');
const pageRegex = z
  .string()
  .optional()
  .describe('For pageGroup "regex": rows are grouped by the first capture group, e.g. "/(moe-school|en/moe-school)/"; non-matching pages become "(other)"');

function compile(pattern: string | undefined, label: string): RegExp | undefined {
  if (pattern === undefined) return undefined;
  try {
    return new RegExp(pattern, "i");
  } catch (err) {
    throw new Error(`Invalid ${label}: ${(err as Error).message}`);
  }
}
const pathDepth = z.number().int().min(0).max(10).default(1).describe('Segments kept for pathPrefix: 1 makes /moe-school/a/b → host/moe-school/');

const summarizeInspection = (url: string, result: unknown) => {
  const idx = (result as { indexStatusResult?: Record<string, string> } | undefined)?.indexStatusResult;
  return {
    url,
    verdict: idx?.verdict,
    coverageState: idx?.coverageState,
    indexingState: idx?.indexingState,
    robotsTxtState: idx?.robotsTxtState,
    pageFetchState: idx?.pageFetchState,
    lastCrawlTime: idx?.lastCrawlTime,
    userCanonical: idx?.userCanonical,
    googleCanonical: idx?.googleCanonical,
    canonicalMismatch: !!idx?.userCanonical && !!idx?.googleCanonical && idx.userCanonical !== idx.googleCanonical,
  };
};

async function inspect(siteUrl: string, url: string, languageCode?: string) {
  try {
    const res = await gsc.urlInspection.index.inspect({ requestBody: { siteUrl, inspectionUrl: url, languageCode } });
    return summarizeInspection(url, res.data.inspectionResult);
  } catch (err) {
    const e = err as { code?: number; message?: string };
    return { url, error: `${e.code ?? ""} ${e.message ?? String(err)}`.trim() };
  }
}

const homeUrl = (siteUrl: string) =>
  siteUrl.startsWith("sc-domain:") ? `https://${siteUrl.slice("sc-domain:".length)}/` : `${new URL(siteUrl).origin}/`;

/** robots.txt bodies per origin, fetched once; "" when missing or unreachable. */
function robotsFetcher(inScope: (u: URL) => boolean, userAgent?: string) {
  const cache = new Map<string, Promise<string>>();
  return (origin: string) => {
    if (!cache.has(origin)) {
      cache.set(
        origin,
        scopedFetch(`${origin}/robots.txt`, inScope, { maxBytes: 600_000, userAgent }).then(
          (r) => (r.status >= 200 && r.status < 300 ? r.body : ""),
          () => "",
        ),
      );
    }
    return cache.get(origin)!;
  };
}

/** Sitemaps submitted in Search Console and those declared in the site's robots.txt. */
async function discoverSitemaps(siteUrl: string) {
  const inScope = propertyScope(siteUrl);
  const [list, robots] = await Promise.all([
    gsc.sitemaps.list({ siteUrl }),
    robotsFetcher(inScope)(new URL(homeUrl(siteUrl)).origin),
  ]);
  const submitted = (list.data.sitemap ?? []).map((s) => s.path ?? "").filter(Boolean);
  const declared = [...robots.matchAll(/^\s*sitemap\s*:\s*(\S+)/gim)].map((m) => m[1]);
  return { submitted, declared };
}

async function sitemapRoots(siteUrl: string, sitemapUrl?: string): Promise<string[]> {
  if (sitemapUrl) return [sitemapUrl];
  const { submitted, declared } = await discoverSitemaps(siteUrl);
  const roots = [...new Set([...submitted, ...declared])];
  if (!roots.length) throw new Error("No sitemaps in Search Console or robots.txt; pass sitemapUrl");
  return roots;
}

/** Fetches each URL and labels it ok, redirect, 4xx, 5xx or error. */
function checkLive(siteUrl: string, urls: string[], ua?: string) {
  const inScope = propertyScope(siteUrl);
  return mapLimit(urls, 4, async (url) => {
    try {
      const res = await scopedFetch(url, inScope, { maxBytes: 5_000_000, userAgent: ua });
      const verdict = res.status >= 500 ? "5xx" : res.status >= 400 ? "4xx" : res.redirects.length ? "redirect" : "ok";
      return { verdict, status: res.status as number | undefined, ...(res.redirects.length ? { finalUrl: res.url } : {}) };
    } catch (err) {
      const message = (err as Error).message;
      const offsite = message.includes("outside this Search Console property");
      return { verdict: offsite ? "redirect" : "error", status: undefined, error: message };
    }
  });
}

const STATUS_FEED = "https://status.search.google.com/incidents.json";

/** Google Search Status Dashboard incidents (about the last year); throws when unreachable. */
async function searchIncidents(): Promise<SearchIncident[]> {
  const res = await fetch(STATUS_FEED, { signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`status dashboard returned ${res.status}`);
  const list = (await res.json()) as { external_desc?: string; begin?: string; end?: string; affected_products?: { title?: string }[] }[];
  return list
    .filter((i) => i.begin)
    .map((i) => ({
      name: i.external_desc ?? "",
      begin: i.begin!,
      ...(i.end ? { end: i.end } : {}),
      products: (i.affected_products ?? []).map((p) => p.title ?? "").filter(Boolean),
    }));
}

const userAgent = z
  .enum(["default", "googlebot"])
  .default("default")
  .describe('"googlebot" sends Googlebot\'s user agent; sites that verify Googlebot by IP may still treat it differently');
const uaString = (ua: "default" | "googlebot") => (ua === "googlebot" ? GOOGLEBOT_UA : undefined);

server.registerTool(
  "list_sites",
  { description: "List Search Console properties this account can access, with permission level." },
  () => run(async () => (await gsc.sites.list()).data.siteEntry ?? []),
);

server.registerTool(
  "search_analytics",
  {
    description:
      "Query search performance (clicks, impressions, CTR, position). Data lags ~2-3 days and covers ~16 months. For long ranges use dateGrain week/month and compact to keep results small; top folds the tail into an (others) row; exportFormat writes every row to a file. With the query dimension, also reports the share of hidden (anonymized) queries. brandRegex adds a brand vs non-brand split.",
    inputSchema: {
      siteUrl,
      startDate: date,
      endDate: date,
      dimensions: z.array(dimension).optional().describe("Group by these dimensions"),
      type: searchType,
      filters,
      dataState,
      dateGrain: z.enum(["day", "week", "month"]).default("day").describe("With the date dimension: bucket by ISO week (Monday) or month"),
      pageGroup,
      pathDepth,
      pageRegex,
      top: z.number().int().min(1).max(1000).optional().describe("Return the top N rows plus one (others) row summing the rest"),
      brandRegex: z.string().optional().describe('Adds brandSplit: queries matching this (case-insensitive) vs the rest, e.g. "skool ?bee|school ?bee"'),
      compact: z.boolean().default(false).describe("Return {columns, rows: [[...]]} with rounded numbers; much smaller"),
      exportFormat: z.enum(["csv", "json"]).optional().describe("Write all rows to a file and return its path"),
      rowLimit: z.number().int().min(1).max(25000).default(100),
      startRow: z.number().int().min(0).default(0),
    },
  },
  ({ siteUrl, dateGrain, pageGroup, pathDepth, pageRegex, top, brandRegex, compact, exportFormat, rowLimit, startRow, ...opts }) =>
    run(async () => {
      const dims = opts.dimensions ?? [];
      const regex = compile(pageRegex, "pageRegex");
      const brand = compile(brandRegex, "brandRegex");
      if (pageGroup === "regex" && !regex) throw new Error('pageGroup "regex" needs pageRegex');
      const regrouping = (dateGrain !== "day" && dims.includes("date")) || (pageGroup !== "url" && dims.includes("page"));
      // The hidden-query share needs every query row, so fetch them all but return only rowLimit.
      const wantsHidden = dims.includes("query") && !dims.includes("page");
      const onlyQuery = dims.length === 1 && dims[0] === "query";
      let result: Row[];
      let aggregation: string | null | undefined;
      let hidden;
      let others = 0;
      let exported: string | undefined;
      let total: Row[] | undefined;
      let queryRows: Row[] | undefined;
      if (regrouping || wantsHidden || top || exportFormat) {
        const all = await allRows(siteUrl, opts);
        if (wantsHidden || brand) total = await rows(siteUrl, { ...opts, dimensions: [] });
        const list = regrouping ? sortRows(regroup(all.rows, dims, { dateGrain, pageGroup, pathDepth, regex }), dims) : all.rows;
        if (top) {
          const t = topWithOthers(list, dims, top);
          result = t.rows;
          others = t.othersCount;
        } else {
          result = list.slice(startRow, startRow + rowLimit);
        }
        aggregation = all.aggregation;
        if (wantsHidden) hidden = hiddenQueries(total?.[0], all.rows, all.complete);
        if (onlyQuery) queryRows = all.rows;
        if (exportFormat) {
          const table = compactRows(list, dims);
          exported = writeExport(
            "search-analytics",
            exportFormat,
            exportFormat === "csv" ? toCsv(table.columns, table.rows) : JSON.stringify(table),
          );
        }
      } else {
        const data = await query(siteUrl, { ...opts, rowLimit, startRow });
        result = data.rows ?? [];
        aggregation = data.responseAggregationType;
      }
      let brandResult;
      if (brand) {
        queryRows ??= (await allRows(siteUrl, { ...opts, dimensions: ["query"] })).rows;
        total ??= await rows(siteUrl, { ...opts, dimensions: [] });
        brandResult = brandSplit(queryRows, brand, total[0]);
      }
      return {
        responseAggregationType: aggregation,
        ...(regrouping ? { regrouped: { dateGrain, pageGroup, pathDepth, ...(pageRegex ? { pageRegex } : {}) } } : {}),
        ...(exported ? { exported } : {}),
        ...(compact ? compactRows(result, dims) : { rows: result }),
        ...(others ? { othersCount: others } : {}),
        ...(hidden ? { hiddenQueries: hidden } : {}),
        ...(brandResult ? { brandSplit: brandResult } : {}),
      };
    }),
);

server.registerTool(
  "inspect_url",
  {
    description: "Inspect a URL's index status, coverage, canonical, mobile usability and rich results. Quota: 2000/day per property.",
    inputSchema: {
      siteUrl,
      inspectionUrl: z.string().url().describe("Full URL to inspect; must belong to siteUrl"),
      languageCode: z.string().optional().describe("e.g. en-US"),
    },
  },
  (args) => run(async () => (await gsc.urlInspection.index.inspect({ requestBody: args })).data.inspectionResult),
);

server.registerTool(
  "compare_periods",
  {
    description:
      "Compare performance between two date ranges (e.g. month-over-month, year-over-year). Returns totals with deltas, and per-dimension rows sorted by biggest click change. Negative position delta = ranking improved.",
    inputSchema: {
      siteUrl,
      startDate: date.describe("Current period start"),
      endDate: date.describe("Current period end"),
      previousStartDate: date.optional().describe("Defaults to the same-length period right before startDate"),
      previousEndDate: date.optional(),
      dimensions: z.array(dimension).optional().describe('e.g. ["query"] or ["page"]; omit for totals only'),
      type: searchType,
      filters,
      dataState,
      pageGroup,
      pathDepth,
      pageRegex,
      limit: z.number().int().min(1).max(1000).default(50).describe("Max rows returned"),
    },
  },
  ({ siteUrl, startDate, endDate, previousStartDate, previousEndDate, dimensions, pageGroup, pathDepth, pageRegex, limit, ...shared }) =>
    run(async () => {
      const regex = compile(pageRegex, "pageRegex");
      if (pageGroup === "regex" && !regex) throw new Error('pageGroup "regex" needs pageRegex');
      if (!!previousStartDate !== !!previousEndDate) throw new Error("Give both previousStartDate and previousEndDate, or neither");
      const previous = previousStartDate
        ? { startDate: previousStartDate, endDate: previousEndDate! }
        : previousPeriod(startDate, endDate);
      const current = { startDate, endDate };
      const [curTotal, prevTotal, curRows, prevRows] = await Promise.all([
        rows(siteUrl, { ...shared, ...current }),
        rows(siteUrl, { ...shared, ...previous }),
        dimensions?.length ? allRows(siteUrl, { ...shared, ...current, dimensions }) : undefined,
        dimensions?.length ? allRows(siteUrl, { ...shared, ...previous, dimensions }) : undefined,
      ]);
      const group = (r?: { rows: Row[] }) =>
        regroup(r?.rows ?? [], dimensions ?? [], { dateGrain: "day", pageGroup, pathDepth, regex });
      const c = metrics(curTotal[0]);
      const p = metrics(prevTotal[0]);
      return {
        current: { ...current, ...c },
        previous: { ...previous, ...p },
        delta: diff(c, p),
        ...(dimensions?.length
          ? {
              dimensions,
              rows: compareRows(group(curRows), group(prevRows), limit),
              ...(curRows?.complete && prevRows?.complete ? {} : { note: "Over 100k rows; least-clicked rows were not compared" }),
            }
          : {}),
      };
    }),
);

server.registerTool(
  "batch_inspect_urls",
  {
    description:
      "Inspect up to 10 URLs at once and summarize verdict, coverage, last crawl and canonical mismatch. Each URL counts toward the 2000/day quota.",
    inputSchema: {
      siteUrl,
      urls: z.array(z.string().url()).min(1).max(10),
      languageCode: z.string().optional(),
    },
  },
  ({ siteUrl, urls, languageCode }) => run(() => Promise.all(urls.map((url) => inspect(siteUrl, url, languageCode)))),
);

server.registerTool(
  "quick_wins",
  {
    description:
      "Find queries (or query+page pairs) ranking just off the top with many impressions: best candidates to improve. Sorted by impressions.",
    inputSchema: {
      siteUrl,
      startDate: date,
      endDate: date,
      byPage: z.boolean().default(false).describe("Group by query+page instead of query"),
      minPosition: z.number().min(1).default(4),
      maxPosition: z.number().min(1).default(20),
      minImpressions: z.number().int().min(0).default(100),
      maxCtr: z.number().min(0).max(1).optional().describe("e.g. 0.02 for 2%"),
      type: searchType,
      filters,
      dataState,
      limit: z.number().int().min(1).max(1000).default(50),
    },
  },
  ({ siteUrl, byPage, minPosition, maxPosition, minImpressions, maxCtr, limit, ...opts }) =>
    run(async () => {
      const { rows: data } = await allRows(siteUrl, { ...opts, dimensions: byPage ? ["query", "page"] : ["query"] });
      return quickWins(data, { minPosition, maxPosition, minImpressions, maxCtr, limit });
    }),
);

server.registerTool(
  "cannibalization",
  {
    description:
      "Find queries where 2+ of your pages compete for impressions. Sorted by total impressions; each page shows its share.",
    inputSchema: {
      siteUrl,
      startDate: date,
      endDate: date,
      minImpressions: z.number().int().min(0).default(10).describe("Ignore pages below this per query"),
      maxPagesPerQuery: z.number().int().min(2).max(100).default(5).describe("Pages listed per query; the rest are counted in pagesOmitted"),
      type: searchType,
      filters,
      dataState,
      limit: z.number().int().min(1).max(500).default(25),
    },
  },
  ({ siteUrl, minImpressions, maxPagesPerQuery, limit, ...opts }) =>
    run(async () => {
      const { rows: data } = await allRows(siteUrl, { ...opts, dimensions: ["query", "page"] });
      return cannibalization(data, { minImpressions, limit, maxPagesPerQuery });
    }),
);

server.registerTool(
  "list_sitemaps",
  {
    description:
      "List sitemaps submitted for a property, with errors, warnings and submitted URL counts. Google no longer fills the per-sitemap indexed count, so it is left out: use sitemap_index_audit to estimate indexing.",
    inputSchema: { siteUrl },
  },
  ({ siteUrl }) =>
    run(async () =>
      ((await gsc.sitemaps.list({ siteUrl })).data.sitemap ?? []).map((s) => ({
        ...s,
        contents: s.contents?.map(({ indexed: _indexed, ...c }) => c),
      })),
    ),
);

server.registerTool(
  "sitemap_urls",
  {
    description:
      "Read sitemap XML (following sitemap indexes) and list its URLs, filter them, or check whether given URLs are in it. By default reads sitemaps submitted in Search Console and those declared in robots.txt. Only fetches URLs inside the property.",
    inputSchema: {
      siteUrl,
      sitemapUrl: z.string().url().optional().describe("Defaults to sitemaps in Search Console and robots.txt"),
      contains: z.string().optional().describe("Only URLs containing this text, e.g. /moe-school/"),
      check: z.array(z.string().url()).max(500).optional().describe("Report whether each of these URLs is in the sitemaps"),
      limit: z.number().int().min(0).max(1000).default(100).describe("Max URLs listed"),
      offset: z.number().int().min(0).default(0),
    },
  },
  ({ siteUrl, sitemapUrl, contains, check, limit, offset }) =>
    run(async () => {
      const found = await collectSitemapUrls(await sitemapRoots(siteUrl, sitemapUrl), propertyScope(siteUrl));
      const matched = contains ? found.urls.filter((u) => u.includes(contains)) : found.urls;
      const set = new Set(found.urls);
      const variant = (u: string) => (u.endsWith("/") ? u.slice(0, -1) : `${u}/`);
      return {
        sitemaps: found.sitemaps,
        totalUrls: found.urls.length,
        ...(found.truncated ? { truncated: true } : {}),
        matched: matched.length,
        urls: matched.slice(offset, offset + limit),
        ...(check
          ? {
              check: check.map((u) =>
                set.has(u) ? { url: u, inSitemap: true } : set.has(variant(u)) ? { url: u, inSitemap: true, listedAs: variant(u) } : { url: u, inSitemap: false },
              ),
            }
          : {}),
      };
    }),
);

server.registerTool(
  "sitemap_index_audit",
  {
    description:
      "Estimate indexing for many URLs: take URLs from the sitemaps (or from pages with search impressions), inspect a random sample with the URL Inspection API, and total the results by coverage state. Each sampled URL uses 1 of the 2000/day inspection quota; ~2s per URL.",
    inputSchema: {
      siteUrl,
      source: z
        .enum(["sitemap", "searchPages"])
        .default("sitemap")
        .describe('"searchPages" = pages that got impressions in the last 90 days, for pages missing from sitemaps'),
      sitemapUrl: z.string().url().optional().describe("With source sitemap. Defaults to sitemaps in Search Console and robots.txt"),
      contains: z.string().optional().describe("Only sample URLs containing this text, e.g. /moe-school/"),
      sampleSize: z.number().int().min(1).max(200).default(30),
      examplesPerState: z.number().int().min(0).max(10).default(3),
    },
  },
  ({ siteUrl, source, sitemapUrl, contains, sampleSize, examplesPerState }) =>
    run(async () => {
      let found: Awaited<ReturnType<typeof collectSitemapUrls>> | undefined;
      let urls: string[];
      if (source === "sitemap") {
        found = await collectSitemapUrls(await sitemapRoots(siteUrl, sitemapUrl), propertyScope(siteUrl));
        urls = found.urls;
      } else {
        const day = (offset: number) => new Date(Date.now() - offset * 86_400_000).toISOString().slice(0, 10);
        const pages = await allRows(siteUrl, { startDate: day(90), endDate: day(0), dimensions: ["page"], dataState: "all" });
        urls = pages.rows.map((r) => r.keys?.[0]).filter((u): u is string => !!u);
      }
      const pool = contains ? urls.filter((u) => u.includes(contains)) : urls;
      if (!pool.length) throw new Error(`No ${source === "sitemap" ? "sitemap" : "search"} URLs${contains ? ` containing "${contains}"` : ""}`);
      const results = await mapLimit(sample(pool, sampleSize), 5, (u) => inspect(siteUrl, u));
      const byState: Record<string, { count: number; examples: string[] }> = {};
      for (const r of results) {
        const state = "error" in r ? `Error: ${r.error}` : (r.coverageState ?? "Unknown");
        const b = (byState[state] ??= { count: 0, examples: [] });
        b.count++;
        if (b.examples.length < examplesPerState) b.examples.push(r.url);
      }
      const indexed = results.filter((r) => "verdict" in r && r.verdict === "PASS").length;
      return {
        source,
        ...(found ? { sitemaps: found.sitemaps } : {}),
        poolSize: pool.length,
        sampled: results.length,
        indexedShare: Math.round((indexed / results.length) * 1000) / 1000,
        indexedShare95: wilson95(indexed, results.length),
        estimatedIndexed: Math.round((indexed / results.length) * pool.length),
        byCoverageState: Object.fromEntries(Object.entries(byState).sort((a, b) => b[1].count - a[1].count)),
        canonicalMismatches: results.filter((r) => "canonicalMismatch" in r && r.canonicalMismatch).map((r) => r.url),
      };
    }),
);

server.registerTool(
  "check_pages_live",
  {
    description:
      "Fetch live pages (inside the property) and report HTTP status, redirects, X-Robots-Tag, meta robots, canonical, title, meta description, H1 count, word count, internal links, JSON-LD types and validity, html lang, hreflang alternates and the robots.txt verdict for Googlebot. Optionally checks hreflang return links.",
    inputSchema: {
      siteUrl,
      urls: z.array(z.string().url()).min(1).max(10),
      checkHreflangReturnLinks: z.boolean().default(false).describe("Fetch each hreflang alternate and confirm it links back"),
      userAgent,
    },
  },
  ({ siteUrl, urls, checkHreflangReturnLinks, userAgent }) =>
    run(async () => {
      const inScope = propertyScope(siteUrl);
      const ua = uaString(userAgent);
      const robotsFor = robotsFetcher(inScope, ua);
      const fetchHead = async (url: string) => {
        const res = await scopedFetch(url, inScope, { maxBytes: 5_000_000, accept: "text/html,*/*", userAgent: ua });
        const isHtml = (res.headers.get("content-type") ?? "").includes("html");
        return { res, head: isHtml ? parseHead(res.body, res.url) : undefined, body: isHtml ? parseBody(res.body, res.url) : undefined };
      };

      return mapLimit(urls, 3, async (url) => {
        try {
          const { res, head, body } = await fetchHead(url);
          const xRobots = res.headers.get("x-robots-tag") ?? undefined;
          const robotsText = [xRobots ?? "", ...(head?.metaRobots ?? [])].join(" ").toLowerCase();
          const issues: string[] = [];
          const alternates = head?.hreflang ?? [];
          if (alternates.length) {
            if (!alternates.some((a) => a.href === res.url)) issues.push("No self-referencing hreflang");
            if (!alternates.some((a) => a.hreflang.toLowerCase() === "x-default")) issues.push("No x-default");
            const codes = alternates.map((a) => a.hreflang.toLowerCase());
            const dupes = [...new Set(codes.filter((c, i) => codes.indexOf(c) !== i))];
            if (dupes.length) issues.push(`Duplicate hreflang codes: ${dupes.join(", ")}`);
          }
          let returnLinks;
          if (checkHreflangReturnLinks && alternates.length) {
            const targets = alternates.filter((a) => a.href !== res.url).slice(0, 20);
            returnLinks = await mapLimit(targets, 3, async (a) => {
              if (!inScope(new URL(a.href))) return { ...a, skipped: "outside property" };
              try {
                const alt = await fetchHead(a.href);
                const linksBack = !!alt.head?.hreflang.some((h) => h.href === res.url);
                if (!linksBack) issues.push(`${a.href} does not link back`);
                return { ...a, status: alt.res.status, finalUrl: alt.res.url, linksBack };
              } catch (err) {
                return { ...a, error: (err as Error).message };
              }
            });
          }
          const robots = robotsAllows(await robotsFor(new URL(res.url).origin), res.url);
          const internalLinks = body?.links.filter((l) => inScope(new URL(l))).length ?? 0;
          const description = head?.metaDescription;
          if (head) {
            if (!description) issues.push("No meta description");
            else if (description.length > 160) issues.push(`Meta description ${description.length} chars (over ~160 gets cut)`);
            else if (description.length < 50) issues.push(`Meta description only ${description.length} chars`);
            if (!head.title) issues.push("No title");
          }
          if (body) {
            if (body.h1Count !== 1) issues.push(`${body.h1Count} H1 tags`);
            for (const j of body.jsonLd) if (!j.valid) issues.push(`Invalid JSON-LD: ${j.error}`);
          }
          return {
            url,
            status: res.status,
            finalUrl: res.url,
            ...(res.redirects.length ? { redirects: res.redirects } : {}),
            contentType: res.headers.get("content-type"),
            xRobotsTag: xRobots,
            metaRobots: head?.metaRobots ?? [],
            noindex: /noindex|\bnone\b/.test(robotsText),
            canonical: head?.canonical ?? [],
            canonicalIsSelf: head?.canonical.length === 1 ? head.canonical[0] === res.url : undefined,
            title: head?.title,
            metaDescription: description,
            metaDescriptionLength: description?.length,
            h1Count: body?.h1Count,
            wordCount: body?.wordCount,
            internalLinks,
            jsonLd: body?.jsonLd ?? [],
            lang: head?.lang,
            hreflang: alternates,
            ...(returnLinks ? { hreflangReturnLinks: returnLinks } : {}),
            robotsTxt: robots,
            issues: [
              ...(robots.allowed ? [] : [`Blocked by robots.txt (${robots.rule})`]),
              ...((head?.canonical.length ?? 0) > 1 ? ["Multiple canonical tags"] : []),
              ...issues,
            ],
          };
        } catch (err) {
          return { url, error: (err as Error).message };
        }
      });
    }),
);

server.registerTool(
  "lost_pages",
  {
    description:
      "Find pages that had search impressions in the previous period but lost most of them, then fetch each live and flag those now returning 4xx/5xx, redirecting, or unreachable.",
    inputSchema: {
      siteUrl,
      startDate: date.describe("Current period start"),
      endDate: date.describe("Current period end"),
      previousStartDate: date.optional().describe("Defaults to the same-length period right before startDate"),
      previousEndDate: date.optional(),
      minPreviousImpressions: z.number().int().min(0).default(50),
      minDrop: z.number().min(0).max(1).default(0.8).describe("Share of impressions lost to count as a candidate; 1 = only pages with none now"),
      maxChecks: z.number().int().min(1).max(200).default(50).describe("Candidates fetched live, biggest previous impressions first"),
      userAgent,
      type: searchType,
      dataState,
    },
  },
  ({ siteUrl, startDate, endDate, previousStartDate, previousEndDate, minPreviousImpressions, minDrop, maxChecks, userAgent, ...shared }) =>
    run(async () => {
      if (!!previousStartDate !== !!previousEndDate) throw new Error("Give both previousStartDate and previousEndDate, or neither");
      const previous = previousStartDate ? { startDate: previousStartDate, endDate: previousEndDate! } : previousPeriod(startDate, endDate);
      const [cur, prev] = await Promise.all([
        allRows(siteUrl, { ...shared, startDate, endDate, dimensions: ["page"] }),
        allRows(siteUrl, { ...shared, ...previous, dimensions: ["page"] }),
      ]);
      const now = new Map(cur.rows.map((r) => [r.keys?.[0] ?? "", r]));
      const candidates = prev.rows
        .filter((r) => (r.impressions ?? 0) >= minPreviousImpressions)
        .map((r) => ({ url: r.keys?.[0] ?? "", before: metrics(r), after: metrics(now.get(r.keys?.[0] ?? "")) }))
        .filter((c) => c.after.impressions <= c.before.impressions * (1 - minDrop))
        .sort((a, b) => b.before.impressions - a.before.impressions);
      const live = await checkLive(siteUrl, candidates.slice(0, maxChecks).map((c) => c.url), uaString(userAgent));
      const checked = candidates.slice(0, maxChecks).map((c, i) => ({ ...c, ...live[i] }));
      const counts: Record<string, number> = {};
      for (const c of checked) counts[c.verdict] = (counts[c.verdict] ?? 0) + 1;
      return {
        current: { startDate, endDate },
        previous,
        candidates: candidates.length,
        checked: checked.length,
        verdicts: counts,
        broken: checked.filter((c) => c.verdict !== "ok"),
        stillLive: checked.filter((c) => c.verdict === "ok").map((c) => ({ url: c.url, before: c.before.impressions, after: c.after.impressions })),
      };
    }),
);

server.registerTool(
  "unsubmitted_sitemaps",
  {
    description:
      "Compare sitemaps declared in robots.txt (and their child sitemaps) with those submitted in Search Console, and list the ones Search Console doesn't have.",
    inputSchema: { siteUrl },
  },
  ({ siteUrl }) =>
    run(async () => {
      const { submitted, declared } = await discoverSitemaps(siteUrl);
      const found = await collectSitemapUrls([...new Set([...submitted, ...declared])], propertyScope(siteUrl), {
        maxSitemaps: 200,
        maxUrls: 1_000_000,
      });
      const isSubmitted = new Set(submitted);
      const byUrl = new Map(found.sitemaps.map((s) => [s.url, s]));
      const covered = (url: string): boolean => {
        for (let u: string | undefined = url, hops = 0; u && hops < 10; u = byUrl.get(u)?.parent, hops++) {
          if (isSubmitted.has(u)) return true;
        }
        return false;
      };
      return {
        submitted,
        declaredInRobotsTxt: declared,
        notSubmitted: found.sitemaps
          .filter((s) => !covered(s.url))
          .map((s) => ({ url: s.url, urls: s.urls, foundVia: s.parent ?? "robots.txt", ...(s.error ? { error: s.error } : {}) })),
        fetchErrors: found.sitemaps.filter((s) => s.error).map((s) => ({ url: s.url, error: s.error })),
      };
    }),
);

server.registerTool(
  "ctr_anomalies",
  {
    description:
      "Flag pages (or queries) whose CTR is far below this site's own average CTR for the same position, sorted by estimated missed clicks. Usually a title/description or SERP-feature problem.",
    inputSchema: {
      siteUrl,
      startDate: date,
      endDate: date,
      dimension: z.enum(["page", "query"]).default("page"),
      minImpressions: z.number().int().min(0).default(100),
      ratio: z.number().min(0).max(1).default(0.5).describe("Flag when CTR is below this fraction of the expected CTR"),
      excludeRegex: z.string().optional().describe("Skip keys matching this (case-insensitive), e.g. brand queries that inflate the baseline"),
      type: searchType,
      filters,
      dataState,
      limit: z.number().int().min(1).max(500).default(25),
    },
  },
  ({ siteUrl, dimension, minImpressions, ratio, excludeRegex, limit, ...opts }) =>
    run(async () => {
      const exclude = compile(excludeRegex, "excludeRegex");
      const { rows: data } = await allRows(siteUrl, { ...opts, dimensions: [dimension] });
      const kept = exclude ? data.filter((r) => !exclude.test(r.keys?.[0] ?? "")) : data;
      return ctrAnomalies(kept, { minImpressions, ratio, limit });
    }),
);

server.registerTool(
  "crawl_site",
  {
    description:
      "Crawl the property's internal links (breadth-first, depth and page limits, throttled with delayMs and backing off on HTTP 429 using Retry-After) and report status codes, rate-limited pages separately, broken internal links with a page linking to them, pages with few incoming links, noindex/canonicalized pages, and sitemap URLs the crawl never reached (likely orphans). Optionally details specific URLs (depth, incoming links).",
    inputSchema: {
      siteUrl,
      startUrls: z.array(z.string().url()).max(10).optional().describe("Defaults to the property's home page"),
      maxPages: z.number().int().min(1).max(3000).default(300),
      maxDepth: z.number().int().min(0).max(10).default(4),
      delayMs: z.number().int().min(0).max(10_000).default(500).describe("Minimum gap between requests; raised to robots.txt Crawl-delay and doubled on 429"),
      concurrency: z.number().int().min(1).max(6).default(2),
      respectRobots: z.boolean().default(true),
      userAgent,
      compareWithSitemaps: z.boolean().default(true).describe("Report sitemap URLs not found by the crawl"),
      report: z.array(z.string().url()).max(50).optional().describe("URLs to report depth, incoming links and first linking page for"),
      limit: z.number().int().min(1).max(200).default(25).describe("Max entries per list"),
    },
  },
  ({ siteUrl, startUrls, maxPages, maxDepth, delayMs, concurrency, respectRobots, userAgent, compareWithSitemaps, report, limit }) =>
    run(async () => {
      const inScope = propertyScope(siteUrl);
      const result = await crawl(startUrls ?? [homeUrl(siteUrl)], inScope, {
        maxPages,
        maxDepth,
        concurrency,
        delayMs,
        respectRobots,
        userAgent: uaString(userAgent),
      });
      const pages = [...result.pages.values()];
      const fetched = pages.filter((p) => p.status !== undefined || p.error);
      const statusCounts: Record<string, number> = {};
      for (const p of fetched) {
        const k = p.error ? "error" : p.status === 429 ? "429 rate-limited" : `${String(p.status).slice(0, 1)}xx`;
        statusCounts[k] = (statusCounts[k] ?? 0) + 1;
      }
      const variant = (u: string) => (u.endsWith("/") ? u.slice(0, -1) : `${u}/`);
      let sitemapCheck;
      if (compareWithSitemaps) {
        try {
          const sm = await collectSitemapUrls(await sitemapRoots(siteUrl), inScope);
          const missing = sm.urls.filter((u) => !result.pages.has(u) && !result.pages.has(variant(u)));
          sitemapCheck = {
            sitemapUrls: sm.urls.length,
            notReachedByCrawl: missing.length,
            examples: missing.slice(0, limit),
            note: result.complete
              ? "Crawl reached every linked page, so these are likely orphans (no internal links)."
              : "Crawl hit maxPages/maxDepth, so some of these may just be deeper than the crawl went.",
          };
        } catch (err) {
          sitemapCheck = { error: (err as Error).message };
        }
      }
      const lookup = (u: string) => result.pages.get(u) ?? result.pages.get(variant(u));
      const rateLimited = fetched.filter((p) => p.status === 429);
      return {
        complete: result.complete,
        discovered: pages.length,
        fetched: fetched.length,
        statusCounts,
        rateLimit: {
          ...result.rateLimit,
          ...(rateLimited.length
            ? {
                stillRateLimited: rateLimited.length,
                examples: rateLimited.slice(0, limit).map((p) => p.url),
                note: "These returned 429 even after backing off: the server is throttling the crawler, they are not broken. Retry with a higher delayMs and lower concurrency.",
              }
            : {}),
        },
        brokenLinks: fetched
          .filter((p) => ((p.status ?? 0) >= 400 && p.status !== 429) || p.error)
          .slice(0, limit)
          .map((p) => ({ url: p.url, status: p.status, error: p.error, linkedFrom: p.foundOn, inlinks: p.inlinks })),
        fewestInlinks: fetched
          .filter((p) => p.depth > 0 && (p.status ?? 0) < 300)
          .sort((a, b) => a.inlinks - b.inlinks)
          .slice(0, limit)
          .map((p) => ({ url: p.url, inlinks: p.inlinks, depth: p.depth })),
        noindex: fetched.filter((p) => p.noindex).slice(0, limit).map((p) => p.url),
        canonicalizedElsewhere: fetched
          .filter((p) => p.canonical && p.canonical !== (p.finalUrl ?? p.url))
          .slice(0, limit)
          .map((p) => ({ url: p.url, canonical: p.canonical })),
        ...(result.blockedByRobots.length ? { blockedByRobots: result.blockedByRobots.slice(0, limit) } : {}),
        ...(sitemapCheck ? { sitemapCheck } : {}),
        ...(report
          ? {
              report: report.map((u) => {
                const p = lookup(u);
                return p
                  ? { url: u, depth: p.depth, inlinks: p.inlinks, linkedFrom: p.foundOn, status: p.status }
                  : { url: u, found: false };
              }),
            }
          : {}),
      };
    }),
);

server.registerTool(
  "diagnose_drop",
  {
    description:
      "Explain a traffic drop in one call: totals vs the previous period, the day clicks fell, Google updates and incidents around it (from the Google Search Status Dashboard, about the last 12 months), whether the same periods last year dipped too, which pages, queries, devices, countries and search appearances lost the most, and for the pages that lost most their live HTTP status and Google index status. Returns likely causes, strongest first. Uses ~15 Search Analytics queries plus inspectPages URL inspections.",
    inputSchema: {
      siteUrl,
      startDate: date.describe("Current (dropped) period start"),
      endDate: date.describe("Current period end"),
      previousStartDate: date.optional().describe("Defaults to the same-length period right before startDate"),
      previousEndDate: date.optional(),
      type: searchType,
      dataState,
      limit: z.number().int().min(1).max(50).default(10).describe("Losers listed per dimension"),
      inspectPages: z.number().int().min(0).max(20).default(5).describe("Biggest losing pages to fetch live and run URL Inspection on (inspection quota: 2,000/day per property)"),
      userAgent,
    },
  },
  ({ siteUrl, startDate, endDate, previousStartDate, previousEndDate, limit, inspectPages, userAgent, ...shared }) =>
    run(async () => {
      if (!!previousStartDate !== !!previousEndDate) throw new Error("Give both previousStartDate and previousEndDate, or neither");
      const previous = previousStartDate ? { startDate: previousStartDate, endDate: previousEndDate! } : previousPeriod(startDate, endDate);
      const current = { startDate, endDate };
      // 364 days keeps weekdays aligned for the year-ago comparison.
      const yearAgo = (r: { startDate: string; endDate: string }) => ({ startDate: shiftDate(r.startDate, -364), endDate: shiftDate(r.endDate, -364) });
      const dims = ["page", "query", "device", "country", "searchAppearance"] as const;
      const [curTotal, prevTotal, lyCur, lyPrev, daily, incidents, ...byDim] = await Promise.all([
        rows(siteUrl, { ...shared, ...current }),
        rows(siteUrl, { ...shared, ...previous }),
        rows(siteUrl, { ...shared, ...yearAgo(current) }),
        rows(siteUrl, { ...shared, ...yearAgo(previous) }),
        rows(siteUrl, { ...shared, startDate: previous.startDate, endDate, dimensions: ["date"], rowLimit: 1000 }),
        searchIncidents().catch((err: Error) => err),
        ...dims.flatMap((d) => [
          allRows(siteUrl, { ...shared, ...current, dimensions: [d] }),
          allRows(siteUrl, { ...shared, ...previous, dimensions: [d] }),
        ]),
      ]);
      const c = metrics(curTotal[0]);
      const p = metrics(prevTotal[0]);
      const losses = Object.fromEntries(dims.map((d, i) => [d, biggestLosses(byDim[i * 2].rows, byDim[i * 2 + 1].rows, limit)]));
      const drop = changePoint(daily);
      const lastYear = lyPrev[0] ? { current: metrics(lyCur[0]), previous: metrics(lyPrev[0]) } : undefined;
      const signals: DropSignal[] = classifyDrop(c, p, { lastYear, pageLoss: { topShare: losses.page.topShare, count: limit } });

      const nearby = incidents instanceof Error ? undefined : incidentsNear(incidents, previous.startDate, endDate, drop?.date);
      const update = nearby?.find(
        (i) => i.products.includes("Ranking") && i.daysFromStartToDrop !== undefined && i.daysFromStartToDrop >= -3 && i.daysFromStartToDrop <= 21,
      );
      if (update && signals[0]?.cause !== "no_drop") {
        signals.unshift({
          cause: "google_update",
          evidence: `Clicks fell around ${drop!.date}, ${update.daysFromStartToDrop} days after the ${update.name} started (${update.begin.slice(0, 10)}).`,
        });
      }

      const topPages = losses.page.rows.slice(0, inspectPages).map((r) => String(r.keys[0]));
      const [live, index] = await Promise.all([
        checkLive(siteUrl, topPages, uaString(userAgent)),
        mapLimit(topPages, 2, (u) => inspect(siteUrl, u)),
      ]);
      const pageChecks = topPages.map((url, i) => ({ url, live: live[i], index: index[i] }));
      const problems = pageChecks.filter(
        (x) => x.live.verdict !== "ok" || ("verdict" in x.index && x.index.verdict && x.index.verdict !== "PASS") || ("canonicalMismatch" in x.index && x.index.canonicalMismatch),
      );
      if (problems.length && signals[0]?.cause !== "no_drop") {
        signals.unshift({
          cause: "page_problems",
          evidence: `${problems.length} of the ${pageChecks.length} biggest losing pages are broken, redirecting, not indexed, or canonicalized elsewhere: ${problems.map((x) => x.url).join(", ")}.`,
        });
      }
      return {
        current: { ...current, ...c },
        previous: { ...previous, ...p },
        delta: diff(c, p),
        likelyCauses: signals,
        dropStartedAround: drop ?? "no clear drop day (too few days, or under 3 clicks a day before it)",
        googleIncidents: incidents instanceof Error ? `Could not read ${STATUS_FEED}: ${incidents.message}` : nearby,
        ...(lastYear ? { lastYear: { ...lastYear, delta: diff(lastYear.current, lastYear.previous) } } : { lastYear: "no data a year ago" }),
        biggestLosses: Object.fromEntries(
          Object.entries(losses).map(([d, l]) => [
            d,
            { totalClicksLost: l.totalLoss, topShare: l.topShare, rows: l.rows.map((r) => ({ key: r.keys[0], status: r.status, current: r.current, previous: r.previous, delta: r.delta })) },
          ]),
        ),
        pageChecks,
        ...(byDim.every((r) => r.complete) ? {} : { note: "Some dimensions had over 100k rows; the least-clicked rows were not compared" }),
      };
    }),
);

server.registerTool(
  "internal_link_opportunities",
  {
    description:
      "Find pages Google already shows on page 1-2 (by impressions and position) that have few internal links, and suggest pages to link from: pages that rank for the same queries and don't link there yet, with the top query as anchor text. Also lists pages with search impressions that the crawl found no internal link to. Crawls the site (throttled, respects robots.txt), so it takes a while on big sites.",
    inputSchema: {
      siteUrl,
      startDate: date,
      endDate: date,
      type: searchType,
      dataState,
      startUrls: z.array(z.string().url()).max(10).optional().describe("Defaults to the property's home page"),
      maxPages: z.number().int().min(1).max(3000).default(500),
      maxDepth: z.number().int().min(0).max(10).default(5),
      delayMs: z.number().int().min(0).max(10_000).default(500),
      concurrency: z.number().int().min(1).max(6).default(2),
      respectRobots: z.boolean().default(true),
      userAgent,
      minImpressions: z.number().int().min(0).default(100),
      minPosition: z.number().min(1).default(3).describe("Pages already at the top gain little from more links"),
      maxPosition: z.number().min(1).default(20),
      maxInlinks: z.number().int().min(0).default(3).describe("Only pages with at most this many internal links"),
      sourcesPerPage: z.number().int().min(1).max(20).default(5),
      limit: z.number().int().min(1).max(200).default(25),
    },
  },
  ({ siteUrl, startDate, endDate, type, dataState, startUrls, maxPages, maxDepth, delayMs, concurrency, respectRobots, userAgent, limit, ...opts }) =>
    run(async () => {
      const [result, data] = await Promise.all([
        crawl(startUrls ?? [homeUrl(siteUrl)], propertyScope(siteUrl), {
          maxPages,
          maxDepth,
          concurrency,
          delayMs,
          respectRobots,
          userAgent: uaString(userAgent),
        }),
        allRows(siteUrl, { startDate, endDate, type, dataState, dimensions: ["page", "query"] }),
      ]);
      const pages = [...result.pages.values()]
        .filter((p) => p.outlinks && (p.status ?? 0) < 300 && !p.finalUrl)
        .map((p) => ({ url: p.url, inlinks: p.inlinks, depth: p.depth, outlinks: p.outlinks! }));
      const strip = (u: string) => (u.endsWith("/") ? u.slice(0, -1) : u);
      const seen = new Set([...result.pages.keys()].map(strip));
      const perPage = new Map<string, Row[]>();
      for (const r of data.rows) {
        const page = r.keys?.[0] ?? "";
        perPage.set(page, [...(perPage.get(page) ?? []), r]);
      }
      const unlinked = [...perPage]
        .map(([url, rs]) => ({ url, ...aggregate(rs) }))
        .filter((x) => x.impressions >= opts.minImpressions && !seen.has(strip(x.url)))
        .sort((a, b) => b.impressions - a.impressions);
      return {
        crawl: {
          complete: result.complete,
          fetched: pages.length,
          ...(result.complete ? {} : { note: "Crawl hit maxPages/maxDepth or was rate-limited, so internal link counts are lower bounds." }),
        },
        opportunities: linkOpportunities(pages, data.rows, { ...opts, limit }),
        noInternalLinksFound: {
          count: unlinked.length,
          pages: unlinked.slice(0, limit),
          note: result.complete
            ? "The crawl reached every linked page and never found these, so nothing links to them (orphans), or they are on hosts the crawl did not start from."
            : "The crawl stopped early, so some of these may just be deeper than it went.",
        },
        ...(data.complete ? {} : { gscNote: "Over 100k page/query rows; the least-clicked were not used" }),
      };
    }),
);

server.registerTool(
  "content_decay",
  {
    description:
      "Find pages whose clicks fall steadily month after month (a trend, not one sudden drop), sorted by clicks lost per month. For each: decline %, steadiness (R² of the trend), impressions change and position change (worse position = losing rankings; steady position with fewer impressions = less demand or SERP features), and clicks per month. Uses one Search Analytics query per month.",
    inputSchema: {
      siteUrl,
      months: z.number().int().min(3).max(16).default(6).describe("Full calendar months to compare"),
      endMonth: z.string().regex(/^\d{4}-\d{2}$/, "Use YYYY-MM").optional().describe("Last month included; defaults to the last full month with final data"),
      minClicks: z.number().min(0).default(10).describe("Minimum average monthly clicks in the first third of the months"),
      minDeclinePct: z.number().min(0).max(100).default(30),
      minSteadiness: z.number().min(0).max(1).default(0.5).describe("Minimum R² of the downward trend; higher = steadier decline, lower also catches step drops"),
      type: searchType,
      limit: z.number().int().min(1).max(200).default(25),
    },
  },
  ({ siteUrl, months, endMonth, minClicks, minDeclinePct, minSteadiness, type, limit }) =>
    run(async () => {
      const ranges = monthRanges(endMonth ?? lastCompleteMonth(), months);
      const data = await mapLimit(ranges, 3, async (r) => {
        const res = await allRows(siteUrl, { startDate: r.startDate, endDate: r.endDate, type, dimensions: ["page"] });
        return { month: r.month, rows: res.rows, complete: res.complete };
      });
      return {
        months: ranges.map((r) => r.month),
        decaying: contentDecay(data, { minClicks, minDeclinePct, minSteadiness, limit }),
        ...(data.every((d) => d.complete) ? {} : { note: "Some months had over 100k pages; the least-clicked were not compared" }),
      };
    }),
);

const promptText = (text: string) => ({ messages: [{ role: "user" as const, content: { type: "text" as const, text } }] });
const promptSite = z.string().describe('Search Console property, e.g. "sc-domain:example.com"; leave empty to pick from list_sites').optional();

server.registerPrompt(
  "seo_audit",
  { title: "Full SEO audit", description: "Run the main gsc-mcp checks on a property and return a prioritized fix list.", argsSchema: { siteUrl: promptSite } },
  ({ siteUrl }) =>
    promptText(`Run a full SEO audit of ${siteUrl || "a Search Console property (call list_sites and ask me which one)"} with the gsc tools. Use the last 28 days ending 3 days ago unless a tool needs another range.

1. search_analytics totals, and compare_periods against the previous 28 days.
2. quick_wins, ctr_anomalies and cannibalization for opportunities.
3. content_decay (6 months) and lost_pages for pages losing traffic.
4. unsubmitted_sitemaps and sitemap_index_audit for indexing coverage.
5. internal_link_opportunities (it crawls the site; keep maxPages modest on big sites).
6. page_speed on the 3 pages with the most clicks.

Then write one prioritized list of fixes: each with the evidence (numbers and URLs), the expected impact, and the effort. Put problems that lose traffic now before opportunities. Say which checks failed or were skipped.`),
);

server.registerPrompt(
  "traffic_drop",
  {
    title: "Why did traffic drop?",
    description: "Diagnose a drop in clicks and recommend what to do.",
    argsSchema: {
      siteUrl: promptSite,
      startDate: z.string().describe("Start of the dropped period, YYYY-MM-DD; defaults to 28 days ending 3 days ago").optional(),
      endDate: z.string().describe("End of the dropped period, YYYY-MM-DD").optional(),
    },
  },
  ({ siteUrl, startDate, endDate }) =>
    promptText(`Find out why search traffic dropped for ${siteUrl || "a Search Console property (call list_sites and ask me which one)"}, ${startDate && endDate ? `comparing ${startDate} to ${endDate} with the period before` : "for the last 28 days ending 3 days ago against the 28 days before"}.

1. Call diagnose_drop.
2. Follow its strongest likely cause:
   - google_update or ranking: compare_periods by query and page to see which topics lost positions.
   - page_problems or coverage: lost_pages and check_pages_live on the affected URLs.
   - ctr: ctr_anomalies for the affected pages.
   - demand_or_seasonal: confirm with compare_periods against the same period last year.
3. Answer in plain language: what happened, how sure you are and why, and the 3 to 5 actions to take, most important first. If clicks did not really drop, say so.`),
);

server.registerPrompt(
  "monthly_report",
  {
    title: "Monthly report",
    description: "Month-over-month and year-over-year search performance report for stakeholders.",
    argsSchema: {
      siteUrl: promptSite,
      month: z.string().describe("Month to report, YYYY-MM; defaults to the last full month").optional(),
      brandRegex: z.string().describe("Regex matching brand queries, for a brand vs non-brand split").optional(),
    },
  },
  ({ siteUrl, month, brandRegex }) =>
    promptText(`Write a monthly search performance report for ${siteUrl || "a Search Console property (call list_sites and ask me which one)"} for ${month || "the last full calendar month"}.

1. compare_periods for the month against the previous month, then against the same month last year (pass previousStartDate and previousEndDate).
2. search_analytics for top 10 queries and top 10 pages${brandRegex ? `, with brandRegex "${brandRegex}" for the brand vs non-brand split` : ""}.
3. compare_periods by page and by query (limit 10) for the biggest winners and losers.
4. content_decay ending with that month, limit 5.

Format: a 3-sentence summary first, then a table of clicks, impressions, CTR and position with MoM and YoY change, then winners, losers, decaying pages, and 3 recommended actions. Keep it readable for non-SEO stakeholders.`),
);

server.registerTool(
  "page_speed",
  {
    description:
      `${pageSpeedProblem ? `NOT READY at server start: ${pageSpeedProblem} Tell the user this instead of calling it. ` : ""}Core Web Vitals from Google's PageSpeed Insights API: real-user field data (CrUX) for the URL and its origin (LCP, INP, CLS, FCP, TTFB with good/needs-improvement/poor), plus the Lighthouse lab score. Takes ~10-30s per URL. Uses the quota of the Google Cloud project behind the key (needs the PageSpeed Insights API enabled there), or PAGESPEED_API_KEY if set.`,
    inputSchema: {
      siteUrl,
      urls: z.array(z.string().url()).min(1).max(5),
      strategy: z.enum(["mobile", "desktop"]).default("mobile"),
    },
  },
  ({ siteUrl, urls, strategy }) =>
    run(async () => {
      const inScope = propertyScope(siteUrl);
      for (const u of urls) if (!inScope(new URL(u))) throw new Error(`${u} is outside this Search Console property`);
      type Field = { metrics?: Record<string, { percentile?: number; category?: string }>; overall_category?: string; origin_fallback?: boolean };
      const field = (f?: Field) =>
        f?.metrics
          ? {
              overall: f.overall_category,
              ...(f.origin_fallback ? { originFallback: true } : {}),
              metrics: Object.fromEntries(Object.entries(f.metrics).map(([k, v]) => [k, { p75: v.percentile, category: v.category }])),
            }
          : "no field data (not enough Chrome traffic)";
      return mapLimit(urls, 2, async (url) => {
        try {
          const res = await psiRequest({ url, strategy, category: "PERFORMANCE" }, 120_000);
          const data = res.data as {
            error?: { message?: string };
            loadingExperience?: Field;
            originLoadingExperience?: Field;
            lighthouseResult?: { categories?: { performance?: { score?: number } }; audits?: Record<string, { displayValue?: string }> };
          };
          if (res.status !== 200) {
            const fix = psiFix(res.status, data.error?.message);
            throw new Error(fix ?? `PageSpeed API ${res.status}: ${data.error?.message ?? "request failed"}`);
          }
          const audits = data.lighthouseResult?.audits ?? {};
          return {
            url,
            strategy,
            fieldUrl: field(data.loadingExperience),
            fieldOrigin: field(data.originLoadingExperience),
            lab: {
              performanceScore: Math.round((data.lighthouseResult?.categories?.performance?.score ?? 0) * 100),
              ...Object.fromEntries(
                ["largest-contentful-paint", "cumulative-layout-shift", "total-blocking-time", "first-contentful-paint", "speed-index"].map(
                  (k) => [k, audits[k]?.displayValue],
                ),
              ),
            },
          };
        } catch (err) {
          return { url, error: (err as Error).message };
        }
      });
    }),
);

if (!readOnly) {
  const feedpath = z.string().url().describe("Full sitemap URL");

  server.registerTool(
    "submit_sitemap",
    { description: "Submit (or resubmit) a sitemap for a property.", inputSchema: { siteUrl, feedpath } },
    ({ siteUrl, feedpath }) =>
      run(async () => {
        await gsc.sitemaps.submit({ siteUrl, feedpath });
        return { submitted: feedpath };
      }),
  );

  server.registerTool(
    "delete_sitemap",
    {
      description: "Remove a sitemap from a property. Does not delete the file from your site.",
      inputSchema: { siteUrl, feedpath },
      annotations: { destructiveHint: true },
    },
    ({ siteUrl, feedpath }) =>
      run(async () => {
        await gsc.sitemaps.delete({ siteUrl, feedpath });
        return { deleted: feedpath };
      }),
  );
}

await server.connect(new StdioServerTransport());
