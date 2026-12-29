/**
 * Proposal tracker: one Cloudflare Worker + D1.
 *
 * The proposal page (track.js) sends small beacons here: who opened it, how long
 * each slide stayed on screen, which buttons were clicked. The Worker stores them,
 * pings Telegram on the moments worth a follow-up, and, if a CRM is configured,
 * raises a buying signal on the account.
 *
 * Routes
 *   POST /e                      beacon from track.js (text/plain JSON, no preflight)
 *   POST /admin/proposals        register a proposal + recipients   (Bearer ADMIN_TOKEN)
 *   GET  /admin/proposals        list proposals                     (Bearer ADMIN_TOKEN)
 *   GET  /admin/report?p=<id>    per-recipient summary              (Bearer ADMIN_TOKEN)
 *   GET  /admin/alerts           latest alerts, all proposals       (Bearer ADMIN_TOKEN)
 *   POST /admin/archive          {id, archived: true|false}         (Bearer ADMIN_TOKEN)
 *   PUT  /admin/upload?p=<id>&path=<file>   upload one file of a hosted proposal (Bearer ADMIN_TOKEN, R2)
 *   GET  /p/<id>/[path]          hosted proposal; HTML gets the tracking snippet injected
 *   GET  /who                     signed button from a Telegram alert: names a reader in one tap
 *   POST /admin/person           {p, token, who} name a row: "Name, email", or "я" (Bearer ADMIN_TOKEN)
 *   POST /identify               {p, email} -> recipient token, for proposals with one shared link (gate)
 *   GET  /                       dashboard (static, public/; data needs the token)
 *   GET  /health
 *
 * Secrets (all optional except ADMIN_TOKEN)
 *   ADMIN_TOKEN, TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID, TWENTY_KEY
 * Vars
 *   TWENTY_URL (e.g. https://<workspace>.twenty.com/rest), SIGNAL_CODE (default F12)
 */

const REOPEN_GAP_MS = 6 * 3600e3;   // a visit after 6h of silence counts as "came back"
const PRICING_MIN_MS = 10e3;        // pricing slide must stay on screen 10s to count as read
const MAX_BODY = 8192;
const MAX_READERS = 40;             // readers one shared link can create
const EMAIL_IN = /[^\s<>,;()@]+@[^\s<>,;()@]+\.[^\s<>,;()@]{2,}/;
const MAX_FILE = 20 * 1024 * 1024;
const TYPES = {
  html: 'text/html; charset=utf-8', htm: 'text/html; charset=utf-8', css: 'text/css; charset=utf-8',
  js: 'text/javascript; charset=utf-8', json: 'application/json', svg: 'image/svg+xml', png: 'image/png',
  jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif', ico: 'image/x-icon',
  pdf: 'application/pdf', woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf', mp4: 'video/mp4', webm: 'video/webm',
};

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    try {
      if (req.method === 'OPTIONS') return cors(new Response(null, { status: 204 }));
      if (url.pathname === '/health') return json({ ok: true });
      if (url.pathname === '/e' && req.method === 'POST') return cors(await beacon(req, env, ctx));
      if (url.pathname === '/who' && req.method === 'GET') return await whoTap(url, env);
      if (url.pathname === '/identify' && req.method === 'POST') return cors(await identify(req, env));
      if (url.pathname.startsWith('/p/') && req.method === 'GET') return serveHosted(url, env);
      if (url.pathname.startsWith('/admin/')) {
        if (!authed(req, env)) return json({ error: 'unauthorized' }, 401);
        if (url.pathname === '/admin/proposals' && req.method === 'POST') return addProposal(req, env);
        if (url.pathname === '/admin/proposals' && req.method === 'GET') return listProposals(env);
        if (url.pathname === '/admin/report' && req.method === 'GET') return report(env, url.searchParams.get('p'));
        if (url.pathname === '/admin/alerts' && req.method === 'GET') return listAlerts(env);
        if (url.pathname === '/admin/archive' && req.method === 'POST') return archive(req, env);
        if (url.pathname === '/admin/person' && req.method === 'POST') return person(req, env);
        if (url.pathname === '/admin/upload' && req.method === 'PUT') return upload(req, env, url);
      }
      return json({ error: 'not found' }, 404);
    } catch (e) {
      return json({ error: String(e && e.message || e) }, 500);
    }
  },
};

/* ── beacon ──────────────────────────────────────────────────────────────── */

