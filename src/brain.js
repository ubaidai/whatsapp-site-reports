// Company Brain: answers staff questions from the firm's own records, on the same WhatsApp number as the reports.
// Sources: the client's documents (data/brain/*.md|txt), the job and team lists, every approved site diary
// (the .json saved next to each filed PDF), the register and the timesheets. Every answer names its sources.
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { z } from "zod";
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { config } from "./config.js";
import { claude, logClaude } from "./ai.js";
import { isoDate } from "./pipeline.js";
import { loadFiledReports, loadJobs, loadTeam } from "./data.js";

const AnswerSchema = z.object({
  answer: z.string().describe("The WhatsApp reply: plain UK English, under 120 words, figures and names exact"),
  sources: z
    .array(z.string())
    .describe("Labels of the sources the answer used, exactly as written in the [SOURCE: ...] headers. Empty if none."),
  found: z.boolean().describe("false when the records do not contain the answer"),
});

const SYSTEM = `You are the Company Brain for {COMPANY}, a UK groundworks contractor. Site staff and office staff ask you questions on WhatsApp. You answer only from the COMPANY RECORDS below, which are the firm's own documents, job lists, approved daily site reports and timesheets.

Rules:
- Use only the records. Never guess a spec, rate, phone number, date, count or name. If the records do not say, set found=false and say so in one line, and suggest who to ask (a contact from the records, or the office).
- Quote figures exactly as written (e.g. "A393 mesh, 40mm cover"). For totals across reports or timesheet rows, add them up carefully and say which days or reports you counted.
- Health and safety: report incidents and near misses exactly as recorded; never play them down.
- Dates: TODAY is given. "This week" means Monday to today; "last week" means the previous Monday to Sunday.
- Keep it short and practical, like a helpful site office: a direct answer first, then the key detail. Answer what was asked; add at most one extra fact, and only if they would clearly need it. Lists are fine. No markdown headings, no tables (this is WhatsApp). At most one emoji.
- The person asking may follow up ("and on Brookfield?"): use the RECENT CHAT to understand what they mean.
- sources lists only the [SOURCE: ...] labels you actually used.`;

const MAX_CHARS = 400_000; // about 100k tokens; above this, only the most relevant sections are sent

const line = (label, items) => (items?.length ? ` ${label}: ${items.join("; ")}.` : "");
function diaryText(r, jobs) {
  const site = jobs.find((j) => j.job_number === r.job_number)?.site_name ?? "";
  const labour = r.labour?.map((l) => `${l.count ?? "?"} ${l.item}${l.company ? ` (${l.company})` : ""}${l.hours != null ? ` ${l.hours}h each` : ""}`);
  const plant = r.plant?.map((p) => `${p.count ?? "?"} ${p.item}`);
  return (
    `${r.report_date} ${r.job_number} ${site}, submitted by ${r.submittedBy}${r.amends ? `, amends ${r.amends}` : ""}.` +
    (r.weather ? ` Weather: ${r.weather}.` : "") +
    (r.site_hours ? ` Site hours: ${r.site_hours}.` : "") +
    line("Labour", labour) + line("Plant", plant) + line("Work completed", r.work_completed) + line("Deliveries", r.deliveries) +
    line("Delays", r.delays) + line("INCIDENTS", r.incidents) + line("NEAR MISSES", r.near_misses) + line("Visitors", r.visitors) +
    line("Next day", r.next_day_plan) +
    (!r.incidents?.length && !r.near_misses?.length ? " No incidents or near misses recorded." : "")
  );
}

async function readIf(file) {
  return existsSync(file) ? readFile(file, "utf8") : "";
}

