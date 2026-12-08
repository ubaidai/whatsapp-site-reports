# Northgate voice reports (demo)

A foreman sends a WhatsApp voice note. A few seconds later they get a branded **Daily Site Report** PDF back as a draft. They reply `OK` and it is filed in the job folder and logged in a register. "Northgate Groundworks Ltd" is a made-up firm for demos.

```
voice note ─► Whisper (Groq/OpenAI) ─► Claude (structured JSON) ─► HTML template ─► PDF (headless Chrome)
                                               │
                    site unclear? ─► "Which site? reply 1/2/3"
                                               │
             DRAFT PDF back on WhatsApp ─► OK │ correction │ CANCEL
                                               │
                          APPROVED PDF ─► output/Jobs/<job>/Site Diaries/  +  output/register.csv
```

## 1. Try it offline (no keys)

```bash
npm install
EXTRACTOR=fixture npm run demo -- --text "Elm Road, six lads on site..."
EXTRACTOR=fixture npm run demo -- --text OK
```

On Windows PowerShell, run `$env:EXTRACTOR="fixture"` first, then the same `npm run demo` commands. In fixture mode Claude isn't called: every message returns `fixtures/sample-report.json`. Use it to check the PDF and the flow.

## 2. With real AI

1. Copy `.env.example` to `.env`.
2. Add `ANTHROPIC_API_KEY` and `GROQ_API_KEY` (or `OPENAI_API_KEY`) to `.env`.
3. Run:

```bash
npm run demo -- --text "Elm Road today, dry, six lads, finished drainage on plot 4, near miss with the dumper reversing"
npm run demo -- --audio path/to/voice-note.ogg
npm run demo -- --text "Correction: seven lads, not six"
npm run demo -- --text OK
```

Scripts to record are in [fixtures/voice-note-scripts.md](fixtures/voice-note-scripts.md).

## 3. On WhatsApp (Meta Cloud API)

1. At developers.facebook.com create an app of type **Business** and add the **WhatsApp** product. Meta gives you a free test number.
2. In WhatsApp › API Setup, add your own phone under **To** and verify it with the code Meta sends.
3. Copy the **temporary access token** and the **Phone number ID** into `.env` as `META_ACCESS_TOKEN` and `META_PHONE_NUMBER_ID`. Copy App settings › Basic › **App secret** into `META_APP_SECRET`. `META_VERIFY_TOKEN` is any random string; you type the same value into Meta in step 6.
4. Start the server with `npm start`, then expose it with a tunnel, e.g. `ssh -R 80:localhost:3400 nokey@localhost.run` or `cloudflared tunnel --url http://localhost:3400`.
5. Set `PUBLIC_BASE_URL` in `.env` to the tunnel URL and restart the server.
6. In WhatsApp › Configuration › Webhook, set the callback URL to `{PUBLIC_BASE_URL}/whatsapp` and the verify token to `META_VERIFY_TOKEN`. Click **Verify and save**, then subscribe to the **messages** field.
7. Send "hi" from your phone to the test number, then a voice note.

The temporary token expires after 24 hours. For a client, create a System User in Meta Business Settings and give it a permanent token. PDFs are uploaded to Meta, so `/files/` isn't needed on this path.

`npm run test:meta` checks the whole Meta path offline against a mock Graph API: webhook verification, signatures, duplicates, PDF upload, and a voice note when a Whisper key is set.

### WhatsApp-style chat page (demos and recording)

With the server running, open **http://localhost:3400/chat**. It looks like a WhatsApp chat and runs the same assistant as the real number: type, record a voice note with the mic, or send an audio file with the paperclip (e.g. `fixtures/audio/*.wav`). PDFs open from the chat. "Start a new chat" in the ⋮ menu resets the demo. Messages are sent as Kev Shah (foreman) from `data/team.csv`.

The page only answers on localhost: requests through the tunnel get a 404, so nobody else can use it to spend API credits.

### Or the Twilio sandbox

Put `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN` and `TWILIO_WHATSAPP_FROM` in `.env`, then set the sandbox's **When a message comes in** to `POST {PUBLIC_BASE_URL}/whatsapp`. Both providers share the same URL: Meta posts JSON and Twilio posts forms.