async function beacon(req, env, ctx) {
  const raw = await req.text();
  if (raw.length > MAX_BODY) return new Response(null, { status: 413 });
  let b;
  try { b = JSON.parse(raw); } catch { return new Response(null, { status: 400 }); }

  const p = clean(b.p, 64);
  const proposal = p && await env.DB.prepare('SELECT * FROM proposals WHERE id = ?').bind(p).first();
  // Unknown proposal = someone else's page or a scraper. Drop silently.
  if (!proposal) return new Response(null, { status: 204 });

  const v = clean(b.v, 32) || 'anon';
  let r = clean(b.r, 32) || '';
  const s = clean(b.s, 40) || 'nosession';
  const now = Date.now();
  const country = req.cf && req.cf.country || '';
  const ua = (req.headers.get('user-agent') || '').slice(0, 200);
  const events = Array.isArray(b.ev) ? b.ev.slice(0, 50) : [];

  // A person scrolls past the cover or clicks. Link scanners (LinkedIn opens every link sent in a DM) stay on the
  // cover, so they never become a reader and never alert. n = slides on the page: with one slide, opening is reading.
  const person = events.some(e => (e.t === 'slide' && e.i >= 1) || e.t === 'cta' || (e.t === 'open' && e.n < 2));
  const readBefore = Boolean(await env.DB.prepare(
    "SELECT 1 FROM events WHERE proposal_id = ? AND visitor = ? AND ((type = 'slide' AND slide >= 1) OR type = 'cta') LIMIT 1").bind(p, v).first());
  const shared = !r;
  if (shared) r = await knownReader(env, p, v) || (person ? await addReader(req, env, p, v, ua) : '');
  let recipient = r
    ? await env.DB.prepare('SELECT * FROM recipients WHERE proposal_id = ? AND token = ?').bind(p, r).first()
    : null;
  // a row folded into another person reports under that person
  if (recipient && recipient.alias_of) {
    recipient = await env.DB.prepare('SELECT * FROM recipients WHERE proposal_id = ? AND token = ?')
      .bind(p, recipient.alias_of).first() || recipient;
  }

  const stmts = [];
  const hits = [];   // things that may deserve an alert
  for (const e of events) {
    const type = clean(e.t, 16);
    if (!['open', 'slide', 'cta', 'close'].includes(type)) continue;
    const slide = Number.isInteger(e.i) ? e.i : null;
    const label = clean(e.l, 60);
    const ms = Math.max(0, Math.min(Number(e.ms) || 0, 3600e3));
    stmts.push(env.DB.prepare(
      'INSERT INTO events (proposal_id, recipient, visitor, session, type, slide, label, ms, country, ua, ts) VALUES (?,?,?,?,?,?,?,?,?,?,?)'
    ).bind(p, r, v, s, type, slide, label, ms, country, ua, now));
    hits.push({ type, slide, label, ms });
  }
  if (!stmts.length) return new Response(null, { status: 204 });

  // Read history BEFORE writing, so "first open" and "came back" are decided on the past only.
  const prev = await env.DB.prepare(
    'SELECT MAX(ts) AS last_ts, COUNT(DISTINCT visitor) AS visitors FROM events WHERE proposal_id = ? AND recipient = ? AND session != ?'
  ).bind(p, r, s).first();
  const otherReader = await env.DB.prepare(
    "SELECT 1 FROM events WHERE proposal_id = ? AND recipient = ? AND visitor != ? AND (slide >= 1 OR type = 'cta') LIMIT 1"
  ).bind(p, r, v).first();
  const pricingBefore = await env.DB.prepare(
    "SELECT COALESCE(SUM(ms),0) AS ms FROM events WHERE proposal_id = ? AND recipient = ? AND type = 'slide' AND label = 'pricing'"
  ).bind(p, r).first();

  await env.DB.batch(stmts);
  if (recipient && recipient.owner) return new Response(null, { status: 204 });   // the author reading: no alerts

  const who = recipient ? recipient.name : 'Хтось';
  const title = proposal.label || proposal.id;
  const alerts = [];   // [kind, text, buttons]
  const place = [device(ua), clean(req.cf?.city, 40) || country, clean(req.cf?.asOrganization, 40)].filter(Boolean).join(' · ');

  if (person && !readBefore) {
    const buttons = shared && r ? await whoButtons(req, env, p, r, recipient.token) : null;
    const unnamed = shared && (!recipient || recipient.token === v);
    if (unnamed && (await expected(env, p)).length) {
      alerts.push(['new_device', `👥 Ще хтось читає «${title}»\n${place}\nКолега або другий пристрій. Хто це?`, buttons]);
    } else if (otherReader) {
      alerts.push(['new_device', `📨 «${title}» читають з лінка ${who} на новому пристрої\n${place}`, buttons]);
    } else {
      alerts.push(['first_open', `👀 ${who} читає «${title}»\n${place}`, buttons]);
    }
  } else if (readBefore && hits.some(h => h.type === 'open') && prev?.last_ts && now - prev.last_ts > REOPEN_GAP_MS) {
    alerts.push(['reopen', `🔁 ${who} знову читає «${title}» (востаннє ${ago(now - prev.last_ts)} тому)`]);
  }

  const pricingNow = hits.filter(h => h.type === 'slide' && h.label === 'pricing').reduce((a, h) => a + h.ms, 0);
  if (pricingBefore.ms < PRICING_MIN_MS && pricingBefore.ms + pricingNow >= PRICING_MIN_MS) {
    alerts.push(['pricing', `💰 ${who} читає ціни в «${title}» (${Math.round((pricingBefore.ms + pricingNow) / 1000)} с)`]);
  }

  for (const h of hits.filter(h => h.type === 'cta')) {
    alerts.push([`cta:${h.label || '?'}`, `✅ ${who}: натиснуто «${h.label || 'кнопку'}» у «${title}»`]);
  }

  ctx.waitUntil(fire(env, proposal, r, alerts, now));
  return new Response(null, { status: 204 });
}

