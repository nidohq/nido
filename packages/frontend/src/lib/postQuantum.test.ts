import { describe, expect, it } from 'vitest';
import { postQuantumOnThisNetwork } from './postQuantum';

describe('postQuantumOnThisNetwork', () => {
  it('is off without a deployment, or one that names no ML-DSA verifier', () => {
    expect(postQuantumOnThisNetwork(undefined)).toBe(false);
    expect(postQuantumOnThisNetwork({ factory: 'C…' })).toBe(false);
    expect(postQuantumOnThisNetwork({ mldsaVerifier: '' })).toBe(false);
  });

  it('is on where the deployment names an ML-DSA verifier', () => {
    expect(
      postQuantumOnThisNetwork({ mldsaVerifier: 'CACOWV5F3DGV2GLGSS2HFV66WFLCHG3Z26X2EAWGV4JVEDDLKZ267I2J' }),
    ).toBe(true);
  });
});
