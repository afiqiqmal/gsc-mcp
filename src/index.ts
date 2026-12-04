#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { auth, searchconsole } from "@googleapis/searchconsole";
import { readFileSync } from "node:fs";
import { z } from "zod";

const readOnly = process.env.GSC_READONLY === "true";
const keyFile = process.env.GSC_KEY_FILE ?? process.env.GOOGLE_APPLICATION_CREDENTIALS;

if (!keyFile) {
  console.error("gsc-mcp: set GSC_KEY_FILE (or GOOGLE_APPLICATION_CREDENTIALS) to a service-account JSON key path.");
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

const server = new McpServer({ name: "gsc-mcp", version: "0.1.0" });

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
      content: [{ type: "text" as const, text: `Google API error${e.code ? ` ${e.code}` : ""}: ${e.message ?? String(err)}` }],
    };
  }
}

const siteUrl = z
  .string()
  .describe('Property as shown in Search Console, e.g. "https://example.com/" or "sc-domain:example.com"');
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD");
const dimension = z.enum(["date", "query", "page", "country", "device", "searchAppearance"]);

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
      type: z.enum(["web", "image", "video", "news", "discover", "googleNews"]).optional(),
      filters: z
        .array(
          z.object({
            dimension: z.enum(["query", "page", "country", "device", "searchAppearance"]),
            operator: z.enum(["equals", "notEquals", "contains", "notContains", "includingRegex", "excludingRegex"]),
            expression: z.string(),
          }),
        )
        .optional()
        .describe("ANDed filters"),
      rowLimit: z.number().int().min(1).max(25000).default(100),
      startRow: z.number().int().min(0).default(0),
    },
  },
  ({ siteUrl, filters, ...body }) =>
    run(async () => {
      const res = await gsc.searchanalytics.query({
        siteUrl,
        requestBody: {
          ...body,
          dimensionFilterGroups: filters?.length ? [{ groupType: "and", filters }] : undefined,
        },
      });
      return { responseAggregationType: res.data.responseAggregationType, rows: res.data.rows ?? [] };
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
