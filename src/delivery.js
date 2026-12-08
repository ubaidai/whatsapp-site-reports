// After a report is approved and filed locally, it is also delivered:
//   filing: copied to the client's own storage (a synced/network folder, SharePoint or Google Drive)
//   email:  sent to the office with the PDF attached, plus an extra copy to H&S when something was reported
// Each delivery is a job in output/delivery-queue.json, so nothing is lost if a service is down or the server
// restarts: failed jobs retry with growing gaps (1 min, 5 min, 15 min, 1 h, 3 h, then every 6 h, 8 tries).
// The foreman's "approved and filed" reply never waits for any of this.
import { createSign } from "node:crypto";
import { existsSync } from "node:fs";
import { copyFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import nodemailer from "nodemailer";
import { config } from "./config.js";
import { loadJobs } from "./data.js";

const QUEUE = () => path.join(config.paths.out, "delivery-queue.json");
const BACKOFF_MIN = [1, 5, 15, 60, 180, 360, 360, 360];
const MAX_TRIES = BACKOFF_MIN.length;
const d = () => config.delivery;

export const filingLabel = () => ({ folder: "Shared folder", sharepoint: "SharePoint", gdrive: "Google Drive" })[d().filing] ?? null;
export const emailOn = () => d().email !== "none" && d().to.length > 0;

// ---------- queue ----------
export async function loadQueue() {
  return existsSync(QUEUE()) ? JSON.parse(await readFile(QUEUE(), "utf8")) : [];
}
async function saveQueue(q) {
  await mkdir(config.paths.out, { recursive: true });
  const tmp = QUEUE() + ".tmp";
  await writeFile(tmp, JSON.stringify(q, null, 1));
  // Swap in whole so a crash never leaves a half-written queue. Windows refuses the swap while something is
  // reading the file (the dashboard, say), so try again for a moment.
  for (let i = 0; ; i++) {
    try {
      return await rename(tmp, QUEUE());
    } catch (err) {
      if (!["EPERM", "EBUSY", "EACCES"].includes(err.code) || i >= 20) throw err;
      await new Promise((r) => setTimeout(r, 25 * (i + 1)));
    }
  }
}
let lock = Promise.resolve();
const withQueue = (fn) => (lock = lock.then(async () => {
  const q = await loadQueue();
  const out = await fn(q);
  await saveQueue(q);
  return out;
}).catch((err) => console.error("Delivery queue:", err)));

/** Called by approve(): one job per configured destination. `pdf` is the filed PDF's full path. */
export async function queueDelivery({ reportId, job, date, pdf }) {
  const jobs = [];
  if (filingLabel()) jobs.push("file");
  if (emailOn()) jobs.push("email");
  if (!jobs.length) return;
  await withQueue((q) => {
    for (const kind of jobs) {
      const key = `${reportId}:${kind}`;
      if (q.some((j) => j.key === key)) continue;
      q.push({ key, reportId, kind, target: kind === "file" ? d().filing : d().email, job, date,
        pdf: path.relative(config.paths.out, pdf), status: "pending", attempts: 0, nextAt: Date.now(), createdAt: new Date().toISOString() });
    }
  });
  kick();
}

/** Admin "retry now" from the dashboard. */
export async function retryDelivery(key) {
  const found = await withQueue((q) => {
    const j = q.find((x) => x.key === key);
    if (!j || j.status === "done") return false;
    Object.assign(j, { status: "pending", nextAt: Date.now(), attempts: Math.min(j.attempts, MAX_TRIES - 1) });
    return true;
  });
  if (found) kick();
  return !!found;
}

let running = false;
/** Runs every job that is due. Safe to call any time; only one run happens at once. */
export async function processQueue() {
  if (running) return;
  running = true;
  try {
    const due = (await loadQueue()).filter((j) => j.status === "pending" && j.nextAt <= Date.now());
    for (const job of due) {
      let result;
      try {
        result = { ok: true, where: job.kind === "file" ? await fileReport(job) : await emailReport(job) };
      } catch (err) {
        result = { ok: false, error: String(err.message ?? err).slice(0, 300) };
      }
      await withQueue((q) => {
        const j = q.find((x) => x.key === job.key);
        if (!j) return;
        j.attempts++;
        j.lastTriedAt = new Date().toISOString();
        if (result.ok) Object.assign(j, { status: "done", where: result.where, doneAt: j.lastTriedAt, lastError: null });
        else {
          j.lastError = result.error;
          if (j.attempts >= MAX_TRIES) j.status = "failed";
          else j.nextAt = Date.now() + BACKOFF_MIN[j.attempts - 1] * 60_000;
        }
      });
      console.log(result.ok ? `Delivery: ${job.key} → ${result.where}` : `Delivery: ${job.key} failed (try ${job.attempts + 1}): ${result.error}`);
    }
  } finally {
    running = false;
  }
}
const kick = () => setImmediate(() => processQueue().catch((e) => console.error(e)));

let timer;
export function startDeliveryWorker(everyMs = 30_000) {
  if (timer || (!filingLabel() && !emailOn())) return;
  timer = setInterval(() => processQueue().catch((e) => console.error(e)), everyMs);
  timer.unref();
  kick();
}

// ---------- shared bits ----------
async function http(url, opts, what) {
  const res = await fetch(url, { ...opts, signal: AbortSignal.timeout(60_000) });
  const text = await res.text();
  if (!res.ok) {
    let msg = text.slice(0, 200);
    try { const j = JSON.parse(text); msg = j.error?.message ?? j.error_description ?? j.error ?? msg; } catch {}
    throw new Error(`${what}: ${res.status} ${typeof msg === "string" ? msg : JSON.stringify(msg)}`);
  }
  return text ? (() => { try { return JSON.parse(text); } catch { return text; } })() : {};
}
const fileName = (job) => path.basename(job.pdf);
const pdfPath = (job) => path.join(config.paths.out, job.pdf);

// ---------- filing ----------
async function fileReport(job) {
  if (!existsSync(pdfPath(job))) throw new Error("PDF is missing from the local filing");
  if (job.target === "folder") return fileToFolder(job);
  if (job.target === "sharepoint") return fileToSharePoint(job);
  if (job.target === "gdrive") return fileToDrive(job);
  throw new Error(`Unknown filing target ${job.target}`);
}

async function fileToFolder(job) {
  if (!d().folder) throw new Error("Set FILING_FOLDER");
  if (!existsSync(d().folder)) throw new Error(`Folder not found: ${d().folder}`); // a disconnected drive must not be recreated locally
  const dir = path.join(d().folder, job.job, "Site Diaries");
  await mkdir(dir, { recursive: true });
  const dest = path.join(dir, fileName(job));
  await copyFile(pdfPath(job), dest);
  return dest;
}

// Microsoft 365: an app registration with Sites.Selected (or Files.ReadWrite.All) and Mail.Send application permissions.
let msToken = null;
async function microsoftToken() {
  const ms = d().ms;
  if (!ms.tenant || !ms.clientId || !ms.clientSecret) throw new Error("Set MS_TENANT_ID, MS_CLIENT_ID and MS_CLIENT_SECRET");
  if (msToken && msToken.exp > Date.now() + 60_000) return msToken.value;
  const body = new URLSearchParams({ grant_type: "client_credentials", client_id: ms.clientId, client_secret: ms.clientSecret, scope: "https://graph.microsoft.com/.default" });
  const t = await http(`${ms.loginBase}/${encodeURIComponent(ms.tenant)}/oauth2/v2.0/token`, { method: "POST", body }, "Microsoft sign-in");
  msToken = { value: t.access_token, exp: Date.now() + (t.expires_in ?? 3600) * 1000 };
  return msToken.value;
}

async function fileToSharePoint(job) {
  const ms = d().ms;
  if (!ms.driveId) throw new Error("Set SHAREPOINT_DRIVE_ID");
  const parts = [...d().basePath.split("/").filter(Boolean), job.job, "Site Diaries", fileName(job)];
  // Upload by path: Graph creates any missing folders on the way. Re-uploading the same report replaces it.
  const url = `${ms.graphBase}/v1.0/drives/${encodeURIComponent(ms.driveId)}/root:/${parts.map(encodeURIComponent).join("/")}:/content`;
  const item = await http(url, {
    method: "PUT",
    headers: { Authorization: `Bearer ${await microsoftToken()}`, "Content-Type": "application/pdf" },
    body: await readFile(pdfPath(job)),
  }, "SharePoint upload");
  return item.webUrl ?? parts.join("/");
}

// Google Drive: a service account (JSON key) added as Content manager on a Shared Drive.
let gToken = null;
async function googleToken() {
  const g = d().google;
  if (!g.keyFile && !g.keyJson) throw new Error("Set GOOGLE_SERVICE_ACCOUNT_JSON or GOOGLE_SERVICE_ACCOUNT_FILE");
  if (gToken && gToken.exp > Date.now() + 60_000) return gToken.value;
  const key = JSON.parse(g.keyJson ?? (await readFile(g.keyFile, "utf8")));
  const aud = g.tokenUrl ?? key.token_uri ?? "https://oauth2.googleapis.com/token";
  const now = Math.floor(Date.now() / 1000);
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const unsigned = `${b64({ alg: "RS256", typ: "JWT" })}.${b64({ iss: key.client_email, scope: "https://www.googleapis.com/auth/drive", aud, iat: now, exp: now + 3600 })}`;
  const sig = createSign("RSA-SHA256").update(unsigned).sign(key.private_key).toString("base64url");
  const body = new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: `${unsigned}.${sig}` });
  const t = await http(aud, { method: "POST", body }, "Google sign-in");
  gToken = { value: t.access_token, exp: Date.now() + (t.expires_in ?? 3600) * 1000 };
  return gToken.value;
}

