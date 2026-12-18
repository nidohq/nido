import { Button, Card, Icon, Text } from "@stellar/design-system"
import { useState } from "react"
import statusMessage from "../contracts/status_message"
import { networkPassphrase, rpcUrl, stellarNetwork } from "../contracts/util"
import { useWallet } from "../hooks/useWallet"
import {
	buildUpdateMessage,
	checkSignedEntry,
	checkSignedMessage,
	checkSignedTransaction,
	decodeEnvelope,
	prepareAuthEntry,
	signatureFrom,
} from "../lib/signingDemo"
import { wallet } from "../util/wallet"
import styles from "./StatusMessage.module.css"

type Action = "tx" | "submit" | "authEntry" | "message"

type Outcome =
	| { state: "idle" }
	| { state: "busy"; action: Action; step: string }
	| { state: "accepted"; detail: string }
	| { state: "verified" }
	| { state: "submitted"; hash?: string }
	| { state: "refused"; detail: string; error: string }
	| { state: "failed"; error: string }

const explorerTxUrl = (hash: string) =>
	`https://stellar.expert/explorer/${stellarNetwork === "PUBLIC" ? "public" : "testnet"}/tx/${hash}`

/**
 * Exercises the wallet's signing calls through the Wallets Kit, on a status
 * update with the connected account as author:
 *  - `signTransaction`: the signed transaction comes back unsubmitted and is
 *    checked with an enforcing simulation;
 *  - `signAndSubmitTransaction`: the wallet submits and pays (this one
 *    really updates your status);
 *  - `signAuthEntry`: only the account's auth entry is signed, put in the
 *    transaction here, and checked with an enforcing simulation;
 *  - `signMessage`: the wallet signs a plain message, checked off chain.
 */
export const WalletsKitSigning = () => {
	const { address } = useWallet()
	const [outcome, setOutcome] = useState<Outcome>({ state: "idle" })
	const busy = outcome.state === "busy"
	const opts = { rpcUrl, networkPassphrase }

	const run = async (action: Action, message: string) => {
		if (!address) return
		const call = {
			...opts,
			contractId: statusMessage.options.contractId,
			account: address,
			message,
		}
		const step = (s: string) => setOutcome({ state: "busy", action, step: s })
		try {
			if (action === "message") {
				step("Waiting for the wallet…")
				const { signedMessage } = await wallet.signMessage(message, {
					address,
					networkPassphrase,
				})
				step("Checking the signature…")
				const check = await checkSignedMessage(message, signedMessage)
				setOutcome(
					check.accepted
						? { state: "verified" }
						: { state: "failed", error: `signMessage: ${check.error}` },
				)
				return
			}
			if (action === "authEntry") {
				step("Simulating the call…")
				const prepared = await prepareAuthEntry(call)
				step("Waiting for the wallet…")
				const { signedAuthEntry } = await wallet.signAuthEntry(
					prepared.preimage,
					{
						address,
						networkPassphrase,
					},
				)
				const envelope = decodeEnvelope(signedAuthEntry)
				step("Checking the signature…")
				const check = await checkSignedEntry(
					prepared,
					signatureFrom(envelope, address),
					opts,
				)
				const detail = `signAuthEntry: ${prepared.kind} credentials, ${envelope.type}`
				setOutcome(
					check.accepted
						? { state: "accepted", detail }
						: { state: "refused", detail, error: check.error },
				)
				return
			}
			step("Building the transaction…")
			const xdr = await buildUpdateMessage(call)
			step("Waiting for the wallet…")
			if (action === "submit") {
				const { hash } = await wallet.signAndSubmitTransaction(xdr, {
					address,
					networkPassphrase,
				})
				setOutcome({ state: "submitted", hash })
				return
			}
			const result = await wallet.signTransaction(xdr, {
				address,
				networkPassphrase,
			})
			if ("submitted" in result && result.submitted) {
				setOutcome({
					state: "failed",
					error:
						"This wallet submitted the transaction instead of returning it signed (an older Nido deployment).",
				})
				return
			}
			step("Checking the signature…")
			const check = await checkSignedTransaction(result.signedTxXdr, opts)
			const detail = "signTransaction: returned signed, not submitted"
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

	const button = (action: Action, label: string, message: string) => (
		<Button
			variant="secondary"
			size="md"
			disabled={!address || busy}
			isLoading={busy && outcome.action === action}
			onClick={() => void run(action, message)}
		>
			{label}
		</Button>
	)

	return (
		<Card>
			<Text as="h3" size="md" weight="medium">
				Wallets Kit signing
			</Text>
			<Text as="p" size="sm">
				Try each signing call a dApp makes through the Stellar Wallets Kit.{" "}
				<code>signTransaction</code> and <code>signAuthEntry</code> are checked
				with an enforcing simulation and nothing is sent.{" "}
				<code>signMessage</code> is checked here in the browser; that check
				doesn't confirm the key is one of the account's signers.{" "}
				<code>signAndSubmitTransaction</code> has the wallet submit and pay, so
				it really updates your status.
			</Text>
			<div className={styles.buttons}>
				{button("tx", "signTransaction", "signed with signTransaction")}
				{button(
					"submit",
					"signAndSubmitTransaction",
					"sent with signAndSubmitTransaction",
				)}
				{button("authEntry", "signAuthEntry", "signed with signAuthEntry")}
				{button("message", "signMessage", "Hello from the status message dApp")}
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
			{outcome.state === "verified" && (
				<Text as="div" size="sm" addlClassName={styles.success}>
					<Icon.CheckCircle size="sm" /> The passkey signed this message
					(signMessage).
				</Text>
			)}
			{outcome.state === "submitted" && (
				<Text as="div" size="sm" addlClassName={styles.success}>
					<Icon.CheckCircle size="sm" /> Submitted by the wallet
					{outcome.hash && (
						<>
							{": "}
							<a
								href={explorerTxUrl(outcome.hash)}
								target="_blank"
								rel="noreferrer"
							>
								view transaction
							</a>
						</>
					)}
					.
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
