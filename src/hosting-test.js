// Test of hosting and security: cost log maths, the operator-only cost page, signed PDF links, health check,
// upload limit, clean shutdown, first-boot seeding of the volume, and the deploy dry run (what it uploads and
// that it never prints a secret). No Railway calls. npm run test:hosting
import { spawn } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmp = await mkdtemp(path.join(os.tmpdir(), "ng-hosting-"));
let failed = 0;
const check = (name, ok, detail = "") => (console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : `  (${detail})`}`), ok || failed++);

// A throwaway client folder to run everything in.
const client = path.join(tmp, "clients", "acme-host");
await cp(path.join(root, "clients/_template/data"), path.join(client, "data"), { recursive: true });
await writeFile(path.join(client, "data/brand.json"), JSON.stringify({ company: "Acme Hosting Ltd", initials: "AH", primary: "#1F4E3D", accent: "#E8A33D" }));
await writeFile(path.join(client, "data/jobs.csv"), "job_number,site_name,address,client,site_manager\nAH-1,Quarry Lane,Here,Them,Gary Holt\n");
await writeFile(path.join(client, "data/team.csv"), "phone,name,role\nwhatsapp:+447700901777,Gary Holt,Site Manager\n");
process.env.CLIENT_DIR = client;
process.env.OPENROUTER_API_KEY = "test-not-real";
delete process.env.ANTHROPIC_API_KEY;
process.env.MONTHLY_FEE_GBP = "250";

const { claudeCost, logClaude, logTranscription, logTemplate, loadUsage, rates } = await import("./ai.js");
const { hashPassword, saveUsers } = await import("./office-auth.js");
const { signedFileUrl } = await import("./links.js");

let server;
const seedDir = path.join(root, "seed");
const seedExisted = existsSync(seedDir);
try {
  // ---- cost maths ----
  const u = { input_tokens: 1_000_000, output_tokens: 100_000, cache_read_input_tokens: 1_000_000, cache_creation_input_tokens: 0 };
  const base = 4 + 2 + 0.2; // Opus 5.5: $4/M in, $20/M out (0.1M = $2), $0.20/M cache read
  check("Opus 5.5 is priced from Anthropic's list (+ OpenRouter fee)", Math.abs(claudeCost("anthropic/claude-opus-5.5", u) - base * 1.055) < 1e-9, claudeCost("anthropic/claude-opus-5.5", u));
  check("Sonnet 5.5 and Haiku 5.5 have their own prices", claudeCost("claude-sonnet-5-5", { output_tokens: 1e6 }) < claudeCost("claude-opus-5-5", { output_tokens: 1e6 }) && claudeCost("claude-haiku-5-5", { input_tokens: 1e6 }) < 0.11);
  check("an unknown model is priced as Opus, never as free", claudeCost("some-new-model", { input_tokens: 1e6 }) === claudeCost("claude-opus-5-5", { input_tokens: 1e6 }));
  await logClaude("extract", "anthropic/claude-opus-5.5", { input_tokens: 3000, output_tokens: 800 });
  await logClaude("brain", "anthropic/claude-opus-5.5", { input_tokens: 200, output_tokens: 300, cache_read_input_tokens: 5000 });
  await logTranscription(4); // under Groq's 10 s minimum
  await logTemplate("diary_reminder");
  const log = await loadUsage();
  check("every call is written to the usage log", log.length === 4 && log.map((l) => l.kind).join() === "extract,brain,transcribe,whatsapp-template");
  check("a short voice note is billed at Groq's 10-second minimum", Math.abs(log[2].usd - (10 / 3600) * rates.whisperPerHour) < 1e-12);

  // ---- server for the rest ----
  const pw = { op: `op-${Math.random()}`, ad: `ad-${Math.random()}` };
  await saveUsers([
    { username: "ubaid", name: "Ubaid", role: "operator", ...hashPassword(pw.op) },
    { username: "sarah", name: "Sarah", role: "admin", ...hashPassword(pw.ad) },
  ]);
  const pdfDir = path.join(client, "output/Jobs/AH-1/Site Diaries");
  await mkdir(pdfDir, { recursive: true });
  const samplePdf = readdirSync(path.join(root, "output/drafts")).find((f) => f.endsWith(".pdf"));
  await cp(path.join(root, "output/drafts", samplePdf), path.join(pdfDir, "2026-11-11_SR-20261111-AAAA.pdf"));
  await cp(path.join(root, "output/drafts", samplePdf), path.join(pdfDir, "2026-11-11_SR-20261111-BBBB.pdf"));

  const PORT = 3412;
  const start = (extra = {}) => {
    const child = spawn(process.execPath, ["src/server.js"], { cwd: root, env: { ...process.env, PORT: String(PORT), PUBLIC_BASE_URL: "", META_ACCESS_TOKEN: "", FILING: "none", EMAIL: "none", REMINDERS: "off", WEEKLY_SUMMARY: "off", ...extra }, stdio: ["ignore", "pipe", "pipe"] });
    return new Promise((ok, bad) => {
      let out = "";
      child.stdout.on("data", (d) => ((out += d), out.includes("Reminders:") && ok(child)));
      child.stderr.on("data", (d) => (out += d));
      child.on("exit", () => bad(new Error(out)));
      setTimeout(() => bad(new Error(`no start: ${out}`)), 15000);
    });
  };
  server = await start();
  const B = `http://localhost:${PORT}`;
  const login = async (username, password) => (await fetch(`${B}/office/api/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username, password }) })).headers.get("set-cookie")?.split(";")[0];

  // ---- cost page ----
  const op = await login("ubaid", pw.op);
  const ad = await login("sarah", pw.ad);
  const usage = await (await fetch(`${B}/office/api/usage`, { headers: { cookie: op } })).json();
  check("the operator sees this month's cost by type", usage.byKind?.length === 4 && usage.costGbp > 0 && usage.byKind.some((k) => k.label === "Voice notes"), JSON.stringify(usage).slice(0, 300));
  check("margin is worked out against MONTHLY_FEE_GBP", usage.feeGbp === 250 && usage.marginPct > 90 && usage.marginPct <= 100);
  check("the client's own admin cannot see our costs", (await fetch(`${B}/office/api/usage`, { headers: { cookie: ad } })).status === 403);
  check("an operator can also do admin things", (await fetch(`${B}/office/api/settings/jobs`, { headers: { cookie: op } }).then((r) => r.json())).canEdit === true);

  // ---- signed links ----
  const pdfA = path.join(pdfDir, "2026-11-11_SR-20261111-AAAA.pdf");
  const good = await signedFileUrl(pdfA);
  const r1 = await fetch(B + good);
  check("a signed PDF link opens", r1.status === 200 && r1.headers.get("content-type") === "application/pdf" && r1.headers.get("cache-control").includes("no-store"));
  check("the same path without a signature is refused", (await fetch(B + good.split("?")[0])).status === 404);
  check("a tampered signature is refused", (await fetch(B + good.replace(/sig=./, (m) => (m.endsWith("A") ? "sig=B" : "sig=A")))).status === 404);
  check("a signature can't be moved to another report", (await fetch(B + good.replace("AAAA", "BBBB"))).status === 404);
  const expired = good.replace(/exp=\d+/, `exp=${Math.floor(Date.now() / 1000) - 10}`);
  check("an expired link is refused", (await fetch(B + expired)).status === 404);
  const old = await signedFileUrl(pdfA, -1);
  check("a link past its time is refused even with its own signature", (await fetch(B + old)).status === 404);

  // ---- health, limits, shutdown ----
  const h = await fetch(`${B}/health`);
  check("health check answers without giving anything away", h.status === 200 && JSON.stringify(await h.json()) === JSON.stringify({ ok: true, busy: 0 }));
  check("the home page no longer names the company", (await (await fetch(`${B}/`)).text()) === "OK");
  // A refusal arrives as a 413, or as the connection being cut while the client is still sending.
  const big = await fetch(`${B}/chat/send`, { method: "POST", headers: { "Content-Type": "audio/ogg" }, body: Buffer.alloc(26 * 1024 * 1024) }).then((r) => r.status, (e) => e.cause?.code ?? "error");
  check("uploads over 25 MB are refused", big === 413 || big === "ECONNRESET" || big === "EPIPE", String(big));
  check("the server is still fine afterwards", (await fetch(`${B}/health`)).status === 200);
  await fetch(`${B}/whatsapp`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{not json" }).catch(() => {});
  await fetch(`${B}/chat/send`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{not json" }).catch(() => {});
  await new Promise((r) => setTimeout(r, 300));
  check("garbage sent to the webhook or chat doesn't crash the server", (await fetch(`${B}/health`)).status === 200);
  const t0 = Date.now();
  server.kill("SIGTERM");
  const code = await new Promise((ok) => server.on("exit", (c, sig) => ok(c ?? sig)));
  // Windows has no real SIGTERM for child processes (Node kills them); Linux/Railway runs the clean shutdown.
  check("SIGTERM stops the server promptly", Date.now() - t0 < 5000 && (code === 0 || process.platform === "win32"), String(code));
  server = null;

  // ---- first boot on an empty volume ----
  const volume = path.join(tmp, "volume", "client");
  await rm(seedDir, { recursive: true, force: true });
  await cp(path.join(client, "data"), path.join(seedDir, "data"), { recursive: true });
  const boot = (extra = {}) => new Promise((ok, bad) => {
    const child = spawn(process.execPath, ["src/boot.js"], { cwd: root, env: { ...process.env, CLIENT_DIR: volume, PORT: String(PORT), PUBLIC_BASE_URL: "", META_ACCESS_TOKEN: "", REMINDERS: "off", WEEKLY_SUMMARY: "off", ...extra }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (d) => ((out += d), out.includes("Reminders:") && (child.kill(), ok(out))));
    child.stderr.on("data", (d) => (out += d));
    child.on("exit", () => setTimeout(() => ok(out), 100));
    setTimeout(() => (child.kill(), bad(new Error(out))), 15000);
  });
  let out = await boot();
  check("first boot copies the client's starting data onto the volume", /copied the starting client data/.test(out) && existsSync(path.join(volume, "data/brand.json")) && existsSync(path.join(volume, "output")));
  await writeFile(path.join(volume, "data/jobs.csv"), "job_number,site_name,address,client,site_manager\nAH-2,Edited in the dashboard,,,\n");
  out = await boot();
  check("later boots keep edits made on the server", !/copied/.test(out) && (await readFile(path.join(volume, "data/jobs.csv"), "utf8")).includes("Edited in the dashboard"));
  out = await boot({ RESEED: "1" });
  check("RESEED=1 replaces the data from the deploy", /RESEED=1/.test(out) && (await readFile(path.join(volume, "data/jobs.csv"), "utf8")).includes("Quarry Lane"));

  // ---- deploy dry run ----
  await writeFile(path.join(client, ".env"), "PORT=3499\nMETA_ACCESS_TOKEN=EAAG-super-secret-token-123\nMETA_APP_SECRET=app-secret-456\nOFFICE_EMAIL=office@acme.example\nFILING=folder\n");
  await mkdir(path.join(tmp, "clients", "other-firm", "data"), { recursive: true });
  await writeFile(path.join(tmp, "clients", "other-firm", "data", "brand.json"), "{}");
  const dry = await new Promise((ok) => {
    const child = spawn(process.execPath, ["src/client.js", "deploy", "acme-host", "--project", "proj-123"], { cwd: root, env: { ...process.env, CLIENTS_DIR: path.join(tmp, "clients") }, stdio: ["ignore", "pipe", "pipe"] });
    let o = "";
    child.stdout.on("data", (d) => (o += d));
    child.stderr.on("data", (d) => (o += d));
    child.on("exit", (c) => ok({ c, o }));
  });
  check("deploy without --go changes nothing and says so", dry.c === 0 && /Dry run: nothing was changed/.test(dry.o), dry.o);
  check("secrets are never printed", !dry.o.includes("super-secret") && !dry.o.includes("app-secret-456") && /META_ACCESS_TOKEN=••••/.test(dry.o) && /OPENROUTER_API_KEY=••••/.test(dry.o));
  check("non-secret settings are shown for checking", /OFFICE_EMAIL=office@acme\.example/.test(dry.o) && /CLIENT_DIR=\/data\/client/.test(dry.o) && !/\bPORT=/.test(dry.o));
  check("it warns that a local filing folder won't work on Railway", /FILING=folder can't work on Railway/.test(dry.o));
  const stage = path.join(client, ".deploy", "app");
  const staged = (p) => existsSync(path.join(stage, p));
  check("the upload holds the code and this client's data only", staged("Dockerfile") && staged("railway.json") && staged("src/boot.js") && staged("seed/data/jobs.csv") && !staged("seed/data/../../.env"));
  check("no .env, outputs, other clients or tests are uploaded", !staged(".env") && !staged("shared.env") && !staged("output") && !staged("clients") && !staged("src/hosting-test.js") && !readdirSync(stage).includes("seed") === false && !existsSync(path.join(stage, "seed", "other-firm")));
} finally {
  server?.kill();
  if (!seedExisted) await rm(seedDir, { recursive: true, force: true });
  await new Promise((r) => setTimeout(r, 300));
  await rm(tmp, { recursive: true, force: true });
}
console.log(failed ? `\n${failed} check(s) failed` : "\nAll hosting and security checks passed");
process.exit(failed ? 1 : 0);
