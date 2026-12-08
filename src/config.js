import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// One folder per client firm (clients/<slug>, made by `npm run client:new`): its data/ and output/ live there,
// so each firm runs as its own process with its own records. Unset = the Northgate demo in this folder.
const clientDir = process.env.CLIENT_DIR ? path.resolve(root, process.env.CLIENT_DIR) : root;
const env = process.env;

function findChrome() {
  if (env.CHROME_PATH) return env.CHROME_PATH;
  const candidates = [
    "C:/Program Files/Google/Chrome/Application/chrome.exe",
    "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
    "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/google-chrome",
  ];
  return candidates.find((p) => existsSync(p)) ?? null;
}

export const config = {
  root,
  extractor: env.EXTRACTOR ?? "claude", // "claude" | "fixture"
  // Claude directly (ANTHROPIC_API_KEY) or through OpenRouter's Anthropic-compatible endpoint (OPENROUTER_API_KEY).
  claudeVia: env.ANTHROPIC_API_KEY ? "anthropic" : env.OPENROUTER_API_KEY ? "openrouter" : null,
  claudeModel: env.CLAUDE_MODEL ?? (env.ANTHROPIC_API_KEY || !env.OPENROUTER_API_KEY ? "claude-opus-5-5" : "anthropic/claude-opus-5.5"),
  claudeEffort: env.CLAUDE_EFFORT ?? "low", // extraction is simple; raise if quality drops
  // Company Brain answers. Same model by default; a cheaper one (e.g. Sonnet) can be set once answers are checked.
  brainModel: env.BRAIN_MODEL ?? null,
  brainEffort: env.BRAIN_EFFORT ?? "medium", // adding up hours across reports needs a little more thought
  whisper: env.GROQ_API_KEY ? "groq" : env.OPENAI_API_KEY ? "openai" : null,
  timezone: env.REPORT_TIMEZONE ?? "Europe/London",
  audioRetentionDays: Number(env.AUDIO_RETENTION_DAYS ?? 30), // voice notes are deleted after this; reports and transcripts stay
  chrome: findChrome(),
  port: Number(env.PORT ?? 3000),
  publicBaseUrl: (env.PUBLIC_BASE_URL ?? "").replace(/\/$/, ""),
  // Meta WhatsApp Cloud API (developers.facebook.com > your app > WhatsApp > API Setup). Used when the token is set.
  meta: {
    token: env.META_ACCESS_TOKEN,
    phoneNumberId: env.META_PHONE_NUMBER_ID,
    appSecret: env.META_APP_SECRET, // App settings > Basic; signs every webhook call
    verifyToken: env.META_VERIFY_TOKEN, // any string you choose; typed again in the webhook settings
    graphVersion: env.META_GRAPH_VERSION ?? "v25.0",
    graphBase: env.META_GRAPH_BASE ?? "https://graph.facebook.com", // overridden only by the local mock test
  },
  // Nudges the bot sends itself (src/reminders.js, src/weekly.js). Times are in REPORT_TIMEZONE.
  reminders: {
    on: (env.REMINDERS ?? "on") !== "off",
    time: env.REMINDER_TIME ?? "18:00", // when to chase missing diaries
    until: env.REMINDER_UNTIL ?? "21:00", // if the server was down at REMINDER_TIME, still send until this time
    days: env.REMINDER_DAYS ?? "1-5", // ISO weekdays: 1 = Monday ... 7 = Sunday; "1-5" or "1,2,3,4,5,6"
    skipDates: (env.REMINDER_SKIP_DATES ?? "").split(",").map((s) => s.trim()).filter(Boolean), // bank holidays, shutdowns
    template: env.REMINDER_TEMPLATE, // approved WhatsApp template: {{1}} name, {{2}} sites
  },
  weekly: {
    on: (env.WEEKLY_SUMMARY ?? "on") !== "off",
    day: Number(env.WEEKLY_DAY ?? 5), // Friday
    time: env.WEEKLY_TIME ?? "16:00",
    email: (env.WEEKLY_EMAIL ?? "").split(",").map((s) => s.trim()).filter(Boolean),
    whatsapp: (env.WEEKLY_WHATSAPP ?? "").split(",").map((s) => s.trim()).filter(Boolean), // +44... numbers
    template: env.WEEKLY_TEMPLATE, // approved WhatsApp template: {{1}} name, {{2}} one-line summary
    ai: (env.WEEKLY_AI ?? "on") !== "off", // three plain-English highlights written by Claude from the week's data
  },
  chatSender: env.CHAT_SENDER ?? "whatsapp:+447700900456", // the localhost chat page talks as this foreman (from team.csv)
  templateLanguage: env.WHATSAPP_TEMPLATE_LANGUAGE ?? "en_GB",
  twilio: {
    sid: env.TWILIO_ACCOUNT_SID,
    token: env.TWILIO_AUTH_TOKEN,
    from: env.TWILIO_WHATSAPP_FROM, // e.g. whatsapp:+14155238886 (sandbox)
  },
  // Where approved reports go after filing locally. See src/delivery.js and .env.example.
  delivery: {
    filing: env.FILING ?? "none", // none | folder | sharepoint | gdrive
    folder: env.FILING_FOLDER, // e.g. a OneDrive/SharePoint-synced or network folder
    basePath: (env.FILING_BASE_PATH ?? "Jobs").replace(/^\/+|\/+$/g, ""), // folder inside SharePoint/Drive
    email: env.EMAIL ?? "none", // none | smtp | graph
    to: (env.OFFICE_EMAIL ?? "").split(",").map((s) => s.trim()).filter(Boolean),
    safetyTo: (env.SAFETY_EMAIL ?? "").split(",").map((s) => s.trim()).filter(Boolean), // extra copy when H&S is reported
    from: env.EMAIL_FROM, // the sending mailbox
    smtp: { host: env.SMTP_HOST, port: Number(env.SMTP_PORT ?? 587), user: env.SMTP_USER, pass: env.SMTP_PASS },
    ms: {
      tenant: env.MS_TENANT_ID, clientId: env.MS_CLIENT_ID, clientSecret: env.MS_CLIENT_SECRET,
      driveId: env.SHAREPOINT_DRIVE_ID,
      loginBase: env.MS_LOGIN_BASE ?? "https://login.microsoftonline.com", // overridden only by the mock test
      graphBase: env.MS_GRAPH_BASE ?? "https://graph.microsoft.com",
    },
    google: {
      keyFile: env.GOOGLE_SERVICE_ACCOUNT_FILE, // JSON key of a service account that is a member of the shared drive
      keyJson: env.GOOGLE_SERVICE_ACCOUNT_JSON, // or the key itself (on Railway, where there is no key file)
      folderId: env.GDRIVE_FOLDER_ID, // the top folder, inside a Shared Drive (service accounts have no own storage)
      tokenUrl: env.GOOGLE_TOKEN_URL, // overridden only by the mock test; normally taken from the key file
      apiBase: env.GOOGLE_API_BASE ?? "https://www.googleapis.com",
    },
  },
  clientDir,
  isDemo: clientDir === root,
  paths: {
    jobs: path.join(clientDir, "data/jobs.csv"),
    team: path.join(clientDir, "data/team.csv"),
    brand: path.join(clientDir, "data/brand.json"),
    glossary: path.join(clientDir, "data/glossary.csv"),
    users: path.join(clientDir, "data/office-users.json"),
    brain: env.BRAIN_DIR ?? path.join(clientDir, "data/brain"), // the client's documents: .md or .txt, one per document
    fixtureReport: env.FIXTURE_REPORT ?? path.join(root, "fixtures/sample-report.json"),
    out: path.join(clientDir, "output"),
  },
};
