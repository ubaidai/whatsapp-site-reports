import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { readFile } from "node:fs/promises";
import { SiteReportSchema } from "./schema.js";
import { config } from "./config.js";
import { claude, logClaude } from "./ai.js";
import { loadGlossary } from "./data.js";

const SYSTEM = `You turn a construction foreman's spoken site update into a Daily Site Report.

Rules:
- Use only what the speaker said. Never invent people, numbers, plant, deliveries or events.
- If something was not said, use null or an empty list and add the field to missing_fields.
- Keep health and safety wording close to the speaker's own words; do not soften or embellish it.
- Tidy grammar and filler ("erm", "like") in other fields, and write each list item as a short sentence.
- Labour items are trades in plain form ("Groundworkers", "Banksman"). Translate site slang with the TRADE GLOSSARY ("sparkies" -> "Electricians"; "lads" with no trade -> "Operatives"), in every field, into clear report wording ("chippies lagging on first fix" -> "Carpenters behind on first-fix installation").
- Keep subcontractor firms separate: "3 brickies from Apex and 2 of ours" is two labour rows. Fill company and hours only when the speaker says them.
- The TRADE GLOSSARY is a guide, not a source of facts: use it to translate words the speaker said, never to add anything.
- Pick job_number only from ACTIVE JOBS, and only when the spoken site name clearly matches one job.
- If the speaker says "no accidents" or "no incidents", return empty incidents and do not mark health_and_safety missing.
- Lines starting "CORRECTION:" come from the foreman after reviewing a draft; they override earlier details.`;


/**
 * transcript -> structured report via Claude structured outputs.
 * Set EXTRACTOR=fixture to skip the API and return fixtures/sample-report.json (for offline demos).
 */
export async function extractReport(transcript, { jobs, messageDate }) {
  if (config.extractor === "fixture") {
    return SiteReportSchema.parse(JSON.parse(await readFile(config.paths.fixtureReport, "utf8")));
  }
  if (!config.claudeVia) throw new Error("Set ANTHROPIC_API_KEY or OPENROUTER_API_KEY to extract reports");

  const jobList = jobs.map((j) => `${j.job_number} | ${j.site_name} | ${j.address}`).join("\n");
  const glossary = (await loadGlossary()).map((g) => `${g.term} = ${g.meaning}`).join("\n");
  const response = await claude().messages.parse({
    model: config.claudeModel,
    max_tokens: 16000,
    system: SYSTEM,
    messages: [
      {
        role: "user",
        content: `MESSAGE DATE: ${messageDate}\n\nACTIVE JOBS:\n${jobList}\n\nTRADE GLOSSARY:\n${glossary}\n\nTRANSCRIPT:\n${transcript}`,
      },
    ],
    output_config: { effort: config.claudeEffort, format: zodOutputFormat(SiteReportSchema) },
  });

  await logClaude("extract", config.claudeModel, response.usage);
  if (response.stop_reason === "refusal") throw new Error("Claude declined to process this transcript");
  if (!response.parsed_output) throw new Error(`No structured output (stop_reason: ${response.stop_reason})`);

  const report = response.parsed_output;
  // Never trust a job number that is not in the list.
  if (report.job_number && !jobs.some((j) => j.job_number === report.job_number)) report.job_number = null;
  return report;
}
