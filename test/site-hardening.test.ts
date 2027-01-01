// MG-26: static site hardening. Reads site/ from disk only: checks the
// Vercel security headers, robots.txt, sitemap.xml and that referenced images exist.

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// Compiled to dist/test/, so the repository root is two levels up.
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SITE = join(ROOT, "site");

interface HeaderRule {
  source: string;
  headers: { key: string; value: string }[];
}

function readText(rel: string): string {
  return readFileSync(join(SITE, rel), "utf8");
}

const GLOBAL_SOURCE = "/(.*)";
const GLOBAL_CSP_SOURCE = "/((?!simulator(?:/|$)).*)";
const SIMULATOR_CSP_SOURCE = "/simulator((?:/.*)?)";

function headerRules(): HeaderRule[] {
  const config = JSON.parse(readText("vercel.json")) as { headers?: HeaderRule[] };
  return config.headers ?? [];
}

function globalHeaders(): Map<string, string> {
  const rule = headerRules().find((r) => r.source === GLOBAL_SOURCE);
  assert.ok(rule, "vercel.json has a headers rule for /(.*)");
  return new Map(rule.headers.map((h) => [h.key.toLowerCase(), h.value]));
}

// Vercel applies every matching header rule. Unknown patterns fail the test
// rather than being silently treated as non-matching.
function matchingRules(path: string): HeaderRule[] {
  return headerRules().filter((rule) => {
    assert.ok(
      [GLOBAL_SOURCE, GLOBAL_CSP_SOURCE, SIMULATOR_CSP_SOURCE].includes(rule.source),
      `unsupported header source pattern: ${rule.source}`
    );
    return new RegExp("^" + rule.source + "$").test(path);
  });
}

function cspRules(path: string): HeaderRule[] {
  return matchingRules(path).filter((rule) =>
    rule.headers.some((h) => h.key.toLowerCase() === "content-security-policy")
  );
}

function cspFor(path: string): string {
  const values: string[] = [];
  for (const rule of matchingRules(path)) {
    for (const h of rule.headers) {
      if (h.key.toLowerCase() === "content-security-policy") values.push(h.value);
    }
  }
  assert.equal(values.length, 1, `${path} has exactly one CSP header`);
  return values[0]!;
}

function pagePaths(page: string): string[] {
  const normalized = page.split("\\").join("/");
  const direct = "/" + normalized;
  if (normalized === "index.html") return ["/", direct];
  if (normalized.endsWith("/index.html")) {
    const dir = direct.slice(0, -"index.html".length);
    return [dir, dir.slice(0, -1), direct];
  }
  return [direct];
}

function parseCsp(value: string): Map<string, string> {
  const directives = new Map<string, string>();
  for (const part of value.split(";")) {
    const [name, ...sources] = part.trim().split(/\s+/);
    if (name) directives.set(name.toLowerCase(), sources.join(" "));
  }
  return directives;
}

function htmlPages(dir = SITE, rel = ""): string[] {
  const pages: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) pages.push(...htmlPages(full, join(rel, entry)));
    else if (entry.endsWith(".html")) pages.push(join(rel, entry));
  }
  return pages;
}

test("vercel.json sets the required security headers", () => {
  const headers = globalHeaders();
  assert.equal(headers.get("x-content-type-options"), "nosniff");
  assert.equal(headers.get("referrer-policy"), "strict-origin-when-cross-origin");
  assert.equal(headers.get("x-frame-options"), "DENY");
  assert.equal(
    headers.get("strict-transport-security"),
    "max-age=63072000; includeSubDomains; preload"
  );
  const permissions = headers.get("permissions-policy") ?? "";
  for (const feature of ["camera", "microphone", "geolocation", "payment", "usb"]) {
    assert.match(permissions, new RegExp(`(^|, )${feature}=\\(\\)`), feature);
  }
  assert.ok(!permissions.includes("interest-cohort"), "no retired interest-cohort token");
});

test("header CSP blocks framing and inline code", () => {
  const value = cspFor("/");
  assert.ok(value, "Content-Security-Policy header is set");
  const csp = parseCsp(value);
  assert.equal(csp.get("frame-ancestors"), "'none'");
  assert.ok(!value.includes("'unsafe-inline'"), "no 'unsafe-inline'");
  assert.ok(!value.includes("'unsafe-eval'"), "no 'unsafe-eval'");
});

