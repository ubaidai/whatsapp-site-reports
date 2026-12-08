// Private PDF links: /files/<path>?exp=<unix seconds>&sig=<HMAC>. A link works only until it expires and only
// for the exact file it was made for, so report PDFs can't be guessed or shared on for ever. Twilio fetches an
// attachment within seconds of the send, so an hour is plenty. (Meta uploads PDFs instead, and the office
// dashboard has its own logged-in route.)
import { createHmac, timingSafeEqual } from "node:crypto";
import path from "node:path";
import { config } from "./config.js";
import { getSecret } from "./office-auth.js";

const rel = (pdf) => path.relative(config.paths.out, pdf).split(path.sep).join("/");
const sign = async (r, exp) => createHmac("sha256", await getSecret()).update(`files|${r}|${exp}`).digest("base64url");

/** A signed path (add config.publicBaseUrl in front for an outside service). */
export async function signedFileUrl(pdfPath, ttlSeconds = 3600) {
  const r = rel(pdfPath);
  const exp = Math.floor(Date.now() / 1000) + ttlSeconds;
  return `/files/${r.split("/").map(encodeURIComponent).join("/")}?exp=${exp}&sig=${await sign(r, exp)}`;
}

/** The file a /files/ request may read, or null. */
export async function verifyFileUrl(url) {
  const r = decodeURIComponent(url.pathname.slice("/files/".length));
  const exp = Number(url.searchParams.get("exp"));
  const sig = url.searchParams.get("sig") ?? "";
  if (!exp || exp < Date.now() / 1000) return null;
  const want = await sign(r, exp);
  if (sig.length !== want.length || !timingSafeEqual(Buffer.from(sig), Buffer.from(want))) return null;
  const file = path.resolve(config.paths.out, r);
  return file.startsWith(config.paths.out + path.sep) && file.endsWith(".pdf") ? file : null;
}
