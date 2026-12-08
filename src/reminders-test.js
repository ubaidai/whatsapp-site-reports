// Test of the 6pm diary reminder, NO WORK replies and the Friday summary. A mock Meta Graph API and a mock
// Microsoft 365 stand in for WhatsApp and email, so nothing real is sent. Uses the demo week (seeded here).
// npm run test:reminders  (Claude is called once, for the weekly highlights)
import { createServer } from "node:http";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";

const MOCK = 3395;
const sentWA = [];
const mails = [];
const mock = createServer(async (req, res) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const body = Buffer.concat(chunks).toString();
  if (req.url.endsWith("/PNID/messages")) {
    sentWA.push(JSON.parse(body));
    return res.end(JSON.stringify({ messages: [{ id: "wamid.x" }] }));
  }
  if (req.url === "/ms/T/oauth2/v2.0/token") return res.end(JSON.stringify({ access_token: "ms", expires_in: 3600 }));
  if (req.url.includes("/sendMail")) {
    mails.push(JSON.parse(body));
    return res.writeHead(202).end();
  }
  res.writeHead(404).end();
}).listen(MOCK);

Object.assign(process.env, {
  EXTRACTOR: "fixture", PUBLIC_BASE_URL: "",
  META_ACCESS_TOKEN: "test-token", META_PHONE_NUMBER_ID: "PNID", META_GRAPH_BASE: `http://localhost:${MOCK}`,
  TWILIO_ACCOUNT_SID: "", FILING: "none", EMAIL: "graph", OFFICE_EMAIL: "",
  MS_TENANT_ID: "T", MS_CLIENT_ID: "c", MS_CLIENT_SECRET: "s", MS_LOGIN_BASE: `http://localhost:${MOCK}/ms`, MS_GRAPH_BASE: `http://localhost:${MOCK}/graph`,
  EMAIL_FROM: "reports@northgate.example", WEEKLY_EMAIL: "mark@northgate.example",
  WEEKLY_WHATSAPP: "+447700900456", REMINDER_TEMPLATE: "diary_reminder", WEEKLY_TEMPLATE: "weekly_summary",
});
const { config } = await import("./config.js");
const { diaryStatus, runReminders, localNow, isWorkingDay, parseDays } = await import("./reminders.js");
const { buildWeekly, sendWeekly } = await import("./weekly.js");
const { handleMessage } = await import("./conversation.js");
const { takeChatOutbox } = await import("./notify.js");
const { loadPending, savePending, isoDate } = await import("./pipeline.js");

