// The 6pm chase: anyone responsible for a site with no diary filed today gets one WhatsApp nudge.
// Who is responsible: the job's site_manager in data/jobs.csv (several names with "/"), matched to data/team.csv.
// A foreman can answer NO WORK so the office sees the site was closed, not forgotten.
// Also the scheduler that fires reminders and the Friday summary (src/weekly.js).
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { config } from "./config.js";
import { loadFiledReports, loadJobs, loadTeam } from "./data.js";
import { isoDate, loadPending } from "./pipeline.js";
import { notify } from "./notify.js";

const STATE = () => path.join(config.paths.out, "reminders.json");
const NO_WORK = () => path.join(config.paths.out, "no-work.json");

async function readJson(file, fallback) {
  return existsSync(file) ? JSON.parse(await readFile(file, "utf8")) : fallback;
}
async function writeJson(file, data) {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file + ".tmp", JSON.stringify(data, null, 1));
  for (let i = 0; ; i++) {
    try {
      return await rename(file + ".tmp", file);
    } catch (err) {
      if (!["EPERM", "EBUSY", "EACCES"].includes(err.code) || i >= 20) throw err;
      await new Promise((r) => setTimeout(r, 25 * (i + 1)));
    }
  }
}
export const loadReminderState = () => readJson(STATE(), { reminders: {}, weekly: {} });
export const saveReminderState = (s) => writeJson(STATE(), s);
export const loadNoWork = () => readJson(NO_WORK(), {});

// ---------- time in the firm's zone ----------
export function localNow(d = new Date()) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", { timeZone: config.timezone, hour: "2-digit", minute: "2-digit", weekday: "short", hourCycle: "h23" })
      .formatToParts(d).map((p) => [p.type, p.value]),
  );
  const weekday = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].indexOf(parts.weekday) + 1;
  return { date: isoDate(d), time: `${parts.hour}:${parts.minute}`, weekday };
}
export function parseDays(spec) {
  const days = new Set();
  for (const part of String(spec).split(",")) {
    const [a, b] = part.split("-").map((n) => Number(n.trim()));
    for (let n = a; n <= (b || a); n++) if (n >= 1 && n <= 7) days.add(n);
  }
  return days;
}
const weekdayOf = (iso) => ((new Date(`${iso}T12:00:00Z`).getUTCDay() + 6) % 7) + 1;
export const isWorkingDay = (iso) => parseDays(config.reminders.days).has(weekdayOf(iso)) && !config.reminders.skipDates.includes(iso);

const names = (s) => String(s ?? "").split(/\s*(?:\/|,|&|\band\b)\s*/i).map((n) => n.trim().toLowerCase()).filter(Boolean);

/** Every active job's diary status for a date: filed, no work, or missing, and who to chase. */
export async function diaryStatus(date = isoDate()) {
  const [jobs, team, reports, noWork, pending, state] = await Promise.all([
    loadJobs(), loadTeam(), loadFiledReports(), loadNoWork(), loadPending(), loadReminderState(),
  ]);
  const sent = state.reminders[date] ?? {};
  return jobs.map((j) => {
    const filed = reports.filter((r) => r.job_number === j.job_number && r.report_date === date);
    const responsible = team.filter((t) => names(j.site_manager).includes(t.name.toLowerCase()));
    const drafts = Object.entries(pending)
      .filter(([, s]) => s?.draft && s.draft.report?.job_number === j.job_number && s.draft.submittedAt && s.draft.id.includes(date.replaceAll("-", "")))
      .map(([sender, s]) => ({ sender, id: s.draft.id }));
    const reminded = responsible.map((t) => sent[t.phone]).filter((r) => r?.jobs?.includes(j.job_number));
    return {
      job: j.job_number, site: j.site_name, manager: j.site_manager,
      filed: filed.map((r) => ({ id: r.id, by: r.submittedBy })),
      noWork: noWork[date]?.[j.job_number] ?? null,
      draft: drafts[0] ?? null,
      responsible: responsible.map((t) => ({ name: t.name, phone: t.phone })),
      reminded: reminded.map((r) => ({ at: r.at, ok: r.ok, via: r.via, error: r.error ?? null })),
    };
  });
}

