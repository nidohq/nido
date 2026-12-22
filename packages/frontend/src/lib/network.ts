import { Asset, Networks, rpc } from "@stellar/stellar-sdk";
import { NETWORK_NAME } from "./networkName";

/** Single source of truth for the network this build targets (see
 *  `networkName.ts`, which also sets the wallet's storage namespace). */
export { NETWORK_NAME };

/** The network as the wallet shows it (the header chips). Pages render this,
 *  never a literal, so a mainnet build never labels itself testnet. */
export const NETWORK_LABEL = NETWORK_NAME === "mainnet" ? "Mainnet" : NETWORK_NAME === "local" ? "Local" : "Testnet";

/** The installed app's name on a home screen (manifest + iOS title). Testnet
 *  says so, so a testnet install can't pass for the mainnet wallet. */
export const APP_NAME = NETWORK_NAME === "mainnet" ? "Nido" : NETWORK_NAME === "local" ? "Nido Local" : "Nido Testnet";

export const NETWORK_PASSPHRASE =
  NETWORK_NAME === "mainnet" ? Networks.PUBLIC : NETWORK_NAME === "local" ? Networks.STANDALONE : Networks.TESTNET;

/** A local build's RPC: PUBLIC_RPC_URL, or a quickstart node's default. */
const LOCAL_RPC_URL: string = import.meta.env.PUBLIC_RPC_URL || "http://localhost:8000/soroban/rpc";
export const RPC_URL =
  NETWORK_NAME === "mainnet"
    ? "https://mainnet.sorobanrpc.com"
    : NETWORK_NAME === "local"
      ? LOCAL_RPC_URL
      : "https://soroban-testnet.stellar.org";

/** The chain tip's ledger sequence, from the RPC's raw `getLatestLedger`
 *  answer. stellar-sdk's `getLatestLedger()` also decodes the tip's whole
 *  close meta, every transaction anyone put in that ledger, and its XDR
 *  predates protocol 27's `AddressV2` and `AddressWithDelegates`
 *  credentials: it throws ("unknown SorobanCredentialsType member") whenever
 *  someone else's transaction in the tip uses them. */
export async function latestLedgerSequence(server = new rpc.Server(RPC_URL)): Promise<number> {
  return (await server._getLatestLedger()).sequence;
}

/** Stellar Expert's path segment for this network: it names mainnet
 *  `public`, not `mainnet`. Every Stellar Expert URL builds from this. */
export const EXPLORER_NETWORK: "public" | "testnet" = NETWORK_NAME === "mainnet" ? "public" : "testnet";

/** Stellar Expert human-explorer base (used to link each row to its tx). */
export const EXPLORER_BASE = `https://stellar.expert/explorer/${EXPLORER_NETWORK}`;

/** Native-XLM Stellar Asset Contract id for this network. */
export const NATIVE_SAC_ID = Asset.native().contractId(NETWORK_PASSPHRASE);

/** OZ Relayer (Channels) endpoint. Empty string = relayer disabled; the wallet
 *  falls back to ephemeral-G self-submission. Set PUBLIC_RELAYER_URL at build
 *  time once the Fly app is live (e.g. https://nido.fly.dev).
 *  Trailing slashes are stripped so `${RELAYER_URL}/relay` never yields
 *  "//relay" (which Caddy's path matcher won't route). */
export const RELAYER_URL: string = (import.meta.env.PUBLIC_RELAYER_URL ?? "").replace(/\/+$/, "");

/** Funded G-address used as the *simulation-only* tx source in relayer mode
 *  (the relayer's fund account — guaranteed on-chain). Never signs, never pays.
 *  Required because recording-mode simulateTransaction needs an existing
 *  source account, and in relayer mode we no longer friendbot-fund one. */
export const RELAYER_SIM_SOURCE: string = import.meta.env.PUBLIC_RELAYER_SIM_SOURCE ?? "";
