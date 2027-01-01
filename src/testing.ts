// Test and development helpers: `import { startMockPayPal } from "minutegate/testing"`.
// Nothing here talks to PayPal; the mock listens on 127.0.0.1 only. A PayPal
// client pointed at it is refused when NODE_ENV names production.

export { startMockPayPal, MOCK_CREDENTIALS } from "./mock-paypal.js";
export type { MockPayPal, MockPayPalOptions } from "./mock-paypal.js";
// MG-44: deterministic file-backed provider for restart and recovery drills.
export { ledgerProvider, readLedger, signLedgerEvent } from "./sdk/ledger.js";
export type { LedgerEntry, LedgerOptions } from "./sdk/ledger.js";
// MG-43: simulated regtest Lightning node and BOLT11 invoice encoder.
export {
  simulatedLightningNode,
  encodeInvoice,
  compressedKey,
} from "./sdk/lightning-sim.js";
export type { SimulatedNode, InvoiceFields } from "./sdk/lightning-sim.js";
// MG-46: simulated Base Sepolia chain, facilitator and payers.
export { simulatedBase, RAW_PROVIDER_TEXT } from "./sdk/usdc-sim.js";
export type { SimulatedBase, FacilitatorMode } from "./sdk/usdc-sim.js";
