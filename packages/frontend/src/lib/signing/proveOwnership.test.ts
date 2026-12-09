// @vitest-environment node
import { describe, expect, it } from "vitest";
import { Networks, StrKey, xdr } from "@stellar/stellar-sdk";
import { p256 } from "@noble/curves/nist.js";
import { sha256 } from "@noble/hashes/sha2.js";
import type { PasskeySignature } from "@nidohq/passkey-sdk";
import { proofChallenge, proofInvocation, proofPreimage } from "../registry/ownershipProof";
import {
  firstRuleSigners,
  prepareOwnershipProof,
  proveExpiryProblem,
  signOwnershipProof,
  signPreparedProof,
  type ProveSignDeps,
} from "./proveOwnership";

const ACCOUNT = StrKey.encodeContract(Buffer.alloc(32, 0x41));
const VERIFIER = StrKey.encodeContract(Buffer.alloc(32, 0x77));
const HOST = `${ACCOUNT.toLowerCase()}.test.nido.fyi`;
const PAGE = { rpId: HOST, origin: `https://${HOST}` };
const REQ = { nonceHex: "0102030405060708", expirationLedger: 1_060 };

function passkey() {
  const secret = p256.utils.randomSecretKey();
  return { secret, publicKey: p256.getPublicKey(secret, false), credentialId: crypto.getRandomValues(new Uint8Array(16)) };
}

/** An authenticator holding `keys`: it signs with the one named, or the
 *  first in a discoverable ceremony, on `at`. */
function authenticator(keys: ReturnType<typeof passkey>[], at = PAGE) {
  const calls: { challenge: Uint8Array; credentialId?: Uint8Array }[] = [];
  return {
    calls,
    async getAssertion(challenge: Uint8Array, credentialId?: Uint8Array) {
      calls.push({ challenge, credentialId });
      const key = credentialId ? keys.find((k) => k.credentialId.every((b, i) => b === credentialId[i]))! : keys[0]!;
      const clientDataJson = new TextEncoder().encode(
        JSON.stringify({ type: "webauthn.get", challenge: Buffer.from(challenge).toString("base64url"), origin: at.origin }),
      );
      const authenticatorData = new Uint8Array(37);
      authenticatorData.set(sha256(new TextEncoder().encode(at.rpId)), 0);
      authenticatorData[32] = 0x05;
      const message = new Uint8Array([...authenticatorData, ...sha256(clientDataJson)]);
      const signature: PasskeySignature = {
        authenticatorData,
        clientDataJson,
        signature: p256.sign(sha256(message), key.secret, { prehash: false, lowS: true, format: "compact" }),
      };
      return { credentialId: key.credentialId, signature };
    },
  };
}

function deps(over: Partial<ProveSignDeps> & Pick<ProveSignDeps, "getAssertion">) {
  const saved: { credentialId: Uint8Array; publicKey: Uint8Array }[] = [];
  const d: ProveSignDeps = {
    account: ACCOUNT,
    networkPassphrase: Networks.TESTNET,
    page: PAGE,
    latestLedger: async () => 1_000,
    ruleSigners: async () => [],
    stored: () => null,
    save: (_a, credentialId, publicKey) => saved.push({ credentialId, publicKey }),
    ...over,
  };
  return { d, saved };
}

