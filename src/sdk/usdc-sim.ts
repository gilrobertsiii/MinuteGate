import { createHash, createHmac, randomBytes } from "node:crypto";
import { isProduction } from "../env.js";
import {
  BASE_SEPOLIA,
  canonical,
  decodeHeader,
  encodeHeader,
  type Authorization,
  type BaseChain,
  type ChainTransfer,
  type Facilitator,
  type PaymentPayload,
  type PaymentRequired,
} from "./usdc.js";

// MG-46 test helpers: a simulated Base Sepolia chain, facilitator and payers.
// Signatures are HMACs over the authorization, standing in for EIP-712; real
// signature checks belong to the facilitator. No network, no funds.
export type FacilitatorMode = "ok" | "lose-response" | "fail-before" | "lie" | "reject";
export interface SimulatedBase {
  chain: BaseChain;
  facilitator: Facilitator & { mode: FacilitatorMode; settles: number };
  payer(name: string): {
    address: string;
    pay(header: string, change?: (p: PaymentPayload) => void): string;
  };
  transfers(): ChainTransfer[];
}
// Raw upstream text the adapter must never pass on (gate 8d).
export const RAW_PROVIDER_TEXT = "upstream rpc http://10.0.0.5:8545 failed: key=sk_live_x <b>";
export function simulatedBase(asset: string, network = BASE_SEPOLIA): SimulatedBase {
  if (isProduction()) throw new Error("Test providers disabled in production");
  const keys = new Map<string, Buffer>();
  const used = new Map<string, ChainTransfer>();
  const sign = (key: Buffer, a: Authorization) =>
    "0x" + createHmac("sha512", key).update(canonical(a)).digest("hex") + "1b";
  const slot = (from: string, nonce: string) => (from + ":" + nonce).toLowerCase();
  function valid(p: PaymentPayload) {
    const a = p.payload.authorization;
    const key = keys.get(a.from.toLowerCase());
    const now = Math.floor(Date.now() / 1000);
    return (
      !!key &&
      p.payload.signature === sign(key, a) &&
      a.to.toLowerCase() === p.accepted.payTo.toLowerCase() &&
      a.value === p.accepted.amount &&
      Number(a.validAfter) <= now &&
      Number(a.validBefore) > now &&
      !used.has(slot(a.from, a.nonce))
    );
  }
  function transfer(p: PaymentPayload): ChainTransfer {
    const a = p.payload.authorization;
    const t: ChainTransfer = {
      transaction: "0x" + createHash("sha256").update(slot(a.from, a.nonce)).digest("hex"),
      success: true,
      to: a.to,
      value: a.value,
      timestampMs: Date.now(),
    };
    used.set(slot(a.from, a.nonce), t);
    return t;
  }
  const facilitator: SimulatedBase["facilitator"] = {
    mode: "ok",
    settles: 0,
    async verify(p) {
      return valid(p) ? { isValid: true, payer: p.payload.authorization.from } : { isValid: false, invalidReason: RAW_PROVIDER_TEXT };
    },
    async settle(p) {
      facilitator.settles++;
      const mode = facilitator.mode;
      if (mode === "fail-before") throw new Error(RAW_PROVIDER_TEXT);
      if (mode === "reject")
        return { success: false, transaction: "", network, errorReason: RAW_PROVIDER_TEXT };
      if (mode === "lie")
        return {
          success: true,
          transaction: "0x" + randomBytes(32).toString("hex"),
          network,
          payer: p.payload.authorization.from,
        };
      // An authorization's nonce can be used once on chain.
      if (!valid(p))
        return { success: false, transaction: "", network, errorReason: RAW_PROVIDER_TEXT };
      const t = transfer(p);
      if (mode === "lose-response") throw new Error(RAW_PROVIDER_TEXT);
      return { success: true, transaction: t.transaction, network, payer: p.payload.authorization.from };
    },
  };
  return {
    chain: {
      network,
      async authorization(token, from, nonce) {
        if (token.toLowerCase() !== asset.toLowerCase()) return null;
        return used.get(slot(from, nonce)) ?? null;
      },
    },
    facilitator,
    payer(name) {
      const key = createHash("sha256").update("payer|" + name).digest();
      const address = "0x" + createHash("sha256").update(key).digest("hex").slice(0, 40);
      keys.set(address, key);
      return {
        address,
        pay(header, change) {
          const required = decodeHeader(header) as PaymentRequired;
          const accepted = required.accepts[0];
          const now = Math.floor(Date.now() / 1000);
          const authorization: Authorization = {
            from: address,
            to: accepted.payTo,
            value: accepted.amount,
            validAfter: String(now - 10),
            validBefore: String(now + accepted.maxTimeoutSeconds - 5),
            nonce: "0x" + randomBytes(32).toString("hex"),
          };
          const p: PaymentPayload = {
            x402Version: 2,
            accepted,
            payload: { signature: "", authorization },
          };
          change?.(p);
          p.payload.signature = sign(key, p.payload.authorization);
          return encodeHeader(p);
        },
      };
    },
    transfers: () => [...used.values()],
  };
}
