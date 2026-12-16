// `configuration()` of accounts from every Perch release Nido has deployed,
// decoded the way the wallet's reads decode it (nidohq/nido#403). The return
// values were recorded on 2026-12-10 from live accounts:
//
// - c135aca, mainnet: the release every mainnet account runs;
// - 603f7d5, testnet: the factory before c135aca;
// - 8672ecc, testnet: today's factory, whose layout the bindings describe.

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { Client as AccountClient } from '@nidohq/perch-account';
import { decodeConfiguration } from '@stellar-registry/perch';
import { xdr } from '@stellar/stellar-sdk';
import { accountClient, decodeStructsByName } from './accountClient.js';

interface Recorded {
  perch: string;
  network: string;
  account: string;
  configuration: string;
}

const { accounts } = JSON.parse(
  readFileSync(new URL('./testdata/configuration-by-release.json', import.meta.url), 'utf8'),
) as { accounts: Recorded[] };
const byRelease = (perch: string) => accounts.find((a) => a.perch === perch)!;

const options = {
  contractId: byRelease('8672ecc').account,
  networkPassphrase: 'Test SDF Network ; September 2015',
  rpcUrl: 'https://soroban-testnet.stellar.org',
};
const stock = new AccountClient(options);
const named = accountClient(options);

const decode = (client: AccountClient, r: Recorded) =>
  decodeConfiguration(client.spec.funcResToNative('configuration', r.configuration) as Record<string, unknown>);

describe('configuration() across Perch releases', () => {
  for (const perch of ['c135aca', '603f7d5']) {
    it(`decodes a ${perch} account, which the positional decoding refuses`, () => {
      const r = byRelease(perch);
      expect(() => decode(stock, r)).toThrow(/is not a map/);

      const config = decode(named, r);
      expect(config.rules.length).toBeGreaterThan(0);
      for (const rule of config.rules) {
        // No `auth_root` on the account: perch-js's "predates it", not "none".
        expect(rule.authRoot).toBeUndefined();
        expect(rule.contract).toMatch(/^C[A-Z2-7]{55}$/);
        expect(rule.signers.length).toBeGreaterThan(0);
      }
      const admin = config.rules.find((rule) => !rule.recovery && rule.contract === r.account);
      expect(admin?.signers[0]).toMatchObject({ kind: 'external' });
      expect(config.infra.docCompiler).toMatch(/^C[A-Z2-7]{55}$/);
    });
  }

  it('decodes an 8672ecc account exactly as the positional decoding does', () => {
    const r = byRelease('8672ecc');
    expect(decode(named, r)).toEqual(decode(stock, r));
    expect(decode(named, r).rules.every((rule) => rule.authRoot === null)).toBe(true);
  });

  it('decodes the same fields whichever order the map holds them in', () => {
    const r = byRelease('8672ecc');
    const val = xdr.ScVal.fromXDR(r.configuration, 'base64');
    const reversed = xdr.ScVal.scvMap([...val.map!].reverse());
    expect(decodeConfiguration(named.spec.funcResToNative('configuration', reversed) as Record<string, unknown>)).toEqual(
      decode(stock, r),
    );
  });

  it('refuses a value missing a field that is not an Option', () => {
    const r = byRelease('8672ecc');
    const val = xdr.ScVal.fromXDR(r.configuration, 'base64');
    const withoutRevision = xdr.ScVal.scvMap(val.map!.filter((e) => e.key.sym.toString() !== 'revision'));
    expect(() => named.spec.funcResToNative('configuration', withoutRevision)).toThrow(/has no field revision/);
  });

  it('leaves a spec it was not installed on positional', () => {
    const other = new AccountClient(options);
    expect(() => decode(other, byRelease('c135aca'))).toThrow(/is not a map/);
    decodeStructsByName(other.spec);
    expect(decode(other, byRelease('c135aca')).rules.length).toBeGreaterThan(0);
  });
});
