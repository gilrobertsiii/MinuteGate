import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { makeQuote, verifyPayment, type PaymentAdapter, type Quote, type SettledPayment } from "./payment-adapter.js";
import { QuoteStore, QuoteStoreError } from "./quote-store.js";

const billers = {
  api: { billerId: "sample-api", payeeId: "sample-api-payee", resourceId: "api-access", amountMinor: 125 },
  parking: { billerId: "sample-parking", payeeId: "sample-parking-payee", resourceId: "parking-quote", amountMinor: 250 },
} as const;
type Biller = keyof typeof billers;

function send(res: ServerResponse, status: number, value: object): void {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(value));
}

async function readProof(req: IncomingMessage) {
  if (req.headers["content-type"] !== "application/json") return null;
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req.iterator({destroyOnReturn:false})) {
    const bytes = Buffer.from(chunk);
    size += bytes.length;
    if (size > 2048) { req.resume(); return null; }
    chunks.push(bytes);
  }
  let obj: unknown;
  try { obj = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { return null; }
  if (obj === null || typeof obj !== "object" || Array.isArray(obj)) return null;
  const p = obj as Record<string, unknown>;
  if (Object.keys(p).length !== 3 || typeof p.quoteId !== "string" ||
      !/^mg_[a-f0-9-]{36}$/.test(p.quoteId) || typeof p.method !== "string" ||
      typeof p.proof !== "string" || !p.proof.length || p.proof.length > 512) return null;
  return { quoteId: p.quoteId, method: p.method, proof: p.proof };
}

/**
 * Local synthetic mock only. Provider fixtures never become a payable HTTP endpoint.
 * At most `maxTransactions` settled mock payments are kept (default 10000); past
 * that the oldest is dropped and its proof then reads as pending.
 */
export function syntheticMockPayments(opts: { maxTransactions?: number } = {}) {
  const maxTransactions = Math.max(1, Math.floor(opts.maxTransactions ?? 10_000));
  const transactions = new Map<string,SettledPayment>();
  const adapters = new Map<string,PaymentAdapter>([["mock",{
    async verify(quote, proof) {
      const result = transactions.get(proof);
      if (!result) return {status:"pending"};
      if (result.quoteId !== quote.id || result.billerId !== quote.billerId) return {status:"failed"};
      return result;
    },
  }]]);
  return {
    adapters,
    /** Number of settled mock payments held, for tests. */
    size: () => transactions.size,
    settle(q: Quote) {
      const transactionId = "mock_" + randomUUID();
      // Map iteration is insertion order, so this drops the oldest first.
      while (transactions.size >= maxTransactions) {
        const oldest = transactions.keys().next();
        if (oldest.done) break;
        transactions.delete(oldest.value);
      }
      transactions.set(transactionId,{
        status:"settled",transactionId,quoteId:q.id,billerId:q.billerId,payeeId:q.payeeId,
        resourceId:q.resourceId,method:"mock",currency:q.currency,amountMinor:q.amountMinor,settledAt:Date.now(),
      });
      return transactionId;
    },
  };
}

/** New opt-in sandbox route; does not change the legacy /resource path. */
export async function startSandboxGate(store: QuoteStore, adapters: ReadonlyMap<string, PaymentAdapter>): Promise<Server> {
  const server = createServer(async (req,res) => {
    try {
      const addr = server.address();
      if (!addr || typeof addr === "string" || req.headers.host !== "127.0.0.1:"+addr.port ||
          req.headers.origin !== undefined) return send(res,403,{error:"loopback_only"});
      const match = /^\/sandbox\/(api|parking)$/.exec(req.url ?? "");
      if (!match) return send(res,404,{error:"not_found"});
      const biller = billers[match[1] as Biller];
      if (req.method === "GET") {
        if (!adapters.has("mock")) return send(res,503,{error:"method_unavailable"});
        const quote = store.issue(makeQuote({id:"mg_"+randomUUID(),...biller,currency:"USD",
          expiresAt:Date.now()+900_000,methods:["mock"]}));
        return send(res,402,{profile:"sandbox-0.1",...quote});
      }
      if (req.method !== "POST") return send(res,405,{error:"method_not_allowed"});
      const request = await readProof(req);
      if (!request) return send(res,400,{error:"invalid_request"});
      const q = store.get(request.quoteId);
      if (!q || q.billerId !== biller.billerId) return send(res,404,{error:"quote_not_found"});
      const prior = store.lookupReceipt(q.id);
      if (prior && prior.method === "mock" && request.method === prior.method && prior.transactionId === request.proof) {
        return send(res,200,prior);
      }
      const answer = await verifyPayment(q,request.method,request.proof,adapters);
      if (answer.status === "settled") return send(res,200,store.fulfill(answer));
      if (answer.status === "pending") return send(res,202,{status:"pending"});
      return send(res,409,{status:answer.status});
    } catch (e) {
      if (e instanceof QuoteStoreError) return send(res,e.code==="capacity"?503:409,{error:e.code});
      return send(res,500,{error:"internal_error"});
    }
  });
  return new Promise((resolve,reject)=>{
    server.once("error",reject);
    server.listen(0,"127.0.0.1",()=>{server.removeListener("error",reject);resolve(server);});
  });
}
