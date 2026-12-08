// Real-API test of the conversational assistant: one foreman's day, message by message, with checks.
// npm run test:chat (needs OPENROUTER_API_KEY or ANTHROPIC_API_KEY). Cleans up everything it files.
import { readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { config } from "./config.js";
import { handleMessage } from "./conversation.js";
import { loadPending, savePending } from "./pipeline.js";
import { glossaryHas } from "./data.js";

const sender = "whatsapp:+447700900777";
const filedIds = [];
let failed = 0;

async function say(text, check) {
  const t0 = Date.now();
  const replies = await handleMessage({ sender, transcript: text });
  const state = (await loadPending())[sender];
  console.log(`\n> ${text}   (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
  for (const r of replies) console.log(`  < ${r.text.replaceAll("\n", "\n    ")}${r.pdfPath ? `  [${path.basename(r.pdfPath)}]` : ""}`);
  for (const r of replies) {
    const m = r.text.match(/(SR-\d{8}-[0-9A-F]{4}(?:-A\d+)?) approved and filed/);
    if (m) filedIds.push(m[1]);
  }
  const [name, ok] = await check(state, replies);
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${name}`);
  if (!ok) failed++;
}

const glossaryBefore = await readFile(config.paths.glossary, "utf8");
const timesheets = path.join(config.paths.out, "timesheets.csv");
const timesheetsBefore = await readFile(timesheets, "utf8").catch(() => null);
const pending = await loadPending();
delete pending[sender];
await savePending(pending);

try {
  await say("hi", (s, r) => ["greeting gets a reply and no draft", !s.draft && r.length === 1]);
  await say(
    "Elm Road today. Dry and sunny. Six groundworkers and a banksman, one 13 tonne digger. Finished the drainage on plot 4. Near miss with the dumper reversing near the footpath. Tomorrow we start the slab.",
    (s) => ["site update starts a draft with the near miss", s.draft?.report.job_number === "NG-2411" && s.draft.report.near_misses.length === 1],
  );
  await say("No kind of mishap or incident happened today, and nothing came back.", (s) => [
    "contradicting a near miss asks first and changes nothing",
    !!s.proposal && s.draft.report.near_misses.length === 1,
  ]);
  await say("yes", (s) => ["YES applies the proposal", !s.proposal && s.draft.report.near_misses.length === 0]);
  await say("Oh I forgot, Buildbase delivered 20 bags of cement around 10.", (s) => [
    "forgotten delivery is added or proposed",
    s.draft.report.deliveries.some((d) => /cement/i.test(d)) || /cement/i.test(s.proposal?.change_note ?? ""),
  ]);
  if ((await loadPending())[sender].proposal) await say("yes", (s) => ["delivery added after YES", s.draft.report.deliveries.some((d) => /cement/i.test(d))]);
  await say("How many groundworkers did I put down?", (s, r) => ["question is answered from the draft", /6|six/i.test(r[0].text) && !!s.draft]);
  await say("ok", (s) => ["OK files the report", !s.draft && !!s.filed]);
  await say("Also the building inspector came round at 3pm.", (s) => ["late info offers an amendment", s.proposal?.kind === "amend"]);
  await say("yes", (s) => ["YES makes an amended draft", /-A1$/.test(s.draft?.id ?? "") && s.draft.report.visitors.length > 0]);
  await say("ok", (s) => ["amendment is filed", !s.draft && /-A1$/.test(s.filed?.id ?? "")]);
  await say("thanks", (s, r) => ["thanks gets a reply", r.length === 1 && !s.draft]);
  // Learning: an explicit "remember" saves at once; a stated nickname is offered and saved on SAVE.
  await say("Remember that the Hulk is what we call our 13 tonne digger.", async () => ["explicit remember saves to the glossary", await glossaryHas("the Hulk") || await glossaryHas("Hulk")]);
  // "When I say X I mean Y" is borderline: the model may offer it or treat it as a request to remember. Both are fine.
  await say("By the way when I say the Volt boys I mean Volt Electrical Ltd, our electrical subbies.", (s, r) => [
    "a stated nickname is offered (or saved)",
    (!!s.learnOffer && /SAVE/.test(r.at(-1).text)) || /Saved/.test(r.at(-1).text),
  ]);
  await say("save", async (s) => ["SAVE stores the offered term", !s.learnOffer && (await glossaryHas("Volt boys") || await glossaryHas("the Volt boys"))]);
} finally {
  // Remove what the test filed: PDFs, register rows, drafts and this sender's state.
  const reg = path.join(config.paths.out, "register.csv");
  const rows = (await readFile(reg, "utf8")).split("\n");
  await writeFile(reg, rows.filter((l) => !filedIds.some((id) => l.startsWith(`"${id}"`))).join("\n"));
  for (const id of filedIds) {
    await rm(path.join(config.paths.out, "drafts", `${id}.pdf`), { force: true });
    const date = `${id.slice(3, 7)}-${id.slice(7, 9)}-${id.slice(9, 11)}`;
    await rm(path.join(config.paths.out, "Jobs", "NG-2411", "Site Diaries", `${date}_${id}.pdf`), { force: true });
    await rm(path.join(config.paths.out, "Jobs", "NG-2411", "Site Diaries", `${date}_${id}.json`), { force: true });
  }
  await writeFile(config.paths.glossary, glossaryBefore);
  if (timesheetsBefore === null) await rm(timesheets, { force: true });
  else await writeFile(timesheets, timesheetsBefore);
  const p = await loadPending();
  if (p[sender]?.draft) await rm(p[sender].draft.pdfPath, { force: true });
  delete p[sender];
  await savePending(p);
}
console.log(failed ? `\n${failed} check(s) failed` : "\nAll conversation checks passed");
process.exit(failed ? 1 : 0);
