// Office dashboard logins. Users live in data/office-users.json with scrypt-hashed passwords (never the password).
// A session is a signed cookie: username, expiry and a fingerprint of the user's hash, so changing a password
// or removing a user logs out every session at once. No session store to lose on restart.
import { createHmac, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { config } from "./config.js";

const USERS = config.paths.users;
const SECRET_FILE = path.join(config.paths.out, ".office-secret");
const SESSION_HOURS = 12;
export const COOKIE = "ng_office";

export async function loadUsers() {
  return existsSync(USERS) ? JSON.parse(await readFile(USERS, "utf8")) : [];
}
export async function saveUsers(users) {
  await writeFile(USERS, JSON.stringify(users, null, 2) + "\n");
}

export function hashPassword(password, salt = randomBytes(16).toString("hex")) {
  return { salt, hash: scryptSync(password, salt, 64).toString("hex") };
}
const same = (a, b) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

let secret;
export async function getSecret() {
  if (secret) return secret;
  if (process.env.OFFICE_SECRET) return (secret = process.env.OFFICE_SECRET);
  if (!existsSync(SECRET_FILE)) {
    await mkdir(config.paths.out, { recursive: true });
    await writeFile(SECRET_FILE, randomBytes(32).toString("hex"));
  }
  return (secret = (await readFile(SECRET_FILE, "utf8")).trim());
}
const sign = async (data) => createHmac("sha256", await getSecret()).update(data).digest("base64url");

/** Checks a username and password. Returns the user, or null. Always does the scrypt work, so timing gives nothing away. */
export async function checkLogin(username, password) {
  const user = (await loadUsers()).find((u) => u.username === String(username ?? "").trim().toLowerCase());
  const { hash } = hashPassword(String(password ?? ""), user?.salt ?? "0".repeat(32));
  return user && same(hash, user.hash) ? user : null;
}

export async function makeSession(user) {
  const data = `${user.username}.${Date.now() + SESSION_HOURS * 3600_000}.${user.hash.slice(0, 16)}`;
  return `${data}.${await sign(data)}`;
}

/** The logged-in user for this request, or null. */
export async function sessionUser(req) {
  const raw = (req.headers.cookie ?? "").split(/;\s*/).find((c) => c.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1);
  if (!raw) return null;
  const parts = raw.split(".");
  if (parts.length !== 4) return null;
  const [username, expires, fingerprint, sig] = parts;
  if (!same(sig, await sign(`${username}.${expires}.${fingerprint}`)) || Date.now() > Number(expires)) return null;
  const user = (await loadUsers()).find((u) => u.username === username);
  return user && user.hash.startsWith(fingerprint) ? user : null;
}

export function sessionCookie(value, { clear = false } = {}) {
  const secure = config.publicBaseUrl.startsWith("https://") ? "; Secure" : "";
  return `${COOKIE}=${clear ? "" : value}; Path=/office; HttpOnly; SameSite=Strict; Max-Age=${clear ? 0 : SESSION_HOURS * 3600}${secure}`;
}

// At most 8 failed logins per address per 15 minutes.
const failures = new Map();
const WINDOW = 15 * 60_000;
export function loginBlocked(ip) {
  const f = failures.get(ip);
  return !!f && Date.now() - f.since < WINDOW && f.count >= 8;
}
export function noteFailure(ip) {
  const f = failures.get(ip);
  if (!f || Date.now() - f.since > WINDOW) failures.set(ip, { since: Date.now(), count: 1 });
  else f.count++;
}
export const clearFailures = (ip) => failures.delete(ip);
