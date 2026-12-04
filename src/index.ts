#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { auth, searchconsole } from "@googleapis/searchconsole";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import {
  cannibalization,
  compactRows,
  compareRows,
  diff,
  hiddenQueries,
  metrics,
  previousPeriod,
  quickWins,
  regroup,
  sortRows,
  type Row,
  wilson95,
} from "./analysis.js";
import { collectSitemapUrls, mapLimit, parseHead, propertyScope, robotsAllows, sample, scopedFetch } from "./web.js";

const readOnly = process.env.GSC_READONLY === "true";
const defaultKeyFile = join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "gsc-mcp", "key.json");
const keyFile =
  process.env.GSC_KEY_FILE ??
  (existsSync(defaultKeyFile) ? defaultKeyFile : undefined) ??
  process.env.GOOGLE_APPLICATION_CREDENTIALS;

if (!keyFile) {
  console.error(
    `gsc-mcp: no service-account key found. Put it at ${defaultKeyFile}, or set GSC_KEY_FILE to its path. Setup: https://github.com/afiqiqmal/gsc-mcp#setup`,
  );
  process.exit(1);
}

let credentials: Record<string, string>;
try {
  credentials = JSON.parse(readFileSync(keyFile, "utf8"));
} catch (err) {
  console.error(`gsc-mcp: cannot read key file ${keyFile}: ${(err as Error).message}`);
  process.exit(1);
}

const gsc = searchconsole({
  version: "v1",
  auth: new auth.JWT({
    email: credentials.client_email,
    key: credentials.private_key,
    scopes: [
      readOnly
        ? "https://www.googleapis.com/auth/webmasters.readonly"
        : "https://www.googleapis.com/auth/webmasters",
    ],
  }),
});

const server = new McpServer({ name: "gsc-mcp", version: "0.3.0" });

const ok = (data: unknown) => ({
  content: [{ type: "text" as const, text: JSON.stringify(data ?? { ok: true }) }],
});

