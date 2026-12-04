import { gunzipSync } from "node:zlib";

export const USER_AGENT = "Mozilla/5.0 (compatible; gsc-mcp; +https://github.com/afiqiqmal/gsc-mcp)";
export const GOOGLEBOT_UA =
  "Mozilla/5.0 (Linux; Android 6.0.1; Nexus 5X Build/MMB29P) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)";
const TIMEOUT_MS = 20_000;
const MAX_REDIRECTS = 5;

/**
 * Fetches are limited to the Search Console property, so a prompt can't point the tool
 * at internal hosts. Domain property: the domain and its subdomains. URL-prefix property: its origin.
 */
export function propertyScope(siteUrl: string): (url: URL) => boolean {
  if (siteUrl.startsWith("sc-domain:")) {
    const domain = siteUrl.slice("sc-domain:".length).toLowerCase();
    return (u) => isWeb(u) && (u.hostname === domain || u.hostname.endsWith(`.${domain}`));
  }
  const origin = new URL(siteUrl).origin;
  return (u) => isWeb(u) && u.origin === origin;
}

const isWeb = (u: URL) => u.protocol === "https:" || u.protocol === "http:";

export interface FetchResult {
  url: string;
  status: number;
  redirects: string[];
  headers: Headers;
  body: string;
}

export async function scopedFetch(
  url: string,
  inScope: (u: URL) => boolean,
  opts: { maxBytes: number; accept?: string; userAgent?: string },
): Promise<FetchResult> {
  let current = new URL(url);
  const redirects: string[] = [];
  for (;;) {
    if (!inScope(current)) throw new Error(`${current.href} is outside this Search Console property`);
    const res = await fetch(current, {
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: { "User-Agent": opts.userAgent ?? USER_AGENT, Accept: opts.accept ?? "*/*" },
    });
    const location = res.headers.get("location");
    if (res.status >= 300 && res.status < 400 && location) {
      await res.body?.cancel();
      if (redirects.length >= MAX_REDIRECTS) throw new Error(`More than ${MAX_REDIRECTS} redirects from ${url}`);
      redirects.push(current.href);
      current = new URL(location, current);
      continue;
    }
    return { url: current.href, status: res.status, redirects, headers: res.headers, body: await readBody(res, opts.maxBytes) };
  }
}

async function readBody(res: Response, maxBytes: number): Promise<string> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (res.body) {
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      size += chunk.byteLength;
      if (size > maxBytes) {
        await res.body.cancel();
        throw new Error(`Response from ${res.url} is larger than ${Math.round(maxBytes / 1e6)} MB`);
      }
      chunks.push(chunk);
    }
  }
  let buf = Buffer.concat(chunks);
  if (buf[0] === 0x1f && buf[1] === 0x8b) buf = gunzipSync(buf, { maxOutputLength: maxBytes });
  return buf.toString("utf8");
}

const decodeEntities = (s: string) =>
  s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;|&#39;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&amp;/g, "&");

export function parseSitemap(xml: string): { kind: "index" | "urlset"; locs: string[] } {
  const kind = /<(?:\w+:)?sitemapindex[\s>]/i.test(xml) ? "index" : "urlset";
  const locs = [...xml.matchAll(/<(?:\w+:)?loc>\s*(?:<!\[CDATA\[)?\s*(.*?)\s*(?:\]\]>)?\s*<\/(?:\w+:)?loc>/gis)].map((m) =>
    decodeEntities(m[1]),
  );
  return { kind, locs };
}

export interface SitemapCollection {
  urls: string[];
  sitemaps: { url: string; urls: number; parent?: string; error?: string }[];
  truncated: boolean;
}

