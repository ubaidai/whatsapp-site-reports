// Deploys one client to its own Railway service:
//   npm run client -- deploy <slug> --project <railway project id>    shows the plan (dry run)
//   npm run client -- deploy <slug> --go                               does it
// First time it creates the service, a 1 GB volume at /data and a public domain. Every time it sets the
// variables (the client's .env + our shared.env AI keys, values piped through stdin so they never appear in a
// command line or this output) and uploads a build folder holding the code and ONLY this client's starting data.
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const [slug, ...args] = process.argv.slice(2);
const go = args.includes("--go");
const flag = (n) => (args.includes(`--${n}`) ? args[args.indexOf(`--${n}`) + 1] : undefined);
const CLIENTS = process.env.CLIENTS_DIR ? path.resolve(root, process.env.CLIENTS_DIR) : path.join(root, "clients");
const dir = path.join(CLIENTS, slug ?? "");
const die = (m) => (console.error(m), process.exit(1));
if (!slug || !existsSync(path.join(dir, "data", "brand.json"))) die(`No client "${slug}"`);

const stateFile = path.join(dir, ".deploy.json");
const state = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, "utf8")) : {};
state.project = flag("project") ?? state.project;
state.environment = flag("environment") ?? state.environment ?? "production";
state.service = state.service ?? slug;
if (!state.project) die("First deploy: give the Railway project id, e.g. --project 1a2b3c... (railway list, or the project URL)");

const parseEnv = (file) => existsSync(file)
  ? Object.fromEntries(readFileSync(file, "utf8").split(/\r?\n/).filter((l) => /^[A-Z_][A-Z0-9_]*=/.test(l)).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]))
  : {};
const vars = { ...parseEnv(path.join(root, "shared.env")), ...parseEnv(path.join(dir, ".env")) };
for (const k of ["PORT", "CLIENT_DIR", "EXTRACTOR", "FIXTURE_REPORT", "CHROME_PATH"]) delete vars[k]; // Railway sets PORT; the image sets the rest
for (const k of Object.keys(vars)) if (vars[k] === "") delete vars[k];
vars.CLIENT_DIR = "/data/client";
if (state.domain) vars.PUBLIC_BASE_URL = `https://${state.domain}`;
const warnings = [];
if (vars.FILING === "folder") warnings.push("FILING=folder can't work on Railway (no local folder). Reports will wait in the queue: switch to sharepoint or gdrive.");
if (vars.GOOGLE_SERVICE_ACCOUNT_FILE && !vars.GOOGLE_SERVICE_ACCOUNT_JSON) {
  if (existsSync(vars.GOOGLE_SERVICE_ACCOUNT_FILE)) {
    vars.GOOGLE_SERVICE_ACCOUNT_JSON = JSON.stringify(JSON.parse(readFileSync(vars.GOOGLE_SERVICE_ACCOUNT_FILE, "utf8")));
    delete vars.GOOGLE_SERVICE_ACCOUNT_FILE;
  } else warnings.push(`Google key file not found: ${vars.GOOGLE_SERVICE_ACCOUNT_FILE}`);
}

// ---- the build folder: code + this client's starting data only ----
const stage = path.join(dir, ".deploy", "app");
await rm(stage, { recursive: true, force: true });
await mkdir(stage, { recursive: true });
for (const f of ["Dockerfile", "railway.json", "package.json", "package-lock.json"]) await cp(path.join(root, f), path.join(stage, f));
await cp(path.join(root, "src"), path.join(stage, "src"), { recursive: true, filter: (p) => !/-test\.js$/.test(p) });
await cp(path.join(root, "public"), path.join(stage, "public"), { recursive: true });
await cp(path.join(dir, "data"), path.join(stage, "seed", "data"), { recursive: true });
// No .gitignore here, so `railway up` uploads exactly this folder.
await writeFile(path.join(stage, ".railwayignore"), "node_modules\n");

const masked = (k) => (/KEY|TOKEN|SECRET|PASS|JSON/.test(k) ? "••••" : vars[k]);
console.log(`\nDeploy ${slug} → Railway project ${state.project} / ${state.environment} / service ${state.service}${state.domain ? ` (https://${state.domain})` : " (new)"}`);
console.log(`Build folder: ${stage}\n  code + seed/data (${slug} only); no .env, no output, no logins file`);
console.log(`Variables (${Object.keys(vars).length}):\n${Object.keys(vars).sort().map((k) => `  ${k}=${masked(k)}`).join("\n")}`);
for (const w of warnings) console.log(`⚠️  ${w}`);
const steps = [
  !state.created && "create the service, a volume at /data, and a public domain",
  "set the variables",
  "upload and build (about 3–5 minutes the first time)",
].filter(Boolean);
console.log(`\nSteps: ${steps.join(" → ")}`);
if (!go) {
  console.log("\nDry run: nothing was changed. Add --go to deploy.");
  process.exit(0);
}

// ---- do it ----
function railway(cmdArgs, { input, quiet } = {}) {
  return new Promise((ok, bad) => {
    const child = spawn("railway", cmdArgs, { cwd: stage, shell: process.platform === "win32", stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (d) => ((out += d), quiet || process.stdout.write(d)));
    child.stderr.on("data", (d) => ((out += d), quiet || process.stderr.write(d)));
    child.stdin.end(input ?? "");
    child.on("exit", (code) => (code === 0 ? ok(out) : bad(new Error(`railway ${cmdArgs[0]} failed (${code}): ${out.slice(-400)}`))));
  });
}
const P = ["-p", state.project, "-e", state.environment];
const save = () => writeFile(stateFile, JSON.stringify(state, null, 2));

if (!state.created) {
  await railway(["link", ...P]);
  await railway(["add", "--service", state.service]);
  await railway(["link", ...P, "-s", state.service]);
  await railway(["volume", "add", "--mount-path", "/data", "-s", state.service, ...P]);
  const out = await railway(["domain", "-s", state.service, ...P]);
  state.domain = out.match(/[a-z0-9-]+\.up\.railway\.app/i)?.[0] ?? null;
  if (!state.domain) console.log("⚠️  Couldn't read the new domain: set PUBLIC_BASE_URL by hand from the Railway dashboard");
  else vars.PUBLIC_BASE_URL = `https://${state.domain}`;
  state.created = new Date().toISOString();
  await save();
}
for (const [k, v] of Object.entries(vars)) {
  await railway(["variable", "set", k, "--stdin", "--skip-deploys", "-s", state.service, ...P], { input: v, quiet: true });
}
console.log(`Set ${Object.keys(vars).length} variables.`);
await railway(["up", stage, "--service", state.service, ...P, "--detach"]);
state.lastDeploy = new Date().toISOString();
await save();
console.log(`\nDeploying. Watch it with: railway logs -s ${state.service}
When it's up:
  - Health check: https://${state.domain}/health
  - Meta webhook (WhatsApp Manager > Configuration): https://${state.domain}/whatsapp, verify token META_VERIFY_TOKEN from clients/${slug}/.env
  - Office dashboard: https://${state.domain}/office`);
