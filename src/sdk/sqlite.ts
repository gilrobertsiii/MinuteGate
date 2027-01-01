import Database from "better-sqlite3";
import { createStore, migrate, type Query, type Transaction } from "./store.js";

// Serialize local writers so a second synchronous connection cannot block
// the event loop while an earlier transaction is awaiting a microtask.
let queue = Promise.resolve();
export async function sqliteStore(path: string) {
  const db = new Database(path);
  db.pragma("foreign_keys = ON");
  const query: Query = async (sql, params = []) => {
    const statement = db.prepare(sql);
    if (statement.reader)
      return statement.all(...params) as Record<string, unknown>[];
    statement.run(...params);
    return [];
  };
  const tx: Transaction = (_, fn) => {
    const work = queue.then(async () => {
      db.exec("BEGIN IMMEDIATE");
      try {
        const result = await fn(query);
        db.exec("COMMIT");
        return result;
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    });
    queue = work.then(
      () => {},
      () => {},
    );
    return work;
  };
  try {
    await tx("migration", migrate);
  } catch (e) {
    db.close();
    throw e;
  }
  return {
    ...createStore(tx),
    close: () => {
      db.close();
    },
  };
}
