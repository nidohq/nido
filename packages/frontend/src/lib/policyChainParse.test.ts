import { describe, it, expect } from "vitest";
import { Buffer } from "buffer";
import { StrKey } from "@stellar/stellar-sdk";
import { decodeConfiguration, selectRules, type Snapshot } from "@stellar-registry/perch";
import {
  chainRuleOf,
  isOwnAdminRule,
  NoRuleForContract,
  parseRule,
  RulesNeedDifferentApprovals,
  selectContextRules,
  SelfCallRefused,
  selectRemovableSigner,
  selectSignerRule,
  signerRuleRef,
} from "./policyChainFetch.js";
import type { ChainSigner } from "@nidohq/passkey-sdk";

// These fixtures mirror exactly what `scValToNative(scv)` (NO type hint) returns
// for a ContextRule: structs → plain objects with snake_case keys, Soroban enums
// → tag-first arrays, bytes → Uint8Array. Decoding raw is the fix for #3: the
// typed bindings call `scValToNative(scv, ContextRuleTypeDef)` (strict) which
// throws "Type … was not vec, but … is" when an account's on-chain rule shape
// predates the regenerated bindings. Raw decode is lenient and never throws.

describe("parseRule (raw scValToNative decode)", () => {
  it("maps a default-context recovery rule with external + delegated signers", () => {
    const rule = parseRule({
      id: 1,
      context_type: ["Default"],
      name: "recovery",
      signers: [
        ["External", "CVERIFIER", new Uint8Array([1, 2, 3, 4])],
        ["Delegated", "CFRIEND"],
      ],
      policies: ["CPOLICY"],
      valid_until: null,
    });
    expect(rule.ruleId).toBe(1);
    expect(rule.contextType).toEqual({ kind: "default" });
    expect(rule.name).toBe("recovery");
    expect(rule.signers).toEqual([
      {
        kind: "external",
        verifier: "CVERIFIER",
        publicKey: new Uint8Array([1, 2, 3, 4]),
      },
      { kind: "delegated", address: "CFRIEND" },
    ]);
    expect(rule.policies).toEqual(["CPOLICY"]);
    expect(rule.validUntil).toBeNull();
  });

  it("maps a call-contract context and coerces a bigint valid_until", () => {
    const rule = parseRule({
      id: 2,
      context_type: ["CallContract", "CTARGET"],
      name: "scoped",
      signers: [],
      policies: [],
      valid_until: 4500n,
    });
    expect(rule.contextType).toEqual({
      kind: "call-contract",
      contract: "CTARGET",
    });
    expect(rule.validUntil).toBe(4500);
  });

  it("maps a create-contract context with wasm bytes; absent valid_until is null", () => {
    const rule = parseRule({
      id: 3,
      context_type: ["CreateContract", new Uint8Array([9, 9])],
      name: "deployer",
      signers: [],
      policies: [],
      valid_until: undefined,
    });
    expect(rule.contextType).toEqual({
      kind: "create-contract",
      wasm: new Uint8Array([9, 9]),
    });
    expect(rule.validUntil).toBeNull();
  });
});

describe("selectRemovableSigner (recovery: pick the lost device's key)", () => {
  const ext = (pk: number[]): ChainSigner => ({
    kind: "external",
    verifier: "CVERIFIER",
    publicKey: new Uint8Array(pk),
  });
  const friend = (addr: string): ChainSigner => ({ kind: "delegated", address: addr });

  it("returns the lone external signer with its aligned signer_id", () => {
    // signers/signer_ids are positionally aligned; the friend at index 0 must be
    // skipped and the external's OWN id (7), not its array index (1), returned.
    const got = selectRemovableSigner([friend("CFRIEND"), ext([1, 2, 3])], [3, 7]);
    expect(got).toEqual({ ok: true, signerId: 7, publicKey: new Uint8Array([1, 2, 3]) });
  });

  it("reports 'none' when there is no external signer to remove", () => {
    expect(selectRemovableSigner([friend("CA"), friend("CB")], [0, 1])).toEqual({
      ok: false,
      reason: "none",
    });
  });

  it("reports 'multiple' (with a count) when more than one external signer exists", () => {
    expect(selectRemovableSigner([ext([1]), ext([2])], [4, 5])).toEqual({
      ok: false,
      reason: "multiple",
      count: 2,
    });
  });

  it("reports 'unreadable' when the external signer's id is missing", () => {
    // signer_ids shorter than signers (e.g. an unexpected on-chain shape) →
    // id is undefined → we refuse to guess rather than send a bogus remove.
    expect(selectRemovableSigner([friend("CFRIEND"), ext([1])], [0])).toEqual({
      ok: false,
      reason: "unreadable",
    });
  });
});

