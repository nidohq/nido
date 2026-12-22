# @nidohq/wallet-sdk

SEP-43 for Nido accounts, for a dApp's page. Nido accounts are contract (`C…`)
accounts: the SDK opens Nido's signing window on the account's origin for
anything that needs the passkey, and answers the rest itself.

```ts
import { Networks } from '@stellar/stellar-sdk';
import { NidoWallet } from '@nidohq/wallet-sdk';

const nido = new NidoWallet({ base: 'nido.fyi', networkPassphrase: Networks.TESTNET });
const { address } = await nido.getAddress();
const sent = await nido.submitOperations([contractCall.toXDR('base64')], { address });
if ('error' in sent) throw sent.error;
// Later, or after a reload: no window opens.
const status = await nido.getOperationsStatus(sent.requestId); // pending | success | failed
```

Every method resolves with SEP-43's shape: the result, or `{ error }`. The
SDK keeps the connected account and its requests' records in this site's
local storage; where that storage is blocked or full, the methods that need
it answer `-1` (`storage-unavailable`).

The methods that open a window (`getAddress`, `signAuthEntry`,
`submitOperations`) take one at a time: while one waits for its window's
answer, another answers `-3` (`request-in-progress`) at once, with no effect.
Call them one after another, with one `NidoWallet` per page. The other
methods open no window and can run at any time.

| Method | What Nido does |
| --- | --- |
| `getAddress` | Opens Nido's account picker; returns the C address (no `sourceAccount`). |
| `submitOperations` | Opens the signing window, which reviews one contract call, signs the account's authorization with the passkey and submits the transaction from the account's own fee account. Resolves with a `requestId`. |
| `getOperationsStatus` | Answers from this dApp's record of the request and chain data. |
| `signAuthEntry` | Signs an authorization entry preimage and returns the credentials `SCVal` (SEP-45 login uses it). |
| `signTransaction`, `signMessage` | `-5` without a window: a contract account is never a transaction's source and has no message signature. |

For a whole dApp on the SDK, see
[`examples/status-message-dapp`](../../examples/status-message-dapp/README.md):
it connects with `getAddress`, saves a status with `submitOperations` under a
`requestId` it stores first, and shows the request pending, succeeded or
failed from `getOperationsStatus`, after a reload too.

## submitOperations

One `InvokeHostFunction` operation calling a contract, with no source account
and no authorization entries: Nido builds the transaction around it, with the
account's fee account as source, and makes the account's own authorization.
Archived entries the call needs are restored by the call itself. The fee,
inclusion fee included, is capped at `MAX_TRANSACTION_FEE` (1 XLM). A
`preconditions` ledger upper bound is honored: the signed authorization
expires before it. Refused: an upper time bound, a lower time bound still in
the future, a lower ledger bound, and sequence or extra-signer preconditions
(a lower time bound already passed, with no upper one, asks nothing and is
dropped). A memo other than none is refused: a transaction with a
contract call cannot carry one.

`requestId` (1–128 characters; a UUID when omitted) is scoped to the dApp's
origin. An error means the request had no effect, and frees its id.

Before the signed authorization first leaves the window, and again before the
transaction is sent, the window hands the request over to this SDK, which
records it and acknowledges; without the acknowledgement nothing is sent. So
once anything of the request could reach the network, this dApp holds its
`requestId`, even if the window closes. If this dApp's local storage cannot
record the hand-over, nothing is acknowledged or sent, and the call answers
`-1` (`storage-unavailable`).

A window has `WINDOW_TIMEOUT_MS` (5 minutes) to answer. Before a hand-over
the SDK then closes it (`-1`, `timeout`). After one, the window may be
sending, so the SDK never closes it: it waits for the window's answer, or
resolves with the `requestId` once a timeout passes with no new hand-over.
The window follows the transaction and stays open until the user closes it,
or the dApp's next call opens its own request in it.

## getOperationsStatus

- `success` (with `txHash` when known): a transaction Nido sent succeeded, or
  the account's authorization was used in another one.
- `pending`: the signed authorization can still be used, even when every
  transaction Nido sent failed.
- `failed`: the authorization expired (about 20 ledgers after signing) and a
  read taken in time shows it unused.

Final statuses are kept. A request Nido can no longer tell about is `-6`
(`outcome-unknown`); a chain read that fails is `-2`, never `failed`.

## Errors

`code` is SEP-43's; `ext[0]` is `nido:<reason>`, stable for a dApp to branch on.

| Code | Reasons |
| --- | --- |
| `-1` internal | `popup-blocked`, `timeout`, `dapp-unreachable` (the hand-over was not acknowledged), `storage-unavailable` (this site's local storage is blocked or could not be written, a hand-over's record included), `wallet-error` |
| `-2` external service | `rpc-unavailable` (a status read, or the window's review of a request, could not read the network) |
| `-3` invalid request | `no-operations`, `malformed-operation`, `operation-source`, `source-account-credentials`, `operation-auth` (authorization entries the dApp attached), `address-mismatch`, `network-mismatch`, `not-connected`, `malformed-memo`, `memo-not-allowed`, `malformed-preconditions`, `preconditions-expired`, `invalid-request-id`, `duplicate-request-id`, `request-in-progress` (another Nido window of this app is waiting for its answer), `approval-pending` (an earlier window approved this requestId and it never reached this dApp; nothing was sent), `simulation-failed` (the call fails in simulation) |
| `-4` user rejected | `user-rejected`, `window-closed`, `account-switch-requested` (call `getAddress` again) |
| `-5` unsupported | `contract-account-source` and `sign-message-unsupported` (both link to https://nido.fyi/developers), `multiple-operations`, `classic-operation`, `footprint-operation` (a standalone extend-TTL or restore), `unsupported-host-function`, `precondition-unsupported`, `preconditions-too-narrow`, and what the wallet's simulation of the call shows it cannot sign: `source-account-authorization`, `foreign-authorization`, `non-root-authorization`, `no-account-authorization`, `forbidden-invocation` (a call on the account itself, or a deployment in its name); `restore-unavailable` (the RPC asks for a separate restore), `fee-limit`, `fee-account-required` |
| `-6` unknown request | `unknown-request`, `outcome-unknown` |

`-5` means the wallet cannot do this kind of request for a Nido account; `-3`
means the request itself is malformed or conflicts with one already made.
