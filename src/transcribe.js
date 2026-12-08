import { readFile } from "node:fs/promises";
import path from "node:path";
import { config } from "./config.js";
import { loadGlossary, loadJobs } from "./data.js";
import { logTranscription } from "./ai.js";

const ENDPOINTS = {
  groq: { url: "https://api.groq.com/openai/v1/audio/transcriptions", model: "whisper-large-v3", key: "GROQ_API_KEY" },
  openai: { url: "https://api.openai.com/v1/audio/transcriptions", model: "whisper-1", key: "OPENAI_API_KEY" },
};

/** Audio file (WhatsApp sends .ogg/opus) -> plain-text transcript. */
export async function transcribe(audioPath) {
  if (!config.whisper) throw new Error("Set GROQ_API_KEY or OPENAI_API_KEY to transcribe audio");
  const { url, model, key } = ENDPOINTS[config.whisper];

  const form = new FormData();
  form.append("file", new Blob([await readFile(audioPath)]), path.basename(audioPath));
  form.append("model", model);
  form.append("language", "en");
  form.append("response_format", "verbose_json"); // includes the audio length, for the cost log
  // Domain words and the live site names help Whisper with jargon and place names ("Elm Road", not "William wrote").
  const sites = (await loadJobs()).map((j) => j.site_name).join(", ");
  // Newest glossary terms last (the ones foremen taught it); Whisper keeps only the end of a long prompt.
  const terms = (await loadGlossary()).map((g) => g.term.split("/")[0].trim()).join(", ");
  const prompt = `Construction site update for ${sites}: banksman, dumper reversing, 360 excavator, near miss, plot, ${terms}.`;
  form.append("prompt", prompt.length > 800 ? prompt.slice(-800) : prompt);

  const res = await fetch(url, { method: "POST", headers: { Authorization: `Bearer ${process.env[key]}` }, body: form });
  if (!res.ok) throw new Error(`Transcription failed (${res.status}): ${await res.text()}`);
  const body = await res.json();
  await logTranscription(body.duration);
  return body.text.trim();
}
