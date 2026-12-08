// Office dashboard at /office: one page (public/office.html) plus a JSON API, behind a login.
// It shows what the WhatsApp side has filed: reports, timesheets and H&S, plus the Company Brain. Admins can also
// edit the jobs, team, glossary and Brain documents that the bot reads.
import { createReadStream, existsSync } from "node:fs";
import { readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { config } from "./config.js";
import { loadBrand, loadFiledReports, loadGlossary, loadJobs, loadTeam, loadTimesheets, writeCsv } from "./data.js";
import { askBrain } from "./brain.js";
import { loadUsage, rates } from "./ai.js";
import { emailOn, filingLabel, loadQueue, retryDelivery } from "./delivery.js";
import { diaryStatus, isWorkingDay, loadReminderState, runReminders } from "./reminders.js";
import { buildWeekly, sendWeekly } from "./weekly.js";
import { isoDate } from "./pipeline.js";
import {
  checkLogin, clearFailures, loginBlocked, makeSession, noteFailure, sessionCookie, sessionUser,
} from "./office-auth.js";

const MAX_BODY = 1_000_000;

async function readJson(req) {
  if (!(req.headers["content-type"] ?? "").includes("application/json")) throw httpError(415, "Send JSON");
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > MAX_BODY) throw httpError(413, "Too large");
    chunks.push(c);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
}
const httpError = (status, message) => Object.assign(new Error(message), { status });
const send = (res, status, body, headers = {}) =>
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store", ...headers }).end(JSON.stringify(body));

