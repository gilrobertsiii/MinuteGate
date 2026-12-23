import { createHash, createPublicKey, verify as verifySig } from "node:crypto";

// MG-43: a small BOLT11 reader for checking invoices against a frozen offer.
// It decodes the fields MinuteGate checks and verifies the invoice signature
// against an expected node key. It never recovers a key from the signature:
// the caller says which node must have signed, so a valid invoice from any
// other node fails.
export type LightningNetwork = "regtest" | "signet" | "testnet" | "mainnet";
const prefixes: Record<string, LightningNetwork> = {
  bcrt: "regtest",
  tbs: "signet",
  tb: "testnet",
  bc: "mainnet",
};
export const networkPrefix: Record<LightningNetwork, string> = {
  regtest: "bcrt",
  signet: "tbs",
  testnet: "tb",
  mainnet: "bc",
};
const CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
const GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
function polymod(values: number[]) {
  let chk = 1;
  for (const v of values) {
    const top = chk >>> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i++) if ((top >>> i) & 1) chk ^= GEN[i];
  }
  return chk >>> 0;
}
function hrpExpand(hrp: string) {
  const out: number[] = [];
  for (const c of hrp) out.push(c.charCodeAt(0) >>> 5);
  out.push(0);
  for (const c of hrp) out.push(c.charCodeAt(0) & 31);
  return out;
}
export function bech32Encode(hrp: string, words: number[]) {
  const values = [...hrpExpand(hrp), ...words, 0, 0, 0, 0, 0, 0];
  const mod = polymod(values) ^ 1;
  const checksum = Array.from({ length: 6 }, (_, i) => (mod >>> (5 * (5 - i))) & 31);
  return hrp + "1" + [...words, ...checksum].map((w) => CHARSET[w]).join("");
}
function bech32Decode(text: string) {
  if (text !== text.toLowerCase() && text !== text.toUpperCase())
    throw new Error("Mixed case");
  const s = text.toLowerCase();
  const sep = s.lastIndexOf("1");
  if (sep < 1 || sep + 7 > s.length) throw new Error("Invalid bech32");
  const hrp = s.slice(0, sep);
  const words: number[] = [];
  for (const c of s.slice(sep + 1)) {
    const v = CHARSET.indexOf(c);
    if (v < 0) throw new Error("Invalid bech32");
    words.push(v);
  }
  if (polymod([...hrpExpand(hrp), ...words]) !== 1)
    throw new Error("Invalid checksum");
  return { hrp, words: words.slice(0, -6) };
}
export function convert(data: number[], from: number, to: number, pad: boolean) {
  let acc = 0;
  let bits = 0;
  const out: number[] = [];
  const max = (1 << to) - 1;
  for (const v of data) {
    acc = (acc << from) | v;
    bits += from;
    while (bits >= to) {
      bits -= to;
      out.push((acc >>> bits) & max);
    }
    acc &= (1 << bits) - 1;
  }
  if (pad && bits > 0) out.push((acc << (to - bits)) & max);
  return out;
}
const wordsToInt = (w: number[]) => w.reduce((n, v) => n * 32 + v, 0);
const wordsToBytes = (w: number[]) => Buffer.from(convert(w, 5, 8, false));
export interface Invoice {
  network: LightningNetwork;
  amountMsat: bigint;
  timestampSec: number;
  expirySec: number;
  expiresAtMs: number;
  paymentHash: string;
  descriptionHash: string | null;
  payee: string | null;
  // The exact bytes that the node signed, and its compact signature.
  signed: Buffer;
  signature: Buffer;
}
function amountOf(text: string): bigint {
  if (!text) throw new Error("Amount required");
  const m = /^([1-9][0-9]{0,17})([munp]?)$/.exec(text);
  if (!m) throw new Error("Invalid amount");
  const n = BigInt(m[1]);
  // 1 BTC = 10^11 millisatoshis.
  switch (m[2]) {
    case "m":
      return n * 100000000n;
    case "u":
      return n * 100000n;
    case "n":
      return n * 100n;
    case "p":
      if (n % 10n) throw new Error("Sub-millisatoshi amount");
      return n / 10n;
    default:
      return n * 100000000000n;
  }
}
// Decode an invoice. Throws on any malformed or ambiguous field.
export function decodeInvoice(text: string): Invoice {
  if (typeof text !== "string" || text.length > 4096 || /[^!-~]/.test(text))
    throw new Error("Invalid invoice");
  const { hrp, words } = bech32Decode(text);
  const m = /^ln(bcrt|tbs|tb|bc)(.*)$/.exec(hrp);
  if (!m) throw new Error("Not a Lightning invoice");
  const network = prefixes[m[1]];
  const amountMsat = amountOf(m[2]);
  if (words.length < 7 + 104) throw new Error("Invalid invoice");
  const body = words.slice(0, -104);
  const sigWords = words.slice(-104);
  const timestampSec = wordsToInt(body.slice(0, 7));
  const seen = new Set<number>();
  let paymentHash: string | null = null;
  let descriptionHash: string | null = null;
  let payee: string | null = null;
  let expirySec = 3600;
  for (let i = 7; i < body.length; ) {
    if (i + 3 > body.length) throw new Error("Invalid field");
    const type = body[i];
    const len = body[i + 1] * 32 + body[i + 2];
    const data = body.slice(i + 3, i + 3 + len);
    if (data.length !== len) throw new Error("Invalid field");
    i += 3 + len;
    // Fields MinuteGate checks may appear once only.
    if ([1, 6, 19, 23].includes(type)) {
      if (seen.has(type)) throw new Error("Repeated field");
      seen.add(type);
    }
    if (type === 1) {
      if (len !== 52) throw new Error("Invalid payment hash");
      paymentHash = wordsToBytes(data).toString("hex");
    } else if (type === 23) {
      if (len !== 52) throw new Error("Invalid description hash");
      descriptionHash = wordsToBytes(data).toString("hex");
    } else if (type === 19) {
      if (len !== 53) throw new Error("Invalid payee");
      payee = wordsToBytes(data).toString("hex");
    } else if (type === 6) {
      if (len < 1 || len > 7) throw new Error("Invalid expiry");
      expirySec = wordsToInt(data);
    }
  }
  if (!paymentHash || paymentHash.length !== 64) throw new Error("No payment hash");
  const sig = Buffer.from(convert(sigWords, 5, 8, false));
  if (sig.length !== 65 || sig[64] > 3) throw new Error("Invalid signature");
  return {
    network,
    amountMsat,
    timestampSec,
    expirySec,
    expiresAtMs: (timestampSec + expirySec) * 1000,
    paymentHash,
    descriptionHash,
    payee,
    signed: Buffer.concat([
      Buffer.from(hrp, "utf8"),
      Buffer.from(convert(body, 5, 8, true)),
    ]),
    signature: sig.subarray(0, 64),
  };
}
const SPKI = Buffer.from("3036301006072a8648ce3d020106052b8104000a032200", "hex");
// True when `pubkey` (33-byte compressed, hex) signed the invoice.
export function signedBy(invoice: Invoice, pubkey: string): boolean {
  if (!/^0[23][0-9a-f]{64}$/.test(pubkey)) return false;
  if (invoice.payee !== null && invoice.payee !== pubkey) return false;
  try {
    const key = createPublicKey({
      key: Buffer.concat([SPKI, Buffer.from(pubkey, "hex")]),
      format: "der",
      type: "spki",
    });
    return verifySig(
      "sha256",
      invoice.signed,
      { key, dsaEncoding: "ieee-p1363" },
      invoice.signature,
    );
  } catch {
    return false;
  }
}
export const sha256 = (data: Buffer | string) =>
  createHash("sha256").update(data).digest();
