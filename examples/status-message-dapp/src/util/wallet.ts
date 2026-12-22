/**
 * wallet.ts — two ways to connect:
 *
 *  - **Nido**, through `@nidohq/wallet-sdk`: `getAddress` opens Nido's
 *    account picker, and a status update goes out with `submitOperations`
 *    (see `../lib/statusRequest`). The SDK keeps the connected account in
 *    this origin's storage.
 *  - **Classic wallets** (Freighter, xBull, Albedo, LOBSTR, Rabet, Hana)
 *    through the @creit.tech/stellar-wallets-kit selector, adapted from the
 *    scaffold's own wallet helper.
 *
 * Kit v2.2.0 API notes (the scaffold default shipped v1.9.5, which differs):
 *   - `StellarWalletsKit` is entirely STATIC — `StellarWalletsKit.init({...})`,
 *     not `new StellarWalletsKit(...)`.
 *   - The selector modal is `StellarWalletsKit.authModal()`, which both selects
 *     the module AND fetches the address, then resolves `{ address }`. On the
 *     user closing it the promise REJECTS.
 *   - `allowAllModules()` was removed; we instantiate the standard modules
 *     explicitly in `./walletModules`.
 *   - `WalletNetwork` was renamed `Networks` (see ../contracts/util).
 */

import { StellarWalletsKit } from "@creit.tech/stellar-wallets-kit"
import { isContractId } from "@nidohq/passkey-sdk"
import { ErrorCode, NidoWallet, type WalletError } from "@nidohq/wallet-sdk"
import { Horizon } from "@stellar/stellar-sdk"
import { networkPassphrase, stellarNetwork } from "../contracts/util"
import { fetchContractXlmBalance, formatStroops } from "../lib/balance"
import storage from "./storage"

/** The wallet id stored for a Nido connection. */
export const NIDO_ID = "nido"

/** The Nido deployment the account picker and signing window run on. */
export function nidoBase(): string {
	return import.meta.env.PUBLIC_NIDO_BASE ?? "https://nido.fyi"
}

/** This dApp's Nido wallet: one per page, so its one-window-at-a-time rule
 *  covers every call. */
export const nidoWallet = new NidoWallet({
	base: nidoBase(),
	networkPassphrase,
})

/**
 * Connect a Nido account through Nido's account picker, and persist it the
 * way `WalletProvider` restores a session (which reads the network from the
 * SDK). Resolves with the wallet's error,
 * or `null` when connected; closing the picker is not an error worth showing.
 */
export const connectNido = async (): Promise<WalletError | null> => {
	const r = await nidoWallet.getAddress()
	if (r.error) {
		return r.error.code === ErrorCode.USER_REJECTED ? null : r.error
	}
	storage.setItem("walletId", NIDO_ID)
	storage.setItem("walletAddress", r.address)
	return null
}

let inited = false

/**
 * Initialise the kit ONCE with the standard wallets. Idempotent. The wallet
 * SDKs are imported lazily so the rest of this module stays importable (and
 * unit-testable) without pulling them in.
 */
export async function initWalletKit(): Promise<void> {
	if (inited) return
	const { standardModules } = await import("./walletModules")
	StellarWalletsKit.init({ modules: standardModules() })
	inited = true
}

/**
 * Open the selector modal, connect, and persist the chosen wallet id + address.
 * Mirrors the scaffold's localStorage persistence so `WalletProvider` can
 * restore the session on reload.
 */
export const connectWallet = async () => {
	await initWalletKit()
	try {
		const { address } = await StellarWalletsKit.authModal()
		const selectedId = StellarWalletsKit.selectedModule.productId
		if (address) {
			storage.setItem("walletId", selectedId)
			storage.setItem("walletAddress", address)
		} else {
			storage.setItem("walletId", "")
			storage.setItem("walletAddress", "")
		}
	} catch {
		// authModal rejects when the user closes the modal — leave state as-is.
	}
}

export const disconnectWallet = async () => {
	await nidoWallet.disconnect()
	try {
		await StellarWalletsKit.disconnect()
	} catch {
		/* nothing connected in this kit instance — local clear below is enough */
	}
	storage.removeItem("walletId")
	storage.removeItem("walletAddress")
	storage.removeItem("walletNetwork")
	storage.removeItem("networkPassphrase")
}

/**
 * The subset of the static kit the `WalletProvider` drives for a classic
 * wallet, plus our one-time init. Exposed as an object so the provider can
 * keep the scaffold's shape (`wallet.setWallet`, `wallet.getAddress`, ...).
 */
export const wallet = {
	init: initWalletKit,
	setWallet: (id: string) => StellarWalletsKit.setWallet(id),
	getAddress: () => StellarWalletsKit.getAddress(),
	getNetwork: () => StellarWalletsKit.getNetwork(),
	disconnect: () => StellarWalletsKit.disconnect(),
	signTransaction: async (
		xdr: string,
		opts?: { networkPassphrase?: string; address?: string; path?: string },
	) => StellarWalletsKit.signTransaction(xdr, opts),
}

function getHorizonHost(mode: string) {
	switch (mode) {
		case "LOCAL":
			return "http://localhost:8000"
		case "FUTURENET":
			return "https://horizon-futurenet.stellar.org"
		case "TESTNET":
			return "https://horizon-testnet.stellar.org"
		case "PUBLIC":
			return "https://horizon.stellar.org"
		default:
			throw new Error(`Unknown Stellar network: ${mode}`)
	}
}

const horizon = new Horizon.Server(getHorizonHost(stellarNetwork), {
	allowHttp: stellarNetwork === "LOCAL",
})

const formatter = new Intl.NumberFormat()

export type MappedBalances = Record<string, Horizon.HorizonApi.BalanceLine>

export const fetchBalances = async (
	address: string,
): Promise<MappedBalances> => {
	// A Soroban smart account (C-address) is NOT a classic Horizon account, so
	// `/accounts/<C…>` just 404s. Read its native XLM as a Stellar Asset Contract
	// balance over RPC instead. Classic G-addresses still go through Horizon.
	if (isContractId(address)) {
		const stroops = await fetchContractXlmBalance(address)
		if (stroops === null) return {}
		return {
			xlm: {
				balance: formatStroops(stroops),
				asset_type: "native",
				buying_liabilities: "0",
				selling_liabilities: "0",
			} as Horizon.HorizonApi.BalanceLineNative,
		}
	}

	try {
		const { balances } = await horizon.accounts().accountId(address).call()
		const mapped = balances.reduce((acc, b) => {
			b.balance = formatter.format(Number(b.balance))
			const key =
				b.asset_type === "native"
					? "xlm"
					: b.asset_type === "liquidity_pool_shares"
						? b.liquidity_pool_id
						: `${b.asset_code}:${b.asset_issuer}`
			acc[key] = b
			return acc
		}, {} as MappedBalances)
		return mapped
	} catch (err) {
		// `not found` is expected for an unfunded classic account (no `xlm` key).
		if (!(err instanceof Error && err.message.match(/not found/i))) {
			console.error(err)
		}
		return {}
	}
}
