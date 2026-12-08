// WhatsApp webhook at {PUBLIC_BASE_URL}/whatsapp, for either provider:
//   Meta Cloud API (JSON, used when META_ACCESS_TOKEN is set) or the Twilio sandbox (form posts).
//
// Transcription + Claude + PDF can take longer than a webhook may wait, so the webhook
// acknowledges straight away and the real replies go out through the provider's API when ready.
import { createServer } from "node:http";
import { createReadStream, existsSync } from "node:fs";
import { mkdir, readdir, rm, stat, writeFile } from "node:fs/promises";
import { createHmac, timingSafeEqual } from "node:crypto";
import path from "node:path";
import { config } from "./config.js";
import { handleMessage } from "./conversation.js";
import { loadBrand, loadTeam } from "./data.js";
import { loadPending, savePending } from "./pipeline.js";
import { transcribe } from "./transcribe.js";
import { handleOffice } from "./office.js";
import { sendTwilio, twilioAuth } from "./twilio.js";
import { takeChatOutbox } from "./notify.js";
import { startScheduler } from "./reminders.js";
import { signedFileUrl, verifyFileUrl } from "./links.js";
import { emailOn, filingLabel, startDeliveryWorker } from "./delivery.js";
import { downloadMetaMedia, parseMetaMessages, sendMeta, validMetaSignature, verifyChallenge } from "./meta.js";

const { token } = config.twilio;
const MAX_BODY = 25 * 1024 * 1024; // a long voice note from the chat page is a few MB
async function readBody(req) {
  // Refuse before reading when the size is declared; otherwise stop once it passes the limit.
  if (Number(req.headers["content-length"] ?? 0) > MAX_BODY) throw Object.assign(new Error("Request too large"), { status: 413 });
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > MAX_BODY) throw Object.assign(new Error("Request too large"), { status: 413 });
    chunks.push(c);
  }
  return Buffer.concat(chunks); // raw bytes: Meta's signature is over these exactly
}

// https://www.twilio.com/docs/usage/webhooks/webhooks-security
function validTwilioSignature(req, params) {
  if (!config.publicBaseUrl) return true; // local testing only
  if (!token) return false; // public but can't verify: refuse rather than let anyone spend API credits
  const url = config.publicBaseUrl + req.url;
  const data = url + [...params.keys()].sort().map((k) => k + params.get(k)).join("");
  const expected = createHmac("sha1", token).update(data).digest("base64");
  const got = req.headers["x-twilio-signature"] ?? "";
  return got.length === expected.length && timingSafeEqual(Buffer.from(got), Buffer.from(expected));
}

async function downloadTwilioMedia(url, mime) {
  const res = await fetch(url, { headers: { Authorization: twilioAuth() } }); // follows Twilio's redirect to the CDN
  if (!res.ok) throw new Error(`Media download failed (${res.status})`);
  return { buffer: Buffer.from(await res.arrayBuffer()), mime };
}

async function saveAudio({ buffer, mime }) {
  const ext = mime.includes("ogg") ? "ogg" : mime.split("/")[1]?.split(";")[0] || "bin";
  const dir = path.join(config.paths.out, "audio");
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, `${Date.now()}.${ext}`);
  await writeFile(file, buffer);
  pruneAudio(dir).catch((e) => console.error(`Audio clean-up failed: ${e.message}`));
  return file;
}

/** Voice notes are only needed to write the report: delete them after AUDIO_RETENTION_DAYS (0 = keep forever). */
async function pruneAudio(dir, days = config.audioRetentionDays) {
  if (!days) return;
  const cutoff = Date.now() - days * 86_400_000;
  for (const f of await readdir(dir)) {
    const p = path.join(dir, f);
    if ((await stat(p)).mtimeMs < cutoff) await rm(p, { force: true });
  }
}

// Shared by both providers. `fetchAudio` is null for text messages.
let inFlight = 0; // messages still being processed: a redeploy waits for them (see SIGTERM below)
async function processInbound({ sender, text, fetchAudio, send }) {
  inFlight++;
  try {
    let transcript = text ?? "";
    if (fetchAudio) transcript = await transcribe(await saveAudio(await fetchAudio()));
    if (!transcript.trim()) return send(sender, { text: "Send a voice note with today's site update to start a report." });
    for (const reply of await handleMessage({ sender, transcript })) await send(sender, reply);
  } catch (err) {
    console.error(err);
    await send(sender, { text: "Sorry, something went wrong making that report. Please try again, or tell the office." });
  } finally {
    inFlight--;
  }
}

const ACK = "🎙️ Got it, writing up your report…";
const seen = new Set(); // Meta can deliver the same message twice; remember recent ids

