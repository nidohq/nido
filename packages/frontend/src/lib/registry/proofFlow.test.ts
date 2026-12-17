// @vitest-environment node
// Ownership proofs end to end through the real registry core: the apex issues
// a challenge, the account's sign page builds and signs its entry
// (ownershipProof.ts), and `prove` checks it with the verifier port
// (proofVerifier.ts) against a fake chain holding the account's rule set in
// the Perch 0.6.0 layout, pinned to a live testnet account's entry below.
import { describe, expect, it } from "vitest";
import { Address, Networks, StrKey, xdr } from "@stellar/stellar-sdk";
import { p256 } from "@noble/curves/nist.js";
import { sha256 } from "@noble/hashes/sha2.js";
import type { LedgerSnapshot } from "@nidohq/registry/types";
import type { PasskeySignature } from "@nidohq/passkey-sdk";
import { testRegistry } from "../../test/registryCore";
import { armableVerifier } from "./ports";
import { MESSAGE_SIGNING_DOMAIN } from "../messageSigning";
import {
  buildProofEntry,
  bytesToHex,
  parseProofReturn,
  proofChallenge,
  proofPreimage,
  proofReturnFragment,
} from "./ownershipProof";
import { finishProof, startProof, takeProofBack } from "./proofFlow";
import { ProofVerifier, ruleSetLedgerKey, accountAdminRules } from "./proofVerifier";
import live from "./testdata/perch-0.6.0-account.testnet.json";

const NETWORK = Networks.TESTNET;
const ACCOUNT = StrKey.encodeContract(Buffer.alloc(32, 0x31));
const OTHER = StrKey.encodeContract(Buffer.alloc(32, 0x32));
const VERIFIER = StrKey.encodeContract(Buffer.alloc(32, 0x77));
const LATEST = 5_000;

class MemoryStore {
  values = new Map<string, string>();
  getItem(k: string) {
    return this.values.get(k) ?? null;
  }
  setItem(k: string, v: string) {
    this.values.set(k, v);
  }
}

const page = (account: string) => {
  const host = `${account.toLowerCase()}.test.nido.fyi`;
  return { origin: `https://${host}`, rpId: host };
};

function passkey() {
  const secret = p256.utils.randomSecretKey();
  return { secret, publicKey: p256.getPublicKey(secret, false) };
}

/** A WebAuthn assertion over `challenge` on `at`, as a real authenticator
 *  makes one. */
function assertion(
  secret: Uint8Array,
  challenge: Uint8Array,
  at: { origin: string; rpId: string },
  flags = 0x05,
): PasskeySignature {
  const b64u = Buffer.from(challenge).toString("base64url");
  const clientDataJson = new TextEncoder().encode(
    JSON.stringify({ type: "webauthn.get", challenge: b64u, origin: at.origin, crossOrigin: false }),
  );
  const authenticatorData = new Uint8Array(37);
  authenticatorData.set(sha256(new TextEncoder().encode(at.rpId)), 0);
  authenticatorData[32] = flags;
  const message = new Uint8Array(37 + 32);
  message.set(authenticatorData, 0);
  message.set(sha256(clientDataJson), 37);
  const signature = p256.sign(sha256(message), secret, { prehash: false, lowS: true, format: "compact" });
  return { authenticatorData, clientDataJson, signature };
}

function contractData(account: string, key: xdr.ScVal, val: xdr.ScVal): xdr.LedgerEntry {
  return new xdr.LedgerEntry({
    lastModifiedLedgerSeq: 1,
    data: xdr.LedgerEntryData.contractData(
      new xdr.ContractDataEntry({
        ext: xdr.ExtensionPoint.v0(),
        contract: Address.fromString(account).toScAddress(),
        key,
        durability: xdr.ContractDataDurability.persistent,
        val,
      }),
    ),
    ext: xdr.LedgerEntryExt.v0(),
  });
}

