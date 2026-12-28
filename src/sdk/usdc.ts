import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isProduction } from "../env.js";
import { identifier, select, type Destination, type Quote } from "./core.js";
import { type Adapter, type Result } from "./adapters.js";

// MG-46: USDC on Base through a merchant-configured x402 v2 facilitator, on
// the Base test network only. MG-8 gate 8 is enforced here:
//   8a  no mainnet: only Base Sepolia (eip155:84532) is ever advertised;
//   8b  no forgeable proof: a receipt needs the facilitator's settlement AND
//       the transfer seen on chain to the pinned recipient for the exact amount;
//   8c  no leftover Lightning hash: a fallback needs the Lightning attempt
//       resolved first (MG-41 guard, lightning withdraw(); tested here);
//   8d  no raw provider error text: facilitator and chain errors become
//       statuses and fixed problem codes, never their messages.
// The YAR-227 double-settle race is closed by one settlement claim per attempt.
// Each (network, asset, sender, nonce) is claimed for one attempt, so a payee
// alias of the same wallet cannot spend the same authorization twice.
export const BASE_SEPOLIA = "eip155:84532";
const allowedChains: readonly string[] = [BASE_SEPOLIA];
// The offer network names that map to Base Sepolia.
const offerNetworks: Record<string, string> = { "base-test": BASE_SEPOLIA };

