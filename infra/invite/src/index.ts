import { createStore } from "./storeFactory.js";
import { startPolling } from "./poller.js";
import { checkKeyConfig } from "./auth.js";
import { createApp } from "./app.js";

const PORT = Number(process.env.PORT ?? 8080);
const CODE_TTL_MS = Number(process.env.CODE_TTL_MS ?? 7 * 24 * 60 * 60 * 1000); // 1 week
const POLL_INTERVAL_MS = Number(process.env.POLL_INTERVAL_MS ?? 5000);

async function main() {
  const keyErrors = checkKeyConfig();
  if (keyErrors.length > 0) throw new Error(`refusing to start: ${keyErrors.join("; ")}`);

  const store = await createStore();
  const app = createApp(store, CODE_TTL_MS);

  startPolling(store, POLL_INTERVAL_MS);

  app.listen(PORT, () => {
    console.log(`nido-invite listening on :${PORT}`);
  });
}

main().catch((err) => {
  console.error("fatal:", err);
  process.exit(1);
});