/** Reads sitemaps, following sitemap indexes, within the property. */
export async function collectSitemapUrls(
  roots: string[],
  inScope: (u: URL) => boolean,
  limits = { maxSitemaps: 100, maxUrls: 500_000 },
): Promise<SitemapCollection> {
  const queue = [...roots];
  const parents = new Map<string, string>();
  const seen = new Set<string>();
  const urls = new Set<string>();
  const sitemaps: SitemapCollection["sitemaps"] = [];
  let truncated = false;
  while (queue.length) {
    const next = queue.shift()!;
    if (seen.has(next)) continue;
    if (seen.size >= limits.maxSitemaps) {
      truncated = true;
      break;
    }
    seen.add(next);
    try {
      const res = await scopedFetch(next, inScope, { maxBytes: 60_000_000, accept: "application/xml,text/xml,*/*" });
      if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
      const { kind, locs } = parseSitemap(res.body);
      const parent = parents.get(next);
      if (kind === "index") {
        for (const loc of locs) if (!parents.has(loc)) parents.set(loc, next);
        queue.push(...locs);
        sitemaps.push({ url: next, urls: 0, ...(parent ? { parent } : {}) });
        continue;
      }
      for (const loc of locs) {
        if (urls.size >= limits.maxUrls) {
          truncated = true;
          break;
        }
        urls.add(loc);
      }
      sitemaps.push({ url: next, urls: locs.length, ...(parent ? { parent } : {}) });
    } catch (err) {
      sitemaps.push({ url: next, urls: 0, ...(parents.has(next) ? { parent: parents.get(next) } : {}), error: (err as Error).message });
    }
  }
  return { urls: [...urls], sitemaps, truncated };
}

