import { config } from "./config.js";
import { glossaryHas, loadBrand, loadJobs, saveGlossaryTerm } from "./data.js";
import { decide } from "./assistant.js";
import { askBrain, formatAnswer } from "./brain.js";
import { markNoWork, NO_WORK_RE } from "./reminders.js";
import { amendFiled, applyCorrection, approve, createDraft, isoDate, loadPending, savePending, setJob } from "./pipeline.js";

const YES = /^(ok|okay|yes|yeah|yep|approve|approved|y|confirm|go ahead|👍)[.!]?$/i;
const NO = /^(no|nope|n|leave it|don'?t)[.!]?$/i;
const CANCEL = /^(cancel|discard|delete)[.!]?$/i;
const SAVE = /^(save|save it|yes,? save( it)?|remember it)[.!]?$/i;
const HISTORY = 12; // messages of context the assistant sees

function summary(d) {
  const r = d.report;
  const hasSafety = r.incidents.length || r.near_misses.length;
  const lines = [`📋 ${d.id} ${d.amends ? `(amends ${d.amends}) ` : ""}is ready, PDF attached.`];
  if (hasSafety)
    lines.push(`H&S: ${r.incidents.length} incident(s), ${r.near_misses.length} near miss(es) recorded.`);
  const missing = r.missing_fields.filter((f) => f !== "site" && !(f === "health_and_safety" && hasSafety));
  if (missing.length) lines.push(`Not covered: ${missing.join(", ").replaceAll("_", " ")}.`);
  lines.push("Reply OK to file it, or tell me what to change (voice note or text).");
  return lines.join("\n");
}

async function askForSite(d) {
  const jobs = await loadJobs();
  const options = jobs.map((j, i) => `${i + 1}. ${j.site_name} (${j.job_number})`).join("\n");
  const heard = d.report.site_spoken ? `I heard "${d.report.site_spoken}" but couldn't match it to a site.` : "You didn't say which site.";
  return `${heard} Which site is this for? Reply with the number:\n${options}`;
}

// One foreman's state. Older files stored the draft itself per sender; wrap those.
function stateFor(pending, sender) {
  const s = pending[sender];
  const state = s?.report ? { draft: s } : (s ?? {});
  state.history ??= [];
  if (state.filed && state.filed.filedOn !== isoDate()) delete state.filed; // amendments are same-day only
  return state;
}

/** The draft's PDF plus summary, and the site question if it still has no site. */
async function draftReplies(draft, lead) {
  const replies = [{ text: lead ? `${lead}\n${summary(draft)}` : summary(draft), pdfPath: draft.pdfPath }];
  if (draft.report.job_number === null) replies.push({ text: await askForSite(draft) });
  return replies;
}

async function fileDraft(state) {
  const draft = state.draft;
  if (draft.report.job_number === null) return [{ text: await askForSite(draft) }];
  await approve(draft);
  state.filed = { ...draft, filedOn: isoDate() };
  delete state.draft;
  return [{ text: `✅ ${draft.id} approved and filed to ${draft.report.job_number} › Site Diaries. Thanks!`, pdfPath: draft.pdfPath }];
}

// `answer` is the foreman's reply when it says more than a bare yes ("yes, but 6 groundworkers"): their words win.
async function applyProposal(state, answer) {
  const { kind } = state.proposal;
  const change_note = answer
    ? `${state.proposal.change_note} The foreman confirmed with: "${answer}". Where that differs, follow the foreman's words.`
    : state.proposal.change_note;
  delete state.proposal;
  if (kind === "amend") {
    state.draft = await applyCorrection(await amendFiled(state.filed), change_note);
    return draftReplies(state.draft, `Here's the amended report for ${state.filed.id}. It's a new document; the original stays on file.`);
  }
  state.draft = await applyCorrection(state.draft, change_note);
  return draftReplies(state.draft, "Done, report updated.");
}

/** Messages that need no judgement. Returns null when the assistant should decide. */
async function fastPath(state, text) {
  const { draft, proposal } = state;
  if (state.learnOffer && SAVE.test(text)) {
    const l = state.learnOffer;
    delete state.learnOffer;
    await saveGlossaryTerm(l);
    return [{ text: `📝 Saved: "${l.term}" = ${l.meaning}. I'll use that in every report from now on.` }];
  }
  // "NO WORK" (to the 6pm reminder): a closed site, not a forgotten diary. Short messages only, so a real
  // update that starts "no work on plot 4 because..." still becomes a report.
  if (!draft && NO_WORK_RE.test(text) && text.length <= 60) return [{ text: await markNoWork(state.sender, text) }];
  if (proposal && YES.test(text)) return applyProposal(state);
  if (proposal && NO.test(text)) {
    delete state.proposal;
    return [{ text: draft ? "OK, I've left the report as it was. Reply OK to file it." : "OK, I've left the filed report as it is." }];
  }
  if (draft && draft.report.job_number === null && /^\d+$/.test(text)) {
    const jobs = await loadJobs();
    const job = jobs[Number(text) - 1];
    if (!job) return [{ text: `Please reply with a number from 1 to ${jobs.length}.` }];
    await setJob(draft, job.job_number);
    return draftReplies(draft, `Got it: ${job.site_name}.`);
  }
  if (draft && !proposal && YES.test(text)) return fileDraft(state);
  if (draft && CANCEL.test(text)) {
    delete state.draft;
    delete state.proposal;
    return [{ text: `🗑️ Draft ${draft.id} discarded. Nothing was filed.` }];
  }
  return null;
}

/** Fixture mode (offline tests, no Claude): the original fixed rules. */
async function withoutAssistant(state, text, sender) {
  if (state.draft) {
    state.draft = await applyCorrection(state.draft, text);
    return draftReplies(state.draft, "✏️ Updated.");
  }
  state.draft = await createDraft({ transcript: text, sender });
  return draftReplies(state.draft);
}

async function withAssistant(state, text, sender) {
  const [jobs, brand] = await Promise.all([loadJobs(), loadBrand()]);
  const d = await decide({
    message: text,
    draft: state.draft,
    filed: state.filed,
    proposal: state.proposal,
    history: state.history,
    jobs,
    company: brand.company,
  });
  console.log(`Assistant: ${d.action}${d.change_note ? ` | ${d.change_note}` : ""}${d.learn ? ` | learn: ${d.learn.term} = ${d.learn.meaning}` : ""}`);
  const replies = await act(state, d, text, sender);
  const learned = await learn(state, d.learn);
  return learned ? [...replies, learned] : replies;
}

// The bot learns each firm's words: a naming fact from the chat goes into the glossary, which every
// future extraction and transcription reads. Saved at once when the foreman asked; otherwise offered.
async function learn(state, l) {
  if (!l?.term?.trim() || !l.meaning?.trim() || (await glossaryHas(l.term))) return null;
  if (l.explicit) {
    await saveGlossaryTerm(l);
    return { text: `📝 Saved: "${l.term}" = ${l.meaning}. I'll use that in every report from now on.` };
  }
  state.learnOffer = { term: l.term.trim(), meaning: l.meaning.trim() };
  return { text: `💡 Shall I remember "${l.term}" = ${l.meaning} for future reports? Reply SAVE.` };
}

async function act(state, d, text, sender) {
  const say = (extra = []) => [{ text: d.reply }, ...extra];

  switch (d.action) {
    case "start_report":
      if (state.draft) break; // the prompt forbids this; fall through to a plain reply
      state.draft = await createDraft({ transcript: text, sender });
      return draftReplies(state.draft, d.reply);
    case "update_draft":
      if (!state.draft || !d.change_note) break;
      state.draft = await applyCorrection(state.draft, d.change_note);
      return draftReplies(state.draft, d.reply);
    case "propose_update":
    case "amend_filed": {
      const kind = d.action === "amend_filed" ? "amend" : "draft";
      if (!d.change_note || (kind === "draft" && !state.draft) || (kind === "amend" && !state.filed)) break;
      state.proposal = { kind, change_note: d.change_note };
      return say();
    }
    case "confirm_proposal":
      if (state.proposal) return applyProposal(state, text);
      break;
    case "reject_proposal":
      delete state.proposal;
      return say();
    case "approve_draft":
      if (state.draft) return fileDraft(state);
      break;
    case "cancel_draft":
      if (!state.draft) break;
      delete state.draft;
      delete state.proposal;
      return say();
    case "ask_brain": {
      const { company } = await loadBrand();
      const a = await askBrain({ question: text, history: state.history, company });
      console.log(`Brain: ${a.found ? "answered" : "not found"} | ${a.sources.join(", ")} | in ${a.usage?.input_tokens} (cache read ${a.usage?.cache_read_input_tokens ?? 0}) out ${a.usage?.output_tokens}`);
      return [{ text: formatAnswer(a) }];
    }
    case "set_site":
      if (!state.draft || !d.job_number) break;
      await setJob(state.draft, d.job_number);
      return draftReplies(state.draft, d.reply);
  }
  return say();
}

/**
 * One inbound WhatsApp message -> replies. `transcript` is the text (typed, or transcribed from audio).
 * Returns [{ text, pdfPath? }].
 */
export async function handleMessage({ sender, transcript }) {
  const pending = await loadPending();
  const state = stateFor(pending, sender);
  const text = transcript.trim();
  state.sender = sender;
  state.lastInboundAt = Date.now(); // opens WhatsApp's 24h window for free-form messages (see notify.js)
  // An offer to remember a term lasts one message: anything but SAVE lets it go.
  if (state.learnOffer && !SAVE.test(text)) delete state.learnOffer;

  const replies =
    (await fastPath(state, text)) ??
    (config.extractor === "fixture" ? await withoutAssistant(state, text, sender) : await withAssistant(state, text, sender));

  state.history.push({ role: "user", text }, ...replies.map((r) => ({ role: "assistant", text: r.text })));
  state.history = state.history.slice(-HISTORY);
  pending[sender] = state;
  await savePending(pending);
  return replies;
}
