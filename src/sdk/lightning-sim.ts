import {
  createHash,
  generateKeyPairSync,
  randomBytes,
  sign as signData,
  type KeyObject,
} from "node:crypto";
import { isProduction } from "../env.js";
import {
  bech32Encode,
  convert,
  decodeInvoice,
  networkPrefix,
  type LightningNetwork,
} from "./bolt11.js";
import { type LightningNode, type NodeInvoice, type TestNetwork } from "./lightning.js";

// MG-43 test helpers: a simulated regtest node that issues signed BOLT11
// invoices and a simulated payer. Nothing here touches a real network.
export interface InvoiceFields {
  network: LightningNetwork;
  amountMsat: bigint;
  timestampSec: number;
  expirySec: number;
  paymentHash: string;
  descriptionHash: string;
  // Include the payee field (n). Readers then check against it directly.
  payee?: string;
}
const intWords = (n: number, len: number) =>
  Array.from({ length: len }, (_, i) => Math.floor(n / 32 ** (len - 1 - i)) % 32);
const field = (type: number, data: number[]) => [
  type,
  Math.floor(data.length / 32),
  data.length % 32,
  ...data,
];
const bytesField = (type: number, hex: string) =>
  field(type, convert([...Buffer.from(hex, "hex")], 8, 5, true));
function hrpAmount(msat: bigint) {
  if (msat % 100000000n === 0n) return msat / 100000000n + "m";
  if (msat % 100000n === 0n) return msat / 100000n + "u";
  if (msat % 100n === 0n) return msat / 100n + "n";
  return msat * 10n + "p";
}
export function compressedKey(key: KeyObject) {
  const jwk = key.export({ format: "jwk" });
  const x = Buffer.from(jwk.x!, "base64url");
  const y = Buffer.from(jwk.y!, "base64url");
  return Buffer.concat([Buffer.from([y[31] & 1 ? 3 : 2]), x]).toString("hex");
}
// Encode and sign an invoice. The recovery flag is fixed at 0, so readers
// must check against the payee field or a known key, as MinuteGate does.
// It can encode any network, mainnet (lnbc) included, so tests can prove the
// adapter refuses such invoices; like every simulator here it is refused in
// production, and nothing it makes is payable.
export function encodeInvoice(f: InvoiceFields, privateKey: KeyObject) {
  if (isProduction()) throw new Error("Test providers disabled in production");
  const hrp = "ln" + networkPrefix[f.network] + hrpAmount(f.amountMsat);
  const body = [
    ...intWords(f.timestampSec, 7),
    ...bytesField(1, f.paymentHash),
    ...bytesField(16, randomBytes(32).toString("hex")),
    ...bytesField(23, f.descriptionHash),
    ...(f.payee ? bytesField(19, f.payee) : []),
    ...field(6, intWords(f.expirySec, f.expirySec < 1024 ? 2 : 4)),
    ...field(24, intWords(18, 1)),
  ];
  const signed = Buffer.concat([
    Buffer.from(hrp, "utf8"),
    Buffer.from(convert(body, 5, 8, true)),
  ]);
  const sig = signData("sha256", signed, { key: privateKey, dsaEncoding: "ieee-p1363" });
  const sigWords = convert([...sig, 0], 8, 5, true);
  return bech32Encode(hrp, [...body, ...sigWords]);
}
export interface SimulatedNode extends LightningNode {
  readonly privateKey: KeyObject;
  // Simulate a payer paying the invoice; returns the preimage (hex).
  pay(bolt11: string): string;
  // A host-side invoice with a random preimage, as a Lightning Address server makes.
  hostInvoice(input: {
    amountMsat: bigint;
    expirySec: number;
    descriptionHash: Buffer;
  }): string;
  invoices(): number;
}
export function simulatedLightningNode(
  network: TestNetwork = "regtest",
): SimulatedNode {
  if (isProduction()) throw new Error("Test providers disabled in production");
  const { privateKey, publicKey } = generateKeyPairSync("ec", {
    namedCurve: "secp256k1",
  });
  const pubkey = compressedKey(publicKey);
  const rows = new Map<
    string,
    { preimage: Buffer; bolt11: string; amountMsat: bigint; expiresAtMs: number; state: NodeInvoice }
  >();
  const make = (preimage: Buffer, amountMsat: bigint, expirySec: number, descriptionHash: Buffer) => {
    const paymentHash = createHash("sha256").update(preimage).digest("hex");
    const prior = rows.get(paymentHash);
    if (prior) return prior.bolt11;
    const timestampSec = Math.floor(Date.now() / 1000);
    const bolt11 = encodeInvoice(
      {
        network,
        amountMsat,
        timestampSec,
        expirySec,
        paymentHash,
        descriptionHash: descriptionHash.toString("hex"),
        payee: pubkey,
      },
      privateKey,
    );
    rows.set(paymentHash, {
      preimage,
      bolt11,
      amountMsat,
      expiresAtMs: (timestampSec + expirySec) * 1000,
      state: { state: "open", amountPaidMsat: 0n, settledAtMs: null },
    });
    return bolt11;
  };
  return {
    network,
    pubkey,
    privateKey,
    async addInvoice({ preimage, amountMsat, expirySec, descriptionHash }) {
      return { bolt11: make(preimage, amountMsat, expirySec, descriptionHash) };
    },
    hostInvoice: ({ amountMsat, expirySec, descriptionHash }) =>
      make(randomBytes(32), amountMsat, expirySec, descriptionHash),
    async lookupInvoice(hash) {
      const r = rows.get(hash);
      if (!r) return null;
      return { ...r.state };
    },
    async cancelInvoice(hash) {
      const r = rows.get(hash);
      if (r && r.state.state === "open") r.state = { ...r.state, state: "canceled" };
    },
    pay(bolt11) {
      const inv = decodeInvoice(bolt11);
      const r = rows.get(inv.paymentHash);
      if (!r || r.bolt11 !== bolt11) throw new Error("Unknown invoice");
      if (r.state.state === "canceled") throw new Error("Invoice canceled");
      if (r.state.state === "open") {
        if (Date.now() >= r.expiresAtMs) throw new Error("Invoice expired");
        r.state = { state: "settled", amountPaidMsat: r.amountMsat, settledAtMs: Date.now() };
      }
      return r.preimage.toString("hex");
    },
    invoices: () => rows.size,
  };
}
