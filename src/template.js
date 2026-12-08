// Branded Daily Site Report as a print-ready A4 HTML page. Rendered to PDF by render.js.

const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

const list = (items, empty = "None recorded") =>
  items.length ? `<ul>${items.map((i) => `<li>${esc(i)}</li>`).join("")}</ul>` : `<p class="none">${empty}</p>`;

const counts = (rows) =>
  rows.length
    ? `<table class="grid"><tbody>${rows
        .map((r) => `<tr><td>${esc(r.item)}</td><td class="num">${r.count ?? "–"}</td></tr>`)
        .join("")}</tbody></table>`
    : `<p class="none">None recorded</p>`;

// Company and hours columns appear only when the foreman gave them, so a plain report stays plain.
const labour = (rows) => {
  if (!rows.length) return `<p class="none">None recorded</p>`;
  const withCo = rows.some((r) => r.company), withHrs = rows.some((r) => r.hours != null);
  const head = `<tr><th>Trade</th>${withCo ? "<th>Company</th>" : ""}<th class="num">No.</th>${withHrs ? '<th class="num">Hrs each</th>' : ""}</tr>`;
  const body = rows
    .map(
      (r) =>
        `<tr><td>${esc(r.item)}</td>${withCo ? `<td>${esc(r.company ?? "Own staff")}</td>` : ""}<td class="num">${r.count ?? "–"}</td>${
          withHrs ? `<td class="num">${r.hours ?? "–"}</td>` : ""
        }</tr>`,
    )
    .join("");
  return `<table class="grid"><thead>${head}</thead><tbody>${body}</tbody></table>`;
};

const FIELD_LABELS = {
  site: "Site",
  date: "Date",
  weather: "Weather",
  labour: "Labour on site",
  plant: "Plant on site",
  work_completed: "Work completed",
  health_and_safety: "Health & safety",
};

function formatDate(iso) {
  if (!iso) return "Not stated";
  const d = new Date(`${iso}T12:00:00Z`);
  return d.toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
}

/**
 * @param {object} p
 * @param {object} p.report   structured report (schema.js)
 * @param {object|null} p.job row from jobs.csv
 * @param {object} p.brand    data/brand.json
 * @param {object} p.meta     { reportId, submittedBy, submittedAt, status: "DRAFT"|"APPROVED", approvedBy?, approvedAt?, transcript }
 */
