/**
 * A new account's derived post-quantum key, from the passkey's creation to
 * the account's first document. The page (`pages/new-account/`) drives the
 * prompts; the decisions are here, so each rule of deriving safely is tested
 * without a browser.
 *
 * 1. `create()` asks for PRF with `eval` (`withPrfRequest`): Windows hides
 *    PRF support otherwise, and 1Password gives PRF only to a passkey created
 *    with it.
 * 2. `planMainKey`: where the network's gate is open, the first read is
 *    one `get()`, and the key is derived from it. A build with the fee
 *    account takes the PRF output `create()` returned instead, where it
 *    returned one (`createReadFor`, `firstReadFrom`). No usable output (the
 *    normalised value is not 32 bytes, or the passkey said at `create()` it
 *    has no PRF) means a passkey-only account, after the offer of a phone.
 *    The fee account's F, where the build has one, is derived from the same
 *    read; when that read was `create()`'s, F's key is also kept in this
 *    browser until rule 3 confirms it (`feeAccount/create.ts`).
 * 3. `enrolMainKey`: the account's first document puts the key beside the
 *    passkey (`all[admin, pq]`), and the passkey prompt that approves it
 *    reads the PRF output a second time, with a `get()`. Only the same
 *    output lets the document be submitted; anything else leaves the
 *    account passkey-only, so a key from a `create()` output no `get()`
 *    gives again never lands. A match ends the keeping of F's key; a
 *    mismatch keeps it, so F stays usable.
 * 4. Every later signature checks the key against the document's commitment
 *    (`pqKey/cosign.ts`).
 *
 * The factory still makes the account passkey-only (`perch/setupKey.ts`);
 * the key arrives with the first `apply_doc`, which the passkey alone may
 * sign. `checkHybridSetup` accepts that account when setup resumes after the
 * document landed.
 */

import { bytesToHex } from '@noble/hashes/utils.js';
import { docHash, installedAdminScope, perch, type AdminScope, type PolicyDoc } from '@nidohq/passkey-sdk';
import { adminBaseline } from '../policy/docDraft';
import {
  confirmSecondRead,
  deriveMainKey,
  DERIVATION_V1,
  forgetMainKeyRecord,
  loadMainKeyRecord,
  mainKeyRecord,
  saveMainKeyRecord,
  type MainKeyRecord,
} from '../pqKey/derive';
import { withMainPqKey, type PublishedVerifier } from '../pqKey/hybrid';
import type { MlDsaKey } from '../pqKey/key';
import { currentUserAgent, prfBlockedHere, prfCreateGoesToSecurityKeys, prfEvalExtension } from '../pqKey/prf';

export { prfCreateGoesToSecurityKeys };

/** The passkey's signer id in the factory's account and its baseline. */
const PASSKEY_ID = 'admin';

/** What the new account's signer will be. */
export type MainKeyPlan =
  | { kind: 'hybrid'; verifier: PublishedVerifier; firstPrf: Uint8Array; key: MlDsaKey }
  | {
      kind: 'passkey-only';
      /** `unavailable`: no ML-DSA verifier on this network (or it could not
       *  be read); `no-prf`: this passkey gives no PRF output; `browser`:
       *  this browser would send the PRF read to security keys alone
       *  (`prfCreateGoesToSecurityKeys`), so it was not asked. */
      reason: 'unavailable' | 'no-prf' | 'browser';
    };

/** `options` (a passkey's `create()` options) asking for the PRF output of
 *  the derivation's salt, with `phone` steering the browser to a phone over
 *  QR (WebAuthn `hints`, and a cross-platform authenticator for browsers
 *  without hints).
 *
 *  Where a PRF request would go to security keys alone
 *  (`prfCreateGoesToSecurityKeys`), the passkey on this computer asks for a
 *  platform authenticator, and the phone route leaves PRF out of `create()`:
 *  a phone's passkey gives its PRF output at `get()` regardless, and the
 *  first read is a `get()` wherever `create()` gave no output. */
export function withPrfRequest(
  options: CredentialCreationOptions,
  opts: { phone?: boolean; userAgent?: string } = {},
): CredentialCreationOptions {
  const publicKey = options.publicKey!;
  const userAgent = opts.userAgent ?? currentUserAgent();
  const securityKeysOnly = prfCreateGoesToSecurityKeys(userAgent);
  const askPrf = !(securityKeysOnly && opts.phone);
  const attachment: AuthenticatorAttachment | undefined = opts.phone
    ? 'cross-platform'
    : securityKeysOnly
      ? 'platform'
      : undefined;
  return {
    ...options,
    publicKey: {
      ...publicKey,
      ...(askPrf
        ? { extensions: { ...(publicKey.extensions ?? {}), ...prfEvalExtension(DERIVATION_V1.prfSalt) } }
        : {}),
      ...(opts.phone ? { hints: ['hybrid'] } : {}),
      ...(attachment
        ? { authenticatorSelection: { ...publicKey.authenticatorSelection, authenticatorAttachment: attachment } }
        : {}),
    } as PublicKeyCredentialCreationOptions,
  };
}