const attrs = (tag: string) => {
  const out: Record<string, string> = {};
  for (const m of tag.matchAll(/([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g)) {
    out[m[1].toLowerCase()] = decodeEntities(m[2] ?? m[3] ?? m[4] ?? "");
  }
  return out;
};

export interface PageHead {
  title?: string;
  metaDescription?: string;
  lang?: string;
  canonical: string[];
  metaRobots: string[];
  hreflang: { hreflang: string; href: string }[];
}

/** Regex-based <head> parse: enough for canonical, robots and hreflang tags. */
export function parseHead(html: string, baseUrl: string): PageHead {
  const end = html.search(/<\/head\s*>/i);
  const head = end === -1 ? html : html.slice(0, end);
  const abs = (href: string) => {
    try {
      return new URL(href, baseUrl).href;
    } catch {
      return href;
    }
  };
  const out: PageHead = { canonical: [], metaRobots: [], hreflang: [] };
  const htmlTag = html.match(/<html\b[^>]*>/i);
  if (htmlTag) out.lang = attrs(htmlTag[0]).lang;
  const title = head.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
  if (title) out.title = decodeEntities(title[1].trim());
  for (const [tag] of head.matchAll(/<(?:link|meta)\b[^>]*>/gi)) {
    const a = attrs(tag);
    const rel = (a.rel ?? "").toLowerCase().split(/\s+/);
    if (tag.toLowerCase().startsWith("<link")) {
      if (rel.includes("canonical") && a.href) out.canonical.push(abs(a.href));
      if (rel.includes("alternate") && a.hreflang && a.href) out.hreflang.push({ hreflang: a.hreflang, href: abs(a.href) });
    } else if (["robots", "googlebot"].includes((a.name ?? "").toLowerCase()) && a.content) {
      out.metaRobots.push(`${a.name.toLowerCase()}: ${a.content}`);
    } else if ((a.name ?? "").toLowerCase() === "description" && a.content !== undefined && out.metaDescription === undefined) {
      out.metaDescription = a.content.trim();
    }
  }
  return out;
}

export interface PageBody {
  h1Count: number;
  wordCount: number;
  links: string[];
  jsonLd: { types: string[]; valid: boolean; error?: string }[];
}

/** Links (absolute, no fragment, deduplicated), H1s, visible word count and JSON-LD blocks. */
export function parseBody(html: string, baseUrl: string): PageBody {
  const jsonLd: PageBody["jsonLd"] = [];
  for (const m of html.matchAll(/<script\b[^>]*type\s*=\s*["']?application\/ld\+json["']?[^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      const types = new Set<string>();
      const walk = (node: unknown) => {
        if (Array.isArray(node)) return node.forEach(walk);
        if (!node || typeof node !== "object") return;
        const t = (node as Record<string, unknown>)["@type"];
        for (const x of Array.isArray(t) ? t : t ? [t] : []) types.add(String(x));
        const graph = (node as Record<string, unknown>)["@graph"];
        if (graph) walk(graph);
      };
      walk(JSON.parse(m[1]));
      jsonLd.push({ types: [...types], valid: true });
    } catch (err) {
      jsonLd.push({ types: [], valid: false, error: (err as Error).message });
    }
  }
  const links = new Set<string>();
  for (const [tag] of html.matchAll(/<a\b[^>]*>/gi)) {
    const href = attrs(tag).href;
    if (!href || /^(#|mailto:|tel:|javascript:)/i.test(href)) continue;
    try {
      const u = new URL(href, baseUrl);
      u.hash = "";
      links.add(u.href);
    } catch {
      // unparseable href: skip
    }
  }
  const text = html
    .replace(/<(script|style|noscript|template|svg)\b[\s\S]*?<\/\1>/gi, " ")
    .replace(/<head\b[\s\S]*?<\/head>/i, " ")
    .replace(/<[^>]+>/g, " ");
  const words = decodeEntities(text).match(/[\p{L}\p{N}]+(?:['’-][\p{L}\p{N}]+)*/gu);
  return {
    h1Count: (html.match(/<h1\b/gi) ?? []).length,
    wordCount: words?.length ?? 0,
    links: [...links],
    jsonLd,
  };
}

/** Google's robots.txt rules: most specific user-agent group, longest matching path wins, allow wins ties. */
export function robotsAllows(robotsTxt: string, url: string, agent = "googlebot"): { allowed: boolean; rule?: string } {
  const groups: { agents: string[]; rules: { allow: boolean; path: string }[] }[] = [];
  let current: (typeof groups)[number] | undefined;
  let lastWasAgent = false;
  for (const raw of robotsTxt.split(/\r?\n/)) {
    const line = raw.replace(/#.*/, "").trim();
    const m = line.match(/^([a-z-]+)\s*:\s*(.*)$/i);
    if (!m) continue;
    const key = m[1].toLowerCase();
    const value = m[2].trim();
    if (key === "user-agent") {
      if (!lastWasAgent) groups.push((current = { agents: [], rules: [] }));
      current!.agents.push(value.toLowerCase());
      lastWasAgent = true;
    } else if ((key === "allow" || key === "disallow") && current) {
      if (value) current.rules.push({ allow: key === "allow", path: value });
      lastWasAgent = false;
    } else {
      lastWasAgent = false;
    }
  }
  const named = groups.filter((g) => g.agents.includes(agent));
  const rules = (named.length ? named : groups.filter((g) => g.agents.includes("*"))).flatMap((g) => g.rules);
  const u = new URL(url);
  const target = u.pathname + u.search;
  let best: { allow: boolean; path: string } | undefined;
  for (const r of rules) {
    const anchored = r.path.endsWith("$");
    const body = (anchored ? r.path.slice(0, -1) : r.path).replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
    const re = new RegExp(`^${body}${anchored ? "$" : ""}`);
    if (!re.test(target)) continue;
    if (!best || r.path.length > best.path.length || (r.path.length === best.path.length && r.allow)) best = r;
  }
  return best ? { allowed: best.allow, rule: `${best.allow ? "Allow" : "Disallow"}: ${best.path}` } : { allowed: true };
}

export function sample<T>(items: T[], n: number): T[] {
  const a = [...items];
  for (let i = 0; i < Math.min(n, a.length); i++) {
    const j = i + Math.floor(Math.random() * (a.length - i));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a.slice(0, n);
}

export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]);
      }
    }),
  );
  return out;
}
