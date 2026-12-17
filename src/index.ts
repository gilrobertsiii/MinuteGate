export * from "./protocol.js";
export * from "./paypal.js";
export * from "./server.js";
export * from "./client.js";
import { startMockPayPal as startMockPayPalImpl, MOCK_CREDENTIALS as MOCK_CREDENTIALS_IMPL } from "./mock-paypal.js";

/** @deprecated Test helper: import it from "minutegate/testing" instead. Kept here for compatibility. */
export const startMockPayPal: typeof startMockPayPalImpl = startMockPayPalImpl;
/** @deprecated Test helper: import it from "minutegate/testing" instead. Kept here for compatibility. */
export const MOCK_CREDENTIALS: typeof MOCK_CREDENTIALS_IMPL = MOCK_CREDENTIALS_IMPL;
