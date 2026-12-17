/**
 * `/security/recover/`: getting back into a Nido after losing its passkey.
 *
 * Runs on the account's own subdomain, because the new passkey's WebAuthn
 * RP id is that hostname. The flow follows Perch's state machine:
 *
 * 1. Create a new passkey here; for a ZK mode also a new recovery kit
 *    (the completion spends the old credential's nullifier).
 * 2. Open a lost-key attempt (permissionless) declaring the replacement:
 *    the new passkey takes the lost one's signer slot.
 * 3. Evidence: friends approve from their own Nidos (links carry the
 *    replacement; each friend's page shows the new passkey's check code to
 *    compare with the one shown here), and/or prove with the old recovery
 *    kit here.
 * 4. Once authorized, wait out the delay (counted in ledgers), then complete:
 *    anyone may submit the account's compiler-derived target through the
 *    zero-signer recovery rule.
 *
 * 5. On a build with the fee account, the replaced passkey's fee account
 *    may still have budget entries that can refill it: if so the page
 *    marks a move pending and sends the owner to the Fees page, which
 *    moves the fee account to the new passkey
 *    (`moveFeeAccount`, `lib/feeAccount/enroll.ts`).
 *
 * `compromise` (my passkey was stolen) is the same with the enrolled
 * baseline as the source; it needs the baseline published, which the
 * settings page does at enrollment.
 *
 * Opening an attempt is permissionless and several attempts can be open at
 * once, so the page only proves, links, or adopts a passkey for an attempt
 * that declares exactly the replacement set it opened (`ownAttemptProblem`).
 */

import { buf2hex, parseRegistration, perch, saveCredential, nidoKey, type PolicyDoc } from '@nidohq/passkey-sdk';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js';
import { scValToNative } from '@stellar/stellar-sdk';
import { esc } from '../html.js';
import { toast } from '../toast.js';
import { latestLedger, readRecoveryState, recoveryClient, submitOpen } from './chain.js';
import { perchDeployment, requireDeployment } from './deployment.js';
import {
  condition,
  findOwnAttempt,
  ledgersToText,
  MODE_TEXT,
  ownAttemptProblem,
  passkeyCheckCode,
  replacementsFromWire,
  replacementsToWire,
  SECONDS_PER_LEDGER,
  type RecoveryKit,
  type WireReplacements,
} from './model.js';
import { busy, card, el, errorText, guardianLinks, kitInput } from './ui.js';
import { kitFile, newRecoveryKit, proveWithKit } from './zk.js';
import { deriveRecoveryKey, pqSlotFor, recoveryReplacements, recoverySlots } from './hybridRecovery.js';
import { withPrfRequest } from '../newAccount/hybridSetup.js';
import { DERIVATION_V1, mainKeyRecord, NoPrf, PrfMismatch, saveMainKeyRecord } from '../pqKey/derive.js';
import { currentUserAgent, prfCreateGoesToSecurityKeys, prfEvalExtension, prfResult } from '../pqKey/prf.js';
import { feeAccountEnabled } from '../feeAccount/config.js';
import { feeAccountToMove } from '../feeAccount/recovery.js';

/** What survives a reload while friends approve: the new passkey and the
 *  attempt it belongs to. The new kit's secret is only ever in the file the
 *  user downloaded. */
interface Pending {
  action: 'lost-key' | 'compromise';
  attemptId?: string;
  credentialId: string;
  publicKey: string;
  replacements: WireReplacements;
  /** A hybrid account's new derived ML-DSA key (#422): what this device
   *  records once the recovery completes, so it signs with the key the
   *  account then holds. No secret: the key is derived again at signing. */
  pq?: { commitment: string; verifier: string; verifierName: string };
}

const key = (account: string) => nidoKey(`recover:${account}`);

function loadPending(account: string): Pending | undefined {
  try {
    const raw = localStorage.getItem(key(account));
    return raw ? (JSON.parse(raw) as Pending) : undefined;
  } catch {
    return undefined;
  }
}

function savePending(account: string, p: Pending | undefined): void {
  if (p) localStorage.setItem(key(account), JSON.stringify(p));
  else localStorage.removeItem(key(account));
}

