// A hybrid account's call (passkey + ML-DSA-65, about 7.3 KB) through this
// relayer, against the Channels plugin version it runs (package.json): the
// plugin's own request validation, fee calculation and fee budget, fed a call
// recorded on testnet (testdata/hybrid-call.json). The relayer limits no size:
// Caddy sets no body limit, and the plugin charges each call its resource fee
// plus the inclusion fee against the daily budget (fly.toml FEE_LIMIT). A
// plugin upgrade that starts refusing or overcharging such a call fails here.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const plugin = require.resolve('@openzeppelin/relayer-plugin-channels');
const { validateAndParseRequest } = require('@openzeppelin/relayer-plugin-channels/dist/plugin/validation');
const { calculateMaxFee } = require('@openzeppelin/relayer-plugin-channels/dist/plugin/fee');
const { buildWithChannel } = require('@openzeppelin/relayer-plugin-channels/dist/plugin/simulation');
const { FeeTracker } = require('@openzeppelin/relayer-plugin-channels/dist/plugin/fee-tracking');
// The plugin's own stellar-sdk, so its XDR classes are the ones it checks.
const { Keypair, xdr } = createRequire(plugin)('@stellar/stellar-sdk');

const call = JSON.parse(readFileSync(new URL('./testdata/hybrid-call.json', import.meta.url), 'utf8'));
const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const flyEnv = (name: string): number => {
  const m = new RegExp(`^\\s*${name} = "(\\d+)"`, 'm').exec(read('../../fly.toml'));
  if (!m) throw new Error(`fly.toml sets no ${name}`);
  return Number(m[1]);
};

/** Stellar's per-transaction size limit (protocol 30), in bytes. */
const MAX_TX_BYTES = 132_096;
/** The plugin's default inclusion fee: BASE_FEE * 2 + 3. */
const INCLUSION_FEE = 203;
const FEES = { inclusionFeeDefault: INCLUSION_FEE, inclusionFeeLimited: 201 };

/** The transaction the plugin builds for the call on one of its channel
 *  accounts, from the simulation it runs (here, the recorded one). */
function channelTx() {
  const parsed = validateAndParseRequest({ func: call.func, auth: call.auth, skipWait: true });
  const channel = { address: Keypair.random().publicKey(), sequence: '1' };
  return buildWithChannel(parsed.func, parsed.auth, channel, call.network, { transactionData: call.transactionData });
}

describe('a hybrid (passkey + ML-DSA) call through the relayer', () => {
  it('is a request the plugin accepts as is', () => {
    const parsed = validateAndParseRequest({ func: call.func, auth: call.auth, skipWait: true });
    expect(parsed.type).toBe('func-auth');
    expect(parsed.auth).toHaveLength(1);
    // One auth entry with both signatures: the account's AuthPayload holds a
    // map of two External signers.
    const payload = parsed.auth[0].credentials().address().signature();
    const signers = payload.map().find((e: { key(): { sym(): Buffer } }) => e.key().sym().toString() === 'signers');
    expect(signers.val().map()).toHaveLength(2);
  });

  it('fits a transaction many times over', () => {
    const bytes = channelTx().toEnvelope().toXDR().length;
    expect(bytes).toBeGreaterThan(6_000);
    expect(bytes).toBeLessThan(MAX_TX_BYTES / 10);
    // The /relay body: the host function and the auth entry, base64 in JSON.
    expect(JSON.stringify({ params: { func: call.func, auth: call.auth, skipWait: true } }).length).toBeLessThan(16_384);
  });

  it('is charged its resource fee plus the inclusion fee, as any Soroban call', () => {
    const fee = calculateMaxFee(channelTx(), new Set(), FEES);
    expect(fee).toBe(Number(call.resourceFee) + INCLUSION_FEE);
    // Measured on testnet: 32,445 stroops at most, 26,479 charged.
    expect(fee).toBeLessThan(50_000);
  });

  it("fits the relayer's daily fee budget more than 100,000 times", async () => {
    const fee = calculateMaxFee(channelTx(), new Set(), FEES);
    const limit = flyEnv('FEE_LIMIT');
    expect(flyEnv('FEE_RESET_PERIOD_SECONDS')).toBe(86_400);
    const store = new Map<string, unknown>();
    const kv = { get: async (k: string) => store.get(k) ?? null, set: async (k: string, v: unknown) => void store.set(k, v) };
    const tracker = new FeeTracker({ kv, network: 'testnet', apiKey: 'nido-wallet', defaultLimit: limit, resetPeriodMs: 86_400_000 });
    await expect(tracker.checkBudget(fee)).resolves.toBeUndefined();
    expect(Math.floor(limit / fee)).toBeGreaterThan(100_000);
  });

  it("meets no request-size limit at the relayer's front", () => {
    const caddy = read('../../Caddyfile');
    expect(caddy).not.toMatch(/request_body|max_size/);
  });

  it('is not a classic or source-account request the plugin would refuse', () => {
    const entry = xdr.SorobanAuthorizationEntry.fromXDR(call.auth[0], 'base64');
    expect(entry.credentials().switch()).toEqual(xdr.SorobanCredentialsType.sorobanCredentialsAddress());
  });
});
