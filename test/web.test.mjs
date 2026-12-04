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
