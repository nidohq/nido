import { describe, expect, it } from "vitest";
import { Account, Address, Keypair, SorobanDataBuilder, StrKey, rpc, xdr } from "@stellar/stellar-sdk";
import { feeAccount, perch } from "@nidohq/passkey-sdk";
import { BUDGET_DEFAULTS, FEE_BUDGET_CONTRACT, MAX_ENTRY_TTL } from "./config";
import {
  onestepEnrollment,
  onestepGrant,
  onestepFundingMinimum,
  onestepPlan,
  prepareOnestep,
  readFactory,
  signedFeeBound,
  steppedReason,
  takesOnestep,
  type FactoryReads,
} from "./onestep";
import { NATIVE_SAC_ID, NETWORK_PASSPHRASE } from "../network";

const FACTORY = StrKey.encodeContract(Buffer.alloc(32, 1));
const ACCOUNT = StrKey.encodeContract(Buffer.alloc(32, 2));
const ACCOUNT_WASM = "ab".repeat(32);
const FEE = Keypair.random().publicKey();
const BUDGET = FEE_BUDGET_CONTRACT || StrKey.encodeContract(Buffer.alloc(32, 3));
const READS: FactoryReads = { feeBudget: BUDGET, manager: null, accountWasmHash: ACCOUNT_WASM, createAndEnrollVersion: 2 };

describe("takesOnestep", () => {
  it("takes one step only where the factory's budget, manager and account are this build's", () => {
    expect(takesOnestep(READS, ACCOUNT_WASM, true, BUDGET)).toBe(true);
    expect(takesOnestep(READS, ACCOUNT_WASM, false, BUDGET)).toBe(false);
    expect(takesOnestep(READS, ACCOUNT_WASM, true, "")).toBe(false);
    expect(takesOnestep({ ...READS, feeBudget: null }, ACCOUNT_WASM, true, BUDGET)).toBe(false);
    expect(takesOnestep({ ...READS, feeBudget: FACTORY }, ACCOUNT_WASM, true, BUDGET)).toBe(false);
    expect(takesOnestep({ ...READS, manager: FACTORY }, ACCOUNT_WASM, true, BUDGET)).toBe(false);
    expect(takesOnestep({ ...READS, accountWasmHash: "cd".repeat(32) }, ACCOUNT_WASM, true, BUDGET)).toBe(false);
    expect(takesOnestep(READS, undefined, true, BUDGET)).toBe(false);
  });
});

describe("steppedReason", () => {
  it("names why setup takes today's steps, and is null exactly when it takes one", () => {
    expect(steppedReason(READS, ACCOUNT_WASM, true, BUDGET)).toBeNull();
    expect(steppedReason(READS, ACCOUNT_WASM, false, BUDGET)).toBe("this build does not pay from a fee account");
    expect(steppedReason(READS, ACCOUNT_WASM, true, "")).toBe("this build does not pay from a fee account");
    expect(steppedReason({ ...READS, feeBudget: null }, ACCOUNT_WASM, true, BUDGET)).toBe(
      "the factory has no fee budget pinned (or predates create_and_enroll)",
    );
    expect(steppedReason({ ...READS, feeBudget: FACTORY }, ACCOUNT_WASM, true, BUDGET)).toBe(
      `the factory's fee budget ${FACTORY} is not this build's ${BUDGET}`,
    );
    expect(steppedReason({ ...READS, manager: FACTORY }, ACCOUNT_WASM, true, BUDGET)).toBe(
      `the factory has a manager (${FACTORY})`,
    );
    expect(steppedReason(READS, undefined, true, BUDGET)).toBe("this build names no account wasm");
    expect(steppedReason({ ...READS, accountWasmHash: "cd".repeat(32) }, ACCOUNT_WASM, true, BUDGET)).toBe(
      `the factory deploys account wasm ${"cd".repeat(32)}, not this build's ${ACCOUNT_WASM}`,
    );
  });
});

describe("readFactory", () => {
  it("reads the budget, the manager and the account hash, and takes a refused read as none", async () => {
    const answers: Record<string, unknown> = {
      fee_budget: BUDGET,
      manager: null,
      account_wasm_hash: Buffer.from(ACCOUNT_WASM, "hex"),
      create_and_enroll_version: 2,
    };
    expect(await readFactory(FACTORY, async (_c, fn) => answers[fn])).toEqual(READS);
    // A factory from before create_and_enroll has no fee_budget: the read is refused.
    const old = await readFactory(FACTORY, async (_c, fn) => (fn === "fee_budget" ? null : answers[fn]));
    expect(old.feeBudget).toBeNull();
  });

  it("takes a factory without create_and_enroll_version for the first one, without the grant", async () => {
    const answers: Record<string, unknown> = { fee_budget: BUDGET, manager: null, account_wasm_hash: Buffer.from(ACCOUNT_WASM, "hex") };
    const reads = await readFactory(FACTORY, async (_c, fn) => answers[fn] ?? null);
    expect(reads.createAndEnrollVersion).toBe(1);
    expect(onestepGrant(reads, 1000)).toBeUndefined();
  });
});

