// Cleans a Google Maps lead list (Outscraper or the free Maps-extractor Chrome extension, exported as CSV)
// into lists the callers can use, following UK rules:
//   npm run leads -- <export.csv> [more.csv ...] [--out output/leads]
//
//   sms.csv      Limited companies with a UK mobile: may be texted (B2B to a corporate subscriber, with
//                our name and "Reply STOP" in every message). Import into GoHighLevel.
//   call.csv     Everyone with a phone number, mobiles first. MUST be screened against TPS + CTPS before
//                anyone dials (upload to your TPS screening service, delete matches).
//   skipped.csv  Duplicates, no phone, closed, or not our kind of business, with the reason.
//
// Why only Ltd for texts: under PECR, sole traders and partnerships count as individuals, and they can't be
// sent marketing texts without consent. Calls are allowed to both, once screened against TPS/CTPS.
import { existsSync, readFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { config } from "./config.js";
import { writeCsv } from "./data.js";

const args = process.argv.slice(2);
const outIdx = args.indexOf("--out");
const outDir = path.resolve(outIdx >= 0 ? args[outIdx + 1] : path.join(config.paths.out, "leads"));
const files = args.filter((a, i) => !a.startsWith("--") && args[i - 1] !== "--out");
if (!files.length) {
  console.error("Give the exported CSV file(s), e.g. npm run leads -- D:/Leads/groundworks-leeds.csv");
  process.exit(1);
}

/** CSV with quoted fields that may hold commas, quotes and line breaks. */
export function parseCsv(text) {
  const rows = [[]];
  let cur = "", quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') (cur += '"'), i++;
      else if (c === '"') quoted = false;
      else cur += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") rows.at(-1).push(cur), (cur = "");
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      rows.at(-1).push(cur), (cur = ""), rows.push([]);
    } else cur += c;
  }
  rows.at(-1).push(cur);
  const [head, ...body] = rows.filter((r) => r.some((v) => v.trim()));
  const keys = head.map((h) => h.replace(/^\uFEFF/, "").trim().toLowerCase());
  return body.map((r) => Object.fromEntries(keys.map((k, i) => [k, (r[i] ?? "").trim()])));
}

// Column names differ between tools; take the first that exists.
const pick = (row, ...names) => (names.map((n) => row[n]).find((v) => v) ?? "").replace(/\s+/g, " ");

/** UK number -> +44 form, or null. */
export function ukNumber(raw) {
  let d = String(raw).replace(/[^\d+]/g, "");
  if (d.startsWith("+44")) d = "0" + d.slice(3);
  else if (d.startsWith("0044")) d = "0" + d.slice(4);
  else if (d.startsWith("44") && d.length === 12) d = "0" + d.slice(2);
  d = d.replace(/^0+(?=0)/, "");
  if (!/^0\d{9,10}$/.test(d)) return null;
  return "+44" + d.slice(1);
}
export const isMobile = (e164) => /^\+447[1-9]\d{8}$/.test(e164); // 07624 (Isle of Man) etc. still count as mobile
export const isLimited = (name) => /\b(ltd|limited|plc|llp)\b\.?/i.test(name);

const WANT = /groundwork|civil|drain|excavat|construct|build|contractor|demolition|paving|landscap|surfac|utilit/i;
const CLOSED = /closed/i;

const seen = new Set();
const sms = [], call = [], skipped = [];
for (const f of files) {
  if (!existsSync(f)) {
    console.error(`Not found: ${f}`);
    process.exit(1);
  }
  for (const r of parseCsv(readFileSync(f, "utf8"))) {
    const lead = {
      company: pick(r, "name", "business name", "title", "company"),
      phone: ukNumber(pick(r, "phone", "phone_1", "phone number", "phone_number", "phones")),
      category: pick(r, "category", "type", "subtypes", "categories"),
      town: pick(r, "city", "town", "locality"),
      address: pick(r, "full_address", "address", "street"),
      website: pick(r, "site", "website", "domain"),
      rating: pick(r, "rating", "stars"),
      reviews: pick(r, "reviews", "reviews_count", "review count"),
      maps_url: pick(r, "location_link", "google maps url", "url", "link"),
    };
    const why =
      !lead.company ? "no name"
      : !lead.phone ? "no UK phone number"
      : CLOSED.test(pick(r, "business_status", "status")) ? "closed"
      : lead.category && !WANT.test(`${lead.category} ${lead.company}`) ? `not our trade (${lead.category})`
      : seen.has(lead.phone) ? "duplicate number"
      : null;
    if (why) {
      skipped.push({ ...lead, reason: why });
      continue;
    }
    seen.add(lead.phone);
    lead.line = isMobile(lead.phone) ? "mobile" : "landline";
    lead.limited = isLimited(lead.company) ? "yes" : "check";
    call.push(lead);
    if (lead.line === "mobile" && lead.limited === "yes") sms.push(lead);
  }
}
call.sort((a, b) => (a.line === b.line ? Number(b.reviews || 0) - Number(a.reviews || 0) : a.line === "mobile" ? -1 : 1));

await mkdir(outDir, { recursive: true });
const cols = ["company", "phone", "line", "limited", "category", "town", "website", "rating", "reviews", "address", "maps_url"];
await writeCsv(path.join(outDir, "sms.csv"), cols, sms);
await writeCsv(path.join(outDir, "call.csv"), cols, call);
await writeCsv(path.join(outDir, "skipped.csv"), [...cols, "reason"], skipped);
console.log(`Leads written to ${outDir}
  sms.csv      ${sms.length}  Ltd + mobile: import into GoHighLevel for texting
  call.csv     ${call.length}  screen against TPS + CTPS before dialling (${call.filter((l) => l.line === "mobile").length} mobiles first)
  skipped.csv  ${skipped.length}
"limited: check" means the name doesn't say Ltd: look it up on Companies House before texting them.`);
