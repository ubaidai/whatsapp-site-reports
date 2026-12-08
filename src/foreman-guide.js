// The one-page foreman guide, in the client's colours, printed to PDF for the site cabin / van / induction pack.
//   npm run foreman-guide                      the demo firm
//   npm run client -- foreman-guide <slug>     a client's (uses its brand.json and reminder time)
// Put the WhatsApp number on it with "reportsNumber" in data/brand.json, e.g. "07700 900123".
import { readFileSync } from "node:fs";
import path from "node:path";
import { config } from "./config.js";
import { htmlToPdf } from "./render.js";

const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const brand = JSON.parse(readFileSync(config.paths.brand, "utf8"));
const to12h = (t) => {
  const [h, m] = t.split(":").map(Number);
  return `${h % 12 || 12}${m ? `:${String(m).padStart(2, "0")}` : ""}${h < 12 ? "am" : "pm"}`;
};
const remind = to12h(config.reminders.time);
const number = brand.reportsNumber ? esc(brand.reportsNumber) : "the reports number (saved in your phone at induction)";

export function foremanGuideHtml() {
  const step = (n, title, body) => `<div class="step"><div class="n">${n}</div><div><h3>${title}</h3>${body}</div></div>`;
  return `<!doctype html><html><head><meta charset="utf-8"><title>Site reports: foreman guide</title><style>
  @page { size: A4; margin: 12mm; }
  * { box-sizing: border-box; }
  body { font-family: "Segoe UI", Arial, sans-serif; color: #1d2421; margin: 0; font-size: 11.5pt; line-height: 1.4; }
  header { background: ${esc(brand.primary)}; color: #fff; padding: 14px 18px; border-radius: 8px; display: flex; align-items: center; gap: 14px; }
  .logo { width: 46px; height: 46px; border-radius: 8px; background: ${esc(brand.accent)}; color: ${esc(brand.primary)}; font-weight: 800; font-size: 18pt; display: grid; place-items: center; }
  header h1 { margin: 0; font-size: 19pt; } header p { margin: 2px 0 0; opacity: .85; }
  .number { margin: 12px 0; border: 2px solid ${esc(brand.accent)}; border-radius: 8px; padding: 10px 14px; font-size: 13pt; }
  .number b { color: ${esc(brand.primary)}; }
  .step { display: flex; gap: 12px; margin: 10px 0; }
  .n { flex: 0 0 30px; height: 30px; border-radius: 50%; background: ${esc(brand.primary)}; color: #fff; font-weight: 700; display: grid; place-items: center; }
  h3 { margin: 3px 0 3px; font-size: 12.5pt; color: ${esc(brand.primary)}; }
  p, ul { margin: 0; } ul { padding-left: 18px; }
  .cols { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; margin-top: 10px; }
  .box { background: #f3f5f4; border-radius: 8px; padding: 10px 14px; }
  .box h3 { margin-top: 0; }
  code { background: #fff; border: 1px solid #d5dbd8; border-radius: 4px; padding: 0 5px; font-weight: 700; font-family: inherit; }
  footer { margin-top: 12px; font-size: 9.5pt; color: #5b6661; border-top: 1px solid #d5dbd8; padding-top: 8px; }
  </style></head><body>
  <header><div class="logo">${esc(brand.initials)}</div><div><h1>Your daily site report: one voice note</h1><p>${esc(brand.company)} · for foremen and site managers</p></div></header>
  <div class="number">📱 WhatsApp <b>${number}</b> before you leave site. Two minutes, no forms.</div>

  ${step(1, "Send a voice note when you finish", `<p>Just talk, like you're telling the office on the phone. Cover what matters today:</p>
    <ul><li><b>Which site</b> (name or job number)</li><li><b>Who was on</b>: your lads and any subbies, and their hours</li>
    <li><b>What got done</b>, and any <b>deliveries</b> or <b>plant</b> on site</li><li><b>Weather</b>, <b>delays</b>, and anything <b>H&amp;S</b>: near misses, accidents, visitors</li></ul>`)}
  ${step(2, "Check the summary it sends back", `<p>You'll get the report back in about a minute. Read it. Wrong? Just say so: <i>"it was 6 lads not 5"</i> or <i>"the skip came Tuesday"</i>, by voice or text.</p>`)}
  ${step(3, "Reply OK", `<p>Reply <code>OK</code> and it's filed as a PDF with the office and goes in the timesheets. Nothing is sent until you say OK. Changed your mind? <code>CANCEL</code>.</p>`)}

  <div class="cols">
    <div class="box"><h3>Handy replies</h3><ul>
      <li>Forgot something after filing? Send it: it adds an <b>amended</b> report.</li>
      <li>Site shut today? Reply <code>NO WORK</code> to the ${remind} reminder.</li>
      <li><i>"Remember the Hulk is our 13 tonne digger"</i>: it learns your names for things. It may ask, then reply <code>SAVE</code>.</li>
      <li>Ask it questions: <i>"what's the hire rate on the 3 tonner?"</i> or <i>"how many hours did Apex do this week?"</i></li></ul></div>
    <div class="box"><h3>Good to know</h3><ul>
      <li>No report by <b>${remind}</b>? You'll get one reminder.</li>
      <li>Noisy site? Step away from the breaker or plate before recording.</li>
      <li>Several sites? Send one voice note per site.</li>
      <li>Text works too, if you can't talk.</li>
      <li>Accidents still get reported the normal way first: phone your manager.</li></ul></div>
  </div>
  <footer>Problems or questions: ${esc(brand.phone || "the office")}. Your voice notes are used only to write ${esc(brand.company)}'s site reports and timesheets.${brand.documentRef ? ` Replaces paper form ${esc(brand.documentRef)}.` : ""}</footer>
  </body></html>`;
}

if (import.meta.url === `file:///${process.argv[1].replace(/\\/g, "/")}` || process.argv[1]?.endsWith("foreman-guide.js")) {
  const out = path.join(config.paths.out, "foreman-guide.pdf");
  await htmlToPdf(foremanGuideHtml(), out);
  console.log(`Foreman guide: ${out}`);
}