// ---- dates (all in the firm's time zone) ----
const addDays = (iso, n) => {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const mondayOf = (iso) => addDays(iso, -((new Date(`${iso}T12:00:00Z`).getUTCDay() + 6) % 7));
const ISO = /^\d{4}-\d{2}-\d{2}$/;
function range(url) {
  const today = isoDate();
  const from = ISO.test(url.searchParams.get("from") ?? "") ? url.searchParams.get("from") : mondayOf(today);
  const to = ISO.test(url.searchParams.get("to") ?? "") ? url.searchParams.get("to") : today;
  return { from, to, today };
}
const inRange = (d, { from, to }) => d >= from && d <= to;

// ---- shaping reports for the page ----
const pdfUrl = (rel) => rel && `/office/files/${rel.split(path.sep).join("/").split("/").map(encodeURIComponent).join("/")}`;
function brief(r, jobs) {
  const job = jobs.find((j) => j.job_number === r.job_number);
  const labourHours = (r.labour ?? []).reduce((n, l) => n + (l.count != null && l.hours != null ? l.count * l.hours : 0), 0);
  return {
    id: r.id, amends: r.amends ?? null, date: r.report_date, job: r.job_number, site: job?.site_name ?? r.job_number,
    by: r.submittedBy, approvedAt: r.approvedAt, pdf: pdfUrl(r.pdf), detailsMissing: !!r.detailsMissing,
    incidents: r.incidents?.length ?? r.incidentCount ?? 0, nearMisses: r.near_misses?.length ?? r.nearMissCount ?? 0,
    workers: (r.labour ?? []).reduce((n, l) => n + (l.count ?? 0), 0), labourHours,
    headline: r.work_completed?.[0] ?? "",
  };
}
const searchable = (r) => JSON.stringify(r).toLowerCase();

async function overview(url) {
  const span = range(url);
  const [reports, jobs, sheets] = await Promise.all([loadFiledReports(), loadJobs(), loadTimesheets()]);
  const inSpan = reports.filter((r) => inRange(r.report_date, span));
  const briefs = inSpan.map((r) => brief(r, jobs));
  const safety = inSpan.flatMap((r) => safetyItems(r, jobs));
  const hours = sheets.filter((t) => inRange(t.date, span)).reduce((n, t) => n + (Number(t.total_hours) || 0), 0);
  const today = (await diaryStatus(span.today)).map((d) => ({
    ...d, filed: d.filed.map((f) => ({ ...f, pdf: pdfUrl(reports.find((r) => r.id === f.id)?.pdf) })),
  }));
  const bySite = jobs.map((j) => ({
    job: j.job_number, site: j.site_name,
    reports: briefs.filter((b) => b.job === j.job_number).length,
    nearMisses: briefs.filter((b) => b.job === j.job_number).reduce((n, b) => n + b.nearMisses, 0),
    incidents: briefs.filter((b) => b.job === j.job_number).reduce((n, b) => n + b.incidents, 0),
  }));
  return {
    ...span,
    totals: {
      reports: briefs.length, labourHours: hours,
      nearMisses: briefs.reduce((n, b) => n + b.nearMisses, 0), incidents: briefs.reduce((n, b) => n + b.incidents, 0),
    },
    today, bySite, safety: safety.slice(0, 8), latest: briefs.slice(0, 8),
    deliveryProblems: await deliveryProblems(),
  };
}

function safetyItems(r, jobs) {
  const site = jobs.find((j) => j.job_number === r.job_number)?.site_name ?? r.job_number;
  const base = { id: r.id, date: r.report_date, job: r.job_number, site, by: r.submittedBy, pdf: pdfUrl(r.pdf) };
  if (r.detailsMissing) {
    const n = (r.incidentCount ?? 0) + (r.nearMissCount ?? 0);
    return n ? [{ ...base, kind: r.incidentCount ? "Incident" : "Near miss", text: "Details are in the PDF (filed before report data was kept)." }] : [];
  }
  return [
    ...(r.incidents ?? []).map((text) => ({ ...base, kind: "Incident", text })),
    ...(r.near_misses ?? []).map((text) => ({ ...base, kind: "Near miss", text })),
  ];
}

async function reports(url) {
  const span = range(url);
  const job = url.searchParams.get("job") ?? "";
  const q = (url.searchParams.get("q") ?? "").trim().toLowerCase();
  const all = url.searchParams.get("all") === "1";
  const [list, jobs] = await Promise.all([loadFiledReports(), loadJobs()]);
  const rows = list.filter((r) => (all || inRange(r.report_date, span)) && (!job || r.job_number === job) && (!q || searchable(r).includes(q)));
  return { ...span, all, rows: rows.map((r) => brief(r, jobs)) };
}

async function report(id) {
  const [list, jobs] = await Promise.all([loadFiledReports(), loadJobs()]);
  const r = list.find((x) => x.id === id);
  if (!r) throw httpError(404, "No such report");
  const job = jobs.find((j) => j.job_number === r.job_number);
  const delivery = (await loadQueue()).filter((j) => j.reportId === id).map(deliveryView);
  return { ...r, site: job?.site_name ?? r.job_number, address: job?.address ?? "", pdf: pdfUrl(r.pdf), delivery };
}

async function timesheets(url) {
  const span = range(url);
  const job = url.searchParams.get("job") ?? "";
  const company = url.searchParams.get("company") ?? "";
  const [sheets, jobs] = await Promise.all([loadTimesheets(), loadJobs()]);
  const rows = sheets
    .filter((t) => inRange(t.date, span) && (!job || t.job_number === job) && (!company || t.company === company))
    .map((t) => ({ ...t, site: jobs.find((j) => j.job_number === t.job_number)?.site_name ?? t.job_number }))
    .sort((a, b) => b.date.localeCompare(a.date));
  const group = (key) =>
    Object.values(
      rows.reduce((acc, t) => {
        const k = t[key];
        acc[k] ??= { name: k, days: new Set(), hours: 0, missingHours: 0 };
        acc[k].days.add(t.date);
        acc[k].hours += Number(t.total_hours) || 0;
        if (t.total_hours === "") acc[k].missingHours++;
        return acc;
      }, {}),
    ).map((g) => ({ ...g, days: g.days.size })).sort((a, b) => b.hours - a.hours);
  const companies = [...new Set(sheets.map((t) => t.company))].sort();
  return { ...span, rows, byCompany: group("company"), bySite: group("site"), companies, total: rows.reduce((n, t) => n + (Number(t.total_hours) || 0), 0) };
}

function toCsv(rows, columns) {
  const cell = (v) => (/[",\n]/.test(String(v ?? "")) ? `"${String(v).replaceAll('"', '""')}"` : String(v ?? ""));
  return [columns.join(","), ...rows.map((r) => columns.map((c) => cell(r[c])).join(","))].join("\n") + "\n";
}

async function safety(url) {
  const span = range(url);
  const [list, jobs] = await Promise.all([loadFiledReports(), loadJobs()]);
  return { ...span, rows: list.filter((r) => inRange(r.report_date, span)).flatMap((r) => safetyItems(r, jobs)) };
}

// ---- delivery (SharePoint/Drive/folder + email) ----
const TARGET = { folder: "Shared folder", sharepoint: "SharePoint", gdrive: "Google Drive", smtp: "Email", graph: "Email" };
const deliveryView = (j) => ({
  key: j.key, reportId: j.reportId, kind: j.kind, target: TARGET[j.target] ?? j.target, status: j.status,
  where: j.where ?? null, error: j.lastError ?? null, attempts: j.attempts, date: j.date, job: j.job,
  retrying: j.status === "pending" && j.attempts > 0,
});
async function deliveryProblems() {
  return (await loadQueue()).filter((j) => j.status === "failed" || (j.status === "pending" && j.attempts > 0)).map(deliveryView);
}

// ---- our running costs for this client (operator only) ----
const KIND = { extract: "Report writing", assistant: "Chat understanding", brain: "Brain questions", weekly: "Weekly highlights", import: "Document import", transcribe: "Voice notes", "whatsapp-template": "WhatsApp templates" };
async function usage(url) {
  const month = /^\d{4}-\d{2}$/.test(url.searchParams.get("month") ?? "") ? url.searchParams.get("month") : isoDate().slice(0, 7);
  const [rows, reports] = await Promise.all([loadUsage(), loadFiledReports()]);
  const inMonth = rows.filter((r) => isoDate(new Date(r.at)).startsWith(month));
  const byKind = Object.values(inMonth.reduce((acc, r) => {
    acc[r.kind] ??= { kind: r.kind, label: KIND[r.kind] ?? r.kind, calls: 0, usd: 0, seconds: 0, tokens: 0 };
    const k = acc[r.kind];
    k.calls++;
    k.usd += r.usd ?? 0;
    k.seconds += r.seconds ?? 0;
    k.tokens += (r.input ?? 0) + (r.output ?? 0) + (r.cacheRead ?? 0) + (r.cacheWrite ?? 0);
    return acc;
  }, {})).sort((a, b) => b.usd - a.usd);
  const byDay = Object.entries(inMonth.reduce((acc, r) => ((acc[isoDate(new Date(r.at))] = (acc[isoDate(new Date(r.at))] ?? 0) + (r.usd ?? 0)), acc), {})).sort();
  const usd = byKind.reduce((n, k) => n + k.usd, 0);
  const [y, m] = month.split("-").map(Number);
  const daysInMonth = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const current = month === isoDate().slice(0, 7);
  const elapsed = current ? Number(isoDate().slice(8, 10)) : daysInMonth;
  const filed = reports.filter((r) => r.report_date.startsWith(month)).length;
  const fee = Number(process.env.MONTHLY_FEE_GBP ?? 0) || null;
  const gbp = (x) => x * rates.usdToGbp;
  const projectedGbp = gbp(current ? (usd / Math.max(elapsed, 1)) * daysInMonth : usd);
  return {
    month, current, elapsed, daysInMonth, reports: filed,
    costGbp: gbp(usd), costUsd: usd, projectedGbp, perReportGbp: filed ? gbp(usd) / filed : null,
    feeGbp: fee, marginPct: fee ? Math.round((1 - projectedGbp / fee) * 1000) / 10 : null,
    byKind: byKind.map((k) => ({ ...k, gbp: gbp(k.usd) })), byDay: byDay.map(([date, u]) => ({ date, gbp: gbp(u) })),
    rates, hostingNote: "Hosting (Railway, about $5–20 a month per client) is billed separately and is not in these figures.",
  };
}

// ---- settings the bot reads: jobs, team, glossary ----
const TABLES = {
  jobs: { file: () => config.paths.jobs, load: loadJobs, columns: ["job_number", "site_name", "address", "client", "site_manager"], key: "job_number" },
  team: { file: () => config.paths.team, load: loadTeam, columns: ["phone", "name", "role"], key: "phone" },
  glossary: { file: () => config.paths.glossary, load: loadGlossary, columns: ["term", "meaning"], key: "term" },
};

async function saveTable(name, rows) {
  const t = TABLES[name];
  if (!Array.isArray(rows) || rows.length > 2000) throw httpError(400, "Rows must be a list");
  const clean = rows
    .map((r) => Object.fromEntries(t.columns.map((c) => [c, String(r?.[c] ?? "").replace(/[\r\n]+/g, " ").trim().slice(0, 300)])))
    .filter((r) => t.columns.some((c) => r[c]));
  for (const r of clean) if (!r[t.key]) throw httpError(400, `Every row needs a ${t.key.replace("_", " ")}`);
  if (name === "team") {
    for (const r of clean) {
      const digits = r.phone.replace(/^whatsapp:/, "").replace(/[\s()-]/g, "");
      if (!/^\+\d{8,15}$/.test(digits)) throw httpError(400, `Phone "${r.phone}" must be in +44... format`);
      r.phone = `whatsapp:${digits}`;
    }
  }
  const keys = clean.map((r) => r[t.key].toLowerCase());
  const dup = keys.find((k, i) => keys.indexOf(k) !== i);
  if (dup) throw httpError(400, `"${dup}" is listed twice`);
  await writeCsv(t.file(), t.columns, clean);
  return { columns: t.columns, rows: clean };
}

// ---- Brain documents (data/brain) ----
const DOC_NAME = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,80}\.(md|txt)$/;
function docPath(name) {
  if (!DOC_NAME.test(name) || name.includes("..")) throw httpError(400, "Name must end .md or .txt, letters, numbers, spaces, - _ . only");
  return path.join(config.paths.brain, name);
}
async function listDocs() {
  if (!existsSync(config.paths.brain)) return [];
  const files = (await readdir(config.paths.brain)).filter((f) => DOC_NAME.test(f)).sort();
  return Promise.all(
    files.map(async (f) => {
      const p = path.join(config.paths.brain, f);
      const [s, text] = await Promise.all([stat(p), readFile(p, "utf8")]);
      return { file: f, title: text.match(/^#\s+(.+)$/m)?.[1]?.trim() ?? f, words: text.split(/\s+/).filter(Boolean).length, modified: s.mtime.toISOString() };
    }),
  );
}

// ---- router ----
export async function handleOffice(req, res, url) {
  const p = url.pathname;
  const ip = req.headers["cf-connecting-ip"] ?? req.socket.remoteAddress ?? "?";
  try {
    if (req.method === "GET" && (p === "/office" || p === "/office/")) {
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Frame-Options": "DENY",
        "Content-Security-Policy": "default-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; script-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-src 'self'; frame-ancestors 'none'",
      });
      return createReadStream(path.join(config.root, "public/office.html")).pipe(res);
    }

    if (req.method === "POST" && p === "/office/api/login") {
      if (loginBlocked(ip)) return send(res, 429, { error: "Too many attempts. Try again in 15 minutes." });
      const { username, password } = await readJson(req);
      const user = await checkLogin(username, password);
      if (!user) {
        noteFailure(ip);
        return send(res, 401, { error: "Wrong username or password." });
      }
      clearFailures(ip);
      console.log(`Office: ${user.username} logged in`);
      return send(res, 200, { name: user.name, role: user.role }, { "Set-Cookie": sessionCookie(await makeSession(user)) });
    }
    if (req.method === "POST" && p === "/office/api/logout") return send(res, 200, { ok: true }, { "Set-Cookie": sessionCookie("", { clear: true }) });

    const user = await sessionUser(req);
    if (!user) return send(res, 401, { error: "Please log in." });
    // Every change must come from the page itself (JSON + same-site cookie), never a form on another site.
    if (req.method !== "GET" && !(req.headers["content-type"] ?? "").includes("application/json")) return send(res, 415, { error: "Send JSON" });
    const isAdmin = user.role === "admin" || user.role === "operator";
    const admin = () => {
      if (!isAdmin) throw httpError(403, "Only an admin can change this.");
    };

    if (req.method === "GET" && p.startsWith("/office/files/")) {
      const rel = decodeURIComponent(p.slice("/office/files/".length));
      const file = path.resolve(config.paths.out, rel);
      if (!file.startsWith(path.join(config.paths.out, "Jobs") + path.sep) || !file.endsWith(".pdf") || !existsSync(file))
        return res.writeHead(404).end();
      res.writeHead(200, { "Content-Type": "application/pdf", "Content-Disposition": `inline; filename="${path.basename(file)}"`, "Cache-Control": "private, no-store" });
      return createReadStream(file).pipe(res);
    }

    if (req.method === "GET" && p === "/office/api/me") {
      const brand = await loadBrand();
      return send(res, 200, { name: user.name, role: user.role, username: user.username, company: brand.company, initials: brand.initials, primary: brand.primary, accent: brand.accent, today: isoDate(), timezone: config.timezone,
        delivery: { filing: filingLabel(), email: emailOn() ? config.delivery.to : null } });
    }
    if (req.method === "GET" && p === "/office/api/overview") return send(res, 200, await overview(url));
    if (req.method === "GET" && p === "/office/api/reports") return send(res, 200, await reports(url));
    if (req.method === "GET" && p.startsWith("/office/api/reports/")) return send(res, 200, await report(decodeURIComponent(p.split("/").pop())));
    if (req.method === "GET" && p === "/office/api/safety") return send(res, 200, await safety(url));
    if (req.method === "GET" && p === "/office/api/timesheets") {
      const data = await timesheets(url);
      if (url.searchParams.get("format") !== "csv") return send(res, 200, data);
      const cols = ["date", "job_number", "site", "report_id", "trade", "company", "workers", "hours_each", "total_hours", "submitted_by"];
      res.writeHead(200, { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="timesheets_${data.from}_to_${data.to}.csv"` });
      return res.end(toCsv(data.rows, cols));
    }
    if (req.method === "POST" && p === "/office/api/delivery/retry") {
      admin();
      const { key } = await readJson(req);
      if (!(await retryDelivery(String(key ?? "")))) throw httpError(404, "Nothing to retry");
      console.log(`Office: ${user.username} retried ${key}`);
      return send(res, 200, { ok: true });
    }
    if (req.method === "GET" && p === "/office/api/usage") {
      if (user.role !== "operator") throw httpError(403, "Not available.");
      return send(res, 200, await usage(url));
    }
    if (req.method === "GET" && p === "/office/api/reminders") {
      const state = await loadReminderState();
      const r = config.reminders, w = config.weekly;
      return send(res, 200, {
        reminders: { on: r.on, time: r.time, days: r.days, template: !!r.template, workingToday: isWorkingDay(isoDate()), sentToday: Object.values(state.reminders[isoDate()] ?? {}).length },
        weekly: { on: w.on, day: w.day, time: w.time, to: [...w.email, ...w.whatsapp], last: state.weekly[mondayOf(isoDate())] ?? null },
        canEdit: isAdmin,
      });
    }
    if (req.method === "POST" && p === "/office/api/reminders/run") {
      admin();
      const { force = false } = await readJson(req);
      const out = await runReminders({ force: !!force });
      console.log(`Office: ${user.username} sent reminders now (${out.sent.length})`);
      return send(res, 200, out);
    }
    if (req.method === "POST" && p === "/office/api/weekly/send") {
      admin();
      const out = await sendWeekly({ force: true });
      console.log(`Office: ${user.username} sent the weekly summary now`);
      return send(res, 200, out);
    }
    if (req.method === "GET" && p === "/office/weekly") {
      const to = ISO.test(url.searchParams.get("to") ?? "") ? url.searchParams.get("to") : isoDate();
      const w = await buildWeekly({ to });
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Frame-Options": "DENY", "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'" });
      const e = (x) => String(x).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
      return res.end(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Weekly summary</title>
<body style="margin:0;background:#f4f5f2;padding:24px 16px"><div style="max-width:720px;margin:0 auto;background:#fff;border:1px solid #e3e6e1;border-radius:10px;padding:24px">
<p style="font:12px Segoe UI,Arial,sans-serif;color:#66706b;margin:0 0 4px">Email subject</p><p style="font:600 14px Segoe UI,Arial,sans-serif;margin:0 0 18px">${e(w.subject)}</p>
${w.html}
<p style="font:12px Segoe UI,Arial,sans-serif;color:#66706b;margin:24px 0 4px">WhatsApp version</p><pre style="font:13px/1.5 Segoe UI,Arial,sans-serif;white-space:pre-wrap;background:#d9fdd3;border-radius:8px;padding:10px 12px;margin:0">${e(w.whatsapp)}</pre>
</div></body>`);
    }
    if (req.method === "GET" && p === "/office/api/jobs") return send(res, 200, await loadJobs());

    if (req.method === "POST" && p === "/office/api/ask") {
      const { question, history = [] } = await readJson(req);
      if (!String(question ?? "").trim()) throw httpError(400, "Ask a question");
      const { company } = await loadBrand();
      const clean = (Array.isArray(history) ? history : []).slice(-10).map((h) => ({ role: h.role === "user" ? "user" : "assistant", text: String(h.text ?? "").slice(0, 2000) }));
      const a = await askBrain({ question: String(question).slice(0, 1000), history: clean, company });
      console.log(`Office Brain (${user.username}): ${a.found ? "answered" : "not found"} | ${a.sources.join(", ")}`);
      return send(res, 200, { answer: a.answer, sources: a.sources, found: a.found });
    }

    const table = p.match(/^\/office\/api\/settings\/(jobs|team|glossary)$/)?.[1];
    if (table && req.method === "GET") return send(res, 200, { columns: TABLES[table].columns, rows: await TABLES[table].load(), canEdit: isAdmin });
    if (table && req.method === "PUT") {
      admin();
      const saved = await saveTable(table, (await readJson(req)).rows);
      console.log(`Office: ${user.username} saved ${table} (${saved.rows.length} rows)`);
      return send(res, 200, { ...saved, canEdit: true });
    }

    if (req.method === "GET" && p === "/office/api/docs") return send(res, 200, { docs: await listDocs(), canEdit: isAdmin });
    const doc = p.match(/^\/office\/api\/docs\/(.+)$/)?.[1];
    if (doc) {
      const file = docPath(decodeURIComponent(doc));
      if (req.method === "GET") {
        if (!existsSync(file)) throw httpError(404, "No such document");
        return send(res, 200, { file: path.basename(file), text: await readFile(file, "utf8") });
      }
      admin();
      if (req.method === "PUT") {
        const { text } = await readJson(req);
        if (!String(text ?? "").trim()) throw httpError(400, "The document is empty");
        await writeFile(file, String(text).replace(/\r\n/g, "\n"));
        console.log(`Office: ${user.username} saved document ${path.basename(file)}`);
        return send(res, 200, { ok: true, docs: await listDocs() });
      }
      if (req.method === "DELETE") {
        await rm(file, { force: true });
        console.log(`Office: ${user.username} deleted document ${path.basename(file)}`);
        return send(res, 200, { ok: true, docs: await listDocs() });
      }
    }
    return send(res, 404, { error: "Not found" });
  } catch (err) {
    if (err.status) return send(res, err.status, { error: err.message });
    if (err instanceof SyntaxError) return send(res, 400, { error: "Bad JSON" });
    console.error(err);
    return send(res, 500, { error: "Something went wrong. Please try again." });
  }
}
