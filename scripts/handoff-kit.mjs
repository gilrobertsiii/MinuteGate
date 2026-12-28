// MG-50: build the MinuteGate side of the FanParking handoff kit.
//
//   npm run handoff:kit [-- --out <dir>] [-- --reviewer <name>]
//
// Packs the private archive (nothing is published), installs it in a clean
// consumer, runs the acceptance suite and the restart recovery drill against
// the installed archive, and writes the archive, its integrity, the
// changelog, schemas, fixtures, migration and rollback notes, both example
// consumers (imports rewritten to the package exports and checked against
// the installed archive) and the redacted evidence to one directory under
// handoff/. PostgreSQL runs only when MG_TEST_POSTGRES points at a disposable
// database; otherwise it is recorded as not run. No live payment path is
// activated.
//
// A failing run does not stop the kit: its redacted output is kept as
// evidence, summary.json records the failure, SHA256SUMS is not written and
// the builder exits 1.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { containedOut, npmCommand, redact as redactText } from "./kit-lib.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
process.chdir(root);
const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : fallback;
};
const stop = (message) => {
  console.error(message);
  process.exit(1);
};
const pkg = JSON.parse(readFileSync("package.json", "utf8"));
const reviewer = opt("--reviewer", "unreviewed");

// The kit is only ever written to, and deleted from, handoff/ in this
// repository, and only a directory this builder made (it holds the marker).
const MARKER = ".minutegate-kit";
const base = resolve(root, "handoff");
mkdirSync(base, { recursive: true });
// Symlinks are resolved first: a link inside handoff/ that points elsewhere
// is outside handoff/.
const asked = resolve(opt("--out", join("handoff", "minutegate-" + pkg.version)));
const out = containedOut(base, asked);
if (!out) stop("Refusing --out outside handoff/: " + asked);
if (existsSync(out)) {
  if (!existsSync(join(out, MARKER)))
    stop("Refusing to replace " + relative(root, out) + ": it has no " + MARKER + " marker, so this builder did not make it");
  rmSync(out, { recursive: true, force: true });
}
mkdirSync(out, { recursive: true });
writeFileSync(join(out, MARKER), "Written by scripts/handoff-kit.mjs. The kit builder may replace this directory.\n");
for (const d of ["archive", "contracts", "docs", "examples", "evidence"]) mkdirSync(join(out, d), { recursive: true });

const git = (...a) => execFileSync("git", a, { encoding: "utf8" }).trim();
const commit = git("rev-parse", "HEAD");
const dirty = git("status", "--porcelain").length > 0;
const npmCli = npmCommand();
const npm = (a, cwd) => execFileSync(npmCli.command, [...npmCli.prefix, ...a], { cwd, encoding: "utf8" });
const version = (name) => JSON.parse(readFileSync(join("node_modules", name, "package.json"), "utf8")).version;

// Evidence never carries IDs, start keys, transaction IDs, the database URL
// or a host and port (scripts/kit-lib.mjs).
const redact = (text) => redactText(text);
const lastJson = (text) => {
  try {
    return JSON.parse(text.trim().split("\n").pop());
  } catch {
    return null;
  }
};

// 1. The pinned archive and its integrity.
const [artifact] = JSON.parse(npm(["pack", "--json", "--pack-destination", join(out, "archive")], root));
const archive = resolve(out, "archive", artifact.filename);

// The examples, with their repository-relative imports rewritten to the
// package exports. An import with no matching export is left as is and listed.
const subpaths = new Map();
for (const [sub, target] of Object.entries(pkg.exports)) {
  const file = typeof target === "string" ? target : target.import;
  if (file?.startsWith("./dist/src/")) subpaths.set(file.slice("./dist/".length), "minutegate" + sub.slice(1));
}
// Modules the root entry re-exports in full are reachable as "minutegate".
const index = readFileSync(join("src", "index.ts"), "utf8");
for (const [, m] of index.matchAll(/export \* from "\.\/([^"]+)";/g))
  if (!subpaths.has("src/" + m)) subpaths.set("src/" + m, "minutegate");
const examples = [];
for (const f of ["merchant.ts", "client.ts"]) {
  const unmapped = [];
  const rewritten = [];
  const text = readFileSync(join("examples", f), "utf8").replace(
    /(from\s+")\.\.\/(src\/[^"]+)(")/g,
    (all, a, path, b) => {
      const to = subpaths.get(path);
      if (!to) {
        unmapped.push("../" + path);
        return all;
      }
      rewritten.push("../" + path + " -> " + to);
      return a + to + b;
    },
  );
  writeFileSync(join(out, "examples", f), text);
  examples.push({ file: f, rewritten, unmapped });
}

