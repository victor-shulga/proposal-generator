# Proposal tracking

Answers the questions a static PDF never can: did they open it, who else did, did they reach the
price, and when is the right moment to follow up. Built for the SEND proposal (it travels alone);
add it to the call deck too when the deck is left behind after the call.

## Pieces

| Piece | Where | What it does |
|---|---|---|
| Worker + D1 | `tracker/` in github.com/victor-shulga/proposal-generator | stores beacons, decides alerts, pings Telegram, optionally raises a CRM signal |
| `scripts/track.js` | pasted inline into the proposal | open, seconds per slide, button clicks; no cookies, no third-party script |
| `scripts/proposal-track.py` | CLI | register a proposal, print the one shared link, print the snippet, read the report |
| Dashboard | `tracker/public/index.html`, served at the Worker root `/` | the same as the CLI with a UI: proposals, who read what, seconds per slide, event feed, new proposal form with links and snippet, archive. Asks for `ADMIN_TOKEN` once, keeps it in that browser |

Config lives outside the repo: `~/.config/proposal-tracker/endpoint` (Worker URL) and
`~/.config/proposal-tracker/admin_token` (the Worker's `ADMIN_TOKEN`).

## Fastest path: upload in the dashboard

Dashboard → «+ Новий пропоузал» → «Завантажити файл»: pick the proposal `.html` (plus its `assets/` folder if it
has images), check the pricing slide the form guessed from the headings, add the expected readers. The Worker stores the files
in R2, serves them at `/p/<id>/` with the snippet and `pt-pricing` injected, and returns ONE shared link and a
«Подивитись» link (`?pt=off`). No Netlify site, no code to paste. Slides are named by their first heading in the
report; any link that leaves the page (mailto, calendar, PDF) counts as a click.

## Per proposal, self-hosted (4 steps)

1. **Mark what matters in the HTML.**
   - Pricing / Investment slide: `<section class="slide" data-track="pricing">`. This name is load-bearing:
     the Worker alerts when a recipient spends 10s+ on it.
   - Other slides worth watching: any `data-track="<name>"` (e.g. `cases`, `faq`), otherwise they show as «слайд N».
   - Every CTA and the PDF cost-breakdown button: `data-track="<label>"` (e.g. `data-track="Book a call"`,
     `data-track="Cost breakdown PDF"`). A click = instant alert.
2. **Register it and get ONE link** (the same for everybody, never one per person):
   ```bash
   scripts/proposal-track.py add <client>-<deal> --url https://<client>-proposals.netlify.app/send-proposal.html \
     --label "<Client> · <deal>" --to "Jane Doe (CEO)" --to "John Roe (CFO)" [--crm <twenty-company-id>]
   ```
   Id: lowercase, digits, dashes. `--to` = people expected to read it.
3. **Paste the snippet** right before `</body>`:
   ```bash
   scripts/proposal-track.py snippet <client>-<deal>   # 2 <meta> tags for <head> + one inline <script>
   ```
4. **Mute your own browser** before checking the live page: open it once with `?pt=off`
   (`?pt=on` undoes it). The snippet is also silent on `file://`, in headless Chrome (verify-deck, PDF export)
   and when `navigator.webdriver` is set, so Step 6 checks never pollute the numbers.

Send ONE link, the clean URL. The rep (or the client's sales team) sends it, not us.

## Who is reading, with one link

The link is addressed to the FIRST person in `--to` («Кому»). The first browser that scrolls past the cover is
recorded as that person. Every later browser alerts as «Ще хтось читає» with its device, city and network, and
buttons under the Telegram message («Це <name>», «Хтось інший», «Це я») name it in one tap; that browser keeps the
name afterwards. «First reader = addressee» is a guess: correct it with the same buttons. Without Telegram, name the
other readers with «Хто це?» in the dashboard; the same name on two rows merges a phone and a laptop.

Opens that never leave the cover are not alerted and share one row «лише обкладинка»: messengers open every link they
deliver, and that looks exactly the same. City comes from Cloudflare and is stored with the reader, so mention
analytics in your privacy notice if you need one. One link creates at most 40 readers. `node --no-warnings test.mjs`
in `tracker/` checks this logic without a network.

`--gate` (or the checkbox) asks for a work email
before the page opens: exact names, one extra step for the buyer. Use it only when the user asks.

## What arrives in Telegram

| Alert | Fires when | Read it as |
|---|---|---|
| 👀 first open | the addressee scrolled past the cover | it landed, nothing more |
| 🔁 came back | new visit after 6h+ of silence | they are weighing it: follow up today |
| 👥 someone else | one more browser reads the same link | a colleague or a second device: tap who it is |
| 💰 reading pricing | pricing slide on screen 10s+ in total | price is being judged: offer the cost breakdown or a call |
| ✅ button | any `data-track` button clicked | act now |

One alert per kind per person per 6h, so a long read does not flood the chat.

## CRM signal (optional)

If the proposal was registered with `--crm <company-id>` and the Worker has `TWENTY_URL` + `TWENTY_KEY`,
the first intent alert (came back, forwarded, pricing, button; not a bare first open) creates one signal
`signalCode=F12`, weight 5, `expiresAt` +14 days, status NEW. Only one open F12 per account at a time.

## Report

```bash
scripts/proposal-track.py report <id>   # per person: visits, devices, total read time, top slides, clicks, who never opened
scripts/proposal-track.py list
```

Use the report as input for `reply-objection-handler` (lost-proposal or ghost follow-up): the slide they
re-read is the objection to answer.

## Honesty rules

- Time is counted only while a slide is ≥50% on screen AND the tab is visible. A tab left open in the
  background counts zero.
- «New device» can be the same person on their phone. Say «схоже, переслали», never «переслали».
- Corporate mail scanners do not run JavaScript, so they do not create fake opens. Link previews in
  Slack/LinkedIn do not either.
- No open ≠ not read: a PDF export or a screenshot shared internally is invisible here.

## Setting up the Worker (once)

Needs Claude Code (or a terminal), Node 18+, a free Cloudflare account. R2 (file storage for the upload path) asks
for a card in Cloudflare once, the free tier (10 GB) covers proposals. The secrets are typed by the user, never by you.

```bash
git clone https://github.com/victor-shulga/proposal-generator.git
cd proposal-generator/tracker
cp wrangler.example.jsonc wrangler.jsonc          # wrangler.jsonc is gitignored
npx wrangler login
npx wrangler d1 create proposal-track             # put the id into wrangler.jsonc
npx wrangler d1 execute proposal-track --remote --file=schema.sql
npx wrangler r2 bucket create proposal-files      # for «Завантажити файл» in the dashboard
npx wrangler secret put ADMIN_TOKEN               # any long random string = the dashboard password
npx wrangler secret put TELEGRAM_BOT_TOKEN        # optional: bot from @BotFather
npx wrangler secret put TELEGRAM_CHAT_ID          # optional: your chat id
npx wrangler secret put TWENTY_KEY                # optional, with TWENTY_URL in vars
./deploy.sh                                      # copies scripts/track.js to public/t.js, then wrangler deploy
```

The dashboard is the Worker root: `https://proposal-track.<account>.workers.dev/`. It asks for `ADMIN_TOKEN` once.
Tell the user to bookmark it. First check: «+ Новий пропоузал» → upload any `.html` → open your own link with
`?pt=off`, then a recipient link in a private window: the open shows in the feed within seconds.

Local UI check without the live token: `.dev.vars` with `ADMIN_TOKEN=<test value>`, `npx wrangler d1 execute <db> --local --file=schema.sql`,
`npx wrangler dev`, seed with POSTs to `/admin/proposals` and `/e`. Archive instead of delete: `POST /admin/archive {id}`.
