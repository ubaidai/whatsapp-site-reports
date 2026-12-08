import { appendFile, copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { config } from "./config.js";
import { loadBrand, loadJobs, loadTeam } from "./data.js";
import { extractReport } from "./extract.js";
import { renderPdf } from "./render.js";
import { queueDelivery } from "./delivery.js";

const stamp = (d = new Date()) =>
  d.toLocaleString("en-GB", { timeZone: config.timezone, dateStyle: "medium", timeStyle: "short" });
export const isoDate = (d = new Date()) => d.toLocaleDateString("en-CA", { timeZone: config.timezone }); // YYYY-MM-DD

async function personFor(sender) {
  const team = await loadTeam();
  return team.find((t) => t.phone === sender)?.name ?? sender.replace(/^whatsapp:/, "");
}

async function render(draft) {
  const [jobs, brand] = await Promise.all([loadJobs(), loadBrand()]);
  const job = jobs.find((j) => j.job_number === draft.report.job_number) ?? null;
  const meta = {
    reportId: draft.id,
    amends: draft.amends,
    submittedBy: draft.submittedBy,
    submittedAt: draft.submittedAt,
    status: draft.status,
    approvedBy: draft.approvedBy,
    approvedAt: draft.approvedAt,
    transcript: draft.transcript,
  };
  return renderPdf({ report: draft.report, job, brand, meta }, draft.pdfPath);
}

/** New voice note / text update -> extracted report + DRAFT PDF. */
export async function createDraft({ transcript, sender }) {
  const jobs = await loadJobs();
  const report = await extractReport(transcript, { jobs, messageDate: isoDate() });
  const now = new Date();
  const id = `SR-${isoDate(now).replaceAll("-", "")}-${randomBytes(2).toString("hex").toUpperCase()}`;
  const draft = {
    id,
    sender,
    submittedBy: await personFor(sender),
    submittedAt: stamp(now),
    transcript,
    report,
    status: "DRAFT",
    pdfPath: path.join(config.paths.out, "drafts", `${id}.pdf`),
  };
  await render(draft);
  return draft;
}

/** Foreman picked a site from the "which site?" list. */
export async function setJob(draft, jobNumber) {
  draft.report.job_number = jobNumber;
  draft.report.missing_fields = draft.report.missing_fields.filter((f) => f !== "site");
  await render(draft);
  return draft;
}

/** Foreman replied with a correction: re-extract with the correction appended, keeping the same report id. */
export async function applyCorrection(draft, correction) {
  const jobs = await loadJobs();
  const keepJob = draft.report.job_number;
  draft.transcript = `${draft.transcript}\nCORRECTION: ${correction}`;
  draft.report = await extractReport(draft.transcript, { jobs, messageDate: isoDate() });
  draft.report.job_number ??= keepJob;
  await render(draft);
  return draft;
}

/**
 * Late information after filing: a new DRAFT that copies the filed report, with its own id (SR-...-A1, -A2...).
 * The original stays on file untouched; the amendment is filed as a separate document when approved.
 */
export async function amendFiled(filed) {
  const base = filed.amends ?? filed.id;
  const n = filed.amends ? Number(filed.id.split("-A").pop()) + 1 : 1;
  const id = `${base}-A${n}`;
  return {
    ...structuredClone(filed),
    id,
    amends: base,
    status: "DRAFT",
    approvedBy: undefined,
    approvedAt: undefined,
    filedPath: undefined,
    filedOn: undefined,
    pdfPath: path.join(config.paths.out, "drafts", `${id}.pdf`),
  };
}

/** Approve: final PDF filed under Jobs/<job>/Site Diaries, plus a row in the register. */
export async function approve(draft) {
  draft.status = "APPROVED";
  draft.approvedBy = draft.submittedBy;
  draft.approvedAt = stamp();
  await render(draft);

  const date = draft.report.report_date ?? isoDate();
  const folder = path.join(config.paths.out, "Jobs", draft.report.job_number, "Site Diaries");
  await mkdir(folder, { recursive: true });
  const filed = path.join(folder, `${date}_${draft.id}.pdf`);
  await copyFile(draft.pdfPath, filed);
  // The report's data next to its PDF: what the Company Brain searches when the office asks about past days.
  const record = { id: draft.id, amends: draft.amends ?? null, submittedBy: draft.submittedBy, approvedAt: draft.approvedAt, ...draft.report, report_date: date };
  await writeFile(filed.replace(/\.pdf$/, ".json"), JSON.stringify(record, null, 1));

  const register = path.join(config.paths.out, "register.csv");
  if (!existsSync(register)) await writeFile(register, "report_id,job_number,report_date,submitted_by,approved_at,incidents,near_misses,file\n");
  const r = draft.report;
  const row = [draft.id, r.job_number, date, draft.submittedBy, draft.approvedAt, r.incidents.length, r.near_misses.length, path.relative(config.paths.out, filed)];
  await appendFile(register, row.map((v) => `"${String(v).replaceAll('"', '""')}"`).join(",") + "\n");

  await appendTimesheet(draft, date);
  draft.filedPath = filed;
  // Copy to the client's SharePoint/Drive/folder and email the office, in the background with retries.
  await queueDelivery({ reportId: draft.id, job: r.job_number, date, pdf: filed });
  return draft;
}

// One row per labour line of an approved report: the office's payroll and subcontractor-invoice check.
// An amendment adds its rows under its own id, so the office can see which report each row came from.
async function appendTimesheet(draft, date) {
  const file = path.join(config.paths.out, "timesheets.csv");
  if (!existsSync(file)) await writeFile(file, "date,job_number,report_id,trade,company,workers,hours_each,total_hours,submitted_by\n");
  const rows = draft.report.labour.map((l) => {
    const total = l.count != null && l.hours != null ? l.count * l.hours : "";
    return [date, draft.report.job_number, draft.id, l.item, l.company ?? "Own staff", l.count ?? "", l.hours ?? "", total, draft.submittedBy];
  });
  const csv = rows.map((r) => r.map((v) => `"${String(v).replaceAll('"', '""')}"`).join(",")).join("\n");
  if (csv) await appendFile(file, csv + "\n");
}

// Pending drafts, one per sender, persisted so a server restart doesn't lose them.
const statePath = () => path.join(config.paths.out, "pending.json");
export async function loadPending() {
  return existsSync(statePath()) ? JSON.parse(await readFile(statePath(), "utf8")) : {};
}
export async function savePending(pending) {
  await mkdir(config.paths.out, { recursive: true });
  await writeFile(statePath(), JSON.stringify(pending, null, 2));
}
