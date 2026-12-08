// End-to-end check with real Whisper + Claude: npm run test:real
// Plays the four fixture voice notes through the same path WhatsApp messages take.
import { rm } from "node:fs/promises";
import path from "node:path";
import { config } from "./config.js";
import { handleMessage } from "./conversation.js";
import { transcribe } from "./transcribe.js";

if (!config.claudeVia || !config.whisper) {
  console.error("Missing keys: set ANTHROPIC_API_KEY or OPENROUTER_API_KEY, plus GROQ_API_KEY (or OPENAI_API_KEY), in .env");
  process.exit(1);
}

const audio = (name) => path.join(config.root, "fixtures/audio", `${name}.wav`);
const DAVE = "whatsapp:+447700900123";
const KEV = "whatsapp:+447700900456";

const steps = [
  ["Happy path: new voice note", DAVE, { audio: "1-happy-path" }],
  ["Correction by voice", DAVE, { audio: "3-correction" }],
  ["Approve", DAVE, { text: "OK" }],
  ["Unclear site", KEV, { audio: "2-unclear-site" }],
  ["Pick site 2", KEV, { text: "2" }],
  ["Approve", KEV, { text: "ok" }],
  ["Incident", DAVE, { audio: "4-incident" }],
  ["Approve", DAVE, { text: "OK" }],
];

await rm(path.join(config.paths.out, "pending.json"), { force: true });
for (const [label, sender, input] of steps) {
  const started = Date.now();
  const transcript = input.audio ? await transcribe(audio(input.audio)) : input.text;
  const replies = await handleMessage({ sender, transcript });
  console.log(`\n=== ${label} (${sender.slice(-4)}) · ${((Date.now() - started) / 1000).toFixed(1)}s`);
  if (input.audio) console.log(`🎙️  ${transcript}`);
  for (const r of replies) console.log(`💬 ${r.text}${r.pdfPath ? `\n📎 ${r.pdfPath}` : ""}`);
}
console.log(`\nRegister: ${path.join(config.paths.out, "register.csv")}`);
