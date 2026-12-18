import { describe, expect, it, vi } from 'vitest';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js';
import { docHash, perch, type AdminScope } from '@nidohq/passkey-sdk';
import { adminBaseline } from '../policy/docDraft';
import { DERIVATION_V1, deriveMainKey, loadMainKeyRecord, NoPrf, PrfMismatch } from '../pqKey/derive';
import { withMainPqKey } from '../pqKey/hybrid';
import {
  checkHybridSetup,
  enrolMainKey,
  createReadFor,
  firstReadFrom,
  hybridFirstDoc,
  planMainKey,
  pqChoiceCopy,
  prfCreateGoesToSecurityKeys,
  PQ_CONTINUE_WITHOUT,
  PQ_BROWSER_NOTICE,
  pqBrowserNoticeUpFront,
  expectsHybrid,
  PQ_TRY_AGAIN,
  withPrfRequest,
  type MainKeyPlan,
} from './hybridSetup';

const NETWORK = perch.TESTNET.network;
const ACCOUNT = 'CBMBRGUZEDMOKBU7SWEHQPXQCWCC5C3NCG4HK7RDHP74YWVUPTLEYXNF';
const PASSKEY = '04' + 'ab'.repeat(64);
const VERIFIER = { verifier: perch.TESTNET.mldsaVerifier!, verifierName: perch.TESTNET.mldsaVerifierName! };
const prf = Uint8Array.from({ length: 32 }, (_, i) => (i * 31) & 0xff);
const otherPrf = prf.map((b) => b ^ 0x80);

function memoryStore(): Storage {
  const m = new Map<string, string>();
  return {
    getItem: (k) => m.get(k) ?? null,
    setItem: (k, v) => void m.set(k, v),
    removeItem: (k) => void m.delete(k),
    clear: () => m.clear(),
    key: (i) => [...m.keys()][i] ?? null,
    get length() {
      return m.size;
    },
  };
}

const createOptions = (): CredentialCreationOptions => ({
  publicKey: {
    challenge: new Uint8Array(32),
    rp: { name: 'Nido', id: 'example' },
    user: { id: new Uint8Array(16), name: 'n', displayName: 'n' },
    pubKeyCredParams: [{ alg: -7, type: 'public-key' }],
    authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
  },
});

describe('rule 1: create() asks for PRF with eval', () => {
  it('evaluates the v1 salt, keeping user verification required', () => {
    const o = withPrfRequest(createOptions()).publicKey as PublicKeyCredentialCreationOptions & { hints?: string[] };
    const first = (o.extensions as { prf: { eval: { first: ArrayBuffer } } }).prf.eval.first;
    expect(bytesToHex(new Uint8Array(first))).toBe(bytesToHex(DERIVATION_V1.prfSalt));
    expect(o.authenticatorSelection?.userVerification).toBe('required');
    expect(o.hints).toBeUndefined();
  });

  it('steers the phone route to a phone over QR', () => {
    const o = withPrfRequest(createOptions(), { phone: true }).publicKey as PublicKeyCredentialCreationOptions & {
      hints?: string[];
    };
    expect(o.hints).toEqual(['hybrid']);
    expect(o.authenticatorSelection).toMatchObject({ authenticatorAttachment: 'cross-platform', userVerification: 'required' });
  });
});

