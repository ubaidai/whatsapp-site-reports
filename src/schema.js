import { z } from "zod";

// Every field is required so structured outputs always returns the full shape.
// "Not mentioned" is expressed as null or an empty list, never a guess.
const Count = z.object({
  item: z.string().describe("Trade or plant item as spoken, e.g. 'groundworkers', '13t excavator'"),
  count: z
    .number()
    .int()
    .nullable()
    .describe("Number stated; 1 when the speaker says 'the' or 'a' (e.g. 'the banksman'); null only when the quantity is unclear"),
});

// Labour also feeds timesheets, so it carries the subcontractor firm and hours when the foreman says them.
const Labour = z.object({
  item: z.string().describe("Trade in plain report wording, e.g. 'Bricklayers', 'Electricians', 'Operatives'"),
  count: Count.shape.count,
  company: z
    .string()
    .nullable()
    .describe("Subcontractor firm if named ('3 brickies from Apex' -> 'Apex'); null for own staff or when not said"),
  hours: z.number().nullable().describe("Hours each person worked, only if stated or clear from times ('8 till 4' -> 8); else null"),
});

export const SiteReportSchema = z.object({
  job_number: z
    .string()
    .nullable()
    .describe("Job number from the ACTIVE JOBS list that the spoken site name clearly refers to; null if unclear"),
  site_spoken: z.string().describe("The site name exactly as the speaker said it, or '' if none"),
  report_date: z
    .string()
    .nullable()
    .describe("YYYY-MM-DD. Resolve relative days ('today', 'Tuesday') against MESSAGE DATE; null if not inferable"),
  weather: z.string().nullable(),
  site_hours: z
    .string()
    .nullable()
    .describe("Working hours on site if stated, e.g. '07:30–16:00' or '08:00–14:00 (rained off at 2pm)'; else null"),
  labour: z.array(Labour),
  plant: z.array(Count),
  work_completed: z.array(z.string()),
  deliveries: z.array(z.string()),
  delays: z.array(z.string()),
  incidents: z.array(z.string()).describe("Accidents or injuries, in the speaker's own wording"),
  near_misses: z.array(z.string()).describe("Near misses, in the speaker's own wording"),
  visitors: z.array(z.string()),
  next_day_plan: z.array(z.string()),
  missing_fields: z
    .array(z.enum(["site", "date", "weather", "labour", "plant", "work_completed", "health_and_safety"]))
    .describe("Required report fields the speaker did not cover"),
});
