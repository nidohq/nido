import { feeAccountEnabled } from "./feeAccount/config";

/**
 * Whether account creation should be live on this hostname, vs. a "Coming
 * soon" placeholder. Cosmetic only, not a network switch: every build still
 * talks to the same backend (today, testnet) regardless of domain — this
 * just decides what the landing page and the My Nido switcher show.
 *
 * Allowlisted rather than blocklisted, so an unexpected hostname (the raw
 * Cloudflare Pages origin, a typo'd subdomain) fails toward "coming soon"
 * rather than toward live.
 *
 * `EXACT_HOSTNAMES`/`HOSTNAME_SUFFIXES` are exported (not just the function)
 * so index.astro's parser-blocking inline script — which can't `import`,
 * since it must stay a classic, non-module script — can pass this same data
 * in via `define:vars` instead of hardcoding its own copy of the allowlist.
 */
export const EXACT_HOSTNAMES = ["test.nido.fyi", "nido.localhost"];
export const HOSTNAME_SUFFIXES = [".test.nido.fyi", ".nido.localhost"];

/**
 * Mainnet's hostnames, open only where the build pays fees from each
 * account's own fee account (`OPEN_SIGNUP`): a new account funds its fee
 * account itself during setup, so signup needs no invitation (nido#452).
 */
export const OPEN_SIGNUP_EXACT_HOSTNAMES = ["nido.fyi"];
export const OPEN_SIGNUP_HOSTNAME_SUFFIXES = [".nido.fyi"];

/** Whether this build opens signup on mainnet's hostnames: only with a fee
 *  account, which needs `PUBLIC_FEE_ACCOUNT=true` and a fee-budget contract
 *  for the network (lib/feeAccount/config.ts). */
export const OPEN_SIGNUP: boolean = feeAccountEnabled();

/**
 * Where hostnames with creation closed send people to ask for a mainnet
 * invitation (the Nido Telegram group).
 */
export const INVITE_URL = "https://t.me/+gRu6-Ra1_ngwNzc5";

function matches(hostname: string, exact: string[], suffixes: string[]): boolean {
  return exact.includes(hostname) || suffixes.some((suffix) => hostname.endsWith(suffix));
}

export function allowAccountCreation(hostname: string, openSignup: boolean = OPEN_SIGNUP): boolean {
  return (
    matches(hostname, EXACT_HOSTNAMES, HOSTNAME_SUFFIXES) ||
    (openSignup && matches(hostname, OPEN_SIGNUP_EXACT_HOSTNAMES, OPEN_SIGNUP_HOSTNAME_SUFFIXES))
  );
}