describe("signOwnershipProof", () => {
  it("signs the proof challenge in a discoverable ceremony and sets up this device", async () => {
    const key = passkey();
    const auth = authenticator([key]);
    const { d, saved } = deps({ ruleSigners: async () => [{ verifier: VERIFIER, publicKey: key.publicKey }], getAssertion: auth.getAssertion });

    const result = await signOwnershipProof(d, REQ);

    expect(result.ok).toBe(true);
    expect(auth.calls).toHaveLength(1);
    expect(auth.calls[0]!.credentialId).toBeUndefined();
    expect(auth.calls[0]!.challenge).toEqual(proofChallenge(proofPreimage(Networks.TESTNET, ACCOUNT, REQ.nonceHex, REQ.expirationLedger)));
    expect(saved).toEqual([{ credentialId: key.credentialId, publicKey: key.publicKey }]);

    const entry = xdr.SorobanAuthorizationEntry.fromXDR(Buffer.from((result as { entryXdr: Uint8Array }).entryXdr));
    const creds = entry.credentials().address();
    expect(creds.signatureExpirationLedger()).toBe(REQ.expirationLedger);
    expect(BigInt(creds.nonce().toString())).toBe(0x0102030405060708n);
    expect(entry.rootInvocation().toXDR("hex")).toBe(proofInvocation(ACCOUNT).toXDR("hex"));
  });

  it("uses this origin's passkey record when it has one, and saves nothing", async () => {
    const key = passkey();
    const auth = authenticator([passkey(), key]);
    const { d, saved } = deps({
      ruleSigners: async () => [{ verifier: VERIFIER, publicKey: key.publicKey }],
      stored: () => ({ credentialId: key.credentialId, publicKey: key.publicKey }),
      getAssertion: auth.getAssertion,
    });
    expect((await signOwnershipProof(d, REQ)).ok).toBe(true);
    expect(auth.calls[0]!.credentialId).toEqual(key.credentialId);
    expect(saved).toEqual([]);
  });

  it("refuses a passkey that does not sign for the first rule, saving nothing", async () => {
    const auth = authenticator([passkey()]);
    const { d, saved } = deps({ ruleSigners: async () => [{ verifier: VERIFIER, publicKey: passkey().publicKey }], getAssertion: auth.getAssertion });
    expect(await signOwnershipProof(d, REQ)).toEqual({ ok: false, message: expect.stringContaining("isn't on this Nido's first rule") });
    expect(saved).toEqual([]);
  });

  it("refuses an assertion made on another page", async () => {
    const key = passkey();
    const auth = authenticator([key], { rpId: HOST, origin: "https://evil.example" });
    const { d } = deps({ ruleSigners: async () => [{ verifier: VERIFIER, publicKey: key.publicKey }], getAssertion: auth.getAssertion });
    expect(await signOwnershipProof(d, REQ)).toEqual({ ok: false, message: expect.stringContaining("couldn't be checked") });
  });

  it("refuses an expired request, and one that lives longer than minutes, before any ceremony", async () => {
    const auth = authenticator([passkey()]);
    const { d } = deps({ getAssertion: auth.getAssertion, latestLedger: async () => 1_060 });
    expect(await signOwnershipProof(d, REQ)).toEqual({ ok: false, message: expect.stringContaining("expired") });
    expect(proveExpiryProblem(1_000 + 10_000, 1_000)).toMatch(/longer than a few minutes/);
    expect(proveExpiryProblem(1_060, 1_000)).toBeUndefined();
    expect(auth.calls).toEqual([]);
  });
});

describe("signPreparedProof", () => {
  it("starts the ceremony first, with no read before it, so a click's user activation reaches the prompt", async () => {
    const key = passkey();
    const auth = authenticator([key]);
    const order: string[] = [];
    const { d } = deps({
      latestLedger: async () => (order.push("ledger"), 1_000),
      ruleSigners: async () => (order.push("signers"), [{ verifier: VERIFIER, publicKey: key.publicKey }]),
      getAssertion: (challenge, id) => (order.push("ceremony"), auth.getAssertion(challenge, id)),
    });

    const ready = await prepareOwnershipProof(d, REQ);
    expect(ready.ok).toBe(true);
    expect(order).toEqual(["ledger", "signers"]);
    order.length = 0;

    let started = false;
    const signing = signPreparedProof(
      { ...d, getAssertion: (c, id) => ((started = true), d.getAssertion(c, id)) },
      REQ,
      (ready as { prepared: Parameters<typeof signPreparedProof>[2] }).prepared,
    );
    // The ceremony began synchronously, in the same task as the call.
    expect(started).toBe(true);
    expect((await signing).ok).toBe(true);
    expect(order).toEqual(["ceremony"]);
  });
});

describe("firstRuleSigners", () => {
  it("takes rule 0's passkeys under the deployment's verifier only", () => {
    const k = new Uint8Array(65).fill(4);
    const rules = [
      { id: 0, signers: [{ kind: "external" as const, verifier: VERIFIER, key: k }, { kind: "delegated" as const }] },
      { id: 1, signers: [{ kind: "external" as const, verifier: VERIFIER, key: new Uint8Array(65) }] },
    ];
    expect(firstRuleSigners(rules, VERIFIER)).toEqual([{ verifier: VERIFIER, publicKey: k }]);
    expect(firstRuleSigners(rules, StrKey.encodeContract(Buffer.alloc(32, 9)))).toEqual([]);
    expect(firstRuleSigners(rules.slice(1), VERIFIER)).toEqual([]);
  });
});
