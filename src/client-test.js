// End-to-end test of multi-client setup: makes a second firm ("Acme") in a temporary clients folder, fills it in,
// runs its server, files a report and logs into its dashboard, imports documents, and checks that nothing crosses
// between Acme and the Northgate demo (data, logins, WhatsApp account, filing). npm run test:client
import { spawn } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmp = await mkdtemp(path.join(os.tmpdir(), "ng-clients-"));
const env = { ...process.env, CLIENTS_DIR: tmp };
const acme = path.join(tmp, "acme-test");
let failed = 0;
const check = (name, ok, detail = "") => (console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : `  (${detail})`}`), ok || failed++);

function run(args, { timeout = 600_000 } = {}) {
  return new Promise((ok) => {
    const child = spawn(process.execPath, ["src/client.js", ...args], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    const t = setTimeout(() => child.kill(), timeout);
    child.on("exit", (code) => (clearTimeout(t), ok({ code, out })));
  });
}

let server;
const rootUsersBefore = await readFile(path.join(root, "data/office-users.json"), "utf8");
const rootRegisterBefore = await readFile(path.join(root, "output/register.csv"), "utf8");
try {
  // ---- new ----
  const made = await run(["new", "acme-test", "Acme Groundworks Ltd", "--primary", "#123456", "--admin", "sarah", "Sarah Jones"]);
  check("client:new makes the folder", made.code === 0 && existsSync(path.join(acme, "data/brand.json")), made.out);
  const brand = JSON.parse(await readFile(path.join(acme, "data/brand.json"), "utf8"));
  check("brand is filled in, initials worked out", brand.company === "Acme Groundworks Ltd" && brand.initials === "AG" && brand.primary === "#123456");
  const envText = await readFile(path.join(acme, ".env"), "utf8");
  const port = Number(envText.match(/^PORT=(\d+)/m)?.[1]);
  check("its own .env with its own port and a random verify token", port >= 3401 && /^META_VERIFY_TOKEN=[\w-]{20,}$/m.test(envText) && !envText.includes("{{"));
  const logins = await readFile(path.join(acme, "office-logins.txt"), "utf8");
  const password = logins.match(/Password: (\S+)/)?.[1];
  check("first admin login is created and saved for hand-over", !!password && JSON.parse(await readFile(path.join(acme, "data/office-users.json"), "utf8"))[0]?.username === "sarah");
  check("the demo's logins are untouched", (await readFile(path.join(root, "data/office-users.json"), "utf8")) === rootUsersBefore);
  check("site words start from the UK slang list, without Northgate's own terms", (await readFile(path.join(acme, "data/glossary.csv"), "utf8")).includes("sparkies") && !(await readFile(path.join(acme, "data/glossary.csv"), "utf8")).includes("Apex"));
  check("a second client with the same id is refused", (await run(["new", "acme-test", "Acme again"])).code !== 0);

  // ---- check (empty) ----
  let c = await run(["check", "acme-test"]);
  check("check flags the empty job and team lists", c.code === 1 && /jobs\.csv is empty/.test(c.out) && /team\.csv is empty/.test(c.out), c.out);
  check("check flags no WhatsApp number connected", /No WhatsApp number connected/.test(c.out));

  // ---- fill it in ----
  await writeFile(path.join(acme, "data/jobs.csv"), "job_number,site_name,address,client,site_manager\nAC-101,Mill Lane,\"Mill Lane, Derby DE1 1AA\",Peak Homes,Gary Holt\n");
  await writeFile(path.join(acme, "data/team.csv"), "phone,name,role\nwhatsapp:+447700901555,Gary Holt,Site Manager\n");
  const fixture = JSON.parse(await readFile(path.join(root, "fixtures/sample-report.json"), "utf8"));
  await writeFile(path.join(tmp, "acme-fixture.json"), JSON.stringify({ ...fixture, job_number: "AC-101", site_spoken: "Mill Lane" }));
  await writeFile(path.join(acme, ".env"), `${envText}\nEXTRACTOR=fixture\nFIXTURE_REPORT=${path.join(tmp, "acme-fixture.json")}\nCHAT_SENDER=whatsapp:+447700901555\nREMINDERS=off\nWEEKLY_SUMMARY=off\n`);
  c = await run(["check", "acme-test"]);
  check("after filling in, jobs and team pass", /✅ Jobs\s+1 active job/.test(c.out) && /✅ Team\s+1 people/.test(c.out), c.out);
  check("check gives the go-live gaps (WhatsApp, public URL)", c.code === 1 && /PUBLIC_BASE_URL not set/.test(c.out));

  // ---- list ----
  const l = await run(["list"]);
  check("list shows the client and its port", l.out.includes("acme-test") && l.out.includes("Acme Groundworks Ltd") && l.out.includes(`port ${port}`));

  // ---- start and use it ----
  server = spawn(process.execPath, ["src/client.js", "start", "acme-test"], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
  let log = "";
  await new Promise((ok, bad) => {
    server.stdout.on("data", (d) => ((log += d), log.includes("Reminders:") && ok()));
    server.stderr.on("data", (d) => (log += d));
    server.on("exit", () => bad(new Error(`server exited:\n${log}`)));
    setTimeout(() => bad(new Error(`server did not start:\n${log}`)), 20000);
  });
  check("Acme's server does not inherit the demo's WhatsApp account or filing", /WhatsApp: none/.test(log) && /filing off/.test(log), log);
  const base = `http://localhost:${port}`;
  const info = await (await fetch(`${base}/chat/info`)).json();
  check("chat page shows Acme's name and the foreman", info.company === "Acme Groundworks Ltd" && info.initials === "AG" && info.sender === "Gary Holt" && info.demo === false);
  const say = async (text) => (await fetch(`${base}/chat/send`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text }) })).json();
  const d = await say("Mill Lane today, all good.");
  const id = d.replies?.[0]?.text.match(/SR-\d{8}-[0-9A-F]{4}/)?.[0];
  const f = await say("OK");
  check("a report is drafted and filed for Acme", !!id && /approved and filed to AC-101/.test(f.replies?.[0]?.text ?? ""), JSON.stringify(f));
  const filedDir = path.join(acme, "output/Jobs/AC-101/Site Diaries");
  check("it is filed in Acme's own folder", existsSync(filedDir) && readdirSync(filedDir).some((x) => x.includes(id) && x.endsWith(".pdf")));
  check("and not in the Northgate demo", (await readFile(path.join(root, "output/register.csv"), "utf8")) === rootRegisterBefore && !existsSync(path.join(root, "output/Jobs/AC-101")));

  // ---- dashboard ----
  const login = await fetch(`${base}/office/api/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username: "sarah", password }) });
  const cookie = login.headers.get("set-cookie")?.split(";")[0];
  check("Acme's admin logs into Acme's dashboard", login.status === 200);
  const me = await (await fetch(`${base}/office/api/me`, { headers: { cookie } })).json();
  check("the dashboard is branded Acme", me.company === "Acme Groundworks Ltd" && me.primary === "#123456");
  const reps = await (await fetch(`${base}/office/api/reports?all=1`, { headers: { cookie } })).json();
  check("Acme's dashboard shows only Acme's report", reps.rows.length === 1 && reps.rows[0].id === id);
  const demoUsers = JSON.parse(rootUsersBefore).map((u) => u.username);
  const cross = await fetch(`${base}/office/api/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username: demoUsers[0], password: "x" }) });
  check("a Northgate login does not exist on Acme", cross.status === 401);

  // ---- import documents ----
  const docs = path.join(tmp, "acme-docs");
  await (await import("node:fs/promises")).mkdir(docs);
  await writeFile(path.join(docs, "site rules.txt"), "Deliveries 8am to 4pm only. Gate code 7781.");
  await writeFile(path.join(docs, "Handbook.md"), "# Acme Handbook\n\nOffice: 01332 960100.");
  await writeFile(path.join(docs, "rates.xlsx"), "not really a spreadsheet");
  await copyFile(path.join(filedDir, readdirSync(filedDir).find((x) => x.endsWith(".pdf"))), path.join(docs, "Mill Lane report.pdf"));
  const imp = await run(["import-docs", "acme-test", docs]);
  const brainDir = path.join(acme, "data/brain");
  const files = existsSync(brainDir) ? readdirSync(brainDir) : [];
  check("text and Markdown are copied, with a title added where missing", files.includes("site-rules.md") && files.includes("handbook.md") && (await readFile(path.join(brainDir, "site-rules.md"), "utf8")).startsWith("# site rules"), imp.out);
  const pdfMd = files.includes("mill-lane-report.md") ? await readFile(path.join(brainDir, "mill-lane-report.md"), "utf8") : "";
  check("a PDF is read by Claude into Markdown that keeps the facts", /^# /.test(pdfMd) && /Mill Lane/i.test(pdfMd) && /AC-101/.test(pdfMd), imp.out);
  check("unsupported files are skipped with a reason", /rates\.xlsx: skipped/.test(imp.out));
  const again = await run(["import-docs", "acme-test", docs]);
  check("importing again doesn't redo finished files", /already imported/.test(again.out) && !/✅ Mill Lane report/.test(again.out));
} finally {
  server?.kill();
  await new Promise((r) => setTimeout(r, 500));
  await rm(tmp, { recursive: true, force: true });
}
console.log(failed ? `\n${failed} check(s) failed` : "\nAll multi-client checks passed");
process.exit(failed ? 1 : 0);
