// The ledger evidence the registry core asks for: the host reads the entries
// it names and passes them in, untouched. The core never reaches the network.

import { Address, rpc, xdr } from "@stellar/stellar-sdk";
import type { LedgerSnapshot } from "@nidohq/registry/types";

/**
 * The stellar-xdr LedgerKey of the contract instance at `contractId`. The
 * core builds the same key itself (`ledger::instance_key` in
 * crates/registry) and compares the two byte for byte;
 * apexList.test.ts pins them equal.
 */
export function instanceKey(contractId: string): Uint8Array {
  const key = xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: Address.fromString(contractId).toScAddress(),
      key: xdr.ScVal.scvLedgerKeyContractInstance(),
      durability: xdr.ContractDataDurability.persistent,
    }),
  );
  return new Uint8Array(key.toXDR());
}

/** Reads `keys` (stellar-xdr LedgerKey bytes) and reports each as present or absent. */
export async function readLedgerSnapshot(rpcUrl: string, keys: Uint8Array[]): Promise<LedgerSnapshot> {
  const ledgerKeys = keys.map((k) => xdr.LedgerKey.fromXDR(Buffer.from(k)));
  const answer = await new rpc.Server(rpcUrl).getLedgerEntries(...ledgerKeys);
  const found = new Set(answer.entries.map((e) => e.key.toXDR("base64")));
  return {
    protocolVersion: 0,
    sequence: answer.latestLedger,
    closeTime: 0n,
    entries: answer.entries.map((e) => ({
      entryXdr: new Uint8Array(
        new xdr.LedgerEntry({
          lastModifiedLedgerSeq: e.lastModifiedLedgerSeq ?? 0,
          data: e.val,
          ext: xdr.LedgerEntryExt.v0(),
        }).toXDR(),
      ),
      liveUntilLedger: e.liveUntilLedgerSeq,
    })),
    absentKeys: ledgerKeys.filter((k) => !found.has(k.toXDR("base64"))).map((k) => new Uint8Array(k.toXDR())),
  };
}