describe('create() in a browser that sends PRF requests to security keys', () => {
  const UA = {
    firefoxMac: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:146.0) Gecko/20100101 Firefox/146.0',
    zenMac: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:145.0) Gecko/20100101 Firefox/145.0 Zen/1.24.3b',
    safariMac:
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Safari/605.1.15',
    chromeMac:
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36',
    firefoxWindows: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:146.0) Gecko/20100101 Firefox/146.0',
    firefoxIos:
      'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) FxiOS/146.0 Mobile/15E148 Safari/605.1.15',
  };
  type Opts = PublicKeyCredentialCreationOptions & { hints?: string[] };
  const opts = (ua: string, phone = false) => withPrfRequest(createOptions(), { phone, userAgent: ua }).publicKey as Opts;
  const asksPrf = (o: Opts) => (o.extensions as { prf?: unknown } | undefined)?.prf !== undefined;

  it('is Firefox and Firefox-based browsers on a Mac only', () => {
    expect(prfCreateGoesToSecurityKeys(UA.firefoxMac)).toBe(true);
    expect(prfCreateGoesToSecurityKeys(UA.zenMac)).toBe(true);
    for (const ua of [UA.safariMac, UA.chromeMac, UA.firefoxWindows, UA.firefoxIos]) {
      expect(prfCreateGoesToSecurityKeys(ua)).toBe(false);
    }
  });

  it("asks for this computer's passkey, still with PRF", () => {
    for (const ua of [UA.firefoxMac, UA.zenMac]) {
      const o = opts(ua);
      expect(o.authenticatorSelection).toMatchObject({
        authenticatorAttachment: 'platform',
        residentKey: 'required',
        userVerification: 'required',
      });
      expect(asksPrf(o)).toBe(true);
    }
  });

  it('leaves PRF out of the phone route, which still asks for a phone', () => {
    const o = opts(UA.firefoxMac, true);
    expect(asksPrf(o)).toBe(false);
    expect(o.hints).toEqual(['hybrid']);
    expect(o.authenticatorSelection).toMatchObject({ authenticatorAttachment: 'cross-platform', userVerification: 'required' });
  });

  it('changes nothing in Safari, Chromium, or Firefox elsewhere', () => {
    for (const ua of [UA.safariMac, UA.chromeMac, UA.firefoxWindows]) {
      expect(opts(ua).authenticatorSelection?.authenticatorAttachment).toBeUndefined();
      expect(asksPrf(opts(ua))).toBe(true);
      expect(asksPrf(opts(ua, true))).toBe(true);
    }
  });
});

const FIREFOX_MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:145.0) Gecko/20100101 Firefox/145.0 Zen/1.24.3b';
const SAFARI_MAC =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Safari/605.1.15';

