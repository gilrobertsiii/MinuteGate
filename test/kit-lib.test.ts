import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

// MG-50 follow-ups (PR #28 review and Debug notes): the kit builder's helpers.
const lib = () => import(pathToFileURL(resolve("scripts/kit-lib.mjs")).href);

test("the kit builder runs npm without npm_execpath, and never through another package manager", async () => {
  const { npmCommand } = await lib();
  const npm = process.platform === "win32" ? "npm.cmd" : "npm";
  assert.deepEqual(npmCommand({}, "/usr/bin/node"), { command: npm, prefix: [] });
  assert.deepEqual(npmCommand({ npm_execpath: "/opt/npm/bin/npm-cli.js" }, "/usr/bin/node"), {
    command: "/usr/bin/node",
    prefix: ["/opt/npm/bin/npm-cli.js"],
  });
  assert.deepEqual(npmCommand({ npm_execpath: "/opt/yarn/bin/yarn.js" }, "/usr/bin/node"), { command: npm, prefix: [] });
  assert.deepEqual(npmCommand({ npm_execpath: "/opt/pnpm/bin/pnpm.cjs" }, "/usr/bin/node"), { command: npm, prefix: [] });
});

test("failed-run evidence redacts hosts and ports as well as URLs and IDs", async () => {
  const { redact } = await lib();
  const text = [
    "Error: connect ECONNREFUSED 127.0.0.1:5433",
    "connect ECONNREFUSED [::1]:5432 and [fd00:ec2::254]",
    "getaddrinfo ENOTFOUND db.internal.example:5432",
    "localhost:8545 refused",
    "at postgres://postgres:secret@db.internal.example:5432/app",
    "quote mg_123abc start mgk_9 evt_tx_77",
    "kept: T05 [1] 12:34:56 node v24.1.0 better-sqlite3@12.11.1",
  ].join("\n");
  const out = redact(text, "postgres://postgres:secret@db.internal.example:5432/app");
  for (const leak of ["127.0.0.1", "5433", "::1", "fd00", "db.internal", "8545", "secret", "mg_123", "mgk_9", "evt_tx_77"])
    assert.ok(!out.includes(leak), leak + " in " + out);
  assert.match(out, /kept: T05 \[1\] 12:34:56 node v24\.1\.0 better-sqlite3@12\.11\.1/);
});

test("redaction covers unbracketed IPv6, single-label hosts, DNS errors, any-case schemes and credential URLs", async () => {
  const { redact } = await lib();
  const cases: Array<[string, string, string[]]> = [
    ["connect ECONNREFUSED ::1:5433", "connect ECONNREFUSED [redacted-host]", ["::1", "5433"]],
    ["connect ECONNREFUSED fe80::1%eth0:5432 (zone)", "connect ECONNREFUSED [redacted-host] (zone)", ["fe80", "eth0", "5432"]],
    ["connect ECONNREFUSED 2001:db8:0:0:0:0:0:1", "connect ECONNREFUSED [redacted-host]", ["2001", "db8"]],
    ["connect ECONNREFUSED db:5432", "connect ECONNREFUSED [redacted-host]", ["db:", "5432"]],
    ["getaddrinfo ENOTFOUND db-primary", "getaddrinfo ENOTFOUND [redacted-host]", ["db-primary"]],
    ["getaddrinfo EAI_AGAIN pg.internal, retrying", "getaddrinfo EAI_AGAIN [redacted-host], retrying", ["pg.internal"]],
    ["at POSTGRES://app@pg-1/app", "at [redacted-url]", ["app@", "pg-1"]],
    ["fetch https://user:hunter2@api.example/v1 failed", "fetch [redacted-url] failed", ["hunter2", "api.example"]],
    ["redis://:token@cache failed", "[redacted-url] failed", ["token", "cache"]],
  ];
  for (const [input, want, leaks] of cases) {
    const out = redact(input, "");
    assert.equal(out, want, input);
    for (const leak of leaks) assert.ok(!out.includes(leak), leak + " in " + out);
  }
  // The host named in MG_TEST_POSTGRES, wherever it appears on its own.
  const url = "postgres://postgres@pgprimary:5433/postgres";
  assert.equal(
    redact("pool to pgprimary failed; PGPRIMARY:5433 down; pgprimary.", url),
    "pool to [redacted-host] failed; [redacted-host] down; [redacted-host].",
  );
  assert.equal(redact("pgprimary-2 and pgprimary.example.org stay", url), "pgprimary-2 and pgprimary.example.org stay");
  // Ordinary error text is kept: times, versions, ratios, short counts, words.
  const kept = "T05 failed at 12:34:56.789 (2026-12-28T12:00:00Z): expected 3, got: 2; retry:1 of 3; node v22.24.0; a: b";
  assert.equal(redact(kept, ""), kept);
});

test("--out containment resolves symlinks before checking it is inside handoff/", async (t) => {
  const { containedOut } = await lib();
  const dir = mkdtempSync(join(tmpdir(), "mg-kit-out-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const base = join(dir, "repo", "handoff");
  const elsewhere = join(dir, "elsewhere");
  mkdirSync(base, { recursive: true });
  mkdirSync(elsewhere);
  symlinkSync(elsewhere, join(base, "link"), "dir");
  assert.equal(containedOut(base, join(base, "minutegate-x")), join(base, "minutegate-x"));
  assert.equal(containedOut(base, join(base, "new", "deeper")), join(base, "new", "deeper"));
  assert.equal(containedOut(base, join(base, "link")), null);
  assert.equal(containedOut(base, join(base, "link", "kit")), null);
  assert.equal(containedOut(base, join(base, "..", "outside")), null);
  assert.equal(containedOut(base, base), null);
  // A handoff/ that is itself a link is followed to where it really is.
  const linkedBase = join(dir, "repo", "handoff-link");
  symlinkSync(base, linkedBase, "dir");
  assert.equal(containedOut(linkedBase, join(linkedBase, "kit")), join(base, "kit"));
});
