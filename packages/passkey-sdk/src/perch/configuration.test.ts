// `configuration()` as the bindings return it, decoded with a rule scoped to
// no one contract: the `Default` context type Perch reports for its
// any-contract scope, which perch-js's own decoder refuses.

import { describe, expect, it } from 'vitest';
import { StrKey } from '@stellar/stellar-sdk';
import { decodeConfiguration } from '@stellar-registry/perch';
import { decodeAccountConfiguration } from './account.js';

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

describe('decodeAccountConfiguration', () => {
  const admin = rule(0, 'admin', { tag: 'CallContract', values: [ACCOUNT] });
  const anyContract = rule(4, 'admin-any', { tag: 'Default', values: undefined });

  it('decodes a Default rule as scoped to no one contract', () => {
    const config = decodeAccountConfiguration(raw([admin, anyContract]));
    expect(config.rules.map((r) => [r.id, r.name, r.contract])).toEqual([
      [0, 'admin', ACCOUNT],
      [4, 'admin-any', null],
    ]);
    expect(config.rules[1]!.signers).toEqual([{ kind: 'external', verifier: VERIFIER, key: Uint8Array.from(KEY) }]);
    expect(config.revision).toBe(3n);
  });

  it('agrees with perch-js where perch-js decodes', () => {
    expect(decodeAccountConfiguration(raw([admin]))).toEqual(decodeConfiguration(raw([admin])));
    expect(() => decodeConfiguration(raw([admin, anyContract]))).toThrow(/context type Default/);
  });
});
