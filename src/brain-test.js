// Real-API test of the Company Brain through the WhatsApp conversation: seeds a demo week, asks the kinds of
// questions a foreman and the office would, checks the answers, then removes the demo week.
// npm run test:brain (needs OPENROUTER_API_KEY or ANTHROPIC_API_KEY)
import { execFileSync } from "node:child_process";
import { handleMessage } from "./conversation.js";
import { loadPending, savePending } from "./pipeline.js";

const sender = "whatsapp:+447700900888";
const seed = (...args) => execFileSync(process.execPath, ["src/seed-demo.js", ...args], { stdio: "inherit" });
let failed = 0;

async function ask(text, check) {
  const t0 = Date.now();
  const replies = await handleMessage({ sender, transcript: text });
  const reply = replies.map((r) => r.text).join("\n");
  console.log(`\n> ${text}   (${((Date.now() - t0) / 1000).toFixed(1)}s)\n  < ${reply.replaceAll("\n", "\n    ")}`);
  const [name, ok] = check(reply);
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${name}`);
  if (!ok) failed++;
}

const reset = async () => {
  const p = await loadPending();
  delete p[sender];
  await savePending(p);
};

seed();
await reset();
try {
  await ask("What's the slab spec on Elm Road?", (r) => ["spec comes from the job pack, with its source", /A393/.test(r) && /150\s?mm/.test(r) && /📎/.test(r)]);
  await ask("What's the number for the Apex lads?", (r) => ["subcontractor contact found", /07700 ?900 ?211/.test(r)]);
  await ask("How many hours have Cutline done in total?", (r) => ["hours are added up from timesheets", /\b16\b/.test(r)]);
  await ask("and who's their contact?", (r) => ["follow-up understood from the chat", /Dean Wood/.test(r)]);
  await ask("Any near misses at Brookfield?", (r) => ["near misses found in the diaries", /dumper/i.test(r) && /11kV|line|edge|tip/i.test(r)]);
  await ask("What do I do if someone gets hurt on site?", (r) => ["procedure from the handbook", /Priya/.test(r) && /999|first aid/i.test(r)]);
  await ask("What's the wifi password for the Elm Road cabin?", (r) => ["unknown answer is not made up", /not|n't|no /i.test(r) && !/password is/i.test(r)]);
} finally {
  await reset();
  seed("--remove");
}
console.log(failed ? `\n${failed} check(s) failed` : "\nAll Brain checks passed");
process.exit(failed ? 1 : 0);
