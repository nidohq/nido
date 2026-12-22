import { test, expect, type Page } from '@playwright/test';
import { StrKey } from '@stellar/stellar-sdk';
import { buildPolicyDoc, perch, type PolicyDoc } from '@nidohq/passkey-sdk';
import {
  accountViews,
  deployment,
  deploymentViews,
  mockPerchChain,
  type Invocation,
  type Views,
} from '../../support/perchRpcMock.mts';

// The recovery warning on the account home, the signing screens and the
// Security hub, against a build with a Perch deployment and a mocked chain
// (tests/support/perchRpcMock.mts, which answers the latest ledger as 1000).
//
// Needs `packages/frontend/dist-perch`:
//   PUBLIC_STELLAR_NETWORK=testnet \
//   PUBLIC_PERCH_DEPLOYMENT="$(cat tests/support/perch-fixture-deployment.json)" \
//     npx astro build --root ./packages/frontend --outDir ./dist-perch

const contract = (n: number) => StrKey.encodeContract(Buffer.alloc(32, n));
const ACCOUNT = contract(31);
const GUARDIAN = contract(21);
const KEY = '04' + 'cd'.repeat(64);
const LEDGER = 1_000;
const EPOCH = 3n;
const host = `http://${ACCOUNT.toLowerCase()}.nido.localhost:4397`;

const SCREENS = ['/account/', '/sign/', '/transfer/', '/security/', '/security/delegate/', '/security/delegate-doc/', '/account/policy/'];

function ownerDoc(profile: perch.RecoveryProfile): PolicyDoc {
  const doc = buildPolicyDoc({
    network: deployment.network,
    signers: [{ id: 'admin', kind: 'passkey', verifier: deployment.webauthnVerifier, publicKey: KEY }],
    permissions: [{ name: 'admin', on: 'self-admin', by: ['admin'] }],
  });
  return perch.withRecovery(
    doc,
    perch.recoverySpec(deployment as perch.PerchDeployment, {
      profile,
      mode: 'guardian-only',
      guardians: [GUARDIAN],
      quorum: 1,
      replaceable: ['admin'],
    }),
  );
}

function attempt(id: bigint, more: Record<string, unknown>): Record<string, unknown> {
  return {
    action: 1,
    authorized_at: 0,
    cancel_guardians: [],
    cancel_until: 0,
    cancel_zk: false,
    created_at: 900,
    epoch: EPOCH,
    evidence_deadline: 900 + 241_920,
    executable_after: 0,
    expires_at: 0,
    guardians: [],
    id,
    replaced: [],
    replacements_hash: Buffer.alloc(32),
    source_doc_hash: Buffer.alloc(32),
    state: { tag: 'Collecting', values: undefined },
    target_bytes_hash: Buffer.alloc(32),
    target_config_hash: Buffer.alloc(32),
    target_doc_hash: Buffer.alloc(32),
    zk_nullifier: undefined,
    ...more,
  };
}

/** The chain: ACCOUNT enrolled under `profile`, its controller holding
 *  `attempts` (by id), with `authorized` the gate's authorized attempt. */
async function chain(
  page: Page,
  opts: { profile?: perch.RecoveryProfile; attempts?: Record<string, unknown>[]; authorized?: bigint; frozen?: boolean } = {},
): Promise<Invocation[]> {
  const attempts = opts.attempts ?? [];
  const byId = (args: unknown[]) => attempts.find((a) => a.id === (args[1] as bigint));
  const controller = deployment.recoveryController;
  const views: Views = {
    ...deploymentViews(),
    ...accountViews(ACCOUNT, { canonical: JSON.stringify(ownerDoc(opts.profile ?? 'loss')) }),
    [`${controller}:activity_gate`]: { authorized_attempt: opts.authorized, frozen: opts.frozen ?? false, until: 0 },
    [`${controller}:epoch`]: EPOCH,
    [`${controller}:next_attempt_id`]: BigInt(attempts.length),
    // `null` answers "no such attempt" (an `Option`), as the controller does.
    [`${controller}:attempt`]: (args: unknown[]) => byId(args) ?? null,
    [`${controller}:attempt_live`]: (args: unknown[]) => byId(args) !== undefined,
    [`${ACCOUNT}:cancel_recovery`]: null,
  };
  return mockPerchChain(page, views, { selfAuthorizing: [ACCOUNT] });
}

const authorizedAttempt = attempt(0n, {
  state: { tag: 'Authorized', values: undefined },
  authorized_at: 900,
  executable_after: LEDGER + 120_960 - 100,
  expires_at: LEDGER + 120_960 + 241_920,
});