const b64u = (b: Uint8Array) =>
  btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const fromB64u = (s: string) =>
  Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4)), (c) =>
    c.charCodeAt(0),
  );

export async function mountRecover(root: HTMLElement, account: string | null): Promise<void> {
  if (!account) {
    root.append(el('p', { class: 'mut' }, 'Open this page at your Nido’s address (yourname.nido.fyi) to recover it.'));
    return;
  }
  if (!perchDeployment()) {
    root.append(
      el('div', { class: 'alert', role: 'note' }, 'Recovery is not deployed on this network yet.'),
    );
    return;
  }
  const state = await readRecoveryState(account);
  const s = state.summary;
  if (!s) {
    root.append(card('Recovery', '<p style="margin:0;">This Nido has no recovery set up, so it cannot be recovered.</p>'));
    return;
  }
  root.append(
    card('How this Nido recovers', `<p style="margin:0;font-size:14px;">${esc(MODE_TEXT[s.mode])}. ` +
      `After approval it waits ${esc(ledgersToText(s.delayLedgers))}.</p>`),
  );

  const pending = loadPending(account);
  if (!pending) {
    root.append(startCard(account, state.doc, s.replaceable, s.mode !== 'guardian-only', Boolean(s.baselineDocHash), () => location.reload()));
    return;
  }
  try {
    root.append(await progressCard(account, pending, s));
  } catch (e) {
    // A failed read (an RPC hiccup) must not leave the page dead: say so and
    // try again, as the progress card itself would.
    root.append(card('Your recovery', `<p style="margin:0;">Couldn’t read your recovery right now (${esc(errorText(e))}). Trying again…</p>`));
    setTimeout(() => location.reload(), 15_000);
  }
}

