import { describe, expect, it } from "vitest";
import { Account, Address, Asset, Networks, Operation, StrKey, TransactionBuilder, hash, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { describeTransaction } from "../transfer/txSummary.js";
import {
  AUTH_ENTRY_MAX_LIFETIME_LEDGERS,
  accountAuthEntry,
  authContexts,
  authEntryExpiryProblem,
  authTreeProblem,
  describeAuthTree,
  proofMessageProblem,
  proofShapeProblem,
  opsOutsideTree,
  renderAuthTree,
  reviewAuthEntry,
} from "./authReview.js";
import { PROOF_SIGNING_DOMAIN, proofInvocation, proofPreimage } from "../registry/ownershipProof.js";
import { buildAuthHashAt } from "@nidohq/passkey-sdk";

const ACCOUNT = StrKey.encodeContract(Buffer.alloc(32, 1));
const TOKEN = StrKey.encodeContract(Buffer.alloc(32, 2));
const ROUTER = StrKey.encodeContract(Buffer.alloc(32, 3));
const OTHER = StrKey.encodeContract(Buffer.alloc(32, 4));

function call(contract: string, fn: string, args: xdr.ScVal[], subs: xdr.SorobanAuthorizedInvocation[] = []) {
  return new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
      new xdr.InvokeContractArgs({
        contractAddress: new Address(contract).toScAddress(),
        functionName: fn,
        args,
      }),
    ),
    subInvocations: subs,
  });
}

const transfer = call(TOKEN, "transfer", [
  new Address(ACCOUNT).toScVal(),
  new Address(OTHER).toScVal(),
  nativeToScVal(5n, { type: "i128" }),
]);
const swap = call(ROUTER, "swap", [nativeToScVal(1, { type: "u32" })], [transfer]);
const applyDoc = call(ACCOUNT, "apply_doc", [nativeToScVal("{}", { type: "string" })]);

function preimage(
  invocation: xdr.SorobanAuthorizedInvocation,
  opts: { network?: string; expiration?: number } = {},
): string {
  return xdr.HashIdPreimage.envelopeTypeSorobanAuthorization(
    new xdr.HashIdPreimageSorobanAuthorization({
      networkId: hash(Buffer.from(opts.network ?? Networks.TESTNET)),
      nonce: xdr.Int64.fromString("7"),
      signatureExpirationLedger: opts.expiration ?? 1000,
      invocation,
    }),
  ).toXDR("base64");
}

/** CAP-71's address-bound preimage, as simulation records `addressV2`
 *  credentials (nido#479). */
function preimageV2(
  invocation: xdr.SorobanAuthorizedInvocation,
  opts: { network?: string; expiration?: number; address?: string } = {},
): string {
  return xdr.HashIdPreimage.envelopeTypeSorobanAuthorizationWithAddress(
    new xdr.HashIdPreimageSorobanAuthorizationWithAddress({
      networkId: hash(Buffer.from(opts.network ?? Networks.TESTNET)),
      nonce: 7n,
      signatureExpirationLedger: opts.expiration ?? 1000,
      address: new Address(opts.address ?? ACCOUNT).toScAddress(),
      invocation,
    }),
  ).toXDR("base64");
}

describe("describeAuthTree", () => {
  it("decodes the whole tree, sub-calls included", () => {
    const tree = describeAuthTree(swap, ACCOUNT);
    expect(tree.contract).toBe(ROUTER);
    expect(tree.call).toMatchObject({ kind: "invoke", fn: "swap" });
    expect(tree.children).toHaveLength(1);
    expect(tree.children[0]!.call).toMatchObject({ kind: "transfer", token: TOKEN, to: OTHER, amount: 5n });
  });
});

describe("authContexts", () => {
  it("lists the calls root first, then each sub-call depth first", () => {
    const settle = call(OTHER, "settle", []);
    const batch = call(ROUTER, "batch", [], [swap, settle]);
    expect(authContexts(batch)).toEqual([
      { contract: ROUTER, function: "batch" },
      { contract: ROUTER, function: "swap" },
      { contract: TOKEN, function: "transfer" },
      { contract: OTHER, function: "settle" },
    ]);
  });

  it("refuses a deployment rather than misalign the rest", () => {
    const deploy = new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeCreateContractHostFn(
        new xdr.CreateContractArgs({
          contractIdPreimage: xdr.ContractIdPreimage.contractIdPreimageFromAddress(
            new xdr.ContractIdPreimageFromAddress({
              address: new Address(ACCOUNT).toScAddress(),
              salt: Buffer.alloc(32),
            }),
          ),
          executable: xdr.ContractExecutable.contractExecutableStellarAsset(),
        }),
      ),
      subInvocations: [],
    });
    expect(() => authContexts(call(ROUTER, "deploy", [], [deploy]))).toThrow(/deployment/);
  });
});

