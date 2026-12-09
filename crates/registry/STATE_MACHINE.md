# Account registry: state machine

The wallet's list of the accounts this browser knows, as Milestone 2 of #369
defines it. [`wit/registry.wit`](./wit/registry.wit) is the interface; this
file is what each command does and what must always hold. The core that
implements it does no I/O: the host passes ledger entries in, and storage,
change ordering and proof checking are ports the host supplies (`store`,
`stamper`, `verifier`).

## Records

There is at most one record per key, and the key is the network and the
contract address. A name is never part of the key; the wallet may cache one
as a label elsewhere.

A record holds:

- `key`: the network and the address, parsed and checksum verified. The
  network is `mainnet`, `testnet` or `local`, a standalone network such as a
  quickstart node in end-to-end tests; its passphrase, which every proof's
  payload hashes, is the network's own (`local`: "Standalone Network ;
  February 2017").
- `state`: one of the states below.
- `changed`: the stamp of the change that last wrote the record.
- `removed`: whether the record is a removal marker.

A `pending` record also keeps its setup public key. Outstanding challenges
and the highest stamp counter the store has seen are kept beside the
records. None of these is exported.

### Stamps

A stamp is a device id and a counter, never wall-clock time. Stamps are
ordered by counter, then by device id. The store keeps the highest counter
it has ever seen. That includes the counter of every record in a document
`import` merged, even a record that was ignored or lost the merge. Each
change made by a command other than `import` takes the next stamp from the
`stamper` port, raised if necessary so that its counter is greater than that
highest counter. A change made on this device is therefore newer than every
record it has seen, including imported ones. `import` takes no stamp: each
record it writes keeps the stamp it arrived with.

A device id is at most 64 bytes. A document with a longer one is
`malformed`, and so is a command whose stamp the `stamper` gives a longer
one; nothing is written either way.

### Format

The stored and exported bytes are versioned documents. The stored document
is the export plus the setup public keys, the outstanding challenges and the
highest stamp counter seen.
`export` omits those, and `import` refuses a document that carries any of
them with `malformed`, reading only records. A document whose
version the core does not know is refused with `unsupported-version`, and
bytes that are not a document with `malformed`; neither is ever guessed at
or overwritten.

A stamp counter is at most 2^53 - 1 (9007199254740991, JavaScript's largest
exact integer); a stored document that holds a higher one is `malformed`.
An imported document is held to a lower bound: one with a record counter
above 2^52 is `malformed`. An import therefore raises the highest counter
seen to at most 2^52, which leaves 2^52 - 1 changes on this device after an
import at that bound.

## States

| State | Meaning | Offered to a dApp |
| --- | --- | --- |
| absent | No record for the key. | no |
| `pending` | A setup started in this browser; the host still holds its setup secret. | no |
| `unfinished` | A setup started in this browser; its secret has expired. | no |
| `known` | An account deployed at the address; this browser has not shown it can sign for it. | no |
| `owned-here` | This browser can authorize for the account: it holds a signer the account's own check accepts. | yes |
| `watch-only` | Defined in the format. No command adds one until the login origin exists. | no |
| removed | A removal marker: the record's last state, with `removed` set. | no |

`owned-here`, `known` and `watch-only` are the three kinds of entry #369
names. `owned-here` means "can authorize from this browser", whatever the
signer: a passkey today, and any other key kind the account accepts, such
as a post-quantum key, without the core learning each kind. It is reached
by finishing setup here, by a proof the account's own check accepts, or by
the one-time migration. `pending` and `unfinished` are the setup it requires to stay visible
with a "Finish setup" action.

"Offered to a dApp" means the chooser a dApp opens to connect (`/connect/`):
only `owned-here` records can be picked there. The wallet's own account menu
lists every live record, whatever its state, and the chooser also shows
`pending` and `unfinished` setups with "Finish setup", without offering them.

## Commands

Every command that takes a key first parses the key's address; one that is
not a well-formed contract address answers `invalid-address`. `migrate` and
`import` take many addresses and say below what they do with a bad one.

A command that fails, or that answers `needs-state`, writes nothing. There is
one exception: a `prove` that answers `not-proven` removes its challenge. A
command that changes nothing writes nothing.

A command other than `import` that changes a record writes it with a new
stamp, newer than every stamp the store has seen. `import` keeps each
incoming record's own stamp.

