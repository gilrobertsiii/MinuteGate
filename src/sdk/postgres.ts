import { createStore, migrate, type Query, type Transaction } from "./store.js";

// A structural interface keeps the host's pg driver and pool outside this package.
export interface Pool {
  connect(): Promise<{
    query(
      sql: string,
      params?: Array<string | number>,
    ): Promise<{ rows: Record<string, unknown>[] }>;
    release(discard?: boolean): void;
  }>;
}
export async function postgresStore(pool: Pool, options = { migrate: true }) {
  const tx: Transaction = async (tenant, fn) => {
    const client = await pool.connect();
    let discard = false;
    try {
      await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
      await client.query(
        "SELECT pg_advisory_xact_lock(hashtextextended($1,0))",
        [tenant],
      );
      const query: Query = async (sql, params) => {
        let n = 0;
        return (
          await client.query(
            sql.replace(/\?/g, () => "$" + ++n),
            params,
          )
        ).rows;
      };
      const value = await fn(query);
      await client.query("COMMIT");
      return value;
    } catch (e) {
      try {
        await client.query("ROLLBACK");
      } catch {
        discard = true;
      }
      throw e;
    } finally {
      client.release(discard);
    }
  };
  if (options.migrate) await tx("minutegate-migrations", migrate);
  return createStore(tx);
}
