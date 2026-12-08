// Offline test of auto filing and email: mock Microsoft 365 (sign-in, SharePoint upload, sendMail) and Google
// (service-account sign-in with a real signature check, Drive folders and upload) stand in for the real services.
// npm run test:delivery
import { createServer } from "node:http";
import { createVerify, generateKeyPairSync } from "node:crypto";
import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const MOCK = 3396;
const mockBase = `http://localhost:${MOCK}`;
let failed = 0;
const check = (name, ok, detail = "") => (console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : `  (${detail})`}`), ok || failed++);
const waitFor = async (fn, ms = 8000) => {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 50))) if (await fn()) return true;
  return false;
};

// ---- a fake service account key ----
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const tmp = await mkdtemp(path.join(os.tmpdir(), "ng-delivery-"));
const keyFile = path.join(tmp, "sa.json");
await writeFile(keyFile, JSON.stringify({ client_email: "bot@test.iam.gserviceaccount.com", private_key: privateKey.export({ type: "pkcs8", format: "pem" }), token_uri: `${mockBase}/google/token` }));

// ---- mock services ----
const seen = { msTokens: 0, spPuts: [], mails: [], gTokens: 0, gJwtOk: false, gFolders: [], gUploads: 0, gPatches: 0 };
let spFailNext = 1; // the first SharePoint upload gets a 503
const driveFiles = []; // { id, name, parent, mime }
const mock = createServer(async (req, res) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const body = Buffer.concat(chunks);
  const url = new URL(req.url, mockBase);
  const json = (o, status = 200) => res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(o));
  if (url.pathname === "/ms/TENANT/oauth2/v2.0/token") {
    const p = new URLSearchParams(body.toString());
    if (p.get("client_secret") !== "ms-secret" || p.get("grant_type") !== "client_credentials") return json({ error: "invalid_client" }, 401);
    seen.msTokens++;
    return json({ access_token: "ms-token", expires_in: 3600 });
  }
  if (url.pathname.startsWith("/graph/") && req.headers.authorization !== "Bearer ms-token") return json({ error: { message: "bad token" } }, 401);
  if (req.method === "PUT" && url.pathname.startsWith("/graph/v1.0/drives/DRIVE/root:/")) {
    if (spFailNext-- > 0) return json({ error: { message: "Service unavailable" } }, 503);
    seen.spPuts.push({ path: decodeURIComponent(url.pathname), pdf: body.subarray(0, 4).toString() });
    return json({ webUrl: "https://northgate.sharepoint.com/sites/Jobs/NG-2411/Site Diaries/x.pdf" }, 201);
  }
  if (req.method === "POST" && url.pathname === `/graph/v1.0/users/${encodeURIComponent("reports@northgate.example")}/sendMail`) {
    seen.mails.push(JSON.parse(body));
    return res.writeHead(202).end();
  }
  if (url.pathname === "/google/token") {
    const assertion = new URLSearchParams(body.toString()).get("assertion") ?? "";
    const [h, c, sig] = assertion.split(".");
    seen.gJwtOk = createVerify("RSA-SHA256").update(`${h}.${c}`).verify(publicKey, Buffer.from(sig ?? "", "base64url"))
      && JSON.parse(Buffer.from(c, "base64url")).scope === "https://www.googleapis.com/auth/drive";
    if (!seen.gJwtOk) return json({ error: "invalid_grant" }, 400);
    seen.gTokens++;
    return json({ access_token: "g-token", expires_in: 3600 });
  }
  if (url.pathname.startsWith("/gapi/") && req.headers.authorization !== "Bearer g-token") return json({ error: { message: "bad token" } }, 401);
  if (req.method === "GET" && url.pathname === "/gapi/drive/v3/files") {
    const q = url.searchParams.get("q");
    const name = q.match(/name = '((?:\\'|[^'])*)'/)[1].replaceAll("\\'", "'");
    const parent = q.match(/'([^']+)' in parents/)[1];
    const folderOnly = q.includes("mimeType");
    return json({ files: driveFiles.filter((f) => f.name === name && f.parent === parent && (!folderOnly || f.mime.endsWith("folder"))).map((f) => ({ id: f.id, webViewLink: `https://drive.example/${f.id}` })) });
  }
  if (req.method === "POST" && url.pathname === "/gapi/drive/v3/files") {
    const m = JSON.parse(body);
    const f = { id: `f${driveFiles.length + 1}`, name: m.name, parent: m.parents[0], mime: m.mimeType };
    driveFiles.push(f);
    seen.gFolders.push(m.name);
    return json({ id: f.id });
  }
  if (req.method === "POST" && url.pathname === "/gapi/upload/drive/v3/files") {
    const meta = JSON.parse(body.toString("latin1").match(/\r\n\r\n(\{.*?\})\r\n/s)[1]);
    if (!body.includes("%PDF")) return json({ error: { message: "no pdf" } }, 400);
    const f = { id: `f${driveFiles.length + 1}`, name: meta.name, parent: meta.parents[0], mime: "application/pdf" };
    driveFiles.push(f);
    seen.gUploads++;
    return json({ id: f.id, webViewLink: `https://drive.example/${f.id}` });
  }
  if (req.method === "PATCH" && url.pathname.startsWith("/gapi/upload/drive/v3/files/")) {
    seen.gPatches++;
    return json({ id: url.pathname.split("/").pop(), webViewLink: "https://drive.example/updated" });
  }
  json({ error: { message: `mock: no route ${req.method} ${url.pathname}` } }, 404);
}).listen(MOCK);

