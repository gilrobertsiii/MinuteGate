import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ledgerProvider, readLedger } from "../src/testing.js";
import { readQuote, type Quote } from "../src/sdk/core.js";

// Pins the deterministic provider's invariants that the recovery drill relies
// on (Debug 18281 / QA on PR #20).
const quote: Quote = readQuote({
  version: "0.2",
  quoteId: "q-ledger",
  billerId: "parking-test",
  environment: "demo",
  resourceId: "r-ledger",
  amountMinor: 5500,
  currency: "USD",
  expiresAtMs: Date.now() + 600000,
  retryUrl: "https://parking.example/checkouts/r-ledger",
  offers: [
    { method: "sim", payeeRef: "host-sim", network: "loopback", asset: "USD", conversion: "identity" },
  ],
});
function setup(t: { after(fn: () => void): void }) {
  const dir = mkdtempSync(join(tmpdir(), "mg-ledger-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "provider.jsonl");
}
const charges = (file: string) =>
  readLedger(file).filter((e) => e.kind === "charge").length;

test("a lookup that finds nothing voids the key; a later charge on it is declined", async (t) => {
  const file = setup(t);
  const p = ledgerProvider({ method: "sim", file }).actions;
  assert.equal((await p.lookup!(quote, "mgk_a")).status, "declined");
  assert.equal((await p.initiate!(quote, "mgk_a")).status, "declined");
  assert.equal(charges(file), 0);
});
test("concurrent initiates on one key from separate processes charge once", async (t) => {
  const file = setup(t);
  const testing = fileURLToPath(new URL("../src/testing.js", import.meta.url));
  const core = fileURLToPath(new URL("../src/sdk/core.js", import.meta.url));
  const start = Date.now() + 700;
  const script = `
    const { ledgerProvider } = await import(${JSON.stringify(testing)});
    const { readQuote } = await import(${JSON.stringify(core)});
    const q = readQuote(JSON.parse(${JSON.stringify(JSON.stringify(quote))}));
    while (Date.now() < ${start}) {}
    const r = await ledgerProvider({ method: "sim", file: ${JSON.stringify(file)} }).actions.initiate(q, "mgk_b");
    process.stdout.write(r.status);`;
  const outputs = await Promise.all(
    Array.from(
      { length: 6 },
      () =>
        new Promise<string>((resolve, reject) => {
          const child = spawn(process.execPath, ["--input-type=module", "-e", script]);
          let out = "";
          child.stdout.on("data", (d) => (out += d));
          child.on("error", reject);
          child.on("exit", () => resolve(out));
        }),
    ),
  );
  assert.deepEqual(outputs, Array(6).fill("settled"));
  assert.equal(charges(file), 1);
});
test("a start key that is not an identifier is refused before it touches the file system", async (t) => {
  const file = setup(t);
  const p = ledgerProvider({ method: "sim", file }).actions;
  await assert.rejects(p.initiate!(quote, "../escape"), /Invalid identifier/);
  await assert.rejects(p.lookup!(quote, "a/b"), /Invalid identifier/);
});
test("a pending payment stays pending on lookup and settles once paid", async (t) => {
  const file = setup(t);
  const asking = ledgerProvider({ method: "sim", file, behaviour: () => "pending" }).actions;
  const paying = ledgerProvider({ method: "sim", file }).actions;
  assert.equal((await asking.initiate!(quote, "mgk_c")).status, "pending");
  assert.equal((await paying.lookup!(quote, "mgk_c")).status, "pending");
  assert.equal((await paying.initiate!(quote, "mgk_c")).status, "settled");
  assert.equal((await paying.lookup!(quote, "mgk_c")).status, "settled");
  assert.equal(charges(file), 1);
});
