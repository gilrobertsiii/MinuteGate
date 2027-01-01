import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { build } from "esbuild";

const root = mkdtempSync(join(tmpdir(), "mg-consumers-"));
const npm = (args, cwd) =>
  execFileSync(process.execPath, [process.env.npm_execpath, ...args], {
    cwd,
    encoding: "utf8",
  });
try {
  const [artifact] = JSON.parse(
    npm(["pack", "--json", "--pack-destination", root], process.cwd()),
  );
  const archive = join(root, artifact.filename);
  const sqliteVersion = JSON.parse(
    readFileSync("node_modules/better-sqlite3/package.json", "utf8"),
  ).version;
  for (const sqlite of [false, true]) {
    const cwd = mkdtempSync(join(root, "app-"));
    writeFileSync(
      join(cwd, "package.json"),
      JSON.stringify({ private: true, type: "module" }),
    );
    npm(
      [
        "install",
        "--no-audit",
        "--no-fund",
        archive,
        ...(sqlite ? ["better-sqlite3@" + sqliteVersion] : []),
      ],
      cwd,
    );
    const consumer = `
     import assert from "node:assert/strict";
     import {merchantService} from "minutegate/server";
     import {Registry} from "minutegate/adapters";
     import {postgresStore} from "minutegate/stores/postgres";
     import {createStore} from "minutegate/stores";
     import * as sdk from "minutegate";
     import {startMockPayPal, simulatedLightningNode, simulatedBase} from "minutegate/testing";
     import {lightningAdapter} from "minutegate/adapters/lightning";
     import {usdcAdapter} from "minutegate/adapters/usdc";
     import {stripeAdapter} from "minutegate/adapters/stripe";
     assert.equal(typeof merchantService,"function");
     assert.equal(typeof lightningAdapter,"function");
     assert.equal(typeof postgresStore,"function");
     assert.equal(typeof createStore,"function");
     assert.ok(!("MOCK_CREDENTIALS" in sdk));
     process.env.NODE_ENV="production";
     assert.throws(()=>new Registry([]),/disabled/);
     await assert.rejects(startMockPayPal(),/disabled/);
     assert.throws(()=>simulatedLightningNode(),/disabled/);
     assert.throws(()=>stripeAdapter({account:"acct_test1",reader:{read:async()=>null}}),/disabled/);
     assert.throws(()=>simulatedBase("0x036CbD53842c5426634e7929541eC2318f3dCF7e"),/disabled/);
     assert.throws(()=>usdcAdapter({network:"eip155:84532",asset:"0x036CbD53842c5426634e7929541eC2318f3dCF7e",secret:"x".repeat(32),payees:{},facilitator:{},chain:{network:"eip155:84532"}}),/disabled/);
     assert.throws(()=>lightningAdapter({network:"regtest",secret:"x".repeat(32),payees:{},rate:async()=>null}),/disabled/);
     ${
       sqlite
         ? `
       const {sqliteStore}=await import("minutegate/stores/sqlite");
       const store=await sqliteStore(":memory:");
       assert.equal(await store.get("scope","absent"),null);
       store.close();`
         : `assert.throws(()=>import.meta.resolve("better-sqlite3"));`
     }
   `;
    execFileSync(process.execPath, ["--input-type=module", "-e", consumer], {
      cwd,
    });
    if (sqlite) {
      // MG-44: the restart recovery drill against the installed archive.
      copyFileSync("scripts/recovery-drill.mjs", join(cwd, "drill.mjs"));
      const out = execFileSync(process.execPath, ["drill.mjs"], {
        cwd,
        encoding: "utf8",
      });
      const summary = JSON.parse(out.trim().split("\n").pop());
      assert.equal(summary.unexplained, 0);
      assert.equal(summary.collections, summary.receipts);
      console.log("Recovery drill passed on the packed SDK:", summary.scenarios, "scenarios");
    }
    const result = await build({
      stdin: {
        contents:
          'export * from "minutegate/client";export * from "minutegate/core"',
        resolveDir: cwd,
      },
      platform: "browser",
      bundle: true,
      write: false,
      metafile: true,
    });
    assert.doesNotMatch(
      result.outputFiles[0].text,
      /MOCK_CREDENTIALS|mock-client-secret|better-sqlite3|clientSecret|process\.env/,
    );
    assert.ok(
      Object.keys(result.metafile.inputs).every(
        (k) => k === "<stdin>" || /sdk\/(client|core)\.js$/.test(k),
      ),
    );
    console.log(
      sqlite ? "SQLite consumer passed" : "Pure JS consumer passed",
      "and browser bundle passed",
    );
  }
  console.log(
    artifact.name,
    artifact.version,
    artifact.integrity,
    process.version,
  );
} finally {
  rmSync(root, { recursive: true, force: true });
}
