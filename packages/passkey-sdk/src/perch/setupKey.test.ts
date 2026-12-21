import { Buffer } from 'buffer';
import { Keypair, Networks, StrKey } from '@stellar/stellar-sdk';
import { describe, expect, it } from 'vitest';
import {
  setupBindingDigest,
  setupEnrollBindingDigest,
  setupPublicKey,
  signSetupBinding,
  signSetupEnrollBinding,
} from './setupKey';

const FACTORY = StrKey.encodeContract(Buffer.alloc(32, 7));
const KEY = new Uint8Array(65).fill(4);
const SECRET = new Uint8Array(32).fill(1);

describe('setup key', () => {
  // The factory's own computation of the same message
  // (contracts/factory `the_binding_message_is_pinned`).
  it("signs the factory's binding message", () => {
    expect(setupBindingDigest(Networks.TESTNET, FACTORY, KEY).toString('hex')).toBe(
      '793c7c4bc48f6158c2edd30df3657752b6dc540fb7457e043cd5727d33c0e12c',
    );
  });

  // The factory accepts exactly this signature
  // (contracts/factory `the_wallets_setup_signature_creates_the_account`).
  it('signs with the key whose public half fixes the address', () => {
    const pk = setupPublicKey(SECRET);
    const sig = signSetupBinding(SECRET, Networks.TESTNET, FACTORY, KEY);
    expect(pk.toString('hex')).toBe('8a88e3dd7409f195fd52db2d3cba5d72ca6709bf1d94121bf3748801b40f6f5c');
    expect(sig.toString('hex')).toBe(
      '0e52483241d7fa56f55b04231fedc9794b2e014881b066471d112f02789deba3' +
        'f3f6e6c1a042e1ff8d5322c4c36c023e14668b3e22b1f9b9e85102d12cf64001',
    );
    const verifier = Keypair.fromPublicKey(StrKey.encodeEd25519PublicKey(pk));
    expect(verifier.verify(setupBindingDigest(Networks.TESTNET, FACTORY, KEY), sig)).toBe(true);
  });

  it('binds the passkey, the factory, and the network', () => {
    const digest = setupBindingDigest(Networks.TESTNET, FACTORY, KEY).toString('hex');
    const otherFactory = StrKey.encodeContract(Buffer.alloc(32, 8));
    expect(setupBindingDigest(Networks.TESTNET, FACTORY, new Uint8Array(65).fill(5)).toString('hex')).not.toBe(digest);
    expect(setupBindingDigest(Networks.TESTNET, otherFactory, KEY).toString('hex')).not.toBe(digest);
    expect(setupBindingDigest(Networks.PUBLIC, FACTORY, KEY).toString('hex')).not.toBe(digest);
  });

  // The factory's own computation of `create_and_enroll`'s binding
  // (contracts/factory `the_enroll_binding_message_is_pinned`), and the
  // signature it accepts
  // (`the_wallets_enroll_signature_creates_and_enrolls_the_account`).
  it("signs create_and_enroll's binding message", () => {
    const digest = setupEnrollBindingDigest(Networks.TESTNET, FACTORY, KEY);
    expect(digest.toString('hex')).toBe('efd95bbfa8b4bb3fdf31d62ae4e0c1eba22b2e43b710df3c80e715c9570d358b');
    const sig = signSetupEnrollBinding(SECRET, Networks.TESTNET, FACTORY, KEY);
    expect(sig.toString('hex')).toBe(
      'c2754357abd9b2c8d513f2e89deaede449c28ea22f61d864a3b58ebd976f38e7' +
        '326c603f94e7a3443449568bcdecd696e25d05fc77247b81dd80e07257e2890a',
    );
  });

  // A signature over one entry point's binding is not one over the other's.
  it("keeps create_account's and create_and_enroll's bindings apart", () => {
    expect(setupEnrollBindingDigest(Networks.TESTNET, FACTORY, KEY).toString('hex')).not.toBe(
      setupBindingDigest(Networks.TESTNET, FACTORY, KEY).toString('hex'),
    );
  });
});
