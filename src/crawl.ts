import { parseBody, parseHead, robotsAllows, scopedFetch } from "./web.js";

export interface CrawlPage {
  url: string;
  depth: number;
  status?: number;
  finalUrl?: string;
  error?: string;
  inlinks: number;
  /** First crawled page seen linking here. */
  foundOn?: string;
  noindex?: boolean;
  canonical?: string;
}

export interface CrawlResult {
  pages: Map<string, CrawlPage>;
  complete: boolean;
  blockedByRobots: string[];
}

const strip = (u: string) => {
  const url = new URL(u);
  url.hash = "";
  return url.href;
};

/**
 * Breadth-first crawl inside the property. Counts incoming links from crawled pages,
 * so a URL's inlinks are only complete when the crawl is complete.
 */
export async function crawl(
  starts: string[],
  inScope: (u: URL) => boolean,
  opts: { maxPages: number; maxDepth: number; concurrency: number; respectRobots: boolean; userAgent?: string },
): Promise<CrawlResult> {
  const pages = new Map<string, CrawlPage>();
  const blockedByRobots: string[] = [];
  const robots = new Map<string, Promise<string>>();
  const robotsFor = (origin: string) => {
    if (!robots.has(origin)) {
      robots.set(
        origin,
        scopedFetch(`${origin}/robots.txt`, inScope, { maxBytes: 600_000, userAgent: opts.userAgent }).then(
          (r) => (r.status >= 200 && r.status < 300 ? r.body : ""),
          () => "",
        ),
      );
    }
    return robots.get(origin)!;
  };

  let frontier = [...new Set(starts.map(strip))];
  for (const url of frontier) pages.set(url, { url, depth: 0, inlinks: 0 });
  let fetched = 0;
  let complete = true;

  for (let depth = 0; frontier.length; depth++) {
    const next: string[] = [];
    let cursor = 0;
    const worker = async () => {
      while (cursor < frontier.length) {
        if (fetched >= opts.maxPages) {
          complete = false;
          return;
        }
        const url = frontier[cursor++];
        const page = pages.get(url)!;
        if (opts.respectRobots && !robotsAllows(await robotsFor(new URL(url).origin), url).allowed) {
          blockedByRobots.push(url);
          continue;
        }
        fetched++;
        try {
          const res = await scopedFetch(url, inScope, { maxBytes: 5_000_000, accept: "text/html,*/*", userAgent: opts.userAgent });
          page.status = res.status;
          if (res.url !== url) page.finalUrl = res.url;
          if (!(res.headers.get("content-type") ?? "").includes("html") || res.status >= 400) continue;
          const head = parseHead(res.body, res.url);
          page.noindex = /noindex|\bnone\b/i.test([res.headers.get("x-robots-tag") ?? "", ...head.metaRobots].join(" "));
          if (head.canonical[0]) page.canonical = head.canonical[0];
          for (const link of new Set(parseBody(res.body, res.url).links)) {
            const target = new URL(link);
            // Cloudflare's /cdn-cgi/ endpoints (e.g. email obfuscation) aren't real pages.
            if (!inScope(target) || target.pathname.startsWith("/cdn-cgi/")) continue;
            const known = pages.get(link);
            if (known) {
              known.inlinks++;
            } else {
              pages.set(link, { url: link, depth: depth + 1, inlinks: 1, foundOn: url });
              if (depth + 1 <= opts.maxDepth) next.push(link);
              else complete = false;
            }
          }
        } catch (err) {
          page.error = (err as Error).message;
        }
      }
    };
    await Promise.all(Array.from({ length: opts.concurrency }, worker));
    if (fetched >= opts.maxPages && next.length) complete = false;
    if (fetched >= opts.maxPages) break;
    frontier = next;
  }
  return { pages, complete, blockedByRobots };
}
