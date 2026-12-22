import {
	createContext,
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
	useTransition,
} from "react"
import storage from "../util/storage"
import {
	wallet,
	fetchBalances,
	nidoWallet,
	NIDO_ID,
	type MappedBalances,
} from "../util/wallet"

const signTransaction = wallet.signTransaction.bind(wallet)

/**
 * Each wallet can have different behaviors for `getAddress` and `getNetwork`.
 *
 * - `getAddressBehavior`:
 *   - "standard": getAddress only triggers popup when not connected (ideal behavior)
 *   - "popup-always": getAddress triggers a popup you have to sign every time it's called, even when connected
 *
 * - `supportsGetNetwork`:
 *   - true: wallet supports the getNetwork method
 *   - false: wallet does NOT support getNetwork, will use fallback/cached values
 *
 * - `helpUrl` (optional):
 *   - URL to documentation or help page for this wallet's limitations
 */
interface WalletBehavior {
	getAddressBehavior: "standard" | "popup-always"
	supportsGetNetwork: boolean
	helpUrl?: string
}

/**
 * Default behavior for unknown wallets
 * Assumes popup-always to avoid unwanted popups, and assumes getNetwork is not supported
 */
const DEFAULT_WALLET_BEHAVIOR: WalletBehavior = {
	getAddressBehavior: "popup-always",
	supportsGetNetwork: false,
}

const LEGACY_NIDO_ID = "g2c"

function normalizeWalletId(walletId: string): string {
	return walletId === LEGACY_NIDO_ID ? NIDO_ID : walletId
}

const WALLET_BEHAVIORS: Record<string, WalletBehavior> = {
	// The wallet SDK answers both from this page, with no window.
	[NIDO_ID]: { getAddressBehavior: "standard", supportsGetNetwork: true },
	freighter: { getAddressBehavior: "standard", supportsGetNetwork: true },
	"hot-wallet": {
		getAddressBehavior: "popup-always",
		supportsGetNetwork: true,
		helpUrl: "https://github.com/hot-dao/hot-sdk-js/issues/6",
	},
	hana: { getAddressBehavior: "standard", supportsGetNetwork: false },
	lobstr: {
		getAddressBehavior: "popup-always",
		supportsGetNetwork: false,
		helpUrl: "https://github.com/Lobstrco/lobstr-browser-extension/issues/2",
	},
	albedo: {
		getAddressBehavior: "popup-always",
		supportsGetNetwork: false,
		helpUrl: "https://github.com/stellar-expert/albedo/issues/104",
	},
	xbull: {
		getAddressBehavior: "standard",
		supportsGetNetwork: false,
		helpUrl: "https://github.com/Creit-Tech/xBull-Wallet-Connect/issues/4",
	},
	rabet: {
		getAddressBehavior: "standard",
		supportsGetNetwork: false,
		helpUrl: "https://github.com/rabetofficial/rabet-extension/issues/14",
	},
	klever: { getAddressBehavior: "popup-always", supportsGetNetwork: true },
}

/**
 * Get the behavior configuration for a specific wallet
 */
function getWalletBehavior(walletId: string): WalletBehavior {
	return WALLET_BEHAVIORS[normalizeWalletId(walletId)] ?? DEFAULT_WALLET_BEHAVIOR
}

/**
 * Wallet warning information exposed to components
 */
export interface WalletWarnings {
	hasWarnings: boolean
	popupAlways: boolean
	noGetNetworkSupport: boolean
	messages: string[]
	helpUrl?: string
}

/**
 * Get warnings for a specific wallet
 */
function getWalletWarnings(walletId: string | null): WalletWarnings {
	if (!walletId) {
		return {
			hasWarnings: false,
			popupAlways: false,
			noGetNetworkSupport: false,
			messages: [],
		}
	}

	const behavior = getWalletBehavior(walletId)
	const popupAlways = behavior.getAddressBehavior === "popup-always"
	const noGetNetworkSupport = !behavior.supportsGetNetwork

	const messages: string[] = []
	if (popupAlways) {
		messages.push("This wallet triggers a popup on every interaction. ")
	}
	if (noGetNetworkSupport) {
		messages.push("This wallet doesn't support network detection. ")
	}

	return {
		hasWarnings: popupAlways || noGetNetworkSupport,
		popupAlways,
		noGetNetworkSupport,
		messages,
		helpUrl: behavior.helpUrl,
	}
}