const sym = (s: string) => xdr.ScVal.scvSymbol(s);
const vec = (v: xdr.ScVal[]) => xdr.ScVal.scvVec(v);
const u32 = (n: number) => xdr.ScVal.scvU32(n);

interface RuleOpts {
  id?: number;
  name?: string;
  /** The rule's contract; the account itself by default. */
  contract?: string;
  /** `Only` these functions instead of any (`AnyExcept([])`). */
  only?: string[];
  validUntil?: number;
  /** A snapshot-4 any-contract rule instead: `AnyContract(contracts,
   *  functions)` on the all-zero contract (`perch_rule_eval::NO_CONTRACT`).
   *  The constructor's leaves out no contract (no recovery yet) and the six
   *  functions rule-eval's `any_contract_excluded_functions` names. */
  anyContract?: { contracts?: string[]; functions?: string[] };
}

/** rule-eval's `any_contract_excluded_functions`, in its order. */
const EXCLUDED = ["submit_guardian", "approve_change", "mint", "clawback", "set_admin", "set_authorized"];
const NO_CONTRACT = StrKey.encodeContract(Buffer.alloc(32));

function storedTarget(account: string, r: RuleOpts): xdr.ScVal[] {
  if (r.anyContract) {
    return [
      Address.fromString(NO_CONTRACT).toScVal(),
      vec([
        sym("AnyContract"),
        vec((r.anyContract.contracts ?? []).map((c) => Address.fromString(c).toScVal())),
        vec((r.anyContract.functions ?? EXCLUDED).map(sym)),
      ]),
    ];
  }
  return [
    Address.fromString(r.contract ?? account).toScVal(),
    vec([sym(r.only ? "Only" : "AnyExcept"), vec((r.only ?? []).map(sym))]),
  ];
}

/**
 * A Perch 0.6.0 `RuleSet` value (perch-smart-account `rules.rs`): the signer
 * table, then each rule's record `(id, name, policies, StoredRule)`, the
 * stored rule `(contract, functions, conditions, signer positions,
 * threshold, caps, last ledger, grant generation, exact root)`. Every rule
 * names every signer, as the constructor's admin rule does.
 */
function ruleSet(account: string, verifier: string, keys: Uint8Array[], rules: RuleOpts[] = [{}]): xdr.ScVal {
  const table = vec(keys.map((k) => vec([sym("External"), Address.fromString(verifier).toScVal(), xdr.ScVal.scvBytes(Buffer.from(k))])));
  const records = rules.map((r, i) =>
    vec([
      u32(r.id ?? i),
      xdr.ScVal.scvString(r.name ?? "admin"),
      vec([]),
      vec([
        ...storedTarget(account, r),
        vec([]),
        vec(keys.map((_, j) => u32(j))),
        u32(keys.length),
        vec([]),
        r.validUntil === undefined ? xdr.ScVal.scvVoid() : u32(r.validUntil),
        xdr.ScVal.scvVoid(),
        xdr.ScVal.scvVoid(),
      ]),
    ]),
  );
  return vec([table, vec(records)]);
}

/** The storage key a Perch 0.5.1 account kept a rule under. */
const legacyKey = (variant: string, id: number) => vec([sym(variant), u32(id)]);

/** A fake chain where `account` stores `ruleSet(account, VERIFIER, keys, rules)`.
 *  `legacy` stores the 0.5.1 layout instead: rule 0 and its signer entries,
 *  and no rule set. */
