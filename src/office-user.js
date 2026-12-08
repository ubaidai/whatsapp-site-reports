// Manage office dashboard logins.
//   npm run office:user -- add sarah "Sarah Patel" admin   (role: admin or office; prints a new password once)
//   npm run office:user -- reset sarah                     (new password; logs out her sessions)
//   npm run office:user -- remove sarah
//   npm run office:user -- list
// admin can also edit jobs, team, glossary and documents; office can view, export and ask the Brain.
// operator is us (the agency): everything admin can do, plus the Usage & cost page the client never sees.
import { randomBytes } from "node:crypto";
import { hashPassword, loadUsers, saveUsers } from "./office-auth.js";

const [cmd, rawName, displayName, role = "office"] = process.argv.slice(2);
const username = rawName?.trim().toLowerCase();
const users = await loadUsers();
// Easy to read out over the phone: no 0/O or 1/l.
const newPassword = () => [...randomBytes(14)].map((b) => "abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789"[b % 55]).join("");

function done(password) {
  if (password) console.log(`Password for ${username}: ${password}\nIt is shown only now. Send it to them privately.`);
  process.exit(0);
}

if (cmd === "list") {
  for (const u of users) console.log(`${u.username.padEnd(14)} ${u.role.padEnd(7)} ${u.name}`);
  done();
}
if (!username || !/^[a-z0-9_-]{2,32}$/.test(username)) {
  console.error("Usage: add <username> \"<Full name>\" [admin|office|operator] | reset <username> | remove <username> | list");
  process.exit(1);
}
const existing = users.find((u) => u.username === username);
if (cmd === "add") {
  if (existing) (console.error(`${username} already exists. Use reset.`), process.exit(1));
  if (!["admin", "office", "operator"].includes(role)) (console.error("Role must be admin, office or operator"), process.exit(1));
  const password = newPassword();
  users.push({ username, name: displayName?.trim() || username, role, ...hashPassword(password) });
  await saveUsers(users);
  done(password);
}
if (cmd === "reset") {
  if (!existing) (console.error(`No user ${username}`), process.exit(1));
  const password = newPassword();
  Object.assign(existing, hashPassword(password));
  await saveUsers(users);
  done(password);
}
if (cmd === "remove") {
  await saveUsers(users.filter((u) => u.username !== username));
  console.log(`Removed ${username}.`);
  done();
}
console.error(`Unknown command ${cmd}`);
process.exit(1);