/**
 * A good-enough implementation of deepEqual.
 *
 * Used in this file to compare MappedBalances.
 *
 * Should maybe add & use a new dependency instead, if needed elsewhere.
 */
function deepEqual<T>(a: T, b: T): boolean {
	if (a === b) {
		return true
	}

	const bothAreObjects =
		a && b && typeof a === "object" && typeof b === "object"

	return Boolean(
		bothAreObjects &&
		Object.keys(a).length === Object.keys(b).length &&
		Object.entries(a).every(([k, v]) => deepEqual(v, b[k as keyof T])),
	)
}

export interface WalletContextType {
	address?: string
	/** The selected wallet's product id (e.g. "nido" for Nido), or null. */
	walletId: string | null
	balances: MappedBalances
	isPending: boolean
	network?: string
	networkPassphrase?: string
	signTransaction: typeof wallet.signTransaction
	updateBalances: () => Promise<void>
	walletWarnings: WalletWarnings
}

const POLL_INTERVAL = 1000

export const WalletContext = // @ts-ignore
	createContext<WalletContextType>({
		isPending: true,
		walletId: null,
		balances: {},
		updateBalances: async () => {},
		signTransaction,
		walletWarnings: {
			hasWarnings: false,
			popupAlways: false,
			noGetNetworkSupport: false,
			messages: [],
		},
	})