describe('planMainKey', () => {
  it('opens no prompt in a browser that would send it to security keys alone', async () => {
    const firstRead = vi.fn(async () => prf);
    expect(await planMainKey({ verifier: VERIFIER, prfEnabledAtCreate: true, firstRead, userAgent: FIREFOX_MAC })).toEqual({
      kind: 'passkey-only',
      reason: 'browser',
    });
    expect(firstRead).not.toHaveBeenCalled();
  });

  it('reads the PRF output in Firefox on a Mac after "Try anyway", and not after a failed try', async () => {
    const tried = { getItem: () => 'on' };
    const firstRead = vi.fn(async () => prf);
    const plan = await planMainKey({ verifier: VERIFIER, prfEnabledAtCreate: true, firstRead, userAgent: FIREFOX_MAC, store: tried });
    expect(plan.kind).toBe('hybrid');
    expect(firstRead).toHaveBeenCalledOnce();

    const failed = { getItem: () => 'failed' };
    const again = vi.fn(async () => prf);
    expect(
      await planMainKey({ verifier: VERIFIER, prfEnabledAtCreate: true, firstRead: again, userAgent: FIREFOX_MAC, store: failed }),
    ).toEqual({ kind: 'passkey-only', reason: 'browser' });
    expect(again).not.toHaveBeenCalled();
  });

  it('reads as before in Safari on a Mac', async () => {
    const firstRead = vi.fn(async () => prf);
    const plan = await planMainKey({ verifier: VERIFIER, prfEnabledAtCreate: true, firstRead, userAgent: SAFARI_MAC });
    expect(plan.kind).toBe('hybrid');
    expect(firstRead).toHaveBeenCalledOnce();
  });

  it("takes create()'s PRF output as the first read, with no prompt", async () => {
    const get = vi.fn(async () => otherPrf);
    const plan = await planMainKey({ verifier: VERIFIER, prfEnabledAtCreate: true, firstRead: firstReadFrom(prf, get) });
    expect(get).not.toHaveBeenCalled();
    expect(plan.kind).toBe('hybrid');
    const hybrid = plan as Extract<MainKeyPlan, { kind: 'hybrid' }>;
    expect(bytesToHex(hybrid.firstPrf)).toBe(bytesToHex(prf));
    expect(bytesToHex(hybrid.key.commitment)).toBe(bytesToHex(deriveMainKey(prf, DERIVATION_V1).commitment));
  });

  it("reads with a get() on a build without the fee account, whatever create() returned", async () => {
    const get = vi.fn(async () => otherPrf);
    const plan = await planMainKey({
      verifier: VERIFIER,
      prfEnabledAtCreate: true,
      firstRead: firstReadFrom(createReadFor(prf, false), get),
    });
    expect(get).toHaveBeenCalledOnce();
    expect(bytesToHex((plan as Extract<MainKeyPlan, { kind: 'hybrid' }>).firstPrf)).toBe(bytesToHex(otherPrf));
  });

  it("takes create()'s output on a build with the fee account", async () => {
    const get = vi.fn(async () => otherPrf);
    const plan = await planMainKey({
      verifier: VERIFIER,
      prfEnabledAtCreate: true,
      firstRead: firstReadFrom(createReadFor(prf, true), get),
    });
    expect(get).not.toHaveBeenCalled();
    expect(bytesToHex((plan as Extract<MainKeyPlan, { kind: 'hybrid' }>).firstPrf)).toBe(bytesToHex(prf));
  });

  it('reads with a get() where create() returned no PRF output', async () => {
    const get = vi.fn(async () => prf);
    const plan = await planMainKey({ verifier: VERIFIER, prfEnabledAtCreate: true, firstRead: firstReadFrom(null, get) });
    expect(get).toHaveBeenCalledOnce();
    expect(bytesToHex((plan as Extract<MainKeyPlan, { kind: 'hybrid' }>).firstPrf)).toBe(bytesToHex(prf));
  });

  it("lands a key from create()'s output only when the get() approving the first document gives it again", async () => {
    const plan = (await planMainKey({
      verifier: VERIFIER,
      prfEnabledAtCreate: true,
      firstRead: firstReadFrom(prf, async () => {
        throw new Error('no get() expected');
      }),
    })) as Extract<MainKeyPlan, { kind: 'hybrid' }>;
    const enrol = (second: Uint8Array | null, store: Storage) => {
      const submitted: string[] = [];
      const apply = (async (doc: Parameters<Parameters<typeof enrolMainKey>[0]['apply']>[0], prfReq: Parameters<Parameters<typeof enrolMainKey>[0]['apply']>[1]) => {
        prfReq.use(second);
        submitted.push(docHash(doc));
        return { hash: 'tx' };
      }) as Parameters<typeof enrolMainKey>[0]['apply'];
      const run = enrolMainKey({
        account: ACCOUNT,
        network: NETWORK,
        webauthnVerifier: perch.TESTNET.webauthnVerifier,
        passkeyHex: PASSKEY,
        adminScope: 'any-contract',
        plan,
        landed: async () => false,
        apply,
        store,
      });
      return { run, submitted };
    };
    const mismatch = enrol(otherPrf, memoryStore());
    await expect(mismatch.run).rejects.toThrow(PrfMismatch);
    expect(mismatch.submitted).toEqual([]);
    const none = enrol(null, memoryStore());
    await expect(none.run).rejects.toThrow(NoPrf);
    expect(none.submitted).toEqual([]);
    const match = enrol(Uint8Array.from(prf), memoryStore());
    await match.run;
    expect(match.submitted).toHaveLength(1);
  });

  it('still reads when create() said nothing about PRF (some providers report it only at get())', async () => {
    const plan = await planMainKey({ verifier: VERIFIER, prfEnabledAtCreate: undefined, firstRead: async () => prf });
    expect(plan.kind).toBe('hybrid');
  });

  it('falls back to passkey-only, without a prompt, where the network has no ML-DSA verifier', async () => {
    const firstRead = vi.fn(async () => prf);
    expect(await planMainKey({ verifier: null, prfEnabledAtCreate: true, firstRead })).toEqual({
      kind: 'passkey-only',
      reason: 'unavailable',
    });
    expect(firstRead).not.toHaveBeenCalled();
  });

  it('falls back to passkey-only when the passkey has no PRF', async () => {
    const firstRead = vi.fn(async () => null);
    expect(await planMainKey({ verifier: VERIFIER, prfEnabledAtCreate: false, firstRead })).toEqual({
      kind: 'passkey-only',
      reason: 'no-prf',
    });
    expect(firstRead).not.toHaveBeenCalled();
    expect(await planMainKey({ verifier: VERIFIER, prfEnabledAtCreate: true, firstRead })).toEqual({
      kind: 'passkey-only',
      reason: 'no-prf',
    });
  });
});

