/** XDR readers shared by tests, for stellar-sdk 17's property-and-variant API. */
import { xdr } from "@stellar/stellar-sdk";

/** The contract call an invoke-host-function operation makes. */
export function invokeContractOf(op: xdr.Operation): xdr.InvokeContractArgs {
  const host = xdr.expectUnionVariant(op.body, "invokeHostFunction").invokeHostFunctionOp.hostFunction;
  return xdr.expectUnionVariant(host, "hostFunctionTypeInvokeContract").invokeContract;
}

/** `v`'s map entries (it must be an `scvMap`). */
export function mapOf(v: xdr.ScVal): xdr.ScMapEntry[] {
  return xdr.expectUnionVariant(v, "scvMap").map ?? [];
}

/** A map entry's symbol key. */
export function symKey(e: xdr.ScMapEntry): string {
  return xdr.expectUnionVariant(e.key, "scvSymbol").sym.toString();
}

/** `v`'s u32 (it must be an `scvU32`). */
export function u32Of(v: xdr.ScVal): number {
  return xdr.expectUnionVariant(v, "scvU32").u32;
}
