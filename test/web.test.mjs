import { test } from "node:test";
import assert from "node:assert/strict";
import { parseHead, parseSitemap, propertyScope, robotsAllows, sample } from "../dist/web.js";

test("propertyScope keeps fetches inside the property", () => {
  const dom = propertyScope("sc-domain:example.com");
  assert.ok(dom(new URL("https://example.com/a")));
  assert.ok(dom(new URL("https://app.example.com/")));
  assert.ok(!dom(new URL("https://evilexample.com/")));
  assert.ok(!dom(new URL("http://127.0.0.1/")));
  assert.ok(!dom(new URL("file:///etc/passwd")));
  const prefix = propertyScope("https://example.com/blog/");
  assert.ok(prefix(new URL("https://example.com/robots.txt")));
  assert.ok(!prefix(new URL("http://example.com/")));
  assert.ok(!prefix(new URL("https://www.example.com/")));
});

test("parseSitemap reads urlset and index, with entities and CDATA", () => {
  const urlset = parseSitemap(`<?xml version="1.0"?><urlset xmlns="x"><url><loc> https://e.com/a?x=1&amp;y=2 </loc></url><url><loc><![CDATA[https://e.com/b]]></loc></url></urlset>`);
  assert.deepEqual(urlset, { kind: "urlset", locs: ["https://e.com/a?x=1&y=2", "https://e.com/b"] });
  const index = parseSitemap(`<sitemapindex><sitemap><loc>https://e.com/s1.xml</loc></sitemap></sitemapindex>`);
  assert.equal(index.kind, "index");
  assert.deepEqual(index.locs, ["https://e.com/s1.xml"]);
});

test("parseHead finds canonical, robots, hreflang, lang, title", () => {
  const h = parseHead(
    `<html lang="ms"><head><title>A &amp; B</title>
     <link rel="canonical" href="/en/">
     <meta name="robots" content="noindex, follow">
     <link rel='alternate' hreflang='en' href='https://e.com/en/'>
     <link hreflang="x-default" rel="alternate" href="/">
     </head><body><link rel="canonical" href="/ignored"></body></html>`,
    "https://e.com/page",
  );
  assert.equal(h.title, "A & B");
  assert.equal(h.lang, "ms");
  assert.deepEqual(h.canonical, ["https://e.com/en/"]);
  assert.deepEqual(h.metaRobots, ["robots: noindex, follow"]);
  assert.deepEqual(h.hreflang, [{ hreflang: "en", href: "https://e.com/en/" }, { hreflang: "x-default", href: "https://e.com/" }]);
});

test("robotsAllows follows Google precedence", () => {
  const txt = `User-agent: *\nDisallow: /\n\nUser-agent: Googlebot\nDisallow: /private\nAllow: /private/ok\nDisallow: /*.pdf$\n`;
  assert.deepEqual(robotsAllows(txt, "https://e.com/page"), { allowed: true });
  assert.equal(robotsAllows(txt, "https://e.com/private/x").allowed, false);
  assert.equal(robotsAllows(txt, "https://e.com/private/ok/1").allowed, true);
  assert.equal(robotsAllows(txt, "https://e.com/a/file.pdf").allowed, false);
  assert.equal(robotsAllows(txt, "https://e.com/a/file.pdf?x").allowed, true);
  assert.equal(robotsAllows("User-agent: *\nDisallow: /\n", "https://e.com/x").allowed, false);
  assert.deepEqual(robotsAllows("", "https://e.com/x"), { allowed: true });
});

test("sample returns n distinct items", () => {
  const s = sample([1, 2, 3, 4, 5], 3);
  assert.equal(new Set(s).size, 3);
  assert.equal(sample([1, 2], 5).length, 2);
});

import { createServer } from "node:http";
import { parseBody } from "../dist/web.js";
import { crawl } from "../dist/crawl.js";

test("parseBody finds links, H1s, words and JSON-LD", () => {
  const b = parseBody(
    `<html><head><title>x</title><script type="application/ld+json">{"@context":"https://schema.org","@graph":[{"@type":"Organization"},{"@type":["WebPage","FAQPage"]}]}</script>
     <script type="application/ld+json">{bad json</script></head>
     <body><h1>Hello world</h1><h1 class="x">Again</h1><script>var a = "not words";</script>
     <a href="/a#top">A</a><a href="/a">A2</a><a href="mailto:x@y">m</a><a href='https://other.com/'>o</a> it's three-part text</body></html>`,
    "https://e.com/",
  );
  assert.equal(b.h1Count, 2);
  assert.deepEqual(b.links, ["https://e.com/a", "https://other.com/"]);
  assert.deepEqual(b.jsonLd[0], { types: ["Organization", "WebPage", "FAQPage"], valid: true });
  assert.equal(b.jsonLd[1].valid, false);
  assert.equal(b.wordCount, 10);
});

test("parseHead reads meta description", () => {
  assert.equal(parseHead('<head><meta name="description" content=" Short desc "></head>', "https://e.com/").metaDescription, "Short desc");
});