// ---- config for the test, set before the app modules load ----
Object.assign(process.env, {
  FILING: "none", EMAIL: "none",
  MS_TENANT_ID: "TENANT", MS_CLIENT_ID: "client", MS_CLIENT_SECRET: "ms-secret", SHAREPOINT_DRIVE_ID: "DRIVE",
  MS_LOGIN_BASE: `${mockBase}/ms`, MS_GRAPH_BASE: `${mockBase}/graph`,
  GOOGLE_SERVICE_ACCOUNT_FILE: keyFile, GDRIVE_FOLDER_ID: "ROOT", GOOGLE_API_BASE: `${mockBase}/gapi`,
  OFFICE_EMAIL: "office@northgate.example, sarah@northgate.example", SAFETY_EMAIL: "priya@northgate.example", EMAIL_FROM: "reports@northgate.example",
  PUBLIC_BASE_URL: "https://reports.northgate.example",
});
const { config } = await import("./config.js");
const delivery = await import("./delivery.js");
const { queueDelivery, processQueue, loadQueue, retryDelivery, buildEmail, resetClients } = delivery;
const D = config.delivery;

// ---- a filed report to deliver (removed at the end) ----
const id = "SR-20261109-TE01";
const dir = path.join(config.paths.out, "Jobs", "NG-2411", "Site Diaries");
const pdf = path.join(dir, `2026-11-09_${id}.pdf`);
await mkdir(dir, { recursive: true });
const samplePdf = (await import("node:fs")).readdirSync(path.join(config.paths.out, "drafts")).find((f) => f.endsWith(".pdf"));
await copyFile(path.join(config.paths.out, "drafts", samplePdf), pdf);
await writeFile(pdf.replace(/\.pdf$/, ".json"), JSON.stringify({
  id, amends: null, submittedBy: "Dave Morris", approvedAt: "09/11/2026, 17:05", job_number: "NG-2411", report_date: "2026-11-09",
  weather: "Dry", site_hours: "07:30–16:30", labour: [{ item: "Groundworkers", count: 5, company: null, hours: 9 }], plant: [],
  work_completed: ["Laid DPM on plot 1 <script>alert(1)</script>"], deliveries: [], delays: [], incidents: [],
  near_misses: ["Dumper reversed without a banksman."], visitors: [], next_day_plan: [], missing_fields: [], site_spoken: "",
}));
const queueFile = path.join(config.paths.out, "delivery-queue.json");
const queueBefore = existsSync(queueFile) ? await readFile(queueFile, "utf8") : null;
await rm(queueFile, { force: true });
const job = async (kind) => (await loadQueue()).find((j) => j.key === `${id}:${kind}`);
const reset = async () => (await rm(queueFile, { force: true }), resetClients());
const deliver = async () => {
  await queueDelivery({ reportId: id, job: "NG-2411", date: "2026-11-09", pdf });
  await waitFor(async () => (await loadQueue()).every((j) => j.status !== "pending" || j.attempts > 0));
};