describe("signer-rule selection over configuration()", () => {
  const account = "CACCOUNT";
  const controller = "CCONTROLLER";
  const key = (n: number) => new Uint8Array(65).fill(n);
  const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
  const rule = (id: number, name: string, contract: string | null, keys: Uint8Array[], recovery = false) => ({
    id,
    recovery,
    name,
    contract,
    validUntil: null,
    signers: keys.map((k) => ({ kind: "external" as const, verifier: "CVERIFIER", key: k })),
    policies: [],
  });
  // A guardian rule (scoped to the controller) listed before the admin rule,
  // both holding the owner's key, and a recovery rule.
  const config = {
    revision: 7n,
    docHash: null,
    rules: [
      rule(12, "guardian", controller, [key(1)]),
      rule(14, "admin", account, [key(1)]),
      rule(15, "recovery", account, [], true),
    ],
    recoveryController: controller,
    recoveryRule: 15,
    gate: null,
    recoveryGeneration: 0n,
    infra: { docCompiler: "C1", interpreter: "C2", spendingLimit: "C3" },
  };

  it("picks the rule scoped to the account, with the revision it read", () => {
    expect(selectSignerRule(config, account, hex(key(1)))).toEqual({
      ruleId: 14,
      ruleName: "admin",
      contract: account,
      verifier: "CVERIFIER",
      signers: [{ kind: "external", verifier: "CVERIFIER", key: key(1) }],
      revision: 7n,
    });
  });

  it("selects a named rule when asked, and nothing for an unknown key", () => {
    expect(selectSignerRule(config, account, hex(key(1)), "guardian")?.ruleId).toBe(12);
    expect(selectSignerRule(config, account, hex(key(2)))).toBeNull();
  });

  it("maps an installed rule into the UI's ChainRule", () => {
    expect(chainRuleOf(config.rules[1]!)).toMatchObject({
      ruleId: 14,
      name: "admin",
      contextType: { kind: "call-contract", contract: account },
      signers: [{ kind: "external", verifier: "CVERIFIER" }],
      policies: [],
      validUntil: null,
    });
  });
});