/** The PRF output `create()` returned (`prfResult(...).first`) that setup
 *  may take as rule 2's first read: only on a build with the fee account,
 *  whose F is derived from that read without another prompt. Elsewhere,
 *  mainnet included (#451), `null`, so the first read stays a `get()`. */
export function createReadFor(createPrf: Uint8Array | null, withFeeAccount: boolean): Uint8Array | null {
  return withFeeAccount ? createPrf : null;
}

/** Rule 2's first read: the PRF output `createPrf` that `create()` returned
 *  (`prfResult(...).first`), with no prompt; or, where it returned none,
 *  `read`, one `get()`. */
export function firstReadFrom(
  createPrf: Uint8Array | null,
  read: () => Promise<Uint8Array | null>,
): () => Promise<Uint8Array | null> {
  return () => (createPrf ? Promise.resolve(createPrf) : read());
}

/** Decide the account's signer once its passkey exists. `firstRead` gives
 *  the PRF output (normalised, `null` for none): `create()`'s, or one
 *  `get()` (`firstReadFrom`); it is not made where `userAgent` would send
 *  it to security keys alone. */
export async function planMainKey(deps: {
  verifier: PublishedVerifier | null;
  /** What `create()` reported (`prf.enabled`), `undefined` when it said
   *  nothing: some providers report PRF only at `get()`. */
  prfEnabledAtCreate: boolean | undefined;
  firstRead(): Promise<Uint8Array | null>;
  /** Defaults to this browser's. */
  userAgent?: string;
  /** Where the "Try anyway" choice is kept; defaults to this device's. */
  store?: Pick<Storage, 'getItem'> | null;
}): Promise<MainKeyPlan> {
  if (!deps.verifier) return { kind: 'passkey-only', reason: 'unavailable' };
  if (prfBlockedHere(deps.userAgent ?? currentUserAgent(), deps.store)) return { kind: 'passkey-only', reason: 'browser' };
  if (deps.prfEnabledAtCreate === false) return { kind: 'passkey-only', reason: 'no-prf' };
  const firstPrf = await deps.firstRead();
  if (!firstPrf) return { kind: 'passkey-only', reason: 'no-prf' };
  return { kind: 'hybrid', verifier: deps.verifier, firstPrf, key: deriveMainKey(firstPrf, DERIVATION_V1) };
}

/**
 * What setup offers when this passkey gave no post-quantum key before deploy:
 *
 * - `no-prf`: it has no PRF output. A phone over QR usually has one, so that
 *   comes first; "continue" is the passkey-only fallback.
 * - `phone-no-prf`: the phone's passkey had none either; passkey-only.
 * - `browser`: this browser would send the passkey prompt to security keys
 *   alone (`prfCreateGoesToSecurityKeys`), so none is opened and setup goes
 *   on passkey-only. The first screen says so before a passkey exists
 *   (`pqBrowserNoticeUpFront`); this is the fallback for a passkey made
 *   before that was known. It does not send the user to another browser:
 *   this setup's passkey and secret are in this one.
 * - `closed`: the prompt closed or failed before it said. Try again, or go
 *   on passkey-only (the key can be added later, nidohq/nido#409); there is
 *   no opt-out before a prompt has closed.
 *
 * `primary` and `secondary` are the two buttons' labels; absent, the button
 * is not offered.
 */
export type PqChoice = 'no-prf' | 'phone-no-prf' | 'closed' | 'browser';

export function pqChoiceCopy(choice: PqChoice): {
  title: string;
  body: string;
  note: string;
  primary?: string;
  secondary?: string;
} {
  switch (choice) {
    case 'closed':
      return {
        title: 'Add post-quantum protection',
        body: "The passkey prompt closed before your passkey made your Nido's post-quantum key. Try again to add it.",
        note: '',
        primary: PQ_TRY_AGAIN,
        secondary: PQ_CONTINUE_WITHOUT,
      };
    case 'no-prf':
      return {
        title: 'Add post-quantum protection with your phone?',
        body:
          "Your Nido can also be protected by a post-quantum key made from your passkey, but this passkey can't make one. " +
          'A phone usually can: Android with Google Password Manager, or an iPhone on iOS 18.4 or later.',
        note: 'With a phone, you scan a code each time you approve on this computer.',
        primary: 'Use my phone',
        secondary: PQ_CONTINUE_WITHOUT,
      };
    case 'browser':
      return {
        title: PQ_BROWSER_NOTICE.title,
        body:
          "Firefox-based browsers can't create post-quantum keys on this version of macOS, " +
          'so your Nido will be protected by your passkey alone.',
        note: '',
        secondary: 'Continue',
      };
    case 'phone-no-prf':
      return {
        title: 'Continue with your passkey',
        body: "That passkey can't make a post-quantum key either. Your Nido will be protected by your passkey alone.",
        note: '',
        secondary: 'Continue',
      };
  }
}

