import { existsSync } from "node:fs";
import { appendFile, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { config } from "./config.js";

/** Minimal CSV reader: header row, comma-separated, double-quoted fields allowed. */
function parseCsv(text) {
  const rows = [];
  for (const line of text.split(/\r?\n/).filter((l) => l.trim())) {
    const cells = [];
    let cur = "";
    let quoted = false;
    for (let i = 0; i < line.length; i++) {
      const c = line[i];
      if (c === '"' && quoted && line[i + 1] === '"') (cur += '"'), i++;
      else if (c === '"') quoted = !quoted;
      else if (c === "," && !quoted) cells.push(cur), (cur = "");
      else cur += c;
    }
    cells.push(cur);
    rows.push(cells);
  }
  const [head, ...body] = rows;
  return body.map((r) => Object.fromEntries(head.map((h, i) => [h.trim(), (r[i] ?? "").trim()])));
}

export const loadJobs = async () => parseCsv(await readFile(config.paths.jobs, "utf8"));
export const loadTeam = async () => parseCsv(await readFile(config.paths.team, "utf8"));
export const loadGlossary = async () => parseCsv(await readFile(config.paths.glossary, "utf8"));
export const loadBrand = async () => JSON.parse(await readFile(config.paths.brand, "utf8"));

const csvCell = (v) => (/[",\n]/.test(v) ? `"${v.replaceAll('"', '""')}"` : v);
const norm = (s) => s.toLowerCase().replace(/[^a-z0-9 ]/g, "").trim();

/** Is this term (or one of its "a / b" spellings) already in the glossary? */
export async function glossaryHas(term) {
  const t = norm(term);
  return (await loadGlossary()).some((g) => g.term.split("/").some((v) => norm(v) === t));
}

/** A term the foreman taught the bot. Returns false when it was already known. */
export async function saveGlossaryTerm({ term, meaning }) {
  if (!term?.trim() || !meaning?.trim() || (await glossaryHas(term))) return false;
  const text = await readFile(config.paths.glossary, "utf8");
  await appendFile(config.paths.glossary, `${text.endsWith("\n") ? "" : "\n"}${csvCell(term.trim())},${csvCell(meaning.trim())}\n`);
  return true;
}

/** Write rows back to a CSV with the given columns (used by the office dashboard's settings pages). */
export async function writeCsv(file, columns, rows) {
  const cell = (v) => csvCell(String(v ?? "").trim());
  await writeFile(file, [columns.join(","), ...rows.map((r) => columns.map((c) => cell(r[c])).join(","))].join("\n") + "\n");
}

/**
 * Every approved report: the register rows, joined to the report data saved next to each PDF (older reports
 * filed before that existed have register details only). Newest first.
 */
export async function loadFiledReports() {
  const records = new Map();
  const jobsDir = path.join(config.paths.out, "Jobs");
  if (existsSync(jobsDir)) {
    for (const job of await readdir(jobsDir)) {
      const dir = path.join(jobsDir, job, "Site Diaries");
      if (!existsSync(dir)) continue;
      for (const f of (await readdir(dir)).filter((f) => f.endsWith(".json"))) {
        const r = JSON.parse(await readFile(path.join(dir, f), "utf8"));
        const pdf = path.join(dir, f.replace(/\.json$/, ".pdf"));
        records.set(r.id, { ...r, pdf: existsSync(pdf) ? path.relative(config.paths.out, pdf) : null });
      }
    }
  }
  const register = path.join(config.paths.out, "register.csv");
  if (existsSync(register)) {
    for (const row of parseCsv(await readFile(register, "utf8"))) {
      if (records.has(row.report_id)) continue;
      const pdf = row.file && existsSync(path.join(config.paths.out, row.file)) ? row.file : null;
      records.set(row.report_id, {
        id: row.report_id, job_number: row.job_number, report_date: row.report_date, submittedBy: row.submitted_by,
        approvedAt: row.approved_at, pdf, detailsMissing: true,
        incidentCount: Number(row.incidents) || 0, nearMissCount: Number(row.near_misses) || 0,
      });
    }
  }
  return [...records.values()].sort((a, b) => b.report_date.localeCompare(a.report_date) || b.id.localeCompare(a.id));
}

export async function loadTimesheets() {
  const file = path.join(config.paths.out, "timesheets.csv");
  return existsSync(file) ? parseCsv(await readFile(file, "utf8")) : [];
}
