import { identifier, readQuote, type Quote } from "./core.js";

export interface Store {
  issue(quote: Quote, key: string, capacity: number): Promise<Quote>;
  get(tenant: string, id: string): Promise<Quote | null>;
  prune(tenant: string, beforeMs: number): Promise<number>;
}
type Row = Record<string, unknown>;
export type Query = (
  sql: string,
  params?: Array<string | number>,
) => Promise<Row[]>;
export type Transaction = <T>(
  tenant: string,
  fn: (query: Query) => Promise<T>,
) => Promise<T>;

export function tenantKey(biller: string, environment: Quote["environment"]) {
  return JSON.stringify([identifier(biller), environment]);
}
const records = [
  "starts",
  "attempts",
  "provider_events",
  "settlements",
  "receipts",
  "refunds",
  "notifications",
] as const;
export const migrations = [
  [
    `CREATE TABLE IF NOT EXISTS mg_quotes (
    tenant TEXT NOT NULL, id TEXT NOT NULL, request_key TEXT NOT NULL,
    body TEXT NOT NULL, expires_ms BIGINT NOT NULL,
    PRIMARY KEY (tenant,id), UNIQUE (tenant,request_key))`,
    "CREATE INDEX IF NOT EXISTS mg_expiry ON mg_quotes(tenant,expires_ms)",
  ],
  records
    .flatMap((name) => [
      `CREATE TABLE IF NOT EXISTS mg_${name} (
      tenant TEXT NOT NULL, id TEXT NOT NULL, quote_id TEXT NOT NULL,
      state TEXT NOT NULL, body TEXT NOT NULL, updated_ms BIGINT NOT NULL,
      PRIMARY KEY (tenant,id),
      FOREIGN KEY (tenant,quote_id) REFERENCES mg_quotes(tenant,id))`,
      `CREATE INDEX IF NOT EXISTS mg_${name}_lookup ON mg_${name}(tenant,quote_id,state)`,
    ])
    .concat(
      "CREATE UNIQUE INDEX IF NOT EXISTS mg_receipt_once ON mg_receipts(tenant,quote_id)",
    ),
];
export async function migrate(query: Query) {
  for (const step of migrations) for (const sql of step) await query(sql);
}
export function createStore(tx: Transaction): Store {
  const decode = (row: Row) => readQuote(JSON.parse(String(row.body)));
  return {
    async issue(input, key, capacity) {
      const q = readQuote(input);
      identifier(key);
      if (!Number.isSafeInteger(capacity) || capacity <= 0)
        throw new Error("Invalid capacity");
      const tenant = tenantKey(q.billerId, q.environment);
      return tx(tenant, async (query) => {
        const [row] = await query(
          "SELECT body FROM mg_quotes WHERE tenant=? AND request_key=?",
          [tenant, key],
        );
        if (row) {
          const prior = decode(row);
          if (
            JSON.stringify({ ...q, quoteId: prior.quoteId }) !==
            JSON.stringify(prior)
          )
            throw new Error("Request key conflict");
          return prior;
        }
        if (q.expiresAtMs <= Date.now()) throw new Error("Expired quote");
        const [count] = await query(
          "SELECT COUNT(*) AS n FROM mg_quotes WHERE tenant=?",
          [tenant],
        );
        if (Number(count.n) >= capacity)
          throw new Error("Quote capacity reached");
        await query(
          "INSERT INTO mg_quotes (tenant,id,request_key,body,expires_ms) VALUES (?,?,?,?,?)",
          [tenant, q.quoteId, key, JSON.stringify(q), q.expiresAtMs],
        );
        return q;
      });
    },
    get(tenant, id) {
      return tx(tenant, async (query) => {
        const [row] = await query(
          "SELECT body FROM mg_quotes WHERE tenant=? AND id=?",
          [tenant, id],
        );
        return row ? decode(row) : null;
      });
    },
    prune(tenant, beforeMs) {
      if (!Number.isSafeInteger(beforeMs) || beforeMs > Date.now())
        throw new Error("Invalid cutoff");
      // Only untouched quotes can age out. Preserve all audit and in-flight evidence.
      const guards = records
        .map(
          (name) => `NOT EXISTS (SELECT 1 FROM mg_${name} r
        WHERE r.tenant=mg_quotes.tenant AND r.quote_id=mg_quotes.id)`,
        )
        .join(" AND ");
      return tx(
        tenant,
        async (query) =>
          (
            await query(
              "DELETE FROM mg_quotes WHERE tenant=? AND expires_ms<? AND " +
                guards +
                " RETURNING id",
              [tenant, beforeMs],
            )
          ).length,
      );
    },
  };
}