function chain(
  account: string,
  keys: Uint8Array[],
  opts: { rules?: RuleOpts[]; sequence?: number; legacy?: boolean } = {},
) {
  const reads: number[] = [];
  const entries = new Map<string, xdr.LedgerEntry>();
  const put = (key: xdr.ScVal, val: xdr.ScVal) => {
    const k = xdr.LedgerKey.contractData(
      new xdr.LedgerKeyContractData({
        contract: Address.fromString(account).toScAddress(),
        key,
        durability: xdr.ContractDataDurability.persistent,
      }),
    );
    entries.set(Buffer.from(k.toXDR()).toString("hex"), contractData(account, key, val));
  };
  if (opts.legacy) {
    put(legacyKey("ContextRuleData", 0), xdr.ScVal.scvMap([]));
    keys.forEach((k, i) =>
      put(legacyKey("SignerData", i), vec([sym("External"), Address.fromString(VERIFIER).toScVal(), xdr.ScVal.scvBytes(Buffer.from(k))])),
    );
  } else {
    put(sym("RuleSet"), ruleSet(account, VERIFIER, keys, opts.rules));
  }
  return {
    reads,
    readLedger: async (ks: Uint8Array[]): Promise<LedgerSnapshot> => {
      reads.push(ks.length);
      const found = [];
      const absentKeys = [];
      for (const k of ks) {
        const e = entries.get(Buffer.from(k).toString("hex"));
        if (e) found.push({ entryXdr: new Uint8Array(e.toXDR()), liveUntilLedger: 1_000_000 });
        else absentKeys.push(k);
      }
      return { protocolVersion: 23, sequence: opts.sequence ?? LATEST, closeTime: 0n, entries: found, absentKeys };
    },
  };
}

async function setup() {
  const store = new MemoryStore();
  const port = armableVerifier();
  const commands = await testRegistry("testnet", store, port);
  const verifier = () => new ProofVerifier({ webauthnVerifier: VERIFIER, accountPage: page });
  return { store, port, commands, verifier };
}

async function issue(
  commands: Awaited<ReturnType<typeof setup>>["commands"],
  store: MemoryStore,
  account = ACCOUNT,
  back = "/connect/?dapp=https%3A%2F%2Fapp.example",
) {
  const url = await startProof(
    {
      network: "testnet",
      commands,
      store,
      location: { protocol: "https:", host: "test.nido.fyi" },
      latestLedger: async () => LATEST,
    },
    account,
    { kind: "apex", path: back },
  );
  const params = new URL(url).searchParams;
  return { url, nonceHex: params.get("nonce")!, exp: Number(params.get("exp")) };
}

/** What the account's sign page returns for the challenge: the entry for
 *  `account`, signed by `key` over the proof challenge on `at`. */
function sign(
  key: ReturnType<typeof passkey>,
  c: { nonceHex: string; exp: number },
  opts: {
    account?: string;
    signedFor?: string;
    at?: { origin: string; rpId: string };
    challenge?: Uint8Array;
    ruleId?: number;
    /** Flip one bit of the signature after signing. */
    tamper?: boolean;
  } = {},
) {
  const account = opts.account ?? ACCOUNT;
  const challenge =
    opts.challenge ?? proofChallenge(proofPreimage(NETWORK, opts.signedFor ?? account, c.nonceHex, c.exp));
  const signature = assertion(key.secret, challenge, opts.at ?? page(account));
  if (opts.tamper) signature.signature[10] ^= 1;
  return buildProofEntry({
    account,
    nonceHex: c.nonceHex,
    expirationLedger: c.exp,
    signer: { ruleId: opts.ruleId ?? 0, verifier: VERIFIER, publicKey: key.publicKey },
    signature,
  });
}