With no WhatsApp credentials, the server logs its replies instead of sending them. You can also test the flow with:
`curl -X POST localhost:3000/simulate -d '{"text":"Elm Road update..."}'`

## Company Brain (questions on the same number)

Staff ask questions on the same WhatsApp number, for example "slab spec on Elm Road?", "number for the Apex lads?", "hours Apex did on Brookfield this week?" or "any near misses at Brookfield?". The answer comes from the firm's own records, with the sources listed under a 📎:

- `data/brain/*.md` / `*.txt`: the client's documents (handbook, job packs, specs, RAMS, subcontractor and plant rates). One file per document; the first `# heading` is its name in the sources.
- `data/jobs.csv` and `data/team.csv`.
- Every approved report. On filing, `approve()` saves a `.json` next to the PDF, so a report is searchable as soon as it's approved.
- `output/timesheets.csv` and `output/register.csv`.

If the records don't hold the answer, the Brain says so and names who to ask; it never guesses. Documents go in a cached prompt block, so repeat questions are cheap. A client with more than about 100k tokens of records gets only the most relevant sections. `BRAIN_MODEL` can switch the Brain to a cheaper model once its answers have been checked.

- `npm run seed:demo` files a made-up week of diaries (2–9 Nov 2026: data only, no PDFs, ids ending `DExx`) so the Brain has history for demos. `npm run seed:demo -- --remove` takes it out again.
- `npm run test:brain` asks 7 real questions and checks the answers. It seeds the demo week and removes it again.

## After approval: client storage and office email

When a report is approved it's filed locally as before. It's then also **copied into the client's own storage** and **emailed to the office** with the PDF attached. This runs in the background, so the foreman's ✅ never waits. Set it up in `.env` (every option is in `.env.example`):

| Setting | Options |
|---|---|
| `FILING` | `folder`: a OneDrive/SharePoint-synced or network folder; easiest, no IT access needed · `sharepoint`: straight into a document library via Microsoft Graph · `gdrive`: a Google Shared Drive via a service account |
| `EMAIL` | `graph`: send from a Microsoft 365 mailbox · `smtp`: any other provider |

- Reports land in `<Jobs>/<job number>/Site Diaries/<date>_<id>.pdf`, the same layout as local filing. Missing folders are created.
- The email subject names the site, date and foreman, and starts with **⚠** when an incident or near miss was reported. Those reports also go to `SAFETY_EMAIL`. The body summarises the report and links to the dashboard.
- Every delivery is a job in `output/delivery-queue.json`. If a service is down, the job retries after 1 min, 5 min, 15 min, 1 h, 3 h, then every 6 h, up to 8 tries. A filing folder that's disconnected isn't recreated on the server; the job just waits.
- The dashboard shows "Sent to" on every report, plus a red banner on the overview for anything not sent, with the reason and a **Retry now** button for admins.
- `npm run test:delivery` runs 23 checks against mock Microsoft 365 and Google services, including an outage and retry, the folder layout, email content and recipients, HTML injection, and giving up after 8 tries. Plain SMTP is the one method it doesn't cover, because that needs a real mail server.

## Reminders and the Friday summary

**6pm missing-diary reminder.** On working days at `REMINDER_TIME`, anyone who is the `site_manager` of a job (in `data/jobs.csv`, several names separated by `/`) and has no diary filed for it today gets **one** WhatsApp message listing all their sites. If they have an unapproved draft, the message reminds them to reply OK. They can reply **NO WORK** (or "no work at Elm Road") and the dashboard then shows the site as closed, not forgotten. Each person is chased once a day. Weekends and the dates in `REMINDER_SKIP_DATES` are skipped. If the server was down at 6pm, it still sends until `REMINDER_UNTIL`.

**Friday summary.** At `WEEKLY_TIME` on `WEEKLY_DAY`, the owner gets the week:
- diaries filed per site, with the days missed and days marked no work;
- labour hours by company;
- every incident and near miss, and the delays;
- three short highlights written by Claude from those numbers only.

