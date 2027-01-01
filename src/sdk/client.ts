import { identifier, readQuote, select, type Quote } from "./core.js";
export interface Policy {
  origin: string;
  billerId: string;
  environment: Quote["environment"];
  networks: readonly string[];
}
export function inspect(input: unknown, policy: Policy): Quote {
  const q = readQuote(input);
  if (
    q.billerId !== policy.billerId ||
    q.environment !== policy.environment ||
    new URL(q.retryUrl).origin !== policy.origin ||
    q.offers.some((o) => !policy.networks.includes(o.network))
  )
    throw new Error("Untrusted offer");
  if (q.expiresAtMs <= Date.now()) throw new Error("Expired quote");
  return q;
}
// Approval is local UI state. The merchant must authenticate each request independently.
export async function approve(
  input: unknown,
  method: string,
  policy: Policy,
  requestKey: string,
  consent: (terms: Quote, method: string) => Promise<boolean>,
) {
  const approved = inspect(input, policy);
  select(approved, method);
  const key = identifier(requestKey);
  if (!(await consent(approved, method))) throw new Error("Approval declined");
  select(approved, method);
  return async function retry(current: unknown, proof: string, grant: string) {
    const q = inspect(current, policy);
    if (JSON.stringify(q) !== JSON.stringify(approved))
      throw new Error("New approval required");
    const max = method === "usdc" ? 8192 : method === "lightning" ? 2048 : 512;
    if (
      !grant ||
      typeof proof !== "string" ||
      !proof.length ||
      proof.length > max ||
      /[^!-~]/.test(proof)
    )
      throw new Error("Invalid proof");
    const headers = new Headers({
      "X-Agent-Grant": grant,
      "Idempotency-Key": key,
    });
    if (method === "lightning") headers.set("Authorization", "L402 " + proof);
    else if (method === "usdc") headers.set("Payment-Signature", proof);
    else throw new Error("Unsupported retry method");
    return fetch(q.retryUrl, {
      method: "POST",
      headers,
      redirect: "error",
      credentials: "omit",
      cache: "no-store",
    });
  };
}