try {
  // Nothing configured: nothing queued.
  await queueDelivery({ reportId: id, job: "NG-2411", date: "2026-11-09", pdf });
  check("with filing and email off, nothing is queued", (await loadQueue()).length === 0);

  // 1. Shared folder (e.g. OneDrive-synced).
  Object.assign(D, { filing: "folder", folder: path.join(tmp, "missing-drive") });
  await deliver();
  check("a disconnected folder is not created locally; it waits and retries", (await job("file"))?.status === "pending" && /not found/.test((await job("file")).lastError) && !existsSync(D.folder));
  await mkdir(D.folder);
  await retryDelivery(`${id}:file`);
  await waitFor(async () => (await job("file")).status === "done");
  check("report is copied into <folder>/<job>/Site Diaries", existsSync(path.join(D.folder, "NG-2411", "Site Diaries", path.basename(pdf))));
  check("queue shows it as sent, with where it went", (await job("file"))?.status === "done" && (await job("file")).where.includes("NG-2411"));

  // 2. SharePoint, with one outage.
  await reset();
  Object.assign(D, { filing: "sharepoint" });
  await deliver();
  const sp = await job("file");
  check("a SharePoint outage is retried later, not lost", sp?.status === "pending" && sp.attempts === 1 && sp.nextAt > Date.now() + 30_000 && /503/.test(sp.lastError));
  await retryDelivery(`${id}:file`);
  await waitFor(async () => (await job("file")).status === "done");
  check("SharePoint upload goes to Jobs/<job>/Site Diaries with the PDF", seen.spPuts.length === 1 && seen.spPuts[0].path.endsWith(`/root:/Jobs/NG-2411/Site Diaries/${path.basename(pdf)}:/content`) && seen.spPuts[0].pdf === "%PDF");
  check("SharePoint link is recorded", (await job("file"))?.where.startsWith("https://northgate.sharepoint.com"));
  check("the Microsoft sign-in is reused, not repeated", seen.msTokens === 1);

  // 3. Email through Microsoft 365.
  await reset();
  Object.assign(D, { filing: "none", email: "graph" });
  await deliver();
  const mail = seen.mails[0]?.message;
  check("office email is sent through Microsoft 365", (await job("email"))?.status === "done" && !!mail);
  check("subject flags the near miss and names the site and foreman", /^⚠ 1 near miss · Site report Elm Road \(NG-2411\) Mon, 9 Nov 2026 · Dave Morris/.test(mail?.subject ?? ""), mail?.subject);
  const to = mail?.toRecipients.map((r) => r.emailAddress.address) ?? [];
  check("goes to the office and, because of the near miss, to H&S", ["office@northgate.example", "sarah@northgate.example", "priya@northgate.example"].every((a) => to.includes(a)));
  check("PDF is attached", mail?.attachments[0]?.contentType === "application/pdf" && Buffer.from(mail.attachments[0].contentBytes, "base64").subarray(0, 4).toString() === "%PDF");
  check("report text cannot inject HTML into the email", mail?.body.content.includes("&lt;script&gt;") && !mail.body.content.includes("<script>"));
  check("email links to the office dashboard", mail?.body.content.includes("https://reports.northgate.example/office"));

  // 4. Google Drive (shared drive, service account).
  await reset();
  Object.assign(D, { filing: "gdrive", email: "none" });
  await deliver();
  check("Google sign-in uses a correctly signed service-account token", seen.gJwtOk && seen.gTokens === 1);
  check("Drive creates the job and Site Diaries folders, then uploads", (await job("file"))?.status === "done" && seen.gFolders.join("/") === "NG-2411/Site Diaries" && seen.gUploads === 1, `${seen.gFolders} ${seen.gUploads} ${(await job("file"))?.lastError}`);
  await reset();
  await deliver();
  check("sending the same report again updates it instead of making a copy", seen.gUploads === 1 && seen.gPatches === 1 && seen.gFolders.length === 2);

  // 5. Gives up after 8 tries and says so.
  await reset();
  Object.assign(D, { filing: "sharepoint", email: "none", ms: { ...D.ms, clientSecret: "wrong" } });
  await deliver();
  const q = await loadQueue();
  q[0].attempts = 7;
  await writeFile(queueFile, JSON.stringify(q));
  await retryDelivery(`${id}:file`);
  await waitFor(async () => (await job("file")).status === "failed");
  check("after 8 failed tries it is marked failed with the reason", (await job("file"))?.status === "failed" && /sign-in: 401/.test((await job("file")).lastError));
  check("an admin can still retry a failed one", await retryDelivery(`${id}:file`) && (await job("file")).status === "pending");

  // 6. Email text without H&S.
  const r = JSON.parse(await readFile(pdf.replace(/\.pdf$/, ".json"), "utf8"));
  await writeFile(pdf.replace(/\.pdf$/, ".json"), JSON.stringify({ ...r, near_misses: [] }));
  const clean = await buildEmail({ pdf: path.relative(config.paths.out, pdf) });
  check("a clean day says so and does not copy H&S", /^Site report/.test(clean.subject) && clean.text.includes("No incidents or near misses recorded.") && !clean.recipients.includes("priya@northgate.example"));
} finally {
  mock.close();
  await rm(pdf, { force: true });
  await rm(pdf.replace(/\.pdf$/, ".json"), { force: true });
  await rm(tmp, { recursive: true, force: true });
  if (queueBefore === null) await rm(queueFile, { force: true });
  else await writeFile(queueFile, queueBefore);
}
console.log(failed ? `\n${failed} check(s) failed` : "\nAll delivery checks passed");
process.exit(failed ? 1 : 0);