describe("onestepGrant", () => {
  it("asks a version-2 factory for the grant grantToAccount would make: the full amount, to the last ledger an allowance may live", () => {
    // 2^62, and testnet's maxEntryTtl of 3,110,400 ledgers: at ledger 1000
    // the latest expiry the token accepts is 1000 + 3,110,400 - 1.
    expect(onestepGrant({ createAndEnrollVersion: 2 }, 1000)).toEqual({ amount: 4_611_686_018_427_387_904n, expires: 3_111_399 });
    expect(onestepGrant({ createAndEnrollVersion: 1 }, 1000)).toBeUndefined();
  });
});

describe("onestepEnrollment", () => {
  it("opens the entry the Fees page would, for this account and F", () => {
    const c = feeAccount.buildBudgetConfig({
      account: ACCOUNT,
      fee: FEE,
      nativeToken: NATIVE_SAC_ID,
      ledger: 1000,
      maxEntryTtl: MAX_ENTRY_TTL,
      defaults: BUDGET_DEFAULTS,
    });
    expect(onestepEnrollment(ACCOUNT, FEE, 1000)).toEqual({
      fee: FEE,
      cap: c.cap,
      low: c.low,
      target: c.target,
      expires: c.expires,
    });
  });
});

describe("onestepFundingMinimum", () => {
  it("asks for what F keeps, the call once signed with F's bid, and F's grant", () => {
    // A 3.5 XLM call: 5% and 0.05 XLM more once signed (3.725 XLM), then
    // F's 9 XLM keep, its 0.01 XLM bid and its 0.4 XLM grant.
    expect(signedFeeBound(35_000_000n)).toBe(37_250_000n);
    expect(onestepFundingMinimum(35_000_000n)).toBe(131_350_000n);
  });

  it("leaves out F's grant transaction where the call makes the grant", () => {
    expect(onestepFundingMinimum(35_000_000n) - onestepFundingMinimum(35_000_000n, true)).toBe(4_000_000n);
  });

  // nido#489: a hybrid setup measured 4.06 XLM in steps against a fixed
  // 3 XLM; the minimum now follows the simulated call, whatever it costs.
  it("grows with the simulated call, so a costlier setup is funded in full", () => {
    expect(onestepFundingMinimum(40_000_000n) - onestepFundingMinimum(20_000_000n)).toBe(21_000_000n);
  });
});

describe("onestepPlan", () => {
  it("keeps today's steps, without simulating, where the factory does not take one step", async () => {
    let simulated = false;
    const plan = await onestepPlan(false, async () => {
      simulated = true;
      return { resourceFee: 35_000_000n, grants: false };
    });
    expect(plan).toBeNull();
    expect(simulated).toBe(false);
  });

  it("asks for the simulated call's minimum where the factory takes one step", async () => {
    expect(await onestepPlan(true, async () => ({ resourceFee: 35_000_000n, grants: false }))).toBe(131_350_000n);
    expect(await onestepPlan(true, async () => ({ resourceFee: 35_000_000n, grants: true }))).toBe(127_350_000n);
  });

  it("surfaces a failed simulation or a refused auth tree instead of falling back to today's steps", async () => {
    const down = new Error("Simulation failed: rpc unreachable");
    await expect(onestepPlan(true, async () => { throw down; })).rejects.toBe(down);
    const refused = new perch.UnexpectedSetupAuth("approve names another spender");
    await expect(onestepPlan(true, async () => { throw refused; })).rejects.toBe(refused);
  });
});

