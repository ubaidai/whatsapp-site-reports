// Twilio WhatsApp sending (the sandbox fallback to Meta).
import { config } from "./config.js";
import { signedFileUrl } from "./links.js";

const { sid, token, from } = config.twilio;
export const twilioAuth = () => "Basic " + Buffer.from(`${sid}:${token}`).toString("base64");
export const twilioOn = () => !!(sid && token && from);

export async function sendTwilio(to, { text, pdfPath }) {
  if (!twilioOn()) {
    console.log(`[would send to ${to}] ${text}${pdfPath ? ` + ${pdfPath}` : ""}`);
    return { ok: true, logged: true };
  }
  const body = new URLSearchParams({ From: from, To: to, Body: text });
  if (pdfPath && config.publicBaseUrl) body.set("MediaUrl", `${config.publicBaseUrl}${await signedFileUrl(pdfPath)}`);
  const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
    method: "POST",
    headers: { Authorization: twilioAuth(), "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });
  if (res.ok) return { ok: true };
  const error = `Twilio send failed (${res.status}): ${(await res.text()).slice(0, 300)}`;
  console.error(error);
  return { ok: false, error };
}