const list = (items) => (items.length <= 1 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`);

/**
 * Chase every responsible person with a site still missing today's diary. Each person once per day
 * (force = send again, from the dashboard). Returns what was sent.
 */
export async function runReminders({ date = isoDate(), force = false } = {}) {
  const status = await diaryStatus(date);
  const missing = status.filter((s) => !s.filed.length && !s.noWork);
  const byPerson = new Map();
  for (const s of missing)
    for (const p of s.responsible) {
      const entry = byPerson.get(p.phone) ?? { ...p, jobs: [] };
      entry.jobs.push(s);
      byPerson.set(p.phone, entry);
    }
  const state = await loadReminderState();
  state.reminders[date] ??= {};
  const results = [];
  for (const p of byPerson.values()) {
    if (state.reminders[date][p.phone]?.ok && !force) continue;
    const first = p.name.split(" ")[0];
    const sites = list(p.jobs.map((j) => j.site));
    const drafts = p.jobs.filter((j) => j.draft?.sender === p.phone);
    const lines = [`Hi ${first} 👋 No site diary filed yet today for ${sites}.`];
    if (drafts.length) lines.push(`Your draft ${drafts.map((j) => j.draft.id).join(", ")} is waiting: reply OK to file it.`);
    lines.push("Send a quick voice note of today's update, or reply NO WORK if nobody was on site.");
    const r = await notify(p.phone, {
      text: lines.join("\n"),
      template: config.reminders.template ? { name: config.reminders.template, params: [first, sites] } : null,
    });
    const record = { at: new Date().toISOString(), jobs: p.jobs.map((j) => j.job), ok: r.ok, via: r.via, ...(r.error && { error: r.error }) };
    state.reminders[date][p.phone] = record;
    results.push({ name: p.name, phone: p.phone, sites, ...record });
    console.log(`Reminder: ${p.name} (${sites}) ${r.ok ? `sent via ${r.via}` : `NOT sent: ${r.error}`}`);
  }
  // Keep 60 days of history.
  for (const d of Object.keys(state.reminders).sort().slice(0, -60)) delete state.reminders[d];
  await saveReminderState(state);
  return { date, missing: missing.map((m) => m.site), sent: results, unassigned: missing.filter((m) => !m.responsible.length).map((m) => m.site) };
}

// ---------- NO WORK replies ----------
export const NO_WORK_RE = /^(no work|nobody on site|no one on site|no-one on site|not on site|site (was )?closed|rained off all day)\b/i;

/** "NO WORK" (optionally naming a site) -> marks today's missing diaries for this person as no work. */
export async function markNoWork(sender, text) {
  const date = isoDate();
  const [team, status] = await Promise.all([loadTeam(), diaryStatus(date)]);
  const person = team.find((t) => t.phone === sender);
  const lower = text.toLowerCase();
  const named = status.filter((s) => lower.includes(s.site.toLowerCase()) || lower.includes(s.job.toLowerCase()));
  const mine = status.filter((s) => s.responsible.some((r) => r.phone === sender) && !s.filed.length && !s.noWork);
  const targets = named.length ? named : mine;
  if (!targets.length) {
    return `Which site had no work today? Reply e.g. "NO WORK ${status[0]?.site ?? "Elm Road"}".`;
  }
  const already = targets.filter((s) => s.filed.length);
  const mark = targets.filter((s) => !s.filed.length);
  const noWork = await loadNoWork();
  noWork[date] ??= {};
  for (const s of mark) noWork[date][s.job] = { by: person?.name ?? sender.replace(/^whatsapp:/, ""), at: new Date().toISOString(), note: text.slice(0, 200) };
  await writeJson(NO_WORK(), noWork);
  const parts = [];
  if (mark.length) parts.push(`👍 Noted: no work at ${list(mark.map((s) => s.site))} today. I won't chase you for ${mark.length > 1 ? "them" : "it"}, and the office can see it.`);
  if (already.length) parts.push(`${list(already.map((s) => s.site))} already has a diary filed today, so I've left it.`);
  return parts.join("\n");
}

// ---------- scheduler ----------
let timer;
const done = { remind: null, weekly: null }; // dates already handled by this process (the state file is the real record)
export function startScheduler(everyMs = 60_000) {
  if (timer) return;
  const tick = async () => {
    const now = localNow();
    try {
      if (config.reminders.on && isWorkingDay(now.date) && now.time >= config.reminders.time && now.time < config.reminders.until && done.remind !== now.date) {
        done.remind = now.date;
        await runReminders({ date: now.date });
      }
      if (config.weekly.on && now.weekday === config.weekly.day && now.time >= config.weekly.time && done.weekly !== now.date) {
        done.weekly = now.date;
        const { sendWeekly } = await import("./weekly.js");
        await sendWeekly({ to: now.date });
      }
    } catch (err) {
      console.error("Scheduler:", err);
    }
  };
  timer = setInterval(tick, everyMs);
  timer.unref();
  tick();
}
