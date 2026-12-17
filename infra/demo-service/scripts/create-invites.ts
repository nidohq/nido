/** Issues invitation codes from infra/invite and prints a link for each.
 *
 *    npm run invites        # one link
 *    npm run invites -- 5   # five links
 *
 *  Reads INVITE_API_URL, INVITE_ADMIN_API_KEY and FRONTEND_BASE_URL from .env (see
 *  .env.example). Each code is single-use and expires after the invite
 *  service's CODE_TTL_MS (1 week by default). */
import { InviteClient } from "../src/inviteClient.js";
import { invitationUrl } from "../src/invitationHandler.js";

const count = Number(process.argv[2] ?? 1);
if (!Number.isInteger(count) || count < 1 || count > 100) {
  console.error("usage: npm run invites -- [count 1-100]");
  process.exit(1);
}

const apiUrl = process.env.INVITE_API_URL?.replace(/\/+$/, "");
const apiKey = process.env.INVITE_ADMIN_API_KEY;
const frontendBaseUrl = process.env.FRONTEND_BASE_URL;
const missing = [
  !apiUrl && "INVITE_API_URL",
  !apiKey && "INVITE_ADMIN_API_KEY",
  !frontendBaseUrl && "FRONTEND_BASE_URL",
].filter(Boolean);
if (missing.length > 0) {
  console.error(`missing ${missing.join(", ")}: copy .env.example to .env and fill it in`);
  process.exit(1);
}

const client = new InviteClient(apiUrl!, apiKey);
console.error(`issuing ${count} code(s) from ${apiUrl}`);
for (let i = 0; i < count; i++) {
  const { code, expiresAt } = await client.createCode();
  console.log(invitationUrl(code, frontendBaseUrl!));
  if (i === count - 1) console.error(`expires ${new Date(expiresAt).toLocaleString()}`);
}
