import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { BlockList, isIP } from "node:net";
import { join } from "node:path";
import { isProduction } from "../env.js";
import { identifier, select, type Destination, type Quote } from "./core.js";
import { type Adapter, type Result } from "./adapters.js";
import {
  decodeInvoice,
  sha256,
  signedBy,
  type Invoice,
  type LightningNetwork,
} from "./bolt11.js";

// MG-43: the SDK side of L402 for test networks. The adapter makes one invoice
// per attempt start key, at a fresh, recorded exchange rate, checks it against
// the frozen offer and binds it to the checkout with a signed token. The payer
// retries with `Authorization: L402 <token>:<preimage>`. Live Lightning is
// disabled: mainnet invoices are refused, and so is production.
export type TestNetwork = Exclude<LightningNetwork, "mainnet">;
const testNetworks: readonly string[] = ["regtest", "signet", "testnet"];

// A Lightning node the merchant controls (the receiver).
export interface NodeInvoice {
  state: "open" | "settled" | "canceled";
  amountPaidMsat: bigint;
  settledAtMs: number | null;
}
export interface LightningNode {
  readonly network: TestNetwork;
  readonly pubkey: string;
  // Must return the existing invoice when one with this preimage's hash exists.
  addInvoice(input: {
    preimage: Buffer;
    amountMsat: bigint;
    expirySec: number;
    descriptionHash: Buffer;
  }): Promise<{ bolt11: string }>;
  lookupInvoice(paymentHash: string): Promise<NodeInvoice | null>;
  cancelInvoice(paymentHash: string): Promise<void>;
}
// Where an offer's payee is paid: the merchant's own node, or a host's
// Lightning Address pinned to the node key that must sign its invoices.
export type Payee =
  | { kind: "node" }
  | { kind: "address"; address: string; pubkey: string };