export const WalletProvider = ({ children }: { children: React.ReactNode }) => {
	const [balances, setBalances] = useState<MappedBalances>({})
	const [address, setAddress] = useState<string>()
	const [network, setNetwork] = useState<string>()
	const [networkPassphrase, setNetworkPassphrase] = useState<string>()
	const [walletId, setWalletId] = useState<string | null>(null)
	const [isPending, startTransition] = useTransition()
	const popupLock = useRef(false)

	const nullify = () => {
		setAddress(undefined)
		setNetwork(undefined)
		setNetworkPassphrase(undefined)
		setBalances({})
		setWalletId(null)
		storage.setItem("walletId", "")
		storage.setItem("walletAddress", "")
		storage.setItem("walletNetwork", "")
		storage.setItem("networkPassphrase", "")
	}

	const updateBalances = useCallback(async () => {
		if (!address) {
			setBalances({})
			return
		}

		const newBalances = await fetchBalances(address)
		setBalances((prev) => {
			if (deepEqual(newBalances, prev)) return prev
			return newBalances
		})
	}, [address])

	useEffect(() => {
		void updateBalances()
	}, [updateBalances])

	/**
	 * Fetches the address from the wallet, respecting wallet-specific behaviors.
	 * For "popup-always" wallets: Never calls getAddress more than once.
	 */
	const fetchAddress = async (
		walletId: string,
		cachedAddress: string | null,
	): Promise<{ address: string }> => {
		if (walletId === NIDO_ID) {
			// The account the SDK holds: none once the user switched accounts in
			// the signing window, which signs this session out.
			const r = await nidoWallet.getAddress({ skipRequestAccess: true })
			if (r.error) throw new Error(r.error.message)
			return r
		}

		const behavior = getWalletBehavior(walletId)

		if (behavior.getAddressBehavior === "popup-always") {
			if (cachedAddress) {
				return { address: cachedAddress }
			}
		}

		return wallet.getAddress()
	}

	/**
	 * Fetches the network from the wallet, respecting wallet-specific behaviors.
	 * For wallets that don't support getNetwork, returns cached values or defaults.
	 */
	const fetchNetwork = async (
		walletId: string,
		cachedNetwork: string | null,
		cachedPassphrase: string | null,
	): Promise<{ network: string; networkPassphrase: string }> => {
		if (walletId === NIDO_ID) {
			const r = await nidoWallet.getNetwork()
			if (r.error) throw new Error(r.error.message)
			return r
		}

		const behavior = getWalletBehavior(walletId)

		if (!behavior.supportsGetNetwork) {
			return {
				network: cachedNetwork ?? "testnet",
				networkPassphrase:
					cachedPassphrase ?? "Test SDF Network ; September 2015",
			}
		}

		return wallet.getNetwork()
	}

	const updateCurrentWalletState = async () => {
		// Kit v2 is static and must be initialised (with the standard modules)
		// before any setWallet/getAddress call. Idempotent.
		await wallet.init()

		// There is no way, with StellarWalletsKit, to check if the wallet is
		// installed/connected/authorized. We need to manage that on our side by
		// checking our storage item.
		const rawStoredWalletId = storage.getItem("walletId")
		let storedWalletId: string | null = null
		if (rawStoredWalletId) {
			storedWalletId = normalizeWalletId(rawStoredWalletId)
			if (storedWalletId !== rawStoredWalletId) {
				storage.setItem("walletId", storedWalletId)
			}
		}
		const walletNetwork = storage.getItem("walletNetwork")
		const walletAddr = storage.getItem("walletAddress")
		const passphrase = storage.getItem("networkPassphrase")

		// Update walletId state for warnings
		setWalletId(storedWalletId)

		if (
			!address &&
			walletAddr !== null &&
			walletNetwork !== null &&
			passphrase !== null
		) {
			setAddress(walletAddr)
			setNetwork(walletNetwork)
			setNetworkPassphrase(passphrase)
		}

		if (!storedWalletId) {
			nullify()
		} else {
			if (popupLock.current) return

			try {
				popupLock.current = true
				if (storedWalletId !== NIDO_ID) wallet.setWallet(storedWalletId)

				const [addressResult, networkResult] = await Promise.all([
					fetchAddress(storedWalletId, walletAddr),
					fetchNetwork(storedWalletId, walletNetwork, passphrase),
				])

				if (!addressResult.address) {
					storage.setItem("walletId", "")
					return
				}

				if (
					addressResult.address !== address ||
					networkResult.network !== network ||
					networkResult.networkPassphrase !== networkPassphrase
				) {
					storage.setItem("walletAddress", addressResult.address)
					storage.setItem("walletNetwork", networkResult.network)
					storage.setItem("networkPassphrase", networkResult.networkPassphrase)
					setAddress(addressResult.address)
					setNetwork(networkResult.network)
					setNetworkPassphrase(networkResult.networkPassphrase)
				}
			} catch (e) {
				// If `getNetwork` or `getAddress` throw errors... sign the user out???
				nullify()
				// then log the error (instead of throwing) so we have visibility
				// into the error while working on Scaffold Stellar but we do not
				// crash the app process
				console.error(e)
			} finally {
				popupLock.current = false
			}
		}
	}

	useEffect(() => {
		let timer: NodeJS.Timeout
		let isMounted = true

		// Create recursive polling function to check wallet state continuously
		const pollWalletState = async () => {
			if (!isMounted) return

			await updateCurrentWalletState()

			if (isMounted) {
				timer = setTimeout(() => void pollWalletState(), POLL_INTERVAL)
			}
		}

		// Get the wallet address when the component is mounted for the first time
		startTransition(async () => {
			await updateCurrentWalletState()
			// Start polling after initial state is loaded

			if (isMounted) {
				timer = setTimeout(() => void pollWalletState(), POLL_INTERVAL)
			}
		})

		// Clear the timeout and stop polling when the component unmounts
		return () => {
			isMounted = false
			if (timer) clearTimeout(timer)
		}
	}, []) // eslint-disable-line react-hooks/exhaustive-deps -- it SHOULD only run once per component mount

	// Get wallet warnings based on current wallet
	const walletWarnings = useMemo(() => getWalletWarnings(walletId), [walletId])

	const contextValue = useMemo(
		() => ({
			address,
			walletId,
			network,
			networkPassphrase,
			balances,
			updateBalances,
			isPending,
			signTransaction,
			walletWarnings,
		}),
		[
			address,
			walletId,
			network,
			networkPassphrase,
			balances,
			updateBalances,
			isPending,
			walletWarnings,
		],
	)

	return <WalletContext value={contextValue}>{children}</WalletContext>
}
