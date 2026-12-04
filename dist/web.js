import { gunzipSync } from "node:zlib";
const USER_AGENT = "Mozilla/5.0 (compatible; gsc-mcp; +https://github.com/afiqiqmal/gsc-mcp)";
const TIMEOUT_MS = 20_000;
const MAX_REDIRECTS = 5;
/**
 * Fetches are limited to the Search Console property, so a prompt can't point the tool
 * at internal hosts. Domain property: the domain and its subdomains. URL-prefix property: its origin.
 */
export function propertyScope(siteUrl) {
    if (siteUrl.startsWith("sc-domain:")) {
        const domain = siteUrl.slice("sc-domain:".length).toLowerCase();
        return (u) => isWeb(u) && (u.hostname === domain || u.hostname.endsWith(`.${domain}`));
    }
    const origin = new URL(siteUrl).origin;
    return (u) => isWeb(u) && u.origin === origin;
}
const isWeb = (u) => u.protocol === "https:" || u.protocol === "http:";
export async function scopedFetch(url, inScope, opts) {
    let current = new URL(url);
    const redirects = [];
    for (;;) {
        if (!inScope(current))
            throw new Error(`${current.href} is outside this Search Console property`);
        const res = await fetch(current, {
            redirect: "manual",
            signal: AbortSignal.timeout(TIMEOUT_MS),
            headers: { "User-Agent": USER_AGENT, Accept: opts.accept ?? "*/*" },
        });
        const location = res.headers.get("location");
        if (res.status >= 300 && res.status < 400 && location) {
            await res.body?.cancel();
            if (redirects.length >= MAX_REDIRECTS)
                throw new Error(`More than ${MAX_REDIRECTS} redirects from ${url}`);
            redirects.push(current.href);
            current = new URL(location, current);
            continue;
        }
        return { url: current.href, status: res.status, redirects, headers: res.headers, body: await readBody(res, opts.maxBytes) };
    }
}
async function readBody(res, maxBytes) {
    const chunks = [];
    let size = 0;
    if (res.body) {
        for await (const chunk of res.body) {
            size += chunk.byteLength;
            if (size > maxBytes) {
                await res.body.cancel();
                throw new Error(`Response from ${res.url} is larger than ${Math.round(maxBytes / 1e6)} MB`);
            }
            chunks.push(chunk);
        }
    }
    let buf = Buffer.concat(chunks);
    if (buf[0] === 0x1f && buf[1] === 0x8b)
        buf = gunzipSync(buf, { maxOutputLength: maxBytes });
    return buf.toString("utf8");
}
const decodeEntities = (s) => s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;|&#39;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&amp;/g, "&");
export function parseSitemap(xml) {
    const kind = /<(?:\w+:)?sitemapindex[\s>]/i.test(xml) ? "index" : "urlset";
    const locs = [...xml.matchAll(/<(?:\w+:)?loc>\s*(?:<!\[CDATA\[)?\s*(.*?)\s*(?:\]\]>)?\s*<\/(?:\w+:)?loc>/gis)].map((m) => decodeEntities(m[1]));
    return { kind, locs };
}
/** Reads sitemaps, following sitemap indexes, within the property. */
export async function collectSitemapUrls(roots, inScope, limits = { maxSitemaps: 100, maxUrls: 500_000 }) {
    const queue = [...roots];
    const seen = new Set();
    const urls = new Set();
    const sitemaps = [];
    let truncated = false;
    while (queue.length) {
        const next = queue.shift();
        if (seen.has(next))
            continue;
        if (seen.size >= limits.maxSitemaps) {
            truncated = true;
            break;
        }
        seen.add(next);
        try {
            const res = await scopedFetch(next, inScope, { maxBytes: 60_000_000, accept: "application/xml,text/xml,*/*" });
            if (res.status !== 200)
                throw new Error(`HTTP ${res.status}`);
            const { kind, locs } = parseSitemap(res.body);
            if (kind === "index") {
                queue.push(...locs);
                sitemaps.push({ url: next, urls: 0 });
                continue;
            }
            for (const loc of locs) {
                if (urls.size >= limits.maxUrls) {
                    truncated = true;
                    break;
                }
                urls.add(loc);
            }
            sitemaps.push({ url: next, urls: locs.length });
        }
        catch (err) {
            sitemaps.push({ url: next, urls: 0, error: err.message });
        }
    }
    return { urls: [...urls], sitemaps, truncated };
}
const attrs = (tag) => {
    const out = {};
    for (const m of tag.matchAll(/([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g)) {
        out[m[1].toLowerCase()] = decodeEntities(m[2] ?? m[3] ?? m[4] ?? "");
    }
    return out;
};
/** Regex-based <head> parse: enough for canonical, robots and hreflang tags. */
export function parseHead(html, baseUrl) {
    const end = html.search(/<\/head\s*>/i);
    const head = end === -1 ? html : html.slice(0, end);
    const abs = (href) => {
        try {
            return new URL(href, baseUrl).href;
        }
        catch {
            return href;
        }
    };
    const out = { canonical: [], metaRobots: [], hreflang: [] };
    const htmlTag = html.match(/<html\b[^>]*>/i);
    if (htmlTag)
        out.lang = attrs(htmlTag[0]).lang;
    const title = head.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
    if (title)
        out.title = decodeEntities(title[1].trim());
    for (const [tag] of head.matchAll(/<(?:link|meta)\b[^>]*>/gi)) {
        const a = attrs(tag);
        const rel = (a.rel ?? "").toLowerCase().split(/\s+/);
        if (tag.toLowerCase().startsWith("<link")) {
            if (rel.includes("canonical") && a.href)
                out.canonical.push(abs(a.href));
            if (rel.includes("alternate") && a.hreflang && a.href)
                out.hreflang.push({ hreflang: a.hreflang, href: abs(a.href) });
        }
        else if (["robots", "googlebot"].includes((a.name ?? "").toLowerCase()) && a.content) {
            out.metaRobots.push(`${a.name.toLowerCase()}: ${a.content}`);
        }
    }
    return out;
}
/** Google's robots.txt rules: most specific user-agent group, longest matching path wins, allow wins ties. */
export function robotsAllows(robotsTxt, url, agent = "googlebot") {
    const groups = [];
    let current;
    let lastWasAgent = false;
    for (const raw of robotsTxt.split(/\r?\n/)) {
        const line = raw.replace(/#.*/, "").trim();
        const m = line.match(/^([a-z-]+)\s*:\s*(.*)$/i);
        if (!m)
            continue;
        const key = m[1].toLowerCase();
        const value = m[2].trim();
        if (key === "user-agent") {
            if (!lastWasAgent)
                groups.push((current = { agents: [], rules: [] }));
            current.agents.push(value.toLowerCase());
            lastWasAgent = true;
        }
        else if ((key === "allow" || key === "disallow") && current) {
            if (value)
                current.rules.push({ allow: key === "allow", path: value });
            lastWasAgent = false;
        }
        else {
            lastWasAgent = false;
        }
    }
    const named = groups.filter((g) => g.agents.includes(agent));
    const rules = (named.length ? named : groups.filter((g) => g.agents.includes("*"))).flatMap((g) => g.rules);
    const u = new URL(url);
    const target = u.pathname + u.search;
    let best;
    for (const r of rules) {
        const anchored = r.path.endsWith("$");
        const body = (anchored ? r.path.slice(0, -1) : r.path).replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
        const re = new RegExp(`^${body}${anchored ? "$" : ""}`);
        if (!re.test(target))
            continue;
        if (!best || r.path.length > best.path.length || (r.path.length === best.path.length && r.allow))
            best = r;
    }
    return best ? { allowed: best.allow, rule: `${best.allow ? "Allow" : "Disallow"}: ${best.path}` } : { allowed: true };
}
export function sample(items, n) {
    const a = [...items];
    for (let i = 0; i < Math.min(n, a.length); i++) {
        const j = i + Math.floor(Math.random() * (a.length - i));
        [a[i], a[j]] = [a[j], a[i]];
    }
    return a.slice(0, n);
}
export async function mapLimit(items, limit, fn) {
    const out = new Array(items.length);
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
        while (next < items.length) {
            const i = next++;
            out[i] = await fn(items[i]);
        }
    }));
    return out;
}
