import { execFile } from "node:child_process";
import { mkdir, mkdtemp, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import { pathToFileURL } from "node:url";
import path from "node:path";
import { promisify } from "node:util";
import { config } from "./config.js";
import { renderReportHtml } from "./template.js";

const run = promisify(execFile);

/** Render the report to HTML, then print it to PDF with headless Chrome/Edge. Returns the PDF path. */
export async function renderPdf(args, pdfPath) {
  return htmlToPdf(renderReportHtml(args), pdfPath);
}

/** Print any HTML page to PDF with headless Chrome/Edge. Returns the PDF path. */
export async function htmlToPdf(html, pdfPath) {
  if (!config.chrome) throw new Error("No Chrome/Edge found. Set CHROME_PATH to a Chromium-based browser.");
  await mkdir(path.dirname(pdfPath), { recursive: true });

  const htmlPath = pdfPath.replace(/\.pdf$/, ".html");
  await writeFile(htmlPath, html, "utf8");

  // A fresh profile per render: a shared one can stay locked by the previous Chrome and stall the next run.
  const profile = await mkdtemp(path.join(os.tmpdir(), "ng-chrome-"));
  await run(
    config.chrome,
    [
      "--headless=new",
      "--disable-gpu",
      "--no-sandbox",
      "--no-first-run",
      `--user-data-dir=${profile}`,
      "--no-pdf-header-footer",
      `--print-to-pdf=${pdfPath}`,
      pathToFileURL(htmlPath).href,
    ],
    { timeout: 60_000 },
  );
  await rm(htmlPath, { force: true });
  await rm(profile, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
  return pdfPath;
}