// 2. A clean consumer with the archive and the optional store drivers.
const app = mkdtempSync(join(tmpdir(), "mg-kit-"));
const local = (text) => redact(String(text ?? "").split(app).join("<consumer>").split(root).join("<repo>"));
const evidence = [];
try {
  writeFileSync(join(app, "package.json"), JSON.stringify({ private: true, type: "module" }));
  npm(
    ["install", "--no-audit", "--no-fund", archive, "better-sqlite3@" + version("better-sqlite3"), "pg@" + version("pg")],
    app,
  );
  const tree = spawnSync(npmCli.command, [...npmCli.prefix, "ls", "--json", "--all"], { cwd: app, encoding: "utf8" });
  writeFileSync(join(out, "evidence", "consumer-npm-ls.json"), local(tree.stdout));

  // The rewritten examples must resolve, and type-check, against the
  // installed archive. Bundling resolves every import through the consumer's
  // node_modules; tsc checks the types from the archive's declarations.
  const { build } = await import("esbuild");
  for (const ex of examples) {
    const target = join(app, "example-" + ex.file);
    copyFileSync(join(out, "examples", ex.file), target);
    try {
      await build({
        entryPoints: [target],
        bundle: true,
        write: false,
        platform: "node",
        format: "esm",
        absWorkingDir: app,
        external: ["better-sqlite3", "pg"],
        logLevel: "silent",
      });
      ex.resolves = true;
    } catch (e) {
      ex.resolves = false;
      ex.error = local(e?.message ?? e).slice(0, 500);
    }
  }
  writeFileSync(
    join(app, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        target: "ES2022",
        module: "NodeNext",
        moduleResolution: "NodeNext",
        strict: true,
        noEmit: true,
        skipLibCheck: true,
        types: ["node"],
        typeRoots: [join(root, "node_modules", "@types")],
      },
      files: examples.map((e) => "example-" + e.file),
    }),
  );
  const tsc = spawnSync(process.execPath, [join(root, "node_modules", "typescript", "bin", "tsc"), "-p", "tsconfig.json"], {
    cwd: app,
    encoding: "utf8",
  });
  const typeChecks = tsc.status === 0;
  evidence.push({
    run: "examples",
    engine: "none",
    outcome: typeChecks && examples.every((e) => e.resolves && !e.unmapped.length) ? "pass" : "fail",
    summary: {
      typeChecks,
      ...(typeChecks ? {} : { tscOutput: local(tsc.stdout + tsc.stderr).slice(0, 2000) }),
      examples: examples.map(({ file, rewritten, unmapped, resolves, error }) => ({
        file,
        rewritten,
        unmapped,
        resolves,
        ...(error ? { error } : {}),
      })),
    },
  });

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
      const child = spawnSync(process.execPath, [script, "--engine", engine], {
        cwd: app,
        encoding: "utf8",
        maxBuffer: 64 * 1024 * 1024,
      });
      const text = local(child.stdout);
      writeFileSync(file, text);
      const summary = lastJson(text);
      // A non-zero exit fails the run whatever its summary says (the drill's
      // summary has no fail count). The acceptance summary is checked too.
      let failed = child.status !== 0 || !summary;
      if (name === "acceptance" && summary)
        failed ||=
          summary.fail > 0 ||
          summary.unexplained > 0 ||
          summary.unexplainedSettlements > 0 ||
          summary.duplicateDeliveries > 0;
      if (name === "drill" && summary) failed ||= summary.unexplained > 0;
      if (failed && child.stderr)
        writeFileSync(file.replace(/\.jsonl$/, ".stderr.txt"), local(child.stderr).slice(-8000));
      evidence.push({
        run: name,
        engine,
        outcome: failed ? "fail" : "pass",
        exitStatus: child.status,
        ...(child.signal ? { signal: child.signal } : {}),
        summary,
      });
    }
  }
} finally {
  rmSync(app, { recursive: true, force: true });
}

// 3. Contracts and docs.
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
  "docs/pre-live-checklist.md",
])
  copyFileSync(f, join(out, "docs", basename(f)));

// 4. The manifest: what this kit is, and checksums of everything in it. A
// kit with a failing run gets no checksums: it is evidence, not a handoff.
const failed = evidence.some((e) => e.outcome === "fail");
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
  outcome: failed ? "fail" : "pass",
  checksums: failed ? "not written: a run failed" : "SHA256SUMS",
  evidence,
};
writeFileSync(join(out, "evidence", "summary.json"), JSON.stringify(summary, null, 2) + "\n");
if (!failed) {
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
}
console.log(
  JSON.stringify({
    out: relative(root, out),
    ...summary,
    evidence: evidence.map((e) => e.run + "/" + e.engine + ":" + e.outcome),
  }),
);
if (dirty) console.error("Warning: built from a tree with uncommitted changes; rebuild from a clean commit for the handoff.");
if (failed) {
  console.error("A run failed: see " + relative(root, join(out, "evidence")) + ". No SHA256SUMS written.");
  process.exitCode = 1;
}