describe("per-context rule selection for a dApp's authorization entry", () => {
  const account = "CACCOUNT";
  const game = "CGAME";
  const token = "CTOKEN";
  const key = (n: number) => new Uint8Array(65).fill(n);
  const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
  const rule = (
    id: number,
    name: string,
    contract: string | null,
    keys: Uint8Array[],
    extra: { recovery?: boolean; validUntil?: number | null; authRoot?: { contract: string; function: string } } = {},
  ) => ({
    id,
    recovery: extra.recovery ?? false,
    name,
    contract,
    validUntil: extra.validUntil ?? null,
    authRoot: extra.authRoot ?? null,
    signers: keys.map((k) => ({ kind: "external" as const, verifier: "CVERIFIER", key: k })),
    policies: [],
  });
  const configOf = (...rules: ReturnType<typeof rule>[]) => ({
    revision: 9n,
    docHash: null,
    rules,
    recoveryController: null,
    recoveryRule: null,
    gate: null,
    recoveryGeneration: 0n,
    infra: { docCompiler: "C1", interpreter: "C2", spendingLimit: "C3" },
  });
  const call = (contract: string, fn = "play") => ({ contract, function: fn });
  const owner = hex(key(1));
  const admin = rule(0, "admin", account, [key(1)]);

  it("refuses a call the admin rule alone can't authorize, naming its contract", () => {
    const select = () => selectContextRules(configOf(admin), account, owner, [call(game)], 100);
    expect(select).toThrow(NoRuleForContract);
    expect(select).toThrow(game);
  });

  it("signs under the rule on the called contract, not the admin rule listed first", () => {
    const config = configOf(admin, rule(3, "game", game, [key(1)]));
    expect(selectContextRules(config, account, owner, [call(game)], 100)).toEqual({
      ruleIds: [3],
      rules: [config.rules[1]],
      verifier: "CVERIFIER",
      revision: 9n,
    });
  });

  it("names one rule per context, in the entry's order", () => {
    const config = configOf(admin, rule(3, "game", game, [key(1)]), rule(4, "token", token, [key(1)]));
    const picked = selectContextRules(config, account, owner, [call(game), call(token, "transfer"), call(game, "settle")], 100);
    expect(picked?.ruleIds).toEqual([3, 4, 3]);
    expect(picked?.rules.map((r) => r.id)).toEqual([3, 4]);
  });

  it("refuses a call on the account itself, even under a merged admin rule that covers it", () => {
    const merged = rule(0, "admin", null, [key(1)]);
    for (const config of [configOf(merged), configOf(admin), configOf(admin, rule(5, "admin-any", null, [key(1)]))]) {
      for (const contexts of [[call(account, "execute")], [call(game), call(account, "apply_doc")]]) {
        const select = () => selectContextRules(config, account, owner, contexts, 100);
        expect(select).toThrow(SelfCallRefused);
        expect(select).toThrow(/call its own "(execute|apply_doc)" function/);
        expect(select).toThrow("Nothing was signed.");
      }
    }
  });

  it("falls back to a merged admin rule (one Default rule) for any third-party contract", () => {
    const merged = rule(0, "admin", null, [key(1)]);
    expect(selectContextRules(configOf(merged), account, owner, [call(game), call(token, "transfer")], 100)?.ruleIds).toEqual([0, 0]);
    const config = configOf(merged, rule(3, "game", game, [key(1)]));
    expect(selectContextRules(config, account, owner, [call(game), call(token, "transfer")], 100)?.ruleIds).toEqual([3, 0]);
  });

  it("falls back to an any-contract rule, after a rule on the contract itself", () => {
    const config = configOf(admin, rule(5, "admin-any", null, [key(1)]), rule(3, "game", game, [key(1)]));
    expect(selectContextRules(config, account, owner, [call(game), call(token, "transfer")], 100)?.ruleIds).toEqual([3, 5]);
  });

  it("passes over rules the account would refuse or this passkey doesn't sign", () => {
    const config = configOf(
      admin,
      rule(6, "expired", game, [key(1)], { validUntil: 99 }),
      rule(7, "other-root", game, [key(1)], { authRoot: { contract: token, function: "swap" } }),
      rule(8, "someone-else", game, [key(2)]),
      rule(9, "recovery", null, [key(1)], { recovery: true }),
    );
    expect(() => selectContextRules(config, account, owner, [call(game)], 100)).toThrow(NoRuleForContract);
    expect(selectContextRules(configOf(rule(6, "game", game, [key(1)], { validUntil: 100 })), account, owner, [call(game)], 100)?.ruleIds).toEqual([6]);
    const rooted = configOf(rule(7, "game", game, [key(1)], { authRoot: { contract: game, function: "play" } }));
    expect(selectContextRules(rooted, account, owner, [call(game)], 100)?.ruleIds).toEqual([7]);
  });

  const readable = /need different approvals \(rules "game" and "token"\), so Nido can't sign it in one approval/;
  const refused = (config: ReturnType<typeof configOf>) => {
    const select = () => selectContextRules(config, account, owner, [call(game), call(token, "transfer")], 100);
    expect(select).toThrow(RulesNeedDifferentApprovals);
    expect(select).toThrow(readable);
    expect(select).toThrow("Nothing was signed.");
  };

  it("refuses an entry whose rules list different passkeys", () => {
    refused(configOf(admin, rule(3, "game", game, [key(1), key(2)]), rule(4, "token", token, [key(1), key(3)])));
  });

  it("refuses an entry mixing a hybrid rule with a passkey-only rule", () => {
    const hybrid = {
      ...rule(3, "game", game, [key(1)]),
      signers: [
        { kind: "external" as const, verifier: "CVERIFIER", key: key(1) },
        { kind: "external" as const, verifier: "CMLDSA", key: key(7) },
      ],
    };
    refused(configOf(admin, hybrid, rule(4, "token", token, [key(1)])));
  });

  it("refuses an entry whose rules name the passkey under different verifiers", () => {
    const elsewhere = {
      ...rule(4, "token", token, []),
      signers: [{ kind: "external" as const, verifier: "COTHERVERIFIER", key: key(1) }],
    };
    refused(configOf(admin, rule(3, "game", game, [key(1)]), elsewhere));
  });

  it("signs under distinct rules that list the same signers in another order", () => {
    const config = configOf(admin, rule(3, "game", game, [key(1), key(2)]), rule(4, "token", token, [key(2), key(1)]));
    const picked = selectContextRules(config, account, owner, [call(game), call(token, "transfer"), call(game, "settle")], 100);
    expect(picked?.ruleIds).toEqual([3, 4, 3]);
    expect(picked?.rules.map((r) => r.id)).toEqual([3, 4]);
    expect(picked?.verifier).toBe("CVERIFIER");
  });

  it("is null when the passkey signs no usable rule at all", () => {
    expect(selectContextRules(configOf(admin), account, hex(key(2)), [call(game)], 100)).toBeNull();
  });

  it("views an any-contract rule as a default-context rule", () => {
    expect(chainRuleOf(rule(5, "admin-any", null, [key(1)])).contextType).toEqual({ kind: "default" });
  });
});

