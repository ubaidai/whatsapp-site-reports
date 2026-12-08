// Messages the bot starts itself (reminders, weekly summaries), as opposed to replies.
// WhatsApp rule: free text only reaches someone who messaged in the last 24 hours. Outside that window a
// pre-approved template is the only option, so each notice carries both a text and a template version.
import { config } from "./config.js";
import { loadPending } from "./pipeline.js";
import { sendMeta, sendMetaTemplate } from "./meta.js";
import { sendTwilio, twilioOn } from "./twilio.js";
import { logTemplate } from "./ai.js";

const WINDOW_MS = 23.5 * 3600_000; // a little inside Meta's 24 hours
const chatOutbox = new Map(); // demo chat page: sender -> [messages]

/** The demo chat page collects messages pushed to its foreman (it polls /chat/poll). */
export function takeChatOutbox(sender) {
  const list = chatOutbox.get(sender) ?? [];
  chatOutbox.delete(sender);
  return list;
}

export async function lastInbound(to) {
  return (await loadPending())[to]?.lastInboundAt ?? 0;
}

/**
 * Send a message the bot starts. `template` = { name, params } is used when outside the 24h window.
 * Returns { ok, via, error }. via: "chat page" | "whatsapp" | "template" | "twilio" | "log".
 */
export async function notify(to, { text, template }) {
  if (to === config.chatSender) {
    const list = chatOutbox.get(to) ?? [];
    list.push({ text, at: Date.now() });
    chatOutbox.set(to, list);
    return { ok: true, via: "chat page" };
  }
  // +44 7700 900000–900999 is Ofcom's range for drama/fiction: the demo team uses it, and no real phone has it.
  // Never send those through the real WhatsApp account.
  if (/^whatsapp:\+447700900\d{3}$/.test(to)) {
    console.log(`[demo number, not sent to ${to}] ${text.split("\n")[0]}`);
    return { ok: true, via: "demo (not sent)" };
  }
  if (config.meta.token) {
    const inWindow = Date.now() - (await lastInbound(to)) < WINDOW_MS;
    if (inWindow) return { ...(await sendMeta(to, { text })), via: "whatsapp" };
    if (!template?.name) return { ok: false, via: "whatsapp", error: "Not messaged in 24h and no approved template is set, so WhatsApp won't deliver it" };
    const r = await sendMetaTemplate(to, { ...template, language: config.templateLanguage });
    if (r.ok) await logTemplate(template.name); // Meta charges per template message; replies in the 24h window are free
    return { ...r, via: "template" };
  }
  if (twilioOn()) return { ...(await sendTwilio(to, { text })), via: "twilio" };
  console.log(`[would send to ${to}] ${text}`);
  return { ok: true, via: "log" };
}
