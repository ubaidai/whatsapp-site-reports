// End-to-end test of the office dashboard: starts its own server, seeds the demo week, and checks login,
// roles, every page's data, exports, editing and the security rules. Asks the Brain one real question.
// npm run test:office
import { spawn, execFileSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { config } from "./config.js";
import { hashPassword, loadUsers, saveUsers } from "./office-auth.js";

const PORT = 3411;
const base = `http://localhost:${PORT}`;
let failed = 0;
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : `  (${detail})`}`);
  if (!ok) failed++;
};
const seed = (...a) => execFileSync(process.execPath, ["src/seed-demo.js", ...a], { stdio: "ignore" });

async function req(path, { method = "GET", body, cookie, type = "application/json" } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: { ...(cookie ? { Cookie: cookie } : {}), ...(body !== undefined ? { "Content-Type": type } : {}) },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
    redirect: "manual",
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, json, text, headers: res.headers };
}
async function login(username, password) {
  const r = await req("/office/api/login", { method: "POST", body: { username, password } });
  return { ...r, cookie: r.headers.get("set-cookie")?.split(";")[0] };
}

// Test users, removed at the end. Passwords are throwaway values generated here.
const pw = { boss: `t-${Math.random().toString(36).slice(2)}`, clerk: `t-${Math.random().toString(36).slice(2)}` };
const usersBefore = await loadUsers();
await saveUsers([
  ...usersBefore,
  { username: "t_boss", name: "Test Admin", role: "admin", ...hashPassword(pw.boss) },
  { username: "t_clerk", name: "Test Office", role: "office", ...hashPassword(pw.clerk) },
]);
const teamBefore = await readFile(config.paths.team, "utf8");
seed();

const server = spawn(process.execPath, ["--env-file-if-exists=.env", "src/server.js"], {
  env: { ...process.env, PORT: String(PORT), PUBLIC_BASE_URL: "" },
  stdio: ["ignore", "pipe", "pipe"],
});
await new Promise((ok, bad) => {
  server.stdout.on("data", (d) => String(d).includes("Listening") && ok());
  server.on("exit", () => bad(new Error("server exited")));
  setTimeout(() => bad(new Error("server did not start")), 15000);
});

try {
  const page = await req("/office");
  check("dashboard page is served with security headers", page.status === 200 && /Site Office/.test(page.text) && page.headers.get("x-frame-options") === "DENY");
  check("API refuses without login", (await req("/office/api/overview")).status === 401);
  check("wrong password is refused", (await login("t_boss", "nope")).status === 401);

  const boss = await login("t_boss", pw.boss);
  check("admin logs in with an HttpOnly, SameSite cookie", boss.status === 200 && /HttpOnly/.test(boss.headers.get("set-cookie")) && /SameSite=Strict/.test(boss.headers.get("set-cookie")));
  const clerk = await login("T_Clerk ", pw.clerk);
  check("username is not case or space sensitive", clerk.status === 200 && clerk.json.role === "office");
  const A = { cookie: boss.cookie };
  const O = { cookie: clerk.cookie };

  const me = await req("/office/api/me", A);
  check("me returns name, role and brand", me.json?.name === "Test Admin" && me.json.role === "admin" && /Northgate/.test(me.json.company));

  const ov = await req("/office/api/overview?from=2026-11-02&to=2026-11-09", A);
  check("overview counts the demo week", ov.json?.totals.reports >= 8 && ov.json.totals.nearMisses >= 4 && ov.json.totals.incidents >= 1, JSON.stringify(ov.json?.totals));
  check("overview lists today's diary status per site", ov.json?.today.length === 3 && ov.json.today.every((j) => Array.isArray(j.filed)));

  const search = await req("/office/api/reports?all=1&q=dumper", O);
  const ids = search.json?.rows.map((r) => r.id) ?? [];
  check("report search finds every dumper report", ["SR-20261103-DE02", "SR-20261105-DE04", "SR-20261109-DE08"].every((id) => ids.includes(id)), ids.join(","));
  const byJob = await req("/office/api/reports?all=1&job=NG-2417", O);
  check("site filter only returns that site", byJob.json?.rows.length > 0 && byJob.json.rows.every((r) => r.job === "NG-2417"));

  const one = await req("/office/api/reports/SR-20261106-DE06", O);
  check("report detail has the incident", one.json?.incidents?.length === 1 && one.json.site === "Elm Road");
  check("unknown report is a 404", (await req("/office/api/reports/SR-NOPE", O)).status === 404);

  const ts = await req(`/office/api/timesheets?from=2026-11-01&to=2026-11-09&company=${encodeURIComponent("Cutline Kerbs & Paving")}`, O);
  check("timesheets filter and total by company", ts.json?.total === 16 && ts.json.rows.length === 1, JSON.stringify(ts.json?.total));
  const apex = await req("/office/api/timesheets?from=2026-11-09&to=2026-11-09&company=Apex", O);
  check("Apex hours on 9 Nov add up to 32", apex.json?.total === 32, String(apex.json?.total));
  const csv = await req("/office/api/timesheets?from=2026-11-01&to=2026-11-09&format=csv", O);
  check("timesheet CSV export downloads", csv.status === 200 && /text\/csv/.test(csv.headers.get("content-type")) && csv.text.startsWith("date,job_number,site") && /attachment/.test(csv.headers.get("content-disposition")));

  const hs = await req("/office/api/safety?from=2026-11-01&to=2026-11-09", O);
  check("H&S page lists incidents and near misses", hs.json?.rows.some((r) => r.kind === "Incident" && r.id === "SR-20261106-DE06") && hs.json.rows.filter((r) => r.kind === "Near miss").length >= 4);

  // Files: only PDFs under Jobs/, only when logged in.
  const reg = (await req("/office/api/reports?all=1", O)).json.rows.find((r) => r.pdf);
  check("filed PDF opens when logged in", reg && (await req(reg.pdf, O)).headers.get("content-type") === "application/pdf");
  check("filed PDF is refused without login", reg && (await req(reg.pdf)).status === 401);
  check("path tricks are refused", (await req("/office/files/..%2F.env", O)).status === 404 && (await req("/office/files/Jobs%2F..%2F..%2Fdata%2Fbrand.json", O)).status === 404);

  // Settings: office can read, only admin can write, and bad data is refused.
  const team = await req("/office/api/settings/team", O);
  check("office can read the team but not edit", team.json?.rows.length >= 2 && team.json.canEdit === false);
  check("office cannot save settings", (await req("/office/api/settings/team", { ...O, method: "PUT", body: { rows: team.json.rows } })).status === 403);
  const bad = await req("/office/api/settings/team", { ...A, method: "PUT", body: { rows: [{ phone: "07700 900", name: "X", role: "Foreman" }] } });
  check("a bad phone number is refused", bad.status === 400 && /\+44/.test(bad.json?.error));
  const rows = [...team.json.rows, { phone: "+44 7700 900999", name: "Test Foreman", role: "Foreman" }];
  const saved = await req("/office/api/settings/team", { ...A, method: "PUT", body: { rows } });
  check("admin adds a foreman; number is stored in WhatsApp format", saved.status === 200 && (await readFile(config.paths.team, "utf8")).includes("whatsapp:+447700900999,Test Foreman"));
  const dup = await req("/office/api/settings/jobs", { ...A, method: "PUT", body: { rows: [{ job_number: "NG-1" }, { job_number: "ng-1" }] } });
  check("duplicate job numbers are refused", dup.status === 400);
  check("a form post from another site is refused", (await req("/office/api/settings/team", { ...A, method: "PUT", body: "rows=x", type: "application/x-www-form-urlencoded" })).status === 415);

  // Brain documents.
  const put = await req("/office/api/docs/test-doc.md", { ...A, method: "PUT", body: { text: "# Test doc\n\nThe yard gate code is 4417." } });
  check("admin saves a new Brain document", put.status === 200 && put.json.docs.some((d) => d.file === "test-doc.md" && d.title === "Test doc"));
  check("office cannot edit documents", (await req("/office/api/docs/test-doc.md", { ...O, method: "PUT", body: { text: "x" } })).status === 403);
  check("document names cannot escape the folder", (await req(`/office/api/docs/${encodeURIComponent("../brand.json")}`, A)).status === 400);
  const brain = await req("/office/api/ask", { ...O, method: "POST", body: { question: "What is the yard gate code?" } });
  check("the Brain uses a document straight after it is saved", /4417/.test(brain.json?.answer ?? "") && brain.json.sources.includes("Test doc"), brain.json?.answer);
  const del = await req("/office/api/docs/test-doc.md", { ...A, method: "DELETE", body: {} });
  check("admin deletes the document", del.status === 200 && !del.json.docs.some((d) => d.file === "test-doc.md"));

  // A password change logs out existing sessions.
  const users = await loadUsers();
  Object.assign(users.find((u) => u.username === "t_clerk"), hashPassword("changed-" + pw.clerk));
  await saveUsers(users);
  check("changing a password logs out old sessions", (await req("/office/api/me", O)).status === 401);
  check("a forged cookie is refused", (await req("/office/api/me", { cookie: boss.cookie.replace(/.$/, (c) => (c === "A" ? "B" : "A")) })).status === 401);
  check("logout clears the cookie", /Max-Age=0/.test((await req("/office/api/logout", { ...A, method: "POST", body: {} })).headers.get("set-cookie")));

  // Last, because it blocks this address for 15 minutes.
  let last;
  for (let i = 0; i < 9; i++) last = await login("t_boss", "wrong");
  check("repeated wrong passwords are slowed down", last.status === 429);
  check("even the right password waits after that", (await login("t_boss", pw.boss)).status === 429);
} finally {
  server.kill();
  await saveUsers(usersBefore);
  await writeFile(config.paths.team, teamBefore);
  seed("--remove");
}
console.log(failed ? `\n${failed} check(s) failed` : "\nAll office dashboard checks passed");
process.exit(failed ? 1 : 0);