// One shared link, addressed to the first person in the list. The first browser that really reads is that
// person; every later browser is a separate reader ("Читач 2 · iPhone · Lviv") until named with a button.
// shortcut: "first reader = addressee" is a guess; the alert buttons and «Хто це?» correct it.
async function knownReader(env, p, v) {
  if (v.length <= 8) return '';   // 8 chars = a personal token; a browser id is longer
  return await env.DB.prepare('SELECT 1 FROM recipients WHERE proposal_id = ? AND token = ?').bind(p, v).first() ? v : '';
}

async function addReader(req, env, p, v, ua) {
  if (v.length <= 8) return '';
  const { n } = await env.DB.prepare(
    'SELECT COUNT(*) AS n FROM recipients WHERE proposal_id = ? AND length(token) > 8').bind(p).first();
  if (n >= MAX_READERS) return '';   // a public endpoint: cap how many readers (and alerts) one link can mint
  const first = (await expected(env, p))[0];
  const taken = first && await env.DB.prepare(
    `SELECT 1 FROM recipients WHERE proposal_id = ? AND alias_of = ?
     UNION SELECT 1 FROM events WHERE proposal_id = ? AND recipient = ? LIMIT 1`).bind(p, first.token, p, first.token).first();
  const name = [`Читач ${n + 1}`, device(ua), clean(req.cf?.city, 40)].filter(Boolean).join(' · ');
  await env.DB.batch([
    env.DB.prepare('INSERT OR IGNORE INTO recipients (proposal_id, token, name, alias_of, created_ts) VALUES (?,?,?,?,?)')
      .bind(p, v, name, first && !taken ? first.token : null, Date.now()),
    // the cover this browser saw before it proved to be a person
    env.DB.prepare("UPDATE events SET recipient = ? WHERE proposal_id = ? AND visitor = ? AND recipient = ''").bind(v, p, v),
  ]);
  return v;
}

// people named when the proposal was registered, the addressee first
async function expected(env, p) {
  return (await env.DB.prepare(
    `SELECT token, name FROM recipients WHERE proposal_id = ? AND length(token) <= 8 AND alias_of IS NULL
       AND COALESCE(owner, 0) = 0 ORDER BY rowid LIMIT 4`).bind(p).all()).results;
}

// Buttons under an alert: signed links, so naming a reader takes one tap and needs no Telegram webhook.
async function whoButtons(req, env, p, v, current) {
  const base = new URL(req.url).origin;
  const link = async to => `${base}/who?${new URLSearchParams({ p, t: v, to, k: await sign(env, [p, v, to].join('|')) })}`;
  const rows = [];
  for (const x of await expected(env, p)) if (x.token !== current) rows.push([{ text: `Це ${x.name}`.slice(0, 60), url: await link(x.token) }]);
  rows.push([{ text: 'Хтось інший', url: await link('other') }, { text: 'Це я', url: await link('me') }]);
  return rows;
}

async function sign(env, text) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(env.ADMIN_TOKEN), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(text)));
  return Array.from(mac, x => x.toString(16).padStart(2, '0')).join('');
}

