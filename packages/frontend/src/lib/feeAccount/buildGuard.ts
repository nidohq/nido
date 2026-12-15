/**
 * The fee account is testnet-only (stellar-registry/perch#225 has no mainnet
 * fee budget, and mainnet needs a funder other than Friendbot), so a mainnet
 * build that sets `PUBLIC_FEE_ACCOUNT=true` fails instead of building a
 * wallet whose flag silently does nothing. `astro.config.mjs` runs this
 * against the build's environment. No imports: the config loads it before
 * anything else is built.
 */
export function feeAccountBuildProblem(env: Record<string, string | undefined>): string | null {
  const network = (env.PUBLIC_STELLAR_NETWORK ?? "").trim().toLowerCase();
  if (env.PUBLIC_FEE_ACCOUNT === "true" && network === "mainnet") {
    return "PUBLIC_FEE_ACCOUNT=true is testnet-only; unset it for a mainnet build.";
  }
  return null;
}