describe('enrolMainKey: the first document, approved by the second read', () => {
  const plan: Extract<MainKeyPlan, { kind: 'hybrid' }> = {
    kind: 'hybrid',
    verifier: VERIFIER,
    firstPrf: prf,
    key: deriveMainKey(prf, DERIVATION_V1),
  };
  const args = (
    apply: Parameters<typeof enrolMainKey>[0]['apply'],
    store = memoryStore(),
    landed: Parameters<typeof enrolMainKey>[0]['landed'] = async () => false,
  ) => ({
    account: ACCOUNT,
    network: NETWORK,
    webauthnVerifier: perch.TESTNET.webauthnVerifier,
    passkeyHex: PASSKEY,
    adminScope: 'any-contract' as AdminScope,
    plan,
    landed,
    apply,
    store,
  });
  /** An apply path that passes the second read, then loses its submit. */
  const applyThenTimeOut: Parameters<typeof enrolMainKey>[0]['apply'] = async (_doc, prfReq) => {
    prfReq.use(Uint8Array.from(prf));
    throw new Error('relayer timed out');
  };
  /** An apply path whose passkey prompt returns `second` as its PRF output,
   *  and which submits only after `prf.use` accepts it. */
  const applyWith = (second: Uint8Array | null) => {
    const submitted: string[] = [];
    const apply = vi.fn(async (doc, prfReq) => {
      expect(bytesToHex(prfReq.salt)).toBe(bytesToHex(DERIVATION_V1.prfSalt));
      prfReq.use(second);
      submitted.push(docHash(doc));
      return { hash: 'tx' };
    }) as Parameters<typeof enrolMainKey>[0]['apply'];
    return { apply, submitted };
  };

  it('submits all[admin, pq] over the factory baseline when the second read matches', async () => {
    const store = memoryStore();
    const { apply, submitted } = applyWith(Uint8Array.from(prf));
    await enrolMainKey(args(apply, store));
    const expected = withMainPqKey(
      adminBaseline({ verifier: perch.TESTNET.webauthnVerifier, publicKeyHex: PASSKEY, scope: 'any-contract' }, NETWORK),
      'admin',
      VERIFIER,
      plan.key.commitment,
    );
    expect(submitted).toEqual([docHash(expected)]);
    const record = loadMainKeyRecord(ACCOUNT, store)!;
    expect(record.commitment).toBe(bytesToHex(plan.key.commitment));
    expect(record.info).toBe('nido/mldsa/main/v1');
  });

  it('keeps a self-admin baseline on an account built before the any-contract admin rule', async () => {
    const { apply, submitted } = applyWith(Uint8Array.from(prf));
    await enrolMainKey({ ...args(apply), adminScope: 'self-admin' });
    const expected = withMainPqKey(
      adminBaseline({ verifier: perch.TESTNET.webauthnVerifier, publicKeyHex: PASSKEY, scope: 'self-admin' }, NETWORK),
      'admin',
      VERIFIER,
      plan.key.commitment,
    );
    expect(submitted).toEqual([docHash(expected)]);
  });

  it('refuses a different second read: nothing submitted, nothing kept', async () => {
    const store = memoryStore();
    const { apply, submitted } = applyWith(otherPrf);
    await expect(enrolMainKey(args(apply, store))).rejects.toThrow(PrfMismatch);
    expect(submitted).toEqual([]);
    expect(loadMainKeyRecord(ACCOUNT, store)).toBeNull();
  });

  it('refuses a second read with no PRF output (create-only PRF): nothing submitted', async () => {
    const store = memoryStore();
    const { apply, submitted } = applyWith(null);
    await expect(enrolMainKey(args(apply, store))).rejects.toThrow(NoPrf);
    expect(submitted).toEqual([]);
    expect(loadMainKeyRecord(ACCOUNT, store)).toBeNull();
  });

  it('forgets the record when the prompt closed before anything was sent', async () => {
    const store = memoryStore();
    const closed = Object.assign(new Error('The operation either timed out or was not allowed.'), { name: 'NotAllowedError' });
    await expect(
      enrolMainKey(
        args(async () => {
          throw closed;
        }, store),
      ),
    ).rejects.toBe(closed);
    expect(loadMainKeyRecord(ACCOUNT, store)).toBeNull();
  });

  it('keeps the record when the submit failed after the check: the document may still land', async () => {
    const store = memoryStore();
    await expect(enrolMainKey(args(applyThenTimeOut, store))).rejects.toThrow(/relayer timed out/);
    expect(loadMainKeyRecord(ACCOUNT, store)?.commitment).toBe(bytesToHex(plan.key.commitment));
  });

  it('a retry after the lost submit landed enrols nothing again: no prompt, the record kept', async () => {
    const store = memoryStore();
    await expect(enrolMainKey(args(applyThenTimeOut, store))).rejects.toThrow(/relayer timed out/);
    const kept = loadMainKeyRecord(ACCOUNT, store);
    const landed = vi.fn(async () => true);
    const { apply } = applyWith(Uint8Array.from(prf));
    await expect(enrolMainKey(args(apply, store, landed))).resolves.toBeUndefined();
    expect(landed).toHaveBeenCalledWith(kept);
    expect(apply).not.toHaveBeenCalled();
    expect(loadMainKeyRecord(ACCOUNT, store)).toEqual(kept);
  });

  it('a retry that sends nothing keeps the record of the earlier submit, which may still land', async () => {
    const store = memoryStore();
    await expect(enrolMainKey(args(applyThenTimeOut, store))).rejects.toThrow(/relayer timed out/);
    const kept = loadMainKeyRecord(ACCOUNT, store);
    const stale = new Error('Your Nido changed after this page read it.');
    await expect(
      enrolMainKey(
        args(async () => {
          throw stale;
        }, store),
      ),
    ).rejects.toBe(stale);
    expect(loadMainKeyRecord(ACCOUNT, store)).toEqual(kept);
    const { apply } = applyWith(otherPrf);
    await expect(enrolMainKey(args(apply, store))).rejects.toThrow(PrfMismatch);
    expect(loadMainKeyRecord(ACCOUNT, store)).toEqual(kept);
  });

  it('does not read the account on a first attempt: there is no earlier submit to have landed', async () => {
    const landed = vi.fn(async () => true);
    const { apply, submitted } = applyWith(Uint8Array.from(prf));
    await enrolMainKey(args(apply, memoryStore(), landed));
    expect(landed).not.toHaveBeenCalled();
    expect(submitted).toHaveLength(1);
  });
});

