// One Claude client for the whole app, plus the usage log: every Claude call, every transcription and every
// WhatsApp template is written to output/usage.jsonl with what it cost, so each client's margin is visible.
// Prices are USD. Claude prices are from Anthropic's price list (Nov 2026); the Groq/OpenAI Whisper and Meta
// template prices are estimates: override them with the env settings below.
import Anthropic from "@anthropic-ai/sdk";
import { existsSync } from "node:fs";
import { appendFile, mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { config } from "./config.js";

let client;
export function claude() {
  if (!config.claudeVia) throw new Error("Set ANTHROPIC_API_KEY or OPENROUTER_API_KEY");
  return (client ??= config.claudeVia === "openrouter"
    ? new Anthropic({ baseURL: "https://openrouter.ai/api", apiKey: null, authToken: process.env.OPENROUTER_API_KEY })
    : new Anthropic());
}

// USD per million tokens: input, output, 5-minute cache write, cache read.
const PRICES = [
  [/opus-5[.-]5/, { in: 4, out: 20, write: 5, read: 0.2 }],
  [/sonnet-5[.-]5/, { in: 2, out: 10, write: 2.5, read: 0.2 }],
  [/haiku-5[.-]5/, { in: 0.1, out: 0.5, write: 0.125, read: 0.01 }],
  [/fable-5[.-]1/, { in: 10, out: 50, write: 12.5, read: 0.25 }],
];
const env = process.env;
const num = (v, d) => (v != null && v !== "" && !Number.isNaN(Number(v)) ? Number(v) : d);
export const rates = {
  whisperPerHour: num(env.WHISPER_USD_PER_HOUR, config.whisper === "openai" ? 0.36 : 0.111), // estimate
  whisperMinSeconds: config.whisper === "openai" ? 0 : 10, // Groq bills at least 10 s per request
  templateUsd: num(env.WA_TEMPLATE_USD, 0.03), // estimate for a UK utility template; check Meta's rate card
  usdToGbp: num(env.USD_TO_GBP, 0.79), // estimate; set the current rate
  openrouterFee: config.claudeVia === "openrouter" ? num(env.OPENROUTER_FEE, 0.055) : 0, // OpenRouter's credit fee
};

export function claudeCost(model, u = {}) {
  const p = PRICES.find(([re]) => re.test(model))?.[1] ?? PRICES[0][1]; // unknown model: price as Opus, never under-count
  const usd = ((u.input_tokens ?? 0) * p.in + (u.output_tokens ?? 0) * p.out + (u.cache_creation_input_tokens ?? 0) * p.write + (u.cache_read_input_tokens ?? 0) * p.read) / 1e6;
  return usd * (1 + rates.openrouterFee);
}

const LOG = () => path.join(config.paths.out, "usage.jsonl");
async function write(entry) {
  try {
    await mkdir(config.paths.out, { recursive: true });
    await appendFile(LOG(), JSON.stringify({ at: new Date().toISOString(), ...entry }) + "\n");
  } catch (err) {
    console.error("Usage log:", err.message); // never let accounting break a report
  }
}

/** After every Claude call. kind: extract | assistant | brain | weekly | import */
export function logClaude(kind, model, usage) {
  const u = usage ?? {};
  return write({ kind, model, input: u.input_tokens ?? 0, output: u.output_tokens ?? 0, cacheWrite: u.cache_creation_input_tokens ?? 0, cacheRead: u.cache_read_input_tokens ?? 0, usd: claudeCost(model, u) });
}
export function logTranscription(seconds) {
  const billed = Math.max(seconds ?? 0, rates.whisperMinSeconds);
  return write({ kind: "transcribe", seconds: Math.round((seconds ?? 0) * 10) / 10, usd: (billed / 3600) * rates.whisperPerHour });
}
export function logTemplate(name) {
  return write({ kind: "whatsapp-template", template: name, usd: rates.templateUsd });
}

export async function loadUsage() {
  if (!existsSync(LOG())) return [];
  return (await readFile(LOG(), "utf8")).split("\n").filter(Boolean).flatMap((l) => {
    try { return [JSON.parse(l)]; } catch { return []; }
  });
}