export interface PaymentRequirements {
  scheme: "exact";
  network: string;
  asset: string;
  amount: string;
  payTo: string;
  maxTimeoutSeconds: number;
  extra: { name: string; version: string; mg: string };
}
export interface PaymentRequired {
  x402Version: 2;
  resource: { url: string };
  accepts: PaymentRequirements[];
}
export interface Authorization {
  from: string;
  to: string;
  value: string;
  validAfter: string;
  validBefore: string;
  nonce: string;
}
export interface PaymentPayload {
  x402Version: 2;
  accepted: PaymentRequirements;
  payload: { signature: string; authorization: Authorization };
}
export interface SettleResponse {
  success: boolean;
  transaction: string;
  network: string;
  payer?: string;
  errorReason?: string;
}
// The merchant's facilitator. verify() moves no money; settle() submits.
export interface Facilitator {
  verify(
    payload: PaymentPayload,
    requirements: PaymentRequirements,
  ): Promise<{ isValid: boolean; invalidReason?: string; payer?: string }>;
  settle(
    payload: PaymentPayload,
    requirements: PaymentRequirements,
  ): Promise<SettleResponse>;
}
// A read-only view of the chain: the transfer that used an authorization.
export interface ChainTransfer {
  transaction: string;
  success: boolean;
  to: string;
  value: string;
  timestampMs: number;
}
export interface BaseChain {
  readonly network: string;
  authorization(asset: string, from: string, nonce: string): Promise<ChainTransfer | null>;
}
export interface ChallengeRecord {
  startKey: string;
  quoteId: string;
  payeeRef: string;
  resourceUrl: string;
  requirements: PaymentRequirements;
  expiresAtMs: number;
  createdMs: number;
}
// The settlement claim: written before settle() is ever called.
export interface SettleClaim {
  // Random per claim: tells the one caller that won it to submit.
  id: string;
  from: string;
  nonce: string;
  validBeforeMs: number;
  digest: string;
}
type Entry<T> = T | "void";
export interface UsdcBook {
  get(startKey: string): Promise<Entry<ChallengeRecord> | null>;
  put(record: ChallengeRecord): Promise<Entry<ChallengeRecord>>;
  void(startKey: string): Promise<Entry<ChallengeRecord>>;
  claim(startKey: string, claim: SettleClaim): Promise<Entry<SettleClaim>>;
  claimOf(startKey: string): Promise<Entry<SettleClaim> | null>;
  closeClaims(startKey: string): Promise<Entry<SettleClaim>>;
  // First start key to claim (network, asset, sender, nonce) wins. A second
  // checkout cannot settle or look up the same signed authorization, even when
  // its payeeRef is only an alias of the same recipient wallet.
  claimAuthorization(slot: string, startKey: string): Promise<string>;
}
function exclusive<T>() {
  const rows = new Map<string, Entry<T>>();
  return {
    get: async (k: string) => rows.get(k) ?? null,
    put: async (k: string, v: Entry<T>) => {
      if (!rows.has(k)) rows.set(k, v);
      return rows.get(k)!;
    },
  };
}
export function memoryUsdcBook(): UsdcBook {
  const records = exclusive<ChallengeRecord>();
  const claims = exclusive<SettleClaim>();
  const auths = exclusive<string>();
  return {
    get: records.get,
    put: (r) => records.put(r.startKey, r),
    void: (k) => records.put(k, "void"),
    claim: (k, c) => claims.put(k, c),
    claimOf: claims.get,
    closeClaims: (k) => claims.put(k, "void"),
    async claimAuthorization(slot, startKey) {
      // Auth slots are start keys only; nothing writes "void" here. A void
      // sentinel is not caller-owned.
      const owned = await auths.put(slot, startKey);
      return owned === "void" ? "void" : owned;
    },
  };
}
// One exclusively created file per start key and kind, shared across processes.
export function fileUsdcBook(dir: string): UsdcBook {
  mkdirSync(dir, { recursive: true });
  const path = (k: string, ext: string) =>
    join(dir, createHash("sha256").update(identifier(k)).digest("hex") + ext);
  const read = <T>(p: string): Entry<T> | null => {
    try {
      const body = readFileSync(p, "utf8");
      return body === "void" ? "void" : (JSON.parse(body) as T);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw e;
    }
  };
  const create = <T>(p: string, v: Entry<T>) => {
    try {
      writeFileSync(p, v === "void" ? "void" : JSON.stringify(v), { flag: "wx" });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
    return read<T>(p)!;
  };
  const authFile = (slot: string) =>
    join(dir, createHash("sha256").update("usdc-auth|" + slot).digest("hex") + ".auth");
  return {
    get: async (k) => read(path(k, ".json")),
    put: async (r) => create(path(r.startKey, ".json"), r),
    void: async (k) => create<ChallengeRecord>(path(k, ".json"), "void"),
    claim: async (k, c) => create(path(k, ".settle"), c),
    claimOf: async (k) => read(path(k, ".settle")),
    closeClaims: async (k) => create<SettleClaim>(path(k, ".settle"), "void"),
    async claimAuthorization(slot, startKey) {
      const owned = create(authFile(slot), startKey);
      return owned === "void" ? "void" : owned;
    },
  };
}
export interface UsdcOptions {
  network: string;
  // The USDC contract on that network.
  asset: string;
  // At least 32 characters. Signs the checkout binding.
  secret: string;
  payees: Record<string, string>;
  facilitator: Facilitator;
  chain: BaseChain;
  book?: UsdcBook;
  // Payment window, also capped by the hold (default 300 s).
  windowSec?: number;
  minWindowSec?: number;
}
export type UsdcProblem =
  | "format"
  | "binding"
  | "requirements"
  | "recipient"
  | "amount"
  | "window"
  | "signature";
export type UsdcCheck =
  | { ok: true; record: ChallengeRecord; payment: PaymentPayload }
  | { ok: false; problem: UsdcProblem };
export interface UsdcAdapter extends Adapter {
  // The PAYMENT-REQUIRED header value for an attempt, while it can be paid.
  challenge(startKey: string): Promise<{ header: string; body: PaymentRequired } | null>;
  checkProof(quote: Quote, proof: string): Promise<UsdcCheck>;
  // The PAYMENT-RESPONSE header value for a settled payment.
  paymentResponse(transactionId: string, payer: string): string;
}
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const HEX32 = /^0x[0-9a-fA-F]{64}$/;
const SIG = /^0x[0-9a-fA-F]{130}$/;
const UINT = /^(0|[1-9][0-9]{0,30})$/;
export const encodeHeader = (value: unknown) =>
  Buffer.from(JSON.stringify(value)).toString("base64");
export function decodeHeader(value: string, max = 8192): unknown {
  if (typeof value !== "string" || !value || value.length > max || !/^[A-Za-z0-9+/]+={0,2}$/.test(value))
    throw new Error("Invalid header");
  return JSON.parse(Buffer.from(value, "base64").toString("utf8"));
}
// Key-sorted JSON, so field order never decides equality.
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (value && typeof value === "object")
    return (
      "{" +
      Object.keys(value)
        .sort()
        .map((k) => JSON.stringify(k) + ":" + canonical((value as Record<string, unknown>)[k]))
        .join(",") +
      "}"
    );
  return JSON.stringify(value);
}
const has = (o: unknown, keys: string[]) =>
  !!o &&
  typeof o === "object" &&
  !Array.isArray(o) &&
  Object.keys(o).length === keys.length &&
  keys.every((k) => Object.hasOwn(o, k));
