// MG-50: build the MinuteGate side of the FanParking handoff kit.
//
//   npm run handoff:kit [-- --out <dir>] [-- --reviewer <name>]
//
// Packs the private archive (nothing is published), installs it in a clean
// consumer, runs the acceptance suite and the restart recovery drill against
// the installed archive, and writes the archive, its integrity, the
// changelog, schemas, fixtures, migration and rollback notes, both example
// consumers and the redacted evidence to one directory. PostgreSQL runs only
// when MG_TEST_POSTGRES points at a disposable database; otherwise it is
// recorded as not run. No live payment path is activated.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, relative, resolve } from "node:path";

const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : fallback;
};
const pkg = JSON.parse(readFileSync("package.json", "utf8"));
const out = opt("--out", join("handoff", "minutegate-" + pkg.version));
const reviewer = opt("--reviewer", "unreviewed");
const git = (...a) => execFileSync("git", a, { encoding: "utf8" }).trim();
const commit = git("rev-parse", "HEAD");
const dirty = git("status", "--porcelain").length > 0;
const npm = (a, cwd) =>
  execFileSync(process.execPath, [process.env.npm_execpath, ...a], { cwd, encoding: "utf8" });
const version = (name) => JSON.parse(readFileSync(join("node_modules", name, "package.json"), "utf8")).version;

rmSync(out, { recursive: true, force: true });
for (const d of ["archive", "contracts", "docs", "examples", "evidence"]) mkdirSync(join(out, d), { recursive: true });

// 1. The pinned archive and its integrity.
const [artifact] = JSON.parse(npm(["pack", "--json", "--pack-destination", join(out, "archive")], process.cwd()));
const archive = resolve(out, "archive", artifact.filename);

// 2. A clean consumer with the archive and the optional store drivers.
const app = mkdtempSync(join(tmpdir(), "mg-kit-"));
const evidence = [];
try {
  writeFileSync(join(app, "package.json"), JSON.stringify({ private: true, type: "module" }));
  npm(
    ["install", "--no-audit", "--no-fund", archive, "better-sqlite3@" + version("better-sqlite3"), "pg@" + version("pg")],
    app,
  );
  for (const s of ["acceptance.mjs", "recovery-drill.mjs"]) copyFileSync(join("scripts", s), join(app, s));
  for (const engine of ["sqlite", "postgres"]) {
    for (const [name, script] of [
      ["acceptance", "acceptance.mjs"],
      ["drill", "recovery-drill.mjs"],
    ]) {
      const file = join(out, "evidence", name + "-" + engine + ".jsonl");
      if (engine === "postgres" && !process.env.MG_TEST_POSTGRES) {
        writeFileSync(file, JSON.stringify({ engine, outcome: "unrun", note: "MG_TEST_POSTGRES not set" }) + "\n");
        evidence.push({ run: name, engine, outcome: "unrun" });
        continue;
      }
      const text = execFileSync(process.execPath, [script, "--engine", engine], { cwd: app, encoding: "utf8" });
      writeFileSync(file, text);
      const summary = JSON.parse(text.trim().split("\n").pop());
      assert.equal(summary.unexplained, 0, name + " " + engine + " unexplained");
      evidence.push({ run: name, engine, outcome: summary.fail > 0 ? "fail" : "pass", summary });
    }
  }
} finally {
  rmSync(app, { recursive: true, force: true });
}

// 3. Contracts, docs and both example consumers.
for (const f of readdirSync("contracts")) copyFileSync(join("contracts", f), join(out, "contracts", f));
for (const f of [
  "CHANGELOG.md",
  "SPEC.md",
  "docs/sdk-0.2.md",
  "docs/mg-50-handoff.md",
  "docs/mg-49-runbook.md",
  "docs/mg-51-refunds.md",
  "docs/mg-47-48-events-outbox.md",
  "docs/mg-44-recovery.md",
  "docs/mg-41-attempts.md",
  "docs/mg-42-stripe.md",
  "docs/mg-43-lightning.md",
  "docs/mg-46-usdc.md",
])
  copyFileSync(f, join(out, "docs", basename(f)));
for (const f of ["merchant.ts", "client.ts"]) copyFileSync(join("examples", f), join(out, "examples", f));

// 4. The manifest: what this kit is, and checksums of everything in it.
const summary = {
  package: artifact.name,
  version: artifact.version,
  archive: artifact.filename,
  integrity: artifact.integrity,
  commit,
  dirtyTree: dirty,
  node: process.version,
  builtAt: new Date().toISOString(),
  reviewer,
  providerMode: "simulated only; no provider sandbox, test network or live payment",
  published: false,
  evidence,
};
writeFileSync(join(out, "evidence", "summary.json"), JSON.stringify(summary, null, 2) + "\n");
const files = [];
const walk = (d) => {
  for (const f of readdirSync(d)) {
    const p = join(d, f);
    if (statSync(p).isDirectory()) walk(p);
    else files.push(p);
  }
};
walk(out);
writeFileSync(
  join(out, "SHA256SUMS"),
  files
    .sort()
    .map((p) => createHash("sha256").update(readFileSync(p)).digest("hex") + "  " + relative(out, p))
    .join("\n") + "\n",
);
console.log(JSON.stringify({ out, ...summary, evidence: evidence.map((e) => e.run + "/" + e.engine + ":" + e.outcome) }));
if (dirty) console.error("Warning: built from a tree with uncommitted changes; rebuild from a clean commit for the handoff.");
if (evidence.some((e) => e.outcome === "fail")) process.exitCode = 1;