/** The two ways on after a post-quantum approval closed or failed. */
export const PQ_TRY_AGAIN = 'Try again';
export const PQ_CONTINUE_WITHOUT = 'Continue without it';
/** The first screen's notice in a browser that would send the post-quantum
 *  prompt to security keys alone, before any passkey is made: copy a link to
 *  open in Safari or Chrome (where setup starts afresh), or go on with a
 *  passkey-only account. */
export const PQ_BROWSER_NOTICE = {
  title: 'Post-quantum protection needs Safari or Chrome on this Mac.',
  body:
    "Firefox-based browsers can't create post-quantum keys on older versions of macOS. " +
    "Open this page in Safari or Chrome, or try here if you're on macOS 26.4 or later.",
  copy: 'Copy link',
  tryAnyway: 'Try anyway',
  continueWithout: PQ_CONTINUE_WITHOUT,
} as const;

/** Whether the first screen shows `PQ_BROWSER_NOTICE`: this network makes
 *  hybrid accounts, and this browser can't make the key. */
export function pqBrowserNoticeUpFront(
  verifier: PublishedVerifier | null,
  userAgent = currentUserAgent(),
  store?: Pick<Storage, 'getItem'> | null,
): boolean {
  return verifier !== null && prfBlockedHere(userAgent, store);
}

/** Whether setup expects this passkey's account to be hybrid, as far as is
 *  known before its PRF output is read: the network makes hybrid accounts,
 *  this browser can make the key, the user did not go on without it, and
 *  `create()` did not say the passkey has no PRF. Setup offers recovery only
 *  when it does not: recovery does not take hybrid accounts yet. */
export function expectsHybrid(args: {
  verifier: PublishedVerifier | null;
  prfEnabledAtCreate: boolean | undefined;
  declined: boolean;
  userAgent?: string;
}): boolean {
  return (
    args.verifier !== null &&
    !args.declined &&
    args.prfEnabledAtCreate !== false &&
    !prfBlockedHere(args.userAgent ?? currentUserAgent())
  );
}

/** The account's first document: the factory's passkey admin, in the shape
 *  the account's constructor installed (`adminScope`: any-contract from
 *  Perch account interface 5 on), with the derived key beside it,
 *  `all[admin, pq]`. Deterministic, so a resumed setup recognises it by
 *  hash. */
export function hybridFirstDoc(args: {
  network: string;
  webauthnVerifier: string;
  passkeyHex: string;
  adminScope: AdminScope;
  verifier: PublishedVerifier;
  commitment: Uint8Array;
}): PolicyDoc {
  return withMainPqKey(
    adminBaseline(
      { verifier: args.webauthnVerifier, publicKeyHex: args.passkeyHex, scope: args.adminScope },
      args.network,
    ),
    PASSKEY_ID,
    args.verifier,
    args.commitment,
  );
}

/** What `enrolMainKey` asks of the wallet's apply path: apply `doc` to the
 *  passkey-only account at revision 0, asking the passkey prompt for the
 *  PRF output too and handing it to `prf.use` before submitting. */
export type ApplyFirstDoc = (
  doc: PolicyDoc,
  prf: { salt: Uint8Array; use(output: Uint8Array | null): void },
) => Promise<{ hash: string }>;

/**
 * Put the planned key on the account. The record pinning how the key is
 * derived is saved before anything is sent, so a document that lands is
 * never one this device forgot. An attempt that sent nothing (the prompt was
 * cancelled, or the second read refused the key) leaves the record as it
 * found it: none, or the one an earlier attempt kept.
 *
 * A record already here is an earlier attempt's whose submit may have landed
 * (the relayer timed out, the page was reloaded). `landed` reads the account
 * for it: when its first document is the account's, the key is enrolled and
 * nothing is asked or sent again.
 *
 * Throws `NoPrf` or `PrfMismatch` when the second read does not give the
 * first read's output: nothing was submitted and the account stays
 * passkey-only.
 */
