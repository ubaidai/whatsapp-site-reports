# Installing a new client

Each firm gets its own folder, `clients/<id>`, and runs as its own server. That means its own data, office logins, WhatsApp number and storage. Firms share only our AI keys, which live in `shared.env`. No firm can see another's reports, and none ever uses the Northgate demo's WhatsApp account.

Allow about two weeks: reports go live in week 1, and the Brain, timesheets and reminders in week 2.

## Day 0: kickoff call (1 hour)

Collect:
- **Company:** legal name, address, phone, logo colours (hex), and the form reference they print on site diaries.
- **Jobs:** job number, site name, address, client, and site manager for every live site.
- **Team:** name, role and mobile for every foreman and site manager who will send reports. Also the office staff and owner who need dashboard logins.
- **Site words:** subcontractor nicknames ("the Apex lads"), plant names, site slang.
- **Documents for the Brain:** handbook, job packs and specs, RAMS, subcontractor and supplier lists with rates, plant hire rates. PDF, Word, text or photos are all fine.
- **Where reports go:** their SharePoint/OneDrive, Google Drive, or a shared network folder. Also who gets the office email, who gets H&S copies, and who gets the Friday summary.
- **WhatsApp:** they create the number in **their own** Meta Business account and add you as a partner or admin. We never use our own number for a client.

## Day 1: set up

```bash
npm run client -- new acme-groundworks "Acme Groundworks Ltd" --primary "#0B3D5C" --accent "#F2A900" --admin sarah "Sarah Jones"
```
This creates `clients/acme-groundworks/` with:
- the brand settings;
- an empty job list and team list;
- the standard UK site-word list;
- a `.env` with its own port;
- the first admin login, saved in `office-logins.txt`. Hand it over privately, then delete the file.

Then fill in:
1. `data/jobs.csv` and `data/team.csv`. Phones look like `whatsapp:+447...`. The `site_manager` names must match people in `team.csv`, because they're the ones reminded at 6pm.
2. `data/brand.json`: the address, phone and `documentRef`.
3. `data/glossary.csv`: add their own words.
4. Documents:
   ```bash
   npm run client -- import-docs acme-groundworks "D:/Clients/Acme/documents"
   ```
   PDFs, photos and Word files are converted by Claude into `data/brain/*.md`. **Open each one and compare a few figures with the original.** You can edit them later from the dashboard's Documents page.
5. More dashboard logins:
   ```bash
   npm run client -- user acme-groundworks add mark "Mark Hill" office
   ```

## Day 2–3: connect their accounts (in `clients/<id>/.env`)

| What | Settings | Where to get them |
|---|---|---|
| WhatsApp | `META_ACCESS_TOKEN`, `META_PHONE_NUMBER_ID`, `META_APP_SECRET` | Their Meta app › WhatsApp › API Setup. Use a **System User permanent token**, not the 24-hour one. |
| Server address | `PUBLIC_BASE_URL` | Their Railway service URL (see step 6 in the roadmap). The webhook is `PUBLIC_BASE_URL/whatsapp` with `META_VERIFY_TOKEN`, already generated. |
| Filing | `FILING=folder` + `FILING_FOLDER` · or `sharepoint` + `MS_*` + `SHAREPOINT_DRIVE_ID` · or `gdrive` + `GOOGLE_*` | See `.env.example` |
| Email | `EMAIL=graph` (Microsoft 365) or `smtp`, `EMAIL_FROM`, `OFFICE_EMAIL`, `SAFETY_EMAIL` | Their IT, or an app password |
| Reminders | `REMINDER_TEMPLATE`, `WEEKLY_TEMPLATE`, `WEEKLY_EMAIL`, `WEEKLY_WHATSAPP` | Submit the two templates in the README in **their** WhatsApp Manager on day 1, because approval takes a while |

## Before go-live: the checklist

```bash
npm run client -- check acme-groundworks
```
✅ means ready, ⚠️ means it works but is worth fixing, and ❌ means it must be fixed. Go live only with **no ❌**.

Put it online, one Railway service for this client:
```bash
npm run client -- deploy acme-groundworks --project <railway project id>    # dry run first: read the plan
npm run client -- deploy acme-groundworks --go
```
Then:
- set `PUBLIC_BASE_URL` (the deploy does this from the new domain);
- in **their** WhatsApp Manager › Configuration, set the webhook to `https://<domain>/whatsapp` with the `META_VERIFY_TOKEN` from their `.env`;
- open `https://<domain>/health`.

Filing to a local folder doesn't work on Railway. Use SharePoint or Google Drive there; for Google, the deploy passes the key file's contents. Add yourself as operator so you can see the Usage & cost page: `npm run client -- user acme-groundworks add ubaid "Ubaid" operator`, and set `MONTHLY_FEE_GBP` in their `.env`.

Run their server locally to try it:
```bash
npm run client -- start acme-groundworks
```
Then open `http://localhost:<port>/chat`. It's their own branded chat page, as their first foreman, so you can show it on the kickoff follow-up call.

## Week 1: reports live
- Pilot with 2 foremen for 5 days, and read every report.
- Fix the site words for anything the bot got wrong. Foremen can also teach it ("remember the Hulk is our 13t digger").
- Roll out to every foreman with the one-page foreman guide: add `"reportsNumber"` to `data/brand.json`, then `npm run client -- foreman-guide <id>` and print `output/foreman-guide.pdf`.

## Week 2: Brain, timesheets, reminders
- Ask the Brain 30 real questions with their office manager, and fix or add any document that gave a wrong answer.
- Check a week of timesheets against a subcontractor invoice.
- Switch on reminders and the Friday summary.

## Day 30: check-in
- Look at what people asked the Brain and add any missing documents.
- Review missed diaries, delivery failures (the dashboard banner) and the cost log.

## Day-to-day commands

```bash
npm run client -- list
npm run client -- check <id>
npm run client -- start <id>
npm run client -- user <id> reset sarah
```
