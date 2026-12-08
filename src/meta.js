// Meta WhatsApp Cloud API: webhook verification, signature check, inbound parsing, media download, sending.
// https://developers.facebook.com/docs/whatsapp/cloud-api
import { readFile } from "node:fs/promises";
import { createHmac, timingSafeEqual } from "node:crypto";
import path from "node:path";
import { config } from "./config.js";

const { token, phoneNumberId, appSecret, verifyToken, graphVersion } = config.meta;
const graph = (p) => `${config.meta.graphBase}/${graphVersion}/${p}`;
const auth = () => ({ Authorization: `Bearer ${token}` });

// GET /whatsapp?hub.mode=subscribe&hub.verify_token=...&hub.challenge=... when you save the webhook in the Meta app.
export function verifyChallenge(query) {
  const ok = verifyToken && query.get("hub.mode") === "subscribe" && query.get("hub.verify_token") === verifyToken;
  return ok ? query.get("hub.challenge") : null;
}

// X-Hub-Signature-256 = "sha256=" + HMAC-SHA256(app secret, raw body)
export function validMetaSignature(rawBody, header = "") {
  if (!config.publicBaseUrl) return true; // local testing only
  if (!appSecret) return false; // public but can't verify: refuse rather than let anyone spend API credits
  const expected = "sha256=" + createHmac("sha256", appSecret).update(rawBody).digest("hex");
  return header.length === expected.length && timingSafeEqual(Buffer.from(header), Buffer.from(expected));
}

// Webhook body -> [{ id, sender, text, audio }]. Status updates (sent/delivered/read) carry no messages and are skipped.
export function parseMetaMessages(body) {
  const out = [];
  for (const entry of body.entry ?? [])
    for (const change of entry.changes ?? [])
      for (const m of change.value?.messages ?? [])
        out.push({
          id: m.id,
          sender: `whatsapp:+${m.from}`, // same shape as Twilio, so data/team.csv works for both
          text: m.text?.body ?? "",
          audio: m.audio ? { id: m.audio.id, mime: m.audio.mime_type ?? "audio/ogg" } : null,
        });
  return out;
}

export async function downloadMetaMedia(mediaId) {
  const info = await fetch(graph(mediaId), { headers: auth() });
  if (!info.ok) throw new Error(`Media lookup failed (${info.status}): ${await info.text()}`);
  const { url, mime_type } = await info.json();
  const res = await fetch(url, { headers: auth() }); // the media URL also needs the token
  if (!res.ok) throw new Error(`Media download failed (${res.status})`);
  return { buffer: Buffer.from(await res.arrayBuffer()), mime: mime_type };
}

async function uploadPdf(pdfPath) {
  const form = new FormData();
  form.set("messaging_product", "whatsapp");
  form.set("type", "application/pdf");
  form.set("file", new Blob([await readFile(pdfPath)], { type: "application/pdf" }), path.basename(pdfPath));
  const res = await fetch(graph(`${phoneNumberId}/media`), { method: "POST", headers: auth(), body: form });
  if (!res.ok) throw new Error(`PDF upload failed (${res.status}): ${await res.text()}`);
  return (await res.json()).id;
}

async function post(to, message) {
  const res = await fetch(graph(`${phoneNumberId}/messages`), {
    method: "POST",
    headers: { ...auth(), "Content-Type": "application/json" },
    body: JSON.stringify({ messaging_product: "whatsapp", recipient_type: "individual", to: to.replace(/^whatsapp:\+?/, ""), ...message }),
  });
  if (res.ok) return { ok: true };
  const error = `Meta send failed (${res.status}): ${(await res.text()).slice(0, 300)}`;
  console.error(error);
  return { ok: false, error };
}

// PDFs are uploaded to Meta rather than linked, so the server never has to expose /files/ publicly.
// Free-form messages only reach someone who messaged in the last 24 hours; otherwise use sendMetaTemplate.
export async function sendMeta(to, { text, pdfPath }) {
  const message = pdfPath
    ? { type: "document", document: { id: await uploadPdf(pdfPath), filename: path.basename(pdfPath), caption: text } }
    : { type: "text", text: { body: text } };
  return post(to, message);
}

/**
 * A pre-approved template (WhatsApp Manager > Message templates), the only way to start a conversation.
 * Meta refuses parameters with new lines, tabs or more than 4 spaces in a row, so they are flattened here.
 */
export async function sendMetaTemplate(to, { name, language = "en_GB", params = [] }) {
  const clean = (p) => String(p).replace(/[\r\n\t]+/g, " · ").replace(/ {4,}/g, "   ").slice(0, 1000);
  return post(to, {
    type: "template",
    template: { name, language: { code: language }, components: params.length ? [{ type: "body", parameters: params.map((p) => ({ type: "text", text: clean(p) })) }] : [] },
  });
}
