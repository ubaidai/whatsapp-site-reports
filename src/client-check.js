// Install checklist for one client: run through `npm run client -- check <slug>`.
// ✅ ready · ⚠️ works but worth fixing · ❌ must fix before go-live. Exit code 1 if anything is ❌.
import { existsSync, readdirSync } from "node:fs";
import { config } from "./config.js";
import { loadBrand, loadGlossary, loadJobs, loadTeam } from "./data.js";
import { loadUsers } from "./office-auth.js";

const rows = [];
const ok = (area, text) => rows.push(["✅", area, text]);
const warn = (area, text) => rows.push(["⚠️ ", area, text]);
const bad = (area, text) => rows.push(["❌", area, text]);
const env = process.env;
const set = (k) => !!env[k]?.trim();

// ---- company ----
const brand = await loadBrand();
if (!brand.company || brand.company.includes("{{")) bad("Company", "brand.json has no company name");
else ok("Company", `${brand.company} (${brand.initials})`);
if (!brand.address || !brand.phone) warn("Company", "Add the address and phone to brand.json: they print on every PDF");
if (!brand.documentRef) warn("Company", "No form reference (documentRef) in brand.json, e.g. their QA form number");

// ---- jobs and team ----
const jobs = await loadJobs();
const team = await loadTeam();
if (!jobs.length) bad("Jobs", "data/jobs.csv is empty: the bot can only file reports to listed jobs");
else ok("Jobs", `${jobs.length} active job${jobs.length > 1 ? "s" : ""}`);
const dupJobs = jobs.map((j) => j.job_number).filter((n, i, a) => a.indexOf(n) !== i);
if (dupJobs.length) bad("Jobs", `Job number listed twice: ${[...new Set(dupJobs)].join(", ")}`);
for (const j of jobs.filter((j) => !j.site_name || !j.address)) warn("Jobs", `${j.job_number}: missing site name or address`);

if (!team.length) bad("Team", "data/team.csv is empty: nobody can send reports");
else ok("Team", `${team.length} people`);
for (const t of team.filter((t) => !/^whatsapp:\+\d{8,15}$/.test(t.phone))) bad("Team", `${t.name}: phone "${t.phone}" must look like whatsapp:+447...`);
for (const t of team.filter((t) => /^whatsapp:\+447700900\d{3}$/.test(t.phone))) warn("Team", `${t.name} has a made-up demo number (+44 7700 900xxx): replace it with their real mobile`);
const names = (s) => String(s ?? "").split(/\s*(?:\/|,|&|\band\b)\s*/i).map((n) => n.trim().toLowerCase()).filter(Boolean);
for (const j of jobs) {
  const managers = names(j.site_manager);
  if (!managers.length) warn("Reminders", `${j.site_name || j.job_number}: no site_manager, so nobody is reminded about it`);
  for (const m of managers.filter((m) => !team.some((t) => t.name.toLowerCase() === m)))
    warn("Reminders", `${j.site_name || j.job_number}: site manager "${m}" is not in team.csv, so they can't be reminded`);
}

// ---- words and documents ----
const glossary = await loadGlossary();
ok("Site words", `${glossary.length} terms (add their subcontractor nicknames and plant names)`);
const docs = existsSync(config.paths.brain) ? readdirSync(config.paths.brain).filter((f) => /\.(md|txt)$/i.test(f)) : [];
if (!docs.length) warn("Brain", "No documents yet: import their handbook, job packs, RAMS and rates (npm run client -- import-docs)");
else ok("Brain", `${docs.length} document${docs.length > 1 ? "s" : ""}`);

// ---- AI ----
if (!config.claudeVia) bad("AI", "No Claude key (ANTHROPIC_API_KEY or OPENROUTER_API_KEY in shared.env)");
else ok("AI", `Claude via ${config.claudeVia}, model ${config.claudeModel}`);
if (!config.whisper) bad("AI", "No speech-to-text key (GROQ_API_KEY or OPENAI_API_KEY): voice notes won't work");
else ok("AI", `Voice notes via ${config.whisper}`);

// ---- WhatsApp ----
if (set("META_ACCESS_TOKEN") && set("META_PHONE_NUMBER_ID")) {
  ok("WhatsApp", `Meta number ID ${env.META_PHONE_NUMBER_ID}`);
  if (!set("META_APP_SECRET")) bad("WhatsApp", "META_APP_SECRET missing: webhook calls can't be verified");
  if (!set("META_VERIFY_TOKEN")) bad("WhatsApp", "META_VERIFY_TOKEN missing");
} else if (set("TWILIO_ACCOUNT_SID")) warn("WhatsApp", "Twilio only: fine for a trial, move to their own Meta number before go-live");
else bad("WhatsApp", "No WhatsApp number connected (META_ACCESS_TOKEN + META_PHONE_NUMBER_ID)");
if (!config.publicBaseUrl) bad("Server", "PUBLIC_BASE_URL not set: Meta can't reach the webhook");
else if (!config.publicBaseUrl.startsWith("https://")) bad("Server", "PUBLIC_BASE_URL must be https://");
else ok("Server", `${config.publicBaseUrl}/whatsapp is the webhook URL to give Meta`);