The full version goes by email (`WEEKLY_EMAIL`) and a short one by WhatsApp (`WEEKLY_WHATSAPP`). It's sent once a week. Admins can preview it, or send it straight away, from the **Reminders** card on the dashboard overview.

**WhatsApp templates.** WhatsApp only delivers free-form messages to someone who has messaged you in the last 24 hours. For everyone else, create these in WhatsApp Manager › Message templates (category **Utility**, language English (UK)), wait for approval, then set their names in `.env`:

| Setting | Template text |
|---|---|
| `REMINDER_TEMPLATE=diary_reminder` | `Hi {{1}}, no site diary has been filed yet today for {{2}}. Send a quick voice note of today's update, or reply NO WORK if nobody was on site.` |
| `WEEKLY_TEMPLATE=weekly_summary` | `Hi {{1}}, here is this week's site summary: {{2}}. The full summary is in your email.` |

Without a template, a reminder to someone outside the 24-hour window is logged as "not sent". The dashboard shows it as failed rather than pretending it went. Numbers in Ofcom's fiction range (+44 7700 900xxx, which the demo team uses) are never sent through real WhatsApp, only logged. On the localhost chat page, messages to its foreman appear in the chat like on a phone.

`npm run test:reminders` runs 28 checks against mock WhatsApp and Microsoft 365. It calls Claude once, for the highlights.

## Office dashboard (/office)

The office logs in at `{server}/office`. The pages are:

- **Overview:** reports, labour hours, near misses and incidents for the chosen dates, which sites have filed today's diary, recent H&S, and reports by site.
- **Site reports:** search all reports by site and date. Open any report to see the details and its PDF.
- **Timesheets:** hours by company and by site, every row, and **Export CSV** for payroll or subcontractor invoice checks.
- **Health & safety:** every incident and near miss, exactly as reported.
- **Ask the Brain:** the same Company Brain as on WhatsApp, with sources.
- **Documents:** the files the Brain reads. Admins can add, edit and delete them, and the Brain uses a change from the next question.
- **Jobs & team:** edit the job list, the foremen's WhatsApp numbers and the site words. The bot uses changes straight away.

Logins use `npm run office:user`:
```bash
npm run office:user -- add sarah "Sarah Patel" admin    # or office (view, export, ask; no editing)
npm run office:user -- reset sarah                      # new password, logs out her sessions
npm run office:user -- remove sarah
npm run office:user -- list
```
The password is shown once. Users are stored in `data/office-users.json` with scrypt hashes, never the plain password. Security:
- Sessions are signed, HttpOnly, SameSite=Strict cookies that last 12 hours. The key is in `output/.office-secret`, or in `OFFICE_SECRET` if set.
- A password reset logs out every session for that user.
- After 8 failed logins, the address is blocked for 15 minutes.
- Changes have to come from the page itself (JSON only), so a form on another site can't trigger one.
- PDFs open only when logged in, from `/office/files/`.
- The page can't be put inside another site's frame.

`npm run test:office` runs 35 checks covering login, roles, data, exports, editing and the security rules.

## More than one client

Each firm has its own folder, `clients/<id>`, and runs its own server. The full install steps are in **[INSTALL.md](INSTALL.md)**:
```bash
npm run client -- new acme-groundworks "Acme Groundworks Ltd" --admin sarah "Sarah Jones"
npm run client -- import-docs acme-groundworks "D:/Clients/Acme/documents"   # PDF, Word, photos, text -> Brain
npm run client -- check acme-groundworks                                     # install checklist
npm run client -- start acme-groundworks
```
Clients share only `shared.env`, which holds the Claude and speech-to-text keys. Everything else comes from `clients/<id>/.env`, and the demo's own settings are never passed on. `npm run test:client` runs 25 checks: it builds a second firm, files a report, logs into its dashboard, imports documents, and proves nothing crosses between firms. Without `CLIENT_DIR`, the server runs the Northgate demo in this folder as before.

## Hosting on Railway, security and costs

