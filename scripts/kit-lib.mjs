// MG-50 follow-ups: the handoff kit builder's pure helpers, kept apart so the
// test suite can check them without building a kit.
import { realpathSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";

// How to run npm: through the npm CLI that launched us when there is one
// (`npm run handoff:kit`), else the `npm` on PATH (`node scripts/handoff-kit.mjs`).
// npm_execpath is used only when it names npm's own CLI script, never
// another package manager's.
export function npmCommand(env = process.env, node = process.execPath) {
  const p = env.npm_execpath;
  if (p && /^npm-cli\.(?:c|m)?js$/.test(basename(p))) return { command: node, prefix: [p] };
  return { command: process.platform === "win32" ? "npm.cmd" : "npm", prefix: [] };
}

// Evidence never carries IDs, start keys, transaction IDs, the database URL
// or its host, any URL with credentials, or a host and port (a failed
// connection names them).
export function redact(text, databaseUrl = process.env.MG_TEST_POSTGRES) {
  let t = String(text ?? "");
  if (databaseUrl) {
    t = t.split(databaseUrl).join("[redacted-url]");
    const host = databaseHost(databaseUrl);
    // The database host (and any port after it) wherever it appears, as a
    // whole host name only.
    if (host)
      t = t.replace(
        new RegExp("(?<![A-Za-z0-9-])" + escapeRegExp(host) + "(?::\\d{1,5})?(?![A-Za-z0-9-]|\\.[A-Za-z0-9])", "gi"),
        "[redacted-host]",
      );
  }
  return t
    // Any URL with a user (and password) in it, and any Postgres URL, any case.
    .replace(/\b[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s"'\/@]*@[^\s"']+/g, "[redacted-url]")
    .replace(/\bpostgres(?:ql)?:\/\/[^\s"']+/gi, "[redacted-url]")
    // The host a failed DNS lookup names (getaddrinfo ENOTFOUND db-primary).
    .replace(/\b(ENOTFOUND|EAI_AGAIN|EAI_NONAME|EAI_FAIL)\s+[^\s"',)]+/g, "$1 [redacted-host]")
    // IPv6 in brackets always has a colon, so a JSON array such as [1] stays.
    .replace(/\[[0-9A-Fa-f.]*:[0-9A-Fa-f:.]*(?:%[0-9A-Za-z._~-]+)?\](?::\d{1,5})?/g, "[redacted-host]")
    // Unbracketed IPv6, with any zone and port (::1:5433, fe80::1%eth0:5432).
    // Only a "::" or all eight groups make it one, so a time (12:34:56) stays.
    .replace(
      /(?<![\w.:%-])[0-9A-Fa-f:]*:[0-9A-Fa-f:.]*(?:%[0-9A-Za-z._~-]+)?(?::\d{1,5})?/g,
      (m) => (m.includes("::") || (m.split("%")[0].match(/:/g) ?? []).length >= 7 ? "[redacted-host]" : m),
    )
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d{1,5})?\b/g, "[redacted-host]")
    .replace(/\b(?:localhost|(?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,}):\d{1,5}\b/g, "[redacted-host]")
    // A single-label host and port (db:5432): a lower-case label that is not
    // part of a longer word, path or time, and a port of two digits or more.
    .replace(/(?<![\w.:\/@-])[a-z][a-z0-9-]*:\d{2,5}(?![\d:])/g, "[redacted-host]")
    .replace(/(?:mg[a-z]?_|evt_tx_|evt_|sim_)[0-9A-Za-z_-]*/g, "[redacted]");
}
function databaseHost(url) {
  try {
    return new URL(url).hostname.replace(/^\[|\]$/g, "") || null;
  } catch {
    return null;
  }
}
const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// The real path of `target`, resolving symlinks in every part that exists.
function realish(target) {
  const missing = [];
  let at = resolve(target);
  for (;;) {
    try {
      return join(realpathSync(at), ...missing.reverse());
    } catch (e) {
      if (e?.code !== "ENOENT") throw e;
      const up = dirname(at);
      if (up === at) return join(at, ...missing.reverse());
      missing.push(basename(at));
      at = up;
    }
  }
}
// The kit directory to write, or null when it would land outside `base`
// once symlinks are resolved (a link inside handoff/ that points elsewhere).
export function containedOut(base, out) {
  const realBase = realish(base);
  const realOut = realish(out);
  return realOut.startsWith(realBase + sep) ? realOut : null;
}
