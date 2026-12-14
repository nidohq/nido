import { describe, expect, it, vi } from 'vitest';
import { perch } from '@nidohq/passkey-sdk';
import { verifierRegistryId } from '@stellar-registry/perch';
import { publishedMlDsaVerifier } from './registry';

/** What testnet's perch/verifiers returns for perch-mldsa-verifier@0.2.0. */
const PUBLISHED = 'a5f7b4e82219d386bdf33611b43706295ea243a6b8e35d27b3a793966f9c3a7c';

describe('the network gate for hybrid accounts', () => {
  it("opens on testnet: the record's verifier is published there, at the recorded address", async () => {
    const fetchHash = vi.fn(async () => PUBLISHED);
    expect(await publishedMlDsaVerifier(perch.TESTNET.network, perch.TESTNET, fetchHash)).toEqual({
      verifier: perch.TESTNET.mldsaVerifier,
      verifierName: 'perch-mldsa-verifier@0.2.0',
    });
    expect(fetchHash).toHaveBeenCalledWith(verifierRegistryId(perch.TESTNET.network), 'perch-mldsa-verifier', '0.2.0');
  });

  it('stays shut on mainnet, whose record names no ML-DSA verifier, without reading the chain', async () => {
    const fetchHash = vi.fn(async () => PUBLISHED);
    expect(await publishedMlDsaVerifier(perch.MAINNET.network, perch.MAINNET, fetchHash)).toBeNull();
    expect(await publishedMlDsaVerifier(perch.MAINNET.network, undefined, fetchHash)).toBeNull();
    expect(fetchHash).not.toHaveBeenCalled();
  });

  it('stays shut while the version is unpublished, or the read fails', async () => {
    const unpublished = vi.fn(async () => {
      throw new Error('simulateView fetch_hash: HostError: Error(Contract, #1)');
    });
    expect(await publishedMlDsaVerifier(perch.TESTNET.network, perch.TESTNET, unpublished)).toBeNull();
  });

  it('stays shut when the registry publishes other code under that name', async () => {
    const fetchHash = vi.fn(async () => 'ff'.repeat(32));
    expect(await publishedMlDsaVerifier(perch.TESTNET.network, perch.TESTNET, fetchHash)).toBeNull();
  });
});