export async function enrolMainKey(args: {
  account: string;
  network: string;
  webauthnVerifier: string;
  passkeyHex: string;
  /** The shape of the account's live admin rule (`fetchAdminScope`). */
  adminScope: AdminScope;
  plan: Extract<MainKeyPlan, { kind: 'hybrid' }>;
  /** Whether the account holds exactly the first document `record`
   *  describes (`verifyHybridSetup`). */
  landed(record: MainKeyRecord): Promise<boolean>;
  apply: ApplyFirstDoc;
  store?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
}): Promise<void> {
  const store = args.store ?? localStorage;
  const earlier = loadMainKeyRecord(args.account, store);
  if (earlier && (await args.landed(earlier))) return;
  const doc = hybridFirstDoc({
    network: args.network,
    webauthnVerifier: args.webauthnVerifier,
    passkeyHex: args.passkeyHex,
    adminScope: args.adminScope,
    verifier: args.plan.verifier,
    commitment: args.plan.key.commitment,
  });
  saveMainKeyRecord(args.account, mainKeyRecord(DERIVATION_V1, args.plan.key, args.plan.verifier), store);
  let confirmed = false;
  try {
    await args.apply(doc, {
      salt: DERIVATION_V1.prfSalt,
      use(output) {
        confirmSecondRead(args.plan.firstPrf, output);
        confirmed = true;
      },
    });
  } catch (err) {
    // Before the second read passed, this attempt sent nothing.
    if (!confirmed) {
      if (earlier) saveMainKeyRecord(args.account, earlier, store);
      else forgetMainKeyRecord(args.account, store);
    }
    throw err;
  }
}

/**
 * Pure: whether `configuration` is exactly the account `enrolMainKey` leaves
 * for `record`: the deployment's account code and infra, revision 1, the
 * first document's hash, and no recovery or freeze. `null` when it is, else
 * the first way it differs (as `perch.checkNewAccount` names them). The
 * first document's admin shape is read off the account's `admin` rule
 * (`installedAdminScope`); the hash check then binds the whole document.
 */
export function checkHybridSetup(
  expect: {
    account: string;
    adminKey: Uint8Array;
    network: string;
    deployment: Pick<perch.PerchDeployment, 'accountWasmHash' | 'webauthnVerifier' | 'docCompiler' | 'interpreter' | 'spendingLimit'>;
    record: Pick<MainKeyRecord, 'commitment' | 'verifier' | 'verifierName'>;
  },
  code: perch.AccountCode,
  configuration: perch.AccountConfiguration,
): perch.NewAccountProblem | null {
  const { deployment } = expect;
  if (code.wasmHash !== deployment.accountWasmHash) return 'code';
  const c = configuration;
  if (
    c.infra.docCompiler !== deployment.docCompiler ||
    c.infra.interpreter !== deployment.interpreter ||
    c.infra.spendingLimit !== deployment.spendingLimit
  ) {
    return 'infra';
  }
  const admin = c.rules.find((r) => !r.recovery && r.name === 'admin');
  const adminScope = admin && installedAdminScope(admin.contract, expect.account);
  if (!adminScope) return 'rules';
  const doc = hybridFirstDoc({
    network: expect.network,
    webauthnVerifier: deployment.webauthnVerifier,
    passkeyHex: bytesToHex(expect.adminKey),
    adminScope,
    verifier: { verifier: expect.record.verifier, verifierName: expect.record.verifierName },
    commitment: hexToBytes32(expect.record.commitment),
  });
  if (
    c.revision !== 1n ||
    c.docHash === null ||
    bytesToHex(c.docHash) !== docHash(doc) ||
    c.recoveryController !== null ||
    c.recoveryRule !== null ||
    c.gate !== null ||
    c.recoveryGeneration !== 0n
  ) {
    return 'configured';
  }
  return null;
}

/**
 * Pure: the record `checkHybridSetup` needs, read from the account itself
 * for a reader without this device's record (the apex taking a hand-off,
 * the account list promoting a finished setup): the ML-DSA signer the
 * admin rule names under the deployment's verifier. `null` when there is
 * none. It proves nothing alone; `checkHybridSetup` then requires the
 * account to hold exactly the first document that record describes, which
 * only the passkey could have applied.
 */
export function hybridRecordOnChain(
  configuration: perch.AccountConfiguration,
  deployment: Pick<perch.PerchDeployment, 'mldsaVerifier' | 'mldsaVerifierName'>,
): Pick<MainKeyRecord, 'commitment' | 'verifier' | 'verifierName'> | null {
  const { mldsaVerifier, mldsaVerifierName } = deployment;
  if (!mldsaVerifier || !mldsaVerifierName || configuration.rules.length !== 1) return null;
  const pq = configuration.rules[0]!.signers.filter((s) => s.kind === 'external' && s.verifier === mldsaVerifier);
  if (pq.length !== 1 || pq[0]!.kind !== 'external' || pq[0]!.key.length !== 32) return null;
  return { commitment: bytesToHex(pq[0]!.key), verifier: mldsaVerifier, verifierName: mldsaVerifierName };
}

function hexToBytes32(hex: string): Uint8Array {
  if (!/^[0-9a-f]{64}$/.test(hex)) throw new Error('a key commitment is 32 bytes of hex');
  return Uint8Array.from(hex.match(/../g)!.map((b) => parseInt(b, 16)));
}
