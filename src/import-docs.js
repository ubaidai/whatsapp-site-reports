// Turns a client's own documents into Brain documents (data/brain/*.md). Run through
//   npm run client -- import-docs <slug> <folder>     (add --force to overwrite ones already imported)
// .md/.txt are copied. PDFs and photos (.jpg/.png, e.g. a photographed price list) are read by Claude, and
// Word files (.docx) are turned into HTML locally first; both become clean Markdown that keeps every spec,
// figure, name and phone number. Other files are listed as skipped.
import mammoth from "mammoth";
import { existsSync } from "node:fs";
import { copyFile, mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { config } from "./config.js";
import { claude, logClaude } from "./ai.js";

const [folder, ...flags] = process.argv.slice(2);
const force = flags.includes("--force");
if (!folder || !existsSync(folder)) (console.error(`Folder not found: ${folder}`), process.exit(1));
if (!config.claudeVia) (console.error("Needs a Claude key in shared.env"), process.exit(1));

const SYSTEM = `You convert a construction company's document into Markdown for its internal knowledge base. Staff will ask questions about it, so accuracy matters more than style.

- Start with one line "# <the document's real title>" (add the job number or revision if the document shows one).
- Keep EVERY fact: specifications, dimensions, quantities, rates and prices, dates, names, roles, phone numbers, emails, addresses, reference numbers, procedures and their order. Never summarise, shorten, round or "tidy" a figure.
- Tables become Markdown tables. Sections become ## headings. Lists stay lists.
- Drop page furniture only: repeated headers and footers, page numbers, logos, blank form boxes.
- If something is unreadable, write [unreadable] in its place rather than guessing.
- Output only the Markdown.`;

const MAX_BYTES = 30 * 1024 * 1024;
const outDir = config.paths.brain;
await mkdir(outDir, { recursive: true });

async function* walk(dir) {
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) yield* walk(p);
    else yield p;
  }
}
const outName = (file) =>
  `${path.basename(file, path.extname(file)).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 70) || "document"}.md`;

async function convert(content, file) {
  const stream = claude().messages.stream({
    model: config.claudeModel,
    max_tokens: 32000,
    system: SYSTEM,
    messages: [{ role: "user", content: [...content, { type: "text", text: `File name: ${path.basename(file)}` }] }],
  });
  const msg = await stream.finalMessage();
  await logClaude("import", config.claudeModel, msg.usage);
  if (msg.stop_reason === "max_tokens") console.log(`   ⚠️  very long document: the end may be cut off; split it and import the parts`);
  const text = msg.content.filter((b) => b.type === "text").map((b) => b.text).join("").trim().replace(/^```(?:markdown)?\n|\n```$/g, "");
  return { text, usage: msg.usage };
}

let done = 0, skipped = 0, inTok = 0, outTok = 0;
for await (const file of walk(folder)) {
  const ext = path.extname(file).toLowerCase();
  const dest = path.join(outDir, outName(file));
  const rel = path.relative(folder, file);
  if (existsSync(dest) && !force) {
    console.log(`•  ${rel}: already imported as ${path.basename(dest)} (use --force to redo)`);
    continue;
  }
  try {
    const size = (await stat(file)).size;
    if (size > MAX_BYTES) throw new Error("over 30 MB: split it first");
    let result;
    if (ext === ".md" || ext === ".txt") {
      const text = await readFile(file, "utf8");
      if (/^#\s/m.test(text.split("\n").slice(0, 5).join("\n"))) await copyFile(file, dest);
      else await writeFile(dest, `# ${path.basename(file, ext)}\n\n${text}`);
      console.log(`✅ ${rel} → ${path.basename(dest)} (copied)`);
      done++;
      continue;
    } else if (ext === ".pdf") {
      result = await convert([{ type: "document", source: { type: "base64", media_type: "application/pdf", data: (await readFile(file)).toString("base64") } }], file);
    } else if ([".jpg", ".jpeg", ".png", ".webp"].includes(ext)) {
      const media = ext === ".png" ? "image/png" : ext === ".webp" ? "image/webp" : "image/jpeg";
      result = await convert([{ type: "image", source: { type: "base64", media_type: media, data: (await readFile(file)).toString("base64") } }], file);
    } else if (ext === ".docx") {
      const { value: html } = await mammoth.convertToHtml({ path: file });
      if (!html.trim()) throw new Error("no text found in the Word file");
      result = await convert([{ type: "text", text: `The document, converted from Word to HTML:\n\n${html}` }], file);
    } else {
      console.log(`–  ${rel}: skipped (${ext || "no extension"}; save it as PDF or Word to import)`);
      skipped++;
      continue;
    }
    if (!/^#\s/.test(result.text)) result.text = `# ${path.basename(file, ext)}\n\n${result.text}`;
    await writeFile(dest, result.text + "\n");
    inTok += result.usage.input_tokens;
    outTok += result.usage.output_tokens;
    console.log(`✅ ${rel} → ${path.basename(dest)} (${result.text.split(/\s+/).length.toLocaleString("en-GB")} words; title: ${result.text.match(/^#\s+(.+)$/m)?.[1]})`);
    done++;
  } catch (err) {
    console.log(`❌ ${rel}: ${err.message}`);
    skipped++;
  }
}
console.log(`\nImported ${done}, skipped ${skipped}. Claude used ${inTok.toLocaleString("en-GB")} input and ${outTok.toLocaleString("en-GB")} output tokens.
Check the new files in ${outDir}: open each one and compare a few figures with the original before go-live.`);