describe('checkHybridSetup: resuming after the first document landed', () => {
  const key = deriveMainKey(prf, DERIVATION_V1);
  const record = { commitment: bytesToHex(key.commitment), ...VERIFIER };
  const firstDoc = (adminScope: AdminScope) =>
    hybridFirstDoc({
      network: NETWORK,
      webauthnVerifier: perch.TESTNET.webauthnVerifier,
      passkeyHex: PASSKEY,
      adminScope,
      verifier: VERIFIER,
      commitment: key.commitment,
    });
  const doc = firstDoc('any-contract');
  const expect_ = { account: ACCOUNT, adminKey: hexToBytes(PASSKEY), network: NETWORK, deployment: perch.TESTNET, record };
  const code = { wasmHash: perch.TESTNET.accountWasmHash };
  // The account's `admin` rule as `configuration()` reports it: scoped to
  // no one contract (the any-contract rule kept at id 0) unless given.
  const adminRule = (contract: string | null) => ({
    id: 0,
    recovery: false,
    name: 'admin',
    contract,
    validUntil: null,
    signers: [],
    policies: [],
  });
  const config = (over: Partial<perch.AccountConfiguration> = {}): perch.AccountConfiguration => ({
    revision: 1n,
    docHash: hexToBytes(docHash(doc)),
    rules: [adminRule(null)],
    recoveryController: null,
    recoveryRule: null,
    gate: null,
    recoveryGeneration: 0n,
    infra: {
      docCompiler: perch.TESTNET.docCompiler,
      interpreter: perch.TESTNET.interpreter,
      spendingLimit: perch.TESTNET.spendingLimit,
    },
    ...over,
  });

  it("accepts exactly this device's first document", () => {
    expect(checkHybridSetup(expect_, code, config())).toBeNull();
  });

  it('reads the first document’s admin shape off the account’s admin rule', () => {
    // An account built before the any-contract admin rule: its first
    // document kept a self-admin `admin`.
    const selfAdmin = config({ docHash: hexToBytes(docHash(firstDoc('self-admin'))), rules: [adminRule(ACCOUNT)] });
    expect(checkHybridSetup(expect_, code, selfAdmin)).toBeNull();
    // A hash of the other shape's document is not this device's.
    expect(checkHybridSetup(expect_, code, config({ rules: [adminRule(ACCOUNT)] }))).toBe('configured');
    // No admin rule at all.
    expect(checkHybridSetup(expect_, code, config({ rules: [adminRule('COTHER')] }))).toBe('rules');
  });

  it('refuses any other state of the account', () => {
    expect(checkHybridSetup(expect_, { wasmHash: 'ff'.repeat(32) }, config())).toBe('code');
    expect(checkHybridSetup(expect_, code, config({ revision: 2n }))).toBe('configured');
    expect(checkHybridSetup(expect_, code, config({ docHash: new Uint8Array(32) }))).toBe('configured');
    expect(checkHybridSetup(expect_, code, config({ recoveryController: 'C' }))).toBe('configured');
    expect(
      checkHybridSetup(
        { ...expect_, record: { ...record, commitment: 'ab'.repeat(32) } },
        code,
        config(),
      ),
    ).toBe('configured');
    expect(
      checkHybridSetup(expect_, code, config({ infra: { ...config().infra, interpreter: 'COTHER' } })),
    ).toBe('infra');
  });
});