describe("the Perch 0.6.0 rule set", () => {
  // A live account: what Nido's testnet factory stored for a throwaway passkey.
  const storageKeyOf = (k: xdr.LedgerKey) => (k.type === "contractData" ? k.contractData.key : null);
  const entry = xdr.LedgerEntryData.fromXDR(
    live.entries.find((e) => storageKeyOf(xdr.LedgerKey.fromXDR(e.key, "base64"))?.type === "scvSymbol")!.xdr,
    "base64",
  );
  const stored = entry.type === "contractData" ? entry.contractData : null;
  const testnetVerifier = "CB5OHHMFCANLWLHXROFNUA2EBOBR6VCBIIT7YNQD6DM4TFVGBGEFFHTS";

  it("is what this file's fake chain stores, byte for byte", () => {
    expect(stored!.key.toXDR("hex")).toBe(storageKeyOf(ruleSetLedgerKey(live.account))!.toXDR("hex"));
    expect(Buffer.from(stored!.val.toXDR()).toString("hex")).toBe(
      Buffer.from(ruleSet(live.account, testnetVerifier, [Buffer.from(live.adminKey, "hex")]).toXDR()).toString("hex"),
    );
  });

  it("yields its self-admin rule with the passkey the factory installed", () => {
    expect(accountAdminRules(stored!.val, live.account, live.latestLedger)).toEqual([
      { id: 0, signers: [{ verifier: testnetVerifier, key: new Uint8Array(Buffer.from(live.adminKey, "hex")) }] },
    ]);
    expect(accountAdminRules(stored!.val, OTHER, live.latestLedger)).toEqual([]);
  });
});

