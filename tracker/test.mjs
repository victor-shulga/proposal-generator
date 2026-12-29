// node --no-warnings test.mjs : reader recognition on one shared link, in memory, no network.
import { DatabaseSync } from 'node:sqlite'; import fs from 'node:fs'; import assert from 'node:assert';
const here = new URL('.', import.meta.url);
const db = new DatabaseSync(':memory:'); db.exec(fs.readFileSync(new URL('schema.sql', here), 'utf8'));
const st = (q, a = []) => ({ bind: (...x) => st(q.replace(/\?\d+/g, '?'), x), first: async () => db.prepare(q).get(...a) ?? null,
  all: async () => ({ results: db.prepare(q).all(...a) }), run: async () => ({ meta: { changes: Number(db.prepare(q).run(...a).changes) } }) });
const env = { ADMIN_TOKEN: 'x', TELEGRAM_BOT_TOKEN: 't', TELEGRAM_CHAT_ID: '1', DB: { prepare: q => st(q), batch: async l => { for (const s of l) await s.run(); } } };
const sent = []; globalThis.fetch = async (u, o) => { sent.push(JSON.parse(o.body)); return new Response('{}'); };
const w = (await import('./src/worker.js')).default; const jobs = [];
const go = (path, o) => w.fetch(Object.defineProperty(new Request('http://h' + path, o), 'cf', { value: o?.cf || {} }), env, { waitUntil: p => jobs.push(p) });
const adm = async (m, p, b) => (await go(p, { method: m, headers: { authorization: 'Bearer x' }, body: b && JSON.stringify(b) })).json();
const ev = async (ua, v, s, ev, city, r = '') => { const n = sent.length;
  const x = await go('/e', { method: 'POST', headers: { 'user-agent': ua }, body: JSON.stringify({ p: 't', r, v, s, ev }), cf: { country: 'UA', city } });
  assert.equal(x.status, 204); await Promise.all(jobs); return sent.slice(n); };
const rep = async () => { const r = await adm('GET', '/admin/report?p=t'); return Object.fromEntries(r.viewers.map(v => [v.recipient, v.devices])); };
const open = { t: 'open', n: 22 }, cover = { t: 'slide', i: 0, ms: 9000 }, read = { t: 'slide', i: 3, ms: 5000 };
const WIN = 'Mozilla (Windows NT 10.0)', MAC = 'Mozilla (Macintosh)', IPH = 'Mozilla (iPhone)';
const reg = await adm('POST', '/admin/proposals', { id: 't', label: 'T', url: 'http://x/', recipients: ['Anna (CMO)', 'Bob (CEO)'] });

assert.equal((await ev(WIN, 'scanner000001', 's0', [open, cover], 'Ashburn')).length, 0);           // link scanner: silent
assert.equal((await ev(MAC, 'annamac000001', 's1', [open, cover], 'Lviv')).length, 0);              // cover only so far
let m = await ev(MAC, 'annamac000001', 's1', [read], 'Lviv');
assert.equal(m.length, 1); assert.match(m[0].text, /^👀 Anna \(CMO\) читає «T»\nMac · Lviv/);        // first person = addressee
assert.equal((await ev(MAC, 'annamac000001', 's1', [read], 'Lviv')).length, 0);
m = await ev(IPH, 'bobphone00001', 's2', [open, read], 'Kyiv');
assert.match(m[0].text, /^👥 Ще хтось читає «T»\niPhone · Kyiv/);
const btn = m[0].reply_markup.inline_keyboard.flat(); assert.deepEqual(btn.map(b => b.text), ['Це Anna (CMO)', 'Це Bob (CEO)', 'Хтось інший', 'Це я']);
const tap = t => go(btn.find(b => b.text === t).url.replace('http://h', ''), {});
assert.equal((await go(btn[1].url.replace('http://h', '').replace(/k=./, 'k=z'), {})).status, 404);  // forged link
assert.match(await (await tap('Це Bob (CEO)')).text(), /це Bob/);
assert.deepEqual(await rep(), { '(лише обкладинка, часто автоперевірка посилання)': 1, 'Anna (CMO)': 1, 'Bob (CEO)': 1 });
await tap('Це Anna (CMO)'); assert.equal((await rep())['Anna (CMO)'], 2);                            // can be changed
await tap('Це я'); assert.equal((await ev(IPH, 'bobphone00001', 's3', [open, { t: 'cta', l: 'x' }], 'Kyiv')).length, 0);  // the author: silent
await tap('Хтось інший'); m = await ev(IPH, 'bobphone00001', 's4', [{ t: 'cta', l: 'Call' }], 'Kyiv'); assert.match(m[0].text, /Читач 2 · iPhone · Kyiv: натиснуто «Call»/);
db.prepare('UPDATE events SET ts = ts - 30000000').run();
m = await ev(MAC, 'annamac000001', 's5', [open], 'Lviv'); assert.match(m[0].text, /^🔁 Anna \(CMO\) знову читає/);
m = await ev(MAC, 'oldlink000001', 's6', [open, read], 'Lviv', reg.recipients[1].token); assert.match(m[0].text, /^👀 Bob \(CEO\) читає/);  // old ?r= link
for (let i = 0; i < 60; i++) await ev(MAC, 'flood00000000' + i, 'f' + i, [open, read], 'X');
assert.equal(db.prepare('SELECT COUNT(*) n FROM recipients WHERE length(token) > 8').get().n, 40);
assert((await adm('GET', '/admin/alerts')).alerts.some(a => a.name === 'Anna (CMO)'));
console.log('OK');
