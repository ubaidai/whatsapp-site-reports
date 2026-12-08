// Friday summary for the owner: the week on one page. Diaries filed per site (and days missed), labour hours
// by company, every incident and near miss, delays. Optional: three plain-English highlights written by
// Claude from the same numbers. Sent by email (full) and WhatsApp (short), and viewable in the dashboard.
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { z } from "zod";
import { config } from "./config.js";
import { claude, logClaude } from "./ai.js";
import { loadBrand, loadFiledReports, loadJobs, loadTeam, loadTimesheets } from "./data.js";
import { isoDate } from "./pipeline.js";
import { emailOn, sendEmail } from "./delivery.js";
import { notify } from "./notify.js";
import { isWorkingDay, loadNoWork, loadReminderState, saveReminderState } from "./reminders.js";

const addDays = (iso, n) => {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
export const mondayOf = (iso) => addDays(iso, -((new Date(`${iso}T12:00:00Z`).getUTCDay() + 6) % 7));
const nice = (iso) => new Date(`${iso}T12:00:00Z`).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" });
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const hours = (n) => (Math.round(n * 10) / 10).toLocaleString("en-GB");

/** The week's numbers. `to` defaults to today; the week starts on its Monday. */
export async function weekData({ to = isoDate() } = {}) {
  const from = mondayOf(to);
  const [jobs, reports, sheets, noWork] = await Promise.all([loadJobs(), loadFiledReports(), loadTimesheets(), loadNoWork()]);
  const inWeek = reports.filter((r) => r.report_date >= from && r.report_date <= to);
  const days = [];
  for (let d = from; d <= to; d = addDays(d, 1)) if (isWorkingDay(d)) days.push(d);
  const sites = jobs.map((j) => {
    const mine = inWeek.filter((r) => r.job_number === j.job_number);
    const filedDays = new Set(mine.map((r) => r.report_date));
    const closed = days.filter((d) => noWork[d]?.[j.job_number]);
    const missed = days.filter((d) => !filedDays.has(d) && !noWork[d]?.[j.job_number]);
    const hrs = sheets.filter((t) => t.job_number === j.job_number && t.date >= from && t.date <= to).reduce((n, t) => n + (Number(t.total_hours) || 0), 0);
    return { job: j.job_number, site: j.site_name, reports: mine.length, daysFiled: [...filedDays].length, closed, missed, hours: hrs };
  });
  const byCompany = Object.values(
    sheets.filter((t) => t.date >= from && t.date <= to).reduce((acc, t) => {
      acc[t.company] ??= { company: t.company, hours: 0 };
      acc[t.company].hours += Number(t.total_hours) || 0;
      return acc;
    }, {}),
  ).sort((a, b) => b.hours - a.hours);
  const site = (r) => jobs.find((j) => j.job_number === r.job_number)?.site_name ?? r.job_number;
  const safety = inWeek.flatMap((r) => [
    ...(r.incidents ?? []).map((text) => ({ kind: "Incident", date: r.report_date, site: site(r), by: r.submittedBy, id: r.id, text })),
    ...(r.near_misses ?? []).map((text) => ({ kind: "Near miss", date: r.report_date, site: site(r), by: r.submittedBy, id: r.id, text })),
    ...(r.detailsMissing && (r.incidentCount || r.nearMissCount) ? [{ kind: r.incidentCount ? "Incident" : "Near miss", date: r.report_date, site: site(r), by: r.submittedBy, id: r.id, text: "Details in the PDF." }] : []),
  ]).sort((a, b) => a.date.localeCompare(b.date));
  const delays = inWeek.flatMap((r) => (r.delays ?? []).map((text) => ({ date: r.report_date, site: site(r), text }))).sort((a, b) => a.date.localeCompare(b.date));
  const visitors = inWeek.flatMap((r) => (r.visitors ?? []).map((text) => ({ date: r.report_date, site: site(r), text })));
  return {
    from, to, days, sites, byCompany, safety, delays, visitors,
    totals: {
      reports: inWeek.length, hours: byCompany.reduce((n, c) => n + c.hours, 0),
      incidents: safety.filter((s) => s.kind === "Incident").length, nearMisses: safety.filter((s) => s.kind === "Near miss").length,
      missedDiaries: sites.reduce((n, s) => n + s.missed.length, 0),
    },
  };
}

const Highlights = z.object({ highlights: z.array(z.string()).describe("Up to 3 sentences of at most 30 words each, most important first") });
async function aiHighlights(w, company) {
  if (!config.weekly.ai || !config.claudeVia || !w.totals.reports) return [];
  const res = await claude().messages.parse({
    model: config.brainModel ?? config.claudeModel,
    max_tokens: 2000,
    system: `You write the three highlights at the top of ${company}'s weekly site summary for the owner. Use ONLY the data given. Point out what an owner would act on: health and safety first, then missed diaries, delays, and anything unusual in labour. Each highlight is ONE short plain UK English sentence of at most 30 words, specific (site names, days, numbers): summarise, don't list every item, because the full detail is underneath. No praise, no filler, no advice beyond the obvious next step. Fewer than three is fine if the week was quiet.`,
    messages: [{ role: "user", content: JSON.stringify({ week: `${w.from} to ${w.to}`, totals: w.totals, sites: w.sites, labourByCompany: w.byCompany, safety: w.safety, delays: w.delays }) }],
    output_config: { effort: "low", format: zodOutputFormat(Highlights) },
  });
  await logClaude("weekly", config.brainModel ?? config.claudeModel, res.usage);
  return (res.parsed_output?.highlights ?? []).slice(0, 3);
}

/** Subject, email HTML/text and a short WhatsApp version. */
export async function buildWeekly({ to = isoDate(), ai = true } = {}) {
  const w = await weekData({ to });
  const brand = await loadBrand();
  const highlights = ai ? await aiHighlights(w, brand.company).catch((err) => (console.error("Weekly highlights:", err.message), [])) : [];
  const t = w.totals;
  const range = `${nice(w.from)} – ${nice(w.to)}`;
  const subject = `${t.incidents || t.nearMisses ? "⚠ " : ""}Week summary ${range}: ${t.reports} diaries, ${hours(t.hours)} labour hours, ${t.incidents} incident${t.incidents === 1 ? "" : "s"}, ${t.nearMisses} near miss${t.nearMisses === 1 ? "" : "es"}`;
  const dash = config.publicBaseUrl ? `${config.publicBaseUrl}/office` : null;
  const siteLine = (s) => `${s.site}: ${s.daysFiled}/${w.days.length} days filed${s.missed.length ? `, missing ${s.missed.map(nice).join(", ")}` : ""}${s.closed.length ? `, no work ${s.closed.map(nice).join(", ")}` : ""}, ${hours(s.hours)}h`;

  const text = [
    `${brand.company}: week ${range}`,
    highlights.length ? `\nHighlights:\n${highlights.map((h) => `- ${h}`).join("\n")}` : null,
    `\nDiaries: ${t.reports} filed${t.missedDiaries ? `, ${t.missedDiaries} missing` : ", none missing"}.`,
    ...w.sites.map((s) => `- ${siteLine(s)}`),
    `\nLabour: ${hours(t.hours)} hours.`, ...w.byCompany.map((c) => `- ${c.company}: ${hours(c.hours)}h`),
    `\nHealth & safety: ${t.incidents} incident(s), ${t.nearMisses} near miss(es).`, ...w.safety.map((s) => `- ${s.kind}, ${nice(s.date)}, ${s.site}: ${s.text}`),
    w.delays.length ? `\nDelays:\n${w.delays.map((d) => `- ${nice(d.date)}, ${d.site}: ${d.text}`).join("\n")}` : null,
    dash ? `\nOffice dashboard: ${dash}` : null,
  ].filter(Boolean).join("\n");

  const row = (cells, head = false) => `<tr>${cells.map((c, i) => `<${head ? "th" : "td"} style="padding:6px 10px;border-bottom:1px solid #e3e6e1;text-align:${i ? "right" : "left"};${head ? "font-size:12px;color:#66706b;text-transform:uppercase" : ""}">${c}</${head ? "th" : "td"}>`).join("")}</tr>`;
  const kpi = (label, value, color = "#17201c") => `<td style="padding:12px 14px;background:#f4f5f2;border-radius:8px"><div style="font-size:12px;color:#66706b">${label}</div><div style="font-size:24px;font-weight:700;color:${color}">${value}</div></td>`;
  const html = `<div style="font-family:Segoe UI,Arial,sans-serif;font-size:14px;color:#17201c;max-width:680px">
<p style="margin:0;font-size:18px"><b>${esc(brand.company)}</b> · week ${esc(range)}</p>
<table style="border-collapse:separate;border-spacing:8px;margin:12px -8px"><tr>${kpi("Diaries", t.reports)}${kpi("Missing", t.missedDiaries, t.missedDiaries ? "#a8620a" : "#17201c")}${kpi("Labour hours", hours(t.hours))}${kpi("Near misses", t.nearMisses, t.nearMisses ? "#a8620a" : "#17201c")}${kpi("Incidents", t.incidents, t.incidents ? "#b42318" : "#17201c")}</tr></table>
${highlights.length ? `<p style="margin:16px 0 6px"><b>Highlights</b></p><ul style="margin:0;padding-left:20px">${highlights.map((h) => `<li style="margin-bottom:4px">${esc(h)}</li>`).join("")}</ul>` : ""}
<p style="margin:18px 0 6px"><b>Diaries by site</b></p>
<table style="border-collapse:collapse;width:100%">${row(["Site", "Days filed", "Missing", "Hours"], true)}${w.sites.map((s) => row([esc(s.site), `${s.daysFiled}/${w.days.length}${s.closed.length ? ` <span style="color:#66706b">(+${s.closed.length} no work)</span>` : ""}`, s.missed.length ? `<span style="color:#a8620a">${s.missed.map(nice).map(esc).join(", ")}</span>` : "–", hours(s.hours)])).join("")}</table>
<p style="margin:18px 0 6px"><b>Labour by company</b></p>
${w.byCompany.length ? `<table style="border-collapse:collapse;width:100%">${row(["Company", "Hours"], true)}${w.byCompany.map((c) => row([esc(c.company), hours(c.hours)])).join("")}</table>` : `<p style="color:#66706b">No hours recorded.</p>`}
<p style="margin:18px 0 6px;${w.safety.length ? "color:#b42318" : ""}"><b>Health &amp; safety</b></p>
${w.safety.length ? `<ul style="margin:0;padding-left:20px">${w.safety.map((s) => `<li style="margin-bottom:4px"><b>${s.kind}</b>, ${esc(nice(s.date))}, ${esc(s.site)} (${esc(s.by)}): ${esc(s.text)}</li>`).join("")}</ul>` : `<p style="color:#1d7a4f">No incidents or near misses recorded.</p>`}
${w.delays.length ? `<p style="margin:18px 0 6px"><b>Delays</b></p><ul style="margin:0;padding-left:20px">${w.delays.map((d) => `<li>${esc(nice(d.date))}, ${esc(d.site)}: ${esc(d.text)}</li>`).join("")}</ul>` : ""}
${dash ? `<p style="margin:20px 0 0"><a href="${esc(dash)}">Open the office dashboard</a> for every report and timesheet.</p>` : ""}
</div>`;

  const whatsapp = [
    `📊 Week ${range}`,
    `${t.reports} diaries${t.missedDiaries ? ` (${t.missedDiaries} missing)` : ""} · ${hours(t.hours)} labour hours · ${t.incidents} incident${t.incidents === 1 ? "" : "s"} · ${t.nearMisses} near miss${t.nearMisses === 1 ? "" : "es"}`,
    ...(highlights.length ? highlights.map((h) => `• ${h}`) : w.safety.slice(0, 3).map((s) => `• ${s.kind} at ${s.site} (${nice(s.date)}): ${s.text}`)),
    emailOn() && config.weekly.email.length ? "Full summary is in your email." : dash ? `Details: ${dash}` : null,
  ].filter(Boolean).join("\n");
  const oneLine = `${range}: ${t.reports} diaries${t.missedDiaries ? `, ${t.missedDiaries} missing` : ""}, ${hours(t.hours)} labour hours, ${t.incidents} incidents, ${t.nearMisses} near misses`;
  return { week: w, highlights, subject, text, html, whatsapp, oneLine };
}

/** Build and send. Once per week unless force. Returns where it went. */
export async function sendWeekly({ to = isoDate(), force = false } = {}) {
  const key = mondayOf(to);
  const state = await loadReminderState();
  if (state.weekly[key]?.sent?.some((s) => s.ok) && !force) return { skipped: true, ...state.weekly[key] };
  const s = await buildWeekly({ to });
  const sent = [];
  if (config.weekly.email.length) {
    try {
      sent.push({ to: (await sendEmail({ to: config.weekly.email, subject: s.subject, text: s.text, html: s.html })), via: "email", ok: true });
    } catch (err) {
      sent.push({ to: config.weekly.email.join(", "), via: "email", ok: false, error: err.message });
    }
  }
  const team = await loadTeam();
  for (const raw of config.weekly.whatsapp) {
    const phone = raw.startsWith("whatsapp:") ? raw : `whatsapp:${raw.replace(/[\s()-]/g, "")}`;
    const first = team.find((t) => t.phone === phone)?.name.split(" ")[0] ?? "there";
    const r = await notify(phone, { text: `Hi ${first}, ${s.whatsapp}`, template: config.weekly.template ? { name: config.weekly.template, params: [first, s.oneLine] } : null });
    sent.push({ to: phone, via: r.via, ok: r.ok, ...(r.error && { error: r.error }) });
  }
  state.weekly[key] = { at: new Date().toISOString(), to, sent };
  await saveReminderState(state);
  console.log(`Weekly summary ${key}: ${sent.map((x) => `${x.to} ${x.ok ? "✓" : `✗ ${x.error}`}`).join(" | ") || "no recipients set (WEEKLY_EMAIL / WEEKLY_WHATSAPP)"}`);
  return { at: state.weekly[key].at, sent };
}