/** Step 1-2: new passkey (and kit), then open the attempt. */
function startCard(
  account: string,
  doc: PolicyDoc | undefined,
  replaceable: string[],
  zkMode: boolean,
  hasBaseline: boolean,
  done: () => void,
): HTMLElement {
  // A hybrid account's post-quantum slots aren't picked: each comes along
  // with the passkey it was derived from (#422).
  const slots = recoverySlots(doc, replaceable);
  const hybrid = slots.pq.length > 0;
  const c = card(
    'Start recovery',
    `<label class="pol-input-label">Which passkey are you replacing?
       <select name="slot" class="input">${slots.passkeys.map((id) => `<option>${esc(id)}</option>`).join('')}</select>
     </label>
     ${hybrid ? '<p class="mut" style="margin:0;font-size:12.5px;">Your new passkey also makes this Nido’s new post-quantum key.</p>' : ''}
     ${hasBaseline ? '<label class="pol-check"><input type="checkbox" name="stolen"> My passkey was stolen: restore my saved setup</label>' : ''}
     <p class="mut" style="margin:0;font-size:12.5px;">You will create a new passkey for this Nido on this device.${
       zkMode ? ' You will also get a new recovery kit to replace the one you use now.' : ''
     }</p>`,
  );
  const body = c.querySelector('.card') as HTMLElement;
  const status = el('div', { class: 'mut', style: 'font-size:12.5px;' });
  // Firefox-based browsers on a Mac send a PRF request to security keys
  // alone, so they can't make the new post-quantum key: say so up front,
  // before any passkey is made, as setup does.
  if (hybrid && prfCreateGoesToSecurityKeys(currentUserAgent())) {
    body.append(
      el('div', { class: 'alert', role: 'note' }, HYBRID_RECOVERY_OTHER_BROWSER),
    );
    return c;
  }
  const go = el('button', { class: 'btn primary', type: 'button' }, 'Create my new passkey') as HTMLButtonElement;
  body.append(go, status);
  go.addEventListener('click', () =>
    busy(go, status, 'Creating your passkey…', async () => {
      const userId = crypto.getRandomValues(new Uint8Array(16));
      const options: CredentialCreationOptions = {
        publicKey: {
          challenge: crypto.getRandomValues(new Uint8Array(32)),
          rp: { name: `Nido ${account}`, id: window.location.hostname },
          user: { id: userId, name: account, displayName: `Nido ${account.slice(0, 6)}` },
          pubKeyCredParams: [{ alg: -7, type: 'public-key' }],
          authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
          attestation: 'none',
          timeout: 60_000,
        },
      };
      const created = (await navigator.credentials.create(hybrid ? withPrfRequest(options) : options)) as PublicKeyCredential | null;
      if (!created) throw new Error('Passkey creation was cancelled.');
      const reg = parseRegistration(created as never);
      const slot = (body.querySelector('[name="slot"]') as HTMLSelectElement).value;
      const pqSlot = pqSlotFor(doc, slot, slots.pq);
      // The new post-quantum key, derived from the NEW passkey with two
      // independent reads, before anything is declared on chain.
      let pqKey: { commitment: Uint8Array } | null = null;
      if (pqSlot) {
        status.textContent = 'Making your new post-quantum key…';
        try {
          pqKey = await deriveRecoveryKey((salt) => readPrf(reg.credentialId, salt));
        } catch (e) {
          if (e instanceof NoPrf) throw new Error(HYBRID_RECOVERY_NO_PRF);
          if (e instanceof PrfMismatch) throw new Error(HYBRID_RECOVERY_MISMATCH);
          throw e;
        }
      }
      // The deployment's verifier: guardians refuse any other (foreignVerifiers).
      const verifier = requireDeployment().webauthnVerifier;
      let zkEnrollment: perch.ReplacementSet['zkEnrollment'];
      if (zkMode) {
        status.textContent = 'Creating your new recovery kit…';
        const fresh = await newRecoveryKit(account);
        zkEnrollment = { id: fresh.enrollment.enrollmentId, commitment: fresh.enrollment.commitment };
        downloadKit(fresh.kit);
        if (!confirm('Your new recovery kit downloaded. Keep it safe: it replaces your old one once recovery finishes. Continue?')) {
          throw new Error('Recovery not started.');
        }
      }
      const replacements = recoveryReplacements({
        passkeySlot: slot,
        webauthnVerifier: verifier,
        passkeyKey: reg.publicKey,
        pq: pqSlot && pqKey ? { slot: pqSlot.slot, verifier: pqSlot.verifier, commitment: pqKey.commitment } : null,
        zkEnrollment,
      });
      const action = (body.querySelector('[name="stolen"]') as HTMLInputElement | null)?.checked ? 'compromise' : 'lost-key';
      status.textContent = 'Opening your recovery…';
      const client = recoveryClient();
      const op = action === 'lost-key'
        ? await client.beginLostKey(account, replacements)
        : await client.beginCompromise(account, replacements);
      // The id the applied `begin_*` returned; without it, the newest
      // attempt declaring this replacement set. `progressCard` checks the
      // attempt is ours either way.
      const own = { action, replacements: replacementsToWire(replacements) } as const;
      const { retval } = await submitOpen(op.operations[0]!);
      const attemptId = retval
        ? String(scValToNative(retval))
        : (await findOwnAttempt(client, account, own))?.attemptId.toString();
      savePending(account, {
        ...own,
        attemptId,
        credentialId: b64u(reg.credentialId),
        publicKey: buf2hex(reg.publicKey),
        ...(pqSlot && pqKey
          ? { pq: { commitment: bytesToHex(pqKey.commitment), verifier: pqSlot.verifier, verifierName: pqSlot.verifierName } }
          : {}),
      });
      done();
    }),
  );
  return c;
}

/** Shown on a hybrid account's recovery in a browser that can't make the
 *  new post-quantum key on this Mac. */
export const HYBRID_RECOVERY_OTHER_BROWSER =
  'Recovering this Nido needs Safari or Chrome on this Mac: Firefox-based browsers can’t create ' +
  'post-quantum keys on this version of macOS yet. Open this page in Safari or Chrome.';

/** The new passkey gave no PRF output, so it can't make the new key. */
export const HYBRID_RECOVERY_NO_PRF =
  'This passkey can’t make this Nido’s new post-quantum key. Nothing was started. Try again and ' +
  'choose “use a phone or tablet” in the passkey prompt to make the passkey on your phone.';