/** Everything the Brain knows, as labelled sections. Read fresh on every question, so new reports count at once. */
export async function loadKnowledge() {
  const [jobs, team] = await Promise.all([loadJobs(), loadTeam()]);
  const docs = [];
  if (existsSync(config.paths.brain)) {
    for (const f of (await readdir(config.paths.brain)).filter((f) => /\.(md|txt)$/i.test(f)).sort()) {
      const text = await readFile(path.join(config.paths.brain, f), "utf8");
      const title = text.match(/^#\s+(.+)$/m)?.[1]?.trim() ?? f;
      docs.push({ label: title, text });
    }
  }
  docs.push({ label: "Job list", text: jobs.map((j) => `${j.job_number} | ${j.site_name} | ${j.address} | client ${j.client} | site manager ${j.site_manager}`).join("\n") });
  docs.push({ label: "Team list", text: team.map((t) => `${t.name} | ${t.role} | ${t.phone.replace(/^whatsapp:/, "")}`).join("\n") });

  // Approved diaries, newest first. Each is its own source so answers can cite the report id.
  const records = (await loadFiledReports()).filter((r) => !r.detailsMissing);
  const diaries = records.map((r) => ({ label: `Site report ${r.id}`, text: diaryText(r, jobs), date: r.report_date }));

  const live = [];
  const timesheets = await readIf(path.join(config.paths.out, "timesheets.csv"));
  if (timesheets.trim()) live.push({ label: "Timesheets", text: timesheets.trim() });
  const register = await readIf(path.join(config.paths.out, "register.csv"));
  if (register.trim()) live.push({ label: "Report register", text: register.trim() });
  return { docs, diaries, live };
}

const words = (s) => new Set(s.toLowerCase().match(/[a-z0-9]{3,}/g) ?? []);

/** Only for big clients: keep the most relevant document sections and the newest diaries within the budget. */
function trim({ docs, diaries, live }, question) {
  const q = words(question);
  const sections = docs.flatMap((d) =>
    d.text.split(/\n(?=## )/).map((part, i) => ({ label: d.label, text: i ? `(section of ${d.label})\n${part}` : part })),
  );
  const score = (t) => [...words(t)].filter((w) => q.has(w)).length;
  const ranked = sections.map((s) => ({ ...s, score: score(s.text) })).sort((a, b) => b.score - a.score);
  const out = [];
  let used = live.reduce((n, s) => n + s.text.length, 0);
  for (const s of [...ranked.slice(0, 40), ...diaries]) {
    if (used + s.text.length > MAX_CHARS) continue;
    out.push(s);
    used += s.text.length;
  }
  return { stable: out, live };
}

const block = (sections) => sections.map((s) => `[SOURCE: ${s.label}]\n${s.text}`).join("\n\n");

/** One question (plus recent chat) -> { answer, sources, found }. */
export async function askBrain({ question, history = [], company }) {
  if (!config.claudeVia) throw new Error("Set ANTHROPIC_API_KEY or OPENROUTER_API_KEY for the Company Brain");

  const k = await loadKnowledge();
  const total = [...k.docs, ...k.diaries, ...k.live].reduce((n, s) => n + s.text.length, 0);
  // Documents change rarely, so they sit in a cached block; diaries, timesheets and the register change daily.
  const { stable, live } = total > MAX_CHARS ? trim(k, question) : { stable: k.docs, live: [...k.diaries, ...k.live] };

  const today = new Date().toLocaleDateString("en-GB", { timeZone: config.timezone, weekday: "long" });
  const chat = history.map((h) => `${h.role === "user" ? "Them" : "You"}: ${h.text}`).join("\n") || "none";
  const response = await claude().messages.parse({
    model: config.brainModel ?? config.claudeModel,
    max_tokens: 8000,
    system: [
      { type: "text", text: SYSTEM.replace("{COMPANY}", company) },
      { type: "text", text: `COMPANY RECORDS (documents):\n\n${block(stable)}`, cache_control: { type: "ephemeral" } },
      { type: "text", text: `COMPANY RECORDS (site reports, timesheets, register):\n\n${block(live) || "none yet"}` },
    ],
    messages: [{ role: "user", content: `TODAY: ${today} ${isoDate()}\n\nRECENT CHAT:\n${chat}\n\nQUESTION:\n${question}` }],
    output_config: { effort: config.brainEffort, format: zodOutputFormat(AnswerSchema) },
  });
  await logClaude("brain", config.brainModel ?? config.claudeModel, response.usage);
  if (!response.parsed_output) throw new Error(`No answer (stop_reason: ${response.stop_reason})`);
  const a = response.parsed_output;
  const known = new Set([...stable, ...live].map((s) => s.label));
  a.sources = [...new Set(a.sources)].filter((s) => known.has(s));
  a.usage = response.usage;
  return a;
}

/** The WhatsApp message: the answer, then where it came from. */
export function formatAnswer(a) {
  return a.sources.length ? `${a.answer}\n\n📎 ${a.sources.join(" · ")}` : a.answer;
}