test("crawl counts inlinks, finds broken links, respects robots and limits", async () => {
  const pages = {
    "/robots.txt": [200, "text/plain", "User-agent: *\nDisallow: /secret"],
    "/": [200, "text/html", '<a href="/a">a</a><a href="/b">b</a><a href="/secret">s</a><a href="https://other.com/">x</a>'],
    "/a": [200, "text/html", '<a href="/b">b</a><a href="/missing">m</a>'],
    "/b": [200, "text/html", '<meta name="robots" content="noindex"><a href="/">home</a>'],
    "/missing": [404, "text/html", "nope"],
  };
  const server = createServer((req, res) => {
    const [status, type, body] = pages[req.url] ?? [404, "text/plain", ""];
    res.writeHead(status, { "content-type": type }).end(body);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const inScope = (u) => u.origin === base;
  try {
    const r = await crawl([`${base}/`], inScope, { maxPages: 50, maxDepth: 5, concurrency: 2, delayMs: 0, respectRobots: true });
    assert.equal(r.complete, true);
    assert.equal(r.pages.get(`${base}/b`).inlinks, 2);
    assert.equal(r.pages.get(`${base}/b`).noindex, true);
    assert.equal(r.pages.get(`${base}/`).inlinks, 1);
    assert.equal(r.pages.get(`${base}/missing`).status, 404);
    assert.equal(r.pages.get(`${base}/missing`).foundOn, `${base}/a`);
    assert.deepEqual(r.blockedByRobots, [`${base}/secret`]);
    assert.equal(r.pages.has("https://other.com/"), false);
    assert.deepEqual(r.pages.get(`${base}/a`).outlinks, [`${base}/b`, `${base}/missing`]);
    assert.equal(r.pages.get(`${base}/missing`).outlinks, undefined);
    const limited = await crawl([`${base}/`], inScope, { maxPages: 2, maxDepth: 5, concurrency: 1, delayMs: 0, respectRobots: true });
    assert.equal(limited.complete, false);
  } finally {
    server.close();
  }
});

import { crawlDelayMs, retryAfterMs } from "../dist/crawl.js";

test("retryAfterMs reads seconds and HTTP dates", () => {
  assert.equal(retryAfterMs("3"), 3000);
  assert.equal(retryAfterMs(new Date(10_000).toUTCString(), 4_000), 6000);
  assert.equal(retryAfterMs(null), undefined);
  assert.equal(retryAfterMs("soon"), undefined);
});

test("crawlDelayMs reads robots.txt", () => {
  assert.equal(crawlDelayMs("User-agent: *\nCrawl-delay: 1.5\n"), 1500);
  assert.equal(crawlDelayMs("User-agent: *\n"), undefined);
});

test("crawl backs off on 429, spaces requests, reports persistent 429s", async () => {
  const hits = { "/flaky": 0 };
  const starts = [];
  const server = createServer((req, res) => {
    starts.push(Date.now());
    if (req.url === "/flaky" && hits["/flaky"]++ < 2) return res.writeHead(429, { "retry-after": "0" }).end();
    if (req.url === "/always") return res.writeHead(429, { "retry-after": "0" }).end();
    const body = req.url === "/" ? '<a href="/flaky">f</a><a href="/always">a</a>' : "ok";
    res.writeHead(200, { "content-type": "text/html" }).end(body);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const r = await crawl([`${base}/`], (u) => u.origin === base, { maxPages: 10, maxDepth: 2, concurrency: 1, delayMs: 50, maxDelayMs: 300, respectRobots: false });
    assert.equal(r.pages.get(`${base}/flaky`).status, 200);
    assert.equal(r.pages.get(`${base}/always`).status, 429);
    assert.equal(r.complete, false);
    assert.equal(r.rateLimit.retries, 5);
    assert.equal(r.rateLimit.finalDelayMs, 300);
    // Skip the first gap: the first request's server-side timestamp also includes connection setup.
    const gaps = starts.slice(1).map((t, i) => t - starts[i]).slice(1);
    assert.ok(Math.min(...gaps) >= 45, `requests too close: ${gaps}`);
  } finally {
    server.close();
  }
});

test("crawl stops when every page stays rate-limited", async () => {
  const server = createServer((req, res) => {
    if (req.url === "/") return res.writeHead(200, { "content-type": "text/html" }).end([1, 2, 3, 4, 5, 6, 7].map((i) => `<a href="/p${i}">x</a>`).join(""));
    res.writeHead(429, { "retry-after": "0" }).end();
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const r = await crawl([`${base}/`], (u) => u.origin === base, { maxPages: 50, maxDepth: 2, concurrency: 1, delayMs: 0, maxDelayMs: 10, respectRobots: false });
    assert.match(r.rateLimit.stoppedEarly ?? "", /rate-limited/);
    assert.equal(r.complete, false);
    assert.equal([...r.pages.values()].filter((p) => p.status === 429).length, 5);
  } finally {
    server.close();
  }
});
