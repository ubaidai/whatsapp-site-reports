// Container start (Railway). The client's files live on the service's volume at /data/client, so reports and
// dashboard edits survive redeploys. The first start copies in the client's starting data (jobs, team, brand,
// site words, Brain documents, logins) that the deploy put in /app/seed. Later starts leave the volume alone
// unless RESEED=1 is set for one deploy (it then replaces data/, never output/).
import { existsSync } from "node:fs";
import { cp, mkdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const app = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dir = (process.env.CLIENT_DIR ??= "/data/client");
const seed = path.join(app, "seed", "data");
const data = path.join(dir, "data");

await mkdir(path.join(dir, "output"), { recursive: true });
if (!existsSync(path.join(data, "brand.json")) || process.env.RESEED === "1") {
  if (!existsSync(seed)) throw new Error(`No client data on the volume (${data}) and no seed in the image`);
  await cp(seed, data, { recursive: true, force: true });
  console.log(`Boot: copied the starting client data into ${data}${process.env.RESEED === "1" ? " (RESEED=1: remove it now)" : ""}`);
}
await import("./server.js");
