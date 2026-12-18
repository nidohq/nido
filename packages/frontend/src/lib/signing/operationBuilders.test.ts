/**
 * Round-trip tests for buildOperation: descriptor → xdr.Operation → OpSummary.
 *
 * Network access: the `register` and `add-context-rule` / `remove-context-rule`
 * branches call fetchRegistryAddress and (for add/remove) SmartAccountClient
 * which simulates against RPC. In the jsdom test environment there is no live
 * network, so:
 *
 *   - `register`: fetchRegistryAddress falls back to the hardcoded
 *     REGISTRY_FALLBACKS["name-registry"] address when the RPC is unreachable,
 *     so buildOperation returns a valid xdr.Operation without any mock needed.
 *
 *   - `add-context-rule` / `remove-context-rule`: DOC-ONLY — both branches
 *     THROW offline (the account has no general rule mutators), which IS
 *     the unit-tested behavior below: the regression guard against the
 *     legacy delegate flow emitting a per-rule install (the live
 *     Error(Contract, #19) failure).
 *
 *   - `transfer`: buildSendOperation is pure (no network), so the round-trip
 *     test runs without any mock.
 */

import { describe, it, expect, vi } from "vitest";
import { buildOperation } from "./operationBuilders";
import { describeOperation } from "../transfer/txSummary";
import { fetchRegistryAddress } from "../policyChainFetch";
import { Address, scValToNative, xdr } from "@stellar/stellar-sdk";
import { invokeContractOf } from "../testXdr";

const C1 = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4";
// Valid C-addresses for token and recipient in transfer tests.
// CBQKB6… is the testnet factory address (known-good C-address from REGISTRY_FALLBACKS).
// CDVVRZ… is the testnet name-registry address (also from REGISTRY_FALLBACKS).
const TOKEN = "CBQKB6GYPO7P2CGDKN7KYLEFEBBN6FY5NXZJ7HNR43ZK2DDOU5N7NCV5";
const TO = "CDVVRZAVXTUQLS5LCGUP3H26RGOIUFKNE2UEJ6CAWYMBWY5LNORF6POX";

describe("buildOperation", () => {
  describe("register", () => {
    it("builds a register op that decodes to a name-register summary", async () => {
      // fetchRegistryAddress will fail to reach RPC in jsdom and fall back to
      // REGISTRY_FALLBACKS["name-registry"] (a valid testnet C-address).
      // Console.warn is expected — suppress it so test output stays clean.
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const op = await buildOperation({ type: "register", name: "alice" }, C1);
        // The register decode is only trusted for the configured name registry,
        // which is the very contract buildOperation targets — pass it so the op
        // reads as the name registration it is.
        const nameRegistry = await fetchRegistryAddress("name-registry");
        const summary = describeOperation(op, C1, nameRegistry);
        expect(summary).toMatchObject({ kind: "name-register", account: C1, name: "alice" });
      } finally {
        warnSpy.mockRestore();
      }
    });

    it("refuses a reserved name before touching the network", async () => {
      await expect(buildOperation({ type: "register", name: "test" }, C1)).rejects.toThrow(/can't be claimed/);
      await expect(buildOperation({ type: "register", name: "status-message" }, C1)).rejects.toThrow(/can't be claimed/);
    });
  });

  describe("transfer", () => {
    it("builds a transfer op that decodes to a transfer summary", async () => {
      const amountRaw = "10000000"; // 1 XLM in stroops
      const op = await buildOperation(
        { type: "transfer", token: TOKEN, to: TO, amountRaw },
        C1,
      );
      const summary = describeOperation(op, C1);
      expect(summary).toMatchObject({
        kind: "transfer",
        token: TOKEN,
        from: C1,
        to: TO,
        amount: BigInt(amountRaw),
      });
    });

    it("accepts bigint-as-string amountRaw", async () => {
      const op = await buildOperation(
        { type: "transfer", token: TOKEN, to: TO, amountRaw: "99999999999" },
        C1,
      );
      const summary = describeOperation(op, C1);
      expect(summary).toMatchObject({ kind: "transfer", amount: 99999999999n });
    });
  });

  describe("doc-only guards (regression: no legacy mutator escapes)", () => {
    it("refuses the add-context-rule descriptor with doc-only guidance", async () => {
      await expect(
        buildOperation(
          {
            type: "add-context-rule",
            target: TOKEN,
            signerPublicKeyHex: "04" + "b0".repeat(64),
            verifierAddress: TO,
            validUntil: 5145276,
            limit: null,
            label: "session-key",
          },
          C1,
        ),
      ).rejects.toThrow(/doc-only.*apply_doc/);
    });

    it("refuses the remove-context-rule descriptor with doc-only guidance", async () => {
      await expect(
        buildOperation({ type: "remove-context-rule", ruleId: 3, target: TOKEN }, C1),
      ).rejects.toThrow(/doc-only/);
    });
  });

  describe("apply-policy-doc", () => {
    // The apply path ends in a network simulation (SmartAccountClient), so
    // like add-context-rule the happy path is not unit-tested here. The
    // OFFLINE guard IS: a doc that doesn't parse throws before any client
    // is constructed.
    it("refuses malformed doc JSON", async () => {
      await expect(
        buildOperation(
          { type: "apply-policy-doc", docJson: "{\"nope\":true}", expectedRevision: "5" },
          C1,
        ),
      ).rejects.toThrow();
    });

    // A request without `expectedRevision` is refused offline, never rebound
    // to the revision read at signing time.
    it("refuses a request missing expected_revision offline", async () => {
      const missingRevision = { type: "apply-policy-doc", docJson: "{}" } as unknown as Parameters<
        typeof buildOperation
      >[0];
      await expect(buildOperation(missingRevision, C1)).rejects.toThrow(/expected_revision/);
    });
  });

  describe("register — dispatches correctly", () => {
    it("returns an invokeHostFunction xdr.Operation", async () => {
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const op = await buildOperation({ type: "register", name: "bob" }, C1);
        // Verify it's a proper XDR operation with an invokeHostFunction body.
        expect(op).toBeInstanceOf(xdr.Operation);
        expect(op.body.type).toBe("invokeHostFunction");
        const ic = invokeContractOf(op);
        // Through the account's own `execute`: its admin rule covers nothing else.
        expect(Address.fromScAddress(ic.contractAddress).toString()).toBe(C1);
        expect(ic.functionName.toString()).toBe("execute");
        expect(ic.args.map((v) => scValToNative(v))).toEqual([
          await fetchRegistryAddress("name-registry"),
          "register",
          [C1, "bob"],
        ]);
      } finally {
        warnSpy.mockRestore();
      }
    });
  });
});