const FOLDER = "application/vnd.google-apps.folder";
const q = (s) => s.replaceAll("\\", "\\\\").replaceAll("'", "\\'");
async function driveFind(name, parent, mime) {
  const g = d().google;
  const query = `name = '${q(name)}' and '${q(parent)}' in parents and trashed = false${mime ? ` and mimeType = '${mime}'` : ""}`;
  const url = `${g.apiBase}/drive/v3/files?${new URLSearchParams({ q: query, fields: "files(id,webViewLink)", supportsAllDrives: "true", includeItemsFromAllDrives: "true" })}`;
  return (await http(url, { headers: { Authorization: `Bearer ${await googleToken()}` } }, "Google Drive search")).files?.[0] ?? null;
}
async function driveFolder(name, parent) {
  const found = await driveFind(name, parent, FOLDER);
  if (found) return found.id;
  const g = d().google;
  const made = await http(`${g.apiBase}/drive/v3/files?supportsAllDrives=true&fields=id`, {
    method: "POST",
    headers: { Authorization: `Bearer ${await googleToken()}`, "Content-Type": "application/json" },
    body: JSON.stringify({ name, mimeType: FOLDER, parents: [parent] }),
  }, "Google Drive folder");
  return made.id;
}
async function fileToDrive(job) {
  const g = d().google;
  if (!g.folderId) throw new Error("Set GDRIVE_FOLDER_ID");
  const jobFolder = await driveFolder(job.job, g.folderId);
  const diaries = await driveFolder("Site Diaries", jobFolder);
  const pdf = await readFile(pdfPath(job));
  const auth = { Authorization: `Bearer ${await googleToken()}` };
  const existing = await driveFind(fileName(job), diaries);
  if (existing) {
    const r = await http(`${g.apiBase}/upload/drive/v3/files/${existing.id}?uploadType=media&supportsAllDrives=true&fields=id,webViewLink`, {
      method: "PATCH", headers: { ...auth, "Content-Type": "application/pdf" }, body: pdf,
    }, "Google Drive update");
    return r.webViewLink ?? existing.id;
  }
  const boundary = `ng${Date.now()}`;
  const body = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify({ name: fileName(job), parents: [diaries], mimeType: "application/pdf" })}\r\n--${boundary}\r\nContent-Type: application/pdf\r\n\r\n`),
    pdf,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  const r = await http(`${g.apiBase}/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true&fields=id,webViewLink`, {
    method: "POST", headers: { ...auth, "Content-Type": `multipart/related; boundary=${boundary}` }, body,
  }, "Google Drive upload");
  return r.webViewLink ?? r.id;
}

// ---------- email ----------
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const niceDate = (iso) => new Date(`${iso}T12:00:00Z`).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });

/** Subject, plain text and HTML for one approved report. Exported for the test. */
export async function buildEmail(job) {
  const r = JSON.parse(await readFile(pdfPath(job).replace(/\.pdf$/, ".json"), "utf8"));
  const site = (await loadJobs()).find((j) => j.job_number === r.job_number)?.site_name ?? r.job_number;
  const hs = (r.incidents?.length ?? 0) + (r.near_misses?.length ?? 0);
  const flag = r.incidents?.length ? `⚠ ${r.incidents.length} incident${r.incidents.length > 1 ? "s" : ""} · ` : r.near_misses?.length ? `⚠ ${r.near_misses.length} near miss${r.near_misses.length > 1 ? "es" : ""} · ` : "";
  const subject = `${flag}Site report ${site} (${r.job_number}) ${niceDate(r.report_date)} · ${r.submittedBy}${r.amends ? ` · amends ${r.amends}` : ""}`;
  const sections = [
    ["Incidents", r.incidents], ["Near misses", r.near_misses],
    ["Labour", r.labour?.map((l) => `${l.count ?? "?"} × ${l.item}${l.company ? ` (${l.company})` : ""}${l.hours != null ? `, ${l.hours}h each` : ""}`)],
    ["Plant", r.plant?.map((p) => `${p.count ?? "?"} × ${p.item}`)],
    ["Work completed", r.work_completed], ["Deliveries", r.deliveries], ["Delays", r.delays], ["Visitors", r.visitors], ["Tomorrow", r.next_day_plan],
  ].filter(([, items]) => items?.length);
  const dash = config.publicBaseUrl ? `${config.publicBaseUrl}/office` : null;
  const text = [
    `${site} (${r.job_number}), ${niceDate(r.report_date)}. Submitted by ${r.submittedBy}, approved ${r.approvedAt}. Report ${r.id}${r.amends ? `, amends ${r.amends}` : ""}.`,
    r.weather ? `Weather: ${r.weather}` : null, r.site_hours ? `Site hours: ${r.site_hours}` : null,
    hs ? null : "No incidents or near misses recorded.",
    ...sections.map(([t, items]) => `\n${t}:\n${items.map((i) => `- ${i}`).join("\n")}`),
    "\nThe PDF is attached.", dash ? `Office dashboard: ${dash}` : null,
  ].filter(Boolean).join("\n");
  const html = `<div style="font-family:Segoe UI,Arial,sans-serif;font-size:14px;color:#17201c;max-width:640px">
