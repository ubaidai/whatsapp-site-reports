// Files a week of made-up approved diaries for Northgate, so the Company Brain has history to answer from in demos.
// npm run seed:demo        adds them (data only: .json + register + timesheet rows, no PDFs)
// npm run seed:demo -- --remove   takes them out again
// Seeded report ids end in DExx, so they never clash with real ones.
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { config } from "./config.js";

if (!config.isDemo) {
  console.error("seed:demo only fills the Northgate demo, never a client folder.");
  process.exit(1);
}

const L = (item, count, company = null, hours = null) => ({ item, count, company, hours });
const P = (item, count = 1) => ({ item, count });
const day = (o) => ({ weather: null, site_hours: "07:30–16:30", plant: [], deliveries: [], delays: [], incidents: [], near_misses: [], visitors: [], next_day_plan: [], ...o });

const diaries = [
  day({ id: "SR-20261102-DE01", job_number: "NG-2411", report_date: "2026-11-02", submittedBy: "Dave Morris", weather: "Dry, cold start",
    labour: [L("Groundworkers", 5, null, 9), L("Banksman", 1, null, 9)], plant: [P("13t 360 excavator"), P("9t dumper")],
    work_completed: ["Foul drainage laid to plots 3 and 4, 100mm uPVC.", "Air test passed on plot 3 run."],
    deliveries: ["Pipeline Supplies delivered 40 lengths of 100mm uPVC pipe."], next_day_plan: ["Storm drainage plot 4."] }),
  day({ id: "SR-20261103-DE02", job_number: "NG-2420", report_date: "2026-11-03", submittedBy: "Kev Shah", weather: "Heavy rain from 11am", site_hours: "07:30–12:00 (rained off)",
    labour: [L("Groundworkers", 4, null, 4.5), L("Bricklayers", 3, "Apex", 4)], plant: [P("13t 360 excavator")],
    work_completed: ["Strip footings dug for plots 1 and 2."], delays: ["Rained off at 12:00; footings flooded on plot 2."],
    near_misses: ["Dumper tipped too close to the edge of the plot 2 footing; edge started to give way. Stop block now fitted."],
    next_day_plan: ["Pump out plot 2 footings and ask Building Control to inspect."] }),
  day({ id: "SR-20261104-DE03", job_number: "NG-2417", report_date: "2026-11-04", submittedBy: "Kev Shah", weather: "Overcast, dry",
    labour: [L("Groundworkers", 4, null, 8), L("Kerb layers", 2, "Cutline Kerbs & Paving", 8)], plant: [P("3t mini digger"), P("Roller")],
    work_completed: ["Type 1 sub-base laid and rolled to bays 1-12.", "45m of HB2 kerbs laid on the north side."],
    delays: ["Work stopped 13:10–13:50 at the Network Rail controller's request."], visitors: ["Owen Hughes (Mercia Rail Partners) site walk at 10:00."] }),
  day({ id: "SR-20261105-DE04", job_number: "NG-2411", report_date: "2026-11-05", submittedBy: "Dave Morris", weather: "Dry and bright",
    labour: [L("Groundworkers", 6, null, 9), L("Banksman", 1, null, 9)], plant: [P("13t 360 excavator"), P("9t dumper"), P("Plate compactor")],
    work_completed: ["Storm drainage to plot 4 and 5 complete.", "Backfilled plot 3 after air test."],
    near_misses: ["Member of the public walked behind the reversing dumper on the Elm Road footpath; banksman stopped it in time."],
    visitors: ["Ruth Collins (Halden Homes) at 14:00 to check drainage progress."] }),
  day({ id: "SR-20261106-DE05", job_number: "NG-2420", report_date: "2026-11-06", submittedBy: "Kev Shah", weather: "Dry",
    labour: [L("Groundworkers", 4, null, 9), L("Bricklayers", 3, "Apex", 8), L("Electricians", 2, "Volt Electrical", 6)], plant: [P("13t 360 excavator"), P("6t dumper")],
    work_completed: ["Building Control passed plot 2 footings at 09:30.", "Concrete poured to plots 1 and 2 footings, 14m³ C25/30.", "Volt laid ducting to plots 1-3."],
    deliveries: ["Central Readymix, 14m³ C25/30."], visitors: ["Building Control inspector (Tamworth BC) at 09:30."] }),
  day({ id: "SR-20261106-DE06", job_number: "NG-2411", report_date: "2026-11-06", submittedBy: "Dave Morris", weather: "Dry",
    labour: [L("Groundworkers", 6, null, 9)], plant: [P("13t 360 excavator"), P("9t dumper")],
    work_completed: ["Drainage plots 1-6 finished, all runs air tested.", "Type 1 sub-base started on plot 1."],
    incidents: ["Operative (Liam) cut his left hand on a pipe offcut; first aid on site, back to work. Reported to Priya Kaur."] }),
  day({ id: "SR-20261109-DE07", job_number: "NG-2411", report_date: "2026-11-09", submittedBy: "Dave Morris", weather: "Light drizzle",
    labour: [L("Groundworkers", 5, null, 9), L("Steel fixers", 2, null, 8)], plant: [P("13t 360 excavator"), P("Plate compactor")],
    work_completed: ["Sub-base, sand blinding, DPM and PIR insulation laid on plots 1 and 2.", "A393 mesh fixed on plot 1."],
    deliveries: ["Meadow Builders Merchants: 30 sheets of 100mm PIR and 2 rolls of 1200g DPM."],
    next_day_plan: ["Building Control mesh inspection plot 1 at 08:30, then pour."] }),
  day({ id: "SR-20261109-DE08", job_number: "NG-2420", report_date: "2026-11-09", submittedBy: "Kev Shah", weather: "Drizzle",
    labour: [L("Groundworkers", 3, null, 9), L("Bricklayers", 4, "Apex", 8)], plant: [P("6t dumper")],
    work_completed: ["Apex started substructure brickwork on plots 1 and 2."],
    delays: ["Beam and block delivery for plot 1 not arrived; chased Meadow Builders Merchants, now due Wednesday."],
    near_misses: ["Dumper driven under the 11kV line outside the goal posts. Driver re-briefed."] }),
];

