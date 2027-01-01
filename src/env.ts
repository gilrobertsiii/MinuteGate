/** True when NODE_ENV names production, ignoring surrounding whitespace and case. */
export function isProduction(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.NODE_ENV ?? "").trim().toLowerCase() === "production";
}