async function handleMeta(req, res, raw) {
  if (!validMetaSignature(raw, req.headers["x-hub-signature-256"])) return res.writeHead(403).end("Bad signature");
  res.writeHead(200).end(); // answer first: Meta retries anything slow
  const body = JSON.parse(raw.toString("utf8"));
  // Meta can accept a send and fail to deliver it later; the reason only arrives as a status update.
  for (const s of body.entry?.flatMap((e) => e.changes ?? []).flatMap((c) => c.value?.statuses ?? []) ?? [])
    if (s.status === "failed") console.error(`Meta delivery failed to ${s.recipient_id}: ${JSON.stringify(s.errors)}`);
  for (const m of parseMetaMessages(body)) {
    if (seen.has(m.id)) continue;
    seen.add(m.id);
    if (seen.size > 1000) seen.delete(seen.values().next().value);
    console.log(`Meta: ${m.audio ? "voice note" : "text"} from ${m.sender}`);
    if (m.audio) await sendMeta(m.sender, { text: ACK });
    processInbound({
      sender: m.sender,
      text: m.text,
      fetchAudio: m.audio && (() => downloadMetaMedia(m.audio.id)),
      send: sendMeta,
    });
  }
}

function handleTwilio(req, res, raw) {
  const params = new URLSearchParams(raw.toString("utf8"));
  if (!validTwilioSignature(req, params)) return res.writeHead(403).end("Bad signature");
  const mime = params.get("MediaContentType0") ?? "";
  const isAudio = Number(params.get("NumMedia") ?? 0) > 0 && mime.startsWith("audio/");
  processInbound({
    sender: params.get("From"),
    text: params.get("Body"),
    fetchAudio: isAudio && (() => downloadTwilioMedia(params.get("MediaUrl0"), mime)),
    send: sendTwilio,
  });
  res.writeHead(200, { "Content-Type": "text/xml" });
  res.end(`<?xml version="1.0" encoding="UTF-8"?><Response>${isAudio ? `<Message>${ACK}</Message>` : ""}</Response>`);
}

// Requests through the tunnel carry Cloudflare's header and the public host name; only direct local requests pass.
const isLocal = (req) =>
  !req.headers["cf-connecting-ip"] && /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(req.headers.host ?? "");
const CHAT_SENDER = config.chatSender; // Kev Shah, Foreman, in data/team.csv
const fileUrl = (pdf) => signedFileUrl(pdf);

