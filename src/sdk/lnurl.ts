// LUD-06 pay request checks for Lightning Address payees. Internal (not a
// package entry point); kept apart from the adapter so the parse can be
// tested on its own.
export function readPayRequest(
  pay: Record<string, unknown>,
  msat: bigint,
): { callback: string; metadata: string } {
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
  return { callback, metadata };
}