describe("ownership proof", () => {
  it("the sign page rebuilds exactly the payload the core issued", async () => {
    const { commands } = await setup();
    const challenge = commands.issueChallenge({ network: "testnet", address: ACCOUNT }, new Uint8Array(32).fill(0xfe), 77);
    const rebuilt = proofPreimage(NETWORK, ACCOUNT, bytesToHex(challenge.nonce), challenge.expirationLedger);
    expect(bytesToHex(rebuilt)).toBe(bytesToHex(challenge.preimageXdr));
  });

  it("makes an account owned here, on a sign page link that carries only the nonce and expiry", async () => {
    const { store, port, commands, verifier } = await setup();
    const key = passkey();
    const ledger = chain(ACCOUNT, [passkey().publicKey, key.publicKey]);
    const c = await issue(commands, store);
    expect(c.url).toMatch(/^https:\/\/c[a-z0-9]{55}\.test\.nido\.fyi\/sign\/prove\/\?nonce=[0-9a-f]{16}&exp=\d+$/);
    expect(c.exp).toBe(LATEST + 60);

    const returned = parseProofReturn(proofReturnFragment(c.nonceHex, sign(key, c)))!;
    const outcome = await finishProof({ commands, port, verifier: verifier(), readLedger: ledger.readLedger }, returned.nonceHex, returned.entryXdr);

    expect(outcome).toMatchObject({ kind: "owned", entry: { state: "owned-here", key: { address: ACCOUNT } } });
    expect(ledger.reads).toEqual([1]); // the rule set, in one read
    expect(commands.list("owned-here").map((e) => e.key.address)).toEqual([ACCOUNT]);
    expect(takeProofBack(store, "testnet", c.nonceHex)).toEqual({
      account: ACCOUNT,
      back: { kind: "apex", path: "/connect/?dapp=https%3A%2F%2Fapp.example" },
    });
    expect(takeProofBack(store, "testnet", c.nonceHex)).toBeNull();
  });

  it("returns only to the apex's own pages, as a browser resolves the path", async () => {
    const { store, commands } = await setup();
    const apex = "https://test.nido.fyi";
    const offSite = ["/\t/evil.example", "/\n/evil.example", "//evil.example", "/\\evil.example", "/.//evil.example", "https://evil.example/", "evil.example", ""];
    for (const back of offSite) {
      const c = await issue(commands, store, ACCOUNT, back);
      const kept = takeProofBack(store, "testnet", c.nonceHex)!.back;
      expect(kept, JSON.stringify(back)).toEqual({ kind: "apex", path: "/" });
    }
    for (const back of ["/", "/account/", "/connect/?dapp=https%3A%2F%2Fapp.example&x=//y"]) {
      const c = await issue(commands, store, ACCOUNT, back);
      const kept = takeProofBack(store, "testnet", c.nonceHex)!.back as { kind: "apex"; path: string };
      expect(kept.path).toBe(back);
      expect(new URL(kept.path, apex).origin).toBe(apex);
    }
  });

  it("refuses a reused proof", async () => {
    const { store, port, commands, verifier } = await setup();
    const key = passkey();
    const ledger = chain(ACCOUNT, [key.publicKey]);
    const c = await issue(commands, store);
    const entry = sign(key, c);
    const deps = { commands, port, verifier: verifier(), readLedger: ledger.readLedger };
    expect((await finishProof(deps, c.nonceHex, entry)).kind).toBe("owned");
    commands.remove({ network: "testnet", address: ACCOUNT });

    expect(await finishProof(deps, c.nonceHex, entry)).toEqual({ kind: "unknown-challenge" });
    expect(commands.list(undefined)).toEqual([]);
  });

  it("refuses an expired proof", async () => {
    const { store, port, commands, verifier } = await setup();
    const key = passkey();
    const c = await issue(commands, store);
    const ledger = chain(ACCOUNT, [key.publicKey], { sequence: c.exp + 1 });

    const outcome = await finishProof({ commands, port, verifier: verifier(), readLedger: ledger.readLedger }, c.nonceHex, sign(key, c));
    expect(outcome).toEqual({ kind: "refused", reason: "the challenge expired" });
    expect(commands.list(undefined)).toEqual([]);
  });

  it("refuses a tampered proof: signature, client data, or a passkey used on another page", async () => {
    const { store, port, commands, verifier } = await setup();
    const key = passkey();
    const ledger = chain(ACCOUNT, [key.publicKey]);
    const run = async (opts: Parameters<typeof sign>[2] = {}) => {
      const c = await issue(commands, store);
      return finishProof({ commands, port, verifier: verifier(), readLedger: ledger.readLedger }, c.nonceHex, sign(key, c, opts));
    };
    expect(await run({ tamper: true })).toEqual({ kind: "refused", reason: "the passkey's signature does not verify" });
    expect(await run({ at: { origin: "https://evil.example", rpId: page(ACCOUNT).rpId } })).toEqual({
      kind: "refused",
      reason: "the passkey was used on another page than the account's own",
    });
    expect(await run({ at: { origin: page(ACCOUNT).origin, rpId: "test.nido.fyi" } })).toEqual({
      kind: "refused",
      reason: "the passkey belongs to another site than the account's own",
    });
    expect(await run({ challenge: new Uint8Array(32).fill(9) })).toEqual({
      kind: "refused",
      reason: "the passkey signed another challenge",
    });
    expect(commands.list(undefined)).toEqual([]);
  });

  it("refuses a passkey without user verification", async () => {
    const { store, port, commands, verifier } = await setup();
    const key = passkey();
    const ledger = chain(ACCOUNT, [key.publicKey]);
    const c = await issue(commands, store);
    const challenge = proofChallenge(proofPreimage(NETWORK, ACCOUNT, c.nonceHex, c.exp));
    const entry = buildProofEntry({
      account: ACCOUNT,
      nonceHex: c.nonceHex,
      expirationLedger: c.exp,
      signer: { ruleId: 0, verifier: VERIFIER, publicKey: key.publicKey },
      signature: assertion(key.secret, challenge, page(ACCOUNT), 0x01),
    });
    const outcome = await finishProof({ commands, port, verifier: verifier(), readLedger: ledger.readLedger }, c.nonceHex, entry);
    expect(outcome).toEqual({ kind: "refused", reason: "the passkey did not verify the person" });
  });

  it("refuses a proof made for another account", async () => {
    const { store, port, commands, verifier } = await setup();
    const key = passkey();
    // `key` really does sign for OTHER, and the entry is OTHER's, well signed.
    const ledger = chain(OTHER, [key.publicKey]);
    const c = await issue(commands, store, ACCOUNT);
    const outcome = await finishProof(
      { commands, port, verifier: verifier(), readLedger: ledger.readLedger },
      c.nonceHex,
      sign(key, c, { account: OTHER }),
    );
    expect(outcome).toEqual({ kind: "refused", reason: "the proof is for another account" });
    expect(commands.list(undefined)).toEqual([]);
  });

  it("refuses a passkey that is not a signer of the account's admin rule", async () => {
    const { store, port, commands, verifier } = await setup();
    const ledger = chain(ACCOUNT, [passkey().publicKey]);
    const c = await issue(commands, store);
    const outcome = await finishProof({ commands, port, verifier: verifier(), readLedger: ledger.readLedger }, c.nonceHex, sign(passkey(), c));
    expect(outcome).toEqual({ kind: "refused", reason: "the passkey that signed is not a signer of the account's admin rule" });
  });

  it("finds the admin rule by its record, not by its id", async () => {
    const { store, port, commands, verifier } = await setup();
    const key = passkey();
    // A document replaced the constructor's rule: the admin rule is now id 7,
    // after a scoped rule that names the same passkey.
    const ledger = chain(ACCOUNT, [key.publicKey], {
      rules: [{ id: 3, name: "app", only: ["transfer"] }, { id: 7 }],
    });
    const deps = () => ({ commands, port, verifier: verifier(), readLedger: ledger.readLedger });

    const scoped = await issue(commands, store);
    expect(await finishProof(deps(), scoped.nonceHex, sign(key, scoped, { ruleId: 3 }))).toEqual({
      kind: "refused",
      reason: "the proof does not name one of the account's admin rules",
    });
    const gone = await issue(commands, store);
    expect(await finishProof(deps(), gone.nonceHex, sign(key, gone, { ruleId: 0 }))).toEqual({
      kind: "refused",
      reason: "the proof does not name one of the account's admin rules",
    });
    const admin = await issue(commands, store);
    expect((await finishProof(deps(), admin.nonceHex, sign(key, admin, { ruleId: 7 }))).kind).toBe("owned");
  });

  it("refuses an admin rule scoped to another contract", async () => {
    const { store, port, commands, verifier } = await setup();
    const key = passkey();
    const ledger = chain(ACCOUNT, [key.publicKey], { rules: [{ contract: OTHER }] });
    const c = await issue(commands, store);
    const outcome = await finishProof({ commands, port, verifier: verifier(), readLedger: ledger.readLedger }, c.nonceHex, sign(key, c));
    expect(outcome).toEqual({ kind: "refused", reason: "the proof does not name one of the account's admin rules" });
  });

  it("accepts the any-contract admin rule a new account's constructor stores", async () => {
    const { store, port, commands, verifier } = await setup();
    const key = passkey();
    const ledger = chain(ACCOUNT, [key.publicKey], { rules: [{ anyContract: {} }] });
    const c = await issue(commands, store);
    const outcome = await finishProof({ commands, port, verifier: verifier(), readLedger: ledger.readLedger }, c.nonceHex, sign(key, c));
    expect(outcome.kind).toBe("owned");
  });

  it("refuses an any-contract rule that leaves the account, or one of its functions, out", async () => {
    const key = passkey();
    for (const anyContract of [{ contracts: [ACCOUNT] }, { functions: [...EXCLUDED, "apply_doc"] }]) {
      const { store, port, commands, verifier } = await setup();
      const ledger = chain(ACCOUNT, [key.publicKey], { rules: [{ anyContract }] });
      const c = await issue(commands, store);
      const outcome = await finishProof({ commands, port, verifier: verifier(), readLedger: ledger.readLedger }, c.nonceHex, sign(key, c));
      expect(outcome).toEqual({ kind: "refused", reason: "the proof does not name one of the account's admin rules" });
    }
  });

  it("refuses an expired admin rule", async () => {
    const { store, port, commands, verifier } = await setup();
    const key = passkey();
    const ledger = chain(ACCOUNT, [key.publicKey], { rules: [{ validUntil: LATEST - 1 }] });
    const c = await issue(commands, store);
    const outcome = await finishProof({ commands, port, verifier: verifier(), readLedger: ledger.readLedger }, c.nonceHex, sign(key, c));
    expect(outcome).toEqual({ kind: "refused", reason: "the proof does not name one of the account's admin rules" });
  });

  it("refuses an account in the Perch 0.5.1 layout, which stores no rule set", async () => {
    const { store, port, commands, verifier } = await setup();
    const key = passkey();
    const ledger = chain(ACCOUNT, [key.publicKey], { legacy: true });
    const c = await issue(commands, store);
    const outcome = await finishProof({ commands, port, verifier: verifier(), readLedger: ledger.readLedger }, c.nonceHex, sign(key, c));
    expect(outcome).toEqual({ kind: "refused", reason: "the account stores no rule set; its version can't be checked here" });
    expect(commands.list(undefined)).toEqual([]);
  });

  it("refuses a proof over a challenge this browser never issued, as a crafted link carries one", async () => {
    const { store, port, commands, verifier } = await setup();
    const key = passkey();
    const ledger = chain(ACCOUNT, [key.publicKey]);
    // A challenge issued by another browser's apex, signed for real.
    const elsewhere = await setup();
    const c = await issue(elsewhere.commands, elsewhere.store);
    const link = proofReturnFragment(c.nonceHex, sign(key, c));

    const returned = parseProofReturn(link)!;
    const outcome = await finishProof({ commands, port, verifier: verifier(), readLedger: ledger.readLedger }, returned.nonceHex, returned.entryXdr);
    expect(outcome).toEqual({ kind: "unknown-challenge" });
    expect(takeProofBack(store, "testnet", c.nonceHex)).toBeNull();
    expect(commands.list(undefined)).toEqual([]);
    expect(ledger.reads).toEqual([]);
  });

  it("refuses a signature made under the message-signing domain over the same payload", async () => {
    const { store, port, commands, verifier } = await setup();
    const key = passkey();
    const ledger = chain(ACCOUNT, [key.publicKey]);
    const c = await issue(commands, store);
    const preimage = proofPreimage(NETWORK, ACCOUNT, c.nonceHex, c.exp);
    const domain = new TextEncoder().encode(MESSAGE_SIGNING_DOMAIN);
    const asMessage = sha256(new Uint8Array([...domain, ...preimage]));
    const outcome = await finishProof(
      { commands, port, verifier: verifier(), readLedger: ledger.readLedger },
      c.nonceHex,
      sign(key, c, { challenge: asMessage }),
    );
    expect(outcome).toEqual({ kind: "refused", reason: "the passkey signed another challenge" });
  });

  it("leaves the challenge unused when the chain can't be read, and refuses once disarmed", async () => {
    const { store, port, commands, verifier } = await setup();
    const key = passkey();
    const ledger = chain(ACCOUNT, [key.publicKey]);
    const c = await issue(commands, store);
    const entry = sign(key, c);
    const failing = { commands, port, verifier: verifier(), readLedger: async () => Promise.reject(new Error("offline")) };
    expect(await finishProof(failing, c.nonceHex, entry)).toEqual({ kind: "unchecked", reason: "offline" });

    const outcome = await finishProof({ commands, port, verifier: verifier(), readLedger: ledger.readLedger }, c.nonceHex, entry);
    expect(outcome.kind).toBe("owned");
  });

  it("refuses every proof while the port is not armed", async () => {
    const { store, commands } = await setup();
    const key = passkey();
    const c = await issue(commands, store);
    const snapshot = await chain(ACCOUNT, [key.publicKey]).readLedger([]);
    expect(() => commands.prove(Buffer.from(c.nonceHex, "hex"), { entryXdr: sign(key, c) }, snapshot)).toThrow();
    expect(commands.list(undefined)).toEqual([]);
  });
});