// ---- filing and email ----
const dl = config.delivery;
const filingNeeds = { folder: ["FILING_FOLDER"], sharepoint: ["MS_TENANT_ID", "MS_CLIENT_ID", "MS_CLIENT_SECRET", "SHAREPOINT_DRIVE_ID"], gdrive: ["GDRIVE_FOLDER_ID"] };
if (dl.filing === "none") warn("Filing", "Reports stay on the server only (FILING=none). Set folder, sharepoint or gdrive");
else if (!filingNeeds[dl.filing]) bad("Filing", `FILING=${dl.filing} is not one of none, folder, sharepoint, gdrive`);
else {
  const missing = filingNeeds[dl.filing].filter((k) => !set(k));
  if (missing.length) bad("Filing", `${dl.filing} needs ${missing.join(", ")}`);
  else if (dl.filing === "folder" && !existsSync(dl.folder)) bad("Filing", `Folder not found on this machine: ${dl.folder}`);
  else if (dl.filing === "gdrive" && !set("GOOGLE_SERVICE_ACCOUNT_JSON") && !set("GOOGLE_SERVICE_ACCOUNT_FILE")) bad("Filing", "gdrive needs GOOGLE_SERVICE_ACCOUNT_JSON (on Railway) or GOOGLE_SERVICE_ACCOUNT_FILE");
  else if (dl.filing === "gdrive" && !set("GOOGLE_SERVICE_ACCOUNT_JSON") && !existsSync(env.GOOGLE_SERVICE_ACCOUNT_FILE)) bad("Filing", `Key file not found: ${env.GOOGLE_SERVICE_ACCOUNT_FILE}`);
  else ok("Filing", `${dl.filing}${dl.filing === "folder" ? ` → ${dl.folder}` : ""}`);
  if (dl.filing === "folder") warn("Filing", "A local folder only works when the server runs on their own PC. On Railway use sharepoint or gdrive");
}
const emailNeeds = { smtp: ["SMTP_HOST", "EMAIL_FROM"], graph: ["MS_TENANT_ID", "MS_CLIENT_ID", "MS_CLIENT_SECRET", "EMAIL_FROM"] };
if (dl.email === "none") warn("Email", "The office isn't emailed reports (EMAIL=none)");
else if (!emailNeeds[dl.email]) bad("Email", `EMAIL=${dl.email} is not one of none, smtp, graph`);
else {
  const missing = emailNeeds[dl.email].filter((k) => !set(k));
  if (missing.length) bad("Email", `${dl.email} needs ${missing.join(", ")}`);
  else if (!dl.to.length) bad("Email", "OFFICE_EMAIL is empty: who gets the reports?");
  else ok("Email", `${dl.email} from ${dl.from} to ${dl.to.join(", ")}${dl.safetyTo.length ? `; H&S copies to ${dl.safetyTo.join(", ")}` : ""}`);
}

// ---- reminders ----
const r = config.reminders;
if (!r.on) warn("Reminders", "Diary reminders are off");
else if (!r.template) warn("Reminders", `On at ${r.time}, but no REMINDER_TEMPLATE: anyone who hasn't messaged in 24h won't get it`);
else ok("Reminders", `${r.days} at ${r.time}, template ${r.template}`);
const w = config.weekly;
if (w.on && !w.email.length && !w.whatsapp.length) warn("Weekly", "Friday summary has no recipients (WEEKLY_EMAIL / WEEKLY_WHATSAPP)");
else if (w.on) {
  ok("Weekly", `day ${w.day} at ${w.time} to ${[...w.email, ...w.whatsapp].join(", ")}`);
  if (w.email.length && dl.email === "none") bad("Weekly", "WEEKLY_EMAIL is set but EMAIL=none, so it can't be sent");
}

// ---- dashboard ----
const users = await loadUsers();
if (!users.some((u) => u.role === "admin")) bad("Dashboard", "No admin login (npm run client -- user <slug> add <name> \"<Full name>\" admin)");
else ok("Dashboard", `${users.length} login${users.length > 1 ? "s" : ""}: ${users.map((u) => `${u.username} (${u.role})`).join(", ")}`);
if (existsSync(`${config.clientDir}/office-logins.txt`)) warn("Dashboard", "office-logins.txt still holds the first password: hand it over privately, then delete the file");

// ---- print ----
console.log(`\n${brand.company} — install check (${config.clientDir})\n`);
const width = Math.max(...rows.map((x) => x[1].length));
for (const [icon, area, text] of rows) console.log(`${icon} ${area.padEnd(width)}  ${text}`);
const fails = rows.filter((x) => x[0] === "❌").length;
const warns = rows.filter((x) => x[0].startsWith("⚠")).length;
console.log(`\n${fails ? `${fails} to fix before go-live` : "Ready to go live"}${warns ? `, ${warns} worth a look` : ""}.`);
process.exit(fails ? 1 : 0);
