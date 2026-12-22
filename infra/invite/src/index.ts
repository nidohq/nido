import { createStore } from "./storeFactory.js";
import { startPolling } from "./poller.js";
import { checkKeyConfig } from "./auth.js";
import { createApp, type Funding } from "./app.js";
import { chainFunder, checkFunderConfig } from "./funder.js";
import { RPC_URL } from "./chain.js";

const PORT = Number(process.env.PORT ?? 8080);
const CODE_TTL_MS = Number(process.env.CODE_TTL_MS ?? 7 * 24 * 60 * 60 * 1000); // 1 week
const POLL_INTERVAL_MS = Number(process.env.POLL_INTERVAL_MS ?? 5000);
// Funded invitations (nidohq/nido#453). FUNDER_SECRET is a secret (`fly
// secrets set`); without it the fund route answers `funding_disabled`.
// The default is above what the frontend's "Fund your Nido" step asks for
// (`SETUP_FUNDING_MINIMUM` in packages/frontend/src/lib/feeAccount/create.ts,
// or one-step setup's simulated minimum: about 12.99 XLM passkey-only and
// 15.45 XLM hybrid, #491), so an invitation covers either; keep it above.
const FUND_AMOUNT_XLM = process.env.FUND_AMOUNT_XLM ?? "16";

async function main() {
  const keyErrors = [...checkKeyConfig(), ...checkFunderConfig()];
  if (keyErrors.length > 0) throw new Error(`refusing to start: ${keyErrors.join("; ")}`);

  const store = await createStore();
  const funding: Funding | undefined = process.env.FUNDER_SECRET
    ? {
        funder: chainFunder(process.env.FUNDER_SECRET, RPC_URL, process.env.NETWORK_PASSPHRASE),
        amountXlm: FUND_AMOUNT_XLM,
      }
    : undefined;
  const app = createApp(store, CODE_TTL_MS, funding);

  startPolling(store, POLL_INTERVAL_MS);

  app.listen(PORT, () => {
    console.log(`nido-invite listening on :${PORT}`);
  });
}

main().catch((err) => {
  console.error("fatal:", err);
  process.exit(1);
});