/** The two reads of the new passkey's PRF output differed. */
export const HYBRID_RECOVERY_MISMATCH =
  'Your new passkey gave a different post-quantum key on a second try, so recovery was not started. ' +
  'Try again, or make the passkey on your phone.';

/** One passkey `get()` on the new credential that signs nothing, asking for
 *  the PRF output of `salt`. `null` when the authenticator gives none. */
async function readPrf(credentialId: Uint8Array, salt: Uint8Array): Promise<Uint8Array | null> {
  const id = new Uint8Array(credentialId.byteLength);
  id.set(credentialId);
  const assertion = (await navigator.credentials.get({
    publicKey: {
      challenge: crypto.getRandomValues(new Uint8Array(32)),
      rpId: window.location.hostname,
      allowCredentials: [{ id, type: 'public-key' }],
      userVerification: 'required',
      timeout: 60_000,
      extensions: prfEvalExtension(salt),
    },
  })) as PublicKeyCredential | null;
  if (!assertion) throw new Error('The passkey prompt was cancelled.');
  return prfResult(assertion.getClientExtensionResults()).first;
}

function downloadKit(kit: RecoveryKit): void {
  const a = el('a', { href: URL.createObjectURL(kitFile(kit)), download: `nido-recovery-kit-${kit.account.slice(0, 6)}.json` });
  document.body.append(a);
  a.click();
  a.remove();
}

/** Steps 3-4: evidence, the wait, and the completion. */
async function progressCard(
  account: string,
  pending: Pending,
  s: NonNullable<Awaited<ReturnType<typeof readRecoveryState>>['summary']>,
): Promise<HTMLElement> {
  const client = recoveryClient();
  const c = card('Your recovery', '');
  const body = c.querySelector('.card') as HTMLElement;
  const status = el('div', { class: 'mut', style: 'font-size:12.5px;' });
  const own = await resolveOwnAttempt(account, pending);
  if (own.refused) {
    body.append(
      el('div', { class: 'alert danger', role: 'alert' },
        `Recovery attempt ${esc(own.refused.attemptId.toString())} is not yours: ${esc(own.refused.why)} ` +
        'This page will not prove it, send links for it, or keep a passkey from it.'),
    );
  }
  if (!own.found) {
    body.append(el('p', { style: 'margin:0;' }, own.refused ? 'Your own recovery attempt was not found.' : 'This recovery attempt no longer exists.'));
    body.append(resetButton(account));
    return c;
  }
  const { attemptId, attempt } = own.found;
  const live = await client.activityGate(account);

  const state = attempt.state.tag;
  if (state === 'Completed') {
    body.append(el('p', { style: 'margin:0;' }, 'Recovery finished. Your new passkey runs this Nido.'));
    saveCredential(account, fromB64u(pending.credentialId), Uint8Array.from(pending.publicKey.match(/../g)!.map((x) => parseInt(x, 16))));
    if (pending.pq) {
      saveMainKeyRecord(
        account,
        mainKeyRecord(DERIVATION_V1, { commitment: hexToBytes(pending.pq.commitment) }, pending.pq),
      );
    }
    savePending(account, undefined);
    const openNido = el('a', { class: 'btn primary', href: '/account/' }, 'Open my Nido');
    body.append(openNido);
    if (feeAccountEnabled()) {
      void feeAccountToMove(account).then((found) => {
        if (!found) return;
        openNido.before(
          el('p', { style: 'margin:0;font-size:13.5px;' },
            'Your fee account belonged to the passkey you replaced. Move it to this passkey so the old one can no longer top itself up from your Nido.'),
          el('a', { class: 'btn acc', href: '/fees/' }, 'Move my fee account'),
        );
      });
    }
    return c;
  }
  if (state === 'Cancelled' || !(await client.attemptLive(account, attemptId))) {
    body.append(el('p', { style: 'margin:0;' }, 'This recovery was cancelled or expired. You can start again.'));
    body.append(resetButton(account));
    return c;
  }

  if (state === 'Collecting') {
    const need = condition(s);
    body.append(
      el('p', { style: 'margin:0;font-size:13.5px;' }, 'Waiting for approval. ' +
        (need.guardians ? `${attempt.guardians.length} of ${need.guardians} friends approved. ` : '') +
        (need.zk ? (attempt.zk_nullifier ? 'Recovery kit proof recorded.' : 'Prove it with your current recovery kit.') : '')),
    );
    if (need.guardians) {
      const codes = pending.replacements.signers
        .map((r) => `<code class="mono" style="font-size:15px;">${esc(passkeyCheckCode(r.key))}</code>`)
        .join(' ');
      body.append(
        el('div', { style: 'font-size:13px;' },
          `Send each friend their link. Their page shows your new passkey’s check code; read them this one so they can compare every character: ${codes}`),
      );
      body.append(
        guardianLinks(s.guardians, {
          kind: 'attempt',
          account,
          attemptId: attemptId.toString(),
          domain: 'initiate',
          replacements: pending.replacements,
        }),
      );
    }
    if (need.zk && !attempt.zk_nullifier) {
      body.append(
        kitInput((kit) =>
          void (async () => {
            try {
              const statement = await client.statement(account, attemptId, perch.EvidenceDomain.Initiate);
              const evidence = await proveWithKit(kit, statement, (step) => (status.textContent = step));
              const op = await client.submitZk(account, attemptId, perch.EvidenceDomain.Initiate, evidence);
              await submitOpen(op.operations[0]!);
              toast({ msg: 'Proof recorded', icon: 'check' });
              location.reload();
            } catch (e) {
              status.textContent = errorText(e);
            }
          })(),
        ),
      );
    }
    body.append(status);
    setTimeout(() => location.reload(), 15_000);
    return c;
  }

  // Authorized: wait out the delay, then complete.
  const ledger = await latestLedger();
  const remaining = attempt.executable_after - ledger;
  if (remaining > 0) {
    body.append(
      el('p', { style: 'margin:0;font-size:13.5px;' },
        `Approved. You can finish in about ${esc(ledgersToText(remaining))} ` +
        `(ledger ${attempt.executable_after}).` + (live.frozen ? ' The Nido is frozen until then.' : '')),
    );
    setTimeout(() => location.reload(), Math.min(remaining * SECONDS_PER_LEDGER * 1_000, 60_000));
    return c;
  }
  const finish = el('button', { class: 'btn primary', type: 'button' }, 'Finish recovery') as HTMLButtonElement;
  body.append(el('p', { style: 'margin:0;font-size:13.5px;' }, 'The waiting period is over.'), finish, status);
  finish.addEventListener('click', () =>
    busy(finish, status, 'Finishing…', async () => {
      const replacements = replacementsFromWire(pending.replacements);
      // The target and the recovery rule from one snapshot; the completion
      // names that revision, so it lands only at the document it was
      // derived from.
      const { target, selection } = await client.prepareCompletion(account, pending.action, replacements);
      const op = await client.completion(account, target, selection, await latestLedger());
      await submitOpen(op.operations[0]!, op.authMode);
      location.reload();
    }),
  );
  return c;
}