<p style="margin:0 0 4px;font-size:16px"><b>${esc(site)}</b> (${esc(r.job_number)}) · ${esc(niceDate(r.report_date))}</p>
<p style="margin:0 0 14px;color:#66706b">Submitted by ${esc(r.submittedBy)}, approved ${esc(r.approvedAt)} · ${esc(r.id)}${r.amends ? ` · amends ${esc(r.amends)}` : ""}</p>
${hs ? "" : `<p style="margin:0 0 12px;color:#1d7a4f"><b>No incidents or near misses recorded.</b></p>`}
${[r.weather && `Weather: ${esc(r.weather)}`, r.site_hours && `Site hours: ${esc(r.site_hours)}`].filter(Boolean).map((l) => `<p style="margin:0 0 4px">${l}</p>`).join("")}
${sections.map(([t, items]) => `<p style="margin:14px 0 4px;${/Incident|Near/.test(t) ? "color:#b42318;" : ""}"><b>${esc(t)}</b></p><ul style="margin:0;padding-left:20px">${items.map((i) => `<li>${esc(i)}</li>`).join("")}</ul>`).join("\n")}
<p style="margin:18px 0 0;color:#66706b">The PDF is attached.${dash ? ` <a href="${esc(dash)}">Open the office dashboard</a>.` : ""}</p></div>`;
  return { subject, text, html, recipients: [...new Set([...d().to, ...(hs ? d().safetyTo : [])])] };
}

let smtp;
/** Any email through the configured method (EMAIL=smtp|graph). attachments: [{ filename, content (Buffer), contentType }]. */
export async function sendEmail({ to, subject, text, html, attachments = [] }) {
  if (d().email === "none") throw new Error("Email is off (set EMAIL=smtp or graph)");
  if (!d().from) throw new Error("Set EMAIL_FROM");
  if (!to?.length) throw new Error("No recipients");
  if (d().email === "smtp") {
    const s = d().smtp;
    if (!s.host) throw new Error("Set SMTP_HOST");
    smtp ??= nodemailer.createTransport({
      host: s.host, port: s.port, secure: s.port === 465, requireTLS: s.port !== 465,
      auth: s.user ? { user: s.user, pass: s.pass } : undefined,
      disableFileAccess: true, disableUrlAccess: true,
    });
    await smtp.sendMail({ from: d().from, to, subject, text, html, attachments });
  } else if (d().email === "graph") {
    await http(`${d().ms.graphBase}/v1.0/users/${encodeURIComponent(d().from)}/sendMail`, {
      method: "POST",
      headers: { Authorization: `Bearer ${await microsoftToken()}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        message: {
          subject, body: { contentType: "HTML", content: html },
          toRecipients: to.map((address) => ({ emailAddress: { address } })),
          attachments: attachments.map((a) => ({ "@odata.type": "#microsoft.graph.fileAttachment", name: a.filename, contentType: a.contentType, contentBytes: a.content.toString("base64") })),
        },
        saveToSentItems: true,
      }),
    }, "Microsoft 365 email");
  } else throw new Error(`Unknown email method ${d().email}`);
  return to.join(", ");
}

async function emailReport(job) {
  const m = await buildEmail(job);
  return sendEmail({ to: m.recipients, subject: m.subject, text: m.text, html: m.html,
    attachments: [{ filename: fileName(job), content: await readFile(pdfPath(job)), contentType: "application/pdf" }] });
}

/** For tests: make the next call sign in again and rebuild the SMTP connection. */
export function resetClients() {
  msToken = gToken = null;
  smtp = undefined;
}