test.describe('recovery warning @fast', () => {
  for (const path of SCREENS) {
    test(`an approved recovery is shown on ${path}`, async ({ page }) => {
      await chain(page, { attempts: [authorizedAttempt], authorized: 0n });
      await page.goto(`${host}${path}`);
      const warning = page.locator('[data-recovery-warning="authorized"]');
      await expect(warning).toBeVisible();
      await expect(warning).toContainText('A recovery of this Nido was approved');
      await expect(warning).toContainText('It can replace your passkey in about 7 days.');
      await expect(warning.locator('a[href="/security/recovery/"]')).toBeVisible();
    });
  }

  test('the owner cancels an approved recovery from the warning with this device’s passkey', async ({ page }) => {
    await page.addInitScript(
      ([account, key]) => {
        localStorage.setItem(`passkey:${account}:credentialId`, 'AQID');
        localStorage.setItem(`passkey:${account}:publicKey`, key);
      },
      [ACCOUNT, KEY],
    );
    const calls = await chain(page, { attempts: [authorizedAttempt], authorized: 0n });
    await page.goto(`${host}/transfer/`);
    const cancel = page.getByRole('button', { name: 'Cancel this recovery' });
    await expect(cancel).toBeVisible();
    await cancel.click();
    await expect.poll(() => calls.find((c) => c.fn === 'cancel_recovery')).toMatchObject({
      contract: ACCOUNT,
      args: [0n],
    });
  });

  test('without this device’s passkey the warning only links to the settings', async ({ page }) => {
    await chain(page, { attempts: [authorizedAttempt], authorized: 0n });
    await page.goto(`${host}/sign/`);
    await expect(page.locator('[data-recovery-warning="authorized"]')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Cancel this recovery' })).toHaveCount(0);
  });

  test('the account home on a name subdomain warns, and sends the owner to the account’s own subdomain to cancel', async ({ page }) => {
    // The name is already resolved in the session's name cache (the SDK's
    // `resolveNameCached`), so the page takes ACCOUNT for `alice`.
    await page.addInitScript(
      ([account, key]) => {
        sessionStorage.setItem('nido:name:alice', JSON.stringify({ contractId: account, timestamp: Date.now() }));
        localStorage.setItem(`passkey:${account}:credentialId`, 'AQID');
        localStorage.setItem(`passkey:${account}:publicKey`, key);
      },
      [ACCOUNT, KEY],
    );
    await chain(page, { attempts: [authorizedAttempt], authorized: 0n });
    await page.goto('http://alice.nido.localhost:4397/account/');
    const warning = page.locator('[data-recovery-warning="authorized"]');
    await expect(warning).toBeVisible();
    await expect(warning).toContainText('A recovery of this Nido was approved');
    await expect(warning.getByRole('link', { name: 'See recovery settings' })).toHaveAttribute(
      'href',
      `${host}/security/recovery/`,
    );
    await expect(page.getByRole('button', { name: 'Cancel this recovery' })).toHaveCount(0);
  });

  test('a protected Nido frozen by an approved recovery says only helpers can cancel', async ({ page }) => {
    await page.addInitScript(
      ([account, key]) => {
        localStorage.setItem(`passkey:${account}:credentialId`, 'AQID');
        localStorage.setItem(`passkey:${account}:publicKey`, key);
      },
      [ACCOUNT, KEY],
    );
    await chain(page, { profile: 'protected', attempts: [authorizedAttempt], authorized: 0n, frozen: true });
    await page.goto(`${host}/security/`);
    const warning = page.locator('[data-recovery-warning="authorized"]');
    await expect(warning).toContainText('This Nido is frozen until it finishes or your helpers cancel it.');
    await expect(page.getByRole('button', { name: 'Cancel this recovery' })).toHaveCount(0);
  });

  test('a request still collecting approvals is a note', async ({ page }) => {
    await chain(page, { attempts: [attempt(0n, {})] });
    await page.goto(`${host}/account/`);
    const note = page.locator('[data-recovery-warning="collecting"]');
    await expect(note).toBeVisible();
    await expect(note).toContainText('Someone opened a recovery request for this Nido');
    await expect(note).toContainText('Nothing changes unless your friend approves it.');
  });

  test('a dead request and no request show nothing', async ({ page }) => {
    const calls = await chain(page, {
      attempts: [attempt(0n, { state: { tag: 'Cancelled', values: undefined } }), attempt(1n, { epoch: EPOCH - 1n })],
    });
    await page.goto(`${host}/security/`);
    await expect.poll(() => calls.some((c) => c.fn === 'next_attempt_id')).toBe(true);
    await expect.poll(() => calls.filter((c) => c.fn === 'attempt').length).toBe(2);
    await expect(page.locator('[data-recovery-warning]')).toHaveCount(0);
    expect(calls.some((c) => c.fn === 'attempt_live')).toBe(false);
  });
});