/** The attempt `pending` opened: the saved id when that attempt declares
 *  `pending`'s replacement set, else the newest attempt that does (saved for
 *  next time). `refused` names a saved attempt that is someone else's. */
async function resolveOwnAttempt(
  account: string,
  pending: Pending,
): Promise<{
  found?: { attemptId: bigint; attempt: perch.Attempt };
  refused?: { attemptId: bigint; why: string };
}> {
  const client = recoveryClient();
  let refused: { attemptId: bigint; why: string } | undefined;
  if (pending.attemptId !== undefined) {
    const attemptId = BigInt(pending.attemptId);
    const attempt = await client.attempt(account, attemptId);
    if (attempt) {
      const why = ownAttemptProblem(attempt, pending);
      if (!why) return { found: { attemptId, attempt } };
      refused = { attemptId, why };
    }
  }
  const found = await findOwnAttempt(client, account, pending);
  if (found) savePending(account, { ...pending, attemptId: found.attemptId.toString() });
  return { found, refused };
}

function resetButton(account: string): HTMLButtonElement {
  const b = el('button', { class: 'btn ghost sm', type: 'button' }, 'Start over') as HTMLButtonElement;
  b.addEventListener('click', () => {
    savePending(account, undefined);
    location.reload();
  });
  return b;
}