describe('what setup offers before deploy when no post-quantum key came back', () => {
  it('a closed or failed prompt offers "Try again" and "Continue without it"', () => {
    const copy = pqChoiceCopy('closed');
    expect(copy.primary).toBe(PQ_TRY_AGAIN);
    expect(copy.secondary).toBe(PQ_CONTINUE_WITHOUT);
    expect([PQ_TRY_AGAIN, PQ_CONTINUE_WITHOUT]).toEqual(['Try again', 'Continue without it']);
  });

  it('a passkey without PRF is offered a phone first, then the passkey-only fallback', () => {
    expect(pqChoiceCopy('no-prf')).toMatchObject({ primary: 'Use my phone', secondary: 'Continue without it' });
    expect(pqChoiceCopy('no-prf').body).toMatch(/iOS 18\.4/);
  });

  it('a passkey made in a browser that can only offer security keys goes on passkey-only, not to another browser', () => {
    const copy = pqChoiceCopy('browser');
    expect(copy.title).toBe(PQ_BROWSER_NOTICE.title);
    expect(copy.body).toMatch(/passkey alone/);
    expect(`${copy.body} ${copy.note}`).not.toMatch(/Open this page/);
    expect(copy.primary).toBeUndefined();
    expect(copy.secondary).toBe('Continue');
  });

  it("after the phone's passkey had no PRF either, only going on passkey-only", () => {
    const copy = pqChoiceCopy('phone-no-prf');
    expect(copy.primary).toBeUndefined();
    expect(copy.secondary).toBe('Continue');
    expect(copy.body).toMatch(/passkey alone/);
  });
});

describe('the first screen, in a browser that can only offer security keys', () => {
  it('shows the notice before any passkey exists, where the network makes hybrid accounts', () => {
    expect(pqBrowserNoticeUpFront(VERIFIER, FIREFOX_MAC)).toBe(true);
    expect(pqBrowserNoticeUpFront(VERIFIER, FIREFOX_MAC, { getItem: () => 'on' })).toBe(false);
    expect(pqBrowserNoticeUpFront(VERIFIER, FIREFOX_MAC, { getItem: () => 'failed' })).toBe(true);
    expect(pqBrowserNoticeUpFront(null, FIREFOX_MAC)).toBe(false);
    expect(pqBrowserNoticeUpFront(VERIFIER, SAFARI_MAC)).toBe(false);
  });

  it("says why, and offers 'Copy link', 'Try anyway' and 'Continue without it'", () => {
    expect(PQ_BROWSER_NOTICE).toEqual({
      title: 'Post-quantum protection needs Safari or Chrome on this Mac.',
      body:
        "Firefox-based browsers can't create post-quantum keys on older versions of macOS. " +
        "Open this page in Safari or Chrome, or try here if you're on macOS 26.4 or later.",
      copy: 'Copy link',
      tryAnyway: 'Try anyway',
      continueWithout: 'Continue without it',
    });
  });
});

describe("'Set up recovery right after' is offered only where the account won't be hybrid", () => {
  const base = { verifier: VERIFIER, prfEnabledAtCreate: true as boolean | undefined, declined: false, userAgent: SAFARI_MAC };

  it('is hidden for an account expected to be hybrid, including when create() said nothing about PRF', () => {
    expect(expectsHybrid(base)).toBe(true);
    expect(expectsHybrid({ ...base, prfEnabledAtCreate: undefined })).toBe(true);
  });

  it('is offered for a passkey-only account', () => {
    expect(expectsHybrid({ ...base, verifier: null })).toBe(false);
    expect(expectsHybrid({ ...base, prfEnabledAtCreate: false })).toBe(false);
    expect(expectsHybrid({ ...base, declined: true })).toBe(false);
    expect(expectsHybrid({ ...base, userAgent: FIREFOX_MAC })).toBe(false);
  });
});