describe("authTreeProblem", () => {
  it("allows calls on other contracts", () => {
    expect(authTreeProblem(describeAuthTree(swap, ACCOUNT), ACCOUNT)).toBeUndefined();
  });

  it("refuses a call on the account itself, at the root", () => {
    expect(authTreeProblem(describeAuthTree(applyDoc, ACCOUNT), ACCOUNT)).toMatch(/its own "apply_doc"/);
  });

  it("refuses a call on the account itself nested under another contract", () => {
    const nested = call(ROUTER, "call", [], [call(ACCOUNT, "schedule_upgrade", [])]);
    expect(authTreeProblem(describeAuthTree(nested, ACCOUNT), ACCOUNT)).toMatch(/schedule_upgrade/);
  });

  it("refuses the account's own transfer wrapper", () => {
    const execute = call(ACCOUNT, "execute", [
      new Address(TOKEN).toScVal(),
      nativeToScVal("transfer", { type: "symbol" }),
      nativeToScVal([new Address(ACCOUNT).toScVal(), new Address(OTHER).toScVal(), nativeToScVal(1n, { type: "i128" })]),
    ]);
    expect(authTreeProblem(describeAuthTree(execute, ACCOUNT), ACCOUNT)).toMatch(/"execute"/);
  });

  it("refuses a contract deployment in the account's name", () => {
    const deploy = new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeCreateContractHostFn(
        new xdr.CreateContractArgs({
          contractIdPreimage: xdr.ContractIdPreimage.contractIdPreimageFromAddress(
            new xdr.ContractIdPreimageFromAddress({
              address: new Address(ACCOUNT).toScAddress(),
              salt: Buffer.alloc(32),
            }),
          ),
          executable: xdr.ContractExecutable.contractExecutableWasm(Buffer.alloc(32)),
        }),
      ),
      subInvocations: [],
    });
    expect(authTreeProblem(describeAuthTree(deploy, ACCOUNT), ACCOUNT)).toMatch(/deploy a contract/);
  });
});

describe("reviewAuthEntry", () => {
  it("accepts a Soroban authorization for this network and returns its tree and expiry", () => {
    const res = reviewAuthEntry(preimage(swap, { expiration: 1234 }), ACCOUNT, Networks.TESTNET);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.review.expirationLedger).toBe(1234);
      expect(res.review.tree.children[0]!.call.kind).toBe("transfer");
    }
  });

  it("refuses an authorization for another network", () => {
    const res = reviewAuthEntry(preimage(swap, { network: Networks.PUBLIC }), ACCOUNT, Networks.TESTNET);
    expect(res).toEqual({ ok: false, reason: expect.stringMatching(/different Stellar network/) });
  });

  it("refuses a preimage of another envelope type", () => {
    const other = xdr.HashIdPreimage.envelopeTypeContractId(
      new xdr.HashIdPreimageContractId({
        networkId: hash(Buffer.from(Networks.TESTNET)),
        contractIdPreimage: xdr.ContractIdPreimage.contractIdPreimageFromAddress(
          new xdr.ContractIdPreimageFromAddress({
            address: new Address(ACCOUNT).toScAddress(),
            salt: Buffer.alloc(32),
          }),
        ),
      }),
    ).toXDR("base64");
    expect(reviewAuthEntry(other, ACCOUNT, Networks.TESTNET)).toEqual({
      ok: false,
      reason: expect.stringMatching(/isn't a Soroban authorization entry/),
    });
  });

  it("refuses an unreadable payload", () => {
    expect(reviewAuthEntry("not xdr", ACCOUNT, Networks.TESTNET).ok).toBe(false);
  });

  it("refuses an authorization of a call on the account itself", () => {
    expect(reviewAuthEntry(preimage(applyDoc), ACCOUNT, Networks.TESTNET)).toEqual({
      ok: false,
      reason: expect.stringMatching(/apply_doc/),
    });
  });
});

