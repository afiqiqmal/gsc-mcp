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
  /** In-scope pages this page links to. */
  outlinks?: string[];
}

export interface CrawlResult {
  pages: Map<string, CrawlPage>;
  complete: boolean;
  blockedByRobots: string[];
  rateLimit: { retries: number; finalDelayMs: number; stoppedEarly?: string };
}

const MAX_RETRIES = 3;
const MAX_WAIT_MS = 60_000;
const MAX_DELAY_MS = 10_000;
/** Consecutive pages still 429 after retries before the crawl gives up. */
const GIVE_UP_AFTER = 5;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Retry-After as seconds or an HTTP date, in ms; undefined when absent or unparseable. */
export function retryAfterMs(header: string | null, now = Date.now()): number | undefined {
  if (!header) return undefined;
  if (/^\d+(\.\d+)?$/.test(header.trim())) return Number(header) * 1000;
  const t = Date.parse(header);
  return Number.isNaN(t) ? undefined : Math.max(0, t - now);
}

/** First Crawl-delay in robots.txt, in ms. */
export function crawlDelayMs(robotsTxt: string): number | undefined {
  const m = robotsTxt.match(/^\s*crawl-delay\s*:\s*(\d+(?:\.\d+)?)/im);
  return m ? Number(m[1]) * 1000 : undefined;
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
  opts: {
    maxPages: number;
    maxDepth: number;
    concurrency: number;
    /** Minimum gap between request starts across all workers; doubles on 429. */
    delayMs: number;
    /** Ceiling for the backed-off delay. Default 10s. */
    maxDelayMs?: number;
    respectRobots: boolean;
    userAgent?: string;
  },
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

  const maxDelay = opts.maxDelayMs ?? MAX_DELAY_MS;
  let delay = opts.delayMs;
  if (opts.respectRobots && frontier[0]) {
    const robotsDelay = crawlDelayMs(await robotsFor(new URL(frontier[0]).origin));
    if (robotsDelay) delay = Math.max(delay, Math.min(robotsDelay, maxDelay));
  }
  let nextSlot = 0;
  let retries = 0;
  let consecutive429 = 0;
  let stoppedEarly: string | undefined;
  const throttle = async () => {
    const now = Date.now();
    const start = Math.max(now, nextSlot);
    nextSlot = start + delay;
    if (start > now) await sleep(start - now);
  };
  const politeFetch = async (url: string) => {
    for (let attempt = 0; ; attempt++) {
      await throttle();
      const res = await scopedFetch(url, inScope, { maxBytes: 5_000_000, accept: "text/html,*/*", userAgent: opts.userAgent });
      if (res.status !== 429 || attempt >= MAX_RETRIES) return res;
      retries++;
      delay = Math.min(Math.max(delay * 2, 250), maxDelay);
      const wait = Math.min(retryAfterMs(res.headers.get("retry-after")) ?? 2000 * 2 ** attempt, MAX_WAIT_MS);
      nextSlot = Math.max(nextSlot, Date.now() + wait);
    }
  };

  for (let depth = 0; frontier.length; depth++) {
    const next: string[] = [];
    let cursor = 0;
    const worker = async () => {
      while (cursor < frontier.length) {
        if (fetched >= opts.maxPages || stoppedEarly) {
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
          const res = await politeFetch(url);
          page.status = res.status;
          consecutive429 = res.status === 429 ? consecutive429 + 1 : 0;
          // A rate-limited page's links are unknown, so the crawl can't be complete.
          if (res.status === 429) complete = false;
          if (consecutive429 >= GIVE_UP_AFTER) {
            stoppedEarly = `Stopped after ${GIVE_UP_AFTER} pages in a row stayed rate-limited (429) despite backing off`;
          }
          if (res.url !== url) page.finalUrl = res.url;
          if (!(res.headers.get("content-type") ?? "").includes("html") || res.status >= 400) continue;
          const head = parseHead(res.body, res.url);
          page.noindex = /noindex|\bnone\b/i.test([res.headers.get("x-robots-tag") ?? "", ...head.metaRobots].join(" "));
          if (head.canonical[0]) page.canonical = head.canonical[0];
          page.outlinks = [];
          for (const link of new Set(parseBody(res.body, res.url).links)) {
            const target = new URL(link);
            // Cloudflare's /cdn-cgi/ endpoints (e.g. email obfuscation) aren't real pages.
            if (!inScope(target) || target.pathname.startsWith("/cdn-cgi/")) continue;
            page.outlinks.push(link);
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
    if (fetched >= opts.maxPages || stoppedEarly) break;
    frontier = next;
  }
  return { pages, complete, blockedByRobots, rateLimit: { retries, finalDelayMs: delay, ...(stoppedEarly ? { stoppedEarly } : {}) } };
}