async function run(fn: () => Promise<unknown>) {
  try {
    return ok(await fn());
  } catch (err) {
    const e = err as { code?: number; message?: string };
    return {
      isError: true,
      content: [{ type: "text" as const, text: `${e.code ? `Google API error ${e.code}` : "Error"}: ${e.message ?? String(err)}` }],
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
  .enum(["url", "host", "pathPrefix"])
  .default("url")
  .describe('With the page dimension: "host" = one row per (sub)domain, "pathPrefix" = one row per path prefix (see pathDepth)');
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

/** Sitemaps submitted in Search Console plus those declared in the site's robots.txt. */
async function sitemapRoots(siteUrl: string, sitemapUrl?: string): Promise<string[]> {
  if (sitemapUrl) return [sitemapUrl];
  const inScope = propertyScope(siteUrl);
  const home = siteUrl.startsWith("sc-domain:") ? `https://${siteUrl.slice("sc-domain:".length)}` : new URL(siteUrl).origin;
  const [list, robots] = await Promise.all([
    gsc.sitemaps.list({ siteUrl }),
    scopedFetch(`${home}/robots.txt`, inScope, { maxBytes: 600_000 }).then(
      (r) => (r.status === 200 ? r.body : ""),
      () => "",
    ),
  ]);
  const declared = [...robots.matchAll(/^\s*sitemap\s*:\s*(\S+)/gim)].map((m) => m[1]);
  const roots = [...new Set([...(list.data.sitemap ?? []).map((s) => s.path ?? ""), ...declared])].filter(Boolean);
  if (!roots.length) throw new Error("No sitemaps in Search Console or robots.txt; pass sitemapUrl");
  return roots;
}

server.registerTool(
  "list_sites",
  { description: "List Search Console properties this account can access, with permission level." },
  () => run(async () => (await gsc.sites.list()).data.siteEntry ?? []),
);

server.registerTool(
  "search_analytics",
  {
    description:
      "Query search performance (clicks, impressions, CTR, position). Data lags ~2-3 days and covers ~16 months. For long ranges use dateGrain week/month and compact to keep results small. With the query dimension, also reports the share of clicks/impressions from hidden (anonymized) queries.",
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
      compact: z.boolean().default(false).describe("Return {columns, rows: [[...]]} with rounded numbers; much smaller"),
      rowLimit: z.number().int().min(1).max(25000).default(100),
      startRow: z.number().int().min(0).default(0),
    },
  },
  ({ siteUrl, dateGrain, pageGroup, pathDepth, compact, rowLimit, startRow, ...opts }) =>
    run(async () => {
      const dims = opts.dimensions ?? [];
      const regrouping = (dateGrain !== "day" && dims.includes("date")) || (pageGroup !== "url" && dims.includes("page"));
      // The hidden-query share needs every query row, so fetch them all but return only rowLimit.
      const wantsHidden = dims.includes("query") && !dims.includes("page");
      let result: Row[];
      let aggregation: string | null | undefined;
      let hidden;
      if (regrouping || wantsHidden) {
        const [all, total] = await Promise.all([
          allRows(siteUrl, opts),
          wantsHidden ? rows(siteUrl, { ...opts, dimensions: [] }) : undefined,
        ]);
        const list = regrouping ? sortRows(regroup(all.rows, dims, { dateGrain, pageGroup, pathDepth }), dims) : all.rows;
        result = list.slice(startRow, startRow + rowLimit);
        aggregation = all.aggregation;
        if (total) hidden = hiddenQueries(total[0], all.rows, all.complete);
      } else {
        const data = await query(siteUrl, { ...opts, rowLimit, startRow });
        result = data.rows ?? [];
        aggregation = data.responseAggregationType;
      }
      return {
        responseAggregationType: aggregation,
        ...(regrouping ? { regrouped: { dateGrain, pageGroup, pathDepth } } : {}),
        ...(compact ? compactRows(result, dims) : { rows: result }),
        ...(hidden ? { hiddenQueries: hidden } : {}),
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
      limit: z.number().int().min(1).max(1000).default(50).describe("Max rows returned"),
    },
  },
  ({ siteUrl, startDate, endDate, previousStartDate, previousEndDate, dimensions, pageGroup, pathDepth, limit, ...shared }) =>
    run(async () => {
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
        regroup(r?.rows ?? [], dimensions ?? [], { dateGrain: "day", pageGroup, pathDepth });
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
      "Fetch live pages (inside the property) and report HTTP status, redirects, X-Robots-Tag, meta robots, canonical, html lang, hreflang alternates and the robots.txt verdict for Googlebot. Optionally checks hreflang return links. Fetched with a normal user agent, so sites that vary content for Googlebot may differ.",
    inputSchema: {
      siteUrl,
      urls: z.array(z.string().url()).min(1).max(10),
      checkHreflangReturnLinks: z.boolean().default(false).describe("Fetch each hreflang alternate and confirm it links back"),
    },
  },
  ({ siteUrl, urls, checkHreflangReturnLinks }) =>
    run(async () => {
      const inScope = propertyScope(siteUrl);
      const robotsCache = new Map<string, Promise<string>>();
      const robotsFor = (u: URL) => {
        if (!robotsCache.has(u.origin)) {
          robotsCache.set(
            u.origin,
            scopedFetch(`${u.origin}/robots.txt`, inScope, { maxBytes: 600_000 }).then(
              (r) => (r.status >= 200 && r.status < 300 ? r.body : ""),
              () => "",
            ),
          );
        }
        return robotsCache.get(u.origin)!;
      };
      const fetchHead = async (url: string) => {
        const res = await scopedFetch(url, inScope, { maxBytes: 5_000_000, accept: "text/html,*/*" });
        const isHtml = (res.headers.get("content-type") ?? "").includes("html");
        return { res, head: isHtml ? parseHead(res.body, res.url) : undefined };
      };

      return mapLimit(urls, 3, async (url) => {
        try {
          const { res, head } = await fetchHead(url);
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
          const robots = robotsAllows(await robotsFor(new URL(res.url)), res.url);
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
