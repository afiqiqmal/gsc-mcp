# gsc-mcp

MCP server for [Google Search Console](https://search.google.com/search-console). Lets Claude (or any MCP client) query search performance, inspect URLs and manage sitemaps.

## Tools

| Tool | What it does |
| --- | --- |
| `list_sites` | Properties the account can access |
| `search_analytics` | Clicks, impressions, CTR, position by query/page/country/device/date (~16 months, ~2-3 day lag). Options: `dateGrain` week/month, `pageGroup` host/pathPrefix (e.g. all of `/moe-school/` as one row), `compact` output, `dataState: "all"` for fresh data. With the query dimension it also returns the share of hidden (anonymized) queries |
| `inspect_url` | Index status, coverage, canonical, mobile usability, rich results (2,000/day per property) |
| `compare_periods` | Two date ranges (MoM, YoY; previous period defaults to the same length right before) with totals, deltas and per-query/page changes, marking new and lost rows. Supports `pageGroup` |
| `batch_inspect_urls` | Inspect up to 10 URLs at once: verdict, coverage, last crawl, canonical mismatch |
| `quick_wins` | Queries (or query+page) at position 4–20 with many impressions, optional max CTR |
| `cannibalization` | Queries where 2+ of your pages compete, with each page's impression share (top 5 pages per query by default) |
| `list_sitemaps` | Submitted sitemaps with errors, warnings and submitted counts. Google no longer fills the indexed count, so it is left out |
| `sitemap_urls` | Read sitemap XML (Search Console and robots.txt sitemaps, following indexes): list or filter URLs, check if URLs are listed |
| `sitemap_index_audit` | Estimate indexing at scale: inspect a random sample of sitemap URLs (or pages with impressions) and total by coverage state, with a 95% range |
| `check_pages_live` | Fetch live pages: status, redirects, X-Robots-Tag, meta robots, canonical, lang, hreflang (optionally checks return links), robots.txt verdict |
| `submit_sitemap` | Submit or resubmit a sitemap (hidden when `GSC_READONLY=true`) |
| `delete_sitemap` | Remove a sitemap from Search Console (hidden when `GSC_READONLY=true`) |

`sitemap_urls`, `sitemap_index_audit` and `check_pages_live` only fetch URLs inside the property (its domain and subdomains, or its URL prefix's origin).

Requesting indexing is not available: Google offers no API for it.

## Setup

About 10 minutes, once. You need a Google account with access to the Search Console properties.

### 1. Create a Google Cloud project

1. Open [console.cloud.google.com](https://console.cloud.google.com/).
2. Click the project picker at the top → **New project** → name it (e.g. `gsc-mcp`) → **Create**. Make sure it is selected.

### 2. Enable the Search Console API

1. Go to **APIs & Services → Library**.
2. Search **Google Search Console API** → open it → **Enable**.

### 3. Create a service account and key

1. Go to **IAM & Admin → Service Accounts** → **Create service account**.
2. Name it (e.g. `gsc-mcp`) → **Create and continue** → skip the optional role and user steps → **Done**.
3. Click the new service account → **Keys** tab → **Add key → Create new key** → **JSON** → **Create**. A `.json` file downloads.
4. Copy the service account's email (`gsc-mcp@<project>.iam.gserviceaccount.com`); you need it in step 5.

If key creation is blocked, your Google Workspace has the `iam.disableServiceAccountKeyCreation` policy; use a personal Google Cloud project or ask your admin.

### 4. Move the key to the default location

```bash
mkdir -p ~/.config/gsc-mcp
mv ~/Downloads/<downloaded-file>.json ~/.config/gsc-mcp/key.json
chmod 600 ~/.config/gsc-mcp/key.json
```

Keep it out of any git repo. Anyone with this file can read the properties you grant it.

### 5. Give the service account access in Search Console

For **each** property:

1. Open [Search Console](https://search.google.com/search-console) → pick the property.
2. **Settings → Users and permissions → Add user**.
3. Paste the service account email. Permission: **Full** to submit/delete sitemaps, **Restricted** for read-only.

### 6. Add to Claude Code

```bash
claude mcp add gsc -- npx -y --allow-git=all github:afiqiqmal/gsc-mcp
```

npm 12+ blocks git installs by default, hence `--allow-git=all`. Pin a release with `github:afiqiqmal/gsc-mcp#v0.3.0`.

### 7. Check it works

Start Claude Code, run `/mcp` and confirm `gsc` is connected, then ask *"list my Search Console sites"*. An empty list means step 5 was missed for that property.

### Other MCP clients

```json
{
  "mcpServers": {
    "gsc": {
      "command": "npx",
      "args": ["-y", "--allow-git=all", "github:afiqiqmal/gsc-mcp"]
    }
  }
}
```

## Environment

All optional.

| Variable | Description |
| --- | --- |
| `GSC_KEY_FILE` | Key path, if not at `~/.config/gsc-mcp/key.json` |
| `GOOGLE_APPLICATION_CREDENTIALS` | Used when neither `GSC_KEY_FILE` nor the default file exists |
| `GSC_READONLY` | `true` uses the read-only scope and hides write tools |

Key lookup order: `GSC_KEY_FILE` → `~/.config/gsc-mcp/key.json` (or `$XDG_CONFIG_HOME/gsc-mcp/key.json`) → `GOOGLE_APPLICATION_CREDENTIALS`.

## Development

```bash
npm install
npm run build   # commit dist/ — npx installs from GitHub use it directly
npm test
```

## License

MIT