"Deployed" means the snapshot holds the contract instance entry for the
address. "Not deployed" means the snapshot lists that entry's key as absent.
When the snapshot says neither, the command answers `needs-state` with that
key, and the host reads it and runs the command again. A command that reads
a snapshot answers `malformed` if one of its entries is not a ledger entry,
or if it holds the instance entry and also lists its key as absent.

### `reserve(key, setup-public-key)`

| From | To |
| --- | --- |
| absent, removed | `pending` |
| `pending`, the same setup public key | unchanged |
| `pending`, another setup public key | `wrong-state` |
| `unfinished`, `known`, `owned-here`, `watch-only` | `wrong-state` |

A setup public key that is not 32 bytes answers `malformed`. The core stores
the key on the `pending` record. The address derives from the setup key
alone (the factory's `get_c_address`), so one address never legitimately
comes with two setup keys: reserving it again with the same key changes
nothing, and with another key answers `wrong-state`. A later version can
also check that the address derives from the key, without changing the
interface.

### `finish-setup(key, snapshot)`

| From | Deployed | Not deployed |
| --- | --- | --- |
| `pending`, `unfinished` | `owned-here` | `not-deployed` |
| `owned-here` | unchanged | unchanged |
| absent, removed | `unknown-entry` | `unknown-entry` |
| `known`, `watch-only` | `wrong-state` | `wrong-state` |

The evidence is that this store reserved the address and an account is
deployed there. It is not evidence that the account is the one the factory
makes for this setup's passkey; see [Host duties](#host-duties).

### `expire(key)`

| From | To |
| --- | --- |
| `pending` | `unfinished`, without the setup public key |
| `unfinished` | unchanged |
| absent, removed | `unknown-entry` |
| `known`, `owned-here`, `watch-only` | `wrong-state` |

### `issue-challenge(key, entropy, latest-ledger)`

Changes no record. Keeps a single-use challenge for the key, whatever the
key's state, expiring 60 ledgers (about five minutes) after `latest-ledger`.
The nonce is the first 8 bytes of `entropy`; fewer than 8 answers
`malformed`. At most 16 challenges are kept; issuing another drops the one
of those already kept that expires first, never the one just issued.

The challenge's preimage is a Soroban authorization payload for the network:
the account calling its own `execute` on a contract whose id is the SHA-256
of `nido/registry/prove-ownership/v1`, function `prove_ownership`, no
arguments. That id is not derived from any deployer, so no network can hold
a contract there, and the call does nothing anywhere.

### `prove(nonce, proof, snapshot)`

1. A nonce this store did not issue, or has already used, answers
   `unknown-challenge`.
2. A challenge whose expiration ledger is before the snapshot's sequence
   answers `not-proven`.
3. A proof that is not the challenge's own authorization entry (another
   account, nonce, expiry or invocation) answers `not-proven`.
4. Otherwise the core asks the `verifier` port:

| Verdict | Result |
| --- | --- |
| `accepted` | `owned-here`, from any state |
| `refused` | `not-proven` with the verifier's text |
| `needs-state` | `needs-state` with the verifier's keys |
| port error | `verifier-failed` |

An `accepted` verdict uses the challenge up. So do steps 2 and 3 and a
`refused` verdict: each answers `not-proven` and removes the challenge, the
one write a failing command makes. A `needs-state` answer or a port error
leaves it unused, so the host can read more state and try again.

### `note(key, snapshot)`

| From | Deployed | Not deployed |
| --- | --- | --- |
| absent, removed | `known` | `not-deployed` |
| any other state | unchanged | unchanged |

No evidence of ownership: the account exists, nothing more.

### `remove(key)`

| From | To |
| --- | --- |
| any live state | removed |
| removed | unchanged |
| absent | `unknown-entry` |

Removal changes nothing on chain.

### `list(only)`, `export()`

`list` returns live records, in one state if `only` names one. `export`
returns every record and removal marker in the versioned format.

### `import(bytes)`

Merges another registry's export, record by record:

- An incoming live `pending` or `unfinished` record is ignored: a setup
  belongs to the device that started it.
- An incoming live `owned-here` record arrives as `known`.
- A local live `owned-here`, `pending` or `unfinished` record is kept
  whatever arrives, a newer removal marker included: each is a fact about
  this device.
