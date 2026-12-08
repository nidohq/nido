// @vitest-environment node
// The demo's chain path against the live test stack on testnet, with a
// synthetic P-256 passkey: create an account, enrol an ML-DSA key with
// apply_doc, and submit one call signed by the ML-DSA key alone. Costs testnet
// Friendbot lumens only. Off unless NIDO_LABS_LIVE=1:
//
//   NIDO_LABS_LIVE=1 npx vitest run src/lib/labs/mldsa/live.test.ts
import { describe, expect, it } from "vitest";
import { p256 } from "@noble/curves/nist.js";
import { buildSyntheticAssertion, webAuthnSigDataBytes } from "@nidohq/passkey-sdk";
import { Keypair } from "@stellar/stellar-sdk";
import config from "../perch-test-stack.testnet.json";
import { parseTestStack } from "../testStack";
import {
  applyDocArgs,
  authorizedCall,
  chainFor,
  createAccount,
  executeArgs,
  fundThrowaway,
  readAccount,
  ruleId,
  SignatureRefused,
  type SignerPart,
} from "./chain";
import { ADMIN_RULE, backstopDoc, docBytes, PQ_RULE } from "./doc";
import { keyFromSeed, newSeed, signSigData } from "./key";

const live = process.env.NIDO_LABS_LIVE === "1";

describe.skipIf(!live)("the demo on the live test stack", () => {
  it("enrols an ML-DSA key and makes a call it alone signs", { timeout: 240_000 }, async () => {
    const stack = parseTestStack(config);
    const chain = chainFor(stack);
    const payer = Keypair.random();
    await fundThrowaway(payer);

    const d = p256.utils.randomSecretKey();
    const passkeyKey = p256.getPublicKey(d, false);
    const passkey = async (digest: Uint8Array): Promise<SignerPart> => {
      const a = await buildSyntheticAssertion(d, digest);
      return {
        signer: { kind: "external", verifier: stack.webauthnVerifier, key: passkeyKey },
        signature: webAuthnSigDataBytes({
          authenticatorData: a.authenticatorData,
          clientDataJson: a.clientDataJSON,
          signature: a.signature,
        }),
      };
    };

    const { account, hash: created } = await createAccount(chain, payer, stack.factory, passkeyKey);
    const fresh = await readAccount(chain, payer, account);
    expect(fresh.revision).toBe(0n);
    expect(fresh.rules.map((r) => r.name)).toEqual([ADMIN_RULE]);

    const key = keyFromSeed(newSeed());
    const doc = backstopDoc({ stack, passkeyKey, mldsaCommitment: key.commitment });
    const { canonical, hash } = docBytes(doc);
    const enrol = await authorizedCall(chain, payer, {
      account,
      contract: account,
      fn: "apply_doc",
      args: applyDocArgs(canonical, fresh.revision),
      ruleId: ruleId(fresh, ADMIN_RULE),
      sign: passkey,
    });
    const enrolled = await readAccount(chain, payer, account);
    expect(enrolled.docHash).toBe(hash);
    const pq = ruleId(enrolled, PQ_RULE);

    const call = { account, contract: account, fn: "execute", args: executeArgs(stack.factory, "version") };
    const mldsa = await authorizedCall(chain, payer, {
      ...call,
      ruleId: pq,
      sign: async (digest) => ({
        signer: { kind: "external", verifier: stack.mldsaVerifier, key: key.commitment },
        signature: signSigData(key, digest),
      }),
    });
    expect(mldsa.landed?.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(mldsa.sigDataBytes).toBe(5332);

    const withPasskey = await authorizedCall(chain, payer, {
      ...call,
      ruleId: ruleId(enrolled, ADMIN_RULE),
      sign: passkey,
    });

    await expect(
      authorizedCall(chain, payer, {
        ...call,
        ruleId: pq,
        submit: false,
        sign: async (digest) => {
          const signature = signSigData(key, digest);
          signature[signature.length - 1000]! ^= 1;
          return { signer: { kind: "external", verifier: stack.mldsaVerifier, key: key.commitment }, signature };
        },
      }),
    ).rejects.toBeInstanceOf(SignatureRefused);

    console.log(
      JSON.stringify(
        {
          account,
          created,
          enrol: { hash: enrol.landed?.hash, instructions: enrol.instructions, resourceFee: String(enrol.resourceFee) },
          docHash: hash,
          pqRule: pq,
          mldsa: { ...mldsa, resourceFee: String(mldsa.resourceFee), landed: { ...mldsa.landed, feeCharged: String(mldsa.landed?.feeCharged) } },
          passkey: {
            ...withPasskey,
            resourceFee: String(withPasskey.resourceFee),
            landed: { ...withPasskey.landed, feeCharged: String(withPasskey.landed?.feeCharged) },
          },
        },
        null,
        2,
      ),
    );
  });
});