export function renderReportHtml({ report, job, brand, meta }) {
  const draft = meta.status !== "APPROVED";
  const hs = report.incidents.length || report.near_misses.length;
  const missing = report.missing_fields.map((f) => FIELD_LABELS[f] ?? f);

  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>${esc(brand.documentTitle)} ${esc(meta.reportId)}</title>
<style>
  @page { size: A4; margin: 14mm 14mm 16mm; }
  :root { --brand: ${brand.primary}; --accent: ${brand.accent}; --ink: #1d2320; --muted: #5d6762; --line: #d9dfdb; --wash: #f3f6f4; }
  * { box-sizing: border-box; }
  body { margin: 0; font: 10.5pt/1.45 "Segoe UI", "Helvetica Neue", Arial, sans-serif; color: var(--ink); }
  header { display: flex; align-items: center; gap: 12px; padding-bottom: 10px; border-bottom: 3px solid var(--brand); }
  .logo { width: 46px; height: 46px; border-radius: 8px; background: var(--brand); color: #fff; display: grid; place-items: center; font-weight: 800; font-size: 17pt; letter-spacing: .5px; border-bottom: 4px solid var(--accent); }
  .co { flex: 1; }
  .co b { display: block; font-size: 13pt; color: var(--brand); }
  .co span { color: var(--muted); font-size: 8.5pt; }
  .doc { text-align: right; }
  .doc h1 { margin: 0; font-size: 15pt; color: var(--brand); }
  .doc span { color: var(--muted); font-size: 8.5pt; }
  .status { display: inline-block; margin-top: 4px; padding: 2px 10px; border-radius: 99px; font-weight: 700; font-size: 8.5pt; letter-spacing: .6px;
            background: ${draft ? "#fff3cd" : "#d7f0e0"}; color: ${draft ? "#7a5600" : "#145a32"}; border: 1px solid ${draft ? "#f0d68a" : "#9fd3b2"}; }
  .facts { display: grid; grid-template-columns: repeat(3, 1fr); gap: 0; margin: 12px 0; border: 1px solid var(--line); border-radius: 6px; overflow: hidden; }
  .facts div { padding: 7px 10px; border-right: 1px solid var(--line); border-bottom: 1px solid var(--line); }
  .facts div:nth-child(3n) { border-right: 0; }
  .facts div:nth-last-child(-n+3) { border-bottom: 0; }
  .facts small { display: block; color: var(--muted); font-size: 7.5pt; text-transform: uppercase; letter-spacing: .5px; }
  .warn { margin: 0 0 12px; padding: 8px 12px; border-left: 4px solid #c0392b; background: #fdecea; font-size: 9.5pt; }
  .cols { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
  section { margin-bottom: 12px; break-inside: avoid; }
  h2 { margin: 0 0 5px; padding: 4px 8px; font-size: 9.5pt; text-transform: uppercase; letter-spacing: .6px; color: #fff; background: var(--brand); border-radius: 4px; }
  h2.hs { background: ${hs ? "#c0392b" : "var(--brand)"}; }
  ul { margin: 4px 0 0; padding-left: 18px; }
  li { margin: 2px 0; }
  .none { margin: 4px 0 0; color: var(--muted); font-style: italic; }
  table.grid { width: 100%; border-collapse: collapse; }
  .grid td { padding: 3px 6px; border-bottom: 1px solid var(--line); }
  .grid td.num { text-align: right; width: 50px; font-weight: 600; }
  .grid th { padding: 3px 6px; border-bottom: 1px solid var(--line); text-align: left; font-size: 10px; text-transform: uppercase; letter-spacing: .04em; color: #666; font-weight: 600; }
  .grid th.num { text-align: right; }
  h3 { margin: 6px 0 0; font-size: 9pt; color: var(--muted); }
  .sign { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; margin-top: 6px; }
  .sign div { padding: 8px 10px; background: var(--wash); border-radius: 6px; min-height: 48px; }
  .sign small { display: block; color: var(--muted); font-size: 7.5pt; text-transform: uppercase; letter-spacing: .5px; }
  .src { margin-top: 12px; padding: 8px 10px; border: 1px dashed var(--line); border-radius: 6px; font-size: 8pt; color: var(--muted); }
  footer { margin-top: 10px; font-size: 7.5pt; color: var(--muted); display: flex; justify-content: space-between; }
  ${draft ? `body::before { content: "DRAFT"; position: fixed; top: 42%; left: 18%; font-size: 110pt; font-weight: 800; color: rgba(192,57,43,.07); transform: rotate(-28deg); }` : ""}
</style></head>
<body>
<header>
  <div class="logo">${esc(brand.initials)}</div>
  <div class="co"><b>${esc(brand.company)}</b><span>${esc(brand.address)} · ${esc(brand.phone)}</span></div>
  <div class="doc"><h1>${esc(brand.documentTitle)}</h1><span>${esc(meta.reportId)} · ${esc(brand.documentRef)}</span>${meta.amends ? `<br><span>Amends ${esc(meta.amends)}</span>` : ""}<br><span class="status">${draft ? "DRAFT – AWAITING SIGN-OFF" : "APPROVED"}</span></div>
</header>

<div class="facts">
  <div><small>Job</small>${job ? `${esc(job.job_number)} – ${esc(job.site_name)}` : `<b>Unmatched</b> (“${esc(report.site_spoken)}”)`}</div>
  <div><small>Date</small>${esc(formatDate(report.report_date))}</div>
  <div><small>Weather</small>${esc(report.weather ?? "Not stated")}${report.site_hours ? `<br><small>Site hours</small>${esc(report.site_hours)}` : ""}</div>
  <div><small>Client</small>${esc(job?.client ?? "–")}</div>
  <div><small>Site address</small>${esc(job?.address ?? "–")}</div>
  <div><small>Submitted by</small>${esc(meta.submittedBy)}</div>
</div>

${missing.length ? `<p class="warn"><b>Not covered in the voice note:</b> ${missing.map(esc).join(", ")}. Add these before sign-off.</p>` : ""}

<div class="cols">
  <section><h2>Labour on site</h2>${labour(report.labour)}</section>
  <section><h2>Plant on site</h2>${counts(report.plant)}</section>
</div>

<section><h2>Work completed</h2>${list(report.work_completed)}</section>

<section><h2 class="hs">Health &amp; safety</h2>
  <h3>Accidents / incidents</h3>${list(report.incidents, "No accidents or incidents reported")}
  <h3>Near misses</h3>${list(report.near_misses, "No near misses reported")}
</section>

<div class="cols">
  <section><h2>Deliveries</h2>${list(report.deliveries)}</section>
  <section><h2>Delays &amp; issues</h2>${list(report.delays)}</section>
</div>
<div class="cols">
  <section><h2>Visitors</h2>${list(report.visitors)}</section>
  <section><h2>Plan for next working day</h2>${list(report.next_day_plan)}</section>
</div>

<section><h2>Sign-off</h2>
  <div class="sign">
    <div><small>Submitted</small>${esc(meta.submittedBy)}<br>${esc(meta.submittedAt)}</div>
    <div><small>Approved</small>${draft ? "<i>Awaiting approval on WhatsApp</i>" : `${esc(meta.approvedBy)}<br>${esc(meta.approvedAt)} (via WhatsApp)`}</div>
  </div>
</section>

<div class="src"><b>Source voice note (transcript):</b> ${esc(meta.transcript)}</div>
<footer><span>Generated from a WhatsApp voice note. Reviewed and approved by the submitter before filing.</span><span>${esc(meta.reportId)}</span></footer>
</body></html>`;
}