export interface Rate {
  // Where the rate came from, recorded with the invoice.
  source: string;
  // US cents per bitcoin, a positive integer.
  centsPerBtc: number;
  atMs: number;
}
export interface InvoiceRecord {
  startKey: string;
  quoteId: string;
  payeeRef: string;
  source: Payee["kind"];
  bolt11: string;
  paymentHash: string;
  amountMsat: string;
  network: TestNetwork;
  destination: string;
  expiresAtMs: number;
  rate: Rate;
  rounding: "ceil-sat";
  createdMs: number;
}
type Entry = InvoiceRecord | "void";
// The adapter's own record of invoices by start key. `put` and `void` are
// exclusive: whichever writes first wins, so a lookup that found nothing and
// voided the key can never be followed by an invoice for it.
export interface InvoiceBook {
  get(startKey: string): Promise<Entry | null>;
  put(record: InvoiceRecord): Promise<Entry>;
  void(startKey: string): Promise<Entry>;
  // Record the first time a valid preimage was seen; return that time.
  paid(startKey: string, atMs: number): Promise<number>;
  // When a valid preimage was first seen for this key, or null.
  paidAt(startKey: string): Promise<number | null>;
}
export function memoryInvoiceBook(): InvoiceBook {
  const rows = new Map<string, Entry>();
  const paid = new Map<string, number>();
  const write = async (key: string, entry: Entry) => {
    if (!rows.has(key)) rows.set(key, entry);
    return rows.get(key)!;
  };
  return {
    get: async (k) => rows.get(k) ?? null,
    put: (r) => write(r.startKey, r),
    void: (k) => write(k, "void"),
    async paid(k, atMs) {
      if (!paid.has(k)) paid.set(k, atMs);
      return paid.get(k)!;
    },
    paidAt: async (k) => paid.get(k) ?? null,
  };
}
// One file per start key, created exclusively, so separate processes (a
// restarted worker) share the same answers. For tests and drills.
export function fileInvoiceBook(dir: string): InvoiceBook {
  mkdirSync(dir, { recursive: true });
  const path = (k: string, ext: string) =>
    join(dir, createHash("sha256").update(identifier(k)).digest("hex") + ext);
  const read = (p: string): string | null => {
    try {
      return readFileSync(p, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw e;
    }
  };
  const create = (p: string, body: string) => {
    try {
      writeFileSync(p, body, { flag: "wx" });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
    return read(p)!;
  };
  const parse = (body: string): Entry =>
    body === "void" ? "void" : (JSON.parse(body) as InvoiceRecord);
  return {
    async get(k) {
      const body = read(path(k, ".json"));
      return body === null ? null : parse(body);
    },
    put: async (r) => parse(create(path(r.startKey, ".json"), JSON.stringify(r))),
    void: async (k) => parse(create(path(k, ".json"), "void")),
    paid: async (k, atMs) => Number(create(path(k, ".paid"), String(atMs))),
    async paidAt(k) {
      const body = read(path(k, ".paid"));
      return body === null ? null : Number(body);
    },
  };
}
export interface LightningOptions {
  network: TestNetwork;
  // At least 32 characters. Signs checkout tokens and derives preimages.
  secret: string;
  payees: Record<string, Payee>;
  rate: () => Promise<Rate>;
  node?: LightningNode;
  book?: InvoiceBook;
  // A rate older than this is refused (default 60 s).
  maxRateAgeMs?: number;
  // Invoice lifetime, also capped by the hold (default 600 s).
  invoiceTtlSec?: number;
  // An invoice with less time than this left on the hold is not made (default 60 s).
  minInvoiceSec?: number;
  // Lightning Address requests give up after this (default 5 s).
  fetchTimeoutMs?: number;
  // Egress check for Lightning Address requests (SSRF guard, on by default).
  // Every address the host name resolves to must be public: loopback,
  // private, link-local (cloud metadata), CGNAT, multicast, reserved and
  // documentation ranges are refused before any request. Tests supply a
  // resolver; the default is node:dns lookup with every address.
  resolveHost?: (hostname: string) => Promise<readonly string[]>;
  // Turn the egress check off, for a local LNURL server in a test network
  // only. Never set in a deployment that can reach real hosts.
  allowPrivateHosts?: boolean;
}
// Ranges a Lightning Address request may never reach. IPv4-mapped and
// well-known NAT64 IPv6 forms are checked as the IPv4 address they carry;
// every IPv6 address is canonicalized first, so any spelling of it (leading
// zeros, uncompressed groups, dotted tail) is matched the same way.
const blocked = new BlockList();
for (const [net, bits] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const)
  blocked.addSubnet(net, bits, "ipv4");
for (const [net, bits] of [
  // Unspecified, loopback and the deprecated IPv4-compatible block (::a.b.c.d).
  ["::", 96],
  // IPv4-translated (::ffff:0:a.b.c.d, RFC 2765), never a real destination.
  ["::ffff:0:0:0", 96],
  // Local-use NAT64 (RFC 8215): translates into the operator's own network.
  ["64:ff9b:1::", 48],
  ["100::", 64],
  ["2001::", 23],
  ["2001:db8::", 32],
  ["2002::", 16],
  ["fc00::", 7],
  ["fe80::", 10],
  ["fec0::", 10],
  ["ff00::", 8],
] as const)
  blocked.addSubnet(net, bits, "ipv6");
// The eight 16-bit groups of an IPv6 address in any spelling, with its
// canonical text, or null. The WHATWG URL parser canonicalizes the address
// (it refuses zone IDs, so a scoped address is never public).
function canonicalV6(address: string): { text: string; groups: number[] } | null {
  let text: string;
  try {
    text = new URL("http://[" + address + "]/").hostname.slice(1, -1);
  } catch {
    return null;
  }
  const parse = (part: string) => (part ? part.split(":").map((g) => parseInt(g, 16)) : []);
  const [head, tail] = text.split("::");
  const groups =
    tail === undefined
      ? parse(head)
      : [...parse(head), ...Array(8 - parse(head).length - parse(tail).length).fill(0), ...parse(tail)];
  return groups.length === 8 && groups.every((g) => g >= 0 && g <= 0xffff) ? { text, groups } : null;
}
// The IPv4 address an IPv4-mapped (::ffff:0:0/96) or well-known NAT64
// (64:ff9b::/96) IPv6 address carries, if any.
function embeddedV4(groups: number[]): string | null {
  const zero = (from: number, to: number) => groups.slice(from, to).every((g) => g === 0);
  const mapped = zero(0, 5) && groups[5] === 0xffff;
  const nat64 = groups[0] === 0x64 && groups[1] === 0xff9b && zero(2, 6);
  if (!mapped && !nat64) return null;
  const [hi, lo] = groups.slice(6);
  return [hi >> 8, hi & 255, lo >> 8, lo & 255].join(".");
}
// True when an address is safe for an outbound Lightning Address request.
export function isPublicAddress(address: string): boolean {
  const kind = isIP(address);
  if (kind === 4) return !blocked.check(address, "ipv4");
  if (kind !== 6) return false;
  const v6 = canonicalV6(address);
  if (!v6) return false;
  const v4 = embeddedV4(v6.groups);
  if (v4 !== null) return !blocked.check(v4, "ipv4");
  return !blocked.check(v6.text, "ipv6");
}
const systemResolver = async (hostname: string) =>
  (await dnsLookup(hostname, { all: true, verbatim: true })).map((a) => a.address);
export type ProofProblem =
  | "format"
  | "token"
  | "checkout"
  | "network"
  | "payee"
  | "hash"
  | "amount"
  | "invoice";
export type ProofCheck =
  | { ok: true; record: InvoiceRecord; preimage: string }
  | { ok: false; problem: ProofProblem };
export interface Challenge {
  // Value for a 402 response's WWW-Authenticate header.
  header: string;
  token: string;
  invoice: string;
  paymentHash: string;
  amountMsat: string;
  expiresAtMs: number;
  rate: Rate;
  rounding: "ceil-sat";
}
export interface LightningAdapter extends Adapter {
  // The 402 challenge for an attempt whose invoice exists and is unexpired.
  challenge(startKey: string): Promise<Challenge | null>;
  // Check a proof without touching any attempt. Works after expiry too, so
  // support can confirm a payer's preimage.
  checkProof(quote: Quote, proof: string): Promise<ProofCheck>;
  // Fallback guard. "withdrawn": nothing can be paid any more, so another
  // method may be offered once the attempt reconciles. "wait": the invoice
  // may still be paid until expiresAtMs.
  withdraw(
    startKey: string,
  ): Promise<
    | { state: "withdrawn" | "paid" }
    | { state: "wait"; expiresAtMs: number }
  >;
}
// Satoshis rounded up, so the payee never receives less than the price.
export function amountMsat(amountMinor: number, centsPerBtc: number): bigint {
  const sats =
    (BigInt(amountMinor) * 100000000n + BigInt(centsPerBtc) - 1n) /
    BigInt(centsPerBtc);
  return sats * 1000n;
}
const b64 = (b: Buffer | string) => Buffer.from(b).toString("base64url");
const tokenKeys = ["v", "q", "k", "h", "m", "n", "p", "d", "e"];
export function lightningAdapter(options: LightningOptions): LightningAdapter {
  if (isProduction()) throw new Error("Test providers disabled in production");
  const {
    network,
    secret,
    payees,
    rate,
    node,
    book = memoryInvoiceBook(),
    maxRateAgeMs = 60000,
    invoiceTtlSec = 600,
    minInvoiceSec = 60,
    fetchTimeoutMs = 5000,
    resolveHost = systemResolver,
    allowPrivateHosts = false,
  } = options;
  if (!testNetworks.includes(network)) throw new Error("Live Lightning disabled");
  // Only a real boolean turns the egress check off: a "false" string or a
  // stray 1 from a config file must not open the SSRF guard.
  if (typeof allowPrivateHosts !== "boolean") throw new Error("Invalid allowPrivateHosts");
  if (typeof secret !== "string" || secret.length < 32)
    throw new Error("Secret too short");
  if (node && node.network !== network) throw new Error("Node network mismatch");
  for (const [ref, p] of Object.entries(payees)) {
    identifier(ref);
    if (p.kind === "node" && !node) throw new Error("Node payee needs a node");
    if (
      p.kind === "address" &&
      (!/^0[23][0-9a-f]{64}$/.test(p.pubkey) ||
        !/^[a-z0-9._-]{1,64}@[a-z0-9.-]{1,253}$/.test(p.address))
    )
      throw new Error("Invalid Lightning Address payee");
  }
  if (
    [maxRateAgeMs, invoiceTtlSec, minInvoiceSec, fetchTimeoutMs].some(
      (n) => !Number.isSafeInteger(n) || n <= 0,
    ) ||
    minInvoiceSec >= invoiceTtlSec
  )
    throw new Error("Invalid Lightning options");
  const keyFor = (label: string) =>
    createHmac("sha256", secret).update("minutegate-ln|" + label).digest();
  const tokenKey = keyFor("token");
  const preimageKey = keyFor("preimage");
  const sign = (body: string) =>
    createHmac("sha256", tokenKey).update(body).digest();
  const tokenFor = (r: InvoiceRecord) => {
    const body = b64(
      JSON.stringify({
        v: 1,
        q: r.quoteId,
        k: r.startKey,
        h: r.paymentHash,
        m: r.amountMsat,
        n: r.network,
        p: r.payeeRef,
        d: r.destination,
        e: r.expiresAtMs,
      }),
    );
    return body + "." + b64(sign(body));
  };
  const offer = (quote: Quote): Destination => select(quote, "lightning", 0);
  // Check an invoice against what the frozen offer requires.
  function matches(
    inv: Invoice,
    want: {
      msat: bigint;
      pubkey: string;
      descriptionHash: string;
      holdMs: number;
      paymentHash?: string;
    },
  ) {
    return (
      inv.network === network &&
      inv.amountMsat === want.msat &&
      inv.expiresAtMs <= want.holdMs &&
      inv.descriptionHash === want.descriptionHash &&
      (want.paymentHash === undefined || inv.paymentHash === want.paymentHash) &&
      signedBy(inv, want.pubkey)
    );
  }
  // Refuse a host that resolves to any non-public address, before the
  // request. Redirects are refused outright (redirect: "error"), so no
  // second host is ever reached. fetch resolves the name again: a host that
  // re-binds its DNS between the two lookups is a residual risk that a live
  // adapter must close by pinning the checked address (docs/pre-live-checklist.md).
  async function egress(url: URL) {
    if (allowPrivateHosts === true) return;
    const host = url.hostname.replace(/^\[|\]$/g, "");
    let addresses: readonly string[];
    try {
      addresses = isIP(host) ? [host] : await resolveHost(host);
    } catch {
      throw new Error("Lightning Address unavailable");
    }
    if (!Array.isArray(addresses) || !addresses.length) throw new Error("Lightning Address unavailable");
    if (!addresses.every((a) => typeof a === "string" && isPublicAddress(a)))
      throw new Error("Lightning Address host refused");
  }
  async function fetchJson(url: URL): Promise<Record<string, unknown>> {
    await egress(url);
    const res = await fetch(url, {
      redirect: "error",
      credentials: "omit",
      cache: "no-store",
      signal: AbortSignal.timeout(fetchTimeoutMs),
    });
    if (!res.ok) {
      // Release the connection: never leave an unread error body behind.
      await res.body?.cancel().catch(() => {});
      throw new Error("Lightning Address unavailable");
    }
    if (!res.body) throw new Error("Invalid response");
    // Fetch exposes decompressed bytes. Bound them before copying or decoding,
    // regardless of Content-Length, for both metadata and invoice responses.
    const bytes = Buffer.alloc(64 * 1024);
    let size = 0;
    const reader = res.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value.byteLength > bytes.length - size) {
          await reader.cancel().catch(() => {});
          throw new Error("Response too large");
        }
        bytes.set(value, size);
        size += value.byteLength;
      }
    } finally {
      reader.releaseLock();
    }
    const body = JSON.parse(new TextDecoder().decode(bytes.subarray(0, size)));
    if (!body || typeof body !== "object" || Array.isArray(body))
      throw new Error("Invalid response");
    return body;
  }
  // LUD-06 and LUD-16, from a pinned address only. The callback must stay on
  // the address's own host, and the invoice must commit to its metadata.
  async function fromAddress(
    p: Extract<Payee, { kind: "address" }>,
    msat: bigint,
  ): Promise<{ bolt11: string; descriptionHash: string }> {
    const [user, host] = p.address.split("@");
    const pay = await fetchJson(
      new URL(`https://${host}/.well-known/lnurlp/${encodeURIComponent(user)}`),
    );
    const { tag, callback, minSendable, maxSendable, metadata } = pay;
    if (
      tag !== "payRequest" ||
      typeof callback !== "string" ||
      typeof metadata !== "string" ||
      // Integers only, before BigInt: a fraction, NaN or infinity is a
      // malformed answer, not an exception. minSendable must be exact; a
      // maxSendable above 2^53 is still an integer, compared exactly as sent.
      !Number.isSafeInteger(minSendable) ||
      !Number.isInteger(maxSendable) ||
      (minSendable as number) < 1 ||
      (maxSendable as number) < (minSendable as number) ||
      msat < BigInt(minSendable as number) ||
      msat > BigInt(maxSendable as number)
    )
      throw new Error("Invalid pay request");
    const url = new URL(callback);
    if (url.protocol !== "https:" || url.host !== host || url.username || url.password)
      throw new Error("Untrusted callback");
    url.searchParams.set("amount", msat.toString());
    const { pr } = await fetchJson(url);
    if (typeof pr !== "string") throw new Error("No invoice");
    return { bolt11: pr, descriptionHash: sha256(metadata).toString("hex") };
  }
  const settlement = (quote: Quote, r: InvoiceRecord, atMs: number): Result => ({
    status: "settled",
    quoteId: quote.quoteId,
    payeeRef: r.payeeRef,
    amountMinor: quote.amountMinor,
    currency: "USD",
    transactionId: r.paymentHash,
    settledAtMs: atMs,
    startKey: r.startKey,
  });
  async function checkProof(quote: Quote, proof: string): Promise<ProofCheck> {
    const fail = (problem: ProofProblem): ProofCheck => ({ ok: false, problem });
    const m =
      typeof proof === "string" && proof.length <= 2048
        ? /^([A-Za-z0-9_-]{1,1600})\.([A-Za-z0-9_-]{43}):([0-9a-f]{64})$/.exec(proof)
        : null;
    if (!m) return fail("format");
    const [, body, mac, preimage] = m;
    const given = Buffer.from(mac, "base64url");
    const expected = sign(body);
    if (given.length !== expected.length || !timingSafeEqual(given, expected))
      return fail("token");
    let claims: Record<string, unknown>;
    try {
      claims = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
    } catch {
      return fail("token");
    }
    if (
      !claims ||
      typeof claims !== "object" ||
      Object.keys(claims).length !== tokenKeys.length ||
      tokenKeys.some((k) => !Object.hasOwn(claims, k)) ||
      claims.v !== 1
    )
      return fail("token");
    if (claims.q !== quote.quoteId) return fail("checkout");
    const target = offer(quote);
    if (claims.n !== target.network || target.network !== network)
      return fail("network");
    if (claims.p !== target.payeeRef) return fail("payee");
    const record =
      typeof claims.k === "string" ? await book.get(claims.k) : null;
    if (!record || record === "void" || record.quoteId !== quote.quoteId)
      return fail("checkout");
    if (record.paymentHash !== claims.h) return fail("hash");
    if (
      record.amountMsat !== claims.m ||
      amountMsat(quote.amountMinor, record.rate.centsPerBtc).toString() !==
        record.amountMsat
    )
      return fail("amount");
    const wantHash = Buffer.from(record.paymentHash, "hex");
    const gotHash = sha256(Buffer.from(preimage, "hex"));
    if (wantHash.length !== gotHash.length || !timingSafeEqual(gotHash, wantHash))
      return fail("hash");
    // Re-check the stored invoice itself, not only our record of it.
    let inv: Invoice;
    try {
      inv = decodeInvoice(record.bolt11);
    } catch {
      return fail("invoice");
    }
    if (
      inv.paymentHash !== record.paymentHash ||
      inv.network !== target.network ||
      inv.amountMsat !== BigInt(record.amountMsat) ||
      inv.expiresAtMs > quote.expiresAtMs ||
      !signedBy(inv, record.destination)
    )
      return fail("invoice");
    return { ok: true, record, preimage };
  }
  // Concurrent starts for one key in this process share one call, so a
  // Lightning Address host is asked for one invoice, not one per caller (the
  // loser's invoice would never be shown). Across processes the book still
  // decides: the first stored invoice wins and the other is never offered.
  const starting = new Map<string, Promise<Result>>();
  async function initiate(quote: Quote, startKey: string): Promise<Result> {
    const running = starting.get(startKey);
    if (running) return running;
    const call = start(quote, startKey);
    starting.set(startKey, call);
    try {
      return await call;
    } finally {
      starting.delete(startKey);
    }
  }
  async function start(quote: Quote, startKey: string): Promise<Result> {
    const prior = await book.get(startKey);
    if (prior === "void") return { status: "declined" };
    if (prior) return { status: "pending" };
    const target = offer(quote);
    const payee = Object.hasOwn(payees, target.payeeRef)
      ? payees[target.payeeRef]
      : undefined;
    if (
      !payee ||
      target.network !== network ||
      target.asset !== "BTC" ||
      target.conversion !== "invoice-rate"
    )
      return { status: "rejected" };
    const now = Date.now();
    const holdMs = quote.expiresAtMs;
    const expirySec = Math.min(invoiceTtlSec, Math.floor((holdMs - now) / 1000));
    if (expirySec < minInvoiceSec) return { status: "declined" };
    const fx = await rate();
    if (
      !fx ||
      typeof fx.source !== "string" ||
      !fx.source ||
      fx.source.length > 128 ||
      !Number.isSafeInteger(fx.centsPerBtc) ||
      fx.centsPerBtc <= 0 ||
      !Number.isSafeInteger(fx.atMs) ||
      fx.atMs > now + 5000 ||
      now - fx.atMs > maxRateAgeMs
    )
      return { status: "unavailable" };
    const msat = amountMsat(quote.amountMinor, fx.centsPerBtc);
    let bolt11: string;
    let descriptionHash: string;
    let pubkey: string;
    let paymentHash: string | undefined;
    // A concurrent start for the same key may have stored its invoice
    // while this one failed (for example at another rate). Its invoice is
    // the attempt's, so the attempt stays pending and nothing falls back.
    // Otherwise cancel anything this start left payable at the node.
    // A lookup that voided the key meanwhile wins: decline.
    const refuse = async (status: "rejected" | "unavailable") => {
      const now = await book.get(startKey);
      if (now && now !== "void") return { status: "pending" as const };
      if (paymentHash) await node!.cancelInvoice(paymentHash).catch(() => {});
      return now === "void" ? { status: "declined" as const } : { status };
    };
    if (payee.kind === "node") {
      const preimage = createHmac("sha256", preimageKey).update(startKey).digest();
      paymentHash = sha256(preimage).toString("hex");
      descriptionHash = sha256(
        `minutegate:${quote.billerId}:${quote.quoteId}:${startKey}`,
      ).toString("hex");
      pubkey = node!.pubkey;
      try {
        ({ bolt11 } = await node!.addInvoice({
          preimage,
          amountMsat: msat,
          expirySec,
          descriptionHash: Buffer.from(descriptionHash, "hex"),
        }));
      } catch {
        return refuse("unavailable");
      }
    } else {
      pubkey = payee.pubkey;
      try {
        ({ bolt11, descriptionHash } = await fromAddress(payee, msat));
      } catch {
        return refuse("unavailable");
      }
    }
    let inv: Invoice;
    try {
      inv = decodeInvoice(bolt11);
    } catch {
      return refuse("rejected");
    }
    if (
      !matches(inv, { msat, pubkey, descriptionHash, holdMs, paymentHash }) ||
      inv.expiresAtMs <= Date.now() + minInvoiceSec * 1000
    )
      return refuse("rejected");
    const record: InvoiceRecord = {
      startKey,
      quoteId: quote.quoteId,
      payeeRef: target.payeeRef,
      source: payee.kind,
      bolt11,
      paymentHash: inv.paymentHash,
      amountMsat: msat.toString(),
      network,
      destination: pubkey,
      expiresAtMs: inv.expiresAtMs,
      rate: { source: fx.source, centsPerBtc: fx.centsPerBtc, atMs: fx.atMs },
      rounding: "ceil-sat",
      createdMs: now,
    };
    const stored = await book.put(record);
    if (stored === "void") {
      // A lookup gave up on this key first: make sure nothing is payable.
      if (payee.kind === "node") await node!.cancelInvoice(inv.paymentHash);
      return { status: "declined" };
    }
    return { status: "pending" };
  }
  return {
    method: "lightning",
    actions: {
      initiate,
      // Invalid proof never resolves the attempt: the invoice may still be
      // paid. Only reconciliation by start key declines it after expiry.
      async verify(quote, proof) {
        const check = await checkProof(quote, proof);
        if (!check.ok) return { status: "pending" };
        const r = check.record;
        let atMs: number | null = null;
        if (r.source === "node") {
          const at = await node!.lookupInvoice(r.paymentHash);
          if (at?.state === "settled") atMs = at.settledAtMs;
        }
        // A preimage proves payment before the invoice expired.
        atMs ??= Math.min(Date.now(), r.expiresAtMs - 1);
        return settlement(quote, r, await book.paid(r.startKey, atMs));
      },
      async lookup(quote, startKey) {
        let r = await book.get(startKey);
        // Nothing was ever offered under this key: void it so it never is.
        if (!r) r = await book.void(startKey);
        if (r === "void") return { status: "declined" };
        if (r.source === "node") {
          const at = await node!.lookupInvoice(r.paymentHash);
          if (
            at?.state === "settled" &&
            at.amountPaidMsat >= BigInt(r.amountMsat) &&
            at.settledAtMs !== null
          )
            return settlement(quote, r, await book.paid(r.startKey, at.settledAtMs));
          if (at?.state === "canceled") return { status: "declined" };
          return Date.now() < r.expiresAtMs
            ? { status: "pending" }
            : { status: "declined" };
        }
        // A host's invoice cannot be looked up, but a valid preimage seen by
        // verify is recorded: a lost verify answer still settles here. D3:
        // with no preimage by expiry the payment counts as unpaid; a payer
        // who paid goes to support.
        const seen = await book.paidAt(r.startKey);
        if (seen !== null) return settlement(quote, r, seen);
        return Date.now() < r.expiresAtMs ? { status: "pending" } : { status: "declined" };
      },
    },
    async challenge(startKey) {
      const r = await book.get(identifier(startKey));
      if (!r || r === "void" || r.expiresAtMs <= Date.now()) return null;
      // A valid preimage was already seen: the invoice is paid, never shown
      // again (a Lightning Address invoice cannot be asked about at the host).
      if ((await book.paidAt(r.startKey)) !== null) return null;
      // MG-8 gate 8c: a withdrawn or paid invoice is never shown again.
      if (r.source === "node" && (await node!.lookupInvoice(r.paymentHash))?.state !== "open")
        return null;
      const token = tokenFor(r);
      return {
        header: `L402 macaroon="${token}", invoice="${r.bolt11}"`,
        token,
        invoice: r.bolt11,
        paymentHash: r.paymentHash,
        amountMsat: r.amountMsat,
        expiresAtMs: r.expiresAtMs,
        rate: r.rate,
        rounding: r.rounding,
      };
    },
    checkProof,
    async withdraw(startKey) {
      let r = await book.get(identifier(startKey));
      if (!r) r = await book.void(startKey);
      if (r === "void") return { state: "withdrawn" };
      if (r.source === "node") {
        await node!.cancelInvoice(r.paymentHash);
        const at = await node!.lookupInvoice(r.paymentHash);
        if (at?.state === "canceled") return { state: "withdrawn" };
        // Paid before the cancel took: reconcile it, never fall back.
        if (at?.state === "settled") return { state: "paid" };
      }
      if (Date.now() >= r.expiresAtMs) return { state: "withdrawn" };
      return { state: "wait", expiresAtMs: r.expiresAtMs };
    },
  };
}
