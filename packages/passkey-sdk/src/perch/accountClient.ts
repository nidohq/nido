/**
 * The generated `perch-account` client, decoding struct results by field name.
 *
 * stellar-sdk's `Spec` decodes a struct (an `ScVal` map) by position: the
 * i-th map entry becomes the i-th field of the spec. The bindings describe
 * Perch 8672ecc's account, whose `InstalledRule` starts with `auth_root`.
 * Accounts from earlier Perch releases (603f7d5, and c135aca, which every
 * mainnet account runs) return rules without that field, so each value lands
 * one field off and `configuration()` throws (nidohq/nido#403).
 *
 * Contract structs are maps keyed by field name, so this matches each field
 * by its key instead. A field the value doesn't carry is left out when its
 * type is an `Option` (an older account that predates it, as perch-js's
 * `decodeConfiguration` expects for `auth_root`), and is an error otherwise.
 * Keys the spec doesn't know are ignored. Tuple structs keep the SDK's
 * positional decoding.
 */

import { Client as AccountClient } from '@nidohq/perch-account';
import type { contract, xdr } from '@stellar/stellar-sdk';

type Spec = contract.Spec;
type StructUdt = xdr.ScSpecUdtStructV0;

/** The private method of stellar-sdk's `Spec` this replaces. */
interface StructDecoding {
  structToNative(val: unknown, udt: StructUdt): unknown;
}

interface MapScVal {
  type: string;
  value?: { key: { type: string; value: { toString(): string } }; val: xdr.ScVal }[];
}

/** Make `spec` decode named-field structs by field name, in place. Every
 *  method of a client built from `spec` decodes through it. */
export function decodeStructsByName(spec: Spec): void {
  const positional = (spec as unknown as StructDecoding).structToNative.bind(spec);
  (spec as unknown as StructDecoding).structToNative = (val: unknown, udt: StructUdt) => {
    const fields = udt.fields;
    if (fields.some((f) => /^\d+$/.test(f.name.toString()))) return positional(val, udt);
    const map = val as MapScVal;
    if (map.type !== 'scvMap') return positional(val, udt);
    const byName = new Map<string, xdr.ScVal>();
    for (const entry of map.value ?? []) {
      if (entry.key.type === 'scvSymbol') byName.set(entry.key.value.toString(), entry.val);
    }
    const out: Record<string, unknown> = {};
    for (const field of fields) {
      const name = field.name.toString();
      const fieldVal = byName.get(name);
      if (fieldVal === undefined) {
        if ((field.type as unknown as { type: string }).type === 'scSpecTypeOption') continue;
        throw new Error(`${udt.name.toString()} has no field ${name}`);
      }
      out[name] = spec.scValToNative(fieldVal, field.type);
    }
    return out;
  };
}

/** A `perch-account` client for `options.contractId` that reads accounts from
 *  any Perch release whose structs differ only by added or removed fields.
 *  A client without stellar-sdk's `Spec` (a test double) is returned as is. */
export function accountClient(options: ConstructorParameters<typeof AccountClient>[0]): AccountClient {
  const client = new AccountClient(options);
  const spec = (client as { spec?: unknown }).spec;
  if (typeof (spec as Partial<StructDecoding> | undefined)?.structToNative === 'function') {
    decodeStructsByName(spec as Spec);
  }
  return client;
}