async function handleChat(req, res, url) {
  const json = (body) => res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(body));
  if (req.method === "GET" && url.pathname === "/chat") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    return createReadStream(path.join(config.root, "public/chat.html")).pipe(res);
  }
  if (req.method === "POST" && url.pathname === "/chat/send") {
    const raw = await readBody(req);
    const type = req.headers["content-type"] ?? "";
    const transcript = type.startsWith("audio/")
      ? await transcribe(await saveAudio({ buffer: raw, mime: type }))
      : (JSON.parse(raw.toString("utf8")).text ?? "");
    const replies = transcript.trim()
      ? await handleMessage({ sender: CHAT_SENDER, transcript })
      : [{ text: "I couldn't hear anything in that voice note. Please try again." }];
    return json({
      transcript,
      replies: await Promise.all(replies.map(async (r) => ({ text: r.text, pdf: r.pdfPath && (await fileUrl(r.pdfPath)), file: r.pdfPath && path.basename(r.pdfPath) }))),
    });
  }
  // Branding for the page, so each client's demo shows their own firm.
  if (req.method === "GET" && url.pathname === "/chat/info") {
    const [{ company, initials }, team] = await Promise.all([loadBrand(), loadTeam()]);
    const me = team.find((t) => t.phone === CHAT_SENDER);
    return json({ company, initials, sender: me?.name ?? "Foreman", senderInitials: (me?.name ?? "F").split(" ").map((w) => w[0]).join("").slice(0, 2).toUpperCase(), demo: config.isDemo });
  }
  // Messages the bot started itself (e.g. the 6pm diary reminder) for the chat page's foreman.
  if (req.method === "GET" && url.pathname === "/chat/poll") return json({ messages: takeChatOutbox(CHAT_SENDER) });
  if (req.method === "POST" && url.pathname === "/chat/reset") {
    const pending = await loadPending();
    delete pending[CHAT_SENDER];
    await savePending(pending);
    return json({ ok: true });
  }
  res.writeHead(404).end();
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://localhost");

    if (req.method === "GET" && url.pathname === "/whatsapp") {
      const challenge = verifyChallenge(url.searchParams);
      return challenge ? res.writeHead(200, { "Content-Type": "text/plain" }).end(challenge) : res.writeHead(403).end();
    }

    if (req.method === "POST" && url.pathname === "/whatsapp") {
      const raw = await readBody(req);
      const isJson = (req.headers["content-type"] ?? "").includes("application/json");
      return await (isJson ? handleMeta(req, res, raw) : handleTwilio(req, res, raw)); // await: errors land in the catch below, not crash the server
    }

    // Local test without WhatsApp: POST /simulate {"from": "whatsapp:+44...", "text": "..."} -> replies as JSON.
    // Disabled once PUBLIC_BASE_URL is set, so it is never reachable from the internet.
    if (req.method === "POST" && url.pathname === "/simulate" && !config.publicBaseUrl) {
      const { from: sender = "whatsapp:+447700900123", text } = JSON.parse((await readBody(req)).toString("utf8"));
      const replies = await handleMessage({ sender, transcript: text });
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify(replies, null, 2));
    }

    // WhatsApp-style chat page for demos and recording, on this laptop only. It runs the same assistant as WhatsApp.
    if (url.pathname === "/chat" || url.pathname.startsWith("/chat/")) {
      if (!isLocal(req)) return res.writeHead(404).end();
      return await handleChat(req, res, url);
    }

    // Office dashboard (login required): reports, timesheets, H&S, the Company Brain and settings.
    if (url.pathname === "/office" || url.pathname.startsWith("/office/")) return await handleOffice(req, res, url);

    // Serve generated PDFs so Twilio can attach them (Meta uploads them instead). Only files under output/, only PDFs.
    // Only through a signed link that hasn't expired (links.js).
    if (req.method === "GET" && url.pathname.startsWith("/files/")) {
      const file = await verifyFileUrl(url);
      if (!file || !existsSync(file)) return res.writeHead(404).end();
      res.writeHead(200, { "Content-Type": "application/pdf", "Cache-Control": "private, no-store", "X-Robots-Tag": "noindex" });
      return createReadStream(file).pipe(res);
    }

    // Railway's health check. Says nothing about the client.
    if (url.pathname === "/health") return res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ ok: true, busy: inFlight }));
    if (url.pathname === "/") return res.writeHead(200).end("OK");
    res.writeHead(404).end();
  } catch (err) {
    if (err.status === 413) {
      res.writeHead(413, { Connection: "close" }).end("Too large");
      return req.destroy();
    }
    console.error(err);
    if (!res.headersSent) res.writeHead(500).end("Error");
  }
});

server.listen(config.port, () => {
  console.log(`Listening on http://localhost:${config.port}`);
  console.log(`Extractor: ${config.extractor} | Whisper: ${config.whisper ?? "none"} | Browser: ${config.chrome ?? "NOT FOUND"}`);
  const meta = config.meta.token ? "Meta Cloud API" : null;
  const twilio = config.twilio.sid ? "Twilio" : null;
  console.log(`WhatsApp: ${[meta, twilio].filter(Boolean).join(" + ") || "none (replies are logged; use POST /simulate)"}`);
  console.log(`Delivery: filing ${filingLabel() ?? "off"} | email ${emailOn() ? `${config.delivery.email} to ${config.delivery.to.join(", ")}` : "off"}`);
  startDeliveryWorker();
  const r = config.reminders, w = config.weekly;
  console.log(`Reminders: ${r.on ? `days ${r.days} at ${r.time}` : "off"} | Weekly summary: ${w.on ? `day ${w.day} at ${w.time} to ${[...w.email, ...w.whatsapp].join(", ") || "nobody yet (WEEKLY_EMAIL / WEEKLY_WHATSAPP)"}` : "off"}`);
  startScheduler();
});

// Railway sends SIGTERM before a redeploy or restart: stop taking requests, let reports in progress finish
// (up to 25 s), then exit. Deliveries, drafts and reminders are all on disk, so nothing else is lost.
for (const sig of ["SIGTERM", "SIGINT"]) {
  process.once(sig, () => {
    console.log(`${sig}: finishing ${inFlight} message(s) in progress, then stopping`);
    server.close();
    const end = Date.now() + 25_000;
    const wait = setInterval(() => {
      if (inFlight === 0 || Date.now() > end) {
        clearInterval(wait);
        process.exit(0);
      }
    }, 200);
  });
}

// Background work (deliveries, reminders, replies) has its own error handling; this is the backstop, so one
// unexpected error is logged instead of taking every foreman's reports offline until a restart.
process.on("unhandledRejection", (err) => console.error("Unhandled error (server kept running):", err));
