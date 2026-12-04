# gsc-mcp

MCP server for [Google Search Console](https://search.google.com/search-console). Lets Claude (or any MCP client) query search performance, inspect URLs and manage sitemaps.

## Tools

| Tool | What it does |
| --- | --- |
| `list_sites` | Properties the account can access |
| `search_analytics` | Clicks, impressions, CTR, position by query/page/country/device/date (up to 25k rows, ~16 months, ~2-3 day lag). `dataState: "all"` includes fresh data to match the dashboard |
| `inspect_url` | Index status, coverage, canonical, mobile usability, rich results (2,000/day per property) |
| `compare_periods` | Two date ranges (MoM, YoY; previous period defaults to the same length right before) with totals, deltas and per-query/page changes, marking new and lost rows |
| `batch_inspect_urls` | Inspect up to 10 URLs at once: verdict, coverage, last crawl, canonical mismatch |
| `quick_wins` | Queries (or query+page) at position 4–20 with many impressions, optional max CTR |
| `cannibalization` | Queries where 2+ of your pages compete, with each page's impression share |
| `list_sitemaps` | Submitted sitemaps |
| `submit_sitemap` | Submit or resubmit a sitemap (hidden when `GSC_READONLY=true`) |
| `delete_sitemap` | Remove a sitemap from Search Console (hidden when `GSC_READONLY=true`) |

Requesting indexing is not available: Google offers no API for it.

## Setup

1. In [Google Cloud Console](https://console.cloud.google.com/), create or pick a project and enable the **Google Search Console API**.
2. Create a **service account** (IAM & Admin → Service Accounts), then add a JSON key and download it. Store it outside any git repo.
3. In Search Console, open each property → Settings → Users and permissions → **Add user** with the service account's email (`...@...iam.gserviceaccount.com`). Use **Full** permission for sitemap submit/delete, **Restricted** for read-only.

## Install

Claude Code:

```bash
claude mcp add gsc \
  -e GSC_KEY_FILE=/absolute/path/to/key.json \
  -- npx -y --allow-git=all github:afiqiqmal/gsc-mcp
```

npm 12+ blocks git installs by default, hence `--allow-git=all`. Pin a release with `github:afiqiqmal/gsc-mcp#v0.2.0`.

Other MCP clients (JSON config):

```json
{
  "mcpServers": {
    "gsc": {
      "command": "npx",
      "args": ["-y", "--allow-git=all", "github:afiqiqmal/gsc-mcp"],
      "env": { "GSC_KEY_FILE": "/absolute/path/to/key.json" }
    }
  }
}
```

## Environment

| Variable | Required | Description |
| --- | --- | --- |
| `GSC_KEY_FILE` | yes* | Path to service-account JSON key |
| `GOOGLE_APPLICATION_CREDENTIALS` | | Used when `GSC_KEY_FILE` is unset |
| `GSC_READONLY` | | `true` uses the read-only scope and hides write tools |

## Development

```bash
npm install
npm run build   # commit dist/ — npx installs from GitHub use it directly
npm test
```

## License

MIT
