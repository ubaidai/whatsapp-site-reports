// One folder per client firm. Every firm runs as its own process with its own data, logins, WhatsApp number
// and storage; they share only our AI keys (shared.env).
//
//   npm run client -- new <slug> "<Company name>" [--initials AB] [--primary #1F4E3D] [--accent #E8A33D] [--admin <username> "<Full name>"]
//   npm run client -- list
//   npm run client -- check <slug>          install checklist: what's set up, what's missing
//   npm run client -- start <slug>          run that firm's server (its PORT from clients/<slug>/.env)
//   npm run client -- import-docs <slug> <folder>   their PDFs, Word and text files -> Brain documents
//   npm run client -- foreman-guide <slug>   the printable one-page foreman guide in their colours
//   npm run client -- user <slug> add|reset|remove|list ...   office dashboard logins for that firm
//   npm run client -- deploy <slug> [--project <railway id>] [--go]   its own Railway service (dry run without --go)
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { cp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLIENTS = process.env.CLIENTS_DIR ? path.resolve(root, process.env.CLIENTS_DIR) : path.join(root, "clients");
const TEMPLATE = path.join(root, "clients", "_template");
const [cmd, slug, ...rest] = process.argv.slice(2);
const die = (msg) => (console.error(msg), process.exit(1));
const dirOf = (s) => path.join(CLIENTS, s);
const flag = (name, fallback) => {
  const i = rest.indexOf(`--${name}`);
  return i >= 0 && rest[i + 1] ? rest[i + 1] : fallback;
};

function clients() {
  return existsSync(CLIENTS) ? readdirSync(CLIENTS).filter((d) => !d.startsWith("_") && existsSync(path.join(CLIENTS, d, "data", "brand.json"))) : [];
}
function envOf(s) {
  const file = path.join(dirOf(s), ".env");
  return existsSync(file) ? Object.fromEntries(readFileSync(file, "utf8").split(/\r?\n/).filter((l) => /^[A-Z_]+=/.test(l)).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)])) : {};
}
function need(s) {
  if (!s) die("Which client? e.g. npm run client -- check acme-groundworks");
  if (!existsSync(path.join(dirOf(s), "data", "brand.json"))) die(`No client "${s}". Known: ${clients().join(", ") || "none yet"}`);
}

/** Run a script as this client: shared AI keys first, then the client's own .env, with CLIENT_DIR set. */
function runAs(s, script, args = [], { inherit = true } = {}) {
  const envFiles = [path.join(root, "shared.env"), path.join(dirOf(s), ".env")].map((f) => `--env-file-if-exists=${f}`);
  // Only this client's settings: drop every app setting from the shell (the demo's or another firm's), keep the
  // system ones (Chrome needs them to render PDFs).
  const APP = /^(META_|TWILIO_|MS_|GOOGLE_|GDRIVE_|SHAREPOINT_|SMTP_|EMAIL|OFFICE_|SAFETY_|FILING|PUBLIC_BASE_URL$|PORT$|REMINDER|WEEKLY|CHAT_SENDER$|CLIENT_DIR$|BRAIN_|EXTRACTOR$|FIXTURE_|ANTHROPIC_|OPENROUTER_|GROQ_|OPENAI_|CLAUDE_|REPORT_TIMEZONE$|WHATSAPP_)/;
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !APP.test(k)));
  env.CLIENT_DIR = dirOf(s);
  const child = spawn(process.execPath, [...envFiles, path.join(root, "src", script), ...args], { cwd: root, env, stdio: inherit ? "inherit" : "pipe" });
  return child;
}
const wait = (child) => new Promise((ok) => child.on("exit", (code) => ok(code ?? 1)));

