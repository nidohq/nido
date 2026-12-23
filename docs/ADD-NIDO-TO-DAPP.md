# Add Nido to a Stellar Wallets Kit dApp

This walkthrough assumes you already have a dApp wired to
[`@creit.tech/stellar-wallets-kit`](https://github.com/Creit-Tech/Stellar-Wallets-Kit)
— a `modules` array, a connect button, and a sign flow. Adding Nido is a small
diff to that setup plus a few smart-account realities to handle.

If you do **not** have the kit yet, start from its
[docs](https://github.com/Creit-Tech/Stellar-Wallets-Kit) and come back here.

## What you get

[`@nidohq/stellar-wallets-kit-module`](../packages/stellar-wallets-kit-module/README.md)
registers a **Nido passkey smart account** as a first-class wallet in the kit's
picker. Your dApp gets Nido alongside Freighter / xBull / Albedo / etc. with no
Nido-specific UI — the same `getAddress` / `signTransaction` calls you already
make.

One constraint to know before you start: **a Nido account is a Soroban smart
account (a C-address contract), not a classic keypair.** It signs Soroban
transactions, messages, and auth entries. It **cannot** be the source/signer of
a classic Stellar operation — there's nothing for a passkey to sign there.

## Step 1 — Install the module

```bash
npm install @nidohq/stellar-wallets-kit-module
```

(`@creit.tech/stellar-wallets-kit` is already a dependency of your dApp.)

## Step 2 — Register the module

Add `NidoModule` to the `modules` array you pass when initialising the kit:

```ts
import { StellarWalletsKit } from '@creit.tech/stellar-wallets-kit';
import { NidoModule } from '@nidohq/stellar-wallets-kit-module';

const TESTNET_PASSPHRASE = 'Test SDF Network ; September 2015';

StellarWalletsKit.init({
  modules: [
    new NidoModule({
      base: import.meta.env.PUBLIC_NIDO_BASE ?? 'https://nido.fyi',
      networkPassphrase: TESTNET_PASSPHRASE,
    }),
    // ...your existing standard modules (Freighter, xBull, Albedo, ...)
  ],
});
```

> Using the older constructor-based kit API (`new StellarWalletsKit({...})`,
> `allowAllModules()`)? Put `new NidoModule({...})` in that same `modules` array
> — the registration is identical. The static `StellarWalletsKit.init(...)` shape
> above matches kit **2.2.x**.

### The `base` value

`base` is the **Nido deployment apex**. The module runs at *your* origin and
can't infer it, so you must supply it. Keep it configurable via env so dev and
prod differ without a code change:

| Environment            | `base` value                       |
| ---------------------- | ---------------------------------- |
| Hosted testnet wallet  | `https://nido.fyi`                 |
| Local wallet dev server| `http://nido.localhost:4321`       |
| Custom deployment      | `https://your-nido-domain.example` |

```dotenv
PUBLIC_NIDO_BASE="https://nido.fyi"
```

## Step 3 — Connect

Your existing connect path works unchanged. When the user picks Nido, the module
opens `<base>/connect/` (the apex account picker), the user chooses one of the
smart accounts on that device, and you get a **C-address** back:

```ts
// Whichever you already use:
const { address } = await StellarWalletsKit.authModal();   // selector modal
// or
const { address } = await StellarWalletsKit.getAddress();  // after setWallet(NIDO_ID)
```

Two behaviors specific to Nido:

- **The picker reopens on every connect** (popup-always). The previously chosen
  address is passed as `previous` so the picker highlights it; a device with
  exactly one matching account auto-confirms without UI. This makes every
  reconnect a chance to switch accounts. Pass `skipRequestAccess: true` to read
  the cached address only (no popup; throws if empty).
- **The C-address is just an identifier** (non-secret). The module caches it in
  *your* origin's `localStorage`.

## Step 4 — Sign and submit

`signTransaction` opens `<account>.<base>/sign/`, runs the passkey ceremony
there (the WebAuthn `rpId` must match the account subdomain), and posts the
signed XDR back. **Your dApp submits it** as usual. The account is a contract
(C-address), so it signs only its authorization entry, never the envelope:
build the transaction with a G account your dApp controls as its source, then
sign it with that account and submit:

```ts
const { signedTxXdr } = await StellarWalletsKit.signTransaction(tx.toXDR(), {
  address,                          // the connected C-address
  networkPassphrase: TESTNET_PASSPHRASE,
});

// Sign signedTxXdr with your source account, then submit it with your RPC client.
```

**Or let Nido submit it.** `signAndSubmitTransaction` (the kit's optional
method) has Nido sign, submit and pay the fee, so your dApp needs no funded
account. It resolves once the transaction has landed:

```ts
const { status, hash } = await StellarWalletsKit.signAndSubmitTransaction(tx.toXDR(), {
  address,
  networkPassphrase: TESTNET_PASSPHRASE,
});
```

An older Nido deployment ignores the sign-only request and submits anyway:
`signTransaction` then resolves with `submitted: true` and the transaction's
hash in `signedTxXdr`. Don't re-broadcast it.

`signMessage` and `signAuthEntry` work the same way (popup + passkey).

**What `signAuthEntry` returns.** A base64url-encoded JSON object; its `type`
depends on the account:

- `nido-webauthn-assertion` (an account with a passkey only): the WebAuthn
  assertion (`publicKey`, `authenticatorData`, `clientData`, `signature`, hex),
  plus `ruleIds` (one rule id per call the entry authorizes: the root call
  first, then sub-calls depth first), `revision` (the account's configuration
  revision, a decimal string) and `verifier` (the passkey's WebAuthn verifier
  contract). You build the account's `AuthPayload` from it with exactly those
  `context_rule_ids`, revision and verifier, or the account refuses the
  signature.
- `nido-auth-payload` (an account with a post-quantum key, the default for new
  accounts where the passkey supports it), with `v: 1`, the format's version:
  `authPayload` is the base64 XDR of the finished `AuthPayload` `ScVal`, with
  both signatures (passkey and ML-DSA) and the rule ids already in it. Set it as
  the entry's signature as is:

  ```ts
  const { type, authPayload } = JSON.parse(atob(signedAuthEntry.replace(/-/g, '+').replace(/_/g, '/')));
  if (type === 'nido-auth-payload') {
    entry.credentials().address().signature(xdr.ScVal.fromXDR(authPayload, 'base64'));
  }
  ```

  For an entry with `addressV2` credentials, set it on `addressV2` instead.

  It is about 5.3 KB larger than the passkey-only result (the ML-DSA public
  key and signature), so leave room for it in the transaction.

**Which rule signs.** `signAuthEntry` chooses rules the way `signTransaction`
does: for each call, a rule scoped to that call's contract, otherwise one that
covers any contract (the admin rule every new Nido account is created with). An
older account with neither needs a rule for your contract first. The wallet
refuses before the passkey prompt, naming the reason, when a call is on the
account itself, when no rule covers a called contract, or when the calls fall
under rules with different signers.

**What the wallet refuses.** Before the passkey prompt, the sign page shows
every call the account would authorize, sub-calls included, and refuses:

- a transaction or auth entry that has the account call one of its own
  functions (`apply_doc`, `execute`, …) or deploy a contract in its name;
- for `signTransaction`: a call on a contract that no rule on the account lets
  the passkey approve. Each call the account authorizes is signed under a rule
  scoped to that call's contract, otherwise under a rule that covers any
  contract: the any-contract admin rule every new Nido account is created
  with, or a separate any-contract rule beside an older account's admin rule
  scoped to the account itself. An older account with neither needs a rule
  for your contract first. The error names the contract. A transaction
  whose calls fall under rules with different signers is refused too;
- a request for a network other than the wallet's (testnet);
- for `signAuthEntry`: anything but a Soroban authorization preimage, or one
  whose `signatureExpirationLedger` is already past or more than 720 ledgers
  (about an hour) ahead. Build auth entries with a short expiry. Send the
  preimage for the entry's own credentials: the classic one
  (`ENVELOPE_TYPE_SOROBAN_AUTHORIZATION`) for `address` credentials, or
  CAP-71's address-bound one (`ENVELOPE_TYPE_SOROBAN_AUTHORIZATION_WITH_ADDRESS`)
  for `addressV2`, which simulation records on current testnet. The
  address-bound one must name the user's account.

**Soroban only.** `signTransaction` expects a Soroban transaction (a single
`InvokeHostFunction` op): it simulates to find the smart account's auth entry,
computes the OZ auth digest, gets a WebAuthn assertion, and injects the passkey
signature. A **classic** Stellar transaction is rejected with a clear error —
build a Soroban invocation instead.

## Step 5 — Handle "use a different account"

The sign ceremony is structurally bound to one account (the `rpId` is that
account's subdomain), so it can't switch in place. The sign page offers **"Use a
different account"**, which makes the sign call reject with an error whose `name`
is `ACCOUNT_SWITCH_REQUESTED` after clearing the cached address. Catch it,
re-connect, rebuild the transaction for the new account, and retry:

```ts
import { ACCOUNT_SWITCH_REQUESTED } from '@nidohq/stellar-wallets-kit-module';

try {
  const { signedTxXdr } = await StellarWalletsKit.signTransaction(tx.toXDR(), {
    address,
    networkPassphrase: TESTNET_PASSPHRASE,
  });
  // submit signedTxXdr
} catch (err) {
  if (err instanceof Error && err.name === ACCOUNT_SWITCH_REQUESTED) {
    const { address: next } = await StellarWalletsKit.authModal();
    // rebuild the tx for `next`, then sign again
  } else {
    throw err;
  }
}
```

`ACCOUNT_SWITCH_REQUESTED` is also exported as the `AccountSwitchRequestedError`
class if you prefer `instanceof`.

## Gotchas

| Symptom | Cause / fix |
| --- | --- |
| Popup never opens | Connect and sign use a popup + `postMessage`. Allow popups for your dApp's origin. |
| "Passkeys unavailable" / `navigator.credentials` undefined | WebAuthn needs a secure context. Serve over HTTPS or `localhost`; plain `http://<hostname>` disables it. |
| Connect picker shows no accounts | Create a Nido account on that same device/browser profile first, then reconnect. |
| Balances 404 / don't load | A C-address is **not** a classic Horizon account — `/accounts/<C…>` 404s. Read native XLM as a Stellar Asset Contract balance over RPC; only classic G-addresses go through Horizon. |
| Classic tx fails to sign | Expected — build a Soroban transaction or auth entry. |
| Local subdomains don't resolve | Run the wallet at `nido.localhost` (accounts at `<c-address>.nido.localhost:4321`) and set `PUBLIC_NIDO_BASE="http://nido.localhost:4321"`. Safari: see the README's "Local development". |

## Full working example

[`examples/status-message-dapp`](../examples/status-message-dapp/README.md) is a
complete React + Vite dApp that registers Nido in the kit picker and signs a
Soroban status-message transaction. Files worth cribbing from:

- `src/util/wallet.ts` — kit init with `NidoModule`, connect/disconnect, and the
  `ACCOUNT_SWITCH_REQUESTED` handling shown above.
- `src/util/moduleOrder.ts` — the "Nido first" ordering helper (unit-tested).
- `src/providers/WalletProvider.tsx` — per-wallet behavior flags (popup-always,
  network detection) for a multi-wallet app.

See also the module's own [README](../packages/stellar-wallets-kit-module/README.md)
for the design rationale (transport, anti-redirect-abuse, kit interface version).

## Session passkeys vs. one tap per transaction

The flow above is **one passkey tap per transaction** — nothing signable on the client, the user confirms
each action.

To let your app make scoped calls without a wallet popup each time, use **session passkeys**: the owner
approves a Perch rule once that names an app-held WebAuthn passkey (an `External` signer) for a contract's
functions; the device then prompts on **every call**, and the passkey's private key never leaves the
authenticator — so nothing in the browser can spend. This is what the example app ships.

Avoid the legacy ed25519 **"session keys"** path, where the app holds a classic `Delegated` key whose
secret sits in `localStorage` and signs silently until expiry. It's easy to inherit from an older scaffold;
migrate to session passkeys if you find yourself on it.

For the error codes you'll meet (`#3002` / `#3014` / `#3223`, the 11-rule cap, the `signAuthEntry` expiry
limit), see [INTEGRATOR-GOTCHAS.md](./INTEGRATOR-GOTCHAS.md).