// A new account (Perch account interface 5): its constructor installs rule 0,
// `admin`, as the any-contract admin rule, which `configuration()` reports
// with context type `Default`. Read here through the pinned perch-js decoder,
// as `readAccountConfiguration` reads it.
describe("a new account's any-contract admin rule", () => {
  const account = StrKey.encodeContract(Buffer.alloc(32, 0x41));
  const verifier = StrKey.encodeContract(Buffer.alloc(32, 0x42));
  const game = StrKey.encodeContract(Buffer.alloc(32, 0x43));
  const passkey = Buffer.alloc(65, 4);
  const owner = passkey.toString("hex");
  const config = decodeConfiguration({
    revision: 0n,
    doc_hash: undefined,
    rules: [
      {
        id: 0,
        recovery: false,
        name: "admin",
        context_type: { tag: "Default", values: undefined },
        valid_until: undefined,
        auth_root: undefined,
        signers: [{ tag: "External", values: [verifier, passkey] }],
        policies: [],
      },
    ],
    recovery_controller: undefined,
    recovery_rule: undefined,
    gate: [],
    recovery_generation: 0n,
    infra: { doc_compiler: verifier, interpreter: verifier, spending_limit: verifier },
  });

  it("is the account's own admin rule", () => {
    expect(config.rules[0]!.contract).toBeNull();
    expect(isOwnAdminRule(config.rules[0]!, account)).toBe(true);
    expect(isOwnAdminRule({ ...config.rules[0]!, contract: game }, account)).toBe(false);
  });

  it("still refuses a dApp's call on the account itself, before choosing a rule", () => {
    for (const contexts of [
      [{ contract: account, function: "apply_doc" }],
      [{ contract: game, function: "play" }, { contract: account, function: "execute" }],
    ]) {
      expect(() => selectContextRules(config, account, owner, contexts, 100)).toThrow(SelfCallRefused);
    }
  });

  it("signs a dApp's call on another contract under the admin rule", () => {
    expect(selectContextRules(config, account, owner, [{ contract: game, function: "play" }], 100)).toEqual({
      ruleIds: [0],
      rules: [config.rules[0]],
      verifier,
      revision: 0n,
    });
  });

  it("signs the wallet's own apply_doc under rule 0, which perch-js selects by its any-contract scope", () => {
    const signer = selectSignerRule(config, account, owner)!;
    expect(signer).toMatchObject({ ruleId: 0, ruleName: "admin", contract: null, verifier });
    const ref = signerRuleRef(signer, account);
    expect(ref).toEqual({ name: "admin", scope: { type: "any-contract" } });
    const snapshot = { account, configuration: config } as unknown as Snapshot;
    expect(selectRules(snapshot, ref).ruleIds).toEqual([0]);
    // The self-admin reference an older account's rule takes finds nothing.
    expect(() => selectRules(snapshot, { name: "admin", scope: { type: "self-admin" } })).toThrow();
  });

  it("names an older account's self-admin rule by its own scope", () => {
    const older = { ...config, rules: [{ ...config.rules[0]!, contract: account }] };
    const signer = selectSignerRule(older, account, owner)!;
    expect(signerRuleRef(signer, account)).toEqual({ name: "admin", scope: { type: "self-admin" } });
    expect(selectRules({ account, configuration: older } as unknown as Snapshot, signerRuleRef(signer, account)).ruleIds).toEqual([0]);
  });
});
