// The ledger evidence the registry core asks for: the host reads the entries
// it names and passes them in, untouched. The core never reaches the network.

import { rpc, xdr } from "@stellar/stellar-sdk";
import type { LedgerSnapshot } from "@nidohq/registry/types";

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
          ext: new xdr.LedgerEntryExt(0),
        }).toXDR(),
      ),
      liveUntilLedger: e.liveUntilLedgerSeq,
    })),
    absentKeys: ledgerKeys.filter((k) => !found.has(k.toXDR("base64"))).map((k) => new Uint8Array(k.toXDR())),
  };
}