**One Railway service per client**, each with its own 1 GB volume at `/data`:
```bash
npm run client -- deploy acme-groundworks --project <railway project id>   # dry run: shows exactly what would happen
npm run client -- deploy acme-groundworks --go                              # does it
```
- The first deploy creates the service, the volume and a public `*.up.railway.app` domain.
- Every deploy sets the variables, which are the client's `.env` plus `shared.env`. Values go through stdin, so secrets never appear in a command line or the output.
- Each deploy uploads a build folder holding the code and **only that client's** starting data: no `.env`, no outputs, no other firm.
- The first start copies that data onto the volume. Later deploys leave the volume alone, so dashboard edits and reports survive. Set `RESEED=1` for one deploy to replace `data/` from your local copy.
- The `Dockerfile` installs Chromium for the PDFs. `railway.json` sets the `/health` check, restart-on-failure, and a single replica (the files live on one volume).

**Security:**
- PDF links (`/files/…`) are signed and expire after an hour. Each signature works for one file only, and it can't be guessed or moved to another report.
- The office dashboard uses its own logged-in route.
- Uploads over 25 MB are refused.
- Errors in a request are logged instead of crashing the server.
- On a redeploy, the server finishes reports in progress (up to 25 s) before stopping.
- The home page and `/health` reveal nothing about the client.

**Costs (operator only):**
- Every Claude call, voice-note transcription and WhatsApp template is logged with its cost in `output/usage.jsonl`.
- The dashboard's **Usage & cost** page shows this month's cost by type and by day, the cost per report, the month projected, and the margin against `MONTHLY_FEE_GBP`.
- Only **operator** logins (you, the agency) see it. The client's own admins never see your costs: `npm run client -- user <id> add ubaid "Ubaid" operator`.
- Claude uses Anthropic's list prices, plus OpenRouter's fee when used. The voice-note rate, WhatsApp template price and £/$ rate are estimates you set in `.env` (`WHISPER_USD_PER_HOUR`, `WA_TEMPLATE_USD`, `USD_TO_GBP`).

`npm run test:hosting` runs 31 checks covering the cost maths, the cost page roles, signed links, the health check, limits, shutdown, volume seeding, and the deploy dry run (including that no secret is printed and no other client is uploaded).

## Customising for a client

- `data/brand.json` holds the company name, colours, address and form reference.
- `data/jobs.csv` lists the live jobs. Claude only picks a job from this list.
- `data/team.csv` maps WhatsApp numbers to names for "Submitted by".
- `data/glossary.csv` is the site slang dictionary ("sparkies" = Electricians, "muck away" = Soil removal). Add each client's own terms, subcontractor nicknames and plant names here. The bot also **learns from the chat**. "Remember the Hulk is our 13t digger" is saved straight away. "The Volt boys are Volt Electrical" gets an offer: the bot asks "Shall I remember…? Reply SAVE". Saved terms go into every later transcription and report.
- Approved reports also append to `output/timesheets.csv`: one row per trade and company, with workers, hours each and total hours. That's for payroll and checking subcontractor invoices. Hours are only filled in when the foreman says them.
- `src/template.js` is the PDF layout. Copy it per document type (toolbox talk, plant check).
- `src/schema.js` defines the fields Claude extracts. Change it together with the template.

## Production notes (before a paying client)

- **Filing and email:** built in. See *After approval* above.
- **Reminders:** built in. See *Reminders and the Friday summary* above.
- **WhatsApp:** move from Meta's test number to the client's own verified WhatsApp Business number, with a permanent System User token. Replies inside the 24-hour window after a foreman's message are free-form. A 6pm "missing diary" chaser would need an approved message template.
- **Hosting:** Railway works, but the image needs Chromium installed (set `CHROME_PATH`). Pending drafts live in `output/pending.json`, so give the service a volume.
- **Security:** once `PUBLIC_BASE_URL` is set, the webhook checks Meta's `X-Hub-Signature-256` (with `META_APP_SECRET`) or Twilio's signature, and refuses calls it can't verify. `/simulate` only works while `PUBLIC_BASE_URL` is unset, which means local only. PDFs are served at guessable paths under `/files/`, so add signed links or auth for real client data.