if (cmd === "new") {
  const company = rest.find((r) => !r.startsWith("--") && !rest[rest.indexOf(r) - 1]?.startsWith("--"));
  if (!slug || !/^[a-z0-9][a-z0-9-]{1,40}$/.test(slug)) die("Give a short id in lower case, e.g. acme-groundworks");
  if (!company) die('Give the company name in quotes, e.g. "Acme Groundworks Ltd"');
  if (existsSync(dirOf(slug))) die(`clients/${slug} already exists`);
  const initials = flag("initials", company.replace(/\b(ltd|limited|plc|llp|group|uk)\b/gi, "").split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0].toUpperCase()).join(""));
  const hex = /^#[0-9a-f]{6}$/i;
  const primary = flag("primary", "#1F4E3D");
  const accent = flag("accent", "#E8A33D");
  if (!hex.test(primary) || !hex.test(accent)) die("Colours must look like #1F4E3D");
  const ports = clients().map((c) => Number(envOf(c).PORT)).filter(Boolean);
  const port = Math.max(3400, ...ports) + 1;

  await cp(TEMPLATE, dirOf(slug), { recursive: true });
  const fill = (t) => t.replaceAll("{{COMPANY}}", company.replaceAll('"', "'")).replaceAll("{{INITIALS}}", initials).replaceAll("{{PRIMARY}}", primary)
    .replaceAll("{{ACCENT}}", accent).replaceAll("{{PORT}}", String(port)).replaceAll("{{SLUG}}", slug).replaceAll("{{VERIFY_TOKEN}}", randomBytes(18).toString("base64url"));
  const brandFile = path.join(dirOf(slug), "data", "brand.json");
  await writeFile(brandFile, fill(await readFile(brandFile, "utf8")));
  const tmpl = path.join(dirOf(slug), "client.env");
  await writeFile(path.join(dirOf(slug), ".env"), fill(await readFile(tmpl, "utf8")));
  await rm(tmpl);

  const i = rest.indexOf("--admin");
  const admin = i >= 0 ? [rest[i + 1], rest[i + 2] && !rest[i + 2].startsWith("--") ? rest[i + 2] : rest[i + 1]] : ["admin", "Office admin"];
  const child = runAs(slug, "office-user.js", ["add", admin[0], admin[1], "admin"], { inherit: false });
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => process.stderr.write(d));
  if ((await wait(child)) !== 0) die("Could not create the admin login");
  const pw = out.match(/Password for \S+: (\S+)/)?.[1];
  await writeFile(path.join(dirOf(slug), "office-logins.txt"), `${company} office dashboard (keep private; delete once handed over)\nUsername: ${admin[0]}\nPassword: ${pw}\n`);
  console.log(`Created clients/${slug} for ${company} (initials ${initials}, port ${port}).
The admin login is in clients/${slug}/office-logins.txt.
Next: fill in data/jobs.csv and data/team.csv, put their documents in with import-docs, set up .env, then:
  npm run client -- check ${slug}`);
  process.exit(0);
}

if (cmd === "list") {
  const list = clients();
  if (!list.length) console.log("No clients yet. Make one: npm run client -- new <slug> \"<Company>\"");
  for (const c of list) {
    const brand = JSON.parse(readFileSync(path.join(dirOf(c), "data", "brand.json"), "utf8"));
    const e = envOf(c);
    console.log(`${c.padEnd(24)} ${brand.company.padEnd(32)} port ${e.PORT ?? "?"}  ${e.PUBLIC_BASE_URL || "(not public yet)"}`);
  }
  process.exit(0);
}

if (cmd === "start") {
  need(slug);
  const child = runAs(slug, "server.js");
  process.on("SIGINT", () => child.kill("SIGINT"));
  process.exit(await wait(child));
}
if (cmd === "check") {
  need(slug);
  process.exit(await wait(runAs(slug, "client-check.js")));
}
if (cmd === "import-docs") {
  need(slug);
  if (!rest[0]) die("Which folder? e.g. npm run client -- import-docs acme D:/Clients/Acme/documents");
  process.exit(await wait(runAs(slug, "import-docs.js", [path.resolve(rest[0])])));
}
if (cmd === "foreman-guide") {
  need(slug);
  process.exit(await wait(runAs(slug, "foreman-guide.js")));
}
if (cmd === "deploy") {
  need(slug);
  const child = spawn(process.execPath, [path.join(root, "src", "deploy.js"), slug, ...rest], { cwd: root, stdio: "inherit", env: process.env });
  process.exit(await wait(child));
}
if (cmd === "user") {
  need(slug);
  process.exit(await wait(runAs(slug, "office-user.js", rest)));
}
die(`Commands: new, list, check, start, import-docs, user, foreman-guide, deploy. See the top of src/client.js.`);