describe("an ownership proof's shape, from a dApp", () => {
  const PROOF_REFUSED = /shaped like a Nido ownership proof/;

  it("refuses an authorization entry that is this account's own proof", () => {
    const own = Buffer.from(proofPreimage(Networks.TESTNET, ACCOUNT, "00000000000000ff", 1000)).toString("base64");
    expect(reviewAuthEntry(own, ACCOUNT, Networks.TESTNET)).toEqual({ ok: false, reason: expect.stringMatching(PROOF_REFUSED) });
  });

  it("refuses another account's proof, at the root or nested under a call", () => {
    expect(reviewAuthEntry(preimage(proofInvocation(OTHER)), ACCOUNT, Networks.TESTNET)).toEqual({
      ok: false,
      reason: expect.stringMatching(PROOF_REFUSED),
    });
    const nested = call(ROUTER, "swap", [], [proofInvocation(OTHER)]);
    expect(proofShapeProblem(nested)).toMatch(PROOF_REFUSED);
    expect(proofShapeProblem(swap)).toBeUndefined();
  });

  it("refuses a message that carries the proof domain", () => {
    expect(proofMessageProblem(`${PROOF_SIGNING_DOMAIN}anything`)).toMatch(PROOF_REFUSED);
    expect(proofMessageProblem("please sign: Nido ownership proof (v1): and more")).toMatch(PROOF_REFUSED);
    expect(proofMessageProblem("Sign in to app.example")).toBeUndefined();
  });
});

describe("reviewAuthEntry with CAP-71's address-bound preimage", () => {
  it("accepts one that names this account, with the same review as the classic preimage", () => {
    const v2 = reviewAuthEntry(preimageV2(swap, { expiration: 1234 }), ACCOUNT, Networks.TESTNET);
    const v1 = reviewAuthEntry(preimage(swap, { expiration: 1234 }), ACCOUNT, Networks.TESTNET);
    expect(v2.ok).toBe(true);
    expect(v2).toEqual(v1);
  });

  it("refuses one that names another address", () => {
    expect(reviewAuthEntry(preimageV2(swap, { address: OTHER }), ACCOUNT, Networks.TESTNET)).toEqual({
      ok: false,
      reason: expect.stringMatching(/different account/),
    });
    const g = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
    expect(reviewAuthEntry(preimageV2(swap, { address: g }), ACCOUNT, Networks.TESTNET).ok).toBe(false);
  });

  it("refuses one for another network", () => {
    expect(reviewAuthEntry(preimageV2(swap, { network: Networks.PUBLIC }), ACCOUNT, Networks.TESTNET)).toEqual({
      ok: false,
      reason: expect.stringMatching(/different Stellar network/),
    });
  });

  it("hashes to the payload the network checks for the entry's addressV2 credentials", () => {
    // What signAuthEntry signs (the dApp's preimage, hashed as it is) is what
    // the host hands the account's __check_auth for that entry.
    const entry = new xdr.SorobanAuthorizationEntry({
      credentials: xdr.SorobanCredentials.sorobanCredentialsAddressV2(
        new xdr.SorobanAddressCredentials({
          address: new Address(ACCOUNT).toScAddress(),
          nonce: 7n,
          signatureExpirationLedger: 1234,
          signature: xdr.ScVal.scvVoid(),
        }),
      ),
      rootInvocation: swap,
    });
    const signed = hash(Buffer.from(preimageV2(swap, { expiration: 1234 }), "base64"));
    expect(Buffer.from(signed).toString("hex")).toBe(buildAuthHashAt(entry, Networks.TESTNET, 1234).toString("hex"));
  });

  it("refuses a call on the account itself and an ownership proof's shape, as the classic preimage does", () => {
    const applyDoc = call(ACCOUNT, "apply_doc", []);
    expect(reviewAuthEntry(preimageV2(applyDoc), ACCOUNT, Networks.TESTNET).ok).toBe(false);
    expect(reviewAuthEntry(preimageV2(proofInvocation(OTHER)), ACCOUNT, Networks.TESTNET).ok).toBe(false);
  });
});

describe("authEntryExpiryProblem", () => {
  it("accepts an expiry inside the window", () => {
    expect(authEntryExpiryProblem(1100, 1000)).toBeUndefined();
    expect(authEntryExpiryProblem(1000 + AUTH_ENTRY_MAX_LIFETIME_LEDGERS, 1000)).toBeUndefined();
  });

  it("refuses an expired authorization", () => {
    expect(authEntryExpiryProblem(1000, 1000)).toMatch(/expired/);
  });

  it("refuses one valid for longer than the cap", () => {
    expect(authEntryExpiryProblem(1001 + AUTH_ENTRY_MAX_LIFETIME_LEDGERS, 1000)).toMatch(/expires sooner/);
  });
});

