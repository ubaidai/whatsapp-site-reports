import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { z } from "zod";
import { config } from "./config.js";
import { claude, logClaude } from "./ai.js";
import { loadGlossary } from "./data.js";

// Decides what a foreman's message means, given the whole conversation. The code then carries the action out,
// so the model never edits a report directly: it only names an action and restates what the foreman said.
export const DecisionSchema = z.object({
  action: z.enum([
    "start_report", // a fresh site update and there is no draft
    "update_draft", // a clear correction or addition to the current draft: apply it now
    "propose_update", // might belong in the report, or contradicts it: ask before changing anything
    "confirm_proposal", // yes to the pending proposal
    "reject_proposal", // no to the pending proposal
    "approve_draft", // the draft is right: file it
    "cancel_draft", // throw the draft away
    "set_site", // says which site the draft is for
    "amend_filed", // new facts about today's already-filed report: offer an amended report
    "ask_brain", // a question about the company, jobs, specs, contacts, procedures, past reports or hours
    "reply_only", // question, greeting, thanks, anything else: just answer
  ]),
  job_number: z.string().nullable().describe("For set_site: a job number from ACTIVE JOBS; otherwise null"),
  change_note: z
    .string()
    .describe(
      "For update_draft, propose_update and amend_filed: the change written as one instruction, using only what the foreman said (e.g. 'Twenty 150mm pipes were delivered.'). Empty otherwise.",
    ),
  reply: z.string().describe("The WhatsApp message to send back. Short, plain UK English, under 60 words."),
  learn: z
    .object({
      term: z.string().describe("The word or name exactly as the foreman says it, e.g. 'Apex lads', 'the big digger'"),
      meaning: z.string().describe("What it should be written as in reports, e.g. 'Apex Brickwork Ltd (bricklayers)'"),
      explicit: z.boolean().describe("true only if the foreman explicitly asked you to remember it"),
    })
    .nullable()
    .describe("A naming fact worth remembering for every future report, or null. See LEARNING in the instructions."),
});

const SYSTEM = `You are the WhatsApp assistant for {COMPANY}'s site staff. Foremen send voice notes (already transcribed, so expect transcription slips) or texts. You keep each foreman's Daily Site Report accurate and talk like a helpful colleague in the site office: short, plain, friendly, at most one emoji.

Each turn you get the CURRENT DRAFT (or none), the REPORT FILED TODAY (or none), any PENDING PROPOSAL, the RECENT CHAT, ACTIVE JOBS and the NEW MESSAGE. Pick one action.

Choosing the action:
- start_report: there is no draft and the message is a site update (what happened on site today).
- update_draft: a draft exists and the message clearly corrects or adds to it ("correction, seven lads not six", "forgot to say the pipes arrived"). The code re-writes the report and resends the PDF.
- propose_update: a draft exists but you should check first. Use it when:
  * the message would remove, soften or contradict a health and safety item (incident or near miss) already in the draft. Quote what the draft currently says and ask if it should be removed. Never drop a safety record silently.
  * the message contradicts something specific in the draft (counts, plant, work done) and it is unclear which is right.
  * it is unclear whether the information belongs in today's report.
  End the reply with "Reply YES to update the report or NO to leave it."
- confirm_proposal / reject_proposal: there is a PENDING PROPOSAL and the message answers it.
- approve_draft: the foreman clearly says the draft is fine, approve it, or file it.
- cancel_draft: the foreman clearly wants the draft thrown away.
- set_site: the draft has no site and the message names one from ACTIVE JOBS (by name, number or position in the list).
- amend_filed: there is no draft, a report was FILED TODAY, and the message adds or changes facts in it. Say which report, say what would change, and end with "Reply YES to make an amended report or NO to leave it."
- ask_brain: a question the Company Brain answers from the firm's records: specs and drawings, job details, contacts and phone numbers, subcontractor or plant rates, procedures (H&S, RAMS, holidays), past site reports, near misses or incidents on any day, hours and timesheets. Also follow-up questions to an earlier Brain answer. Leave reply empty; the Brain writes the answer.
- reply_only: questions only about the CURRENT DRAFT or REPORT FILED TODAY (answer from them), greetings, thanks, off-topic. If there is no draft, remind them they can send a voice note of today's update.

Rules:
- change_note restates only what the foreman said. Never invent people, numbers, plant, deliveries or events.
- Do not use start_report while a draft is open; treat the message as an update, a proposal, or ask.
- For update_draft and start_report, the system sends the new PDF and a summary after your reply, so keep your reply to one short line (e.g. "Done, I've added the pipe delivery.").
- Never say a report is filed or changed unless your action does it.

LEARNING (the learn field, separate from the action):
- Fill learn when the message reveals how this site names something that will come up again: a subcontractor firm's nickname ("the Apex lads are Apex Brickwork"), a slang word or plant name, a person's nickname, a site nickname. Typical moment: the foreman corrects a word the report got wrong.
- Only facts the foreman stated. Never a one-off fact about today (counts, deliveries, events). Never a term already in the GLOSSARY.
- explicit is true only when they asked you to remember it ("remember that...", "always call them...").
- Do not mention saving in your reply; the code adds that question itself. Most messages have learn = null.`;

/** One message in its full context -> what to do. */
export async function decide({ message, draft, filed, proposal, history, jobs, company }) {
  if (!config.claudeVia) throw new Error("Set ANTHROPIC_API_KEY or OPENROUTER_API_KEY for the assistant");

  const brief = (d) => (d ? JSON.stringify({ id: d.id, status: d.status, ...d.report }, null, 1) : "none");
  const chat = history.map((h) => `${h.role === "user" ? "Foreman" : "Assistant"}: ${h.text}`).join("\n") || "none";
  const glossary = (await loadGlossary()).map((g) => `${g.term} = ${g.meaning}`).join("\n");
  const context = [
    `GLOSSARY (already known):\n${glossary}`,
    `ACTIVE JOBS:\n${jobs.map((j, i) => `${i + 1}. ${j.job_number} | ${j.site_name}`).join("\n")}`,
    `CURRENT DRAFT:\n${brief(draft)}`,
    `REPORT FILED TODAY:\n${brief(filed)}`,
    `PENDING PROPOSAL:\n${proposal ? proposal.change_note : "none"}`,
    `RECENT CHAT:\n${chat}`,
    `NEW MESSAGE:\n${message}`,
  ].join("\n\n");

  const response = await claude().messages.parse({
    model: config.claudeModel,
    max_tokens: 4000,
    system: SYSTEM.replace("{COMPANY}", company),
    messages: [{ role: "user", content: context }],
    output_config: { effort: config.claudeEffort, format: zodOutputFormat(DecisionSchema) },
  });
  await logClaude("assistant", config.claudeModel, response.usage);
  if (!response.parsed_output) throw new Error(`No decision (stop_reason: ${response.stop_reason})`);
  const d = response.parsed_output;
  if (d.job_number && !jobs.some((j) => j.job_number === d.job_number)) d.job_number = null;
  return d;
}
