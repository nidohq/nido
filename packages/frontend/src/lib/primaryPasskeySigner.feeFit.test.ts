import { beforeEach, describe, expect, it, vi } from "vitest";
import { Contract, Keypair, type Transaction } from "@stellar/stellar-sdk";

const h = vi.hoisted(() => ({
  F: "GD6ROJBYLKQMOW3E7N4M2YBPUHMZD7PL65VRHRMO24BOVSBV5H3BQRSL",
  RELAYER_SOURCE: "GDFJHLAXAUMHA4OWPOB4P7YO72AQR2HMIUYFOXLXE2DZGM633K7HZDQP",
  ACCOUNT: "CADQOBYHA4DQOBYHA4DQOBYHA4DQOBYHA4DQOBYHA4DQOBYHA4DQP5KR",
  /** The source of every simulation, in order. */
  simulatedFrom: [] as string[],
  /** Whether the account's fee account can pay the action's fee. */
  covers: true,
  /** The resource fees `feeAccountCovers` was asked about. */
  asked: [] as bigint[],
}));

vi.mock("@stellar/stellar-sdk", async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import("@stellar/stellar-sdk");
  class Server {
    async getAccount(id: string) {
      return new actual.Account(id, "500");
    }
    async simulateTransaction(tx: Transaction) {
      h.simulatedFrom.push(tx.source);
      return { _parsed: true, latestLedger: 1000, minResourceFee: "53897065", result: { auth: [] } };
    }
  }
  return {
    ...actual,
    rpc: { ...actual.rpc, Server, assembleTransaction: (tx: Transaction) => ({ build: () => tx }) },
  };
});
vi.mock("@nidohq/passkey-sdk", async (importOriginal) => ({
  ...((await importOriginal()) as object),
  getAuthEntry: () => ({}),
  buildAuthHash: () => new Uint8Array(32),
  operationWithoutAuth: (op: unknown) => op,
}));
vi.mock("./network", async (importOriginal) => ({
  ...((await importOriginal()) as object),
  RELAYER_SIM_SOURCE: h.RELAYER_SOURCE,
}));
vi.mock("./submitPath", () => ({ submitPathFor: () => "fee-account", buildPath: () => "relayer" }));
vi.mock("./feeAccount/account", async (importOriginal) => ({
  ...((await importOriginal()) as object),
  enrolledFeeAccount: () => ({ account: h.ACCOUNT, passkey: "ab".repeat(32), record: { v: 1, feeAccount: h.F, source: "local", index: 0 } }),
}));
vi.mock("./feeAccount/submit", async (importOriginal) => ({
  ...((await importOriginal()) as object),
  feeAccountCovers: async (_server: unknown, _fee: unknown, resourceFee: bigint) => {
    h.asked.push(resourceFee);
    return h.covers;
  },
}));

import { prepareInvocation } from "./primaryPasskeySigner";

const { F, RELAYER_SOURCE, ACCOUNT } = h;
import { signatureExpirationOffset } from "./relayerClient";

const operation = new Contract(ACCOUNT).call("apply_doc");

beforeEach(() => {
  h.simulatedFrom = [];
  h.covers = true;
  h.asked = [];
});

describe("prepareInvocation on the fee-account path", () => {
  it("leaves an action whose fee the fee account can pay to the fee account", async () => {
    const p = await prepareInvocation(operation, ACCOUNT);
    expect(p.path).toBe("fee-account");
    expect(p.payer?.record.feeAccount).toBe(F);
    expect(h.asked).toEqual([53_897_065n]);
    expect(h.simulatedFrom).toEqual([F]);
  });

  it("prepares an action the fee account can never pay for the build's own path, with that path's signature window", async () => {
    h.covers = false;
    const p = await prepareInvocation(operation, ACCOUNT);
    expect(p.path).toBe("relayer");
    expect(p.payer).toBeNull();
    expect(p.expirationOffset).toBe(signatureExpirationOffset("relayer"));
    // Simulated again from the relayer's source, before anything is signed.
    expect(h.simulatedFrom).toEqual([F, RELAYER_SOURCE]);
  });

  it("asks nothing of the fee account when the caller names who pays", async () => {
    const payer = Keypair.random();
    const p = await prepareInvocation(operation, ACCOUNT, payer);
    expect(p.path).toBe("classic");
    expect(h.asked).toEqual([]);
    expect(h.simulatedFrom).toEqual([payer.publicKey()]);
  });
});
