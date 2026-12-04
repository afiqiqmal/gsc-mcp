# gsc-mcp

MCP server for [Google Search Console](https://search.google.com/search-console). Lets Claude (or any MCP client) query search performance, inspect URLs and manage sitemaps.

## Tools

| Tool | What it does |
| --- | --- |
| `list_sites` | Properties the account can access |
| `search_analytics` | Clicks, impressions, CTR, position by query/page/country/device/date (up to 25k rows, ~16 months, ~2-3 day lag) |
| `inspect_url` | Index status, coverage, canonical, mobile usability, rich results (2,000/day per property) |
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

npm 12+ blocks git installs by default, hence `--allow-git=all`. Pin a release with `github:afiqiqmal/gsc-mcp#v0.1.0`.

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
```

## License

MIT