describe("accountAuthEntry", () => {
  function entry(address: string): xdr.SorobanAuthorizationEntry {
    return new xdr.SorobanAuthorizationEntry({
      credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
        new xdr.SorobanAddressCredentials({
          address: new Address(address).toScAddress(),
          nonce: xdr.Int64.fromString("1"),
          signatureExpirationLedger: 0,
          signature: xdr.ScVal.scvVoid(),
        }),
      ),
      rootInvocation: swap,
    });
  }

  it("returns the account's own entry", () => {
    const e = entry(ACCOUNT);
    expect(accountAuthEntry([e], ACCOUNT)).toBe(e);
  });

  it("refuses when the first entry belongs to someone else, or there is none", () => {
    expect(() => accountAuthEntry([entry(OTHER)], ACCOUNT)).toThrow(/doesn't ask this account/);
    expect(() => accountAuthEntry([], ACCOUNT)).toThrow(/doesn't ask this account/);
  });
});

describe("renderAuthTree", () => {
  it("renders every level and escapes decoded text", () => {
    const evil = call(ROUTER, "x<img>", [], [transfer]);
    const html = renderAuthTree(describeAuthTree(evil, ACCOUNT), "a <b>consequence</b>");
    expect(html).toContain("x&lt;img&gt;");
    expect(html).not.toContain("<img>");
    expect(html).toContain("Moves");
    expect(html).toContain("a &lt;b&gt;consequence&lt;/b&gt;");
  });

  it("shows an unrecognized call's argument values by position", () => {
    const update = call(ROUTER, "update_message", [
      new Address(OTHER).toScVal(),
      nativeToScVal("hi <b>", { type: "string" }),
    ]);
    const html = renderAuthTree(describeAuthTree(update, ACCOUNT), "c");
    expect(html).toContain("update_message");
    expect(html).toContain("with 2 arguments:");
    expect(html).toMatch(new RegExp(`arg 1</span><code[^>]*>${OTHER.slice(0, 4)}…${OTHER.slice(-4)}</code>`));
    expect(html).toContain("&quot;hi &lt;b&gt;&quot;");
  });
});

describe("opsOutsideTree", () => {
  const G = StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 9));
  /** The transaction /sign/ summarizes, built from the same calls as a tree. */
  function summarize(...ops: xdr.Operation[]) {
    const b = new TransactionBuilder(new Account(G, "1"), { fee: "100", networkPassphrase: Networks.TESTNET });
    ops.forEach((o) => b.addOperation(o));
    return describeTransaction(b.setTimeout(0).build().toXDR(), Networks.TESTNET, ACCOUNT).ops;
  }
  const invoke = (contract: string, fn: string, args: xdr.ScVal[]) =>
    Operation.invokeContractFunction({ contract, function: fn, args });
  const msgArgs = [nativeToScVal("hi", { type: "string" }), new Address(ACCOUNT).toScVal()];

  it("drops a call the tree already shows, so the page lists it once", () => {
    const ops = summarize(invoke(ROUTER, "update_message", msgArgs));
    const tree = describeAuthTree(call(ROUTER, "update_message", msgArgs), ACCOUNT);
    expect(opsOutsideTree(ops, tree)).toEqual([]);
  });

  it("finds the call at any depth of the tree", () => {
    const ops = summarize(invoke(TOKEN, "transfer_from", msgArgs));
    const tree = describeAuthTree(call(ROUTER, "swap", [], [call(TOKEN, "transfer_from", msgArgs)]), ACCOUNT);
    expect(opsOutsideTree(ops, tree)).toEqual([]);
  });

  it("keeps a call whose arguments differ, even when they display the same", () => {
    // Long bytes show only their first and last four bytes, so these two
    // 32-byte values read the same on the page but are different arguments.
    const a = Buffer.alloc(32, 0);
    const b = Buffer.alloc(32, 0);
    b[16] = 1;
    const ops = summarize(invoke(ROUTER, "pay", [xdr.ScVal.scvBytes(a)]));
    const tree = describeAuthTree(call(ROUTER, "pay", [xdr.ScVal.scvBytes(b)]), ACCOUNT);
    expect(ops).toMatchObject([{ kind: "invoke", args: [tree.call.kind === "invoke" ? tree.call.args[0] : "?"] }]);
    expect(opsOutsideTree(ops, tree)).toHaveLength(1);
  });

  it("keeps a call the tree doesn't contain", () => {
    const ops = summarize(invoke(OTHER, "ping", []));
    const tree = describeAuthTree(call(ROUTER, "update_message", msgArgs), ACCOUNT);
    expect(opsOutsideTree(ops, tree)).toMatchObject([{ kind: "invoke", fn: "ping" }]);
  });

  it("keeps recognized and classic operations, which the tree shows less fully or not at all", () => {
    const transferArgs = [new Address(ACCOUNT).toScVal(), new Address(OTHER).toScVal(), nativeToScVal(5n, { type: "i128" })];
    const ops = summarize(
      invoke(TOKEN, "transfer", transferArgs),
      Operation.payment({ destination: G, asset: Asset.native(), amount: "1" }),
    );
    const tree = describeAuthTree(call(TOKEN, "transfer", transferArgs), ACCOUNT);
    expect(opsOutsideTree(ops, tree).map((o) => o.kind)).toEqual(["transfer", "other"]);
  });
});
