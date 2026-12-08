// Offline test of the Meta WhatsApp path: a mock Graph API stands in for Meta, the server runs with
// the fixture extractor, and signed webhook calls play the part of WhatsApp. Uses Groq for the voice
// note step when GROQ_API_KEY is set (npm run test:meta loads .env for that).
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { createHmac } from "node:crypto";
import path from "node:path";
import { config } from "./config.js";

const MOCK = 3398, APP = 3397, SECRET = "test-app-secret", VERIFY = "test-verify";
const SENDER = "447700900999";
const sent = []; // messages the server sent through the mock Graph API
let uploads = 0;

const wav = await readFile(path.join(config.root, "fixtures/audio/1-happy-path.wav"));
const mock = createServer(async (req, res) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const body = Buffer.concat(chunks);
  if (req.headers.authorization !== "Bearer test-token") return res.writeHead(401).end();
  if (req.url === "/v23.0/media-1") return res.end(JSON.stringify({ url: `http://localhost:${MOCK}/blob/media-1`, mime_type: "audio/wav" }));
  if (req.url === "/blob/media-1") return res.end(wav);
  if (req.url === "/v23.0/PNID/media") {
    uploads++;
    if (!body.includes("%PDF")) return res.writeHead(400).end("not a pdf");
    return res.end(JSON.stringify({ id: `pdf-${uploads}` }));
  }
  if (req.url === "/v23.0/PNID/messages") {
    sent.push(JSON.parse(body));
    return res.end(JSON.stringify({ messages: [{ id: "wamid.x" }] }));
  }
  res.writeHead(404).end();
}).listen(MOCK);

const app = spawn(process.execPath, ["src/server.js"], {
  cwd: config.root,
  env: {
    ...process.env,
    PORT: String(APP),
    EXTRACTOR: "fixture",
    FIXTURE_REPORT: path.join(config.root, "fixtures/sample-report.json"),
    PUBLIC_BASE_URL: "https://example.test",
    META_ACCESS_TOKEN: "test-token",
    META_PHONE_NUMBER_ID: "PNID",
    META_APP_SECRET: SECRET,
    META_VERIFY_TOKEN: VERIFY,
    META_GRAPH_BASE: `http://localhost:${MOCK}`,
    META_GRAPH_VERSION: "v23.0",
    TWILIO_ACCOUNT_SID: "",
    TWILIO_AUTH_TOKEN: "",
  },
  stdio: ["ignore", "pipe", "inherit"],
});
await new Promise((ok) => app.stdout.on("data", (d) => String(d).includes("WhatsApp:") && ok()));

const base = `http://localhost:${APP}`;
let failed = 0;
const check = (name, cond) => (console.log(`${cond ? "PASS" : "FAIL"}  ${name}`), cond || failed++);

const event = (message) => JSON.stringify({
  object: "whatsapp_business_account",
  entry: [{ changes: [{ field: "messages", value: { messaging_product: "whatsapp", messages: [{ from: SENDER, timestamp: "1", ...message }] } }] }],
});
const post = (body, sign = true) =>
  fetch(`${base}/whatsapp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(sign && { "X-Hub-Signature-256": "sha256=" + createHmac("sha256", SECRET).update(body).digest("hex") }),
    },
    body,
  });
async function waitFor(count, ms = 60000) {
  const end = Date.now() + ms;
  while (sent.length < count && Date.now() < end) await new Promise((r) => setTimeout(r, 200));
  return sent.length >= count;
}

try {
  let r = await fetch(`${base}/whatsapp?hub.mode=subscribe&hub.verify_token=${VERIFY}&hub.challenge=12345`);
  check("webhook verification echoes the challenge", r.status === 200 && (await r.text()) === "12345");
  r = await fetch(`${base}/whatsapp?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=12345`);
  check("wrong verify token is refused", r.status === 403);

  const textMsg = event({ id: "wamid.text1", type: "text", text: { body: "Elm Road, sunny, six groundworkers, poured the slab." } });
  r = await post(textMsg, false);
  check("unsigned webhook is refused", r.status === 403);
  r = await post(textMsg.replace("poured", "POURED"), true);
  check("signed webhook is accepted", r.status === 200);
  await waitFor(1);
  const draft = sent.at(-1);
  check("draft PDF comes back as an uploaded document", draft?.type === "document" && draft.document.id.startsWith("pdf-") && draft.to === SENDER);
  check("document caption carries the draft summary", /SR-\d{8}-[0-9A-F]{4} is ready/.test(draft?.document?.caption ?? ""));

  await post(textMsg.replace("poured", "POURED"), true); // Meta redelivery of the same message id
  await new Promise((r) => setTimeout(r, 1500));
  check("duplicate delivery is ignored", sent.length === 1);

  await post(event({ id: "wamid.cancel1", type: "text", text: { body: "CANCEL" } }));
  await waitFor(2);
  check("CANCEL is answered with a text message", sent.at(-1)?.type === "text" && /cancel|discard/i.test(sent.at(-1).text.body));

  if (config.whisper) {
    await post(event({ id: "wamid.voice1", type: "audio", audio: { id: "media-1", mime_type: "audio/ogg; codecs=opus", voice: true } }));
    await waitFor(4);
    check("voice note gets the 'Got it' acknowledgement", sent[2]?.type === "text" && sent[2].text.body.startsWith("🎙️"));
    check("voice note is downloaded, transcribed and returned as a PDF", sent[3]?.type === "document");
    await post(event({ id: "wamid.cancel2", type: "text", text: { body: "CANCEL" } }));
    await waitFor(5);
  } else console.log("SKIP  voice note (no GROQ_API_KEY / OPENAI_API_KEY)");
} finally {
  app.kill();
  mock.close();
}
console.log(failed ? `\n${failed} check(s) failed` : "\nAll Meta checks passed");
process.exit(failed ? 1 : 0);