let failed = 0;
const check = (name, ok, detail = "") => (console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : `  (${detail})`}`), ok || failed++);
const out = config.paths.out;
const files = ["reminders.json", "no-work.json", "pending.json"].map((f) => path.join(out, f));
const before = await Promise.all(files.map(async (f) => (existsSync(f) ? readFile(f, "utf8") : null)));
const clearState = async () => {
  await rm(files[0], { force: true });
  await rm(files[1], { force: true });
};
const seed = (...a) => execFileSync(process.execPath, ["src/seed-demo.js", ...a], { stdio: "ignore" });
// Dave's demo number is in Ofcom's fiction range, which notify() never sends to. For this test he gets a
// stand-in number outside that range; the mock Graph API still catches everything.
const DAVE = "whatsapp:+447700901123";
const teamFile = config.paths.team;
const teamBefore = await readFile(teamFile, "utf8");
await writeFile(teamFile, teamBefore.replace("whatsapp:+447700900123,", `${DAVE},`));
const KEV = config.chatSender;
const today = isoDate();

seed();
await clearState();
try {
  // ---- who is missing ----
  const wed = await diaryStatus("2026-11-04");
  const by = Object.fromEntries(wed.map((s) => [s.job, s]));
  check("Station Yard filed on Wed 4 Nov; Elm Road and Brookfield missing", by["NG-2417"].filed.length === 1 && !by["NG-2411"].filed.length && !by["NG-2420"].filed.length);
  check("the site manager from the job list is the one to chase", by["NG-2411"].responsible[0]?.phone === DAVE && by["NG-2420"].responsible[0]?.phone === DAVE);

  // ---- reminder outside the 24h window: template ----
  let r = await runReminders({ date: "2026-11-04" });
  const t = sentWA.at(-1);
  check("one reminder per person, covering all their sites", r.sent.length === 1 && r.sent[0].phone === DAVE && sentWA.length === 1);
  check("outside 24h it uses the approved template with name and sites", t?.type === "template" && t.template.name === "diary_reminder" && t.template.components[0].parameters.map((p) => p.text).join("|") === "Dave|Elm Road and Brookfield Plots", JSON.stringify(t?.template));
  r = await runReminders({ date: "2026-11-04" });
  check("nobody is chased twice in a day", r.sent.length === 0 && sentWA.length === 1);
  r = await runReminders({ date: "2026-11-04", force: true });
  check("'send now' from the dashboard can send again", r.sent.length === 1 && sentWA.length === 2);

  // ---- no template and outside the window: an honest failure ----
  await clearState();
  config.reminders.template = undefined;
  r = await runReminders({ date: "2026-11-04" });
  check("without a template, a stale contact is reported as not sent (WhatsApp would drop it)", r.sent[0]?.ok === false && /24h/.test(r.sent[0].error) && sentWA.length === 2);
  check("the dashboard status shows the failed reminder", (await diaryStatus("2026-11-04")).find((s) => s.job === "NG-2411").reminded[0]?.ok === false);

  // ---- inside the window: plain text ----
  await clearState();
  const p = await loadPending();
  p[DAVE] = { ...(p[DAVE] ?? {}), history: p[DAVE]?.history ?? [], lastInboundAt: Date.now() - 3600_000 };
  await savePending(p);
  r = await runReminders({ date: "2026-11-04" });
  const txt = sentWA.at(-1);
  check("inside 24h it sends a normal message that explains NO WORK", txt?.type === "text" && /Elm Road and Brookfield Plots/.test(txt.text.body) && /NO WORK/.test(txt.text.body));
  config.reminders.template = "diary_reminder";

  // ---- the demo chat page's foreman gets it on the page ----
  await clearState();
  takeChatOutbox(KEV);
  r = await runReminders({ date: "2026-11-09" });
  const page = takeChatOutbox(KEV);
  check("on Mon 9 Nov only Station Yard is missing, so only Kev is chased", r.sent.length === 1 && r.sent[0].phone === KEV);
  check("the reminder appears on the demo chat page", page.length === 1 && /Station Yard/.test(page[0].text));

  // ---- NO WORK replies (today) ----
  await clearState();
  const mine = (await diaryStatus(today)).filter((s) => s.responsible.some((x) => x.phone === DAVE) && !s.filed.length);
  let reply = (await handleMessage({ sender: DAVE, transcript: "NO WORK" }))[0].text;
  let st = await diaryStatus(today);
  check("NO WORK marks all of the foreman's missing sites as closed today", mine.length > 0 && mine.every((m) => st.find((s) => s.job === m.job).noWork?.by === "Dave Morris") && /Noted/.test(reply), reply);
  r = await runReminders({ date: today });
  check("closed sites are not chased", !r.sent.some((x) => x.phone === DAVE));
  await clearState();
  reply = (await handleMessage({ sender: KEV, transcript: "no work at elm road today" }))[0].text;
  st = await diaryStatus(today);
  check("NO WORK naming a site marks just that site", st.find((s) => s.job === "NG-2411").noWork?.by === "Kev Shah" && !st.find((s) => s.job === "NG-2420").noWork, reply);
  await clearState();
  const long = await handleMessage({ sender: KEV, transcript: "No work on plot 4 today because of the rain, but we finished the drainage on plot 5 and the slab is booked." });
  check("a real update starting 'no work…' still becomes a report", /is ready/.test(long[0].text) && !(await diaryStatus(today)).some((s) => s.noWork));
  const pk = await loadPending();
  if (pk[KEV]?.draft) await rm(pk[KEV].draft.pdfPath, { force: true });
  delete pk[KEV]?.draft;
  await savePending(pk);

  // ---- fiction-range numbers are never sent for real ----
  await writeFile(teamFile, teamBefore);
  await clearState();
  const n = sentWA.length;
  r = await runReminders({ date: "2026-11-04" });
  check("demo numbers (+44 7700 900xxx) are logged, never sent through WhatsApp", r.sent[0]?.via === "demo (not sent)" && sentWA.length === n);
  await writeFile(teamFile, teamBefore.replace("whatsapp:+447700900123,", `${DAVE},`));

  // ---- schedule rules ----
  check("time is read in UK time, as HH:MM", /^\d\d:\d\d$/.test(localNow().time) && localNow().weekday >= 1);
  check("weekends are not working days; '1-5' means Mon–Fri", !isWorkingDay("2026-11-08") && isWorkingDay("2026-11-09") && [...parseDays("1-3,6")].join() === "1,2,3,6");
  config.reminders.skipDates = ["2026-12-25"];
  check("bank holidays in REMINDER_SKIP_DATES are skipped", !isWorkingDay("2026-12-25"));

  // ---- weekly summary for 2–6 Nov ----
  const w = await buildWeekly({ to: "2026-11-06" });
  const sy = w.week.sites.find((s) => s.job === "NG-2417");
  check("weekly counts each site's filed and missed days", w.week.days.length === 5 && sy.daysFiled === 1 && sy.missed.length === 4, JSON.stringify(sy));
  check("weekly lists the incident and every near miss", w.week.safety.some((s) => s.kind === "Incident" && /hand/.test(s.text)) && w.week.totals.nearMisses >= 2);
  check("labour hours by company add up (Cutline 16h)", w.week.byCompany.find((c) => c.company === "Cutline Kerbs & Paving")?.hours === 16);
  check("subject flags H&S and gives the headline numbers", /^⚠ Week summary Mon, 2 Nov – Fri, 6 Nov: \d+ diaries/.test(w.subject) || /^⚠ Week summary Mon 2 Nov – Fri 6 Nov: \d+ diaries/.test(w.subject), w.subject);
  check("Claude writes up to three highlights from the data", w.highlights.length >= 1 && w.highlights.length <= 3 && w.highlights.every((h) => h.length < 300), JSON.stringify(w.highlights));
  console.log(`      highlights: ${w.highlights.map((h) => `\n        - ${h}`).join("")}`);
  check("the WhatsApp version is short", w.whatsapp.split("\n").length <= 7 && w.whatsapp.length < 900);

  // ---- sending it ----
  await clearState();
  takeChatOutbox(KEV);
  const sent = await sendWeekly({ to: "2026-11-06" });
  const mail = mails.at(-1)?.message;
  check("weekly goes by email to the owner", sent.sent.find((x) => x.via === "email")?.ok && mail?.toRecipients[0].emailAddress.address === "mark@northgate.example" && /Diaries by site/.test(mail.body.content));
  check("and by WhatsApp to the numbers listed", takeChatOutbox(KEV).some((m) => /📊 Week/.test(m.text)));
  check("only once a week unless sent again from the dashboard", (await sendWeekly({ to: "2026-11-06" })).skipped === true);
} finally {
  mock.close();
  await writeFile(teamFile, teamBefore);
  for (const [i, f] of files.entries()) before[i] === null ? await rm(f, { force: true }) : await writeFile(f, before[i]);
  seed("--remove");
  seed();
}
console.log(failed ? `\n${failed} check(s) failed` : "\nAll reminder and weekly summary checks passed");
process.exit(failed ? 1 : 0);