describe("prepareOnestep", () => {
  const args = {
    factory: FACTORY,
    account: ACCOUNT,
    setupSecret: new Uint8Array(32).fill(1),
    key: new Uint8Array(65).fill(4),
    doc: null,
    enrollment: onestepEnrollment(ACCOUNT, FEE, 1000),
  };
  const call = { ...args, networkPassphrase: NETWORK_PASSPHRASE };

  function inv(contract: string, fn: string, a: xdr.ScVal[], subs: xdr.SorobanAuthorizedInvocation[] = []) {
    return new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
        new xdr.InvokeContractArgs({ contractAddress: new Address(contract).toScAddress(), functionName: fn, args: a }),
      ),
      subInvocations: subs,
    });
  }

  function entry(subs: xdr.SorobanAuthorizedInvocation[]) {
    return new xdr.SorobanAuthorizationEntry({
      credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
        new xdr.SorobanAddressCredentials({
          address: new Address(ACCOUNT).toScAddress(),
          nonce: 7n,
          signatureExpirationLedger: 0,
          signature: xdr.ScVal.scvVoid(),
        }),
      ),
      rootInvocation: inv(FACTORY, "create_and_enroll", perch.createAndEnrollArgs(call), subs),
    });
  }

  const config = feeAccount.configToScVal(perch.enrollmentBudgetConfig(ACCOUNT, NATIVE_SAC_ID, args.enrollment));
  const approve = [
    new Address(ACCOUNT).toScVal(),
    new Address(BUDGET).toScVal(),
    xdr.ScVal.scvI128(new xdr.Int128Parts({ hi: 0n, lo: args.enrollment.cap })),
    xdr.ScVal.scvU32(args.enrollment.expires),
  ];

  function server(auth: xdr.SorobanAuthorizationEntry[]) {
    const sim = {
      _parsed: true,
      id: "1",
      latestLedger: 1000,
      events: [],
      minResourceFee: "35000000",
      transactionData: new SorobanDataBuilder(),
      result: { auth, retval: xdr.ScVal.scvVoid() },
    } as unknown as rpc.Api.SimulateTransactionSuccessResponse;
    return {
      simulateTransaction: async () => sim,
      getAccount: async (a: string) => new Account(a, "5"),
    } as unknown as Pick<rpc.Server, "simulateTransaction" | "getAccount">;
  }

  it("assembles the call once its auth is exactly this setup", async () => {
    if (!FEE_BUDGET_CONTRACT) return; // no fee budget in this build's network
    const good = entry([inv(BUDGET, "open", [config]), inv(NATIVE_SAC_ID, "approve", approve)]);
    const p = await prepareOnestep(server([good]), args, null);
    expect(p.contexts).toBe(3);
    expect(p.resourceFee).toBe(35_000_000n);
    expect(p.latestLedger).toBe(1000);
  });

  it("with a grant, assembles the call once F's own entry approves exactly the grant", async () => {
    if (!FEE_BUDGET_CONTRACT) return;
    const grant = onestepGrant({ createAndEnrollVersion: 2 }, 1000)!;
    const gcall = { ...call, grant };
    const root = (subs: xdr.SorobanAuthorizedInvocation[]) => inv(FACTORY, "create_and_enroll", perch.createAndEnrollArgs(gcall), subs);
    const account = new xdr.SorobanAuthorizationEntry({
      credentials: entry([]).credentials,
      rootInvocation: root([inv(BUDGET, "open", [config]), inv(NATIVE_SAC_ID, "approve", approve)]),
    });
    const fees = (amount: bigint) =>
      new xdr.SorobanAuthorizationEntry({
        credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
        rootInvocation: root([
          inv(NATIVE_SAC_ID, "approve", [
            new Address(FEE).toScVal(),
            new Address(ACCOUNT).toScVal(),
            xdr.ScVal.scvI128(new xdr.Int128Parts({ hi: 0n, lo: amount })),
            xdr.ScVal.scvU32(grant.expires),
          ]),
        ]),
      });
    const p = await prepareOnestep(server([account, fees(grant.amount)]), { ...args, grant }, FEE);
    expect(p.grants).toBe(true);
    expect(p.contexts).toBe(3);
    await expect(prepareOnestep(server([account, fees(grant.amount - 1n)]), { ...args, grant }, FEE)).rejects.toThrow(perch.UnexpectedSetupAuth);
    await expect(prepareOnestep(server([account]), { ...args, grant }, FEE)).rejects.toThrow(perch.UnexpectedSetupAuth);
  });

  it("refuses, before any prompt, a simulation that asks to approve anything else", async () => {
    const other = StrKey.encodeContract(Buffer.alloc(32, 8));
    const elsewhere = entry([inv(BUDGET, "open", [config]), inv(NATIVE_SAC_ID, "approve", [approve[0]!, new Address(other).toScVal(), approve[2]!, approve[3]!])]);
    await expect(prepareOnestep(server([elsewhere]), args, null)).rejects.toThrow(perch.UnexpectedSetupAuth);
  });
});
