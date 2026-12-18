import { Button, Card, Icon, Text } from "@stellar/design-system"
import { useState } from "react"
import statusMessage from "../contracts/status_message"
import { networkPassphrase, rpcUrl } from "../contracts/util"
import { useWallet } from "../hooks/useWallet"
import {
	checkSignedEntry,
	decodeEnvelope,
	prepareAuthEntry,
	signatureFrom,
} from "../lib/authEntryDemo"
import { wallet } from "../util/wallet"
import styles from "./StatusMessage.module.css"

type Outcome =
	| { state: "idle" }
	| { state: "busy"; step: string }
	| { state: "accepted"; detail: string }
	| { state: "refused"; detail: string; error: string }
	| { state: "failed"; error: string }

/**
 * Exercises the wallet's `signAuthEntry` through the Wallets Kit: the dApp
 * builds an `update_message` call, asks the wallet to sign only the
 * account's auth entry, puts the signature in, and re-simulates in enforcing
 * mode to see whether the account accepts it. Nothing is submitted.
 */
export const SignAuthEntry = () => {
	const { address } = useWallet()
	const [outcome, setOutcome] = useState<Outcome>({ state: "idle" })
	const busy = outcome.state === "busy"

	const run = async () => {
		if (!address) return
		const call = {
			rpcUrl,
			networkPassphrase,
			contractId: statusMessage.options.contractId,
			account: address,
			message: "signed with signAuthEntry",
		}
		try {
			setOutcome({ state: "busy", step: "Simulating the call…" })
			const prepared = await prepareAuthEntry(call)
			setOutcome({ state: "busy", step: "Waiting for the wallet…" })
			const { signedAuthEntry } = await wallet.signAuthEntry(
				prepared.preimage,
				{
					address,
					networkPassphrase,
				},
			)
			const envelope = decodeEnvelope(signedAuthEntry)
			setOutcome({ state: "busy", step: "Checking the signature…" })
			const check = await checkSignedEntry(
				prepared,
				signatureFrom(envelope, address),
				{
					rpcUrl,
					networkPassphrase,
				},
			)
			const detail = `${prepared.kind} credentials, ${envelope.type}`
			setOutcome(
				check.accepted
					? { state: "accepted", detail }
					: { state: "refused", detail, error: check.error },
			)
		} catch (e) {
			setOutcome({
				state: "failed",
				error: e instanceof Error ? e.message : String(e),
			})
		}
	}

	return (
		<Card>
			<Text as="h3" size="md" weight="medium">
				Sign an auth entry
			</Text>
			<Text as="p" size="sm">
				Ask the wallet to sign only your account&apos;s authorization for a
				status update (<code>signAuthEntry</code>), as a dApp does when it
				builds and pays for the transaction itself. The signed entry is checked
				with an enforcing simulation; nothing is sent.
			</Text>
			<div className={styles.row}>
				<Button
					variant="secondary"
					size="md"
					disabled={!address || busy}
					isLoading={busy}
					onClick={() => void run()}
				>
					Sign auth entry
				</Button>
			</div>
			{outcome.state === "busy" && (
				<Text as="div" size="sm" addlClassName={styles.progress}>
					{outcome.step}
				</Text>
			)}
			{outcome.state === "accepted" && (
				<Text as="div" size="sm" addlClassName={styles.success}>
					<Icon.CheckCircle size="sm" /> The account accepted the signature (
					{outcome.detail}).
				</Text>
			)}
			{outcome.state === "refused" && (
				<Text as="div" size="sm" addlClassName={styles.error}>
					The account refused the signature ({outcome.detail}): {outcome.error}
				</Text>
			)}
			{outcome.state === "failed" && (
				<Text as="div" size="sm" addlClassName={styles.error}>
					{outcome.error}
				</Text>
			)}
		</Card>
	)
}
