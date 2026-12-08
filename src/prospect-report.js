// A sample Daily Site Report in a PROSPECT's name and colours, to show on the demo call or send after a
// "yes, show me" reply ("this is what yours would look like").
//   npm run prospect -- "Acme Groundworks Ltd" [--primary #0B3D5C] [--accent #F2A900] [--town Leeds] [--initials AG]
// Writes output/prospects/<name>-sample-report.pdf. Uses the built-in sample diary: no AI calls, no cost.
import { readFileSync } from "node:fs";
import path from "node:path";
import { config } from "./config.js";
import { renderPdf } from "./render.js";

const args = process.argv.slice(2);
const flag = (n) => (args.includes(`--${n}`) ? args[args.indexOf(`--${n}`) + 1] : undefined);
const company = args.find((a, i) => !a.startsWith("--") && !args[i - 1]?.startsWith("--"));
if (!company) {
  console.error('Give the company name, e.g. npm run prospect -- "Acme Groundworks Ltd" --primary "#0B3D5C" --town Leeds');
  process.exit(1);
}
const hex = /^#[0-9a-f]{6}$/i;
const primary = flag("primary") ?? "#1F3A5F";
const accent = flag("accent") ?? "#E8A33D";
if (!hex.test(primary) || !hex.test(accent)) {
  console.error("Colours must look like #1F4E3D (take them from their website or van livery)");
  process.exit(1);
}
const words = company.replace(/\b(ltd|limited|plc|llp|group|uk|&)\b/gi, "").split(/\s+/).filter(Boolean);
const initials = flag("initials") ?? words.slice(0, 2).map((w) => w[0].toUpperCase()).join("");
const town = flag("town") ?? "Birmingham";
const prefix = initials.slice(0, 2).toUpperCase();

const brand = {
  company, initials, primary, accent,
  address: town, phone: "Sample report", documentTitle: "Daily Site Report", documentRef: `${prefix}-HS-F01`,
};
const sample = JSON.parse(readFileSync(path.join(config.root, "fixtures", "sample-report.json"), "utf8"));
const report = { ...sample, job_number: `${prefix}-1042`, report_date: new Date().toISOString().slice(0, 10), missing_fields: [] };
const job = { job_number: report.job_number, site_name: "Sample site", client: "Your client", address: `Plots 1–24, ${town}` };
const now = new Date().toLocaleString("en-GB", { timeZone: config.timezone, dateStyle: "medium", timeStyle: "short" });
const meta = {
  reportId: `SR-${report.report_date.replaceAll("-", "")}-DEMO`, submittedBy: "Your foreman (voice note)",
  submittedAt: now, status: "APPROVED", approvedBy: "Your foreman", approvedAt: now,
  transcript: "This is a sample. On the demo we record a real voice note and you watch yours being made.",
};
const slug = company.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
const out = path.join(config.paths.out, "prospects", `${slug}-sample-report.pdf`);
await renderPdf({ report, job, brand, meta }, out);
console.log(`Sample report for ${company}: ${out}`);