test("every page has exactly one CSP header matching its meta CSP", () => {
  const pages = htmlPages();
  assert.ok(pages.length >= 7, "found the site pages");
  for (const page of pages) {
    const html = readText(page);
    const meta = /http-equiv="Content-Security-Policy"\s+content="([^"]+)"/.exec(html);
    assert.ok(meta, `${page} has a meta CSP`);
    for (const path of pagePaths(page)) {
      const header = cspFor(path);
      // Every page's header must be its meta CSP plus the single header-only
      // directive frame-ancestors 'none', which browsers ignore in meta tags.
      const normalize = (policy: string): string[] =>
        policy.trim().split(";").map((directive) => directive.trim().replace(/\s+/g, " "));
      const expected: string[] = [...normalize(String(meta[1])), "frame-ancestors 'none'"];
      assert.deepEqual(normalize(header), expected, `${path}: CSP header must equal the meta CSP plus frame-ancestors 'none'`);
    }
    // Nothing on the page needs inline code or styles.
    assert.doesNotMatch(html, /<script(?![^>]*\ssrc=)[^>]*>/, `${page}: no inline <script>`);
    assert.doesNotMatch(html, /<style[\s>]/, `${page}: no <style> block`);
    assert.doesNotMatch(html, /\sstyle="/, `${page}: no style attribute`);
    assert.doesNotMatch(html, /\son[a-z]+="/, `${page}: no inline event handler`);
  }
});

test("simulator and homepage match disjoint CSP header rules", () => {
  assert.deepEqual(cspRules("/simulator/").map((r) => r.source), [SIMULATOR_CSP_SOURCE]);
  assert.deepEqual(cspRules("/").map((r) => r.source), [GLOBAL_CSP_SOURCE]);

  for (const path of [
    "/simulator",
    "/simulator/",
    "/simulator/index.html",
    ...readdirSync(join(SITE, "simulator")).map((name) => "/simulator/" + name)
  ]) {
    assert.deepEqual(cspRules(path).map((r) => r.source), [SIMULATOR_CSP_SOURCE], path);
    const simulatorMeta = /http-equiv="Content-Security-Policy"\s+content="([^"]+)"/.exec(readText("simulator/index.html"));
    assert.ok(simulatorMeta, "simulator has a meta CSP");
    assert.equal(cspFor(path), String(simulatorMeta[1]) + "; frame-ancestors 'none'", path);
    const frames = matchingRules(path).flatMap((r) => r.headers).filter((h) => h.key.toLowerCase() === "x-frame-options");
    assert.deepEqual(frames.map((h) => h.value), ["DENY"], path + ": X-Frame-Options");
  }
  for (const path of ["/", "/index.html", "/docs/", "/404.html", "/styles.css", "/simulators", "/simulator-other"]) {
    assert.deepEqual(cspRules(path).map((r) => r.source), [GLOBAL_CSP_SOURCE], path);
  }
});

test("no CSP header contains unsafe inline code, eval, or a wildcard source", () => {
  const policies = headerRules().flatMap((rule) =>
    rule.headers.filter((h) =>
      ["content-security-policy", "content-security-policy-report-only"].includes(h.key.toLowerCase())
    ).map((h) => ({ source: rule.source, value: h.value }))
  );
  assert.ok(policies.length > 0, "CSP headers are set");
  for (const { source, value } of policies) {
    assert.ok(!value.toLowerCase().includes("'unsafe-inline'"), `${source}: no 'unsafe-inline'`);
    assert.ok(!value.toLowerCase().includes("'unsafe-eval'"), `${source}: no 'unsafe-eval'`);
    assert.ok(!value.split(/[\s;,]+/).includes("*"), `${source}: no bare * source`);
  }
});

test("robots.txt allows crawling and points to the sitemap", () => {
  const robots = readText("robots.txt");
  assert.match(robots, /^User-agent: \*$/m);
  assert.match(robots, /^Allow: \/$/m);
  assert.doesNotMatch(robots, /^Disallow: \/\s*$/m);
  assert.match(robots, /^Sitemap: https:\/\/minutegate\.dev\/sitemap\.xml$/m);
});