- Otherwise the record with the newer stamp wins, and keeps its own stamp.

The first three rules apply to live records only, and are checked before
any stamps are compared. So a local live `owned-here`, `pending` or
`unfinished` record is kept even against a newer incoming removal marker.
Only after them does the stamp decide: a local removal marker, or a local
live `known` or `watch-only` record, competes by stamp with what arrives,
whatever the incoming record's last state. An incoming marker that wins is
stored as a marker, so it never reads as live.

A document with any record that does not parse, a bad address included, is
refused whole with `malformed`, and nothing is merged.

The store's highest counter rises to the highest counter in the document,
whether or not the merge changes any record.

Returns the records the merge changed. Checking who made an export is
Milestone 3 (#373); this merge trusts the bytes it is given.

### `migrate(legacy, held)`

The one-time move from the Milestone 1 lists, and the one place the host's
word is taken: `held` names the legacy entries this browser can authorize
for, because it holds a signer for them (in the wallet today, the account's
passkey record). For each legacy entry whose key has no record, live or
removed:

| Legacy entry | Result |
| --- | --- |
| `account`, key in `held` | `owned-here` |
| `account`, key not in `held` | dropped, no record |
| `pending`, setup public key of 32 bytes | `pending` |
| `pending`, any other setup public key | `unfinished` |
| `unfinished` | `unfinished` |

A legacy entry or `held` key whose address does not parse is skipped: it is
neither migrated nor an error. Nothing else is skipped. A `pending` entry
with a bad setup public key becomes `unfinished`, so the setup stays visible.

A key that already has a record is left alone. Running `migrate` again, or
with the lists of several origins, adds only what is still missing.

A key listed as an `account` entry is decided by that entry alone: in `held`
it becomes `owned-here`, not in `held` it is dropped, and its `pending` and
`unfinished` entries are ignored either way. Of a key's setup entries, a
`pending` one is taken before an `unfinished` one.

## Invariants

1. **Network.** Every record carries its network, and there is at most one
   record per network and address.
2. **Owned here.** A record becomes `owned-here` only through `finish-setup`,
   an accepted `prove`, or `migrate` with the key in `held`.
3. **Import.** `import` never produces a live `owned-here`, `pending` or
   `unfinished` record, and never changes one.
4. **Chooser.** The chooser offers only live `owned-here` records.
5. **Removal.** A removal leaves a marker. Only a newer change overrides it:
   a later command on this device, or an imported record with a newer
   stamp. `migrate` never overrides a marker.
6. **No secrets.** The core never receives a setup secret or passkey
   material, and an export holds only keys, states, stamps and markers.
7. **Addresses.** Every stored address is a checksum-verified contract
   address in its canonical form.
8. **Stamps rise.** Every change made by a command other than `import` has a
   stamp newer than every stamp the store has seen, including the stamps of
   imported records that were ignored or lost the merge. `import` keeps each
   incoming record's own stamp.
9. **No partial writes.** A command that fails or answers `needs-state`
   leaves the store as it was, with one exception: a `prove` that answers
   `not-proven` removes its challenge.
10. **Merge.** Merging is independent of order, and merging the same export
    twice changes nothing the second time.

## Host duties

What the core leaves to the wallet:

- Pass every address in its canonical upper-case form; the core refuses any
  other spelling.
- Keep the setup secret, delete it 30 minutes after setup starts (#369), then
  call `expire`.
- Read the ledger entries a command names in `needs-state`, and run it again.
- Ask an account's own origin whether this browser holds a signer for it
  (in the wallet today, its passkey record), to fill `held` for `migrate`.
- Until the core can tell, check before `finish-setup` that the deployed
  account is the one the factory makes for this setup's passkey, as
  Milestone 1 does. In the wallet, the apex's hand-off page makes that check
  itself; for a setup reported through the storage bridge, the account origin
  made it before reporting (`verifyNewNidoAccount`, then `activateAccount`),
  and the bridge accepts only an origin's own account.
- Offer only `owned-here` records in the chooser.
- Make the stamper's device id unique to this browser: generate it from
  fresh randomness on first use, and never copy it to another browser. A
  cloned profile or restored storage that carries the id lets two browsers
  stamp two different changes alike; the merge still settles them the same
  way everywhere (by content), but one change then silently hides the
  other.
