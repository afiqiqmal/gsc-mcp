#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { auth, searchconsole } from "@googleapis/searchconsole";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { cannibalization, compareRows, diff, metrics, previousPeriod, quickWins, type Row } from "./analysis.js";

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

const server = new McpServer({ name: "gsc-mcp", version: "0.2.1" });

const ok = (data: unknown) => ({
  content: [{ type: "text" as const, text: JSON.stringify(data ?? { ok: true }, null, 2) }],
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

server.registerTool(
  "list_sites",
  { description: "List Search Console properties this account can access, with permission level." },
  () => run(async () => (await gsc.sites.list()).data.siteEntry ?? []),
);

server.registerTool(
  "search_analytics",
  {
    description:
      "Query search performance (clicks, impressions, CTR, position). Data lags ~2-3 days and covers ~16 months.",
    inputSchema: {
      siteUrl,
      startDate: date,
      endDate: date,
      dimensions: z.array(dimension).optional().describe("Group by these dimensions"),
      type: searchType,
      filters,
      dataState,
      rowLimit: z.number().int().min(1).max(25000).default(100),
      startRow: z.number().int().min(0).default(0),
    },
  },
  ({ siteUrl, ...opts }) =>
    run(async () => {
      const data = await query(siteUrl, opts);
      return { responseAggregationType: data.responseAggregationType, rows: data.rows ?? [] };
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
      limit: z.number().int().min(1).max(1000).default(50).describe("Max rows returned"),
    },
  },
  ({ siteUrl, startDate, endDate, previousStartDate, previousEndDate, dimensions, limit, ...shared }) =>
    run(async () => {
      if (!!previousStartDate !== !!previousEndDate) throw new Error("Give both previousStartDate and previousEndDate, or neither");
      const previous = previousStartDate
        ? { startDate: previousStartDate, endDate: previousEndDate! }
        : previousPeriod(startDate, endDate);
      const current = { startDate, endDate };
      const [curTotal, prevTotal, curRows, prevRows] = await Promise.all([
        rows(siteUrl, { ...shared, ...current }),
        rows(siteUrl, { ...shared, ...previous }),
        dimensions?.length ? rows(siteUrl, { ...shared, ...current, dimensions, rowLimit: 25000 }) : [],
        dimensions?.length ? rows(siteUrl, { ...shared, ...previous, dimensions, rowLimit: 25000 }) : [],
      ]);
      const c = metrics(curTotal[0]);
      const p = metrics(prevTotal[0]);
      return {
        current: { ...current, ...c },
        previous: { ...previous, ...p },
        delta: diff(c, p),
        ...(dimensions?.length ? { dimensions, rows: compareRows(curRows, prevRows, limit) } : {}),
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
  ({ siteUrl, urls, languageCode }) =>
    run(async () => {
      const results = await Promise.allSettled(
        urls.map((inspectionUrl) => gsc.urlInspection.index.inspect({ requestBody: { siteUrl, inspectionUrl, languageCode } })),
      );
      return results.map((r, i) => {
        if (r.status === "rejected") {
          const e = r.reason as { code?: number; message?: string };
          return { url: urls[i], error: `${e.code ?? ""} ${e.message ?? String(r.reason)}`.trim() };
        }
        const idx = r.value.data.inspectionResult?.indexStatusResult;
        return {
          url: urls[i],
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
      });
    }),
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
      const data = await rows(siteUrl, { ...opts, dimensions: byPage ? ["query", "page"] : ["query"], rowLimit: 25000 });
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
      type: searchType,
      filters,
      dataState,
      limit: z.number().int().min(1).max(500).default(25),
    },
  },
  ({ siteUrl, minImpressions, limit, ...opts }) =>
    run(async () => {
      const data = await rows(siteUrl, { ...opts, dimensions: ["query", "page"], rowLimit: 25000 });
      return cannibalization(data, { minImpressions, limit });
    }),
);

server.registerTool(
  "list_sitemaps",
  { description: "List sitemaps submitted for a property.", inputSchema: { siteUrl } },
  ({ siteUrl }) => run(async () => (await gsc.sitemaps.list({ siteUrl })).data.sitemap ?? []),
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
