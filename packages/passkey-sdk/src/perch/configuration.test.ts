// `configuration()` as the bindings return it, decoded with a rule scoped to
// no one contract: the `Default` context type Perch reports for its
// any-contract admin rule. `readConfiguration` decodes with the pinned
// perch-js, which must report such a rule as `contract: null` (perch-js 0.5.0
// refused it, and Nido carried a decoder shim until the pin moved).

import { describe, expect, it } from 'vitest';
import { StrKey } from '@stellar/stellar-sdk';
import { decodeConfiguration } from '@stellar-registry/perch';

const ACCOUNT = StrKey.encodeContract(Buffer.alloc(32, 1));
const VERIFIER = StrKey.encodeContract(Buffer.alloc(32, 2));
const KEY = Buffer.alloc(65, 4);

const rule = (id: number, name: string, context_type: { tag: string; values?: unknown }) => ({
  id,
  recovery: false,
  name,
  context_type,
  valid_until: undefined,
  signers: [{ tag: 'External', values: [VERIFIER, KEY] }],
  policies: [],
});

const raw = (rules: unknown[]) => ({
  revision: 3n,
  doc_hash: undefined,
  rules,
  recovery_controller: undefined,
  recovery_rule: undefined,
  gate: [],
  recovery_generation: 0n,
  infra: { doc_compiler: 'C1', interpreter: 'C2', spending_limit: 'C3' },
});

describe('decodeConfiguration (the pinned perch-js)', () => {
  const admin = rule(0, 'admin', { tag: 'Default', values: undefined });
  const selfAdmin = rule(4, 'admin-self', { tag: 'CallContract', values: [ACCOUNT] });

  it('decodes a Default rule as scoped to no one contract', () => {
    const config = decodeConfiguration(raw([admin, selfAdmin]));
    expect(config.rules.map((r) => [r.id, r.name, r.contract])).toEqual([
      [0, 'admin', null],
      [4, 'admin-self', ACCOUNT],
    ]);
    expect(config.rules[0]!.signers).toEqual([{ kind: 'external', verifier: VERIFIER, key: Uint8Array.from(KEY) }]);
    expect(config.revision).toBe(3n);
  });
});