const reg = path.join(config.paths.out, "register.csv");
const ts = path.join(config.paths.out, "timesheets.csv");
const isSeed = (l) => /-DE\d\d"/.test(l);
const strip = async (file) => existsSync(file) && writeFile(file, (await readFile(file, "utf8")).split("\n").filter((l) => !isSeed(l)).join("\n"));
const q = (v) => `"${String(v).replaceAll('"', '""')}"`;

// Always start clean so running it twice doesn't double the rows.
await strip(reg);
await strip(ts);
for (const d of diaries) await rm(path.join(config.paths.out, "Jobs", d.job_number, "Site Diaries", `${d.report_date}_${d.id}.json`), { force: true });

if (process.argv.includes("--remove")) {
  console.log(`Removed ${diaries.length} demo diaries.`);
  process.exit(0);
}

await mkdir(config.paths.out, { recursive: true });
if (!existsSync(reg)) await writeFile(reg, "report_id,job_number,report_date,submitted_by,approved_at,incidents,near_misses,file\n");
if (!existsSync(ts)) await writeFile(ts, "date,job_number,report_id,trade,company,workers,hours_each,total_hours,submitted_by\n");
let regRows = "";
let tsRows = "";
for (const d of diaries) {
  const record = { amends: null, approvedAt: `${d.report_date.split("-").reverse().join("/")}, 17:05`, site_spoken: "", missing_fields: [], ...d };
  const dir = path.join(config.paths.out, "Jobs", d.job_number, "Site Diaries");
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, `${d.report_date}_${d.id}.json`), JSON.stringify(record, null, 1));
  regRows += [d.id, d.job_number, d.report_date, d.submittedBy, record.approvedAt, d.incidents.length, d.near_misses.length, "(demo data, no PDF)"].map(q).join(",") + "\n";
  for (const l of d.labour)
    tsRows += [d.report_date, d.job_number, d.id, l.item, l.company ?? "Own staff", l.count, l.hours ?? "", l.hours != null ? l.count * l.hours : "", d.submittedBy].map(q).join(",") + "\n";
}
const append = async (file, rows) => {
  const text = await readFile(file, "utf8");
  await writeFile(file, (text.endsWith("\n") || !text ? text : text + "\n") + rows);
};
await append(reg, regRows);
await append(ts, tsRows);
console.log(`Filed ${diaries.length} demo diaries (2–9 Nov 2026) for the Company Brain.`);