async function whoTap(url, env) {
  const [p, t, to, k] = ['p', 't', 'to', 'k'].map(x => clean(url.searchParams.get(x), 64) || '');
  if (!env.ADMIN_TOKEN || k !== await sign(env, [p, t, to].join('|'))) return new Response('Not found', { status: 404 });
  const row = await env.DB.prepare('SELECT * FROM recipients WHERE proposal_id = ? AND token = ?').bind(p, t).first();
  const target = to !== 'other' && to !== 'me' && await env.DB.prepare(
    'SELECT * FROM recipients WHERE proposal_id = ? AND token = ?').bind(p, to).first();
  if (!row || (!target && to !== 'other' && to !== 'me')) return new Response('Not found', { status: 404 });
  await env.DB.prepare('UPDATE recipients SET alias_of = ?, owner = ? WHERE proposal_id = ? AND token = ?')
    .bind(target ? target.token : null, to === 'me' ? 1 : null, p, t).run();
  const said = target ? `Записано: це ${target.name}` : to === 'me' ? 'Записано: це ви, сповіщень не буде' : `Записано окремо: ${row.name}`;
  const esc = x => x.replace(/[&<>"]/g, c => `&#${c.charCodeAt(0)};`);
  return new Response(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Трекер</title>
<body style="font:600 20px/1.4 system-ui;padding:48px 24px;text-align:center;color:#161513">${esc(said)}`,
    { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' } });
}

function device(ua) {
  const hit = [[/iPhone/, 'iPhone'], [/iPad/, 'iPad'], [/Android/, 'Android'], [/Macintosh/, 'Mac'], [/Windows/, 'Windows'], [/Linux/, 'Linux']]
    .find(([re]) => re.test(ua));
  return hit ? hit[1] : null;
}

// One alert per kind per recipient per 6h, so a long read does not spam the chat.
async function fire(env, proposal, r, alerts, now) {
  let sent = 0;
  for (const [kind, text, buttons] of alerts) {
    const last = await env.DB.prepare(
      'SELECT ts FROM alerts WHERE proposal_id = ? AND recipient = ? AND kind = ? ORDER BY ts DESC LIMIT 1'
    ).bind(proposal.id, r, kind).first();
    if (last && now - last.ts < REOPEN_GAP_MS) continue;
    await env.DB.prepare('INSERT INTO alerts (proposal_id, recipient, kind, ts) VALUES (?,?,?,?)')
      .bind(proposal.id, r, kind, now).run();
    await telegram(env, text, buttons);
    sent++;
  }
  // A CRM signal only for intent, not for a first glance: came back, forwarded, read pricing, clicked.
  if (sent && alerts.some(([k]) => k !== 'first_open')) await crmSignal(env, proposal, alerts);
}

/* ── integrations ────────────────────────────────────────────────────────── */

async function telegram(env, text, buttons) {
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) return;
  await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: env.TELEGRAM_CHAT_ID, text, disable_web_page_preview: true,
      ...(buttons ? { reply_markup: { inline_keyboard: buttons } } : {}) }),
  }).catch(() => {});
}

// Twenty CRM: one open signal per account. Skipped when the proposal has no company id.
async function crmSignal(env, proposal, alerts) {
  if (!env.TWENTY_KEY || !env.TWENTY_URL || !proposal.crm_company_id) return;
  const code = env.SIGNAL_CODE || 'F12';
  const base = env.TWENTY_URL.replace(/\/$/, '');
  const tw = (path, init = {}) => fetch(base + path, {
    ...init,
    headers: {
      Authorization: `Bearer ${env.TWENTY_KEY}`,
      'Content-Type': 'application/json',
      'User-Agent': 'curl/8.4.0',   // Cloudflare in front of Twenty blocks unknown clients
    },
  }).then(r => r.ok ? r.json() : null).catch(() => null);

  const f = encodeURIComponent(`companyId[eq]:${proposal.crm_company_id},signalCode[eq]:${code},status[eq]:NEW`);
  const open = await tw(`/signals?filter=${f}&limit=1`);
  if (open === null || open?.data?.signals?.length) return;   // API down, or already in the queue

  const what = alerts.filter(([k]) => k !== 'first_open').map(([, t]) => t.split('\n')[0].replace(/^\S+\s/, '')).join('; ');
  const now = new Date();
  await tw('/signals', {
    method: 'POST',
    body: JSON.stringify({
      name: `${proposal.label || proposal.id}: ${what}`.slice(0, 250),
      signalCode: code,
      action: 'OTHER',
      signalType: 'SITE_VISIT',
      source: 'SITE',
      status: 'NEW',
      weight: 5,
      detectedAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + 14 * 864e5).toISOString().slice(0, 10),
      companyId: proposal.crm_company_id,
      evidence: proposal.url ? { primaryLinkLabel: 'proposal', primaryLinkUrl: proposal.url } : undefined,
    }),
  });
}

/* ── admin ───────────────────────────────────────────────────────────────── */

async function addProposal(req, env) {
  const b = await req.json();
  const id = clean(b.id, 64);
  if (!id || !/^[a-z0-9][a-z0-9-]*$/.test(id)) return json({ error: 'id: lowercase letters, digits, dashes' }, 400);
  const now = Date.now();
  await env.DB.prepare(
    `INSERT INTO proposals (id, label, url, crm_company_id, created_ts, pricing_slide, gate) VALUES (?,?,?,?,?,?,?)
     ON CONFLICT(id) DO UPDATE SET label = excluded.label, url = excluded.url, crm_company_id = excluded.crm_company_id,
       pricing_slide = COALESCE(excluded.pricing_slide, proposals.pricing_slide),
       gate = COALESCE(excluded.gate, proposals.gate)`
  ).bind(id, clean(b.label, 120), clean(b.url, 300), clean(b.crm_company_id, 64), now,
         Number.isInteger(b.pricing_slide) ? b.pricing_slide : null,
         typeof b.gate === 'boolean' ? (b.gate ? 1 : 0) : null).run();

  const out = [];
  for (const line of (Array.isArray(b.recipients) ? b.recipients : []).slice(0, 50)) {
    // "Jane Doe (CEO), jane@acme.com": the email lets the gate form find this person later
    const { name: n, email } = parseWho(line);
    if (!n) continue;
    // a gate visitor already saved under this email becomes this person instead of a second row
    let row = await env.DB.prepare(
      'SELECT token FROM recipients WHERE proposal_id = ? AND alias_of IS NULL AND (name = ? OR (? IS NOT NULL AND (email = ? OR name = ?)))'
    ).bind(id, n, email, email, email).first();
    if (!row) {
      row = { token: token(8) };
      await env.DB.prepare('INSERT INTO recipients (proposal_id, token, name, email, created_ts) VALUES (?,?,?,?,?)')
        .bind(id, row.token, n, email, now).run();
    } else if (email) {
      await env.DB.prepare('UPDATE recipients SET name = ?, email = ? WHERE proposal_id = ? AND token = ?')
        .bind(n, email, id, row.token).run();
    }
    out.push({ name: n, token: row.token });
  }
  return json({ ok: true, id, recipients: out });
}

// "Jane Doe (CEO), jane@acme.com" -> {name, email}; a line with only an email names the person by it.
function parseWho(line) {
  const raw = clean(line, 200);
  if (!raw) return { name: null, email: null };
  const m = raw.match(EMAIL_IN);
  const email = m ? m[0].toLowerCase() : null;
  const name = (m ? raw.replace(m[0], ' ').replace(/[<>,;]|\(\s*\)/g, ' ').replace(/\s+/g, ' ').trim() : raw).slice(0, 80) || email;
  return { name, email };
}

// Name a row from the dashboard. If the name or email is already another person on this proposal,
// the row folds into that person (alias_of): the old link keeps working and reports under them.
// "я" marks the author: no alerts, and the gate stops asking that email on every proposal.
async function person(req, env) {
  const b = await req.json();
  const p = clean(b.p, 64), tok = clean(b.token, 32);
  const row = p && tok && await env.DB.prepare('SELECT * FROM recipients WHERE proposal_id = ? AND token = ?').bind(p, tok).first();
  if (!row) return json({ error: 'unknown person' }, 404);
  const raw = clean(b.who, 200) || '';
  const ownEmail = row.email || ((row.name.match(EMAIL_IN) || [])[0] || '').toLowerCase() || null;

  let target = null, name = null, email = null;
  if (/^(я|me)$/i.test(raw)) {
    if (ownEmail) await env.DB.prepare('INSERT OR IGNORE INTO owner_emails (email) VALUES (?)').bind(ownEmail).run();
    target = await env.DB.prepare(
      'SELECT * FROM recipients WHERE proposal_id = ? AND owner = 1 AND alias_of IS NULL AND token != ?').bind(p, tok).first();
    if (!target) {
      await env.DB.prepare("UPDATE recipients SET owner = 1, name = 'Я (автор)', email = COALESCE(email, ?) WHERE proposal_id = ? AND token = ?")
        .bind(ownEmail, p, tok).run();
      return json({ ok: true, token: tok });
    }
  } else {
    ({ name, email } = parseWho(raw));
    if (!name) return json({ error: 'who: "Name, email" or "я"' }, 400);
    target = await env.DB.prepare(
      `SELECT * FROM recipients WHERE proposal_id = ? AND token != ? AND alias_of IS NULL
         AND (name = ? OR (? IS NOT NULL AND (email = ? OR name = ?)))`).bind(p, tok, name, email, email, email).first();
    if (!target) {
      await env.DB.prepare('UPDATE recipients SET name = ?, email = COALESCE(?, email) WHERE proposal_id = ? AND token = ?')
        .bind(name, email || ownEmail, p, tok).run();
      return json({ ok: true, token: tok });
    }
  }
  // fold this row (and anything already folded into it) into the target person
  const keepName = !name || name === email ? target.name : name;
  await env.DB.batch([
    env.DB.prepare('UPDATE recipients SET alias_of = ? WHERE proposal_id = ? AND (token = ? OR alias_of = ?)').bind(target.token, p, tok, tok),
    env.DB.prepare('UPDATE recipients SET name = ?, email = COALESCE(email, ?, ?) WHERE proposal_id = ? AND token = ?')
      .bind(keepName, email, ownEmail, p, target.token),
  ]);
  return json({ ok: true, token: target.token, merged: true });
}

// events of the author (or of a row folded into the author) do not count as the client's actions
const NOT_OWNER = `COALESCE(r.owner, 0) = 0
  AND COALESCE((SELECT o.owner FROM recipients o WHERE o.proposal_id = r.proposal_id AND o.token = r.alias_of), 0) = 0`;

async function listProposals(env) {
  const { results } = await env.DB.prepare(
    `SELECT p.id, p.label, p.url, p.crm_company_id, p.created_ts, COALESCE(p.archived, 0) AS archived, p.pricing_slide, p.hosted, COALESCE(p.gate, 0) AS gate,
            (SELECT MAX(ts) FROM events e WHERE e.proposal_id = p.id) AS last_seen,
            (SELECT COUNT(DISTINCT session) FROM events e WHERE e.proposal_id = p.id) AS sessions,
            (SELECT COUNT(*) FROM recipients r WHERE r.proposal_id = p.id AND r.alias_of IS NULL AND COALESCE(r.owner, 0) = 0) AS recipients,
            (SELECT COUNT(DISTINCT COALESCE(r.alias_of, r.token)) FROM events e
               JOIN recipients r ON r.proposal_id = e.proposal_id AND r.token = e.recipient
              WHERE e.proposal_id = p.id AND COALESCE(r.owner, 0) = 0
                AND COALESCE((SELECT o.owner FROM recipients o WHERE o.proposal_id = r.proposal_id AND o.token = r.alias_of), 0) = 0) AS opened,
            (SELECT COUNT(DISTINCT a.recipient) FROM alerts a WHERE a.proposal_id = p.id AND a.kind = 'reopen') AS returned,
            (SELECT COUNT(DISTINCT a.recipient) FROM alerts a WHERE a.proposal_id = p.id AND a.kind = 'pricing') AS pricing,
            (SELECT COUNT(DISTINCT a.recipient) FROM alerts a WHERE a.proposal_id = p.id AND a.kind = 'new_device') AS forwarded,
            (SELECT COUNT(*) FROM alerts a WHERE a.proposal_id = p.id AND a.kind LIKE 'cta:%') AS clicks,
            (SELECT COUNT(DISTINCT COALESCE(r.alias_of, e.recipient)) FROM events e
               LEFT JOIN recipients r ON r.proposal_id = e.proposal_id AND r.token = e.recipient
              WHERE e.proposal_id = p.id AND e.type = 'cta' AND ${NOT_OWNER}) AS cta_people,
            (SELECT GROUP_CONCAT(label || '|' || n, char(10)) FROM (
               SELECT e.label, COUNT(*) AS n FROM events e
                 LEFT JOIN recipients r ON r.proposal_id = e.proposal_id AND r.token = e.recipient
                WHERE e.proposal_id = p.id AND e.type = 'cta' AND ${NOT_OWNER} GROUP BY e.label)) AS cta_labels,
            (SELECT MAX(ts) FROM alerts a WHERE a.proposal_id = p.id AND a.kind != 'first_open') AS last_intent
       FROM proposals p ORDER BY COALESCE(last_seen, p.created_ts) DESC`
  ).all();
  return json({ proposals: results });
}

async function listAlerts(env) {
  const { results } = await env.DB.prepare(
    `SELECT a.proposal_id, a.recipient, a.kind, a.ts, p.label, COALESCE(o.name, r.name) AS name
       FROM alerts a
       JOIN proposals p ON p.id = a.proposal_id AND COALESCE(p.archived, 0) = 0
       LEFT JOIN recipients r ON r.proposal_id = a.proposal_id AND r.token = a.recipient
       LEFT JOIN recipients o ON o.proposal_id = r.proposal_id AND o.token = r.alias_of
      ORDER BY a.ts DESC LIMIT 60`
  ).all();
  return json({ alerts: results });
}

// Archive instead of delete: the history stays, the proposal leaves the dashboard.
async function archive(req, env) {
  const b = await req.json();
  const id = clean(b.id, 64);
  const res = await env.DB.prepare('UPDATE proposals SET archived = ? WHERE id = ?').bind(b.archived === false ? 0 : 1, id).run();
  return json({ ok: res.meta.changes === 1, id });
}

async function report(env, p) {
  if (!p) return json({ error: 'p required' }, 400);
  const proposal = await env.DB.prepare('SELECT * FROM proposals WHERE id = ?').bind(p).first();
  if (!proposal) return json({ error: 'unknown proposal' }, 404);
  const { results: recips } = await env.DB.prepare(
    'SELECT token, name, email, COALESCE(owner, 0) AS owner FROM recipients WHERE proposal_id = ? AND alias_of IS NULL').bind(p).all();
  // events of a folded row count for the person it was folded into
  const E = `(SELECT COALESCE(r.alias_of, e.recipient) AS recipient, e.session, e.visitor, e.ts, e.ms, e.type, e.slide, e.label, e.country FROM events e
               LEFT JOIN recipients r ON r.proposal_id = e.proposal_id AND r.token = e.recipient WHERE e.proposal_id = ?)`;
  const { results: people } = await env.DB.prepare(
    `SELECT recipient, COUNT(DISTINCT session) AS sessions, COUNT(DISTINCT visitor) AS devices,
            MIN(ts) AS first_ts, MAX(ts) AS last_ts,
            SUM(CASE WHEN type = 'slide' THEN ms ELSE 0 END) AS read_ms,
            GROUP_CONCAT(DISTINCT country) AS countries
       FROM ${E} GROUP BY recipient`
  ).bind(p).all();
  const { results: slides } = await env.DB.prepare(
    `SELECT recipient, slide, label, SUM(ms) AS ms FROM ${E}
      WHERE type = 'slide' GROUP BY recipient, slide, label ORDER BY recipient, slide`
  ).bind(p).all();
  const { results: ctas } = await env.DB.prepare(
    `SELECT recipient, label, COUNT(*) AS n, MAX(ts) AS last_ts FROM ${E}
      WHERE type = 'cta' GROUP BY recipient, label`
  ).bind(p).all();

  const names = Object.fromEntries(recips.map(x => [x.token, x.name]));
  const rows = people.map(x => ({
    ...x,
    recipient: names[x.recipient] || (x.recipient ? `? (${x.recipient})` : '(лише обкладинка, часто автоперевірка посилання)'),
    token: x.recipient,
    slides: slides.filter(s => s.recipient === x.recipient).map(({ slide, label, ms }) => ({ slide, label, ms })),
    ctas: ctas.filter(c => c.recipient === x.recipient).map(({ label, n, last_ts }) => ({ label, n, last_ts })),
  }));
  const silent = recips.filter(x => !people.some(y => y.recipient === x.token)).map(x => x.name);
  return json({ proposal, recipients: recips, viewers: rows, not_opened: silent });
}

/* ── one shared link: ask for a work email before the proposal opens ─────── */

// The sender cannot send a personal link per person, so the page asks once for a work email
// and that email becomes the recipient. Forwarded copies get their own name the same way.
async function identify(req, env) {
  if (Number(req.headers.get('content-length') || 0) > MAX_BODY) return json({ error: 'too large' }, 413);
  let b;
  try { b = JSON.parse(await req.text()); } catch (_) { return json({ error: 'bad json' }, 400); }
  const p = clean(b.p, 64);
  const email = (clean(b.email, 120) || '').toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return json({ error: 'email' }, 400);
  const proposal = p && await env.DB.prepare(
    'SELECT id FROM proposals WHERE id = ? AND COALESCE(gate, 0) = 1 AND COALESCE(archived, 0) = 0').bind(p).first();
  if (!proposal) return json({ error: 'not found' }, 404);
  // a person added by name with their email gets their own row, not a new one under the email
  if (await env.DB.prepare('SELECT 1 FROM owner_emails WHERE email = ?').bind(email).first()) return json({ owner: true });
  let row = await env.DB.prepare(
    'SELECT COALESCE(alias_of, token) AS token FROM recipients WHERE proposal_id = ? AND (email = ? OR name = ?) ORDER BY alias_of IS NOT NULL').bind(p, email, email).first();
  if (!row) {
    const n = await env.DB.prepare('SELECT COUNT(*) AS n FROM recipients WHERE proposal_id = ?').bind(p).first();
    if (n.n >= 300) return json({ error: 'limit' }, 429);   // a public endpoint: cap how many names one link can mint
    row = { token: token(8) };
    await env.DB.prepare('INSERT INTO recipients (proposal_id, token, name, email, created_ts) VALUES (?,?,?,?,?)')
      .bind(p, row.token, email, email, Date.now()).run();
  }
  return json({ r: row.token });
}

// Runs in <head> of a gated proposal: a known visitor goes straight in with their token,
// a new one sees the page blurred under a one-field form. The owner (?pt=off) is never asked.
const GATE_CSS = 'html.pt-locked body>*:not(#pt-gate){filter:blur(16px);pointer-events:none;user-select:none}' +
  '#pt-gate{position:fixed;inset:0;z-index:2147483647;display:flex;align-items:center;justify-content:center;background:rgba(255,255,255,.55);font-family:Inter,system-ui,-apple-system,sans-serif}' +
  '#pt-gate form{background:#fff;border:1px solid #E8E6E1;border-radius:16px;padding:28px;width:min(420px,calc(100vw - 32px));box-shadow:0 20px 60px rgba(0,0,0,.12);display:flex;flex-direction:column;gap:10px}' +
  '#pt-gate b{font-size:20px;line-height:1.25;color:#161513}#pt-gate p{margin:0;font-size:14px;line-height:1.45;color:#6C6A64}' +
  '#pt-gate input{font-size:16px;padding:12px;border:1px solid #E8E6E1;border-radius:10px}' +
  '#pt-gate button{font-size:16px;font-weight:700;padding:12px;border:0;border-radius:10px;background:#161513;color:#fff;cursor:pointer}' +
  '#pt-gate small{color:#C24235;min-height:16px;font-size:13px}';
const GATE_JS = `(function(){
var q=new URLSearchParams(location.search),id=(document.querySelector('meta[name="pt-id"]')||{}).content,k='pt_r_'+id;
function ls(a,b){try{if(b===undefined)return localStorage.getItem(a);localStorage.setItem(a,b)}catch(e){return null}}
if(!id||q.get('pt')==='off'||ls('pt_owner')==='1')return;
function go(r){q.set('r',r);location.replace(location.pathname+'?'+q.toString()+location.hash)}
var r=q.get('r');if(r){ls(k,r);return}
var saved=ls(k);if(saved){go(saved);return}
document.documentElement.classList.add('pt-locked');
var uk=(document.documentElement.lang||'').indexOf('uk')===0;
var T=uk?{h:'Вкажіть робочу пошту, щоб відкрити',p:'Пошта потрібна один раз, щоб автор знав, кому відповідати на запитання.',b:'Відкрити',e:'Перевірте пошту і спробуйте ще раз'}
:{h:'Enter your work email to open',p:'Asked once, so the author knows whom to answer.',b:'Open',e:'Check the email and try again'};
document.addEventListener('DOMContentLoaded',function(){
var d=document.createElement('div');d.id='pt-gate';
d.innerHTML='<form novalidate><b></b><p></p><input type="email" required autocomplete="email" placeholder="name@company.com"><button type="submit"></button><small></small></form>';
d.querySelector('b').textContent=T.h;d.querySelector('p').textContent=T.p;d.querySelector('button').textContent=T.b;
document.body.appendChild(d);
var f=d.querySelector('form'),i=f.querySelector('input'),m=f.querySelector('small');i.focus();
i.addEventListener('keydown',function(e){e.stopPropagation()});
f.addEventListener('submit',function(ev){ev.preventDefault();m.textContent='';
fetch('/identify',{method:'POST',headers:{'Content-Type':'text/plain'},body:JSON.stringify({p:id,email:i.value})})
.then(function(x){return x.json()}).then(function(j){if(j.owner){ls('pt_owner','1');location.reload();return}if(!j.r){m.textContent=T.e;return}ls(k,j.r);go(j.r)})
.catch(function(){m.textContent=T.e})});
});
})();`;

/* ── hosted proposals (R2) ───────────────────────────────────────────────── */

// The dashboard uploads the proposal file(s); the Worker serves them at /p/<id>/ and injects
// the tracking snippet, so the proposal needs no Netlify site and no manual code paste.
async function upload(req, env, url) {
  const id = clean(url.searchParams.get('p'), 64);
  const proposal = id && await env.DB.prepare('SELECT id FROM proposals WHERE id = ?').bind(id).first();
  if (!proposal) return json({ error: 'register the proposal first' }, 400);
  const path = safePath(url.searchParams.get('path') || 'index.html');
  if (!path) return json({ error: 'bad path' }, 400);
  const len = Number(req.headers.get('content-length') || 0);
  if (len > MAX_FILE) return json({ error: 'file over 20 MB' }, 413);
  const ext = path.split('.').pop().toLowerCase();
  await env.FILES.put(`${id}/${path}`, req.body, { httpMetadata: { contentType: TYPES[ext] || 'application/octet-stream' } });
  if (path === 'index.html') {
    const base = `${url.origin}/p/${id}/`;
    await env.DB.prepare('UPDATE proposals SET hosted = 1, url = ? WHERE id = ?').bind(base, id).run();
  }
  return json({ ok: true, id, path });
}

async function serveHosted(url, env) {
  const m = url.pathname.match(/^\/p\/([a-z0-9][a-z0-9-]*)(\/.*)?$/);
  if (!m) return new Response('Not found', { status: 404 });
  const id = m[1];
  if (!m[2]) return Response.redirect(`${url.origin}/p/${id}/${url.search}`, 301);   // relative asset paths need the slash
  let path = safePath(decodeURIComponent(m[2].slice(1)) || 'index.html');
  if (!path) return new Response('Not found', { status: 404 });
  if (path.endsWith('/')) path += 'index.html';
  const obj = await env.FILES.get(`${id}/${path}`);
  if (!obj) return new Response('Not found', { status: 404 });
  const headers = new Headers({
    'Content-Type': obj.httpMetadata?.contentType || 'application/octet-stream',
    'X-Robots-Tag': 'noindex, nofollow',
    'Cache-Control': 'private, max-age=60',
    'Referrer-Policy': 'no-referrer',
  });
  if (!headers.get('Content-Type').startsWith('text/html')) return new Response(obj.body, { headers });

  const proposal = await env.DB.prepare('SELECT pricing_slide, gate FROM proposals WHERE id = ?').bind(id).first();
  const snippet = await (await env.ASSETS.fetch(new Request(`${url.origin}/t.js`))).text();
  const metas = `<meta name="pt-endpoint" content="${url.origin}"><meta name="pt-id" content="${id}">` +
    (Number.isInteger(proposal?.pricing_slide) ? `<meta name="pt-pricing" content="${proposal.pricing_slide}">` : '') +
    '<meta name="robots" content="noindex,nofollow">' +
    (proposal?.gate ? `<meta name="pt-gate" content="1"><style>${GATE_CSS}</style><script>${GATE_JS}</script>` : '');
  const res = new Response(obj.body, { headers });
  return new HTMLRewriter()
    .on('head', { element(el) { el.append(metas, { html: true }); } })
    .on('body', { element(el) { el.append(`<script>${snippet}</script>`, { html: true }); } })
    .transform(res);
}

function safePath(p) {
  if (p === null || p === undefined) return null;
  const s = String(p).replace(/\\/g, '/').replace(/^\/+/, '');
  if (s.split('/').some(seg => seg === '..' || seg.startsWith('.'))) return null;
  return s.slice(0, 300);
}

/* ── helpers ─────────────────────────────────────────────────────────────── */

function authed(req, env) {
  const h = req.headers.get('authorization') || '';
  return Boolean(env.ADMIN_TOKEN) && h === `Bearer ${env.ADMIN_TOKEN}`;
}

function clean(x, max) {
  if (x === undefined || x === null) return null;
  const s = String(x).trim().replace(/[\u0000-\u001f]/g, '');
  return s ? s.slice(0, max) : null;
}

function token(n) {
  const a = 'abcdefghijkmnpqrstuvwxyz23456789';
  const bytes = crypto.getRandomValues(new Uint8Array(n));
  return Array.from(bytes, b => a[b % a.length]).join('');
}

function ago(ms) {
  const h = ms / 3600e3;
  return h < 48 ? `${Math.round(h)} год` : `${Math.round(h / 24)} дн`;
}

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj, null, 2), {
    status, headers: { 'Content-Type': 'application/json; charset=utf-8' },
  });
}

function cors(res) {
  const h = new Headers(res.headers);
  h.set('Access-Control-Allow-Origin', '*');
  h.set('Access-Control-Allow-Methods', 'POST, OPTIONS');
  h.set('Access-Control-Allow-Headers', 'Content-Type');
  return new Response(res.body, { status: res.status, headers: h });
}
