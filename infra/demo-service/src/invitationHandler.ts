import { buildQrCode } from "./qrCode.js";

export interface Invitation {
  code: string;
  url: string;
  qrDataUrl: string;
}

/** The `/demo/start?invitationCode=...` URL a visitor opens. */
export function invitationUrl(code: string, frontendBaseUrl: string): string {
  return `${frontendBaseUrl.replace(/\/+$/, "")}/demo/start?invitationCode=${encodeURIComponent(code)}`;
}

/** Builds the invitation URL and the QR code that encodes it. */
export async function buildInvitation(code: string, frontendBaseUrl: string): Promise<Invitation> {
  const url = invitationUrl(code, frontendBaseUrl);
  const qrDataUrl = await buildQrCode(url);
  return { code, url, qrDataUrl };
}
