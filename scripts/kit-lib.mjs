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
// or a host and port (a failed connection names them).
export function redact(text, databaseUrl = process.env.MG_TEST_POSTGRES) {
  let t = String(text ?? "");
  if (databaseUrl) t = t.split(databaseUrl).join("[redacted-url]");
  return t
    .replace(/postgres(?:ql)?:\/\/[^\s"']+/g, "[redacted-url]")
    // IPv6 in brackets always has a colon, so a JSON array such as [1] stays.
    .replace(/\[[0-9A-Fa-f.]*:[0-9A-Fa-f:.]*\](?::\d{1,5})?/g, "[redacted-host]")
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d{1,5})?\b/g, "[redacted-host]")
    .replace(/\b(?:localhost|(?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,}):\d{1,5}\b/g, "[redacted-host]")
    .replace(/(?:mg[a-z]?_|evt_tx_|evt_|sim_)[0-9A-Za-z_-]*/g, "[redacted]");
}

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