test("every sitemap URL maps to an existing page", () => {
  const sitemap = readText("sitemap.xml");
  const urls = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
  assert.deepEqual(
    urls.map((u) => new URL(u).pathname).sort(),
    ["/", "/about/", "/apps/", "/docs/", "/protocol/", "/quickstart/"]
  );
  for (const url of urls) {
    const { origin, pathname } = new URL(url);
    assert.equal(origin, "https://minutegate.dev");
    assert.ok(pathname.endsWith("/"), `${url} ends with a slash`);
    assert.ok(existsSync(join(SITE, pathname, "index.html")), `${url} has an index.html`);
  }
});

test("every image the site references exists", () => {
  for (const page of htmlPages()) {
    const html = readText(page);
    const refs = [
      ...[...html.matchAll(/\ssrc="(images\/[^"]+)"/g)].map((m) => m[1]),
      ...[...html.matchAll(/\ssrcset="([^"]+)"/g)].flatMap((m) =>
        m[1].split(",").map((c) => c.trim().split(/\s+/)[0])
      ),
    ];
    for (const ref of refs) {
      assert.ok(existsSync(join(SITE, dirname(page), ref)), `${page}: ${ref} exists`);
    }
  }
});

test("home page keeps Grok captions, JPEG fallbacks, picture variants, and footer credit", () => {
  const html = readText("index.html");
  assert.equal(
    [...html.matchAll(/AI concept · Created with Grok/g)].length,
    5,
    "five Grok captions remain"
  );
  assert.match(html, /Concept illustrations created with Grok\./);

  const jpegFallbacks = [
    "images/mg-hero-desktop.jpg",
    "images/mg-hero-mobile.jpg",
    "images/mg-how-it-works.jpg",
    "images/mg-per-minute.jpg",
    "images/mg-agents.jpg",
    "images/mg-open-source.jpg",
  ];
  for (const jpeg of jpegFallbacks) {
    assert.ok(
      html.includes(`src="${jpeg}"`) || html.includes(`srcset="${jpeg}"`),
      `${jpeg} remains a JPEG fallback`
    );
  }

  const stems = [
    "mg-hero-desktop",
    "mg-hero-mobile",
    "mg-how-it-works",
    "mg-per-minute",
    "mg-agents",
    "mg-open-source",
  ];
  for (const stem of stems) {
    assert.match(html, new RegExp(`type="image/avif"[\\s\\S]{0,400}srcset="images/${stem}-`));
    assert.match(html, new RegExp(`type="image/webp"[\\s\\S]{0,400}srcset="images/${stem}-`));
  }
});

test("trailingSlash permanently redirects /simulator to /simulator/", () => {
  const config = JSON.parse(readText("vercel.json")) as {
    trailingSlash?: boolean;
    redirects?: unknown[];
    routes?: unknown[];
  };
  assert.equal(config.trailingSlash, true);
  assert.equal(config.redirects, undefined, "no conflicting redirects");
  assert.equal(config.routes, undefined, "no conflicting routes");
  const destination = "/simulator" + "/";
  assert.ok(existsSync(join(SITE, destination, "index.html")));
  assert.ok(destination.endsWith("/"));
});

test("/simulator, its redirect destination, and all other pages match security header rules", () => {
  const baseline = globalHeaders();
  for (const page of htmlPages()) {
    const meta = /http-equiv="Content-Security-Policy"\s+content="([^"]+)"/.exec(readText(page));
    assert.ok(meta, page + " has a meta CSP");
    for (const path of pagePaths(page)) {
      const values = (key: string): string[] =>
        matchingRules(path).flatMap((r) => r.headers)
          .filter((h) => h.key.toLowerCase() === key)
          .map((h) => h.value);
      for (const [key, value] of baseline) {
        assert.deepEqual(values(key), [value], path + ": " + key);
      }
      assert.equal(values("x-frame-options")[0], "DENY", path);
      assert.deepEqual(values("content-security-policy"), [String(meta[1]) + "; frame-ancestors 'none'"], path);
    }
  }
  const simulatorMeta = /http-equiv="Content-Security-Policy"\s+content="([^"]+)"/.exec(readText("simulator/index.html"));
  assert.ok(simulatorMeta);
  for (const path of [
    "/simulator",
    "/simulator/",
    "/simulator/index.html",
    ...readdirSync(join(SITE, "simulator")).map((name) => "/simulator/" + name)
  ]) {
    assert.equal(cspFor(path), String(simulatorMeta[1]) + "; frame-ancestors 'none'", path);
  }
});
