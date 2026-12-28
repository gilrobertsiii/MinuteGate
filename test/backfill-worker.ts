// Worker for sdk-events-followups: runs start key lookups on its own store
// connection so the test thread can enforce a deadline, then posts the
// attempt IDs found (null when none).
import { parentPort, workerData } from "node:worker_threads";
import { Pool } from "pg";
import { sqliteStore } from "../src/sdk/sqlite.js";
import { postgresStore } from "../src/sdk/postgres.js";

const { engine, path, postgres, schema, tenant, keys } = workerData as {
  engine: "sqlite" | "postgres";
  path: string;
  postgres: string;
  schema: string;
  tenant: string;
  keys: string[];
};
const pool = engine === "postgres" ? new Pool({ connectionString: postgres, options: "-c search_path=" + schema }) : undefined;
const sqlite = engine === "sqlite" ? await sqliteStore(path) : undefined;
const store = pool ? await postgresStore(pool) : sqlite!;
const out: Array<string | null> = [];
for (const key of keys) out.push((await store.attemptByStartKey(tenant, key))?.id ?? null);
sqlite?.close();
await pool?.end();
parentPort!.postMessage(out);