// Exactly the required keys, plus any of the optional ones as plain objects.
const hasWith = (o: unknown, keys: string[], optional: string[]) =>
  !!o &&
  typeof o === "object" &&
  !Array.isArray(o) &&
  keys.every((k) => Object.hasOwn(o, k)) &&
  Object.keys(o).every(
    (k) =>
      keys.includes(k) ||
      (optional.includes(k) && isPlain((o as Record<string, unknown>)[k])),
  );
const isPlain = (v: unknown) => !!v && typeof v === "object" && !Array.isArray(v);
// USDC has 6 decimals: one cent is 10,000 units.
export const usdcUnits = (amountMinor: number) => (BigInt(amountMinor) * 10000n).toString();
export function usdcAdapter(options: UsdcOptions): UsdcAdapter {
  if (isProduction()) throw new Error("Test providers disabled in production");
  const {
    network,
    asset,
    secret,
    payees,
    facilitator,
    chain,
    book = memoryUsdcBook(),
    windowSec = 300,
    minWindowSec = 30,
  } = options;
  // Gate 8a: never Base mainnet or any other chain.
  if (!allowedChains.includes(network) || chain.network !== network)
    throw new Error("Live USDC disabled");
  if (!ADDRESS.test(asset)) throw new Error("Invalid asset");
  if (typeof secret !== "string" || secret.length < 32) throw new Error("Secret too short");
  for (const [ref, address] of Object.entries(payees))
    if (!identifier(ref) || !ADDRESS.test(address)) throw new Error("Invalid payee");
  if (
    [windowSec, minWindowSec].some((n) => !Number.isSafeInteger(n) || n <= 0) ||
    minWindowSec >= windowSec
  )
    throw new Error("Invalid USDC options");
  const key = createHmac("sha256", secret).update("minutegate-usdc|binding").digest();
  const mac = (body: string) => createHmac("sha256", key).update(body).digest("base64url");
  const binding = (quoteId: string, startKey: string) => {
    const body = Buffer.from(JSON.stringify({ v: 1, q: quoteId, k: startKey })).toString(
      "base64url",
    );
    return body + "." + mac(body);
  };
  const offer = (quote: Quote): Destination => select(quote, "usdc", 0);
  const lower = (s: string) => s.toLowerCase();
  async function checkProof(quote: Quote, proof: string): Promise<UsdcCheck> {
    const fail = (problem: UsdcProblem): UsdcCheck => ({ ok: false, problem });
    let p: PaymentPayload;
    try {
      p = decodeHeader(proof) as PaymentPayload;
    } catch {
      return fail("format");
    }
    const a = p?.payload?.authorization;
    if (
      // x402 v2 clients may also send `resource` and `extensions`. Neither
      // is trusted: the signed binding in `accepted` names the attempt.
      !hasWith(p, ["x402Version", "accepted", "payload"], ["resource", "extensions"]) ||
      p.x402Version !== 2 ||
      !has(p.payload, ["signature", "authorization"]) ||
      !has(a, ["from", "to", "value", "validAfter", "validBefore", "nonce"]) ||
      !ADDRESS.test(a.from) ||
      !ADDRESS.test(a.to) ||
      !HEX32.test(a.nonce) ||
      ![a.value, a.validAfter, a.validBefore].every((v) => typeof v === "string" && UINT.test(v))
    )
      return fail("format");
    if (!SIG.test(p.payload.signature)) return fail("signature");
    // The binding names the attempt; its signature proves we issued it.
    const mg = p.accepted?.extra?.mg;
    const m = typeof mg === "string" ? /^([A-Za-z0-9_-]{1,512})\.([A-Za-z0-9_-]{43})$/.exec(mg) : null;
    if (!m) return fail("binding");
    const given = Buffer.from(m[2]);
    const expected = Buffer.from(mac(m[1]));
    if (given.length !== expected.length || !timingSafeEqual(given, expected))
      return fail("binding");
    let claims: { v: number; q: string; k: string };
    try {
      claims = JSON.parse(Buffer.from(m[1], "base64url").toString("utf8"));
    } catch {
      return fail("binding");
    }
    if (!has(claims, ["v", "q", "k"]) || claims.v !== 1 || claims.q !== quote.quoteId)
      return fail("binding");
    const record = typeof claims.k === "string" ? await book.get(claims.k) : null;
    if (!record || record === "void" || record.quoteId !== quote.quoteId)
      return fail("binding");
    // The accepted terms must be exactly the ones offered: chain, asset,
    // recipient, amount, window and binding.
    const target = offer(quote);
    if (
      canonical(p.accepted) !== canonical(record.requirements) ||
      !Object.hasOwn(offerNetworks, target.network) ||
      offerNetworks[target.network] !== network ||
      !Object.hasOwn(payees, target.payeeRef) ||
      lower(payees[target.payeeRef]) !== lower(record.requirements.payTo)
    )
      return fail("requirements");
    if (lower(a.to) !== lower(record.requirements.payTo)) return fail("recipient");
    if (a.value !== record.requirements.amount || a.value !== usdcUnits(quote.amountMinor))
      return fail("amount");
    const nowSec = Math.floor(Date.now() / 1000);
    if (
      Number(a.validAfter) > nowSec ||
      Number(a.validBefore) * 1000 > record.expiresAtMs ||
      Number(a.validBefore) <= nowSec
    )
      return fail("window");
    return { ok: true, record, payment: p };
  }
  const settled = (quote: Quote, r: ChallengeRecord, t: ChainTransfer): Result => ({
    status: "settled",
    quoteId: quote.quoteId,
    payeeRef: r.payeeRef,
    amountMinor: quote.amountMinor,
    currency: "USD",
    transactionId: lower(t.transaction),
    settledAtMs: t.timestampMs,
    // The attempt this payment was signed for (MG-43: never settles another).
    startKey: r.startKey,
    account: lower(r.requirements.payTo),
  });
  type ChainView =
    | { kind: "paid"; result: Result }
    | { kind: "none" }
    | { kind: "error" };
  function credit(view: ChainView, ifNone: Result): Result {
    switch (view.kind) {
      case "paid":
        return view.result;
      case "none":
        return ifNone;
      case "error":
        return { status: "unavailable" };
      default: {
        const _never: never = view;
        return _never;
      }
    }
  }
  const authSlot = (from: string, nonce: string) =>
    canonical([network, lower(asset), lower(from), lower(nonce)]);
  // Gate 8b: final only once the transfer is on chain, successful, to the
  // pinned recipient, for the exact amount (D3: final once included on Base).
  // A thrown chain read is not "not found": callers must keep the attempt open.
  async function onChain(
    quote: Quote,
    r: ChallengeRecord,
    c: SettleClaim,
    tx?: string,
  ): Promise<ChainView> {
    let t: ChainTransfer | null;
    try {
      t = await chain.authorization(r.requirements.asset, c.from, c.nonce);
    } catch {
      return { kind: "error" };
    }
    if (t === null) return { kind: "none" };
    // A read that is not a well-formed transfer is an error, never "not
    // found": only a clean answer may decline an attempt after validBefore.
    if (
      !t ||
      typeof t !== "object" ||
      typeof t.success !== "boolean" ||
      typeof t.transaction !== "string" ||
      !HEX32.test(t.transaction) ||
      typeof t.to !== "string" ||
      !ADDRESS.test(t.to) ||
      typeof t.value !== "string" ||
      !UINT.test(t.value) ||
      !Number.isSafeInteger(t.timestampMs) ||
      t.timestampMs <= 0
    )
      return { kind: "error" };
    // A well-formed transfer that is not this payment: failed, another
    // transaction than the facilitator reported, another recipient or amount.
    if (
      !t.success ||
      (tx !== undefined && lower(t.transaction) !== lower(tx)) ||
      lower(t.to) !== lower(r.requirements.payTo) ||
      t.value !== r.requirements.amount
    )
      return { kind: "none" };
    return { kind: "paid", result: settled(quote, r, t) };
  }
  return {
    method: "usdc",
    actions: {
      async initiate(quote, startKey) {
        const prior = await book.get(startKey);
        if (prior === "void") return { status: "declined" };
        if (prior) return { status: "pending" };
        const target = offer(quote);
        const payTo = Object.hasOwn(payees, target.payeeRef) ? payees[target.payeeRef] : undefined;
        if (
          !payTo ||
          !Object.hasOwn(offerNetworks, target.network) ||
          offerNetworks[target.network] !== network ||
          target.asset !== "USDC" ||
          target.conversion !== "usd-1-1"
        )
          return { status: "rejected" };
        const now = Date.now();
        const seconds = Math.min(windowSec, Math.floor((quote.expiresAtMs - now) / 1000));
        if (seconds < minWindowSec) return { status: "declined" };
        const record: ChallengeRecord = {
          startKey,
          quoteId: quote.quoteId,
          payeeRef: target.payeeRef,
          resourceUrl: quote.retryUrl,
          requirements: {
            scheme: "exact",
            network,
            asset,
            amount: usdcUnits(quote.amountMinor),
            payTo,
            maxTimeoutSeconds: seconds,
            extra: { name: "USDC", version: "2", mg: binding(quote.quoteId, startKey) },
          },
          expiresAtMs: now + seconds * 1000,
          createdMs: now,
        };
        const stored = await book.put(record);
        return stored === "void" ? { status: "declined" } : { status: "pending" };
      },
      async verify(quote, proof) {
        const check = await checkProof(quote, proof);
        // A bad proof leaves the attempt open: a good one may still come.
        if (!check.ok) return { status: "pending" };
        const { record, payment } = check;
        const a = payment.payload.authorization;
        // Verification moves no money and creates no receipt.
        let valid = false;
        try {
          valid = (await facilitator.verify(payment, record.requirements)).isValid === true;
        } catch {
          return { status: "unavailable" };
        }
        if (!valid) return { status: "pending" };
        // One settlement per attempt: claim it before submitting. A second,
        // different signed payment for the same attempt is never submitted.
        const claim: SettleClaim = {
          id: randomUUID(),
          from: lower(a.from),
          nonce: lower(a.nonce),
          validBeforeMs: Number(a.validBefore) * 1000,
          digest: createHash("sha256").update(canonical(payment)).digest("hex"),
        };
        // An in-flight payment on this attempt is reconciled first. A replayed
        // authorization owned by another checkout must not reject this attempt
        // and drop the money already submitted.
        const held = await book.claimOf(record.startKey);
        if (held === "void") return { status: "declined" };
        if (held)
          return credit(await onChain(quote, record, held), { status: "pending" });
        const owner = await book.claimAuthorization(
          authSlot(claim.from, claim.nonce),
          record.startKey,
        );
        if (owner !== record.startKey) {
          const raced = await book.claimOf(record.startKey);
          if (raced === "void") return { status: "declined" };
          if (raced)
            return credit(await onChain(quote, record, raced), {
              status: "pending",
            });
          // Another checkout owns this nonce. Same as a bad proof: drop only
          // this request so a legitimate payment on this attempt can still land.
          return { status: "pending" };
        }
        const won = await book.claim(record.startKey, claim);
        if (won === "void") return { status: "declined" };
        // Lost the claim (a replay, or another signed payment): never submit.
        if (won.id !== claim.id)
          return credit(await onChain(quote, record, won), { status: "pending" });
        let res: SettleResponse;
        try {
          res = await facilitator.settle(payment, record.requirements);
        } catch {
          // Submitted or not, the claim stands; reconciliation finds out.
          return { status: "unavailable" };
        }
        if (!res?.success || res.network !== network || !HEX32.test(res.transaction ?? ""))
          return credit(await onChain(quote, record, won), { status: "pending" });
        return credit(await onChain(quote, record, won, res.transaction), {
          status: "pending",
        });
      },
      async lookup(quote, startKey) {
        let r = await book.get(startKey);
        if (!r) r = await book.void(startKey);
        if (r === "void") return { status: "declined" };
        let c = await book.claimOf(startKey);
        // Past the payment window with no settlement claimed: close the door.
        if (!c && Date.now() >= r.expiresAtMs) c = await book.closeClaims(startKey);
        if (!c) return { status: "pending" };
        if (c === "void") return { status: "declined" };
        const owner = await book.claimAuthorization(authSlot(c.from, c.nonce), startKey);
        if (owner !== startKey) {
          // Do not credit a transfer bound to another checkout, and do not
          // reject this attempt: a concurrent legitimate payment may still be
          // in flight.
          return Date.now() < c.validBeforeMs
            ? { status: "pending" }
            : { status: "declined" };
        }
        // A chain-read error is not "not found": keep the attempt open even
        // after validBefore. Only a successful read that finds nothing declines.
        return credit(
          await onChain(quote, r, c),
          Date.now() < c.validBeforeMs ? { status: "pending" } : { status: "declined" },
        );
      },
    },
    async challenge(startKey) {
      const r = await book.get(identifier(startKey));
      if (!r || r === "void" || r.expiresAtMs <= Date.now()) return null;
      if (await book.claimOf(startKey)) return null;
      const body: PaymentRequired = {
        x402Version: 2,
        resource: { url: r.resourceUrl },
        accepts: [r.requirements],
      };
      return { header: encodeHeader(body), body };
    },
    checkProof,
    paymentResponse(transactionId, payer) {
      if (!HEX32.test(transactionId) || !ADDRESS.test(payer)) throw new Error("Invalid response");
      return encodeHeader({ success: true, transaction: transactionId, network, payer });
    },
  };
}
