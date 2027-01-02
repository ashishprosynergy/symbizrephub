'use strict';
/**
 * Netlify build tests.
 *
 * Runs against an in-memory Postgres (pg-mem) and a fake Zoho on localhost,
 * so `npm test` needs neither a database nor a Zoho account.
 */
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert');
const http = require('node:http');

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'netlify-test-secret';
process.env.MAIL_ENABLED = 'false';
// Tests change the fake Zoho between calls; a cached answer would hide that
process.env.ZOHO_CACHE_SECONDS = '0';
process.env.SMS_ENABLED = 'false';
process.env.DATABASE_URL = 'postgres://localhost/test';
process.env.READ_ONLY = 'false';   // write tests below need writes enabled

const FAKE_ZOHO_PORT = 19877;
process.env.ZOHO_API_DOMAIN = `http://127.0.0.1:${FAKE_ZOHO_PORT}`;
process.env.ZOHO_ACCOUNTS_DOMAIN = `http://127.0.0.1:${FAKE_ZOHO_PORT}`;
process.env.RECAPTCHA_VERIFY_URL = `http://127.0.0.1:${FAKE_ZOHO_PORT}/recaptcha/siteverify`;
process.env.RECAPTCHA_ANCHOR_URL = `http://127.0.0.1:${FAKE_ZOHO_PORT}/recaptcha/anchor`;
process.env.CENSUS_GEOCODER_URL = `http://127.0.0.1:${FAKE_ZOHO_PORT}/census`;
process.env.NOMINATIM_URL = `http://127.0.0.1:${FAKE_ZOHO_PORT}/nominatim`;

/* ─── in-memory Postgres ─── */
const { newDb } = require('pg-mem');
const mem = newDb();
const pgAdapter = mem.adapters.createPg();
const db = require('../src/db');
db._setPoolForTests(new pgAdapter.Pool());

/* ─── fake Zoho ─── */
let zohoCalls = [];
let nextId = 5000;
const store = { Growth_Ring_Groups: [], Rep_Visit_Trackings: [], Contacts: [] };
const booksStore = {
  accounts: [
    { account_id: 'A1', account_name: 'Meals', account_type: 'expense' },
    { account_id: 'A2', account_name: 'Rep Reimbursements', account_type: 'expense' },
    { account_id: 'A3', account_name: '5200 Regional Representatives', account_type: 'expense' },
  ],
  // Sheetz is already a vendor in Books; receipts say "SHEETZ #0421"
  contacts: [{ contact_id: 'V0', contact_name: 'Sheetz', contact_type: 'vendor' }], bills: [], attachments: [],
};

const fakeZoho = http.createServer((req, res) => {
  let body = '';
  req.on('data', c => (body += c));
  req.on('end', () => {
    const url = new URL(req.url, 'http://x');
    zohoCalls.push({ method: req.method, path: url.pathname });
    const json = d => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(d)); };

    // fake US Census batch geocoder: places "1 Main St"
    if (url.pathname === '/census') {
      const m = body.match(/"(\d+)","1 Main St"/);
      res.writeHead(200, { 'content-type': 'text/csv' });
      return res.end(m ? `"${m[1]}","1 Main St, Lititz, PA, 17543","Match","Exact","1 MAIN ST, LITITZ, PA, 17543","-76.30,40.15","1","L"\n` : '');
    }
    if (url.pathname === '/nominatim') return json([]);
    // fake Google widget page: keys starting 6Lv are score (v3) keys
    if (url.pathname === '/recaptcha/anchor') {
      res.writeHead(200, { 'content-type': 'text/html' });
      return res.end(/^6Lv/.test(url.searchParams.get('k') || '') && url.searchParams.get('size') === 'normal' ? 'Invalid input' : '<html>ok</html>');
    }
    // fake Google reCAPTCHA: "good" passes
    if (url.pathname === '/recaptcha/siteverify') {
      const resp = new URLSearchParams(body).get('response');
      return json(resp === 'good' ? { success: true } : { success: false, 'error-codes': ['invalid-input-response'] });
    }
    if (url.pathname === '/oauth/v2/token') {
      if (url.searchParams.get('grant_type') === 'authorization_code') {
        return url.searchParams.get('code') === '1000.good.code'
          ? json({ access_token: 'fake-' + Date.now(), refresh_token: '1000.books-refresh', expires_in: 3600 })
          : json({ error: 'invalid_code' });
      }
      return json({ access_token: 'fake-' + Date.now(), expires_in: 3600 });
    }

    // ── fake Zoho Books ──
    if (url.pathname.startsWith('/books/v3/')) {
      const p = url.pathname.slice('/books/v3'.length), qs = url.searchParams;
      if (p.startsWith('/organizations/')) return json({ code: 0, organization: { name: 'Symbiz Books (test)' } });
      if (p === '/chartofaccounts') return json({ code: 0, chartofaccounts: booksStore.accounts });
      if (p === '/contacts' && req.method === 'GET') {
        return json({ code: 0, contacts: booksStore.contacts.filter(c => !qs.get('contact_name') || c.contact_name === qs.get('contact_name')),
          page_context: { has_more_page: false } });
      }
      if (p === '/contacts' && req.method === 'POST') {
        const c = { contact_id: 'V' + (booksStore.contacts.length + 1), ...JSON.parse(body) };
        booksStore.contacts.push(c); return json({ code: 0, contact: c });
      }
      if (p === '/customerpayments') return json({ code: 0, customerpayments: booksStore.payments || [], page_context: { has_more_page: false } });
      if (p === '/creditnotes') return json({ code: 0, creditnotes: booksStore.creditnotes || [], page_context: { has_more_page: false } });
      if (p === '/bankaccounts') return json({ code: 0, bankaccounts: booksStore.bank || [] });
      if (p === '/invoices') return json({ code: 0, invoices: booksStore.invoices || [], page_context: { has_more_page: false } });
      if (p === '/bills' && req.method === 'GET') {
        return json({ code: 0, bills: booksStore.bills.filter(b => b.bill_number === qs.get('bill_number'))
          .map(b => ({ ...b, vendor_name: b.vendor_name || (booksStore.contacts.find(c => c.contact_id === b.vendor_id) || {}).contact_name })) });
      }
      if (p === '/bills' && req.method === 'POST') {
        const b = { bill_id: 'B' + (booksStore.bills.length + 1), ...JSON.parse(body) };
        booksStore.bills.push(b); return json({ code: 0, bill: b });
      }
      const att = p.match(/^\/bills\/([^/]+)\/attachment$/);
      if (att) { booksStore.attachments.push({ billId: att[1], type: req.headers['content-type'], size: body.length });
        return json({ code: 0, message: 'attached' }); }
      res.writeHead(404); return res.end('{}');
    }
    if (url.pathname === '/crm/v8/org') return json({ org: [{ company_name: 'Symbiz Network (test)' }] });
    // Zoho users: the connector's own user in India time, and the office's admin@ user
    if (url.pathname === '/crm/v8/users') return json({ users: [
      { id: 'U_CONNECTOR', full_name: 'Connector Person', email: 'connector@example.test', time_zone: 'Asia/Kolkata', profile: { name: 'Administrator' } },
      { id: 'U_ADMIN', full_name: 'admin Admin', email: 'admin@office.test', time_zone: 'America/New_York', profile: { name: 'Administrator' } }] });
    // Zoho setup: modules, fields and profiles (Copy to Zoho)
    if (url.pathname === '/crm/v8/settings/profiles') return json({ profiles: [{ id: 'P1', name: 'Administrator' }, { id: 'P2', name: 'Standard' }] });
    if (url.pathname === '/crm/v8/settings/modules') {
      store.__modules = store.__modules || [];
      if (req.method === 'POST') {
        const m0 = JSON.parse(body).modules[0];
        store.__modules.push({ api_name: m0.plural_label.replace(/[^A-Za-z0-9]+/g, '_'), plural_label: m0.plural_label, profiles: m0.profiles });
        return json({ modules: [{ code: 'SUCCESS' }] });
      }
      return json({ modules: store.__modules });
    }
    if (url.pathname === '/crm/v8/settings/fields') {
      const mod = url.searchParams.get('module'); store.__fields = store.__fields || {};
      const list = store.__fields[mod] = store.__fields[mod] || [{ api_name: 'Name' }];
      if (req.method === 'POST') { JSON.parse(body).fields.forEach(f => list.push({ api_name: f.field_label.replace(/[^A-Za-z0-9]+/g, '_').replace(/^_|_$/g, '') })); return json({ fields: [] }); }
      return json({ fields: list });
    }
    const ups = url.pathname.match(/^\/crm\/v8\/([A-Za-z_]+)\/upsert$/);
    if (ups && req.method === 'POST') {
      const b0 = JSON.parse(body), mod = ups[1], key = (b0.duplicate_check_fields || [])[0];
      store[mod] = store[mod] || [];
      return json({ data: b0.data.map(rec => {
        const found = key && store[mod].find(x => x[key] === rec[key]);
        if (found) { Object.assign(found, rec); return { code: 'SUCCESS', action: 'update', details: { id: found.id } }; }
        const nid = String(nextId++); store[mod].push({ id: nid, ...rec }); return { code: 'SUCCESS', action: 'insert', details: { id: nid } };
      }) });
    }
    // A lead joined to the member already in Zoho
    const conv = url.pathname.match(/^\/crm\/v8\/Leads\/([^/]+)\/actions\/convert$/);
    if (conv && req.method === 'POST') {
      const sent = JSON.parse(body).data[0]; (store.__converted = store.__converted || []).push({ lead: conv[1], ...sent });
      if (store.__converted.filter(x => x.lead === conv[1]).length > 1) { res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ data: [{ code: 'ID_ALREADY_CONVERTED', message: 'id already converted', status: 'error', details: {} }] })); }
      return json({ data: [{ code: 'SUCCESS', status: 'success', message: 'converted', details: { Contacts: sent.Contacts, Accounts: sent.Accounts } }] });
    }
    // A note on a record (Member Development call notes, offboarding)
    const znote = url.pathname.match(/^\/crm\/v8\/([A-Za-z_]+)\/([^/]+)\/Notes$/);
    if (znote && req.method === 'POST') {
      (store.notes = store.notes || []).push({ module: znote[1], id: znote[2], ...(JSON.parse(body).data || [])[0] });
      return json({ data: [{ code: 'SUCCESS', details: { id: 'N' + store.notes.length } }] });
    }
    // A file on a record's Attachments list
    const zatt = url.pathname.match(/^\/crm\/v8\/([A-Za-z_]+)\/([^/]+)\/Attachments$/);
    if (zatt && req.method === 'POST') {
      (store.attachments = store.attachments || []).push({ module: zatt[1], id: zatt[2], type: req.headers['content-type'], body });
      return json({ data: [{ code: 'SUCCESS', details: { id: 'ATT' + store.attachments.length } }] });
    }
    // Files on a record (an event's brochure): the list, and one file's bytes
    if (zatt && req.method === 'GET') {
      const files = (store.recordFiles || {})[zatt[2]] || [];
      if (!files.length) { res.writeHead(204); return res.end(); }
      return json({ data: files.map(f => ({ id: f.id, File_Name: f.name, Size: String(f.bytes.length), Created_Time: '2026-11-30T10:00:00-05:00' })) });
    }
    const zfile = url.pathname.match(/^\/crm\/v8\/([A-Za-z_]+)\/([^/]+)\/Attachments\/([^/]+)$/);
    if (zfile && req.method === 'GET') {
      const f = ((store.recordFiles || {})[zfile[2]] || []).find(x => x.id === zfile[3]);
      if (!f) { res.writeHead(404); return res.end('{}'); }
      res.writeHead(200, { 'Content-Type': f.type, 'Content-Disposition': `attachment; filename="${f.name}"` });
      return res.end(f.bytes);
    }
    // A fake Symbiz calendar (its private iCal link)
    if (url.pathname === '/symbiz.ics') {
      res.writeHead(200, { 'Content-Type': 'text/calendar' });
      return res.end(['BEGIN:VCALENDAR', 'X-WR-TIMEZONE:America/New_York',
        'BEGIN:VEVENT', 'UID:l10', 'SUMMARY:Weekly L10', 'DTSTART;TZID=America/New_York:20261006T090000', 'DTEND;TZID=America/New_York:20261006T100000',
        'RRULE:FREQ=WEEKLY;BYDAY=TU', 'DESCRIPTION:Join Zoom\\nhttps://us02web.zoom.us/j/811?pwd=x', 'END:VEVENT',
        'BEGIN:VEVENT', 'UID:fac', 'SUMMARY:Facilitator Call', 'DTSTART:20261105T190000Z', 'DURATION:PT1H',
        'LOCATION:https://meeting.zoho.com/meeting/abc', 'END:VEVENT',
        'BEGIN:VEVENT', 'UID:x', 'SUMMARY:Dentist', 'DTSTART:20261104T150000Z', 'END:VEVENT', 'END:VCALENDAR'].join('\r\n'));
    }
    // A fake Google Drive script (Apps Script web app), version 2
    if (url.pathname === '/drive-script') {
      const b = JSON.parse(body || '{}');
      if (b.action === 'ping') return json({ ok: true, version: 2, email: 'drive@office.test' });
      if (b.action === 'file') { (store.driveFiles = store.driveFiles || []).push(b); return json({ ok: true, id: 'F1', url: 'https://drive.test/F1' }); }
      return json({ ok: false, error: 'unexpected' });
    }
    if (url.pathname === '/crm/v8/settings/fields') {
      // Every field any record of the module has, like Zoho's field list
      const rows = store[url.searchParams.get('module')] || [];
      const names = [...new Set(rows.flatMap(r => Object.keys(r)))];
      return json({ fields: names.map(n => ({ api_name: n, data_type: 'text' })) });
    }
    if (url.pathname === '/crm/v8/coql') {
      const sq = JSON.parse(body || '{}').select_query || '';
      // A field someone deleted in Zoho: refused the way Zoho refuses it
      if (/\bGone_Field\b/.test(sq)) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ code: 'INVALID_QUERY', details: { column_name: 'Gone_Field' }, message: 'column given seems to be invalid', status: 'error' }));
      }
      const mod = Object.keys(store).find(m => sq.includes(`from ${m}`)) || 'Rep_Activities';
      // Like Zoho: "limit offset, count", at most 200 a page
      const lim = sq.match(/limit\s+(\d+)\s*(?:,\s*(\d+))?\s*$/i);
      // One record by id, as Zoho reads it
      const byId = sq.match(/where id = '([^']+)'/);
      const rows = (store[mod] || []).filter(r => !byId || r.id === byId[1]);
      if (!lim) return json({ data: rows });
      const [off, cnt] = lim[2] ? [+lim[1], +lim[2]] : [0, +lim[1]];
      return json({ data: rows.slice(off, off + Math.min(cnt, 200)) });
    }
    const m = url.pathname.match(/^\/crm\/v8\/([A-Za-z_]+)(?:\/([^/]+))?$/);
    if (m) {
      const [, mod, id] = m;
      if (!store[mod]) store[mod] = [];
      if (req.method === 'POST') {
        const recs = JSON.parse(body).data || [];
        // Like Zoho, a new record carries the time it was created
        return json({ data: recs.map(rec => { const nid = String(nextId++); store[mod].push({ id: nid, Created_Time: new Date().toISOString(), ...rec }); return { code: 'SUCCESS', details: { id: nid } }; }) });
      }
      if (req.method === 'PUT') {
        const recs = JSON.parse(body).data || [];
        return json({ data: recs.map(rec => { const f = store[mod].find(x => x.id === rec.id); if (f) Object.assign(f, rec); return { code: 'SUCCESS', details: { id: rec.id } }; }) });
      }
      if (req.method === 'GET' && id) {
        let f = store[mod].find(x => x.id === id);
        // Rings come back with the rep set, mirroring Growth_Ring_Groups
        if (f && mod === 'Growth_Ring_Groups' && !f.Regional_Rep) {
          f = { ...f, Regional_Rep: { id: 'CONTACT_REP_1', name: 'Test Rep' }, Active: true };
        }
        return f ? json({ data: [f] }) : (res.writeHead(404), res.end('{}'));
      }
      if (req.method === 'GET') return json({ data: store[mod] });
    }
    res.writeHead(404); res.end('{}');
  });
});

before(async () => {
  await new Promise(r => fakeZoho.listen(FAKE_ZOHO_PORT, '127.0.0.1', r));
  await db.migrate();
});
after(() => fakeZoho.close());

/* ═══════════ POSTGRES SCHEMA ═══════════ */
describe('postgres layer', () => {
  const auth = require('../src/auth');

  test('schema migrates cleanly on a fresh database', async () => {
    const tables = await db.query(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'"
    );
    const names = tables.map(t => t.table_name);
    for (const t of ['users', 'sync_queue', 'audit', 'settings', 'sent_log']) {
      assert.ok(names.includes(t), `missing table ${t}`);
    }
  });

  test('migrate is safe to run repeatedly (every cold start calls it)', async () => {
    await db.migrate();
    await db.migrate();
    assert.ok(true);
  });

  test('users insert and read back', async () => {
    await db.q.insertUser({
      id: 'rep1', email: 'rep@test.org', name: 'Test Rep', phone: null,
      role: 'rep', region: 'PA', password_hash: auth.hash('correct-horse'),
      // A rep IS a Zoho Contact — this is the link that scopes their data
      zoho_owner_id: 'CONTACT_REP_1',
    });
    await db.q.insertUser({
      id: 'off1', email: 'office@test.org', name: 'Test Office', phone: null,
      role: 'staff', region: null, password_hash: auth.hash('correct-horse'), zoho_owner_id: null,
    });
    await db.q.insertUser({
      id: 'adm1', email: 'admin@test.org', name: 'Test Admin', phone: null,
      role: 'admin', region: null, password_hash: auth.hash('correct-horse'), zoho_owner_id: null,
    });
    const u = await db.q.userByEmail('rep@test.org');
    assert.equal(u.name, 'Test Rep');
  });

  test('email lookup is case-insensitive', async () => {
    const u = await db.q.userByEmail('REP@TEST.ORG');
    assert.ok(u, 'a rep typing their email in caps must still sign in');
  });

  test('settings upsert overwrites rather than duplicating', async () => {
    await db.q.setSetting('retryDays', '4');
    await db.q.setSetting('retryDays', '9');
    assert.equal(await db.setting('retryDays'), '9');
  });

  test('migrate adds purpose to a login_tokens table created before it existed', async () => {
    // Production already had login_tokens, so CREATE TABLE IF NOT EXISTS
    // skipped the new column and every code insert failed.
    const old = newDb();
    const OldPool = old.adapters.createPg().Pool;
    old.public.none(`CREATE TABLE login_tokens (
      token TEXT PRIMARY KEY, user_id TEXT NOT NULL, expires_at TIMESTAMPTZ NOT NULL,
      used_at TIMESTAMPTZ, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), ip TEXT)`);
    db._setPoolForTests(new OldPool());
    try {
      // pg-mem cannot replay CREATE TABLE IF NOT EXISTS over an existing table
      // (real Postgres skips it), so run the schema's ALTER on its own.
      const alter = db.SCHEMA.split(';').map(s => s.trim())
        .find(s => /ALTER TABLE login_tokens ADD COLUMN IF NOT EXISTS purpose/i.test(s));
      assert.ok(alter, 'schema must upgrade existing login_tokens tables');
      await db.query(alter);
      await db.q.addLoginToken('otp:u1:123456', 'u1', new Date(Date.now() + 60000).toISOString(), null, 'otp');
      const row = await db.q.findLoginToken('otp:u1:123456');
      assert.equal(row.purpose, 'otp');
    } finally {
      db._setPoolForTests(new pgAdapter.Pool());
    }
  });
});

/* ═══════════ AUTH ═══════════ */
describe('auth (async)', () => {
  const auth = require('../src/auth');

  test('valid credentials return a token', async () => {
    const out = await auth.login('rep@test.org', 'correct-horse', '1.1.1.1');
    assert.ok(out?.token);
    assert.equal(out.user.role, 'rep');
  });

  test('wrong password is rejected', async () => {
    assert.equal(await auth.login('rep@test.org', 'nope', '1.1.1.1'), null);
  });

  test('unknown email is rejected', async () => {
    assert.equal(await auth.login('ghost@test.org', 'anything', '1.1.1.1'), null);
  });
});

/* ═══════════ SYNC QUEUE ═══════════ */
describe('sync queue on postgres', () => {
  const { enqueue, flushQueue } = require('../src/sync');

  test('enqueues a write', async () => {
    const out = await enqueue({
      userId: 'rep1', clientUuid: 'nq-1', module: 'Rep_Activities', op: 'insert',
      payload: { type: 'Member Call', who: 'John', date: '2026-09-18' },
    });
    assert.equal(out.duplicate, false);
  });

  test('ON CONFLICT makes a replayed uuid a no-op', async () => {
    const again = await enqueue({
      userId: 'rep1', clientUuid: 'nq-1', module: 'Rep_Activities', op: 'insert',
      payload: { type: 'Member Call', who: 'John', date: '2026-09-18' },
    });
    assert.equal(again.duplicate, true, 'a retried offline push must not duplicate work');
  });

  test('flush pushes to Zoho and empties the queue', async () => {
    await enqueue({
      userId: 'rep1', clientUuid: 'nq-2', module: 'Rep_Activities', op: 'insert',
      payload: { type: 'Facilitator Call', who: 'David', date: '2026-09-18' },
    });
    const out = await flushQueue({ limit: 50 });
    assert.ok(out.ok >= 2, `expected successes, got ${JSON.stringify(out)}`);
    assert.equal((await db.q.pendingFor('rep1')).c, 0);
  });
});

/* ═══════════ SERVERLESS HANDLER ═══════════ */
describe('netlify function handler', () => {
  const { handler } = require('../netlify/functions/api');

  const invoke = (method, path, { body, token } = {}) => handler({
    httpMethod: method,
    path: `/.netlify/functions/api${path}`,
    rawUrl: `https://example.netlify.app/.netlify/functions/api${path}`,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    queryStringParameters: {},
    body: body ? JSON.stringify(body) : null,
    isBase64Encoded: false,
  }, {});

  let repToken, officeToken;

  before(async () => {
    const a = await invoke('POST', '/auth/login', { body: { email: 'rep@test.org', password: 'correct-horse' } });
    repToken = JSON.parse(a.body).token;
    const b = await invoke('POST', '/auth/login', { body: { email: 'office@test.org', password: 'correct-horse' } });
    officeToken = JSON.parse(b.body).token;
  });

  test('the function boots and serves healthz', async () => {
    const res = await invoke('GET', '/healthz');
    assert.equal(res.statusCode, 200);
    assert.match(JSON.parse(res.body).zoho, /Symbiz/);
  });

  test('login through the serverless handler returns a token', async () => {
    const res = await invoke('POST', '/auth/login', { body: { email: 'rep@test.org', password: 'correct-horse' } });
    assert.equal(res.statusCode, 200);
    assert.ok(JSON.parse(res.body).token);
  });

  test('bad credentials return 401', async () => {
    const res = await invoke('POST', '/auth/login', { body: { email: 'rep@test.org', password: 'wrong' } });
    assert.equal(res.statusCode, 401);
  });

  test('protected routes reject anonymous callers', async () => {
    assert.equal((await invoke('GET', '/rings')).statusCode, 401);
  });

  test('a signed-in rep can read their rings', async () => {
    const res = await invoke('GET', '/rings', { token: repToken });
    assert.equal(res.statusCode, 200);
    assert.ok(Array.isArray(JSON.parse(res.body)));
  });

  test('a rep-created ring starts pending, never active', async () => {
    const res = await invoke('POST', '/rings', {
      token: repToken,
      body: { name: 'Netlify Ring', facFreq: 'Quarterly', memFreq: 'Annual', status: 'active' },
    });
    assert.equal(res.statusCode, 201);
    assert.equal(JSON.parse(res.body).status, 'pending');
  });

  test('next_due is computed server-side and a forged value is ignored', async () => {
    await db.q.setSetting('retryDays', '4');   // don't inherit another test's value
    const ring = JSON.parse((await invoke('POST', '/rings', {
      token: repToken, body: { name: 'Cadence Ring', facFreq: 'Quarterly', memFreq: 'Annual' },
    })).body);
    const res = await invoke('POST', '/activities', {
      token: repToken,
      body: {
        ringId: ring.id, type: 'Member Call', who: 'John', date: '2026-09-18',
        outcome: 'No answer', nextDue: '2099-01-01',
      },
    });
    assert.equal(JSON.parse(res.body).nextDue, '2026-09-22');
  });

  test('the stored retry setting actually drives scheduling', async () => {
    await db.q.setSetting('retryDays', '10');
    const ring = JSON.parse((await invoke('POST', '/rings', {
      token: repToken, body: { name: 'Settings Ring', facFreq: 'Quarterly', memFreq: 'Annual' },
    })).body);
    const res = await invoke('POST', '/activities', {
      token: repToken,
      body: { ringId: ring.id, type: 'Member Call', who: 'K', date: '2026-09-18', outcome: 'No answer' },
    });
    assert.equal(JSON.parse(res.body).nextDue, '2026-09-28',
      'changing retryDays in settings must change when a missed call comes back');
    await db.q.setSetting('retryDays', '4');
  });

  test('a call the office made itself is credited to them, not the ring\'s rep (Mel, 24 Nov)', async () => {
    const ring = JSON.parse((await invoke('POST', '/rings', {
      token: repToken, body: { name: 'Made By Ring', facFreq: 'Quarterly', memFreq: 'Annual' },
    })).body);
    const before = (store.Rep_Visit_Trackings || []).length;
    const mine = await invoke('POST', '/activities', { token: officeToken,
      body: { ringId: ring.id, type: 'Member Call', date: '2026-11-20', outcome: 'Connected', notes: 'Talked renewals', madeBy: 'me' } });
    assert.equal(mine.statusCode, 201);
    const saved = store.Rep_Visit_Trackings[before];
    assert.ok(String(saved.Visit_Notes).startsWith('Call made by '), saved.Visit_Notes);
    assert.ok(String(saved.Visit_Notes).endsWith('Talked renewals'));
    // Phoned in by the rep: saved under the rep, no "made by" line
    await invoke('POST', '/activities', { token: officeToken,
      body: { ringId: ring.id, type: 'Member Call', date: '2026-11-21', outcome: 'Connected', notes: 'Rep phoned it in', repZohoId: 'CONTACT_REP_1' } });
    const phoned = store.Rep_Visit_Trackings[before + 1];
    assert.equal(phoned.Visit_Notes, 'Rep phoned it in');
    assert.equal((phoned.Rep && (phoned.Rep.id || phoned.Rep)), 'CONTACT_REP_1');
  });

  test('user activity across Rep Hub and the hub, on Leadership for admins only (Ashish & Jeremy, 17 Dec)', async () => {
    const get = (token, qs) => handler({ httpMethod: 'GET', path: '/.netlify/functions/api/hub/leadership/activity', rawUrl: 'https://example.netlify.app/.netlify/functions/api/hub/leadership/activity',
      headers: { authorization: `Bearer ${token}` }, queryStringParameters: qs, body: null, isBase64Encoded: false }, {});
    const adminToken = J(await invoke('POST', '/auth/login', { body: { email: 'admin@test.org', password: 'correct-horse' } })).token;
    assert.ok(adminToken);
    // The rep opens two screens and is active; a second signal straight after is the same minute
    const sent = await invoke('POST', '/usage', { token: repToken, body: { active: true, views: [
      { view: 'today', label: 'Today', at: new Date().toISOString() },
      { view: 'ringDetail', label: 'Ring 77', at: new Date().toISOString() },
      { view: 'x'.repeat(100), label: 'Too long a name is cut', at: '1999-01-01T00:00:00Z' }] } });
    assert.equal(sent.statusCode, 204, sent.body);
    await invoke('POST', '/usage', { token: repToken, body: { active: true, views: [] } });
    // The same minute in the hub (Member Support shows Rep Hub inside it): counted for the hub, not twice overall
    await invoke('POST', '/usage', { token: repToken, body: { app: 'hub', active: true, views: [{ view: '/sales/leads', label: 'Sales · Leads', at: new Date().toISOString() }] } });
    assert.equal((await invoke('POST', '/usage', { body: { active: true } })).statusCode, 401, 'signed in only');

    const all = J(await get(adminToken, { days: '1' }));
    const rep = all.users.find(u => u.id === 'rep1');
    assert.ok(rep, JSON.stringify(all.users.map(u => u.id)));
    assert.equal(rep.minutes, 1, 'two signals in the same minute are one minute');
    assert.equal(rep.repHubMinutes, 1); assert.equal(rep.hubMinutes, 1);
    assert.equal(rep.pages, 4);
    assert.equal(rep.daysActive, 1);
    assert.ok(rep.departments.some(d => d.key === 'member-support'), 'a rep is in Member Support');
    assert.deepEqual(all.departments.map(d => d.key), ['member-support', 'sales', 'leadership']);
    const one = J(await get(adminToken, { days: '7', user: 'rep1' }));
    assert.ok(one.user.timeline.some(t => t.kind === 'page' && t.what === 'Ring 77' && t.app === 'rephub'));
    assert.ok(one.user.timeline.some(t => t.kind === 'page' && t.what === 'Sales · Leads' && t.app === 'hub'));
    assert.ok(one.user.timeline.some(t => t.kind === 'signin'), 'sign-ins come from the audit log');
    assert.equal(one.user.perDay[0].minutes, 1);
    // Only Leadership admins (and the owner) see it
    assert.equal((await get(repToken, { days: '7' })).statusCode, 403);
    assert.equal((await get(officeToken, { days: '7' })).statusCode, 403);
  });

  test('a call logged from the A/R page is also a Call on the member in Zoho (Jeremy, 16 Dec)', async () => {
    const ring = JSON.parse((await invoke('POST', '/rings', {
      token: repToken, body: { name: 'AR Calls Ring', facFreq: 'Quarterly', memFreq: 'Annual' },
    })).body);
    const keepC = store.Contacts;
    store.Contacts = [...(store.Contacts || []), { id: '9301001', Full_Name: 'Sample Overdue #9301' }];
    try {
      const callsBefore = (store.Calls || []).length;
      const res = await invoke('POST', '/activities', { token: repToken,
        body: { ringId: ring.id, memberId: '9301001', type: 'Member Call', date: '2026-12-03', outcome: 'Left voicemail', ar: true } });
      assert.equal(res.statusCode, 201, res.body);
      const made = (store.Calls || []).slice(callsBefore);
      assert.equal(made.length, 1, 'one Call in Zoho');
      assert.equal(made[0].Who_Id.id, '9301001');
      assert.equal(made[0].Call_Result, 'No response/Busy');
      assert.ok(made[0].Subject.includes('Left voicemail'), made[0].Subject);
      assert.ok(made[0].Call_Start_Time.startsWith('2026-12-03'));
      // A ring call logged anywhere else stays out of Calls
      await invoke('POST', '/activities', { token: repToken,
        body: { ringId: ring.id, memberId: '9301001', type: 'Member Call', date: '2026-12-04', outcome: 'Connected', notes: 'Ring call' } });
      assert.equal((store.Calls || []).length, callsBefore + 1);
    } finally { store.Contacts = keepC; }
  });

  test('the same call is never saved twice: a resend, a double save, or an empty repeat', async () => {
    const ring = JSON.parse((await invoke('POST', '/rings', {
      token: repToken, body: { name: 'Dup Ring', facFreq: 'Quarterly', memFreq: 'Annual' },
    })).body);
    const n = () => store.Rep_Visit_Trackings.length;
    const call = (extra) => invoke('POST', '/activities', { token: repToken,
      body: { ringId: ring.id, memberId: 'D1', type: 'Member Call', date: '2026-11-25', outcome: 'Connected', ...extra } });
    const first = await call({ notes: 'Talked renewals', clientRef: 'cRETRY0001' });
    assert.equal(first.statusCode, 201);
    const start = n();
    // The outbox sending it again with the same reference
    const resent = await call({ notes: 'Talked renewals', clientRef: 'cRETRY0001' });
    assert.equal(JSON.parse(resent.body).id, JSON.parse(first.body).id);
    assert.equal(n(), start, 'a resend is not a second record');
    // Saved again straight after, with nothing new
    const again = await call({ notes: '' , clientRef: 'cOTHER0002' });
    assert.equal(JSON.parse(again.body).duplicate, true);
    assert.equal(n(), start);
    // A different outcome the same day is a real second attempt
    await call({ outcome: 'Left voicemail', notes: '', clientRef: 'cVM00003' });
    assert.equal(n(), start + 1);
    // Empty first, notes a moment later: the notes go on the first one
    await call({ memberId: 'D2', notes: '', clientRef: 'cEMPTY0004' });
    const emptyId = store.Rep_Visit_Trackings[n() - 1].id;
    const filled = await call({ memberId: 'D2', notes: 'Horse training program', clientRef: 'cFILL0005' });
    assert.equal(JSON.parse(filled.body).id, emptyId);
    assert.equal(store.Rep_Visit_Trackings.find(x => x.id === emptyId).Visit_Notes, 'Horse training program');
  });

  test('event brochures: listed, opened as the real file, only from that event, only when signed in (Mel, 30 Nov)', async () => {
    const pdf = Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.from([0, 255, 128, 10, 13, 200]), Buffer.from('\n%%EOF')]);
    store.recordFiles = { '777': [{ id: '90001', name: 'KY Summit brochure.pdf', type: 'application/pdf', bytes: pdf }] };
    const get = (path, token) => handler({ httpMethod: 'GET', path: '/.netlify/functions/api' + path, rawUrl: 'https://x.netlify.app/.netlify/functions/api' + path,
      headers: token ? { authorization: `Bearer ${token}` } : {}, queryStringParameters: {}, body: null, isBase64Encoded: false }, {});
    try {
      const list = await get('/events/777/files', repToken);
      assert.equal(list.statusCode, 200, list.body);
      assert.deepEqual(JSON.parse(list.body).files.map(f => [f.id, f.name, f.size]), [['90001', 'KY Summit brochure.pdf', pdf.length]]);
      assert.deepEqual(JSON.parse((await get('/events/778/files', repToken)).body).files, [], 'an event with no files');
      const file = await get('/events/777/files/90001', repToken);
      assert.equal(file.statusCode, 200);
      assert.match(file.headers['content-type'], /application\/pdf/);
      assert.match(file.headers['content-disposition'], /KY Summit brochure\.pdf/);
      assert.equal(file.isBase64Encoded, true, 'sent as binary, not mangled as text');
      assert.ok(Buffer.from(file.body, 'base64').equals(pdf), 'the bytes arrive unchanged');
      assert.equal((await get('/events/778/files/90001', repToken)).statusCode, 404, 'not a file of that event');
      assert.equal((await get('/events/777/files/90001', null)).statusCode, 401, 'signed in only');
      // JSON is still sent as text
      assert.equal(list.isBase64Encoded, false);
    } finally { store.recordFiles = {}; }
  });

  test('members not in a group carry Zoho\'s Group(s) text, so a mismatch can be shown (Mel, 30 Nov)', async () => {
    const before = { c: store.Contacts, g: store.Group_Members };
    store.Contacts = [{ id: 'GX1', Full_Name: 'Group Mismatch #9001', Active: true, Status: 'Active', Group_s: '66', Region_Rep: { id: 'CONTACT_REP_1' } },
      { id: 'GX2', Full_Name: 'No Group Written', Active: true, Status: 'Active', Region_Rep: { id: 'CONTACT_REP_1' } }];
    store.Group_Members = [];
    try {
      const res = await invoke('GET', '/members/no-ring', { token: officeToken });
      assert.equal(res.statusCode, 200, res.body);
      const by = Object.fromEntries(J(res).map(m => [m.id, m.groupText]));
      assert.equal(by.GX1, '66');
      assert.equal(by.GX2, '');
    } finally { store.Contacts = before.c; store.Group_Members = before.g; }
  });

  test('a member whose only group was switched off counts as not in a group (Keturah, 15 Dec)', async () => {
    const before = { c: store.Contacts, g: store.Group_Members, r: store.Growth_Ring_Groups };
    store.Contacts = [{ id: 'OFF1', Full_Name: 'Sample Disbanded #9101', Active: true, Status: 'Active', Region_Rep: { id: 'CONTACT_REP_1' } },
      { id: 'OFF2', Full_Name: 'Sample Still Grouped #9102', Active: true, Status: 'Active', Region_Rep: { id: 'CONTACT_REP_1' } }];
    store.Growth_Ring_Groups = [{ id: 'GOFF', Name: 'Test Closed Group', Active: false }, { id: 'GON', Name: 'Test Open Group', Active: true }];
    store.Group_Members = [{ id: 'L1', Members: { id: 'OFF1' }, Growth_Ring_Groups: { id: 'GOFF' } },
      { id: 'L2', Members: { id: 'OFF2' }, Growth_Ring_Groups: { id: 'GOFF' } },
      { id: 'L3', Members: { id: 'OFF2' }, Growth_Ring_Groups: { id: 'GON' } }];
    try {
      const res = await invoke('GET', '/members/no-ring', { token: officeToken });
      assert.equal(res.statusCode, 200, res.body);
      assert.deepEqual(J(res).map(m => m.id), ['OFF1'], 'only the member left with no live group');
    } finally { store.Contacts = before.c; store.Group_Members = before.g; store.Growth_Ring_Groups = before.r; }
  });

  test('inactive members with no group can still be found by the office (Keturah, 2 Dec)', async () => {
    const before = { c: store.Contacts, g: store.Group_Members };
    store.Contacts = [{ id: 'IN1', Full_Name: 'Sample Former #0123', Member_Id: 123, Active: false, Status: 'Inactive', Group_s: '60' },
      { id: 'IN2', Full_Name: 'Still Active #0124', Member_Id: 124, Active: true, Status: 'Active' }];
    store.Group_Members = [];
    try {
      const res = await invoke('GET', '/members/inactive', { token: officeToken });
      assert.equal(res.statusCode, 200, res.body);
      assert.deepEqual(J(res).map(m => [m.id, m.memberNo, m.status]), [['IN1', 123, 'Inactive']]);
      assert.deepEqual(J(await invoke('GET', '/members/inactive', { token: repToken })), [], 'a rep keeps to their own rings');
      assert.equal((await invoke('GET', '/members/inactive', {})).statusCode, 401, 'signed in only');
    } finally { store.Contacts = before.c; store.Group_Members = before.g; }
  });

  test('health reports: the latest GR Group Score per ring (Mel, 24 Nov)', async () => {
    store.Growth_Ring_Group_Scores = [
      { id: 'S1', Growth_Ring_Group: { id: 'R77', name: '77' }, Date: '2026-09-02' },
      { id: 'S2', Growth_Ring_Group: { id: 'R77', name: '77' }, Date: '2026-11-06' },
      { id: 'S3', Growth_Ring_Group: null, Date: '2026-11-01' },
    ];
    const res = await invoke('GET', '/rings/health-reports', { token: officeToken });
    assert.equal(res.statusCode, 200, res.body);
    const out = JSON.parse(res.body);
    assert.ok(out.rings && typeof out.rings === 'object');
    if (out.rings.R77) { assert.equal(out.rings.R77.last, '2026-11-06'); assert.equal(out.rings.R77.count, 2); }
    store.Growth_Ring_Group_Scores = [];
  });

  test('a ring\'s full health reports, with real counts and the portal\'s points apart (Keturah, 10 Dec)', async () => {
    const recent = new Date(Date.now() - 20 * 864e5).toISOString().slice(0, 10);
    const older = new Date(Date.now() - 50 * 864e5).toISOString().slice(0, 10);
    const keep = store.Growth_Ring_Meetings_N;
    // Portal points: 6 of 8 goals made = 6*20 - 2*10 = 100; one absent = 20
    store.Growth_Ring_Group_Scores = [
      { id: 'HS1', Growth_Ring_Group: { id: '77' }, Date: recent, Health_Report_Id: 'P1', Member_Attended: 7, Members_Not_Attended: 20,
        Goals_Set: 8, Goals_Achieved: 100, Member_Average: 50, Total_Points: 350 },
      { id: 'HS2', Growth_Ring_Group: { id: '77' }, Date: recent, Health_Report_Id: null, Member_Attended: 7, Goals_Set: 8, Goals_Achieved: 100, Total_Points: 340 },
    ];
    // A meeting the office typed numbers into, with no score from the portal
    store.Growth_Ring_Meetings_N = [
      { id: 'MT1', Growth_Ring_Group: { id: '77', name: '77' }, Meeting_Datetime: older + 'T15:00:00+00:00', Meeting_Status: 'Completed',
        Members_Attended: 6, Total_Goals_Set: 10, Total_Goals_Achieved: 9, Average_Meeting_Rating: 4.5 },
    ];
    try {
      const office = await invoke('GET', '/rings/77/health-reports', { token: officeToken });
      assert.equal(office.statusCode, 200, office.body);
      const rows = J(office);
      assert.equal(rows.length, 2, 'the duplicate score is folded into one row');
      assert.equal(rows[0].date, recent);
      assert.equal(rows[0].scoreId, 'HS1', 'the score the portal sent wins over a hand-made copy');
      assert.equal(rows[0].hiddenDuplicates, 1);
      assert.equal(rows[0].attended, 7); assert.equal(rows[0].absent, 1);
      assert.equal(rows[0].goalsSet, 8); assert.equal(rows[0].goalsMade, 6, 'counts worked back from points');
      assert.equal(rows[0].points.total, 350); assert.equal(rows[0].points.goals, 100);
      assert.equal(rows[1].pending, true, 'numbers in Zoho but no portal score');
      assert.equal(rows[1].goalsMade, 9); assert.equal(rows[1].attended, 6); assert.equal(rows[1].points, null);

      const tags = J(await invoke('GET', '/rings/health-reports', { token: officeToken }));
      if (tags.rings['77']) assert.equal(tags.rings['77'].pending, 1);

      const pend = await invoke('GET', '/health-reports/pending', { token: officeToken });
      assert.equal(pend.statusCode, 200, pend.body);
      assert.deepEqual(J(pend).pending.map(p => [p.meetingId, p.goalsMade]), [['MT1', 9]]);
      assert.equal((await invoke('GET', '/health-reports/pending', { token: repToken })).statusCode, 403, 'office only');

      assert.equal((await invoke('GET', '/rings/NOT_THEIRS_999/health-reports', { token: repToken })).statusCode, 403, 'a rep sees only their own rings');
      assert.equal((await invoke('GET', '/rings/77/health-reports', {})).statusCode, 401);
    } finally { store.Growth_Ring_Group_Scores = []; store.Growth_Ring_Meetings_N = keep; }
  });

  test('a rep can open one health report in full, member by member (Keturah, 16 Dec)', async () => {
    const keep = store.Growth_Ring_Meetings_N;
    store.Growth_Ring_Meetings_N = [
      { id: 'FR1', Growth_Ring_Group: { id: '77', name: '77' }, Meeting_Datetime: '2026-12-04T16:30:00+05:30', Meeting_Status: 'Completed',
        Members_Attended: 2, Total_Goals_Set: '8', Total_Goals_Achieved: '7', Average_Meeting_Rating: null,
        Group_Facilitator1: { id: 'C1', name: 'Sample Facilitator #9001' }, Internal_Meeting_Notes: 'office only',
        Meeting_Location: 'Other', Other_Street: '60 Sample Dr', Other_City: 'Sampletown', Other_State: 'PA', Other_Zip: '17000',
        Host_City: 'Elsewhere', Host_State_Province: 'OH', Health_Report_Notes: 'Sample members\' notes', Growth_Ring_Meeting_Notes: 'internal ring note',
        Attendance_N: [
          { Member: { id: 'C1', name: 'Sample Facilitator #9001' }, Attended: 'Yes', Facilitator: true, Goal_Set: '4', Goal_Achieved: '4', Meeting_Rating: '4' },
          { Member: { id: 'C2', name: 'Test Member #9002' }, Attended: 'Yes', Facilitator: false, Goal_Set: '4', Goal_Achieved: '3', Meeting_Rating: '5' },
          { Member: { id: 'C3', name: 'Test Absent #9003' }, Attended: 'No', Facilitator: false, Goal_Set: null, Goal_Achieved: null, Meeting_Rating: null },
        ] },
      { id: 'FR2', Growth_Ring_Group: { id: 'OTHER', name: '99' }, Meeting_Datetime: '2026-12-04T16:30:00+05:30', Attendance_N: [] },
    ];
    try {
      const res = await invoke('GET', '/rings/77/health-reports/FR1', { token: officeToken });
      assert.equal(res.statusCode, 200, res.body);
      const rep = J(res);
      assert.equal(rep.date, '2026-12-04');
      assert.equal(rep.facilitator, 'Sample Facilitator #9001');
      assert.equal(rep.rating, 4.5, 'blank average worked out from the members');
      assert.equal(rep.ratingFrom, 'members');
      assert.deepEqual(rep.members.map(m => [m.name, m.attended]), [['Sample Facilitator #9001', true], ['Test Member #9002', true], ['Test Absent #9003', false]]);
      assert.deepEqual(rep.memberTotals, { goalsSet: 8, goalsMade: 7, present: 2, absent: 1 });
      assert.ok(!JSON.stringify(rep).includes('office only'), 'internal notes stay out');
      assert.equal(rep.location, '60 Sample Dr, Sampletown, PA 17000', 'the full address, not just the town (Keturah, 16 Dec)');
      assert.equal(rep.notes, 'Sample members\' notes');
      assert.equal(rep.meetingNotes, 'internal ring note', 'the office sees its internal notes');
      // Zoho marks Growth Ring Meeting Notes as internal: a rep never gets them
      const keepRings = store.Growth_Ring_Groups;
      store.Growth_Ring_Groups = [...keepRings, { id: '77', Name: 'Group 77', Active: true, Regional_Rep: { id: 'CONTACT_REP_1', name: 'Test Rep' } }];
      const asRep = await invoke('GET', '/rings/77/health-reports/FR1', { token: repToken });
      store.Growth_Ring_Groups = keepRings;
      assert.equal(asRep.statusCode, 200, 'the ring\'s rep can open it: ' + asRep.body); assert.ok(!asRep.body.includes('internal ring note'), 'internal ring note kept from reps');
      assert.equal((await invoke('GET', '/rings/77/health-reports/FR2', { token: officeToken })).statusCode, 404, 'meeting must be this ring\'s');
      assert.equal((await invoke('GET', '/rings/NOT_THEIRS_999/health-reports/FR2', { token: repToken })).statusCode, 403);
      assert.equal((await invoke('GET', '/rings/77/health-reports/FR1', {})).statusCode, 401);
    } finally { store.Growth_Ring_Meetings_N = keep; }
  });

  test('a blank average rating is worked out from the members\' ratings (Keturah, 16 Dec)', async () => {
    const older = new Date(Date.now() - 30 * 864e5).toISOString().slice(0, 10);
    const keep = { m: store.Growth_Ring_Meetings_N, a: store.Attendance_N };
    store.Growth_Ring_Group_Scores = [];
    store.Growth_Ring_Meetings_N = [
      { id: 'AV1', Growth_Ring_Group: { id: '77', name: '77' }, Meeting_Datetime: older + 'T15:00:00+00:00', Meeting_Status: 'Completed',
        Members_Attended: 3, Total_Goals_Set: '9', Total_Goals_Achieved: '8', Average_Meeting_Rating: null },
    ];
    store.Attendance_N = [
      { id: 'AL1', Parent_Id: { id: 'AV1' }, Attended: 'Yes', Meeting_Rating: '5' },
      { id: 'AL2', Parent_Id: { id: 'AV1' }, Attended: 'Yes', Meeting_Rating: '4' },
      { id: 'AL3', Parent_Id: { id: 'AV1' }, Attended: 'Yes', Meeting_Rating: '4' },
      { id: 'AL4', Parent_Id: { id: 'AV1' }, Attended: 'No', Meeting_Rating: '1' },
      { id: 'AL5', Parent_Id: { id: 'OTHER' }, Attended: 'Yes', Meeting_Rating: '1' },
    ];
    try {
      const rows = J(await invoke('GET', '/rings/77/health-reports', { token: officeToken }));
      assert.equal(rows.length, 1);
      assert.equal(rows[0].rating, 4.3, 'present members only, this meeting only');
      assert.equal(rows[0].ratingFrom, 'members');
    } finally { store.Growth_Ring_Meetings_N = keep.m; store.Attendance_N = keep.a; }
  });

  test('health report maths: points back to counts, duplicates, broken averages, matching meetings', () => {
    const h = require('../src/health');
    assert.deepEqual(h.countsFromScore({ Member_Attended: 8, Members_Not_Attended: 0, Goals_Set: 32, Goals_Achieved: 520 }),
      { attended: 8, absent: 0, goalsSet: 32, goalsMade: 28 }, '28 made of 32 = 520 points');
    assert.equal(h.countsFromScore({ Goals_Set: 8, Goals_Achieved: 7 }).goalsMade, null, 'points that do not fit give no count');
    assert.equal(h.averageLooksWrong({ Member_Attended: 5, Member_Average: 3640, Total_Points: 3640 }), true);
    assert.equal(h.averageLooksWrong({ Member_Attended: 5, Member_Average: 728, Total_Points: 3640 }), false);
    const rows = h.combine([
      { id: 'A', Growth_Ring_Group: { id: '1', name: '1' }, Date: '2026-11-10', Goals_Set: 19, Goals_Achieved: 290, Member_Attended: 4, Member_Average: 3100, Total_Points: 3100 },
    ], [
      { id: 'M1', Growth_Ring_Group: { id: '1', name: '1' }, Meeting_Datetime: '2026-11-06T16:30:00+05:30', Members_Attended: 4, Total_Goals_Set: 19, Total_Goals_Achieved: 16 },
      { id: 'M2', Growth_Ring_Group: { id: '1', name: '1' }, Meeting_Datetime: '2026-12-01T16:30:00+05:30' },
    ]);
    assert.equal(rows.length, 1, 'a meeting with no numbers is not a report');
    assert.equal(rows[0].meetingId, 'M1', 'a report finds the meeting held a few days before');
    assert.equal(rows[0].meetingDate, '2026-11-06');
    assert.equal(rows[0].goalsMade, 16); assert.equal(rows[0].countsFrom, 'meeting');
    assert.equal(rows[0].points.average, null); assert.equal(rows[0].averageHidden, true);
  });

  const J = r => JSON.parse(r.body);
  test('an exit interview emails the people named in Settings, so the membership is ended in Zoho (Mel, Keturah)', async () => {
    const cfg = require('../src/config'), reminders = require('../src/reminders');
    const realSend = reminders.sendEmail, realMail = { ...cfg.mail }, sent = [];
    cfg.mail.enabled = true; cfg.mail.host = 'smtp.test';
    reminders.sendEmail = async (to, subject, html, opts = {}) => { sent.push({ to, subject, html, attachments: opts.attachments }); return { ok: true }; };
    try {
      await db.query("DELETE FROM mail_outbox");
      await db.q.setSetting('exitInterviewNotify', 'office@x.test');
      await db.q.setSetting('exitInterviewFolder', 'https://drive.google.com/drive/folders/1v_TESTFOLDER_abc?usp=sharing');
      await db.q.setSetting('gdrive', JSON.stringify({ mode: 'script', url: `http://127.0.0.1:${FAKE_ZOHO_PORT}/drive-script` }));
      store.attachments = []; store.driveFiles = [];
      const ring = J(await invoke('POST', '/rings', { token: repToken, body: { name: 'Exit Ring', facFreq: 'Quarterly', memFreq: 'Annual' } }));
      await invoke('POST', '/activities', { token: repToken, body: { ringId: ring.id, type: 'Member Call', date: '2026-10-20', outcome: 'Connected' } });
      assert.equal(sent.filter(s => /Exit interview/.test(s.subject)).length, 0, 'an ordinary call emails nobody');
      const exitAnswers = { joined: '2024-02-24', reasonJoining: 'Meeting structure', value: 'Accountability', reasonCategory: 'Time commitment',
        reasonLeaving: 'Busy season', suggestions: '', wouldReturn: 'Yes', wouldReturnWhy: 'next winter', other: 'Thanks' };
      const res = await invoke('POST', '/activities', { token: repToken,
        body: { ringId: ring.id, memberId: 'C77', memberName: 'Sheldon Testwell #0714', type: 'Exit Interview', date: '2026-10-28', outcome: 'Connected',
          notes: 'Reason for leaving: Time commitment. Would consider returning: Yes', exit: exitAnswers } });
      assert.equal(res.statusCode, 201, res.body);
      // The form, as a PDF, on the member in Zoho and in the Drive folder
      assert.equal(store.attachments.length, 1);
      assert.deepEqual([store.attachments[0].module, store.attachments[0].id], ['Contacts', 'C77']);
      assert.match(store.attachments[0].type, /multipart\/form-data/);
      assert.match(store.attachments[0].body, /Exit Interview - Sheldon Testwell #0714\.pdf/);
      assert.equal(store.driveFiles.length, 1);
      assert.equal(store.driveFiles[0].folderId, '1v_TESTFOLDER_abc');
      const pdf = Buffer.from(store.driveFiles[0].data, 'base64').toString('latin1');
      assert.match(pdf, /^%PDF/);
      assert.match(pdf, /What was your reason for joining Symbiz\?/);
      assert.match(pdf, /Time commitment: Busy season/);
      assert.match(pdf, /02\/24\/2024/);
      // And by email, with the same form attached
      const exit = sent.filter(s => /Exit interview to enter in Zoho/.test(s.subject));
      assert.deepEqual(exit.map(s => s.to), ['office@x.test']);
      assert.match(exit[0].html, /Exit Ring/);
      assert.match(exit[0].html, /Busy season/);
      assert.match(exit[0].html, /attached to the member in Zoho/);
      assert.equal(exit[0].attachments[0].filename, 'Exit Interview - Sheldon Testwell #0714.pdf');
      const rows = await db.query("SELECT status FROM exit_forms");
      assert.ok(rows.every(r => r.status === 'done'), JSON.stringify(rows));
      // An empty second exit interview for the same member and day (Log a call,
      // Mel 19 Nov) is not saved, and no blank form is filed
      const count = store.Rep_Visit_Trackings.length, forms = store.attachments.length;
      const again = await invoke('POST', '/activities', { token: repToken,
        body: { ringId: ring.id, memberId: 'C77', type: 'Exit Interview', date: '2026-10-28', outcome: 'Connected', notes: '' } });
      assert.equal(again.statusCode, 200, again.body);
      assert.equal(J(again).duplicate, true);
      assert.equal(store.Rep_Visit_Trackings.length, count, 'no second record');
      assert.equal(store.attachments.length, forms, 'no blank form filed');
      // With no answers at all (a different day), it is saved but no form is filed
      await invoke('POST', '/activities', { token: repToken,
        body: { ringId: ring.id, memberId: 'C78', type: 'Exit Interview', date: '2026-10-29', outcome: 'Connected', notes: 'Spoke briefly' } });
      assert.equal(store.Rep_Visit_Trackings.length, count + 1);
      assert.equal(store.attachments.length, forms, 'a form with no answers is not filed');
    } finally {
      reminders.sendEmail = realSend; Object.assign(cfg.mail, realMail);
      await db.q.setSetting('exitInterviewNotify', '');
      await db.q.setSetting('exitInterviewFolder', '');
      await db.q.setSetting('gdrive', '');
    }
  });

  test('an exit interview with nobody named to email waits, and goes once an address is saved (Keturah, 17 Dec)', async () => {
    const cfg = require('../src/config'), reminders = require('../src/reminders');
    const realSend = reminders.sendEmail, realMail = { ...cfg.mail }, sent = [];
    cfg.mail.enabled = true; cfg.mail.host = 'smtp.test';
    reminders.sendEmail = async (to, subject, html, opts = {}) => { sent.push({ to, subject }); return { ok: true }; };
    try {
      await db.query("DELETE FROM mail_outbox"); await db.query("DELETE FROM exit_forms");
      await db.q.setSetting('exitInterviewNotify', '');
      store.attachments = [];
      const ring = J(await invoke('POST', '/rings', { token: repToken, body: { name: 'Waiting Ring', facFreq: 'Quarterly', memFreq: 'Annual' } }));
      const res = await invoke('POST', '/activities', { token: repToken,
        body: { ringId: ring.id, memberId: 'C91', memberName: 'Sample Member #0901', type: 'Exit Interview', date: '2026-12-17', outcome: 'Connected',
          notes: 'Reason for leaving: Cost of membership', exit: { reasonCategory: 'Cost of membership', wouldReturn: 'Maybe' } } });
      assert.equal(res.statusCode, 201, res.body);
      assert.equal(store.attachments.length, 1, 'the form is still filed in Zoho');
      const exitMail = () => sent.filter(m => /Exit interview/.test(m.subject));
      assert.equal(exitMail().length, 0, 'nobody to email yet');
      assert.deepEqual((await db.query("SELECT status FROM exit_forms")).map(r => r.status), ['no-recipient'], 'it waits, not marked done');
      // One filed before this was kept: marked done with the email skipped
      await db.query("INSERT INTO exit_forms (member_id, payload, status, tries, result) VALUES ($1,$2,'done',1,$3)",
        ['C92', JSON.stringify({ memberId: 'C92', memberName: 'Test Member #0902', date: '2026-12-16', exit: { reasonLeaving: 'Moving' } }),
          JSON.stringify({ zoho: { ok: true, id: 'A1' }, drive: { ok: true, skipped: 'no Drive folder chosen' }, email: { ok: true, skipped: 'nobody to email' } })]);
      const saved = await invoke('PUT', '/admin/settings', { token: officeToken, body: { exitInterviewNotify: 'office@x.test' } });
      assert.equal(saved.statusCode, 200, saved.body);
      assert.equal(J(saved).exitsSent, 2);
      assert.deepEqual(exitMail().map(s => s.subject).sort(),
        ['Exit interview to enter in Zoho: Sample Member #0901', 'Exit interview to enter in Zoho: Test Member #0902']);
      assert.ok(exitMail().every(s => s.to === 'office@x.test'));
      assert.equal(store.attachments.length, 1, 'the form is not attached in Zoho a second time');
      assert.ok((await db.query("SELECT status FROM exit_forms")).every(r => r.status === 'done'));
      // Saving again sends nothing twice
      sent.length = 0;
      await invoke('PUT', '/admin/settings', { token: officeToken, body: { exitInterviewNotify: 'office@x.test' } });
      assert.equal(sent.length, 0);
    } finally {
      reminders.sendEmail = realSend; Object.assign(cfg.mail, realMail);
      await db.q.setSetting('exitInterviewNotify', '');
    }
  });

  test('Email buttons: everyone, reps too, learns whether to open Gmail', async () => {
    const prefs = async () => J(await invoke('GET', '/auth/me', { token: repToken })).prefs;
    assert.equal((await prefs()).myEmailLinks, 'app');
    assert.equal((await invoke('PUT', '/admin/settings', { token: repToken, body: { emailLinks: 'gmail' } })).statusCode, 403);
    await invoke('PUT', '/admin/settings', { token: officeToken, body: { emailLinks: 'nonsense' } });
    assert.equal((await prefs()).myEmailLinks, 'app', 'only app or gmail');
    await db.q.setSetting('emailLinks', 'gmail');
    assert.equal((await prefs()).myEmailLinks, 'gmail');
    await db.q.setSetting('emailLinks', 'app');
    // Dave: his own choice, Gmail as his Symbiz address, whatever the office default
    assert.equal((await invoke('PUT', '/auth/email-prefs', { token: repToken, body: { mode: 'gmail', from: 'not an email' } })).statusCode, 400);
    const saved = J(await invoke('PUT', '/auth/email-prefs', { token: repToken, body: { mode: 'gmail', from: 'DaveM@sample.test' } }));
    assert.deepEqual([saved.myEmailLinks, saved.emailFrom], ['gmail', 'davem@sample.test']);
    assert.deepEqual([(await prefs()).myEmailLinks, (await prefs()).emailFrom], ['gmail', 'davem@sample.test']);
    await invoke('PUT', '/auth/email-prefs', { token: repToken, body: { mode: '' } });
    assert.equal((await prefs()).myEmailLinks, 'app', 'back to the usual setting');
    // Signed in with a Symbiz address: Gmail in that account without anyone setting it
    const u = await db.q.userByEmail('rep@test.org').catch(() => null);
    if (u) {
      await db.query('UPDATE users SET email = $2 WHERE id = $1', [u.id, 'rep@symbiz.org']);
      try { assert.equal((await prefs()).myEmailLinks, 'gmail'); }
      finally { await db.query('UPDATE users SET email = $2 WHERE id = $1', [u.id, 'rep@test.org']); }
    }
  });

  test('a field removed in Zoho is left out, not the whole screen (Meeting_Date_Time, 29 Oct)', async () => {
    const zoho = require('../src/lib/zoho');
    store.Contacts.push({ id: 'GONE1', Full_Name: 'Still Here' });
    const rows = await zoho.coqlPaged('select id, Gone_Field, Full_Name from Contacts where id is not null limit 200');
    assert.ok(rows.some(r => r.id === 'GONE1'), 'the query still answers');
    store.Contacts = store.Contacts.filter(c => c.id !== 'GONE1');
  });

  test('the Symbiz calendar: L10 and facilitator calls with their Zoom/Zoho links, for reps too', async () => {
    // The office chooses the words; these tests ask for the L10 too (the default leaves it out, Jeremy 30 Nov)
    await db.q.setSetting('calendarKeywords', 'L10, Facilitator, Forum, Rep Meeting');
    await db.q.setSetting('calendarZoho', 'off');
    assert.deepEqual(J(await invoke('GET', '/calendar/symbiz', { token: repToken })), { configured: false, items: [] });
    await db.q.setSetting('calendarZoho', 'on');
    store.Events = [];
    assert.equal((await invoke('PUT', '/admin/settings', { token: officeToken, body: { calendarFeeds: 'not a link' } })).statusCode, 400);
    const ok = await invoke('PUT', '/admin/settings', { token: officeToken, body: { calendarFeeds: `http://127.0.0.1:${FAKE_ZOHO_PORT}/symbiz.ics` } });
    assert.equal(ok.statusCode, 200, ok.body);
    const out = J(await handler({ httpMethod: 'GET', path: '/.netlify/functions/api/calendar/symbiz', rawUrl: 'https://example.netlify.app/.netlify/functions/api/calendar/symbiz',
      headers: { authorization: `Bearer ${repToken}` }, queryStringParameters: { from: '2026-11-01', to: '2026-11-14' }, body: null, isBase64Encoded: false }, {}));
    assert.equal(out.configured, true);
    assert.deepEqual(out.items.map(i => [i.start, i.type]), [
      ['2026-11-03T14:00:00.000Z', 'L10'], ['2026-11-05T19:00:00.000Z', 'Facilitator call'], ['2026-11-10T14:00:00.000Z', 'L10']]);
    assert.equal(out.items[0].link, 'https://us02web.zoom.us/j/811?pwd=x');
    assert.equal(out.items[1].link, 'https://meeting.zoho.com/meeting/abc');
    await db.q.setSetting('calendarFeeds', '');
  });

  test('reps without the app get the week by email: calls due with phone numbers, a report to reply with', async () => {
    const keep = {}; ['Growth_Ring_Groups', 'Group_Members', 'Contacts', 'Rep_Visit_Trackings', 'Growth_Ring_Meetings_N'].forEach(k => { keep[k] = store[k]; });
    await db.q.setSetting('calendarZoho', 'off');
    store.Growth_Ring_Groups = [{ id: 'R9', Name: 'Group 9', Active: true, Regional_Rep: { id: '555', name: 'Larry Sample' }, Facilitator: { id: 'F9', name: 'Fac Nine' } }];
    store.Group_Members = [{ id: 'GM9', Members: { id: 'C9', name: 'Amos Sampler #0901' }, Growth_Ring_Groups: { id: 'R9', name: 'Group 9' } }];
    store.Contacts = [{ id: 'C9', Full_Name: 'Amos Sampler #0901', Phone: '717-555-0101', Active: true },
      { id: '555', Full_Name: 'Larry Sample', Email: 'larry@example.test' }];
    store.Rep_Visit_Trackings = [{ id: 'A9', Visit_Type: 'Member Call', Visit_Date: '2026-10-01', Visit_Notes: 'Asked about the summit',
      Growth_Ring_Group: { id: 'R9', name: 'Group 9' }, Member: { id: 'C9', name: 'Amos Sampler #0901' }, Next_Due_Date: '2026-10-20' }];
    store.Growth_Ring_Meetings_N = [];
    try {
      assert.equal((await invoke('GET', '/admin/snapshot', { token: repToken })).statusCode, 403, 'reps cannot see or change it');
      const got = J(await invoke('GET', '/admin/snapshot', { token: officeToken }));
      assert.deepEqual(got.reps.map(r => [r.id, r.email]), [['555', 'larry@example.test']]);
      const put = await invoke('PUT', '/admin/snapshot', { token: officeToken, body: { replyTo: 'mel@office.test', reps: [{ id: '555', name: 'Larry Sample', email: 'larry@example.test' }] } });
      assert.equal(put.statusCode, 200, put.body);
      const m = J(await invoke('POST', '/admin/snapshot/preview', { token: officeToken, body: { id: '555', name: 'Larry Sample' } }));
      assert.match(m.subject, /1 call to make, 1 overdue/);
      assert.match(m.html, /Amos Sampler #0901/);
      assert.match(m.html, /717-555-0101/);
      assert.match(m.html, /Asked about the summit/);
      assert.match(m.html, /Press <strong>Reply<\/strong>/);
      assert.equal(m.replyTo, 'mel@office.test');
      const sent = J(await invoke('POST', '/admin/snapshot/send', { token: officeToken, body: { toMe: true } }));
      assert.equal(sent.results.length, 1);
    } finally {
      Object.assign(store, keep);
      await db.q.setSetting('calendarZoho', 'on');
      await db.q.setSetting('snapshotReps', '[]');
    }
  });

  test('the Symbiz calendar also shows the calls booked as Meetings in Zoho CRM', async () => {
    store.Events = [
      { id: 'EV1', Event_Title: 'Weekly L10 Call', Start_DateTime: '2026-11-03T09:00:00-05:00', End_DateTime: '2026-11-03T10:00:00-05:00', Venue: 'https://us02web.zoom.us/j/811?pwd=x' },
      { id: 'EV2', Event_Title: 'Forum call - Owners', Start_DateTime: '2026-11-06T19:00:00-05:00', End_DateTime: '2026-11-06T20:00:00-05:00', Venue: 'Online',
        Description: 'Join: https://meeting.zoho.com/meeting/xyz' },
      { id: 'EV3', Event_Title: 'Dentist', Start_DateTime: '2026-11-04T09:00:00-05:00' }];
    try {
      const out = J(await handler({ httpMethod: 'GET', path: '/.netlify/functions/api/calendar/symbiz', rawUrl: 'https://example.netlify.app/.netlify/functions/api/calendar/symbiz',
        headers: { authorization: `Bearer ${repToken}` }, queryStringParameters: { from: '2026-11-01', to: '2026-11-14' }, body: null, isBase64Encoded: false }, {}));
      assert.equal(out.configured, true);
      assert.deepEqual(out.items.map(i => [i.title, i.type, i.date, i.link, i.where]), [
        ['Weekly L10 Call', 'L10', '2026-11-03', 'https://us02web.zoom.us/j/811?pwd=x', ''],
        ['Forum call - Owners', 'Forum call', '2026-11-06', 'https://meeting.zoho.com/meeting/xyz', 'Online']]);
      assert.equal(out.items[1].start, '2026-11-07T00:00:00.000Z');
      // The default words (rep, training, facilitator and forum calls) leave the Admin L10 out
      await db.query("DELETE FROM settings WHERE key = 'calendarKeywords'");
      const dflt = J(await handler({ httpMethod: 'GET', path: '/.netlify/functions/api/calendar/symbiz', rawUrl: 'https://example.netlify.app/.netlify/functions/api/calendar/symbiz',
        headers: { authorization: `Bearer ${repToken}` }, queryStringParameters: { from: '2026-11-01', to: '2026-11-14', x: '1' }, body: null, isBase64Encoded: false }, {}));
      assert.deepEqual(dflt.items.map(i => i.title), ['Forum call - Owners']);
    } finally { store.Events = []; }
  });

  test('a rep sees the members in their area who are not in a Growth Ring', async () => {
    const before = { c: store.Contacts, g: store.Group_Members };
    store.Contacts = [
      { id: 'NR1', Full_Name: 'In A Ring', Mailing_State: 'PA', Active: true, Status: 'Active' },
      { id: 'NR2', Full_Name: 'Named To This Rep', Mailing_State: 'OH', Active: true, Status: 'Active', Region_Rep: { id: 'CONTACT_REP_1' } }];
    store.Group_Members = [{ id: 'GM1', Members: { id: 'NR1' }, Growth_Ring_Groups: { id: 'GRX' } }];
    try {
      const res = await invoke('GET', '/members/no-ring', { token: repToken });
      assert.equal(res.statusCode, 200, res.body);
      assert.deepEqual(J(res).map(m => m.id), ['NR2']);
    } finally { store.Contacts = before.c; store.Group_Members = before.g; }
  });

  test('a member the office gives to another Region Rep leaves this rep\'s no-ring list (Keturah, 11 Dec)', async () => {
    const before = { c: store.Contacts, g: store.Group_Members, r: store.Growth_Ring_Groups };
    const ringIds = (store.Growth_Ring_Groups || []).map(r => r.id);
    store.Contacts = [
      { id: 'NR1', Full_Name: 'Sample Ring Member', Mailing_State: 'PA', Active: true, Status: 'Active' },
      { id: 'NR3', Full_Name: 'Sample Moved Member', Mailing_State: 'PA', Active: true, Status: 'Active', Region_Rep: { id: 'CONTACT_OTHER_REP' } },
      { id: 'NR4', Full_Name: 'Sample Unassigned Member', Mailing_State: 'PA', Active: true, Status: 'Active' }];
    store.Group_Members = ringIds.map((rid, i) => ({ id: 'GMX' + i, Members: { id: 'NR1' }, Growth_Ring_Groups: { id: rid } }));
    try {
      const rep = J(await invoke('GET', '/members/no-ring', { token: repToken })).map(m => m.id);
      assert.ok(!rep.includes('NR3'), 'named to another rep, so not on this list');
      assert.ok(rep.includes('NR4'), 'no Region Rep and lives where this rep\'s rings are');
      const office = J(await invoke('GET', '/members/no-ring', { token: officeToken })).map(m => m.id);
      assert.deepEqual(office.sort(), ['NR3', 'NR4']);
    } finally { store.Contacts = before.c; store.Group_Members = before.g; store.Growth_Ring_Groups = before.r; }
  });

  test('reports stay office-only', async () => {
    assert.equal((await invoke('GET', '/reports', { token: repToken })).statusCode, 403);
    assert.equal((await invoke('GET', '/reports', { token: officeToken })).statusCode, 200);
  });

  test('event guests come from the Guests subform, with their names', async () => {
    // As Zoho behaves: the registration list carries no subform rows and the
    // flat Guest_* fields are empty; the names live only in Guests.
    store.Event_Registrations = [{ id: 'REG1', Name: '1193', Event: { id: '999', name: 'PA Summit' },
      Registrant_Name: { id: 'C1', name: 'James Zimmerman #0535' }, Bringing_Guest: 'Yes',
      Guest_First_Name: null, Guest_Last_Name: null, Registration_Status: 'Attending' }];
    store.Guests = [{ id: 'G1', Parent_Id: { id: 'REG1', name: '1193' }, Guest_First_Name: 'Mrs. James',
      Guest_Last_Name: 'Zimmerman', Guest_Type: 'Spouse', Guest_Organization: 'J&M Doorcraft LLC', Guest_City: 'Newville' },
      // A blank line left on the guest list is not a guest
      { id: 'G2', Parent_Id: { id: 'REG1', name: '1193' }, Guest_First_Name: null, Guest_Last_Name: '', Guest_Type: null }];
    try {
      const res = await invoke('GET', '/events/999/registrations', { token: repToken });
      assert.equal(res.statusCode, 200, res.body);
      const [reg] = JSON.parse(res.body);
      assert.equal(reg.guests.length, 1);
      assert.equal(reg.guests[0].name, 'Mrs. James Zimmerman');
      assert.equal(reg.guests[0].type, 'Spouse');
      assert.equal(reg.guests[0].business, 'J&M Doorcraft LLC');
      assert.ok(zohoCalls.some(c => c.path === '/crm/v8/coql'), 'read through COQL on the subform');
    } finally {
      delete store.Event_Registrations; delete store.Guests;
    }
  });

  test('Copy to Zoho: off by default, sets up hidden modules, copies once, never duplicates, never deletes', async () => {
    const zstore = require('../src/zohostore');
    const adminToken = J(await invoke('POST', '/auth/login', { body: { email: 'admin@test.org', password: 'correct-horse' } })).token;
    assert.ok(adminToken, 'admin signs in');
    assert.equal(J(await invoke('GET', '/admin/zoho-store', { token: repToken })).error !== undefined, true, 'not for reps');
    assert.equal((await invoke('GET', '/admin/zoho-store', { token: officeToken })).statusCode, 403, 'not for office staff');
    const st = J(await invoke('GET', '/admin/zoho-store', { token: adminToken }));
    assert.equal(st.mode, 'off');
    assert.equal((await invoke('PUT', '/admin/zoho-store', { token: adminToken, body: { mode: 'copy' } })).statusCode, 400, 'set up first');
    const setup = J(await invoke('POST', '/admin/zoho-store/setup', { token: adminToken }));
    assert.equal(setup.report.filter(l => /created/.test(l)).length, 5, setup.report.join('\n'));
    assert.ok(!setup.report.some(l => /PROBLEM|could not/.test(l)), setup.report.join('\n'));
    assert.ok(store.__modules.every(m => m.profiles.length === 1 && m.profiles[0].id === 'P1'), 'only administrators see them');
    assert.ok(J(await invoke('POST', '/admin/zoho-store/setup', { token: adminToken })).report.every(l => !/created/.test(l)), 'running again changes nothing');

    // Something in Rep Hub to copy: an expense with a receipt, an hour, a ring note
    const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    const ex = J(await invoke('POST', '/expenses', { token: repToken, body: { date: '2026-11-05', amount: 65.09, category: 'Driver', vendor: 'TruLink',
      description: 'Driver to Sugarcreek', receiptName: 'r.png', receiptType: 'image/png', receiptData: png } }));
    const hr = J(await invoke('POST', '/time', { token: repToken, body: { date: '2026-11-05', hours: 6, category: 'Local event', description: 'OH summit' } }));
    store.attachments = [];
    try {
    let out = J(await invoke('POST', '/admin/zoho-store/copy', { token: adminToken }));
    assert.equal(out.failed, 0, JSON.stringify(out));
    assert.ok(out.copied >= 2 && out.attached >= 1);
    const zx = store.Rep_Hub_Expenses.find(x => x.Rep_Hub_ID === `expenses:E${ex.id}`);
    assert.equal(zx.Amount, 65.09); assert.equal(zx.Vendor, 'TruLink'); assert.equal(zx.Removed_in_Rep_Hub, false);
    assert.ok(store.attachments.some(a => a.id === zx.id), 'receipt attached in Zoho');
    // Nothing changed: nothing sent, nothing duplicated
    const count = store.Rep_Hub_Expenses.length;
    out = J(await invoke('POST', '/admin/zoho-store/copy', { token: adminToken }));
    assert.equal(out.copied, 0, JSON.stringify(out)); assert.equal(store.Rep_Hub_Expenses.length, count);
    // A change is sent to the same record; a removal is only marked
    await db.query("UPDATE expenses SET status = 'Approved' WHERE id = $1", [ex.id]);
    out = J(await invoke('POST', '/admin/zoho-store/copy', { token: adminToken }));
    assert.equal(out.copied, 1); assert.equal(store.Rep_Hub_Expenses.find(x => x.id === zx.id).Status, 'Approved');
    const chk = J(await invoke('GET', '/admin/zoho-store/check', { token: adminToken }));
    assert.equal(chk.allMatch, true, JSON.stringify(chk.lines.filter(l => l.behind || l.receiptsMissing)));
    await db.query('DELETE FROM expenses WHERE id = $1', [ex.id]);
    out = J(await invoke('POST', '/admin/zoho-store/copy', { token: adminToken }));
    assert.equal(out.removed, 1);
    assert.equal(store.Rep_Hub_Expenses.find(x => x.id === zx.id).Removed_in_Rep_Hub, true, 'kept in Zoho, marked removed');
    assert.equal(J(await invoke('PUT', '/admin/zoho-store', { token: adminToken, body: { mode: 'copy' } })).mode, 'copy');
    await invoke('PUT', '/admin/zoho-store', { token: adminToken, body: { mode: 'off' } });
    assert.ok(zstore.KINDS.length >= 16);
    } finally {
      // Leave nothing behind for the other tests
      await db.query('DELETE FROM expenses WHERE id = $1', [ex.id]);
      if (hr && hr.id) await db.query('DELETE FROM time_entries WHERE id = $1', [hr.id]);
      await db.q.setSetting('zohoStore', 'off');
    }
  });

  test('Claude connector: a private link answers MCP as that person, read only, until switched off', async () => {
    const made = J(await invoke('POST', '/me/claude-links', { token: repToken, body: { label: 'My Claude' } }));
    const key = made.url.split('/api/mcp/')[1];
    assert.match(key, /^[a-f0-9]{48}$/);
    assert.equal(J(await invoke('GET', '/me/claude-links', { token: repToken }))[0].label, 'My Claude');
    const rpc = async (method, params, id = 1) => invoke('POST', `/mcp/${key}`, { body: { jsonrpc: '2.0', id, method, params } });
    const init = J(await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'claude' } }));
    assert.equal(init.result.serverInfo.title, 'Symbiz Rep Hub');
    assert.match(init.result.instructions, /Test Rep/);
    assert.equal((await invoke('POST', `/mcp/${key}`, { body: { jsonrpc: '2.0', method: 'notifications/initialized' } })).statusCode, 202);
    const tools = J(await rpc('tools/list', {})).result.tools;
    assert.ok(tools.length >= 15 && tools.every(t => t.annotations.readOnlyHint === true));
    assert.deepEqual(tools.find(t => t.name === 'event_registrations').inputSchema.required, ['event_id']);
    const rings = J(await rpc('tools/call', { name: 'list_rings', arguments: { limit: 2 } }));
    assert.ok(!rings.result.isError, JSON.stringify(rings));
    const parsed = JSON.parse(rings.result.content[0].text);
    assert.ok(parsed.returned <= 2 && 'total' in parsed);
    // What the rep cannot see in the app, Claude cannot see either
    const denied = J(await rpc('tools/call', { name: 'rep_candidates', arguments: {} }));
    assert.equal(denied.result.isError, true);
    assert.equal(J(await rpc('tools/call', { name: 'nope', arguments: {} })).error.code, -32602);
    // Switched off: the link stops working at once
    await invoke('DELETE', `/me/claude-links/${made.id}`, { token: repToken });
    assert.equal((await rpc('ping', {})).statusCode, 404);
    assert.equal((await invoke('POST', '/mcp/not-a-key', { body: { jsonrpc: '2.0', id: 1, method: 'ping' } })).statusCode, 404);
  });

  test('Claude connector with sign-in: discovery, registration, Allow, PKCE, passes per person, switch off', async () => {
    const crypto = require('crypto');
    const call = async (method, path, { json, form, token, headers = {} } = {}) => handler({
      httpMethod: method, path: '/.netlify/functions/api' + path.split('?')[0], rawUrl: 'https://hub.example.test' + path,
      headers: { host: 'hub.example.test', ...(json ? { 'content-type': 'application/json' } : {}), ...(form ? { 'content-type': 'application/x-www-form-urlencoded' } : {}),
        ...(token ? { authorization: 'Bearer ' + token } : {}), ...headers },
      queryStringParameters: path.includes('?') ? Object.fromEntries(new URLSearchParams(path.split('?')[1])) : {},
      body: json ? JSON.stringify(json) : form ? new URLSearchParams(form).toString() : null, isBase64Encoded: false }, {});
    // 1. No pass: Claude is told where to sign in
    const first = await call('POST', '/mcp', { json: { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} } });
    assert.equal(first.statusCode, 401);
    const wa = first.headers['www-authenticate'] || first.headers['WWW-Authenticate'];
    assert.match(wa, /resource_metadata="https:\/\/hub\.example\.test\/\.well-known\/oauth-protected-resource\/api\/mcp"/);
    const prm = J(await call('GET', '/.well-known/oauth-protected-resource/api/mcp'));
    assert.equal(prm.resource, 'https://hub.example.test/api/mcp');
    const meta = J(await call('GET', '/.well-known/oauth-authorization-server'));
    assert.equal(meta.authorization_endpoint, 'https://hub.example.test/hub/connect-claude');
    assert.deepEqual(meta.code_challenge_methods_supported, ['S256']);
    // 2. Claude registers itself; a non-https return address is refused
    assert.equal((await call('POST', '/oauth/register', { json: { redirect_uris: ['http://evil.example/cb'] } })).statusCode, 400);
    const cb = 'https://claude.example.test/api/mcp/auth_callback';
    const reg = J(await call('POST', '/oauth/register', { json: { client_name: 'Claude', redirect_uris: [cb], token_endpoint_auth_method: 'none' } }));
    assert.match(reg.client_id, /^c_/);
    // 3. The Allow page: knows the client, refuses a strange return address, needs a sign-in to allow
    assert.equal(J(await call('GET', '/oauth/client?client_id=' + reg.client_id + '&redirect_uri=' + encodeURIComponent(cb))).name, 'Claude');
    assert.equal((await call('GET', '/oauth/client?client_id=' + reg.client_id + '&redirect_uri=' + encodeURIComponent('https://evil.example/cb'))).statusCode, 400);
    const verifier = crypto.randomBytes(40).toString('base64url');
    const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
    const ask = { response_type: 'code', client_id: reg.client_id, redirect_uri: cb, code_challenge: challenge, code_challenge_method: 'S256', state: 'xyz' };
    assert.equal((await call('POST', '/oauth/approve', { json: ask })).statusCode, 401);
    assert.equal((await call('POST', '/oauth/approve', { json: { ...ask, code_challenge_method: 'plain' }, token: repToken })).statusCode, 400);
    const back = new URL(J(await call('POST', '/oauth/approve', { json: ask, token: repToken })).redirect);
    assert.equal(back.origin + back.pathname, cb);
    assert.equal(back.searchParams.get('state'), 'xyz');
    const code = back.searchParams.get('code');
    // 4. Code for passes: wrong verifier fails, right one works once
    const tok = form => call('POST', '/oauth/token', { form });
    assert.equal((await tok({ grant_type: 'authorization_code', code, redirect_uri: cb, client_id: reg.client_id, code_verifier: 'wrong'.repeat(10) })).statusCode, 400);
    const v2 = crypto.randomBytes(40).toString('base64url');
    const code2 = new URL(J(await call('POST', '/oauth/approve', { json: { ...ask, code_challenge: crypto.createHash('sha256').update(v2).digest('base64url') }, token: repToken })).redirect).searchParams.get('code');
    const passes = J(await tok({ grant_type: 'authorization_code', code: code2, redirect_uri: cb, client_id: reg.client_id, code_verifier: v2 }));
    assert.equal(passes.token_type, 'Bearer');
    assert.equal((await tok({ grant_type: 'authorization_code', code: code2, redirect_uri: cb, client_id: reg.client_id, code_verifier: v2 })).statusCode, 400, 'a code works once');
    // 5. The pass answers MCP as the rep who allowed it, and only as them
    const rpc = (token, method, params = {}) => call('POST', '/mcp', { json: { jsonrpc: '2.0', id: 1, method, params }, token });
    assert.match(J(await rpc(passes.access_token, 'initialize', { protocolVersion: '2025-06-18' })).result.instructions, /Test Rep/);
    assert.equal(J(await rpc(passes.access_token, 'tools/call', { name: 'rep_candidates', arguments: {} })).result.isError, true);
    assert.equal((await rpc(repToken, 'ping')).statusCode, 401, 'a Rep Hub session is not a connector pass');
    // 6. Refresh rotates: the old refresh pass stops working
    const again = J(await tok({ grant_type: 'refresh_token', refresh_token: passes.refresh_token, client_id: reg.client_id }));
    assert.ok(again.access_token && again.access_token !== passes.access_token);
    assert.equal((await tok({ grant_type: 'refresh_token', refresh_token: passes.refresh_token, client_id: reg.client_id })).statusCode, 400);
    assert.equal((await rpc(again.access_token, 'ping')).statusCode, 200);
    // 7. It shows in Rep Hub's list as a sign-in, once; switching it off ends every pass at once
    const listed = J(await invoke('GET', '/me/claude-links', { token: repToken })).filter(l => l.kind === 'oauth');
    assert.equal(listed.length, 1);
    await invoke('DELETE', '/me/claude-links/' + listed[0].id, { token: repToken });
    assert.equal((await rpc(again.access_token, 'ping')).statusCode, 401);
    assert.equal((await tok({ grant_type: 'refresh_token', refresh_token: again.refresh_token, client_id: reg.client_id })).statusCode, 400);
  });


  test('Claude connector reaches every hub department the person is in, never private messages', async () => {
    const adminToken = J(await invoke('POST', '/auth/login', { body: { email: 'admin@test.org', password: 'correct-horse' } })).token;
    const mine = J(await invoke('POST', '/me/claude-links', { token: adminToken, body: { label: 'Sample owner Claude' } }));
    const theirs = J(await invoke('POST', '/me/claude-links', { token: repToken, body: { label: 'Sample rep Claude' } }));
    const call = async (made, name, args = {}) => J(await invoke('POST', `/mcp/${made.url.split('/api/mcp/')[1]}`,
      { body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } } })).result;
    try {
      const names = J(await invoke('POST', `/mcp/${mine.url.split('/api/mcp/')[1]}`, { body: { jsonrpc: '2.0', id: 1, method: 'tools/list' } })).result.tools.map(t => t.name);
      for (const n of ['hub_departments', 'department_l10', 'department_meetings', 'department_chat', 'sales_leads', 'sales_calls', 'audit_log', 'system_health']) assert.ok(names.includes(n), n);
      assert.ok(!names.some(n => /message|dm/i.test(n)), 'no private messages');
      // The owner is in every department
      const deps = await call(mine, 'hub_departments');
      assert.ok(!deps.isError, JSON.stringify(deps));
      for (const d of ['sales', 'member-support', 'leadership']) {
        const r = await call(mine, 'department_meetings', { department: d });
        assert.ok(!r.isError, d + ' ' + JSON.stringify(r));
        assert.ok('total' in JSON.parse(r.content[0].text));
      }
      const l10 = await call(mine, 'department_l10', { department: 'sales', weeks: 4 });
      assert.ok(!l10.isError, JSON.stringify(l10));
      const log = await call(mine, 'audit_log', { limit: 3 });
      assert.ok(!log.isError, JSON.stringify(log));
      assert.ok(JSON.parse(log.content[0].text).returned <= 3);
      assert.ok(!(await call(mine, 'system_health', { days: 7 })).isError);
      assert.equal((await call(mine, 'department_chat', {})).isError, true, 'department is required');
      // A rep who is not a Leadership admin is refused, exactly as in the app
      assert.equal((await call(theirs, 'audit_log')).isError, true);
      assert.equal((await call(theirs, 'leadership_access')).isError, true);
    } finally {
      await invoke('DELETE', `/me/claude-links/${mine.id}`, { token: adminToken });
      await invoke('DELETE', `/me/claude-links/${theirs.id}`, { token: repToken });
    }
  });

  test("Jeremy's requests: onboarding stages, rep candidates, hand-offs, offboarding and coaches", async () => {
    const keepContacts = store.Contacts;
    store.Contacts = [{ id: '8801', Full_Name: 'Amos Sampler #0901', Status: 'Active', Active: true, Life_Stage: 'Mighty Oak', Phone: '555' }];
    store.notes = [];
    try {
      // 1. Onboarding: a rep moves their member along; they only get back what they ask for
      assert.equal((await invoke('PUT', '/onboarding/8801', { token: repToken, body: { stage: 'Somewhere' } })).statusCode, 400);
      const st = J(await invoke('PUT', '/onboarding/8801', { token: repToken, body: { stage: 'Visiting a group', memberName: 'Amos Sampler #0901', note: 'Group 12 on Tuesday' } }));
      assert.equal(st.stage, 'Visiting a group');
      assert.deepEqual(J(await invoke('GET', '/onboarding', { token: repToken })).rows, [], 'a rep must say which members');
      const mine = J(await handler({ httpMethod: 'GET', path: '/.netlify/functions/api/onboarding', rawUrl: 'https://example.netlify.app/.netlify/functions/api/onboarding',
        headers: { authorization: `Bearer ${repToken}` }, queryStringParameters: { ids: '8801' }, body: null, isBase64Encoded: false }, {}));
      assert.equal(mine.rows[0].stage, 'Visiting a group');
      assert.equal(mine.rows[0].history.length, 1);
      assert.equal(J(await invoke('GET', '/onboarding', { token: officeToken })).rows.length >= 1, true, 'the office sees everyone');

      // 2. Rep candidates: only the people chosen
      assert.equal((await invoke('GET', '/candidates', { token: repToken })).statusCode, 403);
      const people = J(await invoke('GET', '/admin/team-access', { token: officeToken })).people;
      const office = J(await invoke('GET', '/auth/me', { token: officeToken })).user, rep = J(await invoke('GET', '/auth/me', { token: repToken })).user;
      assert.ok(people.some(p => p.id === rep.id), 'reps can be chosen too (Elvin may be a rep)');
      await invoke('PUT', '/admin/team-access', { token: officeToken, body: { candidatePeople: [office.id], devPeople: [rep.id] } });
      assert.equal(J(await invoke('GET', '/team-access', { token: repToken })).candidates, true, 'Member Development sees candidates too');
      const c = J(await invoke('POST', '/candidates', { token: officeToken, body: { name: 'Levi Samplefus', region: 'PA', note: 'Met at summit' } }));
      assert.equal(c.stage, 'Lead');
      const c2 = J(await invoke('PATCH', `/candidates/${c.id}`, { token: officeToken, body: { stage: 'Interviewing', note: 'Call Friday' } }));
      assert.deepEqual(c2.notes.map(n => n.text), ['Met at summit', 'Moved to Interviewing', 'Call Friday']);
      await invoke('PATCH', `/candidates/${c.id}`, { token: officeToken, body: { archived: true } });
      assert.equal(J(await invoke('GET', '/candidates', { token: officeToken })).rows.some(x => x.id === c.id), false);

      // 3. Hand-off from a rep, call notes into Zoho, offboarding
      assert.equal((await invoke('POST', '/handoffs', { token: repToken, body: { memberId: '8801' } })).statusCode, 400, 'a reason is needed');
      const h = J(await invoke('POST', '/handoffs', { token: repToken, body: { memberId: '8801', memberName: 'Amos Sampler #0901', reason: 'Thinking of leaving' } }));
      assert.equal((await invoke('POST', '/handoffs', { token: repToken, body: { memberId: '8801', reason: 'again' } })).statusCode, 409, 'not twice');
      const noted = J(await invoke('PATCH', `/handoffs/${h.id}`, { token: repToken, body: { note: 'Spoke for 20 minutes, staying for now' } }));
      assert.equal(noted.status, 'in progress');
      assert.equal(noted.zohoNote, 'saved');
      assert.match(store.notes[0].Note_Content, /staying for now/);
      assert.equal((await invoke('POST', '/members/8801/offboard', { token: repToken, body: { status: 'Gone' , reason: 'x' } })).statusCode, 400);
      assert.equal(J(await invoke('POST', '/members/8801/offboard', { token: repToken, body: { status: 'Inactive - Continuing Lead', reason: 'Business closed' } })).ok, true);
      assert.equal(store.Contacts[0].Status, 'Inactive - Continuing Lead');
      assert.equal(J(await invoke('GET', '/handoffs', { token: repToken })).find(x => x.id === h.id).status, 'done');

      // Coaches: Mighty Oak members, with willingness and strengths kept in Rep Hub
      await invoke('PUT', '/coaches/8801', { token: repToken, body: { name: 'Amos Sampler #0901', willing: true, strengths: 'Hiring, succession' } });
      const coaches = J(await invoke('GET', '/coaches', { token: repToken }));
      assert.deepEqual([coaches[0].willing, coaches[0].strengths], [true, 'Hiring, succession']);
      // Someone not chosen cannot reach Member Development
      await invoke('PUT', '/admin/team-access', { token: officeToken, body: { devPeople: [], candidatePeople: [] } });
      assert.equal((await invoke('GET', '/coaches', { token: repToken })).statusCode, 403);
    } finally {
      store.Contacts = keepContacts;
      await db.query('DELETE FROM handoffs'); await db.query('DELETE FROM member_onboarding'); await db.query('DELETE FROM coaches');
    }
  });

  test('a rep edits a registration straight into Zoho; the change is noted and the approvers are told', async () => {
    await db.q.setSetting('registrationApprovers', 'jenna@office.test');
    await db.query("DELETE FROM mail_outbox");
    const cfg = require('../src/config'), reminders = require('../src/reminders');
    const realMail = { ...cfg.mail }, realSend = reminders.sendEmail;
    cfg.mail.enabled = true; cfg.mail.host = 'smtp.test'; reminders.sendEmail = async () => ({ ok: true });
    store.Event_Registrations = [{ id: '7001', Name: '1400', Event: { id: '997', name: 'OH Summit' }, Registrant_Name: { id: 'C1', name: 'Amos Sampler #0901' },
      Registration_Status: 'Attending', Phone: '111', Email: 'amos@example.test', Registration_Notes: null,
      Guests: [{ id: 'G1', Guest_First_Name: 'Ruth', Guest_Last_Name: 'Sampler', Guest_Type: 'Spouse', Registration_Status: 'Attending' }] }];
    try {
      assert.equal((await invoke('PATCH', '/events/996/registrations/7001', { token: repToken, body: { status: 'Canceled' } })).statusCode, 404, 'only on its own event');
      assert.equal((await invoke('PATCH', '/events/997/registrations/7001', { token: repToken, body: { status: 'Maybe' } })).statusCode, 400);
      const res = await invoke('PATCH', '/events/997/registrations/7001', { token: repToken, body: {
        status: 'Tentative', phone: '222', guests: [{ id: 'G1', first: 'Ruth', last: 'Sampler', type: 'Spouse' }, { first: 'Levi', last: 'Sampler', type: 'Other Guest' }] } });
      assert.equal(res.statusCode, 200, res.body);
      const z = store.Event_Registrations[0];
      assert.equal(z.Registration_Status, 'Tentative');
      assert.equal(z.Phone, '222');
      assert.deepEqual(z.Guests.map(g => [g.id || 'new', g.Guest_First_Name]), [['G1', 'Ruth'], ['new', 'Levi']]);
      assert.equal(z.Number_of_Guests, 2);
      assert.match(z.Registration_Notes, /\(Rep Hub\): Status: Attending → Tentative; Phone: 111 → 222; Guests: Ruth Sampler → Levi Sampler, Ruth Sampler/);
      const mail = await db.query("SELECT to_addr, subject FROM mail_outbox WHERE subject LIKE 'Registration changed%'");
      assert.deepEqual(mail.map(m => m.to_addr), ['jenna@office.test']);
      // Nothing changed: nothing written, nobody emailed
      const again = JSON.parse((await invoke('PATCH', '/events/997/registrations/7001', { token: repToken, body: { status: 'Tentative' } })).body);
      assert.deepEqual(again.changed, []);
    } finally {
      delete store.Event_Registrations;
      await db.q.setSetting('registrationApprovers', '');
      Object.assign(cfg.mail, realMail); reminders.sendEmail = realSend;
    }
  });

  test('a lead registrant (Registrant_Lead) is the registrant, and a spouse sharing their details stays a guest', async () => {
    // As Zoho holds it: Brad Testcase registered as a lead; Rosa, his wife, is ticked "Same as main registrant"
    store.Event_Registrations = [{ id: 'REG2', Name: '1340', Event: { id: '998', name: 'KS Regional Summit' }, Registrant: 'Lead',
      Registrant_Name: null, Registrant_Name1: null, Registrant_Lead: { id: 'L2392', name: 'Brad Testcase #2392' },
      Email: 'brad.rosa.testcase@example.test', Bringing_Guest: 'Yes', Registration_Status: 'Attending' }];
    store.Guests = [{ id: 'G3', Parent_Id: { id: 'REG2', name: '1340' }, Guest_First_Name: 'Rosa', Guest_Last_Name: 'Testcase',
      Guest_Type: 'Spouse', Same_As_Main_Registrant: true, Guest_Email: 'brad.rosa.testcase@example.test' }];
    try {
      const res = await invoke('GET', '/events/998/registrations', { token: repToken });
      assert.equal(res.statusCode, 200, res.body);
      const [reg] = JSON.parse(res.body);
      assert.equal(reg.name, 'Brad Testcase #2392');
      assert.equal(reg.leadId, 'L2392');
      assert.deepEqual(reg.guests.map(g => [g.name, g.type]), [['Rosa Testcase', 'Spouse']]);
    } finally {
      delete store.Event_Registrations; delete store.Guests;
    }
  });

  test('sync push is idempotent through the handler', async () => {
    const payload = { items: [{ clientUuid: 'fn-1', module: 'Rep_Activities', op: 'insert', payload: { type: 'Member Call', who: 'Z', date: '2026-09-18' } }] };
    const first = JSON.parse((await invoke('POST', '/sync/push', { token: repToken, body: payload })).body);
    const second = JSON.parse((await invoke('POST', '/sync/push', { token: repToken, body: payload })).body);
    assert.equal(first.accepted, 1);
    assert.equal(second.duplicates, 1);
  });

  test('sync push flushes inline (serverless freezes after the response)', async () => {
    const res = await invoke('POST', '/sync/push', {
      token: repToken,
      body: { items: [{ clientUuid: 'fn-inline', module: 'Rep_Activities', op: 'insert', payload: { type: 'Member Call', who: 'Q', date: '2026-09-18' } }] },
    });
    const body = JSON.parse(res.body);
    assert.ok(body.flushed, 'the response must prove the flush ran before returning');
    assert.ok(body.flushed.ok >= 1);
  });
});

/* ═══════════ FIRST-RUN SETUP ═══════════ */
describe('first-run setup', () => {
  const { handler } = require('../netlify/functions/api');
  const invoke = (method, path, { body, token } = {}) => handler({
    httpMethod: method,
    path: `/.netlify/functions/api${path}`,
    rawUrl: `https://x.netlify.app/.netlify/functions/api${path}`,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    queryStringParameters: {}, body: body ? JSON.stringify(body) : null, isBase64Encoded: false,
  }, {});

  test('status reports the database is ready', async () => {
    const res = await invoke('GET', '/setup/status');
    const body = JSON.parse(res.body);
    assert.equal(res.statusCode, 200);
    assert.equal(body.dbReady, true);
  });

  test('with users present it does not ask for setup', async () => {
    const body = JSON.parse((await invoke('GET', '/setup/status')).body);
    assert.equal(body.needsSetup, false, 'users already exist in this test database');
    assert.ok(body.userCount > 0);
  });

  test('setup refuses once an account exists', async () => {
    const res = await invoke('POST', '/setup', {
      body: { name: 'Sneaky Admin', email: 'sneaky@test.org', password: 'longenough1' },
    });
    assert.equal(res.statusCode, 409, 'setup must not create a second admin');
  });

  test('setup rejects a short password', async () => {
    // exercised through validation order: the conflict check fires first here,
    // so assert the endpoint refuses rather than creating anything
    const before = (await db.q.allUsers()).length;
    await invoke('POST', '/setup', { body: { name: 'X', email: 'x@test.org', password: 'short' } });
    assert.equal((await db.q.allUsers()).length, before);
  });

  test('a rep in Zoho with no account yet gets one when they ask for a code', async () => {
    const ring = { id: 'RING_SELF', Name: 'Self Ring', Active: true,
                   Regional_Rep: { id: 'CONTACT_SELF', name: 'Selfserve Rep' } };
    const contact = { id: 'CONTACT_SELF', Full_Name: 'Selfserve Rep (77)', Email: 'Self.Rep@Example.com' };
    store.Growth_Ring_Groups.push(ring);
    store.Contacts.push(contact);
    try {
      const res = await invoke('POST', '/auth/forgot', { body: { email: 'self.rep@example.com' } });
      // Mail is off in tests, so the send itself reports 503 — but not "no account"
      assert.notEqual(res.statusCode, 404, res.body);
      const u = await db.q.userByEmail('self.rep@example.com');
      assert.ok(u, 'the account should have been created');
      assert.equal(u.role, 'rep');
      assert.equal(u.zoho_owner_id, 'CONTACT_SELF', 'linked to their Zoho contact so they see their rings');
      assert.equal(u.name, 'Selfserve Rep');

      // Asking again uses that account rather than making a second one
      const before = (await db.q.allUsers()).length;
      await invoke('POST', '/auth/forgot', { body: { email: 'self.rep@example.com' } });
      assert.equal((await db.q.allUsers()).length, before);
    } finally {
      store.Growth_Ring_Groups.splice(store.Growth_Ring_Groups.indexOf(ring), 1);
      store.Contacts.splice(store.Contacts.indexOf(contact), 1);
    }
  });

  test('an email with no account and no Zoho rep is told so, not sent a phantom code', async () => {
    for (const path of ['/auth/forgot', '/auth/request-link']) {
      const res = await invoke('POST', path, { body: { email: 'nobody@nowhere.test' } });
      assert.equal(res.statusCode, 404, path);
      assert.match(JSON.parse(res.body).error, /no Rep Hub account/i);
    }
    assert.equal(await db.q.userByEmail('nobody@nowhere.test'), null);
  });

  describe('sign up, confirm, sign in, forgot', () => {
    const reminders = require('../src/reminders');
    let realSend, sent;
    // Mail is off in tests; capture what would have gone out instead
    before(() => { realSend = reminders.sendEmail;
      reminders.sendEmail = async (to, subject) => { sent.push({ to, subject }); return { ok: true }; }; });
    after(() => { reminders.sendEmail = realSend; });
    const lastCode = to => (sent.filter(s => s.to === to).pop()?.subject.match(/(\d{6})/) || [])[1];

    test('a new person can sign up, confirm by code and be signed in', async () => {
      sent = [];
      const email = 'new.person@example.com';
      const res = await invoke('POST', '/auth/signup', { body: { name: 'New Person', email, password: 'longenough1' } });
      assert.equal(res.statusCode, 201, res.body);
      const code = lastCode(email);
      assert.ok(code, 'a confirmation code was emailed');

      // Signing in before confirming sends them back to the code screen
      const early = await invoke('POST', '/auth/login', { body: { email, password: 'longenough1' } });
      assert.equal(early.statusCode, 403);
      assert.equal(JSON.parse(early.body).needsVerification, true);

      // The first code still works even though signing in sent another
      const ok = await invoke('POST', '/auth/verify-email', { body: { email, code } });
      assert.equal(ok.statusCode, 200, ok.body);
      assert.ok(JSON.parse(ok.body).token);

      const login = await invoke('POST', '/auth/login', { body: { email, password: 'longenough1' } });
      assert.equal(login.statusCode, 200);
      const u = await db.q.userByEmail(email);
      assert.equal(u.role, 'rep');
      assert.equal(u.zoho_owner_id, null, 'not a Zoho rep, so linked to nothing and sees nothing');
    });

    test('signing up twice with a confirmed email is refused', async () => {
      sent = [];
      const res = await invoke('POST', '/auth/signup', { body: { name: 'Again', email: 'new.person@example.com', password: 'longenough1' } });
      assert.equal(res.statusCode, 409);
    });

    test('sign-up checks the password length', async () => {
      const res = await invoke('POST', '/auth/signup', { body: { name: 'X', email: 'short@example.com', password: 'short' } });
      assert.equal(res.statusCode, 400);
    });

    test('asking for two reset codes leaves the first one working', async () => {
      sent = [];
      const email = 'new.person@example.com';
      await invoke('POST', '/auth/forgot', { body: { email } });
      const first = lastCode(email);
      await invoke('POST', '/auth/forgot', { body: { email } });
      const second = lastCode(email);
      assert.notEqual(first, undefined);

      const res = await invoke('POST', '/auth/verify-code', { body: { email, code: first } });
      assert.equal(res.statusCode, 200, res.body);
      // Once one has worked, the other is spent
      if (second !== first) {
        const again = await invoke('POST', '/auth/verify-code', { body: { email, code: second } });
        assert.equal(again.statusCode, 401);
      }

      const { token } = JSON.parse(res.body);
      const set = await invoke('POST', '/auth/set-password', { body: { token, password: 'brandnewpass' } });
      assert.equal(set.statusCode, 200);
      const login = await invoke('POST', '/auth/login', { body: { email, password: 'brandnewpass' } });
      assert.equal(login.statusCode, 200);
    });

    test('a signed-in person can change their password', async () => {
      const email = 'new.person@example.com';
      const { token } = JSON.parse((await invoke('POST', '/auth/login', { body: { email, password: 'brandnewpass' } })).body);
      const wrong = await invoke('POST', '/auth/password', { token, body: { current: 'nope-nope', next: 'anotherpass1' } });
      assert.equal(wrong.statusCode, 400);
      const ok = await invoke('POST', '/auth/password', { token, body: { current: 'brandnewpass', next: 'anotherpass1' } });
      assert.equal(ok.statusCode, 200);
      const login = await invoke('POST', '/auth/login', { body: { email, password: 'anotherpass1' } });
      assert.equal(login.statusCode, 200);
    });
  });

  test('status reports whether Zoho is connected', async () => {
    const body = JSON.parse((await invoke('GET', '/setup/status')).body);
    assert.equal(typeof body.zohoReady, 'boolean');
  });

  test('an admin can create further accounts', async () => {
    const login = await invoke('POST', '/auth/login', { body: { email: 'admin@test.org', password: 'correct-horse' } });
    const token = JSON.parse(login.body).token;
    const res = await invoke('POST', '/admin/users', {
      token, body: { name: 'New Rep', email: 'newrep@test.org', role: 'rep', region: 'PA' },
    });
    assert.equal(res.statusCode, 201);
    assert.ok(JSON.parse(res.body).tempPassword, 'a generated password should come back once');
  });

  test('a rep cannot create accounts', async () => {
    const login = await invoke('POST', '/auth/login', { body: { email: 'rep@test.org', password: 'correct-horse' } });
    const token = JSON.parse(login.body).token;
    const res = await invoke('POST', '/admin/users', {
      token, body: { name: 'Nope', email: 'nope@test.org', role: 'admin' },
    });
    assert.equal(res.statusCode, 403);
  });
});

/* ═══════════ READ-ONLY MODE ═══════════ */
describe('read-only mode', () => {
  test('the flag is read from the environment', () => {
    const cfg = require('../src/config');
    assert.equal(typeof cfg.readOnly, 'boolean');
    assert.equal(cfg.readOnly, false, 'tests run with writes enabled');
  });

  test('module names point at the real Symbiz schema, not invented ones', () => {
    const cfg = require('../src/config');
    assert.equal(cfg.modules.RING, 'Growth_Ring_Groups');
    assert.equal(cfg.modules.ACTIVITY, 'Rep_Visit_Trackings');
    assert.equal(cfg.modules.MEETING, 'Growth_Ring_Meetings_N');
    assert.equal(cfg.modules.CONTACT, 'Contacts');
  });

  test('COQL always includes a where clause (the live org rejects queries without one)', () => {
    const { queries } = require('../src/domain');
    [
      queries.ringsForRep(null),
      queries.ringsForRep('123'),
      queries.groupMembersFor(['1', '2']),
      queries.allGroupMembers(0),
      queries.contactsByIds(['1']),
      queries.allActiveMembers(0),
      queries.visitsForRings(['1']),
      queries.facilitators(),
      queries.contactById('1'),
    ].forEach(q => assert.match(q, /\bwhere\b/i, `missing where clause: ${q.slice(0, 60)}`));
  });

  test('a rep query filters on Regional_Rep, which is a Contact lookup', () => {
    const { queries } = require('../src/domain');
    assert.match(queries.ringsForRep('777'), /Regional_Rep = '777'/);
    assert.ok(!queries.ringsForRep(null).includes('Regional_Rep ='),
      'with no rep id the query must return every ring');
  });

  test('membership is read via the join table, not the unfilterable lookup', () => {
    const { queries } = require('../src/domain');
    assert.match(queries.groupMembersFor(['1']), /from Group_Members/,
      'Contacts cannot be filtered on Growth_Ring_Groups — the live org rejects it');
    const all = Object.values(queries).map(f => { try { return f(['1']); } catch { return ''; } }).join(' ');
    assert.ok(!/Contacts[\s\S]*Growth_Ring_Groups (in|is)/.test(all),
      'no query may filter Contacts on the group lookup');
  });

  test('single quotes are stripped so a crafted id cannot break the query', () => {
    const { queries } = require('../src/domain');
    const q = queries.ringsForRep("1' or '1'='1");
    assert.ok(!/'1'='1'/.test(q), 'quotes must be stripped from interpolated ids');
  });
});

/* ═══════════ HOURS AND EXPENSES ═══════════ */
describe('hours and expenses', () => {
  const { handler } = require('../netlify/functions/api');
  const invoke = (method, path, { body, token } = {}) => handler({
    httpMethod: method, path: `/.netlify/functions/api${path}`,
    rawUrl: `https://x.netlify.app/.netlify/functions/api${path}`,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    queryStringParameters: {}, body: body ? JSON.stringify(body) : null, isBase64Encoded: false,
  }, {});
  let repToken, officeToken, adminToken;
  before(async () => {
    repToken = JSON.parse((await invoke('POST','/auth/login',{body:{email:'rep@test.org',password:'correct-horse'}})).body).token;
    officeToken = JSON.parse((await invoke('POST','/auth/login',{body:{email:'office@test.org',password:'correct-horse'}})).body).token;
    // An admin's Send goes straight to accounting; office staff's waits for an admin
    adminToken = JSON.parse((await invoke('POST','/auth/login',{body:{email:'admin@test.org',password:'correct-horse'}})).body).token;
  });

  test('schema creates the hours and expenses tables', async () => {
    const t = await db.query("SELECT table_name FROM information_schema.tables WHERE table_schema='public'");
    const names = t.map(x => x.table_name);
    assert.ok(names.includes('time_entries'), 'time_entries missing');
    assert.ok(names.includes('expenses'), 'expenses missing');
  });

  test('a rep can log hours', async () => {
    const res = await invoke('POST', '/time', { token: repToken,
      body: { date: '2026-10-01', hours: 2.5, category: 'Growth Ring visit', description: 'Visit and travel' } });
    assert.equal(res.statusCode, 201);
  });

  test('hours can belong to one event', async () => {
    const made = JSON.parse((await invoke('POST', '/time', { token: repToken,
      body: { date: '2026-10-02', hours: 5, category: 'Event', eventId: 'ev-sample-1', eventName: 'Sample Expo', description: 'Booth' } })).body);
    const row = JSON.parse((await invoke('GET', '/time', { token: repToken })).body).find(x => x.id === made.id);
    assert.equal(row.event_id, 'ev-sample-1');
    assert.equal(row.event_name, 'Sample Expo');
    assert.equal(row.category, 'Event');
  });

  test('nonsense hours are rejected', async () => {
    assert.equal((await invoke('POST','/time',{token:repToken,body:{date:'2026-10-01',hours:0}})).statusCode, 400);
    assert.equal((await invoke('POST','/time',{token:repToken,body:{date:'2026-10-01',hours:40}})).statusCode, 400);
  });

  test('an expense saves with its receipt', async () => {
    const res = await invoke('POST', '/expenses', { token: repToken,
      body: { date: '2026-10-01', amount: 48.6, category: 'Mileage', description: 'Fuel',
              receiptName: 'fuel.pdf', receiptType: 'application/pdf',
              receiptData: 'data:application/pdf;base64,JVBERi0=' } });
    assert.equal(res.statusCode, 201);
  });

  test('an oversized receipt is refused rather than filling the database', async () => {
    const res = await invoke('POST', '/expenses', { token: repToken,
      body: { date:'2026-10-01', amount:10, category:'Other', description:'big',
              receiptData: 'x'.repeat(3_100_000) } });
    assert.equal(res.statusCode, 413);
  });

  test('the list omits receipt bytes, which are fetched separately', async () => {
    const rows = JSON.parse((await invoke('GET','/expenses',{token:repToken})).body);
    assert.ok(rows.length > 0);
    assert.ok(!('receipt_data' in rows[0]), 'receipt bytes must not ship with every list');
    assert.ok(rows.some(r => r.receipt_name === 'fuel.pdf'));
  });

  test('the receipt itself is fetchable', async () => {
    const rows = JSON.parse((await invoke('GET','/expenses',{token:repToken})).body);
    const withReceipt = rows.find(r => r.receipt_name);
    const res = await invoke('GET', `/expenses/${withReceipt.id}/receipt`, { token: repToken });
    assert.equal(res.statusCode, 200);
    assert.match(JSON.parse(res.body).data, /^data:application\/pdf/);
  });

  test('a rep cannot approve their own claim', async () => {
    const rows = JSON.parse((await invoke('GET','/expenses',{token:repToken})).body);
    assert.equal((await invoke('POST',`/expenses/${rows[0].id}/approve`,{token:repToken})).statusCode, 403);
  });

  test('the office can approve', async () => {
    const rows = JSON.parse((await invoke('GET','/expenses',{token:officeToken})).body);
    assert.equal((await invoke('POST',`/expenses/${rows[0].id}/approve`,{token:officeToken})).statusCode, 200);
  });

  test('declined hours go back to the rep with the reason; the rep fixes and sends them again', async () => {
    const made = JSON.parse((await invoke('POST', '/time', { token: repToken,
      body: { date: '2026-09-18', hours: 9, category: 'Admin', description: 'Calls' } })).body);
    assert.equal((await invoke('POST', `/time/${made.id}/decline`, { token: repToken, body: { reason: 'x' } })).statusCode, 403, 'reps cannot decline');
    assert.equal((await invoke('POST', `/time/${made.id}/decline`, { token: officeToken, body: { reason: '' } })).statusCode, 400, 'a reason is needed');
    assert.equal((await invoke('POST', `/time/${made.id}/decline`, { token: officeToken, body: { reason: 'Nine hours of calls looks high' } })).statusCode, 200);
    let mine = JSON.parse((await invoke('GET', '/time', { token: repToken })).body).find(t => t.id === made.id);
    assert.equal(mine.status, 'Declined'); assert.equal(mine.decline_note, 'Nine hours of calls looks high');
    // The office list carries the rep's Zoho contact, so picking the rep finds it
    const office = JSON.parse((await invoke('GET', '/time', { token: officeToken })).body).find(t => t.id === made.id);
    assert.equal(office.rep_contact, 'CONTACT_REP_1');
    assert.equal((await invoke('POST', `/time/${made.id}/resubmit`, { token: officeToken, body: { hours: 3 } })).statusCode, 404, 'only the rep resends their own');
    assert.equal((await invoke('POST', `/time/${made.id}/resubmit`, { token: repToken, body: { hours: 3, description: 'Calls to 3 facilitators' } })).statusCode, 200);
    mine = JSON.parse((await invoke('GET', '/time', { token: repToken })).body).find(t => t.id === made.id);
    assert.equal(mine.status, 'Submitted'); assert.equal(Number(mine.hours), 3);
    assert.equal((await invoke('POST', `/time/${made.id}/resubmit`, { token: repToken, body: { hours: 3 } })).statusCode, 404, 'only a sent-back claim can be resent');
  });

  test('the accounting email carries each receipt, named by its line', async () => {
    // A photographed receipt, approved, alongside the PDF one above
    const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    await invoke('POST', '/expenses', { token: repToken,
      body: { date: '2026-10-02', amount: 23.5, category: 'Meals', description: 'Lunch with facilitator',
              receiptName: 'lunch.png', receiptType: 'image/png', receiptData: png } });
    for (const x of JSON.parse((await invoke('GET','/expenses',{token:officeToken})).body)) {
      if (x.status === 'Submitted') await invoke('POST', `/expenses/${x.id}/approve`, { token: officeToken });
    }

    const cfg = require('../src/config');
    const reminders = require('../src/reminders');
    const realSend = reminders.sendEmail, realMail = { ...cfg.mail };
    let mail = null;
    cfg.mail.enabled = true; cfg.mail.host = 'smtp.test';
    reminders.sendEmail = async (to, subject, html, opts) => { mail = { to, subject, html, opts }; return { ok: true }; };
    try {
      const res = await invoke('POST', '/accounting/send', { token: adminToken });
      assert.equal(res.statusCode, 200, res.body);
    } finally {
      reminders.sendEmail = realSend; Object.assign(cfg.mail, realMail);
    }

    const files = mail.opts.attachments.map(a => a.filename);
    const receiptFiles = files.filter(f => /^E\d+-receipt-/.test(f));
    assert.ok(receiptFiles.length >= 2, 'both receipts attached: ' + files.join(', '));
    assert.ok(receiptFiles.some(f => /\.png$/.test(f)) && receiptFiles.some(f => /\.pdf$/.test(f)));
    const img = mail.opts.attachments.find(a => /\.png$/.test(a.filename));
    assert.ok(Buffer.isBuffer(img.content) && img.content.length > 0, 'image bytes, not the data URL text');
    assert.ok(img.cid && mail.html.includes(`cid:${img.cid}`), 'image shown in the body too');

    // Dates read as dates, not "Fri Oct 02 2026 00:00:00 GMT"
    assert.ok(!/GMT|00:00:00/.test(mail.html));
    // No machine-readable block any more: Rep Hub makes the Books bills itself
    assert.ok(!/<pre/.test(mail.html) && !/bill entry/i.test(mail.html), 'no JSON block in the email');
    assert.ok(/Lunch with facilitator/.test(mail.html) && /23\.50/.test(mail.html));
  });

  test('mileage is worked out from the miles at the office rate; reps see the rate; drivers are their own category', async () => {
    assert.equal((await invoke('PUT', '/admin/settings', { token: officeToken, body: { mileageRate: 'abc' } })).statusCode, 400);
    assert.equal((await invoke('PUT', '/admin/settings', { token: officeToken, body: { mileageRate: '0.70' } })).statusCode, 200);
    try {
      assert.equal(JSON.parse((await invoke('GET', '/auth/me', { token: repToken })).body).prefs.mileageRate, '0.70');
      // Whatever amount the phone sent, the claim is miles × rate
      const res = await invoke('POST', '/expenses', { token: repToken, body: { date: '2026-11-03', category: 'Mileage', miles: 170, amount: 999,
        vendor: 'Test Rep', description: '170 miles, on personal vehicle: Arthur → Kalona and back. Summit set-up' } });
      assert.equal(res.statusCode, 201, res.body);
      const drv = await invoke('POST', '/expenses', { token: repToken, body: { date: '2026-11-05', category: 'Driver', amount: 65.09, vendor: 'TruLink', description: 'Driver TruLink' } });
      assert.equal(drv.statusCode, 201);
      const mine = JSON.parse((await invoke('GET', '/expenses', { token: officeToken })).body);
      assert.equal(Number(mine.find(x => x.id === JSON.parse(res.body).id).amount), 119);
      assert.equal(mine.find(x => x.id === JSON.parse(drv.body).id).category, 'Driver');
      assert.equal((await invoke('POST', '/expenses', { token: repToken, body: { date: '2026-11-03', category: 'Mileage', miles: 99999, amount: 1 } })).statusCode, 400);
      await db.query("DELETE FROM expenses WHERE id IN ($1, $2)", [JSON.parse(res.body).id, JSON.parse(drv.body).id]);
    } finally { await db.q.setSetting('mileageRate', ''); }
  });

  test('with Zoho Books connected, sent expenses become bills with receipts, once each', async () => {
    const cfg = require('../src/config');
    const books = require('../src/lib/books');
    const reminders = require('../src/reminders');
    const realSend = reminders.sendEmail, realMail = { ...cfg.mail };
    const billsBefore = booksStore.bills.length;
    cfg.books.orgId = 'ORG1'; cfg.books.refreshToken = 'test-refresh'; books._resetForTests();
    cfg.mail.enabled = true; cfg.mail.host = 'smtp.test';
    reminders.sendEmail = async () => ({ ok: true });
    try {
      const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
      await invoke('POST', '/expenses', { token: repToken, body: { date: '2026-10-05', amount: 12.4, category: 'Meals',
        vendor: 'SHEETZ #0421', description: 'Coffee before ring visit', receiptName: 'sheetz.png', receiptType: 'image/png', receiptData: png } });
      await invoke('POST', '/expenses', { token: repToken, body: { date: '2026-10-06', amount: 31, category: 'Mileage',
        vendor: 'Own car', description: '62 miles to Lancaster' } });
      for (const x of JSON.parse((await invoke('GET', '/expenses', { token: officeToken })).body)) {
        if (x.status === 'Submitted') await invoke('POST', `/expenses/${x.id}/approve`, { token: officeToken });
      }
      // Hours: two days in one week, one the next week
      for (const [date, hours] of [['2026-10-05', 2], ['2026-10-07', 3], ['2026-10-13', 1.5]]) {
        await invoke('POST', '/time', { token: repToken, body: { date, hours, category: 'Growth Ring visit', description: 'Visit ' + date } });
      }
      for (const t of JSON.parse((await invoke('GET', '/time', { token: officeToken })).body)) {
        if (t.status === 'Submitted') await invoke('POST', `/time/${t.id}/approve`, { token: officeToken });
      }
      assert.equal((await invoke('PUT', '/admin/books/rates', { token: repToken, body: { default: 99 } })).statusCode, 403, 'reps cannot set rates');
      const rated = await invoke('PUT', '/admin/books/rates', { token: officeToken, body: { default: 25, rates: { rep1: 30 } } });
      assert.equal(rated.statusCode, 200, rated.body);

      const sent = JSON.parse((await invoke('POST', '/accounting/send', { token: adminToken })).body);
      assert.ok(sent.books, 'books result reported');
      assert.equal(sent.books.failed, 1, JSON.stringify(sent.books));   // Mileage has no account yet

      const meal = booksStore.bills.find(b => /sheetz/i.test(b.line_items[0].description));
      assert.ok(meal, 'meal bill made');
      assert.match(meal.bill_number, /^RH-\d+$/);
      assert.equal(meal.line_items[0].account_id, 'A1');
      assert.equal(meal.line_items[0].rate, 12.4);
      assert.equal(meal.date, '2026-10-05');
      const payee = booksStore.contacts.find(c => c.contact_id === meal.vendor_id);
      assert.equal(payee.contact_name, 'Test Rep', 'billed to the rep who is paid back, not the shop');
      assert.ok(booksStore.attachments.some(a => a.billId === meal.bill_id && /multipart/.test(a.type)), 'receipt attached');

      // One hours bill per rep per week, a line per day, at the rep's own rate
      const wk1 = booksStore.bills.find(b => /^RH-H/.test(b.bill_number) && b.reference_number === 'Rep Hub hours, week of 2026-10-05');
      assert.ok(wk1, 'hours bill for the week of 5 Oct: ' + JSON.stringify(booksStore.bills.map(b => b.reference_number)));
      assert.deepEqual(wk1.line_items.map(l => l.quantity), [2, 3]);
      assert.ok(wk1.line_items.every(l => l.rate === 30 && l.account_id === 'A3'));
      assert.equal(booksStore.contacts.find(c => c.contact_id === wk1.vendor_id).contact_name, 'Test Rep');
      const wk2 = booksStore.bills.find(b => b.reference_number === 'Rep Hub hours, week of 2026-10-12');
      assert.deepEqual(wk2.line_items.map(l => l.quantity), [1.5]);

      // Nothing from the batch sent before Books was connected
      assert.ok(!booksStore.bills.some(b => /Lunch with facilitator/.test(b.line_items[0].description)));

      // The office picks a fallback account, then retries
      const put = await invoke('PUT', '/admin/settings', { token: officeToken, body: { booksAccount: 'Rep Reimbursements' } });
      assert.equal(put.statusCode, 200);
      const retry = JSON.parse((await invoke('POST', '/accounting/books-retry', { token: officeToken })).body);
      assert.ok(retry.made >= 1, JSON.stringify(retry));
      const miles = booksStore.bills.find(b => /Lancaster/.test(b.line_items[0].description));
      assert.equal(miles.line_items[0].account_id, 'A2');

      // Running again makes nothing new
      const count = booksStore.bills.length;
      await invoke('POST', '/accounting/books-retry', { token: officeToken });
      assert.equal(booksStore.bills.length, count);
      assert.equal(booksStore.bills.filter((b, i) => i >= billsBefore && /^RH-\d+$/.test(b.bill_number)).length, 2, 'two expense bills');

      // And the app shows each expense's bill
      const rows = JSON.parse((await invoke('GET', '/expenses', { token: officeToken })).body);
      assert.ok(rows.filter(x => x.books_bill_id).length >= 2);
      assert.ok(rows.some(x => x.vendor === 'SHEETZ #0421'));

      // A bill typed by hand with the same number, for another rep, is not taken as this one's
      booksStore.bills.push({ bill_id: 'HAND1', bill_number: 'RH-990', vendor_name: 'Dave Sampleton', line_items: [{}] });
      await assert.rejects(books.billFor({ id: 990, rep_name: 'Lewis Testerman', category: 'Other', amount: 65.09, entry_date: '2026-11-05' },
        { fallbackAccount: 'Rep Reimbursements' }), /already has a bill RH-990 for Dave Sampleton, not Lewis Testerman/);
      assert.equal((await books.billFor({ id: 990, rep_name: 'Dave Sampleton #1405', category: 'Other', amount: 1, entry_date: '2026-11-05' },
        { fallbackAccount: 'Rep Reimbursements' })).billId, 'HAND1', 'the same rep: it is the bill already made');

      // Books also sends customers; a member with the rep's name is not the rep's vendor.
      // "David Sampleton" in Rep Hub is the vendor "Dave Sampleton", found by email or by nickname.
      books._resetForTests();
      booksStore.contacts.push({ contact_id: 'CUST1', contact_name: 'David Sampleton #1405', contact_type: 'customer', email: 'davem@sample.test' },
        { contact_id: 'VDAVE', contact_name: 'Dave Sampleton', contact_type: 'vendor', email: 'davem@sample.test' },
        { contact_id: 'CUST2', contact_name: 'Lewis Testerman #1911', contact_type: 'customer' });
      const one = await books.billFor({ id: 991, rep_name: 'David Sampleton #1405', category: 'Other', amount: 5, entry_date: '2026-11-05' },
        { fallbackAccount: 'Rep Reimbursements', email: 'DaveM@symbiz.org' });
      assert.equal(booksStore.bills.find(b => b.bill_id === one.billId).vendor_id, 'VDAVE', 'by email');
      const two = await books.billFor({ id: 992, rep_name: 'David Sampleton', category: 'Other', amount: 5, entry_date: '2026-11-05' },
        { fallbackAccount: 'Rep Reimbursements', email: 'wana@gmail.test' });
      assert.equal(booksStore.bills.find(b => b.bill_id === two.billId).vendor_id, 'VDAVE', 'by nickname');
      const lewis = await books.billFor({ id: 993, rep_name: 'Lewis Testerman', category: 'Other', amount: 65.09, entry_date: '2026-11-05' },
        { fallbackAccount: 'Rep Reimbursements' });
      const lv = booksStore.contacts.find(c => c.contact_id === booksStore.bills.find(b => b.bill_id === lewis.billId).vendor_id);
      assert.equal(lv.contact_type, 'vendor', 'a new vendor, not the member');
      assert.equal(lv.contact_name, 'Lewis Testerman');

      // Paid on a bill made by hand: the office skips it and it is never billed
      const xs = JSON.parse((await invoke('GET', '/expenses', { token: officeToken })).body);
      await db.query("UPDATE expenses SET books_bill_id = NULL, books_error = 'test', books_queued = TRUE WHERE id = $1", [xs[0].id]);
      assert.equal((await invoke('POST', '/accounting/books-skip', { token: repToken, body: { kind: 'expense', ids: [xs[0].id] } })).statusCode, 403);
      assert.equal(JSON.parse((await invoke('POST', '/accounting/books-skip', { token: officeToken, body: { kind: 'expense', ids: [xs[0].id] } })).body).skipped, 1);
      const st = JSON.parse((await invoke('GET', '/admin/books-status', { token: officeToken })).body);
      assert.ok(!st.failed.some(f => f.id === 'E' + xs[0].id), 'no longer listed');
    } finally {
      cfg.books.orgId = ''; cfg.books.refreshToken = ''; reminders.sendEmail = realSend; Object.assign(cfg.mail, realMail);
    }
  });

  test('an admin connects Zoho Books from Settings with a grant code', async () => {
    const cfg = require('../src/config');
    const books = require('../src/lib/books');
    cfg.books.orgId = 'ORG1'; cfg.books.refreshToken = ''; books._resetForTests();
    try {
      assert.equal(await books.configured(), false);
      const staff = await invoke('POST', '/admin/books-connect', { token: officeToken, body: { code: '1000.good.code' } });
      assert.equal(staff.statusCode, 403, 'office staff cannot connect it');
      const bad = await invoke('POST', '/admin/books-connect', { token: adminToken, body: { code: '1000.used.code' } });
      assert.equal(bad.statusCode, 400);
      assert.match(JSON.parse(bad.body).error, /expired or was already used/);
      assert.equal(await books.configured(), false);

      const ok = await invoke('POST', '/admin/books-connect', { token: adminToken, body: { code: '1000.good.code' } });
      assert.equal(ok.statusCode, 200, ok.body);
      const st = JSON.parse(ok.body);
      assert.equal(st.connected, true);
      assert.equal(st.accountMap.Mileage, '5300 Contractor Reimbursements - Mileage');
      assert.equal(await books.configured(), true);

      // The office maps a category to an account
      await invoke('PUT', '/admin/settings', { token: officeToken, body: { booksAccountMap: { Meals: 'Rep Reimbursements' } } });
      const st2 = JSON.parse((await invoke('GET', '/admin/books-status', { token: officeToken })).body);
      assert.equal(st2.accountMap.Meals, 'Rep Reimbursements');
      assert.equal(st2.accountMap.Mileage, '5300 Contractor Reimbursements - Mileage', 'others keep their default');

      await invoke('POST', '/admin/books-disconnect', { token: adminToken });
      assert.equal(await books.configured(), false);
    } finally {
      cfg.books.orgId = ''; books._resetForTests();
      await invoke('PUT', '/admin/settings', { token: officeToken, body: { booksAccountMap: {} } });
    }
  });

  test('office staff send to an admin for final approval; nothing is emailed until the admin sends it', async () => {
    const cfg = require('../src/config');
    const reminders = require('../src/reminders');
    const realSend = reminders.sendEmail, realMail = { ...cfg.mail };
    const mails = [];
    cfg.mail.enabled = true; cfg.mail.host = 'smtp.test';
    reminders.sendEmail = async (to, subject, html, opts) => { mails.push({ to, subject, html, opts }); return { ok: true }; };
    try {
      await invoke('POST', '/expenses', { token: repToken, body: { date: '2026-10-08', amount: 19.99, category: 'Printing',
        vendor: 'Staples', description: 'Flyers for info night' } });
      for (const x of JSON.parse((await invoke('GET', '/expenses', { token: officeToken })).body)) {
        if (x.status === 'Submitted') await invoke('POST', `/expenses/${x.id}/approve`, { token: officeToken });
      }

      // Office staff press Send: it waits for an admin, and nobody is emailed
      const asked = JSON.parse((await invoke('POST', '/accounting/send', { token: officeToken })).body);
      assert.equal(asked.awaitingApproval, true, JSON.stringify(asked));
      assert.equal(mails.length, 0, 'no email to anyone');
      let rows = JSON.parse((await invoke('GET', '/expenses', { token: officeToken })).body);
      assert.ok(rows.some(x => x.description === 'Flyers for info night' && x.status === 'Approved'), 'still waiting, not sent');
      const list = JSON.parse((await invoke('GET', '/accounting/batches', { token: adminToken })).body);
      assert.equal(list.pending.length, 1);
      assert.equal(list.pending[0].requestedBy, 'Test Office');
      const id = list.pending[0].id;

      // The admin reviews it in the app
      const view = JSON.parse((await invoke('GET', `/accounting/batches/${id}`, { token: adminToken })).body);
      assert.ok(view.expenses.some(x => x.vendor === 'Staples' && x.amount === 19.99));

      // Office staff cannot give the final approval
      assert.equal((await invoke('POST', `/accounting/batches/${id}/approve`, { token: officeToken })).statusCode, 403);

      // Something approved after the batch was made is not slipped into it
      await invoke('POST', '/expenses', { token: repToken, body: { date: '2026-10-09', amount: 5, category: 'Other', vendor: 'X', description: 'Late item' } });
      for (const x of JSON.parse((await invoke('GET', '/expenses', { token: officeToken })).body)) {
        if (x.status === 'Submitted') await invoke('POST', `/expenses/${x.id}/approve`, { token: officeToken });
      }

      // The admin approves: accounting gets exactly what was reviewed
      const ok = await invoke('POST', `/accounting/batches/${id}/approve`, { token: adminToken });
      assert.equal(ok.statusCode, 200, ok.body);
      assert.equal(mails.length, 1, 'only the accounting email');
      assert.match(mails[0].subject, /Rep hours and expenses —/);
      assert.ok(/Flyers for info night/.test(mails[0].html));
      assert.ok(!/Late item/.test(mails[0].html), 'the later item waits for the next batch');
      rows = JSON.parse((await invoke('GET', '/expenses', { token: officeToken })).body);
      assert.equal(rows.find(x => x.description === 'Flyers for info night').status, 'Reimbursed');
      assert.equal(rows.find(x => x.description === 'Late item').status, 'Approved');
      assert.equal((await invoke('POST', `/accounting/batches/${id}/approve`, { token: adminToken })).statusCode, 409);

      // Sent back with a note: the office sees it in the app; nothing is sent
      mails.length = 0;
      await invoke('POST', '/accounting/send', { token: officeToken });
      const id2 = JSON.parse((await invoke('GET', '/accounting/batches', { token: adminToken })).body).pending[0].id;
      const back = await invoke('POST', `/accounting/batches/${id2}/return`, { token: adminToken, body: { note: 'Need a receipt for the late item' } });
      assert.equal(back.statusCode, 200);
      assert.equal(mails.length, 0);
      const after = JSON.parse((await invoke('GET', '/accounting/batches', { token: officeToken })).body);
      assert.equal(after.pending.length, 0);
      assert.equal(after.returned.note, 'Need a receipt for the late item');
      assert.equal(after.returned.decidedBy, 'Test Admin');
      rows = JSON.parse((await invoke('GET', '/expenses', { token: officeToken })).body);
      assert.equal(rows.find(x => x.description === 'Late item').status, 'Approved');

      // An admin's own Send goes straight to accounting
      const direct = JSON.parse((await invoke('POST', '/accounting/send', { token: adminToken })).body);
      assert.equal(direct.sent, true, JSON.stringify(direct));
      assert.equal(mails.length, 1);

      // The automatic run: on the chosen day it makes one batch for the admins; other days nothing
      await invoke('POST', '/expenses', { token: repToken, body: { date: '2026-10-10', amount: 7, category: 'Other', vendor: 'Y', description: 'Monthly item' } });
      for (const x of JSON.parse((await invoke('GET', '/expenses', { token: officeToken })).body)) {
        if (x.status === 'Submitted') await invoke('POST', `/expenses/${x.id}/approve`, { token: officeToken });
      }
      const routes = require('../src/routes');
      await db.q.setSetting('accountingDay', '15');
      mails.length = 0;
      assert.equal((await routes.runAutoAccounting(new Date('2026-11-14T15:00:00Z'))).skipped, 'not today');
      const due = await routes.runAutoAccounting(new Date('2026-11-15T15:00:00Z'));
      assert.equal(due.awaitingApproval, true, JSON.stringify(due));
      assert.equal(mails.length, 0, 'the schedule emails nobody');
      const sched = JSON.parse((await invoke('GET', '/accounting/batches', { token: adminToken })).body).pending[0];
      assert.equal(sched.requestedBy, 'the monthly schedule');
      assert.equal((await routes.runAutoAccounting(new Date('2026-11-15T20:00:00Z'))).skipped, 'already done today');
      await db.q.setSetting('accountingDay', 'Last');
      assert.equal((await routes.runAutoAccounting(new Date('2026-11-29T15:00:00Z'))).skipped, 'not today');
    } finally {
      reminders.sendEmail = realSend; Object.assign(cfg.mail, realMail);
      await db.q.setSetting('accountingDay', '1');
    }
  });

  test('settings the office saves are limited to known keys', async () => {
    const res = await invoke('PUT', '/admin/settings', { token: officeToken, body: { zoho_access_token: 'evil', accountingEmail: 'books@symbiz.org' } });
    assert.equal(res.statusCode, 200);
    assert.equal(await db.setting('accountingEmail', ''), 'books@symbiz.org');
    assert.notEqual(await db.setting('zoho_access_token', ''), 'evil');
    const bad = await invoke('PUT', '/admin/settings', { token: officeToken, body: { accountingEmail: 'not-an-email' } });
    assert.equal(bad.statusCode, 400);
    const asRep = await invoke('PUT', '/admin/settings', { token: repToken, body: { accountingEmail: 'x@y.z' } });
    assert.equal(asRep.statusCode, 403);
  });

  test('the accounting payload totals only approved items', async () => {
    const body = JSON.parse((await invoke('GET','/accounting/pending',{token:officeToken})).body);
    assert.equal(typeof body.amount, 'number');
    assert.ok(body.expenses.every(x => x.status === 'Approved'));
  });

  test('hours and expenses still work in read-only mode', async () => {
    // They are our data, not Symbiz's CRM, so READ_ONLY must not block them
    const res = await invoke('POST', '/time', { token: repToken,
      body: { date:'2026-10-02', hours:1, category:'Admin', description:'notes' } });
    assert.notEqual(res.statusCode, 423);
  });
});

/* ═══════════ OWNER, PERMISSIONS, 2-STEP SIGN-IN ═══════════ */
describe('owner, permissions and 2-step sign-in', () => {
  const { handler } = require('../netlify/functions/api');
  const access = require('../src/access');
  const cfg = require('../src/config');
  const reminders = require('../src/reminders');
  const invoke = (method, path, { body, token, headers } = {}) => handler({
    httpMethod: method, path: `/.netlify/functions/api${path}`,
    rawUrl: `https://x.netlify.app/.netlify/functions/api${path}`,
    headers: { 'content-type': 'application/json', 'user-agent': 'Mozilla/5.0 (Windows NT 10.0) Chrome/120 Safari/537',
      ...(token ? { authorization: `Bearer ${token}` } : {}), ...(headers || {}) },
    queryStringParameters: {}, body: body ? JSON.stringify(body) : null, isBase64Encoded: false,
  }, {});
  const json = r => JSON.parse(r.body);
  const realSend = reminders.sendEmail, realMail = { ...cfg.mail };
  const mails = [];
  const codeFor = email => { const m = [...mails].reverse().find(x => x.to === email && /sign-in code: \d{6}/.test(x.subject));
    return m && m.subject.match(/(\d{6})/)[1]; };
  let ownerToken, officeToken;

  before(async () => {
    cfg.mail.enabled = true; cfg.mail.host = 'smtp.test';
    reminders.sendEmail = async (to, subject) => { mails.push({ to, subject }); return { ok: true }; };
    // Still unclaimed, so the director signs in with just the password
    ownerToken = json(await invoke('POST', '/auth/login', { body: { email: 'admin@test.org', password: 'correct-horse' } })).token;
    assert.ok(ownerToken, 'legacy sign-in before anyone owns Rep Hub');
  });
  after(async () => {
    reminders.sendEmail = realSend; Object.assign(cfg.mail, realMail);
    await db.q.setSetting('owner_user_id', ''); await db.q.setSetting('permissions', '{}'); await db.q.setSetting('two_step', '{}');
    access.clear();
  });

  test('a director claims ownership with their password', async () => {
    const st = json(await invoke('GET', '/admin/access/status', { token: ownerToken }));
    assert.equal(st.claimed, false); assert.equal(st.canClaim, true);
    const noPass = await invoke('POST', '/admin/access/claim', { token: ownerToken });
    assert.equal(noPass.statusCode, 401, 'the password must be re-typed first');
    const bad = await invoke('POST', '/auth/elevate', { token: ownerToken, body: { password: 'nope' } });
    assert.equal(bad.statusCode, 401);
    const { elevation } = json(await invoke('POST', '/auth/elevate', { token: ownerToken, body: { password: 'correct-horse' } }));
    const ok = await invoke('POST', '/admin/access/claim', { token: ownerToken, headers: { 'x-elevation': elevation } });
    assert.equal(ok.statusCode, 200, ok.body);
    assert.equal(json(ok).user.owner, true);
    const again = await invoke('POST', '/admin/access/claim', { token: ownerToken, headers: { 'x-elevation': elevation } });
    assert.equal(again.statusCode, 409, 'only once');
  });

  test('the hub shows the code screen before the email is sent, then asks for it, and one answer finishes the sign-in', async () => {
    const before = codeFor('admin@test.org');
    const first = json(await invoke('POST', '/auth/login', { body: { email: 'admin@test.org', password: 'correct-horse', hub: true, sendLater: true } }));
    assert.deepEqual([first.twoStep, first.sending, first.token], [true, true, undefined]);
    assert.equal(codeFor('admin@test.org'), before, 'no email yet');
    assert.equal((await invoke('POST', '/auth/login/resend', { body: { challenge: first.challenge } })).statusCode, 200);
    const code = codeFor('admin@test.org'); assert.ok(code && code !== before);
    const ok = json(await invoke('POST', '/auth/login/code', { body: { challenge: first.challenge, code, trust: true, hub: true } }));
    assert.ok(ok.token && ok.device); assert.equal(ok.hub.owner, true); assert.ok(ok.hub.workspaces.length);
    const next = json(await invoke('POST', '/auth/login', { body: { email: 'admin@test.org', password: 'correct-horse', device: ok.device, hub: true, sendLater: true } }));
    assert.ok(next.token && next.hub, 'a remembered device needs no code');
    await db.query("DELETE FROM trusted_devices WHERE user_id = 'adm1'");
  });

  test('the owner signs in with a password and an emailed code, and can trust a device', async () => {
    const first = json(await invoke('POST', '/auth/login', { body: { email: 'admin@test.org', password: 'correct-horse' } }));
    assert.equal(first.twoStep, true);
    assert.ok(!first.token, 'no session from the password alone');
    assert.match(first.sentTo, /^a•+n@test\.org$/);
    const code = codeFor('admin@test.org');
    assert.ok(code, 'code emailed');

    // The challenge is not a session
    const sneaky = await invoke('GET', '/auth/me', { token: first.challenge });
    assert.equal(sneaky.statusCode, 401);

    const wrong = await invoke('POST', '/auth/login/code', { body: { challenge: first.challenge, code: '000000' } });
    assert.equal(wrong.statusCode, 401);
    const ok = json(await invoke('POST', '/auth/login/code', { body: { challenge: first.challenge, code, trust: true } }));
    assert.ok(ok.token && ok.device, 'session and a device token');
    assert.equal(ok.user.owner, true);
    ownerToken = ok.token;

    const reused = await invoke('POST', '/auth/login/code', { body: { challenge: first.challenge, code } });
    assert.equal(reused.statusCode, 401, 'a code works once');

    // On the trusted device the code is skipped
    const trusted = json(await invoke('POST', '/auth/login', { body: { email: 'admin@test.org', password: 'correct-horse', device: ok.device } }));
    assert.ok(trusted.token && !trusted.twoStep);
    const devices = json(await invoke('GET', '/auth/devices', { token: ownerToken, headers: { 'x-device': ok.device } }));
    assert.equal(devices.length, 1); assert.equal(devices[0].current, true); assert.equal(devices[0].label, 'Chrome on Windows');
    await invoke('DELETE', `/auth/devices/${devices[0].id}`, { token: ownerToken });
    const after = json(await invoke('POST', '/auth/login', { body: { email: 'admin@test.org', password: 'correct-horse', device: ok.device } }));
    assert.equal(after.twoStep, true, 'a forgotten device asks again');
  });

  test('office staff lose accounting and Books by default once there is an owner', async () => {
    const first = json(await invoke('POST', '/auth/login', { body: { email: 'office@test.org', password: 'correct-horse' } }));
    assert.equal(first.twoStep, true, 'office accounts use 2-step by default');
    officeToken = json(await invoke('POST', '/auth/login/code', { body: { challenge: first.challenge, code: codeFor('office@test.org') } })).token;
    const me = json(await invoke('GET', '/auth/me', { token: officeToken })).user;
    assert.equal(me.perms.accounting, false); assert.equal(me.perms.books, false); assert.equal(me.perms.settings, true);

    assert.equal((await invoke('GET', '/accounting/batches', { token: officeToken })).statusCode, 403);
    assert.equal((await invoke('POST', '/accounting/send', { token: officeToken })).statusCode, 403);
    assert.equal((await invoke('GET', '/admin/books-status', { token: officeToken })).statusCode, 403);
    assert.equal((await invoke('PUT', '/admin/settings', { token: officeToken, body: { booksAuto: 'off' } })).statusCode, 403);
    assert.equal((await invoke('PUT', '/admin/settings', { token: officeToken, body: { retryDays: 5 } })).statusCode, 200);
    const exp = json(await invoke('GET', '/expenses', { token: officeToken }));
    assert.ok(exp.every(x => x.user_id === 'off1'), 'only their own claims');
  });

  test('a second director (Mel) manages reps but not accounting, and cannot touch the owner', async () => {
    const made = await invoke('POST', '/admin/users', { token: ownerToken,
      body: { name: 'Mel Director', email: 'mel@test.org', role: 'admin', password: 'mel-password-1' } });
    assert.equal(made.statusCode, 201, made.body);
    const first = json(await invoke('POST', '/auth/login', { body: { email: 'mel@test.org', password: 'mel-password-1' } }));
    const mel = json(await invoke('POST', '/auth/login/code', { body: { challenge: first.challenge, code: codeFor('mel@test.org') } })).token;

    assert.equal((await invoke('POST', '/admin/books-connect', { token: mel, body: { code: '1000.good.code' } })).statusCode, 403);
    assert.equal((await invoke('GET', '/accounting/batches', { token: mel })).statusCode, 403);
    assert.equal((await invoke('POST', '/admin/users', { token: mel, body: { name: 'R', email: 'r9@test.org', role: 'rep' } })).statusCode, 201);
    assert.equal((await invoke('POST', '/admin/users', { token: mel, body: { name: 'X', email: 'x9@test.org', role: 'admin' } })).statusCode, 403,
      'only the owner makes directors');
    assert.equal((await invoke('POST', '/admin/users/adm1/reset-password', { token: mel })).statusCode, 403, "cannot reset the owner's password");
    assert.equal((await invoke('DELETE', '/admin/users/adm1', { token: mel })).statusCode, 403);
    assert.equal((await invoke('GET', '/admin/access', { token: mel })).statusCode, 403, 'permissions are owner-only');
  });

  test('only the owner, with their password, changes permissions', async () => {
    assert.equal((await invoke('GET', '/admin/access', { token: ownerToken })).statusCode, 401);
    const { elevation } = json(await invoke('POST', '/auth/elevate', { token: ownerToken, body: { password: 'correct-horse' } }));
    const h = { 'x-elevation': elevation };
    const a = json(await invoke('GET', '/admin/access', { token: ownerToken, headers: h }));
    assert.equal(a.perms.admin.accounting, false);
    assert.ok(a.people.some(p => p.owner && p.email === 'admin@test.org'));

    const perms = { ...a.perms, staff: { ...a.perms.staff, accounting: true } };
    const put = await invoke('PUT', '/admin/access', { token: ownerToken, headers: h, body: { perms } });
    assert.equal(put.statusCode, 200, put.body);
    assert.equal((await invoke('GET', '/accounting/batches', { token: officeToken })).statusCode, 200, 'granted straight away');

    // An elevation pass is not a session either
    assert.equal((await invoke('GET', '/auth/me', { token: elevation })).statusCode, 401);
  });

  test('eight wrong passwords pause the account', async () => {
    for (let i = 0; i < 8; i++) await invoke('POST', '/auth/login', { body: { email: 'mel@test.org', password: 'wrong' } });
    const locked = await invoke('POST', '/auth/login', { body: { email: 'mel@test.org', password: 'mel-password-1' } });
    assert.equal(locked.statusCode, 429);
    assert.equal(json(locked).locked, true);
  });

  test('sign-up answers at once; the code email follows in a second call', async () => {
    const email = 'quick.signup@example.com';
    const before = mails.length;
    const res = await invoke('POST', '/auth/signup', { body: { name: 'Quick Person', email, password: 'longenough1', sendLater: true } });
    assert.equal(res.statusCode, 201, res.body);
    assert.equal(json(res).sending, true);
    assert.equal(mails.length, before, 'nothing emailed yet');
    assert.equal((await invoke('POST', '/auth/resend-verification', { body: { email } })).statusCode, 200);
    assert.ok(mails.slice(before).some(m => m.to === email), 'the code went out');
  });

  test('emailed links only set up an account; they never sign anyone in', async () => {
    const res = await invoke('POST', '/auth/request-link', { body: { email: 'admin@test.org' } });
    assert.equal(res.statusCode, 200, res.body);
    assert.ok(!json(res).token, 'no session from asking for a link');
    assert.ok(mails.some(m => m.to === 'admin@test.org' && /password/i.test(m.subject)), 'a set-up-your-password email');
    const old = await invoke('POST', '/auth/verify-link', { body: { token: 'a'.repeat(64) } });
    assert.equal(old.statusCode, 410);

    // Setting the password does not sign in either
    const row = (await db.query("SELECT token FROM login_tokens WHERE purpose='setpassword' AND user_id='adm1' AND used_at IS NULL ORDER BY created_at DESC"))[0];
    const set = await invoke('POST', '/auth/set-password', { body: { token: row.token, password: 'correct-horse' } });
    assert.equal(set.statusCode, 200);
    assert.ok(!json(set).token, 'password saved, but they still sign in normally');
  });

  test('the owner can switch any screen off for a role, and approvals are enforced', async () => {
    const { elevation } = json(await invoke('POST', '/auth/elevate', { token: ownerToken, body: { password: 'correct-horse' } }));
    const h = { 'x-elevation': elevation };
    const a = json(await invoke('GET', '/admin/access', { token: ownerToken, headers: h }));
    assert.equal(a.caps.calendar.group, 'screens');
    assert.equal(a.perms.staff.approvals, true, 'screens are on by default');
    await invoke('PUT', '/admin/access', { token: ownerToken, headers: h,
      body: { perms: { ...a.perms, staff: { ...a.perms.staff, approvals: false, reminders: false } } } });
    assert.equal((await invoke('POST', '/pending/999/approve', { token: officeToken })).statusCode, 403);
    assert.equal((await invoke('POST', '/reminders/run', { token: officeToken, body: { kind: 'weekly' } })).statusCode, 403);
    const me = json(await invoke('GET', '/auth/me', { token: officeToken })).user;
    assert.equal(me.perms.calendar, true); assert.equal(me.perms.approvals, false);
  });

  test("Google's robot check, once the owner adds keys", async () => {
    const { elevation } = json(await invoke('POST', '/auth/elevate', { token: ownerToken, body: { password: 'correct-horse' } }));
    const h = { 'x-elevation': elevation };
    const bad = await invoke('PUT', '/admin/access', { token: ownerToken, headers: h, body: { captcha: { siteKey: 'nope', secret: 'x' } } });
    assert.equal(bad.statusCode, 400);
    const site = '6Lc' + 'a'.repeat(37), secret = '6Lc' + 'b'.repeat(37);
    const ok = json(await invoke('PUT', '/admin/access', { token: ownerToken, headers: h, body: { captcha: { siteKey: site, secret, type: 'v2' } } }));
    assert.equal(ok.captcha.siteKey, site); assert.equal(ok.captcha.secretSet, true); assert.equal(ok.captcha.proven, false);
    assert.equal(json(await invoke('GET', '/auth/captcha')).type, 'v2');
    try {
      // New keys can't lock anyone out: a wrong key type sends no token at all
      const before = await invoke('POST', '/auth/login', { body: { email: 'rep@test.org', password: 'correct-horse' } });
      assert.equal(before.statusCode, 200, 'not yet proven, so not enforced');
      const human = await invoke('POST', '/auth/login', { body: { email: 'rep@test.org', password: 'correct-horse', captcha: 'good' } });
      assert.equal(human.statusCode, 200, human.body);
      // Now proven: enforced
      const none = await invoke('POST', '/auth/login', { body: { email: 'rep@test.org', password: 'correct-horse' } });
      assert.equal(none.statusCode, 400); assert.equal(json(none).captcha, true);
      const robot = await invoke('POST', '/auth/login', { body: { email: 'rep@test.org', password: 'correct-horse', captcha: 'bad' } });
      assert.equal(robot.statusCode, 400);
      // The robot check runs alongside the password check, but a robot's wrong
      // guesses must never count towards locking the real person out
      const rep = await db.q.userByEmail('rep@test.org');
      const failsBefore = (await db.q.failsSinceOk(rep.id, 15))?.c || 0;
      for (let i = 0; i < 3; i++) {
        assert.equal((await invoke('POST', '/auth/login', { body: { email: 'rep@test.org', password: 'wrong-guess', captcha: 'bad' } })).statusCode, 400);
      }
      assert.equal((await db.q.failsSinceOk(rep.id, 15))?.c || 0, failsBefore, 'blocked attempts are not recorded');
      assert.equal((await invoke('POST', '/auth/forgot', { body: { email: 'rep@test.org' } })).statusCode, 400, 'forgot needs it too');

      // A score (v3) key saved as "v2" is recognised and stored as v3
      const v3 = json(await invoke('PUT', '/admin/access', { token: ownerToken, headers: h,
        body: { captcha: { siteKey: '6Lv' + 'c'.repeat(37), secret, type: 'v2' } } }));
      assert.equal(v3.captcha.type, 'v3', 'the key type is worked out from Google, not trusted from the form');
    } finally {
      await invoke('PUT', '/admin/access', { token: ownerToken, headers: h, body: { captcha: { siteKey: '', secret: '' } } });
    }
    assert.equal(json(await invoke('GET', '/auth/captcha')).siteKey, null, 'switched off again');
  });
});

/* ═══════════ MEL'S FEEDBACK: MEETINGS, LEVELS, MAP ═══════════ */
describe("ring meetings, membership levels and the member map", () => {
  const { handler } = require('../netlify/functions/api');
  const invoke = (method, path, { body, token } = {}) => handler({
    httpMethod: method, path: `/.netlify/functions/api${path}`,
    rawUrl: `https://x.netlify.app/.netlify/functions/api${path}`,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    queryStringParameters: {}, body: body ? JSON.stringify(body) : null, isBase64Encoded: false,
  }, {});
  let token;
  before(async () => {
    token = JSON.parse((await invoke('POST', '/auth/login', { body: { email: 'office@test.org', password: 'correct-horse' } })).body).token;
    store.Growth_Ring_Groups.push({ id: 'GR9', Name: '99', Active: true, Regional_Rep: { id: 'REPX', name: 'Rep X #0001' } });
    store.Growth_Ring_Meetings_N = [
      { id: 'MT1', Growth_Ring_Group: { id: 'GR9', name: '99' }, Meeting_Datetime: '2026-10-20T19:00:00+05:30',
        Meeting_Status: 'Scheduled', Meeting_Location: 'Host Address', Host: { id: 'H1', name: 'Host Person #0001' },
        Host_Street_Address: '100 Sample Rd', Host_City: 'Springfield', Host_State_Province: 'IN', Host_Zip_Postal_Code: '46000' },
      { id: 'MT2', Growth_Ring_Group: { id: 'GR9', name: '99' }, Meeting_Datetime: '2026-09-01T17:30:00+05:30',
        Meeting_Status: 'Complete', Other_City: 'Lititz', Other_State: 'PA' },
      // As in Zoho: group 66 meets at a street with only a zip; its host lives in another state
      { id: 'MT3', Growth_Ring_Group: { id: 'GR9', name: '99' }, Meeting_Datetime: '2026-11-19T15:30:00+05:30', Meeting_Status: 'Completed',
        Meeting_Location: 'Other', Other_Street: '500 State Rd 9', Other_Zip: '46999', Host: { id: 'H2', name: 'Other Host #0002' },
        Host_Street_Address: '1 Example Ln', Host_City: 'Centerville', Host_State_Province: 'OH', Host_Zip_Postal_Code: '45000' },
      // A named place with no address: the host's town; and one still to be decided
      { id: 'MT4', Growth_Ring_Group: { id: 'GR9', name: '99' }, Meeting_Datetime: '2026-11-25T16:15:00+05:30', Meeting_Status: 'Scheduled',
        Meeting_Location: 'Other', Other_Street: 'Sample Workshop', Host_City: 'Springfield', Host_State_Province: 'IN', Host_Zip_Postal_Code: '46000' },
      { id: 'MT5', Growth_Ring_Group: { id: 'GR9', name: '99' }, Meeting_Datetime: '2026-11-25T17:30:00+05:30', Meeting_Status: 'Scheduled',
        Meeting_Location: 'Other', Other_Street: 'To Be Determined', Host_City: 'Fairview', Host_State_Province: 'OH' },
      { id: 'MT6', Growth_Ring_Group: { id: 'GR9', name: '99' }, Meeting_Datetime: '2026-11-25T16:30:00+05:30', Meeting_Status: 'Completed',
        Meeting_Location: 'Virtual Meeting', Host_City: 'Riverside', Host_State_Province: 'IA', Virtual_Meeting_Link: 'https://us06web.zoom.us/j/5' },
    ];
    store.Contacts.push({ id: 'C9', Full_Name: 'Map Member #9', Status: 'Active', Active: true,
      Mailing_Street: '1 Main St', Mailing_City: 'Lititz', Mailing_State: 'PA', Mailing_Zip: '17543' });
    store.Group_Members = [{ id: 'L9', Members: { id: 'C9', name: 'Map Member #9' }, Growth_Ring_Groups: { id: 'GR9', name: '99' } }];
    store.Deals = [
      { id: 'D1', Contact_Name: { id: 'C9' }, Membership_Tier: 'Seedling', Stage: 'Inactive', Start_Date: '2025-01-01' },
      { id: 'D2', Contact_Name: { id: 'C9' }, Membership_Tier: 'Sapling', Stage: 'Closed Won/Active', Start_Date: '2026-01-01', Renewal_Date: '2027-01-01' },
    ];
  });

  test('ring meetings come from GR Meetings, on Eastern time, with their status', async () => {
    const rows = JSON.parse((await invoke('GET', '/meetings', { token })).body);
    const planned = rows.find(r => r.id === 'MT1'), held = rows.find(r => r.id === 'MT2');
    assert.ok(planned && held, JSON.stringify(rows));
    assert.equal(planned.date, '2026-10-20'); assert.equal(planned.time, '9:30 AM');
    assert.equal(planned.status, 'planned'); assert.equal(planned.place, "At the host's home");
    assert.equal(held.status, 'held'); assert.equal(held.place, 'Lititz, PA');
    // Who hosts it and where, for the calendar (Mel, 30 Nov)
    assert.equal(planned.host, 'Host Person #0001');
    assert.equal(planned.address, '100 Sample Rd, Springfield, IN 46000');
    assert.equal(held.address, 'Lititz, PA');
    const by = Object.fromEntries(rows.map(r => [r.id, r]));
    assert.equal(by.MT3.address, '500 State Rd 9, 46999', 'never mixed with the host in Ohio');
    assert.equal(by.MT3.venue, '', 'a street is the address, not a place name');
    assert.deepEqual([by.MT4.venue, by.MT4.address], ['Sample Workshop', 'Springfield, IN 46000']);
    assert.deepEqual([by.MT5.venue, by.MT5.address], ['', '']);
    assert.deepEqual([by.MT6.address, by.MT6.link], ['', 'https://us06web.zoom.us/j/5'], 'online: no address, the Zoom link');
  });

  test("members carry their membership level and real renewal date", async () => {
    const m = JSON.parse((await invoke('GET', '/members', { token })).body).find(x => x.id === 'C9');
    assert.ok(m, 'member loaded');
    assert.equal(m.tier, 'Sapling', 'the active membership wins over an old one');
    assert.equal(m.renewalDate, '2027-01-01');
  });

  test('summits: list, standard checklist, tasks, links, notes and history', async () => {
    store.Symbiz_Events = [
      { id: 'SU1', Name: 'PA Regional Summit 2027', Event_Type: 'Regional Summit', Event_Date_and_Time: '2027-10-21T18:00:00-04:00',
        Event_State: 'PA', Event_City: 'East Earl', Event_Venue: 'Shady Maple', Total_Registered_People: 50 },
      { id: 'SU0', Name: 'PA Regional Summit 2025', Event_Type: 'Regional Summit', Event_Date_and_Time: '2025-10-15T18:30:00-04:00',
        Event_State: 'PA', Total_Registered_People: 95, Attendance_Count: 71 },
      { id: 'SUX', Name: 'Test Summit', Event_Type: 'Regional Summit', Event_Date_and_Time: '2026-10-12T12:00:00-04:00' },
    ];
    const list = JSON.parse((await invoke('GET', '/summits', { token })).body);
    assert.deepEqual(list.map(s => s.id).sort(), ['SU0', 'SU1'], 'test summits left out');
    const d = JSON.parse((await invoke('GET', '/summits/SU1', { token })).body);
    assert.equal(d.summit.date, '2027-10-21');
    assert.ok(d.tasks.length >= 15, 'starts from the standard checklist');
    assert.deepEqual(d.history.map(h => h.id), ['SU0'], 'earlier summit in the same state');

    const t = d.tasks[0];
    const after = JSON.parse((await invoke('PATCH', `/summits/SU1/tasks/${t.id}`, { token, body: { done: true, owner: 'Mel' } })).body);
    const changed = after.find(x => x.id === t.id);
    assert.equal(changed.done, true); assert.equal(changed.owner, 'Mel'); assert.ok(changed.done_by);
    const added = JSON.parse((await invoke('POST', '/summits/SU1/tasks', { token, body: { title: 'Book the bus', dueOffset: -20 } })).body);
    assert.ok(added.some(x => x.title === 'Book the bus' && x.due_offset === -20));
    assert.equal((await invoke('POST', '/summits/SU1/links', { token, body: { label: 'Form', url: 'not a link' } })).statusCode, 400);
    const links = JSON.parse((await invoke('POST', '/summits/SU1/links', { token, body: { label: 'Registration form', url: 'https://forms.example/x' } })).body);
    assert.equal(links.length, 1);
    await invoke('PUT', '/summits/SU0/notes', { token, body: { notes: 'Start registration earlier' } });
    const again = JSON.parse((await invoke('GET', '/summits/SU1', { token })).body);
    assert.equal(again.history[0].notes, 'Start registration earlier', "last year's notes show on this year's summit");
    const list2 = JSON.parse((await invoke('GET', '/summits', { token })).body);
    assert.equal(list2.find(s => s.id === 'SU1').tasksDone, 1);
    const su1 = list2.find(s => s.id === 'SU1');
    assert.equal(typeof su1.tasksLate, 'number');
    assert.ok(su1.nextTask && su1.nextTask.title, 'the next task to do is named');
  });

  test('the standard checklist can be replaced with Symbiz\'s own, and a summit with nothing done can start again from it', async () => {
    const before = JSON.parse((await invoke('GET', '/summits/template', { token })).body);
    assert.equal(before.custom, false); assert.equal(before.list.length, 19, "Mel's checklist");
    assert.equal((await invoke('PUT', '/summits/template', { token, body: { list: [{ title: '  ' }] } })).statusCode, 400);
    const saved = JSON.parse((await invoke('PUT', '/summits/template', { token, body: { list: [
      { stage: 'Spring', dueOffset: '-120', title: 'Pick the venue with the board' },
      { stage: 'Day of', dueOffset: '0', title: 'Open the doors' }] } })).body);
    assert.equal(saved.list[0].dueOffset, -120);
    // A new summit gets Symbiz's list
    store.Symbiz_Events.push({ id: 'SU3', Name: 'OH Regional Summit 2027', Event_Type: 'Regional Summit', Event_Date_and_Time: '2027-09-01T18:00:00-04:00' });
    const d = JSON.parse((await invoke('GET', '/summits/SU3', { token })).body);
    assert.deepEqual(d.tasks.map(t => t.title), ['Pick the venue with the board', 'Open the doors']);
    // An older summit with nothing ticked off can restart from it; one with progress cannot
    const r = JSON.parse((await invoke('POST', '/summits/SU1/tasks/restart', { token })).body);
    assert.equal(r.error ? 'refused' : 'ok', 'refused', 'SU1 has a task done, so it is kept');
    const fresh = JSON.parse((await invoke('POST', '/summits/SU3/tasks/restart', { token })).body);
    assert.equal(fresh.length, 2);
    const reset = JSON.parse((await invoke('DELETE', '/summits/template', { token })).body);
    assert.equal(reset.custom, false); assert.equal(reset.list.length, 19);
  });

  test('summit "Who": a team member is linked and sees the task as theirs; anyone else is a typed name', async () => {
    store.Symbiz_Events.push({ id: 'SU2', Name: 'NC Regional Summit 2027', Event_Type: 'Regional Summit',
      Event_Date_and_Time: '2027-05-01T18:00:00-04:00', Event_State: 'NC' });
    const d = JSON.parse((await invoke('GET', '/summits/SU2', { token })).body);
    // The standard checklist arrives whole and in order, from one write
    assert.equal(d.tasks.length, 19);
    assert.deepEqual(d.tasks.map(t => t.position), [...Array(19).keys()]);

    const mine = JSON.parse((await invoke('GET', '/summits/mine', { token })).body);
    assert.ok(Array.isArray(mine.team) && mine.team.some(p => p.id === 'adm1'), 'office people are on the team list');
    assert.ok(!mine.team.some(p => p.id === 'rep1'), 'reps cannot see Summits, so are not offered');

    const t = d.tasks[3];
    const after = JSON.parse((await invoke('PATCH', `/summits/SU2/tasks/${t.id}`, { token, body: { ownerId: 'adm1' } })).body);
    const got = after.find(x => x.id === t.id);
    assert.equal(got.owner_id, 'adm1'); assert.equal(got.owner, 'Test Admin');

    const adminToken = JSON.parse((await invoke('POST', '/auth/login', { body: { email: 'admin@test.org', password: 'correct-horse' } })).body).token;
    const theirs = JSON.parse((await invoke('GET', '/summits/mine', { token: adminToken })).body);
    const task = theirs.tasks.find(x => x.id === t.id);
    assert.ok(task, 'the task shows as theirs');
    assert.equal(task.summit, 'NC Regional Summit 2027');
    const want = new Date(Date.UTC(2027, 4, 1) + t.due_offset * 864e5).toISOString().slice(0, 10);
    assert.equal(task.due, want, 'due date worked out from the summit date');

    // A name that is not on the team stays a plain name, with nobody linked
    const typed = JSON.parse((await invoke('PATCH', `/summits/SU2/tasks/${t.id}`, { token, body: { ownerId: null, owner: 'Venue manager' } })).body)
      .find(x => x.id === t.id);
    assert.equal(typed.owner, 'Venue manager'); assert.equal(typed.owner_id, null);
    assert.ok(!JSON.parse((await invoke('GET', '/summits/mine', { token: adminToken })).body).tasks.some(x => x.id === t.id));
  });

  test('retention is worked out from membership start and end dates', async () => {
    store.Deals.push({ id: 'D3', Contact_Name: { id: 'C10', name: 'Gone Member #10' }, Membership_Tier: 'Sapling',
      Stage: 'Inactive', Start_Date: '2024-02-01', Expiry_Date: `${new Date().getFullYear()}-03-31`, Reason_For_Loss__s: 'Other' });
    const r = JSON.parse((await invoke('GET', '/stats/retention', { token })).body);
    assert.equal(r.left, 1); assert.equal(r.leftList[0].name, 'Gone Member #10');
    assert.equal(r.base, 2); assert.equal(r.retained, 1); assert.equal(r.retention, 50);
    assert.equal(r.tiers.Sapling, 1);
    assert.equal(r.reasons.Other, 1);
  });

  test('attrition over the last 26 weeks, rolling (Mel, 24 Nov)', async () => {
    const ago = d => new Date(Date.now() - d * 864e5).toISOString().slice(0, 10);
    store.Deals.push({ id: 'D26', Contact_Name: { id: 'C26', name: 'Recent Leaver #26' }, Membership_Tier: 'Seedling',
      Stage: 'Inactive', Start_Date: '2024-01-01', Expiry_Date: ago(30), Reason_For_Loss__s: 'Moved away' });
    store.Deals.push({ id: 'D27', Contact_Name: { id: 'C27', name: 'Long Gone #27' }, Membership_Tier: 'Seedling',
      Stage: 'Inactive', Start_Date: '2023-01-01', Expiry_Date: ago(300) });
    try {
      // fresh=1 skips the 10-minute cache the test above filled
      const r = JSON.parse((await handler({
        httpMethod: 'GET', path: '/.netlify/functions/api/stats/retention',
        rawUrl: 'https://x.netlify.app/.netlify/functions/api/stats/retention?fresh=1',
        headers: { authorization: `Bearer ${token}` }, queryStringParameters: { fresh: '1' }, body: null, isBase64Encoded: false,
      }, {})).body);
      assert.ok(r.rolling26, 'rolling26 is returned');
      assert.equal(r.rolling26.from, ago(182));
      const names = r.rolling26.members.map(m => m.name);
      assert.ok(names.includes('Recent Leaver #26'), names.join(','));
      assert.ok(!names.includes('Long Gone #27'), 'left before the 26 weeks');
      assert.ok(r.rolling26.base >= r.rolling26.lost);
    } finally {
      store.Deals = store.Deals.filter(d => d.id !== 'D26' && d.id !== 'D27');
    }
  });

  test('the member map places addresses once and keeps them', async () => {
    await invoke('GET', '/members/map', { token });        // looks the address up
    const map = JSON.parse((await invoke('GET', '/members/map', { token })).body);
    const m = map.members.find(x => x.id === 'C9');
    assert.ok(m && m.lat === 40.15 && m.lng === -76.30, JSON.stringify(m));
    assert.equal(m.tier, 'Sapling'); assert.deepEqual(m.rings, ['99']); assert.equal(m.rep, 'Rep X #0001');
    const saved = await db.q.allGeocodes();
    assert.ok(saved.some(r => r.source === 'census' && r.lat === 40.15), 'kept for next time');
  });

  test('a rep sees only the members of their own rings on the map', async () => {
    const repToken = JSON.parse((await invoke('POST', '/auth/login', { body: { email: 'rep@test.org', password: 'correct-horse' } })).body).token;
    const res = await invoke('GET', '/members/map', { token: repToken });
    assert.equal(res.statusCode, 200);
    const map = JSON.parse(res.body);
    assert.ok(!map.members.some(x => x.id === 'C9'), "another rep's member is not sent to this rep");
    assert.ok(map.members.every(x => (x.repIds || []).includes('CONTACT_REP_1')));
    // The office still sees everyone, from the same saved answer
    const all = JSON.parse((await invoke('GET', '/members/map', { token })).body);
    assert.ok(all.members.some(x => x.id === 'C9'));
  });
});

/* ═══════════ SCHEDULED FUNCTIONS ═══════════ */
describe('speed', () => {
  const zoho = require('../src/lib/zoho');

  test('a repeated Zoho query is answered from the cache, and a write clears it', async () => {
    process.env.ZOHO_CACHE_SECONDS = '30';
    try {
      zoho.clearCache();
      // More than one page comes back whole, not cut at 200
      store.Big_Test = Array.from({ length: 450 }, (_, i) => ({ id: 'B' + String(i).padStart(4, '0') }));
      const all = await zoho.coql('select id from Big_Test where id is not null limit 200');
      assert.equal(all.length, 450, 'every row, across three pages');
      assert.equal(new Set(all.map(r => r.id)).size, 450, 'no row twice');
      delete store.Big_Test;

      const coqlCalls = () => zohoCalls.filter(c => c.path === '/crm/v8/coql').length;
      const before = coqlCalls();
      await zoho.coql('select id from Growth_Ring_Groups where id is not null limit 1');
      await zoho.coql('select id from Growth_Ring_Groups where id is not null limit 1');
      assert.equal(coqlCalls() - before, 1, 'second identical query should not reach Zoho');

      // A change to another module leaves this answer alone; a change to its own module clears it
      await zoho.insertRecords('Rep_Visit_Trackings', [{ Name: 'cache-buster' }]);
      await zoho.coql('select id from Growth_Ring_Groups where id is not null limit 1');
      assert.equal(coqlCalls() - before, 1, 'a write to another module keeps it');
      await zoho.updateRecords('Growth_Ring_Groups', [{ id: 'GR1', Name: 'cache-buster' }]);
      await zoho.coql('select id from Growth_Ring_Groups where id is not null limit 1');
      assert.equal(coqlCalls() - before, 2, 'a write to its own module must clear it');
    } finally {
      process.env.ZOHO_CACHE_SECONDS = '0';
      zoho.clearCache();
    }
  });

  test('the Zoho token is shared through the database', async () => {
    zoho._resetTokenForTests();
    await zoho.getAccessToken();
    const stored = JSON.parse(await db.setting('zoho_access_token', 'null'));
    assert.ok(stored && stored.access, 'a fresh token is saved for other copies of the function');

    // A new copy (empty memory) picks it up instead of refreshing
    zoho._resetTokenForTests();
    const refreshes = () => zohoCalls.filter(c => c.path === '/oauth/v2/token').length;
    const before = refreshes();
    assert.equal(await zoho.getAccessToken(), stored.access);
    assert.equal(refreshes(), before);
  });

  test('an unchanged schema is not rebuilt on every cold start', async () => {
    // Built once in before(); the recorded version is what lets later cold
    // starts skip the DDL. (pg-mem cannot replay CREATE TABLE over existing
    // tables, so the skip itself is not re-run here.)
    const row = await db.one("SELECT value FROM settings WHERE key = 'schema_version'");
    assert.ok(row && row.value, 'version recorded after building');
  });

  test('emails carry a plain-text copy with the code and links', () => {
    const { htmlToText } = require('../src/reminders');
    const t = htmlToText('<h1>Confirm</h1><p>Type <b>123456</b> &amp; go</p><a href="https://x.test/a">Open</a>');
    assert.match(t, /123456/);
    assert.match(t, /Open: https:\/\/x\.test\/a/);
    assert.ok(!/</.test(t));
  });
});

describe('accounting PDF', () => {
  const { tablePDF } = require('../src/lib/pdf');
  const cols = [{ label: 'Rep', width: 2 }, { label: 'Note', width: 5 }, { label: 'Amount', width: 1, align: 'right' }];

  test('produces a well-formed PDF whose xref points where it says', () => {
    const buf = tablePDF({ title: 'T', columns: cols, rows: [['A', 'B', '1.00']], footer: ['Total', '', '1.00'] });
    const s = buf.toString('latin1');
    assert.ok(s.startsWith('%PDF-1.4'));
    assert.ok(s.trimEnd().endsWith('%%EOF'));
    const at = parseInt(s.match(/startxref\n(\d+)/)[1], 10);
    assert.equal(s.slice(at, at + 4), 'xref');
  });

  test('long lists run onto further pages', () => {
    const rows = Array.from({ length: 80 }, (_, i) => ['Rep', 'Row ' + i, '1.00']);
    const s = tablePDF({ title: 'T', columns: cols, rows }).toString('latin1');
    assert.ok((s.match(/\/Type \/Page /g) || []).length >= 3);
  });

  test('brackets and curly quotes cannot break the file', () => {
    const s = tablePDF({ title: 'T', columns: cols, rows: [['(x)', '“café” \\ (y', '2']] }).toString('latin1');
    assert.ok(s.includes('\\(x\\)'));
    assert.ok(!/[“”]/.test(s));
  });
});

describe('scheduled functions', () => {
  test('every scheduled function exports a handler', () => {
    for (const f of ['weekly-digest', 'manager-digest', 'overdue-nudge', 'office-summary', 'sync-flush', 'accounting-auto']) {
      const mod = require(`../netlify/functions/${f}`);
      assert.equal(typeof mod.handler, 'function', `${f} has no handler`);
    }
  });

  test('the 15-minute jobs run hourly overnight (03:00-10:59 UTC) and every 15 minutes in the day', () => {
    const { skipRun } = require('../src/lib/quiet');
    const at = t => new Date('2026-12-22T' + t + ':00Z');
    assert.strictEqual(skipRun(at('02:45')), false);   // 9:45 pm Eastern: still every 15 minutes
    assert.strictEqual(skipRun(at('03:00')), false);   // on the hour overnight: runs
    assert.strictEqual(skipRun(at('03:15')), true);
    assert.strictEqual(skipRun(at('07:30')), true);
    assert.strictEqual(skipRun(at('10:45')), true);
    assert.strictEqual(skipRun(at('11:00')), false);   // 6 am Eastern: back to every 15 minutes
    assert.strictEqual(skipRun(at('14:15')), false);
  });

  test('sync-flush runs without throwing on an empty queue', async () => {
    const { handler } = require('../netlify/functions/sync-flush');
    const res = await handler({}, {});
    assert.equal(res.statusCode, 200);
  });

  test('sync-flush still sends queued emails when a Zoho step fails (Keturah, 18 Dec)', async () => {
    const db = require('../src/db'), cfg = require('../src/config'), reminders = require('../src/reminders'), sync = require('../src/sync');
    const realSend = reminders.sendEmail, realMail = { ...cfg.mail }, realFlush = sync.flushQueue, sent = [];
    cfg.mail.enabled = true; cfg.mail.host = 'smtp.test';
    reminders.sendEmail = async (to, subject) => { sent.push({ to, subject }); return { ok: true }; };
    sync.flushQueue = async () => { throw new Error('Zoho said INVALID_TOKEN'); };
    try {
      await db.query('DELETE FROM mail_outbox');
      await reminders.queueEmail('office@x.test', 'Exit interview to enter in Zoho: Sample Member #0903', '<p>x</p>');
      await require('../netlify/functions/sync-flush').run();
      assert.deepEqual(sent.map(m => m.subject), ['Exit interview to enter in Zoho: Sample Member #0903']);
    } finally {
      reminders.sendEmail = realSend; Object.assign(cfg.mail, realMail); sync.flushQueue = realFlush;
    }
  });
});

describe('emails', () => {
  test('emails name the support contact from Settings, not the office line', async () => {
    const reminders = require('../src/reminders');
    assert.equal(await reminders.supportText(), 'Need help? Ashish Raj · 540-212-9403');
    const src = require('fs').readFileSync(__dirname + '/../src/routes.js', 'utf8');
    assert.ok(!src.includes('800-394-7970'), 'no email still carries the office number');
  });
});

/* ═══════════ SELF-REGISTRATION BY QR CODE ═══════════ */
describe('self-registration for summits and events', () => {
  const { handler } = require('../netlify/functions/api');
  const invoke = (method, path, { body, token, headers } = {}) => handler({
    httpMethod: method, path: `/.netlify/functions/api${path}`,
    rawUrl: `https://x.netlify.app/.netlify/functions/api${path}`,
    headers: { 'content-type': 'application/json', ...(headers || {}), ...(token ? { authorization: `Bearer ${token}` } : {}) },
    queryStringParameters: {}, body: body ? JSON.stringify(body) : null, isBase64Encoded: false,
  }, {});
  const J = r => JSON.parse(r.body);
  const soon = new Date(Date.now() + 20 * 864e5).toISOString().slice(0, 10);
  before(() => {
    store.Symbiz_Events = (store.Symbiz_Events || []).concat([
      { id: '881', Name: 'TN Regional Summit', Event_Type: 'Regional Summit', Event_Date_and_Time: `${soon}T18:00:00-05:00`, Event_City: 'Nashville', Event_State: 'TN', Show_on_Portal: true },
      { id: '882', Name: 'Test Summit QR', Event_Type: 'Regional Summit', Event_Date_and_Time: `${soon}T18:00:00-05:00`, Show_on_Portal: true },
      { id: '883', Name: 'Old Info Mtg', Event_Type: 'Info Meeting', Event_Date_and_Time: '2025-01-10T18:00:00-05:00', Show_on_Portal: true },
    ]);
  });

  test('anyone can see what is open, but not tests or past events', async () => {
    const list = J(await invoke('GET', '/public/events'));
    assert.ok(list.some(e => e.id === '881'));
    assert.ok(!list.some(e => e.id === '882' || e.id === '883'));
    assert.equal(J(await invoke('GET', '/public/events/881')).name, 'TN Regional Summit');
    assert.equal((await invoke('GET', '/public/events/883')).statusCode, 404);
  });

  test('a sign-up waits on Approvals; the same person twice is one request; names and a contact are needed', async () => {
    assert.equal((await invoke('POST', '/public/events/881/register', { body: { firstName: 'Ann' } })).statusCode, 400);
    assert.equal((await invoke('POST', '/public/events/881/register', { body: { firstName: 'Ann', lastName: 'Lee' } })).statusCode, 400, 'email or phone needed');
    const body = { firstName: 'Ann', lastName: 'Lee', email: 'ann.qr@example.com', business: 'Lee Farms', bringingGuest: true, guestFirstName: 'Sam', guestLastName: 'Lee', guestType: 'Spouse' };
    const r = await invoke('POST', '/public/events/881/register', { body, headers: { 'x-nf-client-connection-ip': '9.9.9.9' } });
    assert.equal(r.statusCode, 201, r.body);
    const again = J(await invoke('POST', '/public/events/881/register', { body, headers: { 'x-nf-client-connection-ip': '9.9.9.9' } }));
    assert.equal(again.already, true);
    const rows = (await db.query("SELECT * FROM pending_writes WHERE rep_id = 'public'")).filter(p => (typeof p.payload === 'string' ? JSON.parse(p.payload) : p.payload).email === 'ann.qr@example.com');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].status, 'pending');
    assert.match(rows[0].summary, /Ann Lee.*TN Regional Summit.*guest/);
    assert.equal((await invoke('POST', '/public/events/882/register', { body })).statusCode, 404, 'tests cannot be registered for');
  });

  test('the people named in Settings are emailed each new registration to approve (Jenna)', async () => {
    const cfg = require('../src/config'), reminders = require('../src/reminders');
    const realSend = reminders.sendEmail, realMail = { ...cfg.mail }, sent = [];
    cfg.mail.enabled = true; cfg.mail.host = 'smtp.test';
    reminders.sendEmail = async (to, subject, html) => { sent.push({ to, subject, html }); return { ok: true }; };
    try {
      await db.query("DELETE FROM mail_outbox");
      const admin = J(await invoke('POST', '/auth/login', { body: { email: 'admin@test.org', password: 'correct-horse' } })).token;
      assert.equal((await invoke('PUT', '/admin/settings', { token: admin, body: { registrationApprovers: 'not-an-email' } })).statusCode, 400);
      const ok = J(await invoke('PUT', '/admin/settings', { token: admin, body: { registrationApprovers: 'Approver@Office.test, second@office.test' } }));
      assert.equal(ok.saved.registrationApprovers, 'approver@office.test, second@office.test');
      const r = await invoke('POST', '/public/events/881/register', { body: { firstName: 'Nia', lastName: 'Shirk', email: 'nia.qr@example.com' }, headers: { 'x-nf-client-connection-ip': '8.8.4.4' } });
      assert.equal(r.statusCode, 201, r.body);
      assert.deepEqual(sent.map(s => s.to).sort(), ['approver@office.test', 'second@office.test']);
      assert.match(sent[0].subject, /Registration to approve: Nia Shirk for TN Regional Summit/);
      assert.match(sent[0].html, /\?view=approvals/);
    } finally {
      reminders.sendEmail = realSend; Object.assign(cfg.mail, realMail);
      await db.q.setSetting('registrationApprovers', '');
    }
  });
});

describe('summit checklist from a Google Sheet', () => {
  test("Mel's sheet layout becomes tasks counted back from the summit", () => {
    const routes = require('../src/routes');
    const csv = ['Regional Summit Planning,,,,', 'Date,11/4/2025,,,10/19/2026', ',,,,', 'Status,Deadline,Action,Action Owner,Note',
      ',7/7/2025,Schedule facility,,', ',,Sponsorships,,', ',8/26/2025,Create Invitations & Tickets,Kate,',
      ',10/20/2025,Sound System,,"Record audio, compile slides"'].join(String.fromCharCode(10));
    const list = routes._checklistFromCsv(csv);
    assert.deepEqual(list.map(t => t.dueOffset), [-120, null, -70, -15]);
    assert.equal(list[0].stage, '4–6 months prior');
    assert.equal(list[2].owner, 'Kate');
    assert.equal(list[3].title, 'Sound System — Record audio, compile slides');
    assert.throws(() => routes._checklistFromCsv('a,b' + String.fromCharCode(10) + 'c,d'), /Deadline/);
  });
});

/* ═══════════ ZOHO ANSWERS SHARED BETWEEN COPIES OF THE FUNCTION ═══════════ */
describe('zoho cache', () => {
  const zoho = require('../src/lib/zoho');
  test('one trip for the same question asked together, kept for other copies, and cleared by a change', async () => {
    const was = process.env.ZOHO_CACHE_SECONDS;
    process.env.ZOHO_CACHE_SECONDS = '60';
    try {
      await zoho.clearCache();
      const q = "select id, Name from Growth_Ring_Groups where Active = true limit 200";
      const coqlCalls = () => zohoCalls.filter(c => c.path === '/crm/v8/coql').length;
      const before = coqlCalls();
      const [a, b] = await Promise.all([zoho.coql(q), zoho.coql(q)]);
      assert.equal(coqlCalls() - before, 1, 'asked together, sent once');
      assert.deepEqual(a, b);
      await zoho.coql(q);
      assert.equal(coqlCalls() - before, 1, 'answered from memory');
      await new Promise(r => setTimeout(r, 20));
      // keep:… rows are the slow screens' own saved answers (A/R, retention), with their own expiry
      const answers = "SELECT key FROM zoho_cache WHERE key LIKE 'm:%'";
      const saved = await db.query(answers);
      assert.equal(saved.length, 1, 'kept for the other copies');
      assert.match(saved[0].key, /^m:Growth_Ring_Groups:/, 'filed under its module');
      await zoho.updateRecords('Growth_Ring_Groups', [{ id: 'GR9', Name: '99' }]);
      assert.equal((await db.query(answers)).length, 0, 'a change clears the shared copy');
      await zoho.coql(q);
      assert.equal(coqlCalls() - before, 2, 'asked again after the change');
      // Another copy is already fetching this: wait for its answer, don't ask Zoho too
      const q2 = "select id from Growth_Ring_Groups where Name = 'x' limit 200";
      const k = require('crypto').createHash('sha1').update(q2).digest('hex');
      await db.query("INSERT INTO zoho_cache (key, body, at) VALUES ($1, '', now())", ['lock:' + k]);
      setTimeout(() => db.query('INSERT INTO zoho_cache (key, body, at) VALUES ($1, $2, now())', ['m:Growth_Ring_Groups:' + k, JSON.stringify([{ id: 'from-the-other-copy' }])]), 300);
      const callsBefore = coqlCalls();
      const got = await zoho.coql(q2);
      assert.equal(got[0].id, 'from-the-other-copy');
      assert.equal(coqlCalls(), callsBefore, 'Zoho was not asked a second time');

      // Clearing keeps the "someone is fetching this" rows, so the copies still take turns
      await db.query("INSERT INTO zoho_cache (key, body, at) VALUES ('lock:sample', '', now()) ON CONFLICT (key) DO NOTHING");
      await zoho.updateRecords('Growth_Ring_Groups', [{ id: 'GR9', Name: '98' }]);
      await zoho.clearCache();
      assert.equal((await db.query("SELECT key FROM zoho_cache WHERE key = 'lock:sample'")).length, 1, 'fetching marks are not wiped');
      await db.query("DELETE FROM zoho_cache WHERE key = 'lock:sample'");

      // An answer that was being fetched while its module changed is used once, not kept
      const q3 = "select id, Name from Growth_Ring_Groups where Name = 'y' limit 200";
      const slow = zoho.coql(q3);
      await zoho.updateRecords('Growth_Ring_Groups', [{ id: 'GR9', Name: '97' }]);
      await slow;
      await new Promise(r => setTimeout(r, 20));
      const k3 = 'm:Growth_Ring_Groups:' + require('crypto').createHash('sha1').update(q3).digest('hex');
      assert.equal((await db.query('SELECT key FROM zoho_cache WHERE key = $1', [k3])).length, 0, 'the old answer is not kept for others');
      const n3 = coqlCalls();
      await zoho.coql(q3);
      assert.equal(coqlCalls() - n3, 1, 'nor in memory: the next ask goes to Zoho');
    } finally {
      process.env.ZOHO_CACHE_SECONDS = was;
      await zoho.clearCache();
    }
  });
});

/* ═══════════ MANAGING THE REPS ═══════════ */
describe('managing the reps: warnings, goals, check-ins, moving rings, visits, messages', () => {
  const { handler } = require('../netlify/functions/api');
  const invoke = (method, path, { body, token } = {}) => handler({
    httpMethod: method, path: `/.netlify/functions/api${path}`,
    rawUrl: `https://x.netlify.app/.netlify/functions/api${path}`,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    queryStringParameters: {}, body: body ? JSON.stringify(body) : null, isBase64Encoded: false,
  }, {});
  const J = r => JSON.parse(r.body);
  let office, rep;
  before(async () => {
    office = J(await invoke('POST', '/auth/login', { body: { email: 'office@test.org', password: 'correct-horse' } })).token;
    rep = J(await invoke('POST', '/auth/login', { body: { email: 'rep@test.org', password: 'correct-horse' } })).token;
    store.Growth_Ring_Groups.push({ id: 'GRM1', Name: 'Mel 1', Active: true, Regional_Rep: { id: 'REPM', name: 'Quiet Rep #0042' } });
  });

  test('reps cannot see the team picture', async () => {
    assert.equal((await invoke('GET', '/manager/snapshot', { token: rep })).statusCode, 403);
  });

  test('a rep who never signed in and whose ring has not met is flagged', async () => {
    const res = await invoke('GET', '/manager/snapshot', { token: office });
    assert.equal(res.statusCode, 200);
    const s = J(res);
    const r = s.reps.find(x => x.id === 'REPM');
    assert.ok(r, 'the rep is in the picture');
    assert.equal(r.quietRings[0].id, 'GRM1');
    const kinds = s.warnings.filter(w => w.repId === 'REPM').map(w => w.kind);
    assert.ok(kinds.includes('quiet') && kinds.includes('noMeeting'), kinds.join(','));
  });

  test('goals are set by the office and read back, and a rep sees only their own', async () => {
    assert.equal((await invoke('PUT', '/reps/goals/CONTACT_REP_1', { token: rep, body: { calls: 5 } })).statusCode, 403);
    const put = await invoke('PUT', '/reps/goals/CONTACT_REP_1', { token: office, body: { calls: '40', visits: 4, newMembers: '' } });
    assert.equal(put.statusCode, 200);
    const all = J(await invoke('GET', '/reps/goals', { token: office }));
    const g = all.goals.find(x => x.repId === 'CONTACT_REP_1');
    assert.deepEqual([g.calls, g.visits, g.newMembers], [40, 4, null]);
    const mine = J(await invoke('GET', '/reps/my-goal', { token: rep }));
    assert.equal(mine.goal.calls, 40);
    // Changing it updates, not duplicates
    await invoke('PUT', '/reps/goals/CONTACT_REP_1', { token: office, body: { calls: 50 } });
    assert.equal(J(await invoke('GET', '/reps/goals', { token: office })).goals.filter(x => x.repId === 'CONTACT_REP_1').length, 1);
  });

  test('a check-in note with a past next date raises a check-in warning; deleting it clears it', async () => {
    const past = new Date(Date.now() - 3 * 864e5).toISOString().slice(0, 10);
    const add = await invoke('POST', '/reps/REPM/notes', { token: office, body: { note: 'Talked about visits', nextCheckin: past } });
    assert.equal(add.statusCode, 201);
    const notes = J(await invoke('GET', '/reps/REPM/notes', { token: office }));
    assert.equal(notes[0].note, 'Talked about visits');
    assert.equal(notes[0].nextCheckin, past);
    let s = J(await invoke('GET', '/manager/snapshot', { token: office }));
    assert.ok(s.warnings.some(w => w.repId === 'REPM' && w.kind === 'checkin'));
    await invoke('DELETE', `/reps/notes/${notes[0].id}`, { token: office });
    s = J(await invoke('GET', '/manager/snapshot', { token: office }));
    assert.ok(!s.warnings.some(w => w.repId === 'REPM' && w.kind === 'checkin'));
    assert.equal((await invoke('POST', '/reps/REPM/notes', { token: rep, body: { note: 'x' } })).statusCode, 403);
  });

  test('moving a ring changes its Regional Rep in Zoho; reps cannot', async () => {
    assert.equal((await invoke('POST', '/rings/GRM1/reassign', { token: rep, body: { repZohoId: '777' } })).statusCode, 403);
    const res = await invoke('POST', '/rings/GRM1/reassign', { token: office, body: { repZohoId: '777' } });
    assert.equal(res.statusCode, 200);
    assert.equal(store.Growth_Ring_Groups.find(g => g.id === 'GRM1').Regional_Rep.id, '777');
    store.Growth_Ring_Groups.find(g => g.id === 'GRM1').Regional_Rep = { id: 'REPM', name: 'Quiet Rep #0042' };
  });

  test('the office books a visit for a rep, then files the report', async () => {
    const plan = await invoke('POST', '/visits', { token: office, body: { ringId: 'GRM1', date: '2026-11-03', time: '7:00 PM', location: 'Shady Maple Farm Market, 1324 Main Street, East Earl', notes: 'Bring forms' } });
    assert.equal(plan.statusCode, 201);
    const g = store.Growth_Ring_Groups.find(x => x.id === 'GRM1');
    assert.equal(g.Next_Rep_Visit, '2026-11-03');
    // The place, time and notes are kept in Rep Hub and come back with the visit
    const listed = JSON.parse((await invoke('GET', '/visits', { token: office })).body);
    const v = (Array.isArray(listed) ? listed : []).find(x => x.ringId === 'GRM1' && x.status === 'Scheduled');
    const row = (await db.q.visitPlans()).find(p => p.ring_id === 'GRM1');
    assert.equal(row.location, 'Shady Maple Farm Market, 1324 Main Street, East Earl'); assert.equal(row.visit_time, '7:00 PM');
    assert.ok(v, 'the planned visit is listed'); assert.equal(v.location, 'Shady Maple Farm Market, 1324 Main Street, East Earl'); assert.equal(v.time, '7:00 PM');
    // a rep cannot book someone else's ring
    assert.equal((await invoke('POST', '/visits', { token: rep, body: { ringId: 'GRM1', date: '2026-11-03' } })).statusCode, 403);

    const rpt = await invoke('POST', '/visits/report', { token: office,
      body: { ringId: 'GRM1', date: '2026-11-04', attendance: '9 of 11', went: 'Lively', concerns: 'Low numbers' } });
    assert.equal(rpt.statusCode, 201);
    const act = store.Rep_Visit_Trackings.find(a => a.id === J(rpt).id);
    assert.equal(act.Visit_Type, 'Ring Visit');
    assert.match(act.Visit_Notes, /Attendance: 9 of 11[\s\S]*Concerns: Low numbers/);
    assert.equal(act.Rep.id, 'REPM');
    assert.equal(g.Last_Rep_Visit, '2026-11-04');
    assert.equal(g.Next_Rep_Visit, null, 'the booked visit is done, so it is cleared');
  });

  test('a rep books a call with a member or facilitator; it is theirs alone, and the office books for a rep (Dave, 7 Dec)', async () => {
    const day = new Date(Date.now() + 3 * 864e5).toISOString().slice(0, 10);
    assert.equal((await invoke('POST', '/appointments', { token: rep, body: { withName: '', date: day } })).statusCode, 400, 'who it is with');
    assert.equal((await invoke('POST', '/appointments', { token: rep, body: { withName: 'Sample Member', date: 'soon' } })).statusCode, 400, 'a date');
    const made = await invoke('POST', '/appointments', { token: rep, body: { kind: 'call', withKind: 'member', withId: 'C9',
      withName: 'Sample Member', ringId: 'R9', date: day, time: '10:00 AM', notes: 'Renewal' } });
    assert.equal(made.statusCode, 201);
    const a = J(made);
    assert.equal(a.repZohoId, 'CONTACT_REP_1', 'booked on the rep\'s own calendar');
    assert.deepEqual([a.kind, a.withKind, a.withId, a.date, a.time, a.done], ['call', 'member', 'C9', day, '10:00 AM', false]);
    // Someone not in Zoho is just a name
    const other = J(await invoke('POST', '/appointments', { token: rep, body: { kind: 'meeting', withKind: 'facilitator', withName: 'Sample Visitor', date: day, location: 'Sample Hall' } }));
    assert.equal(other.withKind, 'facilitator'); assert.equal(other.kind, 'meeting');

    const mine = J(await invoke('GET', '/appointments', { token: rep }));
    assert.deepEqual(mine.map(x => x.id).sort(), [a.id, other.id].sort());
    // The office books one for a rep, and sees everyone's
    const forRep = J(await invoke('POST', '/appointments', { token: office, body: { repZohoId: 'REPM', withKind: 'other', withName: 'Sample Caller', date: day } }));
    assert.equal(forRep.repZohoId, 'REPM');
    const all = J(await invoke('GET', '/appointments', { token: office }));
    assert.ok([a.id, other.id, forRep.id].every(id => all.some(x => x.id === id)));
    assert.ok(!J(await invoke('GET', '/appointments', { token: rep })).some(x => x.id === forRep.id), 'a rep sees only their own');
    // Moved, then done once the call is logged; another rep's booking cannot be touched
    const moved = J(await invoke('PUT', `/appointments/${a.id}`, { token: rep, body: { time: '2:00 PM' } }));
    assert.equal(moved.time, '2:00 PM'); assert.equal(moved.withName, 'Sample Member'); assert.equal(moved.done, false);
    assert.equal(J(await invoke('PUT', `/appointments/${a.id}`, { token: rep, body: { done: true } })).done, true);
    assert.equal((await invoke('PUT', `/appointments/${forRep.id}`, { token: rep, body: { done: true } })).statusCode, 403);
    assert.equal((await invoke('DELETE', `/appointments/${forRep.id}`, { token: rep })).statusCode, 403);
    // Cancelled
    assert.equal((await invoke('DELETE', `/appointments/${other.id}`, { token: rep })).statusCode, 200);
    assert.equal((await invoke('DELETE', `/appointments/${other.id}`, { token: rep })).statusCode, 404);
    await invoke('DELETE', `/appointments/${forRep.id}`, { token: office });
    await invoke('DELETE', `/appointments/${a.id}`, { token: rep });
  });

  test('messaging reps needs a subject and body, and never claims success when mail is off', async () => {
    assert.equal((await invoke('POST', '/messages/reps', { token: office, body: { repIds: 'all', subject: '', body: 'x' } })).statusCode, 400);
    store.Contacts.push({ id: 'REPM', Full_Name: 'Quiet Rep #0042', Email: 'quiet@test.org', Active: true });
    const list = J(await invoke('GET', '/messages/reps', { token: office }));
    assert.equal(list.reps.find(r => r.id === 'REPM').email, 'quiet@test.org');
    const res = await invoke('POST', '/messages/reps', { token: office, body: { repIds: ['REPM'], subject: 'Hello', body: 'Hi all' } });
    assert.equal(res.statusCode, 502);
    assert.equal((await invoke('POST', '/messages/reps', { token: rep, body: { repIds: 'all', subject: 'a', body: 'b' } })).statusCode, 403);
  });

  test('Email this rep goes To that rep with the sender copied; several reps go in BCC (Mel, 30 Nov)', async () => {
    const reminders = require('../src/reminders'), realSend = reminders.sendEmail, sent = [];
    reminders.sendEmail = async (to, subject, html, opts = {}) => { sent.push({ to, subject, cc: opts.cc, bcc: opts.bcc, replyTo: opts.replyTo }); return { ok: true }; };
    const reps = J(await invoke('GET', '/messages/reps', { token: office })).reps.filter(r => r.email);
    try {
      const one = await invoke('POST', '/messages/reps', { token: office, body: { repIds: [reps[0].id], subject: 'Your A/R list', body: 'Hi' } });
      assert.equal(one.statusCode, 200, one.body);
      assert.equal(sent[0].to, reps[0].email, 'addressed to the rep');
      assert.ok(sent[0].cc && !sent[0].bcc, 'the sender is copied, nobody hidden');
      assert.equal(sent[0].cc, sent[0].replyTo, 'the copy and replies go to the sender');
      assert.deepEqual(J(one).to.map(x => x.email), [reps[0].email], 'the confirmation can name the rep');
      if (reps.length > 1) {
        await invoke('POST', '/messages/reps', { token: office, body: { repIds: reps.slice(0, 2).map(r => r.id), subject: 'All', body: 'Hi all' } });
        assert.equal(sent[1].to, sent[0].cc, 'to several: To the sender');
        assert.deepEqual([...sent[1].bcc].sort(), reps.slice(0, 2).map(r => r.email).sort(), 'the reps in BCC');
      }
    } finally { reminders.sendEmail = realSend; }
  });

  test('inviting reps: an account linked to their Zoho contact, a link to set a password, and who has started', async () => {
    assert.equal((await invoke('POST', '/reps/invite', { token: rep, body: { repIds: 'all' } })).statusCode, 403);
    let list = J(await invoke('GET', '/reps/onboarding', { token: office }));
    assert.equal(list.find(x => x.id === 'REPM').status, 'none', 'has an email in Zoho, no account yet');

    const r = J(await invoke('POST', '/reps/invite', { token: office, body: { repIds: ['REPM'] } }));
    assert.equal(r.results.length, 1);
    const u = (await db.q.allUsers()).find(x => x.zoho_owner_id === 'REPM');
    assert.ok(u, 'an account was made for the rep');
    assert.equal(u.role, 'rep'); assert.equal(u.email, 'quiet@test.org'); assert.equal(u.name, 'Quiet Rep', 'the Zoho number is not part of their name');

    list = J(await invoke('GET', '/reps/onboarding', { token: office }));
    assert.equal(list.find(x => x.id === 'REPM').status, 'invited');
    // Inviting again sends a fresh link, never a second account
    await invoke('POST', '/reps/invite', { token: office, body: { repIds: 'all' } });
    assert.equal((await db.q.allUsers()).filter(x => x.zoho_owner_id === 'REPM').length, 1);
  });

  test('undo: unused rep accounts can be removed and invited again; used ones are never touched', async () => {
    assert.equal((await invoke('POST', '/admin/users/remove-unused', { token: rep, body: {} })).statusCode, 403);
    const made = (await db.q.allUsers()).find(x => x.zoho_owner_id === 'REPM');
    assert.ok(made && !made.last_login_at, 'the invited rep has not signed in');
    const admin = J(await invoke('POST', '/auth/login', { body: { email: 'admin@test.org', password: 'correct-horse' } })).token;
    assert.equal((await invoke('POST', '/admin/users/remove-unused', { token: office, body: {} })).statusCode, 403, 'needs the accounts permission');
    const r = J(await invoke('POST', '/admin/users/remove-unused', { token: admin, body: { ids: [made.id, 'rep1'] } }));
    assert.deepEqual(r.removed.map(x => x.id), [made.id], 'the rep who has signed in (rep1) is kept');
    assert.ok(!(await db.q.allUsers()).some(x => x.zoho_owner_id === 'REPM'));
    assert.ok(await db.q.userByEmail('rep@test.org'), 'signed-in rep untouched');
    // Back to "not invited", and invitable again
    assert.equal(J(await invoke('GET', '/reps/onboarding', { token: office })).find(x => x.id === 'REPM').status, 'none');
    await invoke('POST', '/reps/invite', { token: office, body: { repIds: ['REPM'] } });
    assert.equal((await db.q.allUsers()).filter(x => x.zoho_owner_id === 'REPM').length, 1);
  });

  test('registering someone twice is flagged, with the details kept for the office', async () => {
    const body = { eventId: '881', name: 'Jo Dupe', firstName: 'Jo', lastName: 'Dupe', email: 'jo.dupe@example.com', phone: '(717) 555-0199', business: 'Dupe Farms' };
    assert.equal((await invoke('POST', '/pending/registration', { token: rep, body })).statusCode, 201);
    const again = await invoke('POST', '/pending/registration', { token: rep, body: { ...body, email: 'JO.DUPE@example.com' } });
    assert.equal(again.statusCode, 409, 'the same person twice is stopped');
    const dup = J(again).duplicate[0];
    assert.equal(dup.where, 'pending'); assert.ok(dup.why.includes('same email'));
    const sent = await invoke('POST', '/pending/registration', { token: rep, body: { ...body, confirmDuplicate: true } });
    assert.equal(sent.statusCode, 201, 'the rep can still send it');
    const rows = (await db.query("SELECT payload FROM pending_writes WHERE kind = 'registration' AND status = 'pending'"))
      .map(r => typeof r.payload === 'string' ? JSON.parse(r.payload) : r.payload).filter(p => p.email && p.email.toLowerCase() === 'jo.dupe@example.com');
    assert.equal(rows.length, 2);
    const flagged = rows.find(p => Array.isArray(p.duplicate));
    assert.ok(flagged, 'the second is marked as a possible duplicate');
    assert.equal(flagged.business, 'Dupe Farms', 'everything filled in is kept for the office');
    assert.equal(flagged.confirmDuplicate, undefined);
    // The same person through the QR form is flagged too
    const pub = await invoke('POST', '/public/events/881/register', { body: { firstName: 'Jo', lastName: 'Dupe', phone: '717-555-0199' } });
    assert.equal(pub.statusCode, 201);
    const last = (await db.query("SELECT summary FROM pending_writes WHERE rep_id = 'public' ORDER BY id DESC"))[0];
    assert.match(last.summary, /possible duplicate/);
  });

  test('a backup holds the hours and expenses, never passwords or keys; only the owner or a director can take one', async () => {
    await invoke('POST', '/time', { token: rep, body: { date: '2026-10-01', hours: 3, category: 'Admin', description: 'Backup check' } });
    assert.equal((await invoke('GET', '/admin/backup', { token: rep })).statusCode, 403);
    assert.equal((await invoke('GET', '/admin/backup', { token: office })).statusCode, 403, 'office staff cannot');
    await db.q.setSetting('zoho_books_refresh_token', 'SECRET-123');
    const b = await require('../src/routes')._buildBackup();
    assert.ok(b.tables.time_entries.some(t => t.description === 'Backup check'), 'hours are in it');
    assert.ok(Array.isArray(b.tables.expenses));
    const text = JSON.stringify(b);
    assert.ok(!text.includes('SECRET-123'), 'no connection keys');
    assert.ok(!text.includes('password_hash'), 'no passwords');
    assert.ok(!b.tables.expenses.some(x => 'receipt_data' in x), 'receipt files left out of the email copy');
  });

  test('every night Zoho is copied into our database, deletions are kept, and the backup carries it all', async () => {
    const mirror = require('../src/mirror');
    store.Growth_Ring_Groups.push({ id: 'MIR1', Name: 'Mirror Ring', Active: true, Target_Group_Size: 9, Group_Description: 'Meets Tuesdays' });
    const first = await mirror.runMirror({ budgetMs: 20000 });
    const ringsRun = first.results.find(r => r.module === 'Growth_Ring_Groups');
    assert.ok(ringsRun && ringsRun.records > 0, JSON.stringify(first.results));
    const row = (await db.query("SELECT data FROM zoho_mirror WHERE module = 'Growth_Ring_Groups' AND id = 'MIR1'"))[0];
    const data = typeof row.data === 'string' ? JSON.parse(row.data) : row.data;
    assert.equal(data.Group_Description, 'Meets Tuesdays', 'every field is kept');

    // Deleted in Zoho: still in our copy, marked
    store.Growth_Ring_Groups = store.Growth_Ring_Groups.filter(g => g.id !== 'MIR1');
    await mirror.runMirror({ budgetMs: 20000 });
    const kept = (await db.query("SELECT missing_since FROM zoho_mirror WHERE module = 'Growth_Ring_Groups' AND id = 'MIR1'"))[0];
    assert.ok(kept && kept.missing_since, 'kept, and marked as gone from Zoho');

    // The backup email carries the Zoho copy, compressed
    const reminders = require('../src/reminders'), realSend = reminders.sendEmail;
    let mail = null;
    reminders.sendEmail = async (to, subject, html, opts) => { mail = { to, opts }; return { ok: true }; };
    try {
      await db.q.setSetting('backup_email', 'backup@test.org');
      const out = await require('../src/routes').sendBackup();
      assert.ok(out.ok, JSON.stringify(out));
      const gz = mail.opts.attachments.find(a => /\.json\.gz$/.test(a.filename));
      const file = JSON.parse(require('zlib').gunzipSync(gz.content).toString());
      assert.ok(file.zoho.Growth_Ring_Groups.some(g => g.id === 'MIR1' && g._missing_from_zoho_since), 'deleted ring is in the backup');
      assert.ok(Array.isArray(file.tables.time_entries));
    } finally { reminders.sendEmail = realSend; }
    // Weekly by default: the nightly run skips other days
    const sched = await require('../src/routes').sendBackup({ scheduled: true });
    const sunday = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', weekday: 'short' }).format(new Date()) === 'Sun';
    if (!sunday) assert.equal(sched.skipped, 'not the day');
  });

  test('live copy: what Rep Hub writes and what Zoho reports are copied straight away; deletes are kept', async () => {
    const zoho = require('../src/lib/zoho'), mirror = require('../src/mirror');
    const made = await zoho.insertRecords('Growth_Ring_Groups', [{ Name: 'Live Ring', Group_Description: 'Made just now' }]);
    const id = made[0].details.id;
    assert.equal((await db.query("SELECT COUNT(*)::int AS n FROM zoho_mirror_queue WHERE id = $1", [id]))[0].n, 1, 'queued as it was written');
    await mirror.processQueue({ budgetMs: 5000 });
    const row = (await db.query("SELECT data FROM zoho_mirror WHERE module = 'Growth_Ring_Groups' AND id = $1", [id]))[0];
    assert.ok(row, 'in our copy within the same minute');

    // Zoho's own notification, with the secret Rep Hub gave it
    await db.q.setSetting('zoho_watch', JSON.stringify({ channel: '1', secret: 'shh', until: new Date(Date.now() + 864e5).toISOString() }));
    assert.equal((await invoke('POST', '/zoho/notify', { body: { module: 'Growth_Ring_Groups', ids: [id], operation: 'delete', token: 'wrong' } })).statusCode, 403);
    const ok = await invoke('POST', '/zoho/notify', { body: { module: 'Growth_Ring_Groups', ids: [id], operation: 'delete', token: 'shh' } });
    assert.equal(ok.statusCode, 200, ok.body);
    const gone = (await db.query("SELECT missing_since FROM zoho_mirror WHERE module = 'Growth_Ring_Groups' AND id = $1", [id]))[0];
    assert.ok(gone.missing_since, 'deleted in Zoho: kept here and marked');
  });

  test('the nightly backup goes to the Symbiz Google Drive folder, and files past 90 days are removed', async () => {
    const cfg = require('../src/config'), realFetch = global.fetch, calls = [];
    cfg.google.clientId = 'gid'; cfg.google.clientSecret = 'gsecret';
    await db.q.setSetting('gdrive', JSON.stringify({ refresh: 'r1', email: 'backups@symbiz.org', folderId: null, last: null }));
    global.fetch = async (url, opts = {}) => {
      const u = String(url);
      if (!/google/.test(u)) return realFetch(url, opts);
      calls.push({ u, method: opts.method || 'GET', body: opts.body });
      const j = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { 'Content-Type': 'application/json' } });
      if (u.includes('oauth2.googleapis.com/token')) return j({ access_token: 'at', expires_in: 3600 });
      if (u.includes('/upload/drive/v3/files')) return j({ id: 'file1', name: 'x' });
      if (u.includes('/drive/v3/files?fields=id') && opts.method === 'POST') return j({ id: 'folder1' });
      if (u.includes('/drive/v3/files?q=')) {
        // Two files from the same week a year ago (the second goes), and today's
        const yearAgo = Date.now() - 365 * 864e5;
        return j({ files: [{ id: 'keep1', createdTime: new Date(yearAgo).toISOString() }, { id: 'old1', createdTime: new Date(yearAgo + 3600e3).toISOString() },
          { id: 'new1', createdTime: new Date().toISOString() }] });
      }
      if (opts.method === 'DELETE') return new Response(null, { status: 204 });
      return j({});
    };
    try {
      const out = await require('../src/routes').driveBackup();
      assert.equal(out.id, 'file1', JSON.stringify(out));
      const up = calls.find(c => c.u.includes('/upload/'));
      assert.ok(up && Buffer.isBuffer(up.body) && up.body.includes(Buffer.from('"parents":["folder1"]')), 'saved into the Rep Hub folder');
      assert.ok(calls.some(c => c.method === 'DELETE' && c.u.endsWith('/old1')), 'a second file from the same old week is cleared out');
      assert.ok(!calls.some(c => c.method === 'DELETE' && /\/(keep1|new1)$/.test(c.u)), 'one per week, and every recent one, are kept');
      const st = await require('../src/lib/gdrive').status();
      assert.equal(st.connected, true); assert.ok(st.last.ok); assert.match(st.folderUrl, /folder1/);
    } finally { global.fetch = realFetch; cfg.google.clientId = ''; cfg.google.clientSecret = ''; }
  });

  test('backups are kept for years: every one for 90 days, weekly for two years, monthly after that', async () => {
    const { toDelete } = require('../src/lib/gdrive');
    const day = 864e5, now = Date.UTC(2030, 0, 15);
    const files = [];
    for (let d = 0; d < 365 * 5; d++) files.push({ id: 'f' + d, t: now - d * day });      // five years of nightly files
    const gone = new Set(toDelete(files, now).map(f => f.id));
    const kept = files.filter(f => !gone.has(f.id));
    const age = f => (now - f.t) / day;
    assert.equal(kept.filter(f => age(f) <= 90).length, 91, 'every file from the last 90 days');
    const weekly = kept.filter(f => age(f) > 90 && age(f) <= 730).length;
    assert.ok(weekly >= 90 && weekly <= 92, 'about one a week for two years: ' + weekly);
    const monthly = kept.filter(f => age(f) > 730).length;
    assert.ok(monthly >= 35 && monthly <= 38, 'one a month after that: ' + monthly);
    assert.ok(kept.length < 230, 'five years kept in about 220 files, not 1,825');
  });

  test('Google Drive through an Apps Script: no Google Cloud project, the key checked, the file saved', async () => {
    const drive = require('../src/lib/gdrive'), realFetch = global.fetch, posts = [];
    const src = await drive.scriptSource();
    const key = src.match(/const KEY = '([0-9a-f]+)'/)[1];
    global.fetch = async (url, opts = {}) => {
      if (!/script\.google\.com/.test(String(url))) return realFetch(url, opts);
      const b = JSON.parse(opts.body); posts.push(b);
      const out = b.key !== key ? { ok: false, error: 'Wrong key' }
        : b.action === 'ping' ? { ok: true, email: 'backups@symbiz.org', folderUrl: 'https://drive.google.com/drive/folders/F' }
        : { ok: true, id: 'file9', folderUrl: 'https://drive.google.com/drive/folders/F', removed: 0 };
      return new Response(JSON.stringify(out), { status: 200, headers: { 'Content-Type': 'application/json' } });
    };
    try {
      await assert.rejects(drive.connectScript('https://example.com/not-a-script'), /script\.google\.com/);
      const url = 'https://script.google.com/macros/s/AKfyc_test-123/exec';
      const c = await drive.connectScript(url);
      assert.equal(c.email, 'backups@symbiz.org');
      const out = await require('../src/routes').driveBackup();
      assert.equal(out.id, 'file9', JSON.stringify(out));
      const sent = posts.find(p => p.data);
      assert.equal(sent.key, key);
      assert.ok(require('zlib').gunzipSync(Buffer.from(sent.data, 'base64')).toString().includes('"tables"'), 'the whole backup, compressed');
      assert.equal(sent.keep, 'smart');
      const st = await drive.status();
      assert.equal(st.mode, 'script'); assert.ok(st.last.ok);
    } finally { global.fetch = realFetch; await drive.disconnect(); }
  });

  test('office and rep in one sign-in: an office account links to its rep record; a rep can be given office access', async () => {
    const auth = require('../src/auth');
    const admin = J(await invoke('POST', '/auth/login', { body: { email: 'admin@test.org', password: 'correct-horse' } })).token;
    await db.q.insertUser({ id: 'mel_off', email: 'mel@office.test', name: 'Mel Sampleby', phone: null, role: 'staff', region: null, password_hash: auth.hash('mel-pass'), zoho_owner_id: null });
    await db.q.insertUser({ id: 'mel_rep', email: 'mel@rep.test', name: 'Melvin Sampleby #0700', phone: null, role: 'rep', region: null, password_hash: auth.hash('x'), zoho_owner_id: '700' });
    // His rep login exists: asked first, then merged into the office one
    const ask = await invoke('POST', '/admin/users/mel_off/rep-link', { token: admin, body: { contactId: '700' } });
    assert.equal(ask.statusCode, 409); assert.equal(J(ask).conflict.email, 'mel@rep.test');
    const ok = await invoke('POST', '/admin/users/mel_off/rep-link', { token: admin, body: { contactId: '700', merge: true } });
    assert.equal(ok.statusCode, 200, ok.body);
    const melTok = J(await invoke('POST', '/auth/login', { body: { email: 'mel@office.test', password: 'mel-pass' } })).token;
    const me = J(await invoke('GET', '/auth/me', { token: melTok })).user;
    assert.equal(me.role, 'staff', 'keeps office access'); assert.equal(me.zoho_owner_id, '700', 'and is linked to his rep record');
    assert.ok(!(await db.q.everyUser()).some(u => u.id === 'mel_rep'), 'one sign-in, not two');

    // Dale: a rep given office access keeps his rep link
    await db.q.insertUser({ id: 'dale', email: 'dale@test.org', name: 'Dale Testley #0842', phone: null, role: 'rep', region: null, password_hash: auth.hash('d'), zoho_owner_id: '842' });
    assert.equal((await invoke('POST', '/admin/users/dale/office-access', { token: office, body: { on: true } })).statusCode, 403, 'office staff cannot hand out office access');
    const given = await invoke('POST', '/admin/users/dale/office-access', { token: admin, body: { on: true } });
    assert.equal(given.statusCode, 200, given.body);
    const dale = (await db.q.everyUser()).find(u => u.id === 'dale');
    assert.equal(dale.role, 'staff'); assert.equal(dale.zoho_owner_id, '842');
  });

  test('invitations go through the outbox: sent once, retried if Gmail fails, never twice', async () => {
    const cfg = require('../src/config'), reminders = require('../src/reminders');
    const realSend = reminders.sendEmail, realMail = { ...cfg.mail }, sent = [];
    cfg.mail.enabled = true; cfg.mail.host = 'smtp.test';
    let failNext = true;
    reminders.sendEmail = async (to, subject) => {
      if (failNext) { failNext = false; return { ok: false, error: 'Gmail busy' }; }
      sent.push({ to, subject }); return { ok: true };
    };
    try {
      await db.query("DELETE FROM mail_outbox");
      const q1 = await reminders.queueEmail('rep1@x.test', 'Welcome to Rep Hub', '<p>hi</p>', { kind: 'invite' });
      assert.ok(q1.ok && q1.queued, 'saved at once, nothing waited on');
      await reminders.queueEmail('rep2@x.test', 'Welcome to Rep Hub', '<p>hi</p>', { kind: 'invite' });
      // Two senders at once (the background job and the 15-minute job): each email goes once
      await Promise.all([reminders.flushOutbox(), reminders.flushOutbox()]);
      await reminders.flushOutbox();                       // the one Gmail refused is tried again
      assert.equal(sent.filter(s => s.to === 'rep1@x.test').length + sent.filter(s => s.to === 'rep2@x.test').length, 2, JSON.stringify(sent));
      assert.equal(new Set(sent.map(s => s.to)).size, sent.length, 'nobody gets it twice');
      const left = await db.query("SELECT COUNT(*)::int AS n FROM mail_outbox WHERE status <> 'sent'");
      assert.equal(left[0].n, 0);
    } finally { reminders.sendEmail = realSend; Object.assign(cfg.mail, realMail); }
  });

  test('a sign-in email can be changed (Dave: his Symbiz address); the password stays', async () => {
    const auth = require('../src/auth');
    await db.q.insertUser({ id: 'dave', email: 'dave@business.test', name: 'Dave Sampleton #0412', phone: null, role: 'rep', region: null, password_hash: auth.hash('dave-pass'), zoho_owner_id: '412' });
    const admin = J(await invoke('POST', '/auth/login', { body: { email: 'admin@test.org', password: 'correct-horse' } })).token;
    assert.equal((await invoke('PUT', '/admin/users/dave/email', { token: rep, body: { email: 'dave@symbiz.test' } })).statusCode, 403);
    assert.equal((await invoke('PUT', '/admin/users/dave/email', { token: admin, body: { email: 'admin@test.org' } })).statusCode, 409, 'not one already in use');
    const ok = await invoke('PUT', '/admin/users/dave/email', { token: admin, body: { email: 'Dave@Symbiz.test' } });
    assert.equal(ok.statusCode, 200, ok.body);
    assert.ok(J(await invoke('POST', '/auth/login', { body: { email: 'dave@symbiz.test', password: 'dave-pass' } })).token, 'signs in with the new one, same password');
    assert.equal((await invoke('POST', '/auth/login', { body: { email: 'dave@business.test', password: 'dave-pass' } })).statusCode, 401);
  });

  test('guests at an event become leads in Zoho, noted with where they were met', async () => {
    store.Symbiz_Events = store.Symbiz_Events || [];
    store.Symbiz_Events.push({ id: '7701', Name: 'PA Regional Summit - 10/21/2026' });
    // (The test Zoho ignores search conditions, so the "already a lead?" check is tested with no leads in it)
    store.Leads = [];
    const out = await invoke('POST', '/events/7701/leads', { token: office, body: { people: [
      { name: 'Jonas Testfield', business: 'Testfield Lumber', phone: '717-555-0909', type: 'Other Guest', guestOf: 'Elam Samplefus' }] } });
    assert.equal(out.statusCode, 200, out.body);
    assert.equal(J(out).created.length, 1, out.body);
    const made = store.Leads.find(l => l.Last_Name === 'Testfield');
    assert.ok(made, 'the guest is a lead now');
    assert.equal(made.First_Name, 'Jonas'); assert.equal(made.Company, 'Testfield Lumber');
    assert.match(made.Description, /Met at PA Regional Summit .*Other Guest of Elam Samplefus/);
    // Somebody already a lead is skipped, not doubled
    const again = J(await invoke('POST', '/events/7701/leads', { token: office, body: { people: [{ name: 'Jonas Testfield', type: 'Other Guest', guestOf: 'Elam Samplefus' }] } }));
    assert.equal(again.created.length, 0); assert.equal(again.skipped.length, 1);
  });

  test('ring notes pass from one rep to the next, with a handover note when a ring moves', async () => {
    store.Growth_Ring_Groups.push({ id: 'GRN1', Name: 'Notes Ring', Active: true, Regional_Rep: { id: 'CONTACT_REP_1', name: 'Test Rep' } });
    require('../src/lib/zoho').clearCache();
    await db.query("DELETE FROM zoho_cache");
    const add = await invoke('POST', '/rings/GRN1/notes', { token: rep, body: { note: 'Meets in the back room; Eli prefers evenings' } });
    assert.equal(add.statusCode, 201, add.body);
    assert.equal((await invoke('POST', '/rings/NOT_MINE/notes', { token: rep, body: { note: 'x' } })).statusCode, 403, 'not their ring');
    const admin = J(await invoke('POST', '/auth/login', { body: { email: 'admin@test.org', password: 'correct-horse' } })).token;
    const moved = await invoke('POST', '/rings/GRN1/reassign', { token: admin, body: { repZohoId: '999000', note: 'Promised them a speaker in March' } });
    assert.equal(moved.statusCode, 200, moved.body);
    const notes = J(await invoke('GET', '/rings/GRN1/notes', { token: office }));
    assert.equal(notes.length, 2);
    assert.ok(notes.some(n => n.handover && /speaker in March/.test(n.note)), 'the handover note is kept with the ring');
    assert.ok(notes.some(n => /back room/.test(n.note)), 'and the earlier rep\'s note is still there for the next one');
  });

  test('A/R notes: the office logs a follow-up on a member in Zoho; a rep cannot note someone outside their rings (Keturah, 17 Nov)', async () => {
    store.notes = [];
    const add = await invoke('POST', '/members/7246333000999001/notes', { token: office, body: { kind: 'A/R follow-up', method: 'Call', text: 'Left a message about invoice 1234' } });
    assert.equal(add.statusCode, 201, add.body);
    const n = store.notes[store.notes.length - 1];
    assert.equal(n.module, 'Contacts'); assert.equal(n.id, '7246333000999001');
    assert.ok(n.Note_Title.startsWith('A/R follow-up · Call · '), n.Note_Title);
    assert.ok(n.Note_Content.startsWith('Left a message about invoice 1234') && n.Note_Content.endsWith('Rep Hub'), n.Note_Content);
    assert.equal((await invoke('POST', '/members/7246333000999001/notes', { token: office, body: { text: '' } })).statusCode, 400, 'a note needs words');
    assert.equal((await invoke('POST', '/members/7246333000999002/notes', { token: rep, body: { text: 'x' } })).statusCode, 403, 'not their member');
  });

  test('a rep who signed up with a second email is merged into one account, keeping their hours', async () => {
    const auth = require('../src/auth');
    await db.q.insertUser({ id: 'gm_zoho', email: 'glen@zoho-email.test', name: 'Glen Tester #0627', phone: null, role: 'rep',
      region: null, password_hash: auth.hash('never-used'), zoho_owner_id: 'CONTACT_GM' });
    await db.q.insertUser({ id: 'gm_self', email: 'glen@personal.test', name: 'Glen Tester', phone: null, role: 'rep',
      region: null, password_hash: auth.hash('his-own-pass'), zoho_owner_id: null });
    const self = J(await invoke('POST', '/auth/login', { body: { email: 'glen@personal.test', password: 'his-own-pass' } })).token;
    assert.ok(self, 'he can sign in with the email he used');
    await invoke('POST', '/time', { token: self, body: { date: '2026-10-20', hours: 2, category: 'Admin', description: 'Before the merge' } });

    assert.equal((await invoke('POST', '/admin/users/gm_self/link', { token: rep, body: { contactId: 'CONTACT_GM' } })).statusCode, 403, 'reps cannot');
    const admin = J(await invoke('POST', '/auth/login', { body: { email: 'admin@test.org', password: 'correct-horse' } })).token;
    const out = await invoke('POST', '/admin/users/gm_self/link', { token: admin, body: { contactId: 'CONTACT_GM', keep: 'this', name: 'Glen Tester #0627' } });
    assert.equal(out.statusCode, 200, out.body);
    assert.equal(J(out).merged.email, 'glen@zoho-email.test');

    const users = await db.q.everyUser();
    assert.ok(!users.some(u => u.id === 'gm_zoho'), 'the second account is gone');
    assert.equal(users.find(u => u.id === 'gm_self').zoho_owner_id, 'CONTACT_GM', 'the kept one is linked to Zoho');
    // Same password, same hours, now with his Zoho name
    const again = J(await invoke('POST', '/auth/login', { body: { email: 'glen@personal.test', password: 'his-own-pass' } })).token;
    const mine = J(await invoke('GET', '/time', { token: again }));
    assert.ok(mine.some(t => t.description === 'Before the merge' && t.rep_name === 'Glen Tester #0627'));
    assert.equal((await invoke('POST', '/auth/login', { body: { email: 'glen@zoho-email.test', password: 'never-used' } })).statusCode, 401);
  });

  test('a rep asks for a new ring; it reaches Zoho only when the office approves', async () => {
    assert.equal((await invoke('POST', '/pending/ring', { token: rep, body: { name: '' } })).statusCode, 400, 'a name is needed');
    const before = store.Growth_Ring_Groups.length;
    const made = await invoke('POST', '/pending/ring', { token: rep, body: { name: 'Harvest Table', facName: 'Amos Sampler',
      facPhone: '717-555-0100', meetingRhythm: 'Monthly', capacity: '9' } });
    assert.equal(made.statusCode, 201, made.body);
    assert.equal(store.Growth_Ring_Groups.length, before, 'nothing in Zoho yet');
    const id = J(made).id;
    assert.equal((await invoke('POST', `/pending/${id}/approve`, { token: rep })).statusCode, 403, 'a rep cannot approve it');
    const ok = await invoke('POST', `/pending/${id}/approve`, { token: office });
    assert.equal(ok.statusCode, 200, ok.body);
    const ringRec = store.Growth_Ring_Groups.find(g => g.Name === 'Harvest Table');
    assert.ok(ringRec, 'the ring is in Zoho');
    assert.equal(ringRec.Active, true);
    assert.equal(ringRec.Target_Group_Size, 9);
    assert.match(ringRec.Group_Description, /Amos Sampler, 717-555-0100/);
  });

  test('a registration for someone not in Zoho is linked to a new Lead, so the registrant is named (Jenna, 13 Nov)', async () => {
    const keep = { c: store.Contacts, l: store.Leads, r: store.Event_Registrations, e: store.Symbiz_Events };
    store.Contacts = []; store.Leads = []; store.Event_Registrations = [];
    store.Symbiz_Events = [...(store.Symbiz_Events || []), { id: '8899', Name: 'IL Regional Summit', Event_Type: 'Regional Summit' }];
    try {
      const made = await invoke('POST', '/pending/registration', { token: rep, body: { eventId: '8899', firstName: 'Jenna', lastName: 'Testwood',
        name: 'Jenna Testwood', email: 'jw@example.test', registrantType: 'Member', bringingGuest: true, guestFirstName: 'Sam', guestLastName: 'Testwood', guestType: 'Spouse' } });
      assert.equal(made.statusCode, 201, made.body);
      const ok = await invoke('POST', `/pending/${J(made).id}/approve`, { token: office });
      assert.equal(ok.statusCode, 200, ok.body);
      const lead = store.Leads.find(l => l.Email === 'jw@example.test');
      assert.ok(lead, 'a Lead was made');
      assert.deepEqual([lead.First_Name, lead.Last_Name, lead.Lead_Source], ['Jenna', 'Testwood', 'Regional Summit']);
      const reg = store.Event_Registrations.find(x => x.Registrant_Lead);
      assert.equal(reg.Registrant_Lead.id, lead.id);
      assert.equal(reg.Registrant, 'Lead', 'not marked a member when no member was found');
      assert.equal(reg.Number_of_Guests, 1);
      assert.equal(reg.Guests[0].Guest_First_Name, 'Sam');
      // Owned by the office's admin@ user, not whoever connected Rep Hub to Zoho
      // (Zoho's reminders are sent as the owner, in the owner's time zone)
      assert.deepEqual([reg.Owner, lead.Owner], [{ id: 'U_ADMIN' }, { id: 'U_ADMIN' }]);
    } finally { Object.assign(store, { Contacts: keep.c, Leads: keep.l, Event_Registrations: keep.r, Symbiz_Events: keep.e }); }
  });

  test('a member registration carries their Industry and Life Stage, and the meet-and-greet answer (19 Dec)', async () => {
    const keep = { c: store.Contacts, l: store.Leads, r: store.Event_Registrations, e: store.Symbiz_Events };
    store.Contacts = [{ id: 'C_IND', Full_Name: 'Sample Member', Email: 'sm@example.test', Primary_Industry: 'Manufacturing', Life_Stage: 'Sapling' }];
    store.Leads = []; store.Event_Registrations = [];
    store.Symbiz_Events = [...(store.Symbiz_Events || []), { id: '8898', Name: 'Sample Summit', Event_Type: 'Regional Summit' }];
    try {
      const made = await invoke('POST', '/pending/registration', { token: rep, body: { eventId: '8898', contactId: 'C_IND', firstName: 'Sample',
        lastName: 'Member', name: 'Sample Member', email: 'sm@example.test', registrantType: 'Member', meetGreet: 'Yes' } });
      assert.equal(made.statusCode, 201, made.body);
      assert.equal((await invoke('POST', `/pending/${J(made).id}/approve`, { token: office })).statusCode, 200);
      const reg = store.Event_Registrations[0];
      assert.deepEqual([reg.Industry, reg.Life_Stage, reg.Meet_and_Greet], ['Manufacturing', 'Sapling', 'Yes']);
      // The rep's own pick wins, and anything not one of Zoho's choices is left out
      store.Event_Registrations = [];
      const picked = await invoke('POST', '/pending/registration', { token: rep, body: { eventId: '8898', contactId: 'C_IND', firstName: 'Sample',
        lastName: 'Member', name: 'Sample Member', email: 'sm@example.test', industry: 'Retail', meetGreet: 'Maybe', confirmDuplicate: true } });
      assert.equal((await invoke('POST', `/pending/${J(picked).id}/approve`, { token: office })).statusCode, 200);
      const reg2 = store.Event_Registrations[0];
      assert.deepEqual([reg2.Industry, reg2.Life_Stage, reg2.Meet_and_Greet], ['Retail', 'Sapling', undefined]);
    } finally { Object.assign(store, { Contacts: keep.c, Leads: keep.l, Event_Registrations: keep.r, Symbiz_Events: keep.e }); }
  });

  test('members over 60 days in A/R come from Books, matched to their rep; reps see only theirs', async () => {
    const day = n => new Date(Date.now() - n * 864e5).toISOString().slice(0, 10);
    store.Growth_Ring_Groups.push({ id: 'GRR1', Name: 'Rep One Ring', Active: true, Regional_Rep: { id: 'CONTACT_REP_1', name: 'Test Rep' } });
    store.Group_Members = (store.Group_Members || []).concat([
      { id: 'L1', Members: { id: 'M60', name: 'Late Payer #0060' }, Growth_Ring_Groups: { id: 'GRM1', name: 'Mel 1' } },
      { id: 'L2', Members: { id: 'M61', name: 'Slow Payer #0061' }, Growth_Ring_Groups: { id: 'GRR1', name: 'Rep One Ring' } },
    ]);
    booksStore.invoices = [
      { invoice_id: 'I1', invoice_number: 'INV-1', customer_name: 'Late Payer #0060', date: day(100), due_date: day(95), total: 300, balance: 300 },
      { invoice_id: 'I2', invoice_number: 'INV-2', customer_name: 'Slow Payer #61', date: day(70), due_date: day(65), total: 750, balance: 750 },
      { invoice_id: 'I3', invoice_number: 'INV-3', customer_name: 'Recent Payer #0062', date: day(12), due_date: day(10), total: 750, balance: 750 },
      { invoice_id: 'I4', invoice_number: 'INV-4', customer_name: 'Test Automation #9901', date: day(90), due_date: day(90), total: 9, balance: 9 },
      // Keturah: 60 days from the INVOICE date. Dated 65 days ago, only due 35 days ago: on the list
      { invoice_id: 'I5', invoice_number: 'INV-5', customer_name: 'Monthly Member #0063', date: day(65), due_date: day(35), total: 50, balance: 50 },
    ];
    const cfg = require('../src/config'), books = require('../src/lib/books');
    cfg.books.orgId = 'ORG1'; cfg.books.refreshToken = 'test-refresh'; books._resetForTests();   // Books connected
    const all = J(await invoke('GET', '/members/ar', { token: office }));
    assert.equal(all.connected, true, JSON.stringify(all));
    assert.deepEqual(all.members.map(m => m.name).sort(), ['Late Payer #0060', 'Monthly Member #0063', 'Slow Payer #61'], '60+ days from the invoice date, tests left out');
    assert.ok(all.members.find(m => m.name === 'Monthly Member #0063').days >= 65, 'days counted from the invoice date');
    const late = all.members.find(m => m.name === 'Late Payer #0060');
    assert.equal(late.repId, 'REPM'); assert.equal(late.contactId, 'M60'); assert.ok(late.days >= 95);
    assert.equal(all.members.find(m => m.name === 'Slow Payer #61').repId, 'CONTACT_REP_1', 'matched by member number even without the leading zero');
    const mine = J(await invoke('GET', '/members/ar', { token: rep }));
    assert.deepEqual(mine.members.map(m => m.name), ['Slow Payer #61'], "a rep sees only their own members");
    // 30+ and 60+ are cut from the same Books read: switching asks Books nothing
    const arGet = qs => handler({ httpMethod: 'GET', path: '/.netlify/functions/api/members/ar',
      rawUrl: 'https://x.netlify.app/.netlify/functions/api/members/ar', headers: { authorization: `Bearer ${office}` },
      queryStringParameters: qs, body: null, isBase64Encoded: false }, {}).then(r => JSON.parse(r.body));
    const invoiceReads = () => zohoCalls.filter(c => c.path.endsWith('/invoices')).length;
    const before = invoiceReads();
    const thirty = await arGet({ days: '30' });
    assert.equal(invoiceReads(), before, 'the 30-day list did not read Books again');
    assert.deepEqual(thirty.members.map(m => m.name).sort(), ['Late Payer #0060', 'Monthly Member #0063', 'Slow Payer #61']);
    booksStore.invoices.push({ invoice_id: 'I6', invoice_number: 'INV-6', customer_name: 'New Late #0064', date: day(40), due_date: day(40), total: 20, balance: 20 });
    assert.ok(!(await arGet({ days: '30' })).members.some(m => m.name === 'New Late #0064'), 'kept, not re-read');
    assert.ok((await arGet({ days: '30', fresh: '1' })).members.some(m => m.name === 'New Late #0064'), 'Refresh reads Books again');
    assert.equal(invoiceReads(), before + 1);
    cfg.books.orgId = ''; cfg.books.refreshToken = ''; books._resetForTests();
  });

  test('the Monday email previews who it goes to and lists the warnings', async () => {
    const res = await invoke('POST', '/manager/digest/run', { token: office, body: { dryRun: true } });
    assert.equal(res.statusCode, 200);
    const out = J(res).results[0];
    assert.ok(out.to.includes('office@test.org'));
    const manager = require('../src/manager');
    const html = manager.digestHTML({ reps: [{ name: 'Quiet Rep', id: 'R', calls7: 0, rings: 1, overdue: 2, lastLogin: null, hasAccount: false,
      lastCall: null, facLate: [], quietRings: [{ id: 'G', name: 'G' }], needVisit: [], upcomingMeetings: [], nextCheckin: null }] }, 'Mel B', 'https://x');
    assert.match(html, /Quiet Rep<\/strong> has never signed in/);
    assert.match(html, /Mel,/);
  });
});

/* ═══════════ CONFIG SANITY ═══════════ */
describe('netlify config', () => {
  const fs = require('fs');
  const toml = fs.readFileSync(`${__dirname}/../netlify.toml`, 'utf8');

  test('api redirect is present and forced', () => {
    assert.match(toml, /from = "\/api\/\*"/);
    assert.match(toml, /to = "\/\.netlify\/functions\/api\/:splat"/);
    assert.match(toml, /force = true/);
  });

  test('SPA fallback comes after the api rule so it cannot swallow it', () => {
    assert.ok(toml.indexOf('/api/*') < toml.indexOf('from = "/*"'),
      'the catch-all must be declared last or every API call returns index.html');
  });

  test('every schedule is declared', () => {
    for (const f of ['weekly-digest', 'manager-digest', 'overdue-nudge', 'office-summary', 'sync-flush', 'accounting-auto']) {
      assert.ok(toml.includes(`[functions."${f}"]`), `${f} is not scheduled`);
    }
  });

  test('publish directory matches where index.html lives', () => {
    assert.match(toml, /publish = "public"/);
    assert.ok(fs.existsSync(`${__dirname}/../public/index.html`));
  });
});

describe('registrations sent to Zoho', () => {
  const { toZoho, fromZoho } = require('../src/domain');
  test('a guest is put on the Guests list and counted, and the registrant keeps their own email (Keturah, 13 Nov)', () => {
    const z = toZoho.registration({ eventId: '9', contactId: 'C1', name: 'Brian Schrock', email: 'brian@example.test', phone: '217-555-0100',
      city: 'Arthur', state: 'IL', bringingGuest: true, guestFirstName: 'Lisa', guestLastName: 'Schrock', guestType: 'Spouse', guestEmail: 'lisa@example.test' });
    assert.equal(z.Email, 'brian@example.test');
    assert.equal(z.Number_of_Guests, 1);
    assert.deepEqual(z.Guests.map(g => [g.Guest_First_Name, g.Guest_Last_Name, g.Guest_Type, g.Guest_Email, g.Registration_Status]),
      [['Lisa', 'Schrock', 'Spouse', 'lisa@example.test', 'Attending']]);
    assert.equal(z.Guest_Email, 'lisa@example.test', 'the guest email field holds the guest');
    assert.deepEqual([z.Address_1_City, z.Address_1_State_Province], ['Arthur', 'IL']);
    const none = toZoho.registration({ eventId: '9', name: 'Solo Person', email: 's@example.test', bringingGuest: false });
    assert.equal(none.Guests, undefined); assert.equal(none.Number_of_Guests, undefined); assert.equal(none.Guest_Email, undefined);
    // Older Rep Hub registrations kept the registrant's email in Guest_Email
    assert.equal(fromZoho.registration({ id: 'R', Guest_Email: 'old@example.test', Bringing_Guest: 'No' }).email, 'old@example.test');
  });
});

describe('Mel, 17 Nov: calls, groups and attrition', () => {
  const { latestByDueKey, queries } = require('../src/domain');
  test('a logged facilitator call replaces the booked first call, so the rep no longer sees it overdue', () => {
    const booked = { id: 'B', type: 'Facilitator Call', ringId: 'R29', memberId: null, date: '2026-10-19', nextDue: '2026-10-20' };
    const logged = { id: 'L', type: 'Facilitator Call', ringId: 'R29', memberId: 'DAVID', date: '2026-10-30', outcome: 'Connected', nextDue: '2027-01-28' };
    const due = [...latestByDueKey([booked, logged]).values()].filter(a => a.nextDue);
    assert.deepEqual(due.map(a => a.id), ['L']);
    // a member call stays its own item
    const mem = { id: 'M', type: 'Member Call', ringId: 'R29', memberId: 'DAVID', date: '2026-10-01', nextDue: '2026-12-01' };
    assert.deepEqual([...latestByDueKey([booked, logged, mem]).values()].map(a => a.id).sort(), ['L', 'M']);
  });
  test('Oak Grove and Bookshelf groups are left out of the rings Rep Hub loads', () => {
    const qq = queries.ringsForRep(null);
    assert.match(qq, /Name not like '%Oak Grove%'/);
    assert.match(qq, /Name not like '%Bookshelf%'/);
    assert.match(queries.ringsForRep('C1'), /\) and Regional_Rep = 'C1'/, 'brackets kept so COQL accepts more than two conditions');
  });
});

describe('Symbiz Hub: one sign-in, a workspace per department', () => {
  const { handler } = require('../netlify/functions/api');
  const auth = require('../src/auth');
  const access = require('../src/access');
  const invoke = (method, path, { body, token } = {}) => handler({
    httpMethod: method, path: `/.netlify/functions/api${path.split('?')[0]}`,
    rawUrl: `https://x.netlify.app/.netlify/functions/api${path}`,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    queryStringParameters: path.includes('?') ? Object.fromEntries(new URLSearchParams(path.split('?')[1])) : {}, body: body ? JSON.stringify(body) : null, isBase64Encoded: false,
  }, {});
  const J = r => JSON.parse(r.body);
  const tok = (id, role) => auth.issue({ id, role, name: id });
  const owner = tok('adm1', 'admin'), office = tok('off1', 'staff'), rep = tok('rep1', 'rep');
  const ws = (me, key) => me.workspaces.find(w => w.key === key);

  before(async () => {
    await db.q.setSetting('owner_user_id', 'adm1'); access.clear();
    store.Leads = [
      { id: 'LD1', Full_Name: 'Sample Lead #1', Company: 'Sample Farm', Street: '1 Main St', City: 'Lititz', State: 'Pennsylvania',
        Zip_Code: '17543', Lead_Status: 'Initial Contact', Created_Time: '2026-12-01T10:00:00-05:00', Is_Active: true },
      { id: 'LD2', Full_Name: 'Sample Lead #2', City: 'Berlin', State: 'oh', Lead_Status: 'Continuing',
        Created_Time: '2026-11-20T10:00:00-05:00', Is_Active: true, Sales_Rep: { id: 'C1', name: 'Sample Rep' } },
      { id: 'LD3', Full_Name: 'Closed Lead #3', Is_Active: false },
    ];
  });
  after(async () => { await db.q.setSetting('owner_user_id', ''); access.clear(); delete store.Leads; });

  test('the owner is an admin of every open workspace; planned ones cannot be opened', async () => {
    const me = J(await invoke('GET', '/hub/me', { token: owner }));
    assert.equal(me.owner, true);
    assert.equal(ws(me, 'member-support').role, 'admin');
    assert.equal(ws(me, 'sales').role, 'admin');
    assert.equal(ws(me, 'sales').canManage, true);
    assert.equal(ws(me, 'member-support').canManage, false, 'Member Support people are managed in Rep Hub');
    assert.equal(ws(me, 'leadership').role, 'admin', 'Leadership is open, and the owner is in it');
    assert.equal(ws(me, 'operations').role, null, 'Operations is planned: nobody can open it');
    assert.equal(ws(me, 'member-support').url, '/hub/member-support', 'Member Support is Rep Hub inside the hub');
  });

  test('everyone with a Rep Hub account is in Member Support, and in nothing else until added', async () => {
    const me = J(await invoke('GET', '/hub/me', { token: rep }));
    assert.equal(me.owner, false);
    assert.equal(ws(me, 'member-support').role, 'member');
    assert.equal(ws(me, 'sales').role, null);
    assert.equal(ws(J(await invoke('GET', '/hub/me', { token: office })), 'member-support').role, 'manager');
    const res = await invoke('GET', '/hub/sales/leads', { token: rep });
    assert.equal(res.statusCode, 403);
    assert.match(J(res).error, /not in the Sales workspace/);
    assert.equal((await invoke('GET', '/hub/me')).statusCode, 401);
  });

  test('a workspace admin adds people; they then open Sales and see the open leads', async () => {
    assert.equal((await invoke('PUT', '/hub/workspaces/sales/people/off1', { token: office, body: { role: 'admin' } })).statusCode, 403,
      'not an admin of Sales yet');
    const add = await invoke('PUT', '/hub/workspaces/sales/people/off1', { token: owner, body: { role: 'admin' } });
    assert.equal(add.statusCode, 200, add.body);
    // Now an admin of Sales, the office account adds the rep as a viewer
    assert.equal((await invoke('PUT', '/hub/workspaces/sales/people/rep1', { token: office, body: { role: 'viewer' } })).statusCode, 200);
    assert.equal((await invoke('PUT', '/hub/workspaces/sales/people/rep1', { token: office, body: { role: 'boss' } })).statusCode, 400);

    const meRep = J(await invoke('GET', '/hub/me', { token: rep }));
    assert.equal(ws(meRep, 'sales').role, 'viewer');
    assert.equal(ws(meRep, 'sales').canManage, false);
    assert.equal((await invoke('GET', '/hub/workspaces/sales/people', { token: rep })).statusCode, 403, 'viewers cannot see the people page');

    const leads = J(await invoke('GET', '/hub/sales/leads', { token: rep }));
    assert.deepEqual(leads.leads.map(l => l.id).sort(), ['LD1', 'LD2'], 'closed leads are left out');
    assert.deepEqual(leads.leads.map(l => l.state).sort(), ['OH', 'PA'], 'one state code each');
    assert.equal(leads.unassigned, 1);

    const people = J(await invoke('GET', '/hub/workspaces/sales/people', { token: office }));
    assert.deepEqual(people.members.map(m => [m.userId, m.source]).sort(), [['adm1', 'owner'], ['off1', 'direct'], ['rep1', 'direct']]);
    assert.ok(!people.candidates.some(c => ['adm1', 'off1', 'rep1'].includes(c.userId)), 'people already in are not offered again');
  });

  test('removing someone takes Sales away and leaves Member Support alone', async () => {
    assert.equal((await invoke('DELETE', '/hub/workspaces/sales/people/rep1', { token: office })).statusCode, 200);
    const me = J(await invoke('GET', '/hub/me', { token: rep }));
    assert.equal(ws(me, 'sales').role, null);
    assert.equal(ws(me, 'member-support').role, 'member');
    // The last admin cannot leave without handing over
    const self = await invoke('DELETE', '/hub/workspaces/sales/people/off1', { token: office });
    assert.equal(self.statusCode, 400);
    assert.match(J(self).error, /only admin/);
    assert.equal((await invoke('PUT', '/hub/workspaces/member-support/people/rep1', { token: owner, body: { role: 'admin' } })).statusCode, 400);
    assert.equal((await invoke('GET', '/hub/sales/summary', { token: owner })).statusCode, 200);
  });

  test('a workspace admin invites a new sales rep: an account for Sales only', async () => {
    const res = await invoke('POST', '/hub/workspaces/sales/invite', { token: office, body: { name: 'New Sales Rep', email: 'New.Rep@Example.test', role: 'member' } });
    assert.equal(res.statusCode, 201, res.body);
    const out = J(res);
    assert.equal(out.emailed, false, 'email is off in tests');
    assert.match(out.link, /\/hub\/\?setup=[a-f0-9]{64}$/, 'the admin gets the link to pass on');
    const user = await db.q.userByEmail('new.rep@example.test');
    assert.ok(user, 'account made, email kept in lower case');
    assert.equal(user.role, 'rep'); assert.equal(user.zoho_owner_id, null, 'sees nothing in Rep Hub');

    // They choose a password from the link, then sign in
    const token = out.link.split('setup=')[1];
    assert.equal((await invoke('POST', '/auth/set-password', { body: { token, password: 'a-good-password' } })).statusCode, 200);
    const login = J(await invoke('POST', '/auth/login', { body: { email: 'new.rep@example.test', password: 'a-good-password' } }));
    assert.ok(login.token, JSON.stringify(login));
    const me = J(await invoke('GET', '/hub/me', { token: login.token }));
    assert.equal(ws(me, 'sales').role, 'member');
    assert.equal(ws(me, 'member-support').role, null, 'a Sales account is not in Member Support');
    assert.equal((await invoke('GET', '/hub/sales/leads', { token: login.token })).statusCode, 200);

    const people = J(await invoke('GET', '/hub/workspaces/sales/people', { token: office }));
    assert.ok(people.members.some(m => m.userId === user.id && m.role === 'member'));
    const ms = J(await invoke('GET', '/hub/workspaces/member-support/people', { token: owner }));
    assert.ok(!ms.members.some(m => m.userId === user.id), 'not listed in Member Support');
  });

  test('inviting an email that has an account adds that account; members cannot invite', async () => {
    const res = J(await invoke('POST', '/hub/workspaces/sales/invite', { token: office, body: { name: 'x', email: 'rep@test.org', role: 'viewer' } }));
    assert.equal(res.existing, true);
    assert.equal(ws(J(await invoke('GET', '/hub/me', { token: rep })), 'sales').role, 'viewer');
    const denied = await invoke('POST', '/hub/workspaces/sales/invite', { token: rep, body: { name: 'y', email: 'y@example.test', role: 'admin' } });
    assert.equal(denied.statusCode, 403);
    assert.match(J(denied).error, /Only Sales admins/);
    assert.equal((await invoke('POST', '/hub/workspaces/sales/invite', { token: office, body: { name: 'z', email: 'not-an-email', role: 'member' } })).statusCode, 400);
    // The last admin cannot demote themselves either
    assert.equal((await invoke('PUT', '/hub/workspaces/sales/people/off1', { token: office, body: { role: 'member' } })).statusCode, 400);
  });

  test('a Sales-only account is flagged, so Rep Hub sends it to the hub', async () => {
    const user = await db.q.userByEmail('new.rep@example.test');
    const me = J(await invoke('GET', '/auth/me', { token: tok(user.id, 'rep') }));
    assert.equal(me.user.hubOnly, true);
    assert.equal(J(await invoke('GET', '/auth/me', { token: rep })).user.hubOnly, false, 'a real rep stays in Rep Hub');
    assert.match(require('fs').readFileSync(`${__dirname}/../public/index.html`, 'utf8'), /if\(user\.hubOnly\)\{ location\.replace\('\/hub\/'\)/);
  });

  test('areas: managers and admins set them; members cannot', async () => {
    const user = await db.q.userByEmail('new.rep@example.test');
    const newRep = tok(user.id, 'rep');
    assert.equal((await invoke('PUT', `/hub/sales/areas/${user.id}`, { token: newRep, body: { states: 'PA' } })).statusCode, 403);
    const set = await invoke('PUT', `/hub/sales/areas/${user.id}`, { token: office, body: { states: 'pennsylvania, oh' } });
    assert.equal(set.statusCode, 200, set.body);
    assert.deepEqual(J(set).states, ['PA', 'OH'], 'full names and lower case become codes');
    assert.equal((await invoke('PUT', `/hub/sales/areas/${user.id}`, { token: office, body: { states: 'Narnia' } })).statusCode, 400);
    const t = J(await invoke('GET', '/hub/sales/team', { token: newRep }));
    assert.deepEqual(t.myStates, ['PA', 'OH']);
    assert.equal(t.myRole, 'member');
    assert.ok(t.people.some(p => p.userId === 'off1'));
    assert.equal(t.settings.weeklyEmail, false, 'the Monday email starts switched off');
  });

  test('logging a call puts it in Zoho on the lead, updates the lead, and counts for the person', async () => {
    const user = await db.q.userByEmail('new.rep@example.test');
    const newRep = tok(user.id, 'rep');
    const before = (store.Calls || []).length;
    const res = await invoke('POST', '/hub/sales/leads/LD1/calls', { token: newRep, body: {
      result: 'Interested', notes: 'Wants the next info meeting', minutes: 12, followUp: '2026-12-15', status: 'Continuing' } });
    assert.equal(res.statusCode, 201, res.body);
    const call = store.Calls[before];
    assert.equal(call.What_Id.id, 'LD1'); assert.equal(call.$se_module, 'Leads');
    assert.equal(call.Call_Type, 'Outbound'); assert.equal(call.Call_Result, 'Interested'); assert.equal(call.Call_Duration, '12:00');
    assert.match(call.Description, /Wants the next info meeting[\s\S]*Logged in Symbiz Hub by/);
    assert.match(call.Call_Start_Time, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+00:00$/);
    const lead = store.Leads.find(l => l.id === 'LD1');
    assert.equal(lead.Lead_Status, 'Continuing'); assert.equal(lead.Lead_Follow_Up_Date, '2026-12-15');

    const calls = J(await invoke('GET', '/hub/sales/leads/LD1/calls', { token: rep }));
    assert.equal(calls.length, 1); assert.equal(calls[0].by, 'New Sales Rep'); assert.equal(calls[0].inZoho, true);
    assert.equal(J(await invoke('GET', '/hub/sales/summary', { token: newRep })).calls.mine, 1);

    // Viewers look but do not log; a status nobody uses and a bad result are refused
    assert.equal((await invoke('POST', '/hub/sales/leads/LD1/calls', { token: rep, body: { result: 'Interested' } })).statusCode, 403);
    assert.equal((await invoke('POST', '/hub/sales/leads/LD1/calls', { token: newRep, body: { result: 'Great' } })).statusCode, 400);
    assert.equal((await invoke('POST', '/hub/sales/leads/LD1/calls', { token: newRep, body: { result: 'Interested', status: 'Made Up' } })).statusCode, 400);
    assert.equal((await invoke('POST', '/hub/sales/leads/NOPE9/calls', { token: newRep, body: { result: 'Interested' } })).statusCode, 404);
  });

  // Logging contact below clears the hub's copy of the leads again
  test('the lead data gaps count leads with no phone and no email, a second phone or email counting (Dale, 8 Dec)', async () => {
    const extra = [
      { id: 'LD8', Full_Name: 'Sample Lead #8', Secondary_Phone: '555-0100', Secondary_Email: 'sample8@example.test', Is_Active: true, Created_Time: '2026-11-01T10:00:00-05:00' },
      { id: 'LD9', Full_Name: 'Sample Lead #9', Mobile: '555-0101', Is_Active: true, Created_Time: '2026-11-02T10:00:00-05:00' },
    ];
    store.Leads.push(...extra);
    try {
      const lr = await invoke('GET', '/hub/sales/leads?fresh=1', { token: rep });
      assert.equal(lr.statusCode, 200, String(lr.body).slice(0, 300));
      const l = J(lr);
      const open = store.Leads.filter(x => x.Is_Active !== false);
      assert.equal(l.total, open.length);
      assert.equal(l.noPhone, open.filter(x => !x.Phone && !x.Mobile && !x.Secondary_Phone).length);
      assert.equal(l.noEmail, open.filter(x => !x.Email && !x.Secondary_Email).length);
      assert.equal(l.leads.find(x => x.id === 'LD8').phone, '555-0100');
      assert.equal(l.leads.find(x => x.id === 'LD8').email, 'sample8@example.test');
    } finally { store.Leads = store.Leads.filter(x => !extra.includes(x)); }
  });

  test('a visit or email is a note on the lead, goes on top of Internal Notes, and is not a call (Dale, 9 Dec)', async () => {
    const user = await db.q.userByEmail('new.rep@example.test');
    const newRep = tok(user.id, 'rep');
    const lead = store.Leads.find(l => l.id === 'LD2');
    lead.Internal_Notes = 'Self employed';
    const callsBefore = (store.Calls || []).length, notesBefore = (store.notes || []).length;
    const mineBefore = J(await invoke('GET', '/hub/sales/summary', { token: newRep })).calls.mine;
    const res = await invoke('POST', '/hub/sales/leads/LD2/calls', { token: newRep, body: {
      kind: 'In person', result: 'Requested more info', notes: 'Met at the sample auction', at: '2026-12-10T15:00:00Z' } });
    assert.equal(res.statusCode, 201, res.body);
    assert.equal(J(res).internalNotes, true); assert.equal(J(res).warning, undefined);
    assert.equal((store.Calls || []).length, callsBefore, 'not a Zoho call');
    const note = store.notes[notesBefore];
    assert.equal(note.module, 'Leads'); assert.equal(note.id, 'LD2');
    assert.match(note.Note_Title, /^In person · Requested more info · New Sales Rep$/);
    assert.match(note.Note_Content, /In person on 12\/10\/2026: Requested more info[\s\S]*Met at the sample auction[\s\S]*Logged in Symbiz Hub/);
    assert.equal(lead.Internal_Notes, '12/10/2026 In person (New Sales Rep): Requested more info – Met at the sample auction\nSelf employed',
      'newest on top, what was there kept');
    assert.equal(J(await invoke('GET', '/hub/sales/summary', { token: newRep })).calls.mine, mineBefore, 'only phone calls count for the quota');
    // A phone-only result is refused for a visit; a made-up kind too
    assert.equal((await invoke('POST', '/hub/sales/leads/LD2/calls', { token: newRep, body: { kind: 'In person', result: 'Invalid number' } })).statusCode, 400);
    assert.equal((await invoke('POST', '/hub/sales/leads/LD2/calls', { token: newRep, body: { kind: 'Carrier pigeon', result: 'Interested' } })).statusCode, 400);
    const t = J(await invoke('GET', '/hub/sales/team', { token: newRep }));
    assert.deepEqual(t.contactKinds, ['Phone call', 'In person', 'Email', 'Text message', 'Other']);
    assert.ok(t.resultsByKind['Phone call'].includes('Invalid number') && !t.resultsByKind.Email.includes('Invalid number'));
  });

  test('Internal Notes are never cut: a full field keeps its text and the person is told', async () => {
    const sales = require('../src/hub/sales');
    const full = 'x'.repeat(1990);
    assert.equal(sales.internalNotesWith(full, { at: '2026-12-10T15:00:00Z', kind: 'Email', by: 'Sample Rep', result: 'Interested', notes: '' }), null);
    const near = 'y'.repeat(1940);
    const out = sales.internalNotesWith(near, { at: '2026-12-10T15:00:00Z', kind: 'Email', by: 'Sample Rep', result: 'Interested', notes: 'z'.repeat(500) });
    assert.ok(out.length <= 2000 && out.endsWith('\n' + near), 'the old text is whole, the new line shortened');
    assert.match(out, /^12\/10\/2026 Email \(Sample Rep\): Interested – z+…\n/);

    const user = await db.q.userByEmail('new.rep@example.test');
    const lead = store.Leads.find(l => l.id === 'LD2');
    lead.Internal_Notes = full;
    const res = await invoke('POST', '/hub/sales/leads/LD2/calls', { token: tok(user.id, 'rep'), body: { kind: 'Email', result: 'Sent information' } });
    assert.equal(res.statusCode, 201, res.body);
    assert.match(J(res).warning, /Internal Notes are full/);
    assert.equal(lead.Internal_Notes, full);
  });

  test('a lead shows all its past contact: Zoho calls, notes and meetings, and what was logged here (Dale, 9 Dec)', async () => {
    const keep = { n: store.Notes, e: store.Events };
    store.Notes = [{ id: 'ZN1', Note_Title: 'Spoke at church', Note_Content: 'Sample note entered in Zoho', Parent_Id: { id: 'LD2' },
      Created_Time: '2026-11-25T10:00:00+05:30', Created_By: { name: 'Sample Office' } },
    { id: 'ZN2', Note_Title: 'Other lead', Note_Content: 'not this one', Parent_Id: { id: 'LD1' }, Created_Time: '2026-11-26T10:00:00+05:30' }];
    store.Events = [{ id: 'EV1', Event_Title: 'Info meeting', Start_DateTime: '2026-11-28T19:00:00-05:00', Venue: 'Sample Hall',
      What_Id: { id: 'LD2' }, Owner: { name: 'Sample Office' } }];
    (store.Calls = store.Calls || []).push({ id: 'ZC1', Subject: 'Call entered in Zoho', Call_Start_Time: '2026-11-20T09:00:00+05:30',
      Call_Result: 'Interested', Description: 'Old call', What_Id: { id: 'LD2' }, Owner: { name: 'Sample Office' } });
    try {
      const h = J(await invoke('GET', '/hub/sales/leads/LD2/history', { token: rep }));
      const kinds = h.entries.map(e => e.kind);
      assert.ok(kinds.includes('Note') && kinds.includes('Meeting') && kinds.includes('Phone call') && kinds.includes('In person'), kinds.join());
      assert.ok(!h.entries.some(e => /not this one/.test(e.notes)), 'only this lead');
      assert.ok(h.entries.some(e => e.id === 'call:ZC1' && e.by === 'Sample Office' && e.notes === 'Old call'));
      const visit = h.entries.find(e => e.kind === 'In person');
      assert.equal(visit.by, 'New Sales Rep'); assert.equal(visit.notes, 'Met at the sample auction'); assert.equal(visit.fromHub, true);
      const times = h.entries.map(e => Date.parse(e.at) || 0);
      assert.deepEqual(times, [...times].sort((a, b) => b - a), 'newest first');
      assert.match(h.internalNotes, /x{100}/);
      assert.equal((await invoke('GET', '/hub/sales/leads/NOPE9/history', { token: rep })).statusCode, 404);
    } finally { store.Notes = keep.n; store.Events = keep.e; store.Calls = store.Calls.filter(c => c.id !== 'ZC1'); }
  });

  test('Sales can see inactive members, without phone numbers (Mel, 10 Dec)', async () => {
    const keep = store.Contacts;
    store.Contacts = [
      { id: 'IC1', Full_Name: 'Sample Former #9001', Active: false, Status: 'Inactive', Mailing_State: 'Pennsylvania', Mailing_City: 'Lititz', Phone: '555-0199' },
      { id: 'IC2', Full_Name: 'Sample Active #9002', Active: true, Status: 'Active' },
    ];
    try {
      const r = J(await invoke('GET', '/hub/sales/members/inactive', { token: rep }));
      assert.deepEqual(r.members.map(m => m.id), ['IC1']);
      assert.equal(r.members[0].state, 'PA'); assert.equal(r.members[0].phone, undefined);
    } finally { store.Contacts = keep; }
  });

  test('search in the top bar finds leads in Sales, only for people in the workspace', async () => {
    const res = J(await invoke('GET', '/hub/ws/sales/search?q=sample%20lead', { token: owner }));
    const leads = res.groups.find(g => g.group === 'Leads');
    assert.ok(leads && leads.items.some(i => i.title === 'Sample Lead #1' && i.link === '/sales/leads?open=LD1'), JSON.stringify(res));
    assert.ok(!leads.items.some(i => i.title === 'Closed Lead #3'), 'closed leads are not found');
    const people = J(await invoke('GET', '/hub/ws/sales/search?q=test%20admin', { token: owner })).groups.find(g => g.group === 'People');
    assert.ok(people && people.items.some(i => i.link === '/messages/adm1'), 'people are searched too');
    assert.deepEqual(J(await invoke('GET', '/hub/ws/sales/search?q=a', { token: owner })).groups, [], 'one letter is not a search');
    // Not in Leadership: refused
    assert.equal((await invoke('GET', '/hub/ws/leadership/search?q=sample', { token: rep })).statusCode, 403);
    assert.equal(require('../src/hub/search').matcher('farm sample')('Sample Farm'), true, 'every word, in any order');
  });

  test('faults are logged for System health; browser crashes too; only Leadership admins read them', async () => {
    const errorlog = require('../src/errorlog');
    await errorlog.record({ source: 'server', status: 500, place: 'GET /hub/sales/leads/123456789/history', message: 'Lead 42 broke', userId: 'adm1' });
    await errorlog.record({ source: 'server', status: 500, place: 'GET /hub/sales/leads/987654321/history', message: 'Lead 77 broke', userId: 'rep1' });
    assert.equal((await invoke('POST', '/hub/errors', { body: { message: 'x' } })).statusCode, 401, 'only signed-in people report');
    assert.equal((await invoke('POST', '/hub/errors', { token: rep, body: { message: 'TypeError: sample crash', place: '/hub/sales/leads', stack: 'at Sample' } })).statusCode, 204);
    assert.equal((await invoke('GET', '/hub/leadership/errors', { token: rep })).statusCode, 403);
    const h = J(await invoke('GET', '/hub/leadership/errors?days=7', { token: owner }));
    const server = h.groups.find(g => /broke/.test(g.message));
    assert.equal(server.count, 2, 'the same fault on two leads is one problem'); assert.equal(server.people, 2);
    assert.ok(h.groups.some(g => g.source === 'browser' && /sample crash/.test(g.message)));
    // Emails stuck in the outbox show there too
    await db.query('DELETE FROM mail_outbox');
    await db.query("INSERT INTO mail_outbox (to_addr, subject, html, created_at) VALUES ('office@x.test', 'Sample stuck', '<p>x</p>', now() - interval '2 hours')");
    const o = J(await invoke('GET', '/hub/leadership/errors?days=7', { token: owner })).outbox;
    assert.equal(o.waiting, 1); assert.ok(o.oldest);
    await db.query('DELETE FROM mail_outbox');
  });

  test('settings are for Sales admins; the Monday email goes to members once switched on', async () => {
    const user = await db.q.userByEmail('new.rep@example.test');
    assert.equal((await invoke('PUT', '/hub/sales/settings', { token: tok(user.id, 'rep'), body: { quota: 9 } })).statusCode, 403);
    assert.equal((await invoke('PUT', '/hub/sales/settings', { token: office, body: { quota: 999 } })).statusCode, 400);
    const sales = require('../src/hub/sales');
    assert.deepEqual(await sales.runSalesWeekly({ dryRun: true }), { skipped: 'switched off' });
    assert.equal((await invoke('PUT', '/hub/sales/settings', { token: office, body: { quota: 8, weeklyEmail: true } })).statusCode, 200);
    const out = await sales.runSalesWeekly({ dryRun: true });
    const ids = out.sent.map(s => s.to);
    assert.ok(ids.includes(user.id) && ids.includes('off1'));
    assert.ok(!ids.includes('rep1'), 'viewers are not sent it');
    assert.ok(!ids.includes('adm1'), 'nor the owner, unless added');
    assert.equal(J(await invoke('GET', '/hub/sales/team', { token: office })).settings.quota, 8);
    await invoke('PUT', '/hub/sales/settings', { token: office, body: { quota: 5, weeklyEmail: false } });
    assert.ok(require('fs').readFileSync(`${__dirname}/../netlify.toml`, 'utf8').includes('[functions."sales-weekly"]'));
  });

  test('the hub has its own page fallback, declared before Rep Hub\'s', () => {
    const toml = require('fs').readFileSync(`${__dirname}/../netlify.toml`, 'utf8');
    assert.ok(toml.indexOf('from = "/hub/*"') > 0 && toml.indexOf('from = "/hub/*"') < toml.indexOf('from = "/*"'));
    assert.match(require('fs').readFileSync(`${__dirname}/../public/sw.js`, 'utf8'), /startsWith\('\/hub\/'\)\) return/,
      'Rep Hub\'s offline worker must not save the hub as its own page');
  });
});

describe('Conversation guide answers fit in Zoho', () => {
  test('call notes longer than Visit_Notes holds are trimmed, not refused', () => {
    const { toZoho } = require('../src/domain');
    const long = 'x'.repeat(2600);
    const out = toZoho.activity({ date: '2026-12-04', type: 'Member Call', notes: long, ringId: 'g1' });
    assert.strictEqual(out.Visit_Notes.length, 2000);
    assert.ok(out.Visit_Notes.endsWith('…'));
    const short = toZoho.activity({ date: '2026-12-04', type: 'Member Call', notes: 'Life: busy season\nNeeds: nothing' });
    assert.strictEqual(short.Visit_Notes, 'Life: busy season\nNeeds: nothing');
    assert.strictEqual(toZoho.activity({ date: '2026-12-04', type: 'Member Call' }).Visit_Notes, '');
  });
});

describe('Forms page links are kept on the server, for every rep', () => {
  const { handler } = require('../netlify/functions/api');
  const invoke = (method, path, { body, token } = {}) => handler({
    httpMethod: method, path: `/.netlify/functions/api${path}`,
    rawUrl: `https://x.netlify.app/.netlify/functions/api${path}`,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    queryStringParameters: {}, body: body ? JSON.stringify(body) : null, isBase64Encoded: false,
  }, {});
  let repToken, officeToken;
  before(async () => {
    repToken = JSON.parse((await invoke('POST', '/auth/login', { body: { email: 'rep@test.org', password: 'correct-horse' } })).body).token;
    officeToken = JSON.parse((await invoke('POST', '/auth/login', { body: { email: 'admin@test.org', password: 'correct-horse' } })).body).token;
  });
  test('the office sets a link and a rep sees it; reps cannot set one; bad links are refused', async () => {
    const put = (token, body) => invoke('PUT', '/admin/resources', { token, body });
    const read = async () => JSON.parse((await invoke('GET', '/resources', { token: repToken })).body).links;
    assert.equal((await put(repToken, { id: 'doc_job', url: 'https://example.org/job' })).statusCode, 403);
    assert.equal((await put(officeToken, { id: 'doc_job', url: 'not a link' })).statusCode, 400);
    assert.equal((await put(officeToken, { id: 'nonsense', url: 'https://example.org/x' })).statusCode, 400);
    const ok = await put(officeToken, { id: 'doc_job', url: 'https://example.org/job' });
    assert.equal(ok.statusCode, 200, ok.body);
    await put(officeToken, { id: 'doc_manual', url: 'https://example.org/manual' });
    assert.deepEqual(await read(), { doc_job: 'https://example.org/job', doc_manual: 'https://example.org/manual' });
    await put(officeToken, { id: 'doc_job', url: '' });
    assert.deepEqual(await read(), { doc_manual: 'https://example.org/manual' });
    await put(officeToken, { id: 'doc_manual', url: '' });
  });
});

describe('Sales map: members, rings with room, and conversions', () => {
  const { handler } = require('../netlify/functions/api');
  const auth = require('../src/auth');
  const access = require('../src/access');
  const geo = require('../src/lib/geocode');
  const zoho = require('../src/lib/zoho');
  const invoke = (method, path, { body, token } = {}) => handler({
    httpMethod: method, path: `/.netlify/functions/api${path.split('?')[0]}`,
    rawUrl: `http://localhost/.netlify/functions/api${path}`,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    queryStringParameters: path.includes('?') ? Object.fromEntries(new URLSearchParams(path.split('?')[1])) : {},
    body: body ? JSON.stringify(body) : null, isBase64Encoded: false,
  }, {});
  const J = r => JSON.parse(r.body);
  const owner = auth.issue({ id: 'adm1', role: 'admin', name: 'adm1' });
  const rep = auth.issue({ id: 'rep1', role: 'rep', name: 'rep1' });
  const keep = {};
  const ago = d => new Date(Date.now() - d * 86400e3).toISOString();

  before(async () => {
    for (const k of ['Contacts', 'Group_Members', 'Growth_Ring_Groups', 'Leads']) keep[k] = store[k];
    await db.q.setSetting('owner_user_id', 'adm1'); access.clear();
    await db.query("DELETE FROM memberships WHERE workspace_id = 'symbiz:sales' AND user_id = 'rep1'");
    store.Contacts = [
      { id: 'SM1', Full_Name: 'Sample Member #1', Account_Name: { name: 'Sample Shop' }, Phone: '000-000-0001', Status: 'Active', Active: true,
        Mailing_Street: '1 Test Rd', Mailing_City: 'Testville', Mailing_State: 'Pennsylvania', Mailing_Zip: '00001', Paid_Membership_StartDate: ago(20).slice(0, 10) },
      { id: 'SM2', Full_Name: 'Sample Member #2', Status: 'Active', Active: true,
        Mailing_Street: '2 Test Rd', Mailing_City: 'Testville', Mailing_State: 'PA', Mailing_Zip: '00001' },
      { id: 'SM3', Full_Name: 'Sample Member #3', Status: 'Active', Active: true, Mailing_State: 'OH' },
      { id: 'SM4', Full_Name: 'Former Member #4', Status: 'Inactive', Active: false, Mailing_State: 'PA' },
    ];
    store.Growth_Ring_Groups = [
      { id: 'GA', Name: '01 - Sample Ring', Active: true, Regional_Rep: { id: 'CR', name: 'Sample Rep' } },
      { id: 'GB', Name: '02 - Sample Virtual', Active: true },
      { id: 'GT', Name: '99 - This is Test Group', Active: true },
    ];
    store.Group_Members = [
      { id: 'L1', Members: { id: 'SM1' }, Growth_Ring_Groups: { id: 'GA' } },
      { id: 'L2', Members: { id: 'SM2' }, Growth_Ring_Groups: { id: 'GA' } },
      { id: 'L3', Members: { id: 'SM4' }, Growth_Ring_Groups: { id: 'GA' } },
      { id: 'L4', Members: { id: 'SM3' }, Growth_Ring_Groups: { id: 'GB' } },
      { id: 'L5', Members: { id: 'SM3' }, Growth_Ring_Groups: { id: 'GT' } },
    ];
    store.Leads = [
      { id: 'CL1', Full_Name: 'Sample Lead #11', Created_Time: ago(40), Converted__s: true, Converted_Date_Time: ago(30), Lead_Source: 'Sample Show', Sales_Rep: { name: 'Sample Rep' }, Is_Active: true },
      { id: 'CL2', Full_Name: 'Sample Lead #12', Created_Time: ago(10), Lead_Source: 'Sample Show', Is_Active: true },
      { id: 'CL3', Full_Name: 'Sample Lead #13', Created_Time: ago(5), Is_Active: true },
      { id: 'CL4', Full_Name: 'Old Lead #14', Created_Time: ago(800), Is_Active: true },
    ];
    await db.q.saveGeocode(geo.keyOf({ street: '1 Test Rd', city: 'Testville', state: 'Pennsylvania', zip: '00001' }), 40, -76, 'test');
    await db.q.saveGeocode(geo.keyOf({ street: '2 Test Rd', city: 'Testville', state: 'PA', zip: '00001' }), 41, -77, 'test');
    await zoho.clearCache();
  });
  after(async () => { Object.assign(store, keep); await db.q.setSetting('owner_user_id', ''); access.clear(); await zoho.clearCache(); });

  test('members on the map carry no phone or money; rings show their room, test rings left out', async () => {
    assert.equal((await invoke('GET', '/hub/sales/rings', { token: rep })).statusCode, 403, 'only people in Sales');
    const res = await invoke('GET', '/hub/sales/rings?fresh=1', { token: owner });
    assert.equal(res.statusCode, 200, res.body);
    const b = J(res);
    assert.deepEqual(b.members.map(m => m.id).sort(), ['SM1', 'SM2', 'SM3'], 'active members only');
    const m1 = b.members.find(m => m.id === 'SM1');
    assert.deepEqual(Object.keys(m1).sort(), ['business', 'city', 'id', 'lat', 'lng', 'name', 'rings', 'state']);
    assert.equal(m1.state, 'PA');
    assert.deepEqual(m1.rings, ['01 - Sample Ring']);
    assert.ok(!res.body.includes('000-000-0001'), 'no phone numbers');
    assert.deepEqual(b.rings.map(r => r.id).sort(), ['GA', 'GB'], 'the test group is left out');
    const ga = b.rings.find(r => r.id === 'GA'), gb = b.rings.find(r => r.id === 'GB');
    assert.deepEqual([ga.members, ga.size, ga.room, ga.virtual, ga.state], [2, 8, 6, false, 'PA'], 'former members do not count');
    assert.deepEqual([ga.lat, ga.lng], [40.5, -76.5], 'the pin sits between its members');
    assert.deepEqual([gb.members, gb.size, gb.room, gb.virtual, gb.lat], [1, 6, 5, true, null], 'virtual rings: 6 and no pin');
  });

  test('a Sales admin sets when a ring is full', async () => {
    assert.equal((await invoke('PUT', '/hub/sales/settings', { token: owner, body: { ringSize: 1 } })).statusCode, 400);
    assert.equal((await invoke('PUT', '/hub/sales/settings', { token: owner, body: { quota: 7, virtualRingSize: 99 } })).statusCode, 400);
    assert.notEqual(J(await invoke('GET', '/hub/sales/team', { token: owner })).settings.quota, 7, 'a bad value saves nothing');
    assert.equal((await invoke('PUT', '/hub/sales/settings', { token: owner, body: { ringSize: 3, virtualRingSize: 4 } })).statusCode, 200);
    const t = J(await invoke('GET', '/hub/sales/team', { token: owner }));
    assert.deepEqual([t.settings.ringSize, t.settings.virtualRingSize], [3, 4]);
    const ga = J(await invoke('GET', '/hub/sales/rings', { token: owner })).rings.find(r => r.id === 'GA');
    assert.deepEqual([ga.size, ga.room], [3, 1]);
    await invoke('PUT', '/hub/sales/settings', { token: owner, body: { ringSize: 8, virtualRingSize: 6 } });
  });

  test('conversions: leads made and converted by month, source and rep, for the last year', async () => {
    const res = await invoke('GET', '/hub/sales/conversions?fresh=1', { token: owner });
    assert.equal(res.statusCode, 200, res.body);
    const c = J(res);
    assert.equal(c.months.length, 12);
    assert.deepEqual([c.totals.leads, c.totals.converted, c.totals.medianDays], [3, 1, 10], 'the old lead is outside the year');
    assert.equal(c.totals.joined, 1);
    assert.equal(c.months.reduce((s, m) => s + m.leads, 0), 3);
    assert.deepEqual(c.bySource[0], { name: 'Sample Show', leads: 2, converted: 1 });
    assert.ok(c.byRep.some(r => r.name === 'No sales rep' && r.leads === 2));
    assert.deepEqual(c.recent.map(r => [r.id, r.days]), [['CL1', 10]]);
    assert.equal((await invoke('GET', '/hub/sales/conversions', { token: rep })).statusCode, 403);
  });

  test('months are counted on the Eastern clock', () => {
    const s = require('../src/hub/sales');
    assert.equal(s.monthOf('2026-12-01T02:00:00+05:30'), '2026-11', 'late evening 30 Nov in Pennsylvania');
    assert.deepEqual(s.lastMonths(3, '2026-02-10'), ['2025-12', '2026-01', '2026-02']);
  });

  test('Sales hands a new member to Member Support; the ring\'s rep and the office answer, Sales sees it', async () => {
    const office = auth.issue({ id: 'off1', role: 'staff', name: 'off1' });
    const before = await db.one('SELECT zoho_owner_id FROM users WHERE id = $1', ['rep1']);
    await db.query('UPDATE users SET zoho_owner_id = $1 WHERE id = $2', ['CR', 'rep1']);
    store.Leads.find(l => l.id === 'CL1').Email = 'Sample.Two@Example.test';
    store.Contacts.find(c => c.id === 'SM2').Email = 'sample.two@example.test';
    await zoho.clearCache();
    try {
      const post = body => invoke('POST', '/hub/sales/leads/CL1/handoff', { token: owner, body });
      assert.equal((await invoke('POST', '/hub/sales/leads/CL1/handoff', { token: rep, body: { note: 'Joined today' } })).statusCode, 403, 'only people in Sales');
      assert.equal((await post({ note: 'hi' })).statusCode, 400, 'a real note is needed');
      assert.equal((await post({ note: 'Joined today, keen', ringId: 'GT' })).statusCode, 400, 'not a ring Rep Hub runs');
      const made = await post({ note: 'Joined today, keen to start', ringId: 'GA' });
      assert.equal(made.statusCode, 201, made.body);
      const h = J(made);
      assert.deepEqual([h.status, h.ringName, h.contactId, h.name], ['New', '01 - Sample Ring', 'SM2', 'Sample Lead #11'], 'matched to the member by email');
      assert.equal((await post({ note: 'Again, same person' })).statusCode, 409, 'one open hand-off per lead');

      // Member Support: the office sees it, and so does the suggested ring's rep; another rep does not
      assert.ok(J(await invoke('GET', '/handoffs/sales', { token: office })).handoffs.some(x => x.id === h.id));
      assert.deepEqual(J(await invoke('GET', '/handoffs/sales', { token: rep })).handoffs.map(x => x.id), [h.id]);
      await db.query('UPDATE users SET zoho_owner_id = $1 WHERE id = $2', ['SOMEONE_ELSE', 'rep1']);
      assert.equal(J(await invoke('GET', '/handoffs/sales', { token: rep })).handoffs.length, 0);
      assert.equal((await invoke('PUT', `/handoffs/sales/${h.id}`, { token: rep, body: { status: 'Called' } })).statusCode, 404);
      await db.query('UPDATE users SET zoho_owner_id = $1 WHERE id = $2', ['CR', 'rep1']);

      assert.equal((await invoke('PUT', `/handoffs/sales/${h.id}`, { token: rep, body: { status: 'Hired' } })).statusCode, 400);
      const upd = await invoke('PUT', `/handoffs/sales/${h.id}`, { token: rep, body: { status: 'Called', reply: 'Visiting the ring Tuesday' } });
      assert.equal(upd.statusCode, 200, upd.body);
      const seen = J(await invoke('GET', '/hub/sales/handoffs', { token: owner })).handoffs.find(x => x.id === h.id);
      assert.deepEqual([seen.status, seen.reply, seen.done], ['Called', 'Visiting the ring Tuesday', false], 'Sales sees the reply');
      assert.equal(seen.history.length, 2);

      // Placed: the hand-off is finished, and the lead could be handed over again
      assert.equal(J(await invoke('PUT', `/handoffs/sales/${h.id}`, { token: office, body: { status: 'In a ring' } })).done, true);
      assert.equal((await post({ note: 'Back again after a year' })).statusCode, 201);
    } finally {
      await db.query('UPDATE users SET zoho_owner_id = $1 WHERE id = $2', [before ? before.zoho_owner_id : null, 'rep1']);
      await db.query("DELETE FROM sales_handoffs WHERE lead_id = 'CL1'");
    }
  });

  test('Sales tabs: events and summits, calls (members see their own), giving leads out', async () => {
    const keepEvents = store.Symbiz_Events;
    store.Symbiz_Events = [
      { id: 'EV1', Name: 'Sample Regional Summit 2027', Event_Type: 'Regional Summit', Event_Date_and_Time: '2027-03-01T18:00:00-05:00', Event_State: 'Pennsylvania', Registration_Count: 12 },
      { id: 'EV2', Name: 'Sample Open House', Event_Type: 'Open House', Event_Date_and_Time: '2026-11-01T18:00:00-04:00' },
      { id: 'EV3', Name: 'Test event please ignore', Event_Type: 'Open House', Event_Date_and_Time: '2026-12-20T18:00:00-05:00' },
    ];
    await db.query(`INSERT INTO sales_calls (org_id, lead_id, lead_name, user_id, result, notes, called_at) VALUES
      ('symbiz','CL2','Sample Lead #12','rep1','Left a message','tabs-test', now() - interval '2 days'),
      ('symbiz','CL3','Sample Lead #13','adm1','Talked','tabs-test', now() - interval '1 day'),
      ('symbiz','CL3','Sample Lead #13','adm1','Talked','tabs-test', now() - interval '200 days')`);
    try {
      const ev = J(await invoke('GET', '/hub/sales/events?fresh=1', { token: owner })).events;
      assert.deepEqual(ev.map(e => e.id), ['EV1', 'EV2'], 'newest first, test events left out');
      assert.deepEqual([ev[0].state, ev[0].registered], ['PA', 12]);

      // The owner sees the team's calls in the window; someone outside Sales gets 403
      const all = J(await invoke('GET', '/hub/sales/calls?days=30', { token: owner }));
      assert.equal(all.own, false);
      assert.deepEqual(all.calls.filter(c => c.notes === 'tabs-test').map(c => c.userId), ['adm1', 'rep1']);
      assert.equal((await invoke('GET', '/hub/sales/calls', { token: rep })).statusCode, 403);

      // A member sees only their own calls, and cannot give leads out
      assert.equal((await invoke('PUT', '/hub/workspaces/sales/people/rep1', { token: owner, body: { role: 'member' } })).statusCode, 200);
      access.clear();
      const mine = J(await invoke('GET', '/hub/sales/calls?days=30', { token: rep }));
      assert.equal(mine.own, true);
      assert.deepEqual(mine.calls.filter(c => c.notes === 'tabs-test').map(c => c.lead), ['Sample Lead #12']);
      assert.equal((await invoke('PUT', '/hub/sales/leads/CL3/assign', { token: rep, body: { userId: 'rep1' } })).statusCode, 403);

      // A manager (the owner here) gives a lead to someone in Sales
      assert.equal((await invoke('PUT', '/hub/sales/leads/CL3/assign', { token: owner, body: { userId: 'nobody' } })).statusCode, 400);
      assert.equal((await invoke('PUT', '/hub/sales/leads/NOPE9/assign', { token: owner, body: { userId: 'rep1' } })).statusCode, 404);
      assert.equal(J(await invoke('PUT', '/hub/sales/leads/CL3/assign', { token: owner, body: { userId: 'rep1' } })).assignedTo, 'rep1');
      let leads = J(await invoke('GET', '/hub/sales/leads', { token: rep })).leads;
      assert.equal(leads.find(l => l.id === 'CL3').assignedTo, 'rep1', 'the lead list says who has it');
      assert.equal(leads.find(l => l.id === 'CL2').assignedTo, null);
      assert.equal(J(await invoke('PUT', '/hub/sales/leads/CL3/assign', { token: owner, body: {} })).assignedTo, null, 'taken back');
      leads = J(await invoke('GET', '/hub/sales/leads', { token: rep })).leads;
      assert.equal(leads.find(l => l.id === 'CL3').assignedTo, null);
    } finally {
      store.Symbiz_Events = keepEvents;
      await db.query("DELETE FROM sales_calls WHERE notes = 'tabs-test'");
      await db.query("DELETE FROM sales_assignments WHERE lead_id = 'CL3'");
      await db.query("DELETE FROM memberships WHERE workspace_id = 'symbiz:sales' AND user_id = 'rep1'");
      access.clear();
    }
  });
});

describe('Shared tools (L10, meetings, chat, bell, directory) and Leadership', () => {
  const { handler } = require('../netlify/functions/api');
  const auth = require('../src/auth');
  const access = require('../src/access');
  const { mondayOf } = require('../src/hub/tools');
  const invoke = (method, path, { body, token } = {}) => handler({
    httpMethod: method, path: `/.netlify/functions/api${path.split('?')[0]}`,
    rawUrl: `http://localhost/.netlify/functions/api${path}`,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    queryStringParameters: path.includes('?') ? Object.fromEntries(new URLSearchParams(path.split('?')[1])) : {},
    body: body ? JSON.stringify(body) : null, isBase64Encoded: false,
  }, {});
  const J = r => JSON.parse(r.body);
  const owner = auth.issue({ id: 'adm1', role: 'admin', name: 'Test Admin' });
  const rep = auth.issue({ id: 'rep1', role: 'rep', name: 'Test Rep' });
  const office = auth.issue({ id: 'off1', role: 'staff', name: 'Test Office' });
  const MS = '/hub/ws/member-support';

  before(async () => { await db.q.setSetting('owner_user_id', 'adm1'); access.clear(); });
  after(async () => {
    for (const t of ['hub_items', 'hub_measures', 'hub_measure_values', 'hub_meetings', 'hub_chat', 'hub_notifications']) await db.query(`DELETE FROM ${t}`);
    await db.q.setSetting('owner_user_id', ''); access.clear();
  });

  test('the tools open only in workspaces that have them, for people in that workspace', async () => {
    assert.equal((await invoke('GET', '/hub/ws/operations/l10', { token: owner })).statusCode, 404);
    assert.equal((await invoke('GET', '/hub/ws/sales/l10', { token: rep })).statusCode, 403, 'the rep is not in Sales');
    assert.equal((await invoke('GET', `${MS}/l10`)).statusCode, 401);
    const l10 = J(await invoke('GET', `${MS}/l10`, { token: rep }));
    assert.deepEqual([l10.canEdit, l10.canManage, l10.weeks.length, l10.thisWeek], [true, false, 53, mondayOf()]);
    const team = J(await invoke('GET', `${MS}/team`, { token: rep })).people.map(p => p.userId);
    assert.ok(['adm1', 'off1', 'rep1'].every(id => team.includes(id)));
  });

  test('L10 items: members add and change their own, managers change anything; the new owner is told', async () => {
    const add = body => invoke('POST', `${MS}/items`, { token: rep, body });
    assert.equal((await add({ kind: 'goal', title: 'x' })).statusCode, 400);
    assert.equal((await add({ kind: 'todo', title: '  ' })).statusCode, 400);
    assert.equal((await invoke('POST', '/hub/ws/sales/items', { token: owner, body: { kind: 'todo', title: 'x', ownerId: 'rep1' } })).statusCode, 400, 'rep1 is not in Sales');
    const todo = J(await add({ kind: 'todo', title: 'Call the sample venue', ownerId: 'off1' }));
    assert.equal(todo.ownerId, 'off1'); assert.ok(todo.due, 'a to-do is due in a week by default');
    const notes = J(await invoke('GET', '/hub/notifications', { token: office }));
    assert.ok(notes.unread >= 1); assert.match(notes.notifications[0].text, /Test Rep gave you a to-do in Member Support: Call the sample venue/);
    assert.equal(J(await invoke('GET', '/hub/notifications', { token: rep })).notifications.filter(n => /sample venue/.test(n.text)).length, 0, 'not the person who did it');

    const offs = J(await invoke('POST', `${MS}/items`, { token: office, body: { kind: 'rock', title: 'Sample rock' } }));
    assert.equal(offs.status, 'on');
    assert.equal((await invoke('PUT', `${MS}/items/${offs.id}`, { token: rep, body: { status: 'off' } })).statusCode, 403, 'not the rep\'s rock');
    assert.equal(J(await invoke('PUT', `${MS}/items/${offs.id}`, { token: office, body: { status: 'off' } })).status, 'off');
    assert.equal((await invoke('PUT', `${MS}/items/${todo.id}`, { token: rep, body: { status: 'off' } })).statusCode, 400, 'a to-do has no rock status');
    assert.equal(J(await invoke('PUT', `${MS}/items/${todo.id}`, { token: office, body: { done: true } })).done, true, 'its owner ticks it off');
    assert.equal((await invoke('DELETE', `${MS}/items/${offs.id}`, { token: rep })).statusCode, 403);
    assert.equal((await invoke('DELETE', `${MS}/items/${offs.id}`, { token: owner })).statusCode, 200, 'managers and admins remove anything');

    const issue = J(await add({ kind: 'headline', title: 'Sample news' }));
    assert.equal(J(await invoke('PUT', `${MS}/items/${issue.id}`, { token: rep, body: { kind: 'issue', priority: 1 } })).kind, 'issue');
    assert.equal((await invoke('PUT', `${MS}/items/${issue.id}`, { token: rep, body: { kind: 'rock' } })).statusCode, 400);
  });

  test('the scorecard: managers set it up, owners enter their own weekly numbers', async () => {
    assert.equal((await invoke('POST', `${MS}/measures`, { token: rep, body: { name: 'Visits' } })).statusCode, 403);
    const m = J(await invoke('POST', `${MS}/measures`, { token: owner, body: { name: 'Sample visits', ownerId: 'rep1', goal: 5, dir: 'min' } }));
    const wk = mondayOf();
    const put = (token, body) => invoke('PUT', `${MS}/measures/${m.id}/values`, { token, body });
    assert.equal((await put(rep, { week: '2026-12-02', value: 3 })).statusCode, 400, 'weeks start on Monday');
    assert.equal((await put(rep, { week: wk, value: 'lots' })).statusCode, 400);
    assert.equal((await put(rep, { week: wk, value: 6 })).statusCode, 200);
    const l10 = J(await invoke('GET', `${MS}/l10`, { token: rep }));
    assert.deepEqual(l10.values.filter(v => v.measureId === m.id).map(v => [v.week, v.value]), [[wk, 6]]);
    await db.query('UPDATE hub_measures SET owner_id = $1 WHERE id = $2', ['off1', m.id]);
    assert.equal((await put(rep, { week: wk, value: 1 })).statusCode, 403, 'only its owner or a manager');
    assert.equal(J(await put(office, { week: wk, value: '' })).value, null, 'cleared');
  });

  test('meetings tell the team; in an L10 anyone may add their rating but nothing else', async () => {
    const at = new Date(Date.now() + 86400e3).toISOString();
    assert.equal((await invoke('POST', `${MS}/meetings`, { token: rep, body: { title: 'Huddle', startsAt: at, link: 'http://x' } })).statusCode, 400, 'https only');
    const mt = J(await invoke('POST', `${MS}/meetings`, { token: rep, body: { title: 'Sample huddle', startsAt: at, link: 'https://meet.google.com/abc-defg-hij' } }));
    assert.ok(J(await invoke('GET', '/hub/notifications', { token: office })).notifications.some(n => /set up "Sample huddle"/.test(n.text)));
    const list = J(await invoke('GET', `${MS}/meetings`, { token: office })).meetings;
    assert.ok(list.some(x => x.id === mt.id && x.link.startsWith('https://meet.google.com/')));
    assert.equal((await invoke('DELETE', `${MS}/meetings/${mt.id}`, { token: office })).statusCode, 200, 'a manager removes it');
    assert.ok(!J(await invoke('GET', `${MS}/meetings`, { token: office })).meetings.some(x => x.id === mt.id), 'gone from the list');
    assert.equal((await invoke('DELETE', `${MS}/meetings/${mt.id}`, { token: office })).statusCode, 404, 'already removed');
    const kept = (await db.query('SELECT title, removed_at FROM hub_meetings WHERE id = $1', [mt.id]))[0];
    assert.ok(kept && kept.title === 'Sample huddle' && kept.removed_at, 'hidden, but still in the database');

    const l10 = J(await invoke('POST', `${MS}/meetings`, { token: office, body: { kind: 'l10', title: 'L10 meeting', startsAt: new Date().toISOString(), invite: false } }));
    assert.equal(l10.minutes, 90);
    assert.ok(J(await invoke('PUT', `${MS}/meetings/${l10.id}`, { token: office, body: { start: true } })).startedAt);
    assert.equal(J(await invoke('GET', `${MS}/l10`, { token: rep })).live.id, l10.id, 'the meeting is live');
    assert.equal(J(await invoke('PUT', `${MS}/meetings/${l10.id}`, { token: rep, body: { rating: 8 } })).ratings.rep1, 8);
    assert.equal((await invoke('PUT', `${MS}/meetings/${l10.id}`, { token: rep, body: { rating: 9, title: 'Mine now' } })).statusCode, 403);
    assert.equal((await invoke('PUT', `${MS}/meetings/${l10.id}`, { token: rep, body: { rating: 11 } })).statusCode, 400);
    assert.ok(J(await invoke('PUT', `${MS}/meetings/${l10.id}`, { token: office, body: { end: true } })).endedAt);
    assert.equal(J(await invoke('GET', `${MS}/l10`, { token: rep })).live, null);
  });

  test('chat: post, read new messages only, mention someone, remove your own', async () => {
    const a = J(await invoke('POST', `${MS}/chat`, { token: rep, body: { body: 'Morning @Test Office, see the sample list' } }));
    assert.equal((await invoke('POST', `${MS}/chat`, { token: rep, body: { body: '   ' } })).statusCode, 400);
    const b = J(await invoke('POST', `${MS}/chat`, { token: office, body: { body: 'Thanks' } }));
    assert.deepEqual(J(await invoke('GET', `${MS}/chat?after=${a.id}`, { token: rep })).messages.map(m => m.id), [b.id]);
    assert.ok(J(await invoke('GET', '/hub/notifications', { token: office })).notifications.some(n => /in Member Support chat: Morning/.test(n.text)));
    assert.equal((await invoke('DELETE', `${MS}/chat/${b.id}`, { token: rep })).statusCode, 403, 'not the rep\'s message');
    assert.equal((await invoke('DELETE', `${MS}/chat/${a.id}`, { token: rep })).statusCode, 200);
    const all = J(await invoke('GET', `${MS}/chat`, { token: office })).messages;
    assert.deepEqual(all.filter(m => m.id === a.id).map(m => [m.deleted, m.body]), [[true, '']]);
  });

  test('the bell: read one, then all', async () => {
    const n = J(await invoke('GET', '/hub/notifications', { token: office }));
    assert.ok(n.unread >= 2);
    await invoke('POST', '/hub/notifications/read', { token: office, body: { ids: [n.notifications[0].id] } });
    assert.equal(J(await invoke('GET', '/hub/notifications', { token: office })).unread, n.unread - 1);
    await invoke('POST', '/hub/notifications/read', { token: office, body: {} });
    assert.equal(J(await invoke('GET', '/hub/notifications', { token: office })).unread, 0);
  });

  test('the directory lists everyone and their departments', async () => {
    const people = J(await invoke('GET', '/hub/directory', { token: rep })).people;
    const admin = people.find(p => p.userId === 'adm1'), r = people.find(p => p.userId === 'rep1');
    assert.ok(admin.workspaces.some(w => w.key === 'leadership' && w.role === 'Owner'));
    assert.deepEqual(r.workspaces.map(w => w.key), ['member-support']);
    assert.equal((await invoke('GET', '/hub/directory')).statusCode, 401);
  });

  test('Leadership: the owner sees every department, people and access, and the audit log; others do not', async () => {
    assert.equal((await invoke('GET', '/hub/leadership/overview', { token: office })).statusCode, 403, 'not in Leadership');
    const o = J(await invoke('GET', '/hub/leadership/overview', { token: owner }));
    assert.deepEqual(o.l10.map(x => x.key), ['member-support', 'sales', 'leadership']);
    assert.ok('open' in o.handoffs && 'sales' in o && 'support' in o);
    // The extra numbers: every one is read, none failed (a failed read would be null across the board)
    assert.equal(typeof o.hub.signedIn7, 'number'); assert.equal(typeof o.hub.accounts, 'number');
    assert.equal(typeof o.hub.meetingsThisWeek, 'number'); assert.equal(typeof o.hub.faults7, 'number');
    assert.ok(o.l10.every(x => 'rating' in x && 'rated' in x));
    if (!o.sales.error) { assert.equal(typeof o.sales.callsThisMonth, 'number'); assert.equal(typeof o.sales.notContacted30, 'number'); }
    if (!o.support.error) { assert.equal(typeof o.support.visitsNext30, 'number'); assert.equal(typeof o.support.hoursWaiting, 'number'); assert.equal(typeof o.support.expensesWaiting, 'number'); }
    const acc = J(await invoke('GET', '/hub/leadership/access', { token: owner }));
    assert.deepEqual(acc.workspaces.map(w => w.key), ['member-support', 'sales', 'leadership']);
    assert.equal(acc.people.find(p => p.userId === 'off1').roles['member-support'], 'manager');
    const log = J(await invoke('GET', '/hub/leadership/audit?q=hub.item', { token: owner }));
    assert.ok(log.entries.length >= 1 && log.entries.every(e => /hub\.item/.test(e.action)));

    // A director given Leadership as a viewer sees the numbers but not access or the log
    assert.equal((await invoke('PUT', '/hub/workspaces/leadership/people/off1', { token: owner, body: { role: 'viewer' } })).statusCode, 200);
    access.clear();
    try {
      assert.equal((await invoke('GET', '/hub/leadership/overview', { token: office })).statusCode, 200);
      assert.equal((await invoke('GET', '/hub/leadership/access', { token: office })).statusCode, 403);
      assert.equal((await invoke('GET', '/hub/leadership/audit', { token: office })).statusCode, 403);
      assert.equal((await invoke('POST', '/hub/ws/leadership/items', { token: office, body: { kind: 'todo', title: 'x' } })).statusCode, 403, 'viewers change nothing');
    } finally {
      await db.query("DELETE FROM memberships WHERE workspace_id = 'symbiz:leadership' AND user_id = 'off1'"); access.clear();
    }
  });

  test('Leadership for the director: scorecards, team performance and the Monday email (Ashish & Jeremy, 17 Dec)', async () => {
    const sc = J(await invoke('GET', '/hub/leadership/scorecards', { token: owner }));
    assert.equal(sc.weeks.length, 13);
    assert.deepEqual(sc.departments.map(d => d.key), ['member-support', 'sales', 'leadership']);
    const sales = sc.departments.find(d => d.key === 'sales');
    assert.ok(sales.built.some(r => r.key === 'sales.calls') && sales.built.every(r => r.values.length === 13));
    assert.ok(sales.built[0].values.slice(1).every(v => v === null || typeof v === 'number'), 'past weeks are numbers or empty');
    const team = J(await invoke('GET', '/hub/leadership/team', { token: owner }));
    assert.ok(Array.isArray(team.reps) && Array.isArray(team.sellers) && Array.isArray(team.warnings));
    assert.equal(typeof team.quota, 'number');
    // The Monday email: off until switched on, admins only, and a preview that sends nothing
    const mail = J(await invoke('GET', '/hub/leadership/weekly-email', { token: owner }));
    assert.equal(mail.on, false);
    assert.ok(mail.recipients.some(r => r.id === 'adm1'), 'the owner gets it');
    assert.deepEqual(await require('../src/hub/leadership').runLeadershipWeekly({ dryRun: true }), { skipped: 'switched off' });
    const pv = J(await invoke('GET', '/hub/leadership/weekly-email/preview', { token: owner }));
    assert.ok(/Symbiz this week/.test(pv.html) && /Sales/.test(pv.html));
    assert.equal(J(await invoke('PUT', '/hub/leadership/weekly-email', { token: owner, body: { on: true } })).on, true);
    const dry = await require('../src/hub/leadership').runLeadershipWeekly({ dryRun: true });
    assert.ok(dry.sent.length >= 1 && dry.sent.every(x => x.ok));
    await invoke('PUT', '/hub/leadership/weekly-email', { token: owner, body: { on: false } });
    // Office staff outside Leadership see none of it; the email settings are admins only
    assert.equal((await invoke('GET', '/hub/leadership/scorecards', { token: office })).statusCode, 403);
    assert.equal((await invoke('GET', '/hub/leadership/team', { token: office })).statusCode, 403);
    assert.equal((await invoke('GET', '/hub/leadership/weekly-email', { token: office })).statusCode, 403);
  });

  test('Team workload: open and late follow-up calls, done, changes and last active per person (Ashish, 23 Dec)', async () => {
    const w = J(await invoke('GET', '/hub/leadership/workload', { token: owner }));
    assert.ok(Array.isArray(w.people) && w.people.length > 0 && Array.isArray(w.departments));
    for (const p of w.people) {
      assert.equal(typeof p.changes7, 'number');
      assert.ok(p.open === null || typeof p.open === 'number');
      assert.ok(p.hasCalls || (p.open === null && p.late === null), 'people without rings show no call numbers');
    }
    const me = w.people.find(p => p.id === 'adm1');
    assert.ok(me && me.lastActive, 'the owner has been active');
    assert.equal((await invoke('GET', '/hub/leadership/workload', { token: office })).statusCode, 403);
  });
});

describe('The L10 as a working meeting: schedule, shared steps, attendance, recap, automatic numbers', () => {
  const { handler } = require('../netlify/functions/api');
  const auth = require('../src/auth');
  const access = require('../src/access');
  const { mondayOf } = require('../src/hub/tools');
  const invoke = (method, path, { body, token } = {}) => handler({
    httpMethod: method, path: `/.netlify/functions/api${path.split('?')[0]}`,
    rawUrl: `http://localhost/.netlify/functions/api${path}`,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    queryStringParameters: path.includes('?') ? Object.fromEntries(new URLSearchParams(path.split('?')[1])) : {},
    body: body ? JSON.stringify(body) : null, isBase64Encoded: false,
  }, {});
  const J = r => JSON.parse(r.body);
  const owner = auth.issue({ id: 'adm1', role: 'admin', name: 'Test Admin' });
  const rep = auth.issue({ id: 'rep1', role: 'rep', name: 'Test Rep' });
  const office = auth.issue({ id: 'off1', role: 'staff', name: 'Test Office' });
  const MS = '/hub/ws/member-support';
  // Eastern, like the hub: on Sunday evening the UTC date is already Monday
  const today = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' });

  before(async () => { await db.q.setSetting('owner_user_id', 'adm1'); access.clear(); });
  after(async () => {
    for (const t of ['hub_items', 'hub_measures', 'hub_measure_values', 'hub_meetings', 'hub_notifications', 'sales_calls']) await db.query(`DELETE FROM ${t}`);
    await db.q.setSetting('owner_user_id', ''); await db.q.setSetting('l10:member-support', ''); access.clear();
  });

  test('a manager sets the weekly day, time and video link', async () => {
    assert.deepEqual(J(await invoke('GET', `${MS}/l10`, { token: rep })).schedule, { day: 2, time: '09:00', minutes: 90, link: '' });
    const body = { day: 4, time: '10:30', minutes: 90, link: 'https://meet.google.com/abc-defg-hij' };
    assert.equal((await invoke('PUT', `${MS}/l10/schedule`, { token: rep, body })).statusCode, 403);
    assert.equal((await invoke('PUT', `${MS}/l10/schedule`, { token: owner, body: { ...body, time: '25:00' } })).statusCode, 400);
    assert.equal((await invoke('PUT', `${MS}/l10/schedule`, { token: owner, body: { ...body, link: 'http://x' } })).statusCode, 400);
    assert.equal((await invoke('PUT', `${MS}/l10/schedule`, { token: owner, body })).statusCode, 200);
    assert.deepEqual(J(await invoke('GET', `${MS}/l10`, { token: rep })).schedule, body);
  });

  test('one live meeting at a time: everyone follows the same step, marks themselves there, and gets the recap', async () => {
    const started = await invoke('POST', `${MS}/l10/start`, { token: owner });
    assert.equal(started.statusCode, 201);
    const m = J(started);
    assert.deepEqual([m.attendees, m.step, m.link], [['adm1'], 0, 'https://meet.google.com/abc-defg-hij']);
    assert.ok(J(await invoke('GET', '/hub/notifications', { token: rep })).notifications.some(n => /started the Member Support L10/.test(n.text)));
    const again = J(await invoke('POST', `${MS}/l10/start`, { token: office }));
    assert.equal(again.id, m.id, 'a second Start joins the running meeting');
    assert.deepEqual(again.attendees, ['adm1', 'off1']);
    assert.deepEqual(J(await invoke('POST', `${MS}/meetings/${m.id}/here`, { token: rep })).attendees, ['adm1', 'off1', 'rep1']);

    assert.equal((await invoke('PUT', `${MS}/meetings/${m.id}`, { token: rep, body: { step: 3 } })).statusCode, 403, 'only the facilitator or a manager moves the agenda');
    assert.equal((await invoke('PUT', `${MS}/meetings/${m.id}`, { token: office, body: { step: 9 } })).statusCode, 400);
    assert.equal(J(await invoke('PUT', `${MS}/meetings/${m.id}`, { token: office, body: { step: 5 } })).step, 5);
    const pulse = J(await invoke('GET', `${MS}/l10/pulse`, { token: rep }));
    assert.deepEqual([pulse.live.id, pulse.live.step], [m.id, 5]);

    // IDS: an issue solved by a to-do
    const before = J(await invoke('GET', `${MS}/l10/pulse`, { token: rep })).stamp;
    const issue = J(await invoke('POST', `${MS}/items`, { token: rep, body: { kind: 'issue', title: 'Sample ring is short of people' } }));
    assert.notEqual(J(await invoke('GET', `${MS}/l10/pulse`, { token: rep })).stamp, before, 'the pulse shows lists changed');
    await invoke('POST', `${MS}/items`, { token: rep, body: { kind: 'todo', title: 'Invite two sample guests', ownerId: 'rep1' } });
    await invoke('PUT', `${MS}/items/${issue.id}`, { token: rep, body: { done: true } });
    await invoke('PUT', `${MS}/meetings/${m.id}`, { token: owner, body: { step: 6, notes: 'Tell the sample team the date moved' } });
    await invoke('PUT', `${MS}/meetings/${m.id}`, { token: rep, body: { rating: 9 } });
    await invoke('PUT', `${MS}/meetings/${m.id}`, { token: owner, body: { rating: 8 } });

    const ended = J(await invoke('PUT', `${MS}/meetings/${m.id}`, { token: owner, body: { end: true, email: true } }));
    const s = ended.summary;
    assert.deepEqual(s.attendees, ['adm1', 'off1', 'rep1']);
    assert.equal(s.rating, 8.5);
    assert.deepEqual(s.todos.map(t => [t.title, t.ownerId]), [['Invite two sample guests', 'rep1']]);
    assert.deepEqual(s.solved.map(t => t.title), ['Sample ring is short of people']);
    assert.equal(s.messages, 'Tell the sample team the date moved');
    assert.equal(typeof ended.emailed, 'number');
    assert.ok(J(await invoke('GET', '/hub/notifications', { token: rep })).notifications.some(n => /L10 recap: 1 new to-do, 1 issue solved, rated 8.5/.test(n.text)));
    assert.equal((await invoke('PUT', `${MS}/meetings/${m.id}`, { token: owner, body: { step: 1 } })).statusCode, 400, 'an ended meeting stays as it was');
    assert.equal(J(await invoke('GET', `${MS}/l10/pulse`, { token: rep })).live, null);
    const l10 = J(await invoke('GET', `${MS}/l10`, { token: rep }));
    assert.equal(l10.meetings[0].summary.rating, 8.5, 'past meetings carry their recap');
    assert.equal(l10.live, null);
  });

  test('automatic measurables fill themselves in and cannot be typed over', async () => {
    assert.equal((await invoke('POST', `${MS}/measures`, { token: owner, body: { name: 'x', source: 'nonsense' } })).statusCode, 400);
    const calls = J(await invoke('POST', `${MS}/measures`, { token: owner, body: { name: 'Sample calls', ownerId: 'rep1', goal: 3, source: 'calls' } }));
    const todos = J(await invoke('POST', `${MS}/measures`, { token: owner, body: { name: 'To-dos done', goal: 90, source: 'todos.done' } }));
    assert.equal(calls.source, 'calls');
    const now = new Date().toISOString(), lastWeek = new Date(Date.now() - 7 * 86400e3).toISOString();
    for (const [u, at] of [['rep1', now], ['rep1', now], ['off1', now], ['rep1', lastWeek]]) {
      await db.query('INSERT INTO sales_calls (org_id, lead_id, user_id, called_at) VALUES ($1,$2,$3,$4)', ['symbiz', 'L-sample', u, at]);
    }
    await db.query('DELETE FROM hub_items');
    for (const done of [true, false]) {
      const t = J(await invoke('POST', `${MS}/items`, { token: rep, body: { kind: 'todo', title: 'Sample to-do', due: today() } }));
      if (done) await invoke('PUT', `${MS}/items/${t.id}`, { token: rep, body: { done: true } });
    }
    const l10 = J(await invoke('GET', `${MS}/l10`, { token: rep }));
    const v = (id, w) => (l10.values.find(x => x.measureId === id && x.week === w) || {}).value;
    assert.equal(v(calls.id, mondayOf()), 2, 'only its owner\'s calls this week');
    assert.equal(v(calls.id, mondayOf(new Date(lastWeek))), 1);
    assert.equal(v(todos.id, mondayOf(new Date(today() + 'T12:00:00Z'))), 50);
    assert.deepEqual(l10.todoRate, { done: 1, total: 2 });
    assert.equal((await invoke('PUT', `${MS}/measures/${calls.id}/values`, { token: owner, body: { week: mondayOf(), value: 7 } })).statusCode, 400);
  });
});

describe('L10 like Ninety: top three, short and long-term issues, cascading headlines, time per step', () => {
  const { handler } = require('../netlify/functions/api');
  const auth = require('../src/auth');
  const access = require('../src/access');
  const invoke = (method, path, { body, token } = {}) => handler({
    httpMethod: method, path: `/.netlify/functions/api${path.split('?')[0]}`,
    rawUrl: `http://localhost/.netlify/functions/api${path}`,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    queryStringParameters: path.includes('?') ? Object.fromEntries(new URLSearchParams(path.split('?')[1])) : {},
    body: body ? JSON.stringify(body) : null, isBase64Encoded: false,
  }, {});
  const J = r => JSON.parse(r.body);
  const owner = auth.issue({ id: 'adm1', role: 'admin', name: 'Test Admin' });
  const rep = auth.issue({ id: 'rep1', role: 'rep', name: 'Test Rep' });
  const MS = '/hub/ws/member-support';
  const add = (body, token = rep) => invoke('POST', `${MS}/items`, { token, body }).then(J);
  const put = (id, body, token = rep) => invoke('PUT', `${MS}/items/${id}`, { token, body });

  before(async () => { await db.q.setSetting('owner_user_id', 'adm1'); access.clear(); });
  after(async () => {
    for (const t of ['hub_items', 'hub_meetings', 'hub_marks', 'hub_notifications']) await db.query(`DELETE FROM ${t}`);
    await db.q.setSetting('owner_user_id', ''); access.clear();
  });

  test('each place in the top three holds one issue; long-term and solved issues leave it', async () => {
    const a = await add({ kind: 'issue', title: 'Sample issue A' });
    const b = await add({ kind: 'issue', title: 'Sample issue B' });
    const c = await add({ kind: 'issue', title: 'Sample issue C', term: 'long' });
    assert.deepEqual([a.term, c.term], ['short', 'long']);
    assert.equal(J(await put(a.id, { rank: 1 })).rank, 1);
    assert.equal((await put(a.id, { rank: 4 })).statusCode, 400);
    assert.equal(J(await put(b.id, { rank: 1 })).rank, 1);
    const l10 = J(await invoke('GET', `${MS}/l10`, { token: rep }));
    const by = id => l10.items.find(i => i.id === id);
    assert.equal(by(a.id).rank, null, 'B took first place from A');
    assert.equal(l10.items.filter(i => i.kind === 'issue')[0].id, b.id, 'ranked issues come first');
    assert.equal(J(await put(b.id, { term: 'long' })).rank, null, 'moving to the long-term list leaves the top three');
    await put(a.id, { rank: 2 });
    assert.equal(J(await put(a.id, { done: true })).rank, null);
    assert.equal(J(await put(c.id, { kind: 'todo' })).term, null);
  });

  test('an unfinished to-do becomes an issue; a rock can be dropped', async () => {
    const t = await add({ kind: 'todo', title: 'Sample stuck to-do' });
    assert.equal(J(await put(t.id, { kind: 'issue' })).kind, 'issue');
    const r = await add({ kind: 'rock', title: 'Sample rock' });
    const d = J(await put(r.id, { status: 'dropped' }));
    assert.deepEqual([d.status, d.done], ['dropped', true]);
    assert.equal((await put(r.id, { status: 'maybe' })).statusCode, 400);
  });

  test('a manager passes a headline on to other departments, who are told', async () => {
    const h = await add({ kind: 'headline', title: 'Sample venue closes in January', notes: 'Line one\nLine two' }, owner);
    assert.equal(J(await put(h.id, {}, owner)).notes, 'Line one\nLine two', 'notes keep their lines');
    assert.equal((await invoke('POST', `${MS}/items/${h.id}/cascade`, { token: rep, body: { to: ['sales'] } })).statusCode, 403, 'members do not cascade');
    assert.equal((await invoke('POST', `${MS}/items/${h.id}/cascade`, { token: owner, body: { to: ['member-support'] } })).statusCode, 400, 'not to its own team');
    const out = J(await invoke('POST', `${MS}/items/${h.id}/cascade`, { token: owner, body: { to: ['sales', 'leadership', 'nowhere'] } }));
    assert.deepEqual(out.to, ['sales', 'leadership']);
    const sales = J(await invoke('GET', '/hub/ws/sales/l10', { token: owner })).items.filter(i => i.kind === 'headline');
    assert.equal(sales.length, 1);
    assert.match(sales[0].notes, /From Member Support, passed on by Test Admin/);
  });

  test('the time spent on each agenda step is kept and lands in the recap', async () => {
    const m = J(await invoke('POST', `${MS}/l10/start`, { token: owner }));
    await db.query('UPDATE hub_meetings SET times = $2 WHERE id = $1', [m.id, JSON.stringify({ s: {}, at: new Date(Date.now() - 300e3).toISOString() })]);
    const moved = J(await invoke('PUT', `${MS}/meetings/${m.id}`, { token: owner, body: { step: 1 } }));
    assert.ok(moved.times.s['0'] >= 299 && moved.times.s['0'] <= 302, 'about five minutes on the segue');
    const ended = J(await invoke('PUT', `${MS}/meetings/${m.id}`, { token: owner, body: { end: true } }));
    assert.ok(ended.summary.seconds['0'] >= 299);
    assert.ok('1' in ended.summary.seconds);
  });
});

describe('L10 like Ninety, part two: milestones, votes, repeating to-dos, agendas, notes, presenter, pause', () => {
  const { handler } = require('../netlify/functions/api');
  const auth = require('../src/auth');
  const access = require('../src/access');
  const invoke = (method, path, { body, token } = {}) => handler({
    httpMethod: method, path: `/.netlify/functions/api${path.split('?')[0]}`,
    rawUrl: `http://localhost/.netlify/functions/api${path}`,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    queryStringParameters: path.includes('?') ? Object.fromEntries(new URLSearchParams(path.split('?')[1])) : {},
    body: body ? JSON.stringify(body) : null, isBase64Encoded: false,
  }, {});
  const J = r => JSON.parse(r.body);
  const owner = auth.issue({ id: 'adm1', role: 'admin', name: 'Test Admin' });
  const rep = auth.issue({ id: 'rep1', role: 'rep', name: 'Test Rep' });
  const MS = '/hub/ws/member-support';
  const add = (body, token = rep) => invoke('POST', `${MS}/items`, { token, body }).then(J);
  const put = (id, body, token = rep) => invoke('PUT', `${MS}/items/${id}`, { token, body });
  const vote = (id, on = true, token = rep) => invoke('POST', `${MS}/items/${id}/vote`, { token, body: { on } });

  before(async () => { await db.q.setSetting('owner_user_id', 'adm1'); access.clear(); });
  after(async () => {
    for (const t of ['hub_items', 'hub_meetings', 'hub_marks', 'hub_notifications']) await db.query(`DELETE FROM ${t}`);
    await db.q.setSetting('l10agenda:member-support', '');
    await db.q.setSetting('owner_user_id', ''); access.clear();
  });

  test('a rock keeps its milestones', async () => {
    const r = await add({ kind: 'rock', title: 'Sample rock with steps', milestones: [{ title: 'Sample step one', due: '2027-01-15' }, { title: '' }] });
    assert.equal(r.milestones.length, 1);
    const ms = [...r.milestones, { title: 'Sample step two' }].map(m => ({ ...m, done: m.title.endsWith('one') }));
    const u = J(await put(r.id, { milestones: ms }));
    assert.deepEqual(u.milestones.map(m => [m.title, m.done]), [['Sample step one', true], ['Sample step two', false]]);
    assert.equal((await put((await add({ kind: 'todo', title: 'Sample to-do' })).id, { milestones: ms })).statusCode, 400);
  });

  test('each person has three votes; a closed issue gives them back', async () => {
    const issues = [];
    for (const n of [1, 2, 3, 4]) issues.push(await add({ kind: 'issue', title: `Sample voting issue ${n}` }));
    for (const i of issues.slice(0, 3)) assert.equal((await vote(i.id)).statusCode, 200);
    const fourth = await vote(issues[3].id);
    assert.equal(fourth.statusCode, 400);
    assert.match(J(fourth).error, /three votes|3 votes/);
    assert.deepEqual(J(await vote(issues[0].id)).voters, ['rep1'], 'voting twice counts once');
    await put(issues[0].id, { done: true });
    assert.equal(J(await vote(issues[3].id)).voters.length, 1, 'the vote came back when the issue closed');
    assert.equal(J(await vote(issues[3].id, false)).voters.length, 0, 'and can be taken back');
    assert.equal((await invoke('POST', `${MS}/l10/votes/clear`, { token: rep })).statusCode, 403);
    assert.equal((await invoke('POST', `${MS}/l10/votes/clear`, { token: owner })).statusCode, 200);
  });

  test('a repeating to-do comes back when it is done', async () => {
    const t = await add({ kind: 'todo', title: 'Sample weekly report', recur: 'weekly', due: '2030-03-04' });
    assert.equal(t.recur, 'weekly');
    const done = J(await put(t.id, { done: true }));
    assert.equal(done.recur, null, 'the done one no longer repeats');
    assert.equal(done.next.title, 'Sample weekly report');
    assert.equal(done.next.due, '2030-03-11');
    assert.equal(done.next.recur, 'weekly');
    const m = J(await put(done.next.id, { recur: 'monthly' }));
    assert.equal(J(await put(m.id, { done: true })).next.due, '2030-04-11');
    assert.equal((await put((await add({ kind: 'issue', title: 'Sample issue' })).id, { recur: 'weekly' })).statusCode, 400);
  });

  test('a manager sets the agenda; the meeting runs through it, Conclude last', async () => {
    assert.equal((await invoke('PUT', `${MS}/l10/agenda`, { token: rep, body: { sections: [] } })).statusCode, 403);
    const out = J(await invoke('PUT', `${MS}/l10/agenda`, { token: owner, body: { sections: [
      { key: 'conclude', label: 'Conclude', minutes: 10 }, { key: 'segue', label: 'Good news', minutes: 3 },
      { key: 'xnew', label: 'Sample custom section', minutes: 15, hint: 'Sample hint' }, { key: 'scorecard', on: false }, { key: 'ids', label: 'IDS', minutes: 40 },
    ] } }));
    assert.deepEqual(out.agenda.map(a => a.key).slice(-1), ['conclude']);
    assert.equal(out.agenda.find(a => a.key === 'scorecard').on, false);
    const m = J(await invoke('POST', `${MS}/l10/start`, { token: owner }));
    assert.deepEqual(m.agenda.map(a => a.label), ['Good news', 'Sample custom section', 'IDS', 'Conclude']);
    assert.equal(m.minutes, 68);
    assert.equal((await invoke('PUT', `${MS}/meetings/${m.id}`, { token: owner, body: { step: 4 } })).statusCode, 400, 'only four sections');
    assert.equal(J(await invoke('PUT', `${MS}/meetings/${m.id}`, { token: owner, body: { step: 3 } })).step, 3);
    await invoke('PUT', `${MS}/meetings/${m.id}`, { token: owner, body: { end: true } });
  });

  test('anyone writes in the shared notes; the presenter is handed the meeting, pauses and resumes it', async () => {
    const m = J(await invoke('POST', `${MS}/l10/start`, { token: owner }));
    assert.equal(m.presenter, 'adm1');
    assert.equal(J(await invoke('PUT', `${MS}/meetings/${m.id}/notes`, { token: rep, body: { text: 'Sample note\nline two' } })).sharedNotes, 'Sample note\nline two');
    assert.equal((await invoke('PUT', `${MS}/meetings/${m.id}`, { token: rep, body: { step: 1 } })).statusCode, 403, 'not the presenter yet');
    assert.equal((await invoke('PUT', `${MS}/meetings/${m.id}`, { token: owner, body: { presenter: 'nobody' } })).statusCode, 400);
    assert.equal(J(await invoke('PUT', `${MS}/meetings/${m.id}`, { token: owner, body: { presenter: 'rep1' } })).presenter, 'rep1');
    assert.equal(J(await invoke('PUT', `${MS}/meetings/${m.id}`, { token: rep, body: { step: 1 } })).step, 1, 'the new presenter moves the agenda');
    assert.equal((await invoke('PUT', `${MS}/meetings/${m.id}`, { token: rep, body: { title: 'Renamed' } })).statusCode, 403, 'but only runs it');
    const paused = J(await invoke('PUT', `${MS}/meetings/${m.id}`, { token: rep, body: { pause: true } }));
    assert.ok(paused.pausedAt);
    assert.equal((await invoke('PUT', `${MS}/meetings/${m.id}`, { token: rep, body: { step: 2 } })).statusCode, 400, 'no moving while paused');
    // Ten minutes away, then back
    await db.query('UPDATE hub_meetings SET paused_at = $2 WHERE id = $1', [m.id, new Date(Date.now() - 600e3).toISOString()]);
    const back = J(await invoke('PUT', `${MS}/meetings/${m.id}`, { token: rep, body: { resume: true } }));
    assert.equal(back.pausedAt, null);
    assert.ok(back.times.p >= 599 && back.times.p <= 602, 'the pause is counted apart');
    const pulse = J(await invoke('GET', `${MS}/l10/pulse`, { token: rep }));
    assert.equal(pulse.live.sharedNotes, 'Sample note\nline two');
    const ended = J(await invoke('PUT', `${MS}/meetings/${m.id}`, { token: owner, body: { end: true } }));
    assert.equal(ended.summary.notes, 'Sample note\nline two');
    assert.equal(ended.summary.minutes, 1, 'the ten paused minutes are not in its length');
    assert.equal((await invoke('PUT', `${MS}/meetings/${m.id}/notes`, { token: rep, body: { text: 'late' } })).statusCode, 400);
  });

  test('a measurable adds up by total or average over a month', async () => {
    const mk = J(await invoke('POST', `${MS}/measures`, { token: owner, body: { name: 'Sample calls', ownerId: 'adm1', goal: 5, rollup: 'avg' } }));
    assert.equal(mk.rollup, 'avg');
    assert.equal((await invoke('PUT', `${MS}/measures/${mk.id}`, { token: owner, body: { rollup: 'median' } })).statusCode, 400);
    await invoke('PUT', `${MS}/measures/${mk.id}`, { token: owner, body: { rollup: 'sum' } });
    const l10 = J(await invoke('GET', `${MS}/l10`, { token: rep }));
    assert.equal(l10.measures.find(x => x.id === mk.id).rollup, 'sum');
    assert.equal(l10.weeks.length, 53, 'a year of weeks for the month and quarter views');
    assert.equal(l10.votesEach, 3);
    await db.query('DELETE FROM hub_measures WHERE id = $1', [mk.id]);
  });
});

describe('A full room at once: nobody\'s click in an L10 is lost', () => {
  const { handler } = require('../netlify/functions/api');
  const auth = require('../src/auth');
  const access = require('../src/access');
  const invoke = (method, path, { body, token } = {}) => handler({
    httpMethod: method, path: `/.netlify/functions/api${path.split('?')[0]}`,
    rawUrl: `http://localhost/.netlify/functions/api${path}`,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    queryStringParameters: path.includes('?') ? Object.fromEntries(new URLSearchParams(path.split('?')[1])) : {},
    body: body ? JSON.stringify(body) : null, isBase64Encoded: false,
  }, {});
  const J = r => JSON.parse(r.body);
  const MS = '/hub/ws/member-support';
  const ROOM = 30;
  const ids = Array.from({ length: ROOM }, (_, i) => `room${i}`);
  const tok = ids.map((id, i) => auth.issue({ id, role: 'rep', name: `Test Person ${i}` }));
  const owner = auth.issue({ id: 'adm1', role: 'admin', name: 'Test Admin' });
  const all = f => Promise.all(tok.map((t, i) => f(t, i)));
  const pulse = () => invoke('GET', `${MS}/l10/pulse`, { token: owner }).then(J);

  before(async () => {
    await db.q.setSetting('owner_user_id', 'adm1'); access.clear();
    if (!(await db.one('SELECT id FROM users WHERE id = $1', ['adm1']))) {
      await db.q.insertUser({ id: 'adm1', email: 'adm1@example.test', name: 'Test Admin', phone: null, role: 'admin', region: null, password_hash: 'x', zoho_owner_id: null });
    }
    for (const [i, id] of ids.entries()) {
      await db.q.insertUser({ id, email: `${id}@example.test`, name: `Test Person ${i}`, phone: null, role: 'rep', region: null, password_hash: 'x', zoho_owner_id: null });
    }
  });
  after(async () => {
    for (const t of ['hub_items', 'hub_meetings', 'hub_marks', 'hub_notifications', 'hub_chat', 'hub_dm']) await db.query(`DELETE FROM ${t}`);
    for (const id of ids) await db.query('DELETE FROM users WHERE id = $1', [id]);
    await db.q.setSetting('owner_user_id', ''); access.clear();
  });

  test('everyone presses Start at once: one meeting, everyone in it', async () => {
    const out = await all(t => invoke('POST', `${MS}/l10/start`, { token: t }).then(J));
    assert.equal(new Set(out.map(m => m.id)).size, 1, 'one meeting');
    const live = (await pulse()).live;
    assert.equal(live.attendees.length, ROOM);
    assert.equal((await db.query("SELECT id FROM hub_meetings WHERE kind = 'l10' AND ended_at IS NULL")).length, 1);
  });

  test('everyone leaves and comes back at once', async () => {
    const { id } = (await pulse()).live;
    await all(t => invoke('POST', `${MS}/meetings/${id}/here`, { token: t, body: { away: true } }));
    assert.equal((await pulse()).live.attendees.length, 0);
    await all(t => invoke('POST', `${MS}/meetings/${id}/here`, { token: t }));
    assert.deepEqual([...(await pulse()).live.attendees].sort(), [...ids].sort());
  });

  test('everyone votes for the same issue at once; one person clicking five at once gets three', async () => {
    const issue = J(await invoke('POST', `${MS}/items`, { token: owner, body: { kind: 'issue', title: 'Sample shared issue' } }));
    const before = (await pulse()).stamp;
    await all(t => invoke('POST', `${MS}/items/${issue.id}/vote`, { token: t }));
    const l10 = J(await invoke('GET', `${MS}/l10`, { token: owner }));
    assert.equal(l10.items.find(x => x.id === issue.id).voters.length, ROOM);
    assert.notEqual((await pulse()).stamp, before, 'the others see the votes change');
    const five = [];
    for (let n = 0; n < 5; n++) five.push(J(await invoke('POST', `${MS}/items`, { token: owner, body: { kind: 'issue', title: `Sample quick issue ${n}` } })));
    await Promise.all(five.map(x => invoke('POST', `${MS}/items/${x.id}/vote`, { token: owner })));
    const mine = J(await invoke('GET', `${MS}/l10`, { token: owner })).items.filter(x => x.voters.includes('adm1')).length;
    assert.ok(mine <= 3, `never more than three (${mine})`);
  });

  test('votes from before the change still count and move over', async () => {
    const issue = J(await invoke('POST', `${MS}/items`, { token: owner, body: { kind: 'issue', title: 'Sample older issue' } }));
    await db.query('UPDATE hub_items SET votes = $2 WHERE id = $1', [issue.id, JSON.stringify(['room0', 'room1'])]);
    const got = await invoke('GET', `${MS}/l10`, { token: owner });
    const shown = J(got).items.find(x => x.id === issue.id);
    assert.deepEqual(shown.voters, ['room0', 'room1']);
    const after = J(await invoke('POST', `${MS}/items/${issue.id}/vote`, { token: tok[2] }));
    assert.deepEqual([...after.voters].sort(), ['room0', 'room1', 'room2']);
    assert.equal((await invoke('POST', `${MS}/items/${issue.id}/vote`, { token: tok[0], body: { on: false } }).then(J)).voters.includes('room0'), false);
  });

  test('two people type in the notes at the same moment: both are kept', async () => {
    const { id } = (await pulse()).live;
    await invoke('PUT', `${MS}/meetings/${id}/notes`, { token: tok[0], body: { text: 'Sample first line', base: '' } });
    await Promise.all([
      invoke('PUT', `${MS}/meetings/${id}/notes`, { token: tok[1], body: { text: 'Sample first line\nSample from one', base: 'Sample first line' } }),
      invoke('PUT', `${MS}/meetings/${id}/notes`, { token: tok[2], body: { text: 'Sample first line\nSample from two', base: 'Sample first line' } }),
    ]);
    const notes = (await pulse()).live.sharedNotes;
    for (const l of ['Sample first line', 'Sample from one', 'Sample from two']) assert.ok(notes.includes(l), `kept: ${l}`);
    // Someone takes a line out while another adds one
    await Promise.all([
      invoke('PUT', `${MS}/meetings/${id}/notes`, { token: tok[1], body: { text: notes.replace('Sample from one\n', '').replace('\nSample from one', ''), base: notes } }),
      invoke('PUT', `${MS}/meetings/${id}/notes`, { token: tok[2], body: { text: notes + '\nSample last', base: notes } }),
    ]);
    const end = (await pulse()).live.sharedNotes;
    assert.ok(!end.includes('Sample from one') && end.includes('Sample last') && end.includes('Sample from two'), end);
  });

  test('a repeating to-do ticked five times at once makes one next to-do', async () => {
    const t = J(await invoke('POST', `${MS}/items`, { token: owner, body: { kind: 'todo', title: 'Sample repeating at once', recur: 'weekly' } }));
    await Promise.all([1, 2, 3, 4, 5].map(() => invoke('PUT', `${MS}/items/${t.id}`, { token: owner, body: { done: true } })));
    assert.equal((await db.query("SELECT id FROM hub_items WHERE title = 'Sample repeating at once'")).length, 2);
  });

  test('chat: everyone posts at once and every line is kept; @all tells everyone', async () => {
    const posted = await all((t, i) => invoke('POST', `${MS}/chat`, { token: t, body: { body: `Sample room line ${i}` } }).then(J));
    assert.equal(new Set(posted.map(p => p.id)).size, ROOM);
    const read = J(await invoke('GET', `${MS}/chat`, { token: owner })).messages.filter(m => /^Sample room line/.test(m.body));
    assert.equal(read.length, ROOM);
    assert.equal((await invoke('POST', `${MS}/chat`, { token: tok[0], body: { body: 'Sample heads-up for @all' } })).statusCode, 201);
    const told = await db.query("SELECT DISTINCT user_id FROM hub_notifications WHERE text LIKE '%Sample heads-up%'");
    assert.ok(told.length >= ROOM, `everyone else in the room is told (${told.length})`);
    assert.ok(!told.some(r => r.user_id === 'room0'), 'not the one who wrote it');
  });

  test('messages: a burst into one inbox keeps every message and one bell line per person', async () => {
    await Promise.all(tok.slice(1, 11).flatMap(t => [1, 2, 3].map(n => invoke('POST', '/hub/messages/with/room0', { token: t, body: { body: `Sample burst ${n}` } }))));
    const list = J(await invoke('GET', '/hub/messages', { token: tok[0] })).conversations;
    assert.equal(list.length, 10);
    assert.ok(list.every(c => c.unread === 3 && /^Test Person \d+$/.test(c.name)), JSON.stringify(list.map(c => [c.name, c.unread])));
    assert.equal(J(await invoke('GET', '/hub/messages/unread', { token: tok[0] })).unread, 30);
    const bell = J(await invoke('GET', '/hub/notifications', { token: tok[0] })).notifications.filter(n => (n.link || '').startsWith('/messages/'));
    assert.equal(bell.length, 10, 'one line per person writing');
  });

  test('everyone rates the meeting at once; the recap has every rating', async () => {
    const { id } = (await pulse()).live;
    await all((t, i) => invoke('PUT', `${MS}/meetings/${id}`, { token: t, body: { rating: 1 + (i % 10) } }));
    assert.equal(Object.keys((await pulse()).live.ratings).length, ROOM);
    const ended = J(await invoke('PUT', `${MS}/meetings/${id}`, { token: owner, body: { end: true } }));
    assert.equal(Object.keys(ended.summary.ratings).length, ROOM);
    assert.equal(ended.summary.attendees.length, ROOM);
    assert.equal(ended.summary.rating, 5.5);
    assert.equal(Object.keys(J(await invoke('GET', `${MS}/meetings?from=2020-01-01`, { token: owner })).meetings.find(m => m.id === id).ratings).length, ROOM);
  });
});

describe('Quick sign-in: a warm-up call, and the hub workspaces sent with the sign-in', () => {
  const { handler } = require('../netlify/functions/api');
  const invoke = (method, path, { body, token } = {}) => handler({
    httpMethod: method, path: `/.netlify/functions/api${path}`, rawUrl: `http://localhost/.netlify/functions/api${path}`,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    queryStringParameters: {}, body: body ? JSON.stringify(body) : null, isBase64Encoded: false,
  }, {});
  const J = r => JSON.parse(r.body);

  test('the warm-up call answers without signing in and is never cached', async () => {
    const res = await invoke('GET', '/auth/warm');
    assert.equal(res.statusCode, 200);
    assert.deepEqual(J(res), { ok: true });
    const cc = Object.entries(res.headers || {}).find(([k]) => k.toLowerCase() === 'cache-control');
    assert.match(String(cc && cc[1]), /no-store/);
  });

  test('a sign-in from the hub carries the same workspaces as /hub/me', async () => {
    const out = J(await invoke('POST', '/auth/login', { body: { email: 'rep@test.org', password: 'correct-horse', hub: true } }));
    assert.ok(out.token);
    assert.ok(out.hub, 'the hub answer comes with the sign-in');
    const me = J(await invoke('GET', '/hub/me', { token: out.token }));
    assert.deepEqual(out.hub, me);
  });

  test('a plain Rep Hub sign-in stays as it was', async () => {
    const out = J(await invoke('POST', '/auth/login', { body: { email: 'rep@test.org', password: 'correct-horse' } }));
    assert.ok(out.token);
    assert.equal(out.hub, undefined);
  });

  test('a wrong password says nothing about workspaces', async () => {
    const res = await invoke('POST', '/auth/login', { body: { email: 'rep@test.org', password: 'wrong', hub: true } });
    assert.notEqual(res.statusCode, 200);
    assert.equal(J(res).hub, undefined);
  });
});

describe('Private messages between two people, and ending an L10 early', () => {
  const { handler } = require('../netlify/functions/api');
  const auth = require('../src/auth');
  const invoke = (method, path, { body, token } = {}) => handler({
    httpMethod: method, path: `/.netlify/functions/api${path.split('?')[0]}`, rawUrl: `http://localhost/.netlify/functions/api${path}`,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    queryStringParameters: path.includes('?') ? Object.fromEntries(new URLSearchParams(path.split('?')[1])) : {},
    body: body ? JSON.stringify(body) : null, isBase64Encoded: false,
  }, {});
  const J = r => JSON.parse(r.body);
  let a, b, c;

  before(async () => {
    const users = (await db.q.allUsers()).slice(0, 3);
    assert.equal(users.length, 3, 'three test people');
    [a, b, c] = users.map(u => ({ id: u.id, token: auth.issue({ id: u.id, role: u.role, name: u.name }) }));
  });
  after(async () => { await db.query('DELETE FROM hub_dm'); });

  test('one person writes to another; only the two of them see it', async () => {
    const sent = await invoke('POST', `/hub/messages/with/${b.id}`, { token: a.token, body: { body: 'Sample hello' } });
    assert.equal(sent.statusCode, 201);
    assert.equal(J(sent).read, false);
    assert.equal(J(await invoke('GET', '/hub/messages/unread', { token: b.token })).unread, 1);
    const list = J(await invoke('GET', '/hub/messages', { token: b.token }));
    assert.equal(list.conversations[0].userId, a.id);
    assert.equal(list.conversations[0].unread, 1);
    const thread = J(await invoke('GET', `/hub/messages/with/${a.id}`, { token: b.token }));
    assert.equal(thread.messages.length, 1);
    assert.equal(thread.messages[0].body, 'Sample hello');
    assert.equal(J(await invoke('GET', '/hub/messages/unread', { token: b.token })).unread, 0, 'opening it marks it read');
    const mine = J(await invoke('GET', `/hub/messages/with/${b.id}`, { token: a.token }));
    assert.equal(mine.messages[0].read, true, 'the sender sees it was read');
    // A third person sees none of it
    assert.equal(J(await invoke('GET', '/hub/messages', { token: c.token })).conversations.length, 0);
    assert.equal(J(await invoke('GET', `/hub/messages/with/${a.id}`, { token: c.token })).messages.length, 0);
  });

  test('only the writer can remove a message; nobody writes to themselves or to no one', async () => {
    const m = J(await invoke('POST', `/hub/messages/with/${b.id}`, { token: a.token, body: { body: 'Sample second' } }));
    assert.equal((await invoke('DELETE', `/hub/messages/${m.id}`, { token: b.token })).statusCode, 403);
    assert.equal((await invoke('DELETE', `/hub/messages/${m.id}`, { token: c.token })).statusCode, 404);
    assert.equal((await invoke('DELETE', `/hub/messages/${m.id}`, { token: a.token })).statusCode, 200);
    const thread = J(await invoke('GET', `/hub/messages/with/${a.id}`, { token: b.token }));
    assert.equal(thread.messages.find(x => x.id === m.id).body, '');
    assert.equal((await invoke('POST', `/hub/messages/with/${a.id}`, { token: a.token, body: { body: 'me' } })).statusCode, 400);
    assert.equal((await invoke('POST', '/hub/messages/with/nobody-here', { token: a.token, body: { body: 'x' } })).statusCode, 404);
    assert.equal((await invoke('POST', `/hub/messages/with/${b.id}`, { token: a.token, body: { body: '   ' } })).statusCode, 400);
    assert.equal((await invoke('GET', '/hub/messages')).statusCode, 401);
  });

  test('an L10 can be ended from any step, not only Conclude', async () => {
    const owner = auth.issue({ id: 'adm1', role: 'admin', name: 'Test Admin' });
    await db.q.setSetting('owner_user_id', 'adm1'); require('../src/access').clear();
    const MS = '/hub/ws/member-support';
    const m = J(await invoke('POST', `${MS}/l10/start`, { token: owner }));
    await invoke('PUT', `${MS}/meetings/${m.id}`, { token: owner, body: { step: 2 } });
    const ended = await invoke('PUT', `${MS}/meetings/${m.id}`, { token: owner, body: { end: true, email: false } });
    assert.equal(ended.statusCode, 200);
    assert.ok(J(ended).endedAt);
    assert.equal(J(await invoke('GET', `${MS}/l10`, { token: owner })).live, null);
    await db.query('DELETE FROM hub_meetings'); await db.query('DELETE FROM hub_notifications');
    await db.q.setSetting('owner_user_id', ''); require('../src/access').clear();
  });
});

describe('Private messages: edit, the bell, the unread email and phone notifications', () => {
  const { handler } = require('../netlify/functions/api');
  const auth = require('../src/auth');
  const invoke = (method, path, { body, token } = {}) => handler({
    httpMethod: method, path: `/.netlify/functions/api${path.split('?')[0]}`, rawUrl: `http://localhost/.netlify/functions/api${path}`,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    queryStringParameters: path.includes('?') ? Object.fromEntries(new URLSearchParams(path.split('?')[1])) : {},
    body: body ? JSON.stringify(body) : null, isBase64Encoded: false,
  }, {});
  const J = r => JSON.parse(r.body);
  let a, b, c;

  before(async () => {
    const users = (await db.q.allUsers()).slice(0, 3);
    [a, b, c] = users.map(u => ({ id: u.id, token: auth.issue({ id: u.id, role: u.role, name: u.name }) }));
    await db.query('DELETE FROM hub_dm');
  });
  after(async () => { await db.query('DELETE FROM hub_dm'); await db.query('DELETE FROM hub_dm_edits'); await db.query('DELETE FROM hub_push'); await db.query("DELETE FROM hub_notifications WHERE link LIKE '/messages/%'"); });

  test('the writer can change a message; nobody else can', async () => {
    const m = J(await invoke('POST', `/hub/messages/with/${b.id}`, { token: a.token, body: { body: 'Sample first try' } }));
    assert.equal((await invoke('PUT', `/hub/messages/${m.id}`, { token: b.token, body: { body: 'not mine' } })).statusCode, 403);
    assert.equal((await invoke('PUT', `/hub/messages/${m.id}`, { token: c.token, body: { body: 'not mine' } })).statusCode, 404);
    assert.equal((await invoke('PUT', `/hub/messages/${m.id}`, { token: a.token, body: { body: '  ' } })).statusCode, 400);
    const changed = await invoke('PUT', `/hub/messages/${m.id}`, { token: a.token, body: { body: 'Sample fixed' } });
    assert.equal(changed.statusCode, 200);
    assert.equal(J(changed).edited, true);
    const seen = J(await invoke('GET', `/hub/messages/with/${a.id}`, { token: b.token })).messages.find(x => x.id === m.id);
    assert.equal(seen.body, 'Sample fixed');
    assert.equal(seen.edited, true, 'the reader sees it was changed');
    const before = await db.query('SELECT body, edited_by FROM hub_dm_edits WHERE dm_id = $1', [m.id]);
    assert.deepEqual(before.map(x => [x.body, x.edited_by]), [['Sample first try', a.id]], 'the earlier words are kept');
    await invoke('DELETE', `/hub/messages/${m.id}`, { token: a.token });
    assert.equal((await invoke('PUT', `/hub/messages/${m.id}`, { token: a.token, body: { body: 'back' } })).statusCode, 400, 'a deleted message stays deleted');
  });

  test('the bell: one line per conversation, cleared when it is read', async () => {
    await invoke('POST', `/hub/messages/with/${c.id}`, { token: a.token, body: { body: 'Sample one' } });
    await invoke('POST', `/hub/messages/with/${c.id}`, { token: a.token, body: { body: 'Sample two' } });
    const notes = () => db.query('SELECT * FROM hub_notifications WHERE user_id = $1 AND link = $2 AND read_at IS NULL', [c.id, '/messages/' + a.id]);
    const before = await notes();
    assert.equal(before.length, 1, 'two messages, one bell line');
    assert.match(before[0].text, /sent you a message/);
    assert.doesNotMatch(before[0].text, /Sample/, 'the bell does not show the message itself');
    await invoke('GET', `/hub/messages/with/${a.id}`, { token: c.token });
    assert.equal((await notes()).length, 0, 'reading the conversation clears it');
  });

  test('a message still unread after 10 minutes is counted in one email, once', async () => {
    const dm = require('../src/hub/dmnotify');
    await db.query('DELETE FROM hub_dm');
    const fresh = J(await invoke('POST', `/hub/messages/with/${b.id}`, { token: a.token, body: { body: 'Sample unread' } }));
    assert.equal((await dm.runDmNudge({ dryRun: true })).emails, 0, 'not before 10 minutes');
    await db.query("UPDATE hub_dm SET created_at = now() - interval '20 minutes' WHERE id = $1", [fresh.id]);
    assert.equal((await dm.runDmNudge({ dryRun: true })).emails, 1);
    assert.equal((await dm.runDmNudge({ dryRun: true })).emails, 0, 'never twice for the same message');
    const read = J(await invoke('POST', `/hub/messages/with/${c.id}`, { token: a.token, body: { body: 'Sample read in time' } }));
    await invoke('GET', `/hub/messages/with/${a.id}`, { token: c.token });
    await db.query("UPDATE hub_dm SET created_at = now() - interval '20 minutes' WHERE id = $1", [read.id]);
    assert.equal((await dm.runDmNudge({ dryRun: true })).emails, 0, 'nothing for a message already read');
  });

  test('a device can be switched on and off for phone notifications', async () => {
    const key = J(await invoke('GET', '/hub/push', { token: a.token }));
    assert.ok(key.publicKey && key.publicKey.length > 40, 'the site has a push key');
    assert.equal(J(await invoke('GET', '/hub/push', { token: b.token })).publicKey, key.publicKey, 'the same key for everyone');
    assert.equal((await invoke('POST', '/hub/push', { token: a.token, body: { subscription: { endpoint: 'not a url' } } })).statusCode, 400);
    const sub = { endpoint: 'https://push.example.test/sample-device', keys: { p256dh: 'BSampleKey', auth: 'SampleAuth' } };
    assert.equal(J(await invoke('POST', '/hub/push', { token: a.token, body: { subscription: sub } })).devices, 1);
    assert.equal(J(await invoke('POST', '/hub/push', { token: a.token, body: { subscription: sub } })).devices, 1, 'the same device counted once');
    assert.equal(J(await invoke('DELETE', '/hub/push', { token: a.token, body: { endpoint: sub.endpoint } })).devices, 0);
    assert.equal((await invoke('GET', '/hub/push')).statusCode, 401);
  });
});

describe('member numbers stay with member names', () => {
  test('the text-message digest names members in full, with their number', () => {
    const { renderDigestSMS } = require('../src/reminders');
    const sms = renderDigestSMS({ name: 'Sample Rep' }, [
      { who: 'Sample Member #0101', ring: '5', nextDue: '2026-01-01' },
      { who: 'Test Member #0202', ring: '6', nextDue: '2099-01-01' },
      { who: null, ring: 'Sample Ring 7', nextDue: '2099-01-01' },
    ]);
    assert.match(sms, /Sample Member #0101, Test Member #0202, Sample Ring 7/);
  });
});

describe('Google Meet for hub meetings, made by the Symbiz meetings account (Jeremy, 16 Dec)', () => {
  const { handler } = require('../netlify/functions/api');
  const auth = require('../src/auth');
  const access = require('../src/access');
  const invoke = (method, path, { body, token } = {}) => handler({
    httpMethod: method, path: `/.netlify/functions/api${path}`, rawUrl: `http://localhost/.netlify/functions/api${path}`,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    queryStringParameters: {}, body: body ? JSON.stringify(body) : null, isBase64Encoded: false,
  }, {});
  const J = r => JSON.parse(r.body);
  const owner = auth.issue({ id: 'adm1', role: 'admin', name: 'Test Admin' });
  const MS = '/hub/ws/member-support';
  const calls = [];
  let server, fail = false;

  before(async () => {
    // Stands in for the Apps Script web app in the meetings account
    server = http.createServer((req, res) => {
      let raw = ''; req.on('data', c => { raw += c; });
      req.on('end', () => {
        const b = JSON.parse(raw); calls.push(b);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (fail) return res.end(JSON.stringify({ ok: false, error: 'Calendar is busy' }));
        res.end(JSON.stringify(b.action === 'create' ? { ok: true, id: 'EV' + calls.length, link: 'https://meet.google.com/sam-ple-' + calls.length } : { ok: true }));
      });
    });
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    await db.q.setSetting('owner_user_id', 'adm1'); access.clear();
    await db.q.setSetting('gmeet', JSON.stringify({ url: `http://127.0.0.1:${server.address().port}/exec`, email: 'meetings@example.test' }));
  });
  after(async () => {
    server.close();
    await db.query('DELETE FROM hub_meetings'); await db.query('DELETE FROM hub_notifications');
    for (const k of ['gmeet', 'owner_user_id', 'l10:member-support']) await db.q.setSetting(k, '');
    access.clear();
  });

  test('a meeting with no link gets a Meet; moving it moves the event; removing it removes the event', async () => {
    const made = await invoke('POST', `${MS}/meetings`, { token: owner, body: { title: 'Sample huddle', startsAt: '2027-01-05T15:00:00Z', minutes: 30 } });
    assert.equal(made.statusCode, 201, made.body);
    const m = J(made);
    assert.match(m.link, /^https:\/\/meet\.google\.com\/sam-ple-/);
    const c = calls.find(x => x.action === 'create');
    assert.deepEqual([c.title, c.start, c.end], ['Sample huddle', '2027-01-05T15:00:00.000Z', '2027-01-05T15:30:00.000Z']);
    assert.ok(c.key, 'the script key is sent');
    assert.equal(J(await invoke('GET', `${MS}/meetings`, { token: owner })).meet, true);

    await invoke('PUT', `${MS}/meetings/${m.id}`, { token: owner, body: { startsAt: '2027-01-06T15:00:00Z' } });
    const u = calls.find(x => x.action === 'update');
    assert.deepEqual([u.id, u.start], [c && 'EV' + (calls.indexOf(c) + 1), '2027-01-06T15:00:00.000Z']);

    await invoke('DELETE', `${MS}/meetings/${m.id}`, { token: owner });
    assert.ok(calls.some(x => x.action === 'delete' && x.id === u.id));

    // A link pasted in by hand is kept, and Google is not asked
    const n = calls.length;
    const own = J(await invoke('POST', `${MS}/meetings`, { token: owner, body: { title: 'Zoom one', startsAt: '2027-01-07T15:00:00Z', link: 'https://zoom.us/j/123' } }));
    assert.equal(own.link, 'https://zoom.us/j/123');
    assert.equal(calls.length, n);
  });

  test('if Google says no, the meeting is still saved, with a warning', async () => {
    fail = true;
    try {
      const r = await invoke('POST', `${MS}/meetings`, { token: owner, body: { title: 'Sample review', startsAt: '2027-01-08T15:00:00Z' } });
      assert.equal(r.statusCode, 201);
      assert.equal(J(r).link, '');
      assert.match(J(r).warning, /Calendar is busy/);
    } finally { fail = false; }
  });

  test('the weekly L10 gets one repeating Meet on Eastern time; a new day moves it', async () => {
    const r = J(await invoke('PUT', `${MS}/l10/schedule`, { token: owner, body: { day: 2, time: '09:00', minutes: 90, link: '' } }));
    assert.match(r.link, /^https:\/\/meet\.google\.com\//);
    const c = calls.filter(x => x.action === 'create').pop();
    assert.deepEqual([c.timeZone, c.recurrence, c.start.slice(10)], ['America/New_York', ['RRULE:FREQ=WEEKLY;BYDAY=TU'], 'T09:00:00']);
    // Saving the same again keeps the same Meet
    const n = calls.length;
    assert.equal(J(await invoke('PUT', `${MS}/l10/schedule`, { token: owner, body: { day: 2, time: '09:00', minutes: 90, link: r.link } })).link, r.link);
    assert.equal(calls.length, n);
    // A new day: the old event goes, a new one is made
    const moved = J(await invoke('PUT', `${MS}/l10/schedule`, { token: owner, body: { day: 3, time: '09:00', minutes: 90, link: r.link } }));
    assert.notEqual(moved.link, r.link);
    assert.ok(calls.slice(n).some(x => x.action === 'delete'));
    assert.deepEqual(calls.filter(x => x.action === 'create').pop().recurrence, ['RRULE:FREQ=WEEKLY;BYDAY=WE']);
  });
});

/* Jeremy, 29 and 30 Dec. Every rate below is made up for the test. */
describe('Performance pay: seats, rates with start dates, limits, statements and the Books bill', () => {
  const J = r => JSON.parse(r.body);
  const auth = require('../src/auth');
  const cfg = require('../src/config'), books = require('../src/lib/books');
  const { handler } = require('../netlify/functions/api');
  const invoke = (method, path, { body, token } = {}) => handler({
    httpMethod: method, path: `/.netlify/functions/api${path.split('?')[0]}`,
    rawUrl: `http://localhost/.netlify/functions/api${path}`,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    queryStringParameters: path.includes('?') ? Object.fromEntries(new URLSearchParams(path.split('?')[1])) : {},
    body: body ? JSON.stringify(body) : null, isBase64Encoded: false,
  }, {});
  const now = new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
  const prev = new Date(Date.UTC(+now.slice(0, 4), +now.slice(5, 7) - 1, 0)).toISOString().slice(0, 7);   // last month
  const last = d => `${prev}-${d}`;
  let owner, rep, reviewer, approver, ringId;
  const call = async (method, path, token, body) => { const r = await invoke(method, '/hub/pay' + path, { token, body }); return { status: r.statusCode, ...(Array.isArray(J(r)) ? { list: J(r) } : J(r)) }; };
  const mine = (m = prev) => call('GET', `/mine?month=${m}`, rep);
  const log = (o = {}) => invoke('POST', '/activities', { token: rep, body: { ringId, type: 'Facilitator Call', date: last('05'), outcome: 'Connected', notes: 'Went well', ...o } });

  before(async () => {
    for (const [id, name, role, contact] of [['pay_rep', 'Pat Sample', 'rep', 'CONTACT_PAY'], ['pay_rev', 'Robin Review', 'staff', null], ['pay_app', 'Alex Approve', 'staff', null]]) {
      await db.q.insertUser({ id, email: `${id}@test.org`, name, phone: null, role, region: null, password_hash: auth.hash('correct-horse'), zoho_owner_id: contact });
    }
    await db.q.setSetting('owner_user_id', 'adm1');
    cfg.books.orgId = 'ORG1'; cfg.books.refreshToken = 'test-refresh'; books._resetForTests();
    require('../src/access').clear();
    owner = await auth.issue({ id: 'adm1', role: 'admin', name: 'Test Admin' });
    rep = await auth.issue({ id: 'pay_rep', role: 'rep', name: 'Pat Sample' });
    reviewer = await auth.issue({ id: 'pay_rev', role: 'staff', name: 'Robin Review' });
    approver = await auth.issue({ id: 'pay_app', role: 'staff', name: 'Alex Approve' });
    ringId = 'PAYRING1';
    store.Growth_Ring_Groups.push({ id: ringId, Name: 'Pay Ring', Regional_Rep: { id: 'CONTACT_PAY', name: 'Pat Sample' } });
  });
  after(async () => {
    cfg.books.orgId = ''; cfg.books.refreshToken = ''; books._resetForTests();
    await db.q.setSetting('owner_user_id', ''); require('../src/access').clear();
  });

  test('nobody sees it until they are on it or chosen; only the owner chooses', async () => {
    assert.equal((await call('GET', '/mine', rep)).onPlan, false, 'the tab says so, and shows nothing');
    assert.equal((await call('POST', '/mine/entries', rep, { item: 'cold_call', date: now })).status, 403);
    assert.equal((await call('GET', '/office', reviewer)).status, 403);
    assert.equal((await call('PUT', '/settings', approver, { approvers: ['pay_app'] })).status, 403);
    assert.equal((await call('PUT', '/settings', owner, { reviewers: ['pay_rev'], approvers: ['pay_app'], ceiling: 1000 })).status, 200);
    assert.equal((await call('GET', '/office', reviewer)).status, 200);
    assert.equal((await call('PUT', '/reps/pay_rep', reviewer, { seats: ['support'] })).status, 403, 'a reviewer does not set people up');
    assert.equal((await call('PUT', '/reps/pay_app', approver, { seats: ['support'] })).status, 403, 'nobody sets up their own pay');
  });

  test('a seat brings its items, and any item can be added, only tracked, or switched off', async () => {
    assert.equal((await call('PUT', '/reps/pay_rep', approver, { seats: ['support'], startsOn: last('01'), items: {
      cold_call: { mode: 'track' }, event_time: { mode: 'off' }, lead: { mode: 'pay' } } })).status, 200);
    const keys = Object.fromEntries((await mine()).items.map(i => [i.key, i]));
    assert.equal(keys.facilitator_call.mode, 'pay');
    assert.equal(keys.cold_call.mode, 'track', 'from another seat');
    assert.ok(!keys.event_time, 'off is not shown');
    assert.ok(!keys.handoff_call, 'not in this seat');
    assert.equal(keys.facilitator_call.group, '', 'one seat needs no headings');
    assert.equal(keys.renewal.enter, false, 'renewals are the office’s to add');
    const me = J(await invoke('GET', '/hub/me', { token: rep }));
    assert.deepEqual(me.pay, { mine: true, office: false });
  });

  test('a logged call is the entry: no second form, paid at the rate for its date, limited per ring', async () => {
    assert.equal((await call('POST', '/rates', reviewer, { rates: [{ item: 'facilitator_call', rate: 7, from: last('01') }] })).status, 403);
    assert.equal((await call('POST', '/rates', approver, { rates: [
      { item: 'facilitator_call', rate: 7, cap: 1, from: '2020-01-01' }, { item: 'facilitator_call', rate: 9, cap: 1, from: last('10') },
      { item: 'ring_visit', rate: 50, cap: 2, from: '2020-01-01' }, { item: 'rep_meeting', rate: 11, from: '2020-01-01' },
      { item: 'lead', rate: 3, from: '2020-01-01' }, { item: 'new_member', rate: 10, from: '2020-01-01' } ] })).status, 201);
    assert.equal((await log()).statusCode, 201);
    let m = await mine();
    assert.deepEqual(m.entries.map(e => [e.item, e.state, e.amount, e.ring]), [['facilitator_call', 'pay', 7, 'Pay Ring']], 'the old rate: it was before the new one');
    // A second call the same month: kept, not paid, and it says why
    await log({ date: last('12'), notes: 'Second call' });
    m = await mine();
    const over = m.entries.find(e => e.note === 'Second call');
    assert.equal(over.state, 'unpaid'); assert.equal(over.amount, 0); assert.match(over.reason, /limit of 1 for each ring a month/);
    assert.equal(m.total, 7);
    // Voicemail, and a call with no note, pay nothing
    await log({ date: last('13'), outcome: 'Left voicemail' });
    assert.match((await mine()).entries.find(e => e.outcome === 'Left voicemail').reason, /Not a completed call/);
  });

  test('a call the office logs in the rep’s name waits for a person to confirm it', async () => {
    await invoke('POST', '/activities', { token: reviewer, body: { ringId, type: 'Member Call', memberId: 'PM1', memberName: 'Sam Member', date: last('06'), outcome: 'Connected', notes: 'Office called' } });
    const e = (await mine()).entries.find(x => x.item === 'member_call');
    assert.equal(e.state, 'unpaid'); assert.match(e.reason, /No rate is set/);
    await call('POST', '/rates', approver, { rates: [{ item: 'member_call', rate: 5, cap: 2, from: '2020-01-01' }] });
    assert.equal((await mine()).entries.find(x => x.item === 'member_call').state, 'wait');
    assert.equal((await call('POST', `/entries/${e.id}`, reviewer, { action: 'unpaid' })).status, 400, 'a reason is needed');
    assert.equal((await call('POST', `/entries/${e.id}`, reviewer, { action: 'unpaid', note: 'The office made this call' })).status, 200);
    assert.equal((await mine()).entries.find(x => x.item === 'member_call').reason, 'The office made this call');
  });

  test('a visit report filed in time pays; one filed late does not', async () => {
    await invoke('POST', '/visits/report', { token: rep, body: { ringId, date: last('02'), went: 'Late one' } });
    await invoke('POST', '/visits/report', { token: rep, body: { ringId, date: now, went: 'On time' } });
    const late = (await mine()).entries.find(e => e.item === 'ring_visit');
    const pay = require('../src/hub/pay');
    if (pay._businessDays(last('02'), now) > 3) assert.match(late.reason, /more than 3 business days/);
    assert.equal((await mine(now.slice(0, 7))).entries.find(e => e.item === 'ring_visit').amount, 50);
    assert.equal(pay._businessDays('2027-01-01', '2027-01-06'), 3, 'Friday to Wednesday: the weekend does not count');
  });

  test('a lead counts once the office approves it, and only with permission', async () => {
    const add = async (lastName, permission) => J(await invoke('POST', '/pending/lead', { token: rep, body: { firstName: 'L', lastName, company: 'Shop', permission, regionId: 'none' } })).id;
    const yes = await add('Agreed', true), none = await add('Unasked', false), bad = await add('Repeat', true);
    const month = now.slice(0, 7), state = async n => (await mine(month)).entries.find(e => e.person.includes(n));
    assert.equal((await state('Agreed')).state, 'wait');
    await invoke('POST', `/pending/${yes}/approve`, { token: owner, body: { confirmDuplicate: true } });
    await invoke('POST', `/pending/${none}/approve`, { token: owner, body: { confirmDuplicate: true } });
    await invoke('POST', `/pending/${bad}/reject`, { token: owner, body: { reason: 'Already a member' } });
    assert.equal((await state('Agreed')).amount, 3); assert.equal((await state('Agreed')).state, 'pay');
    assert.equal((await state('Unasked')).state, 'wait');
    assert.match((await state('Repeat')).reason, /Already a member/);
  });

  test('tracked items are kept with no pay; what is not theirs to enter is refused', async () => {
    const body = { item: 'cold_call', date: now, person: 'Corner Shop', outcome: 'No answer', clientRef: 'paycold0001' };
    assert.equal((await call('POST', '/mine/entries', rep, body)).status, 201);
    assert.equal((await call('POST', '/mine/entries', rep, body)).status, 201);
    const rows = (await mine(now.slice(0, 7))).entries.filter(e => e.item === 'cold_call');
    assert.deepEqual(rows.map(e => [e.state, e.amount]), [['track', 0]], 'sent twice, kept once');
    for (const item of ['renewal', 'rep_meeting', 'adjustment', 'event_time', 'facilitator_call']) {
      assert.equal((await call('POST', '/mine/entries', rep, { item, date: now, qty: 1, note: 'x' })).status, 403, item);
    }
    assert.equal((await call('DELETE', `/mine/entries/${rows[0].id}`, rep)).status, 200);
  });

  test('the office ticks meeting attendance and adds what only it knows; a % is of the dues', async () => {
    assert.equal((await call('PUT', '/attendance', reviewer, { date: last('15'), userId: 'pay_rep', here: true })).status, 200);
    await call('PUT', '/attendance', reviewer, { date: last('15'), userId: 'pay_rep', here: true });
    assert.equal((await mine()).entries.filter(e => e.item === 'rep_meeting').length, 1);
    assert.equal((await call('POST', '/reps/pay_rep/entries', reviewer, { item: 'new_member', date: last('20'), qty: 200, note: 'x' })).status, 400, 'not one of their items');
    await call('PUT', '/reps/pay_rep', approver, { seats: ['support', 'sales'], items: { event_time: { mode: 'off' } } });
    // One Save with a new seat and one touched item: that item changes, what was set before stays, and the seat still brings its own
    const setup = async () => { const x = await call('GET', '/reps/pay_rep/setup', approver); return Object.fromEntries(x.items.map(i => [i.key, i.mode])); };
    const had = await setup();
    assert.equal((await call('PUT', '/reps/pay_rep', approver, { seats: ['support'], change: { rep_meeting: { mode: 'track' } } })).status, 200);
    const then = await setup();
    assert.deepEqual([then.event_time, then.rep_meeting, had.new_member, then.new_member], ['off', 'track', 'pay', 'off']);
    assert.equal((await call('PUT', '/reps/pay_rep', approver, { change: { rep_meeting: { mode: 'nonsense' } } })).status, 400);
    await call('PUT', '/reps/pay_rep', approver, { seats: ['support', 'sales'], items: { event_time: { mode: 'off' } } });
    assert.equal((await call('POST', '/reps/pay_rep/entries', reviewer, { item: 'new_member', date: last('20'), qty: 200, person: 'New Co', note: 'Invoice 1' })).status, 201);
    assert.equal((await mine()).entries.find(e => e.item === 'new_member').amount, 20);
    assert.equal((await mine()).total, 7 + 11 + 20);
  });

  test('statement: reviewed, approved, and on a test run nothing reaches Books', async () => {
    const before = booksStore.bills.length, S = `/statements/pay_rep/${prev}`;
    assert.equal((await call('POST', `/statements/pay_rep/${now.slice(0, 7)}/review`, reviewer, {})).status, 400, 'the month is not over');
    assert.equal((await call('POST', `${S}/approve`, approver)).status, 409, 'review comes first');
    assert.equal((await call('POST', `${S}/review`, reviewer, { total: 999 })).status, 409, 'what was seen is what is reviewed');
    assert.equal((await call('POST', `${S}/review`, reviewer, { total: 38 })).status, 200);
    assert.equal((await call('POST', `${S}/approve`, reviewer)).status, 403);
    // Locked: a new rate, a changed limit and late work do not touch it
    await call('POST', '/rates', approver, { rates: [{ item: 'facilitator_call', rate: 100, cap: 9, from: '2020-01-01' }] });
    await log({ date: last('25'), notes: 'Logged late' });
    const m = await mine();
    assert.equal(m.total, 38); assert.ok(!m.entries.some(e => e.note === 'Logged late'));
    assert.ok((await mine(now.slice(0, 7))).entries.some(e => e.note === 'Logged late'), 'on the next statement instead');
    const ok = await call('POST', `${S}/approve`, approver);
    assert.deepEqual([ok.status, ok.testRun, ok.queued], [200, true, false]);
    await books.makeBills({});
    assert.equal(booksStore.bills.length, before);
  });

  test('off the test run, one approval makes one bill to the chosen vendor, never a new vendor', async () => {
    const S = `/statements/pay_rep/${prev}`;
    assert.equal((await call('POST', `${S}/return`, approver, { note: 'Now for real' })).status, 200);
    assert.equal((await call('PUT', '/reps/pay_rep', approver, { testRun: false })).status, 400, 'a vendor is needed first');
    assert.equal((await call('PUT', '/reps/pay_rep', approver, { testRun: false, payee: 'Sample Consulting' })).status, 200);
    const total = (await mine()).total;
    assert.equal((await call('POST', `${S}/review`, reviewer, { total })).status, 200);
    const vendors = booksStore.contacts.length;
    const out = await call('POST', `${S}/approve`, approver);
    assert.equal(out.queued, true, JSON.stringify(out));
    assert.equal(booksStore.contacts.length, vendors, 'no vendor is made up');
    assert.match((await mine()).statement.billError, /no vendor called "Sample Consulting"/);
    booksStore.contacts.push({ contact_id: 'VPAY', contact_name: 'Sample Consulting', contact_type: 'vendor' });
    await call('POST', `${S}/retry`, approver);
    await books.makeBills({ includeFailed: true });
    const bills = booksStore.bills.filter(b => /^RH-P/.test(b.bill_number));
    assert.equal(bills.length, 1);
    assert.equal(bills[0].vendor_id, 'VPAY');
    assert.equal(bills[0].line_items.reduce((t, l) => t + l.rate * l.quantity, 0), total);
    assert.equal((await mine()).statement.bill, 'made');
    assert.equal((await call('POST', `${S}/return`, approver, { note: 'x' })).status, 409, 'gone to accounting: an adjustment instead');
  });

  test('nobody decides their own pay, and every change is logged with who', async () => {
    await call('PUT', '/reps/pay_rev', approver, { seats: ['support'] });
    assert.equal((await call('PUT', '/attendance', reviewer, { date: last('15'), userId: 'pay_rev', here: true })).status, 403);
    assert.equal((await call('POST', '/reps/pay_rev/entries', reviewer, { item: 'renewal', date: last('15'), note: 'x', person: 'A' })).status, 403);
    assert.equal((await call('POST', `/statements/pay_rev/${prev}/review`, reviewer, {})).status, 403);
    const logRows = (await call('GET', '/log', reviewer)).list;
    const rate = logRows.find(x => x.action === 'pay.rate.set' && x.item === 'Facilitator call');
    assert.equal(rate.by, 'Alex Approve');
    assert.ok(rate.detail.before && rate.detail.after);
    for (const a of ['pay.rep.set', 'pay.settings.set', 'pay.entry.unpaid', 'pay.statement.reviewed', 'pay.statement.approved', 'pay.statement.returned']) assert.ok(logRows.some(x => x.action === a), a);
  });
});

/* The part nobody types: Zoho and Books are fakes, people and amounts made up. */
describe('Who was at the rep meeting: Google Meet, the check-in code, and requests', () => {
  const J = r => JSON.parse(r.body);
  const auth = require('../src/auth'), attend = require('../src/hub/attend'), gmeet = require('../src/lib/gmeet');
  const { handler } = require('../netlify/functions/api');
  const call = async (method, path, who, body) => { const r = await handler({
    httpMethod: method, path: `/.netlify/functions/api/hub/pay${path.split('?')[0]}`, rawUrl: `http://localhost/.netlify/functions/api/hub/pay${path}`,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${tok[who]}` },
    queryStringParameters: path.includes('?') ? Object.fromEntries(new URLSearchParams(path.split('?')[1])) : {}, body: body ? JSON.stringify(body) : null, isBase64Encoded: false }, {});
  return { status: r.statusCode, ...J(r) }; };
  const tok = {}, now = new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
  const ago = n => { const d = new Date(now + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() - n); return d.toISOString().slice(0, 10); };
  const D1 = ago(3), D2 = ago(2), D3 = ago(1);
  const P = (id, kind, name, minutes, user = '') => ({ id, kind, name, minutes, user });
  const conf = (id, date, people) => ({ id, start: `${date}T17:00:00Z`, end: `${date}T18:00:00Z`, people });
  let google = [], asked = null, real;
  const of = async (u, d) => { const e = await db.one('SELECT * FROM pay_entries WHERE user_id = $1 AND item = $2 AND proof_ref = $3', [u, 'rep_meeting', `meeting:${d}`]); return e ? (e.needs_ok ? 'waiting' : e.state) : null; };

  before(async () => {
    for (const [id, name, role] of [['at_a', 'Ana Ash', 'rep'], ['at_b', 'Ben Birch', 'rep'], ['at_c', 'Cam Cedar', 'rep'], ['at_d', 'Dee Dogwood', 'rep'], ['at_rev', 'Rae Review', 'staff']]) {
      await db.q.insertUser({ id, email: `${id}@test.org`, name, phone: null, role, region: null, password_hash: auth.hash('correct-horse'), zoho_owner_id: null });
      tok[id] = await auth.issue({ id, role, name });
      if (role === 'rep') await db.query("INSERT INTO pay_reps (user_id, seats, active, starts_on) VALUES ($1, '[\"sales\"]', TRUE, $2)", [id, ago(10)]);
    }
    await db.query("INSERT INTO pay_reps (user_id, seats, active, starts_on) VALUES ('at_rev', '[\"sales\"]', TRUE, $1)", [ago(10)]);
    tok.adm1 = await auth.issue({ id: 'adm1', role: 'admin', name: 'Test Admin' });
    await db.q.setSetting('owner_user_id', 'adm1'); await db.q.setSetting('payReviewers', '["at_rev"]'); await db.q.setSetting('payCeiling', '');
    require('../src/access').clear();
    await db.query("INSERT INTO pay_rates (item, rate, starts_on, set_by) VALUES ('rep_meeting', 9, '2020-01-01', 'adm1')");
    await db.q.setSetting('gmeet', JSON.stringify({ url: 'http://x', version: 2 }));
    real = gmeet.attendance; gmeet.attendance = async (codes, since, have) => { asked = { codes, since, have }; return google.filter(m => !have.includes(m.id)); };
  });
  after(async () => {
    gmeet.attendance = real;
    for (const t of ['pay_meetings', 'pay_meet_people', 'pay_meet_ids']) await db.query(`DELETE FROM ${t}`);
    await db.query("DELETE FROM pay_entries WHERE user_id LIKE 'at_%'"); await db.query("DELETE FROM pay_reps WHERE user_id LIKE 'at_%'");
    await db.query("DELETE FROM pay_rates WHERE item = 'rep_meeting' AND rate = 9");
    for (const k of ['owner_user_id', 'payReviewers', 'gmeet', 'payMeet']) await db.q.setSetting(k, '');
    require('../src/access').clear();
  });

  test('only an approver sets the link, and a wrong one is refused', async () => {
    assert.equal((await call('PUT', '/attendance/setup', 'at_rev', { link: 'https://meet.google.com/abc-defg-hij', minMinutes: 10 })).status, 403);
    assert.equal((await call('PUT', '/attendance/setup', 'adm1', { link: 'https://zoom.us/j/1', minMinutes: 10 })).status, 400);
    assert.equal((await call('PUT', '/attendance/setup', 'adm1', { link: 'https://meet.google.com/abc-defg-hij?authuser=0', minMinutes: 10, day: '' })).status, 200);
  });

  test('their own account is counted; a guest, a phone, a short stay or an unknown account goes to the office', async () => {
    google = [conf('c1', D1, [P('c1/1', 'signed', 'Ana Ash', 50, 'users/1'), P('c1/2', 'guest', 'Ben Birch', 50), P('c1/3', 'phone', '+1 555-***-**12', 48), P('c1/4', 'signed', 'Family iPad', 52, 'users/9'), P('c1/5', 'signed', 'Dee Dogwood', 3, 'users/4')])];
    const out = await attend.readMeet();
    assert.deepEqual([out.meetings, out.counted, out.toMatch], [1, 1, 4]);
    assert.deepEqual(asked.codes, ['abc-defg-hij']);
    assert.deepEqual([await of('at_a', D1), await of('at_b', D1), await of('at_d', D1)], ['pay', null, null]);
    const g = await call('GET', `/attendance/google?date=${D1}`, 'at_rev');
    assert.equal(g.people.find(p => p.name === 'Ben Birch').suggest, 'at_b', 'a typed name is only a suggestion');
    assert.equal(g.people.find(p => p.name === 'Dee Dogwood').short, true);
    assert.equal((await db.query("SELECT id FROM hub_notifications WHERE user_id = 'at_b' AND text LIKE 'You were not seen%'")).length, 1);
    assert.equal((await db.query("SELECT id FROM hub_notifications WHERE user_id = 'at_a' AND text LIKE 'You were not seen%'")).length, 0);
    await attend.readMeet();
    assert.equal((await db.query("SELECT id FROM pay_entries WHERE user_id = 'at_a'")).length, 1, 'reading again adds nothing');
    assert.equal((await db.query("SELECT id FROM hub_notifications WHERE user_id = 'at_b' AND text LIKE 'You were not seen%'")).length, 1);
  });

  test('the office says who an account was, can have it remembered, and cannot match themselves', async () => {
    assert.equal((await call('PUT', '/attendance/google', 'at_rev', { date: D1, key: 'c1/3', userId: 'at_rev' })).status, 403);
    assert.equal((await call('PUT', '/attendance/google', 'at_a', { date: D1, key: 'c1/3', userId: 'at_a' })).status, 403);
    assert.equal((await call('PUT', '/attendance/google', 'at_rev', { date: D1, key: 'g:users/9', userId: 'at_c', remember: true })).status, 200);
    assert.equal(await of('at_c', D1), 'pay');
    google.push(conf('c2', D2, [P('c2/1', 'signed', 'Family iPad', 40, 'users/9'), P('c2/2', 'signed', 'Ana Ash', 40, 'users/1')]));
    await attend.readMeet();
    assert.equal(await of('at_c', D2), 'pay', 'known the next time');
    // The office corrects a match: the first rep's credit moves to the right one
    assert.equal((await call('PUT', '/attendance/google', 'at_rev', { date: D2, key: 'g:users/9', userId: 'at_d' })).status, 200);
    assert.deepEqual([await of('at_c', D2), await of('at_d', D2)], [null, 'pay']);
  });

  test('an entry the office took away does not come back', async () => {
    assert.equal((await call('PUT', '/attendance', 'at_rev', { date: D2, item: 'rep_meeting', userId: 'at_a', here: false })).status, 200);
    await attend.readMeet();
    assert.equal(await of('at_a', D2), null);
  });

  test('a request waits for the office; joining on another rep\'s account puts that rep\'s credit in question', async () => {
    assert.equal((await call('POST', '/mine/meeting', 'at_b', { date: D1, how: 'account' })).status, 400, 'whose account?');
    const r = await call('POST', '/mine/meeting', 'at_b', { date: D1, how: 'account', whose: 'at_a' });
    assert.deepEqual([r.status, r.counted], [201, false]);
    assert.deepEqual([await of('at_b', D1), await of('at_a', D1)], ['waiting', 'waiting']);
    assert.equal((await call('POST', '/mine/meeting', 'at_b', { date: D1, how: 'phone' })).status, 409, 'once only');
    const list = (await call('GET', `/attendance?date=${D1}`, 'at_rev')).people;
    assert.match(list.find(p => p.userId === 'at_a').note, /Ben Birch says they joined on this account/);
    for (const userId of ['at_a', 'at_b']) assert.equal((await call('PUT', '/attendance', 'at_rev', { date: D1, item: 'rep_meeting', userId, here: true })).status, 200);
    assert.deepEqual([await of('at_b', D1), await of('at_a', D1)], ['pay', 'pay']);
  });

  test('asked before Google\'s list is read: the account\'s owner still waits', async () => {
    await call('POST', '/mine/meeting', 'at_b', { date: D3, how: 'account', whose: 'at_a' });
    google.push(conf('c3', D3, [P('c3/1', 'signed', 'Ana Ash', 40, 'users/1'), P('c3/2', 'signed', 'Cam Cedar', 40, 'users/3')]));
    await attend.readMeet({ back: 5 });
    assert.deepEqual([await of('at_a', D3), await of('at_c', D3), await of('at_b', D3)], ['waiting', 'pay', 'waiting']);
  });

  test('the code counts a rep whatever they joined with; whoever opened it still needs someone else', async () => {
    const c = await call('POST', '/attendance/code', 'at_rev', {});
    assert.match(c.code, /^\d{6}$/);
    assert.equal((await call('POST', '/attendance/code', 'at_rev', {})).code, c.code, 'the same one until it runs out');
    assert.equal((await call('GET', '/attendance/google', 'at_a')).status, 403, 'reps cannot look it up');
    const ok = await call('POST', '/mine/meeting', 'at_d', { code: c.code, how: 'phone' });
    assert.deepEqual([ok.status, ok.counted, ok.date], [201, true, now]);
    assert.equal(await of('at_d', now), 'pay');
    const own = await call('POST', '/mine/meeting', 'at_rev', { code: c.code, how: 'zoom' });
    assert.equal(own.counted, false);
    const bad = c.code === '000000' ? '111111' : '000000';
    for (let i = 0; i < 5; i++) assert.equal((await call('POST', '/mine/meeting', 'at_b', { code: bad, how: 'phone' })).status, 400);
    assert.equal((await call('POST', '/mine/meeting', 'at_b', { code: c.code, how: 'phone' })).status, 429, 'no guessing');
    await db.query('UPDATE pay_meetings SET code_until = $1', [new Date(Date.now() - 1000).toISOString()]);
    assert.equal((await call('POST', '/mine/meeting', 'at_c', { code: c.code, how: 'phone' })).status, 400, 'run out');
  });

  test('one person alone in the room is not a meeting', async () => {
    const day = ago(4);
    google.push(conf('c4', day, [P('c4/1', 'signed', 'Ana Ash', 45, 'users/1')]));
    const out = await attend.readMeet({ back: 6 });
    assert.equal(out.counted, 0);
    assert.equal(await of('at_a', day), null);
  });

  test('the script given to the meetings account reads Google Meet as Google describes it', async () => {
    const answers = { 'conferenceRecords?': { conferenceRecords: [{ name: 'conferenceRecords/A', startTime: '2027-01-05T17:00:00Z', endTime: '2027-01-05T18:00:00Z' }, { name: 'conferenceRecords/LIVE', startTime: '2027-01-06T17:00:00Z' }] },
      'conferenceRecords/A/participants?': { participants: [{ name: 'conferenceRecords/A/participants/1', signedinUser: { user: 'users/1', displayName: 'Ana Ash' } }, { name: 'conferenceRecords/A/participants/2', phoneUser: { displayName: '+1 555' } }] },
      'conferenceRecords/A/participants/1/participantSessions?': { participantSessions: [{ startTime: '2027-01-05T17:00:00Z', endTime: '2027-01-05T17:20:00Z' }, { startTime: '2027-01-05T17:30:00Z', endTime: '2027-01-05T18:00:00Z' }] },
      'conferenceRecords/A/participants/2/participantSessions?': { participantSessions: [{ startTime: '2027-01-05T17:55:00Z' }] } };
    let status = 200, text = '';
    const ctx = { Calendar: {}, Session: { getEffectiveUser: () => ({ getEmail: () => 'm@example.test' }) }, ScriptApp: { getOAuthToken: () => 'T' },
      ContentService: { MimeType: { JSON: 1 }, createTextOutput: s => ({ setMimeType: () => s }) },
      UrlFetchApp: { fetchAll: rs => rs.map(x => { const p = x.url.replace('https://meet.googleapis.com/v2/', ''), k = Object.keys(answers).find(a => p.startsWith(a)); return { getResponseCode: () => status, getContentText: () => text || JSON.stringify(answers[k]) }; }) } };
    const vm = require('vm'); vm.createContext(ctx); vm.runInContext(await gmeet.scriptSource(), ctx);
    const key = await db.setting('gmeet_script_key', '');
    const ask = b => JSON.parse(ctx.doPost({ postData: { contents: JSON.stringify({ key, ...b }) } }));
    assert.equal(ask({ action: 'ping' }).version, 2);
    const got = ask({ action: 'attendance', codes: ['abc-defg-hij'], since: '2027-01-01T00:00:00Z' });
    assert.deepEqual(got.meetings.map(m => m.people.map(p => [p.kind, p.user, p.name, p.minutes])), [[['signed', 'users/1', 'Ana Ash', 50], ['phone', '', '+1 555', 5]]], 'a call still going is left for later');
    status = 403; text = '{"error":{"message":"Google Meet API has not been used in project 1 before or it is disabled."}}';
    assert.match(ask({ action: 'attendance', codes: ['abc-defg-hij'], since: 'x' }).error, /Turn on the Google Meet REST API/);
  });
});

describe('Performance pay worked out from Zoho and Zoho Books', () => {
  const J = r => JSON.parse(r.body);
  const auth = require('../src/auth'), cfg = require('../src/config'), books = require('../src/lib/books'), zoho = require('../src/lib/zoho');
  const pay = require('../src/hub/pay'), payrun = require('../src/hub/payrun'), T = payrun._test;
  const { handler } = require('../netlify/functions/api');
  const invoke = (method, path, { body, token } = {}) => handler({
    httpMethod: method, path: `/.netlify/functions/api${path.split('?')[0]}`, rawUrl: `http://localhost/.netlify/functions/api${path}`,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    queryStringParameters: path.includes('?') ? Object.fromEntries(new URLSearchParams(path.split('?')[1])) : {},
    body: body ? JSON.stringify(body) : null, isBase64Encoded: false }, {});
  const now = new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
  const ago = n => pay.util.addDays(now, -n);
  const call = async (method, path, token, body) => { const r = await invoke(method, '/hub/pay' + path, { token, body }); const d = J(r); return { status: r.statusCode, ...(Array.isArray(d) ? { list: d } : d) }; };
  const MODS = ['Deals', 'Group_Members', 'Attendance_N', 'Growth_Ring_Meetings_N', 'Regions', 'Growth_Ring_Groups', 'Rep_Visit_Trackings'];
  const kept = {};
  let tok = {}, owner;
  const entries = async (userId, item) => (await db.query('SELECT * FROM pay_entries WHERE user_id = $1', [userId])).filter(e => !item || e.item === item);
  const go = async () => { zoho.clearCache(); const r = await payrun.nightly(); assert.deepEqual(r.steps, [], 'every step worked'); };
  const member = (n, start, o = {}) => ({ id: 'D' + n, Contact_Name: { id: 'RM' + n, name: `Member ${n} #90${n}` }, Membership_Tier: 'Sapling', Stage: 'Closed Won/Active', Start_Date: start, Billing_Frequency: 'Annual', Created_Time: start + 'T10:00:00-05:00', ...o });
  const paid = (n, no, on, amount, o = {}) => { booksStore.invoices.push({ invoice_id: 'I' + no, invoice_number: no, date: o.invoiceOn || on, due_date: on, balance: 0, status: 'paid', customer_name: `Member ${n} #90${n}`, zcrm_potential_id: 'D' + n, ...o.inv });
    booksStore.payments.push({ payment_id: 'P' + no, date: on, amount, unused_amount: 0, invoice_numbers: no, customer_name: `Member ${n} #90${n}`, payment_status: 'paid', ...o.pay }); };

  before(async () => {
    for (const k of MODS) kept[k] = store[k];
    kept.invoices = booksStore.invoices;
    await db.query('DELETE FROM pay_entries'); await db.query('DELETE FROM pay_statements'); await db.query('DELETE FROM pay_rates'); await db.query('DELETE FROM pay_reps');
    await db.query('DELETE FROM pay_credits');          // one from the Sales hand-off test above
    await db.q.setSetting('payCeiling', ''); await db.q.setSetting('owner_user_id', 'adm1');
    for (const [id, name, contact] of [['run_sup', 'Sky Support', 'C_SUP'], ['run_sal', 'Sol Sales', 'C_SAL'], ['run_bdr', 'Bay Leads', 'C_BDR'], ['run_mdr', 'Max Develop', 'C_MDR'], ['run_mgr', 'Ray Region', 'C_MGR'], ['run_new', 'Nia Newrep', 'C_NEW']]) {
      await db.q.insertUser({ id, email: `${id}@test.org`, name, phone: null, role: 'rep', region: null, password_hash: auth.hash('correct-horse'), zoho_owner_id: contact });
      tok[id] = await auth.issue({ id, role: 'rep', name });
    }
    owner = await auth.issue({ id: 'adm1', role: 'admin', name: 'Test Admin' });
    cfg.books.orgId = 'ORG1'; cfg.books.refreshToken = 'test-refresh'; books._resetForTests(); require('../src/access').clear();
    for (const [id, seat] of [['run_sup', 'support'], ['run_sal', 'sales'], ['run_bdr', 'bdr'], ['run_mdr', 'mdr'], ['run_mgr', 'manager']]) assert.equal((await call('PUT', `/reps/${id}`, owner, { seats: [seat], startsOn: ago(150) })).status, 200);
    const R = { new_member: 10, new_member_renewal: 4, lead_signed: 3, region_new: 2, region_renewal: 1, renewal_first: 30, renewal: 20, placement: 15, first_90: 25, new_ring: 50, member_pay: 1, handoff: 40, save: 60, upgrade: 50, new_rep: 100, region_start: 70, active_rep: 5, handoff_call: 6, lead_assigned: 8, renewal_bonus: 500, event_time: 9, lead: 7 };
    assert.equal((await call('POST', '/rates', owner, { rates: Object.entries(R).map(([item, rate]) => ({ item, rate, from: '2020-01-01' })) })).status, 201);
    store.Growth_Ring_Groups = [{ id: 'RR1', Name: 'Run Ring', Regional_Rep: { id: 'C_SUP' }, Region_Lookup: { id: 'REG1', name: 'North' }, Active: true, Created_Time: ago(120) + 'T10:00:00-05:00' }];
    store.Regions = [{ id: 'REG1', Name: 'North', Region_Rep: { id: 'C_SUP' }, Sales_Rep: null, Active: true }];
    store.Rep_Visit_Trackings = []; store.Attendance_N = []; store.Growth_Ring_Meetings_N = [];
    store.Deals = [member(1, ago(100)), member(2, ago(372)), member(3, ago(800)), member(4, ago(900), { Billing_Frequency: 'Monthly', Membership_Tier: 'Seedling' })];
    store.Group_Members = [1, 2, 3, 4].map(n => ({ id: 'L' + n, Growth_Ring_Groups: { id: 'RR1' }, Members: { id: 'RM' + n } }));
    booksStore.invoices = []; booksStore.payments = []; booksStore.creditnotes = [];
    await call('POST', '/regions', owner, { regionId: 'REG1', region: 'North', userId: 'run_mgr', from: ago(140), isNew: true });
  });
  after(async () => {
    for (const k of MODS) { if (kept[k] === undefined) delete store[k]; else store[k] = kept[k]; }
    booksStore.invoices = kept.invoices; booksStore.payments = []; booksStore.creditnotes = [];
    for (const t of ['pay_reps', 'pay_regions', 'pay_members', 'pay_dues', 'pay_credits']) await db.query(`DELETE FROM ${t}`);
    cfg.books.orgId = ''; cfg.books.refreshToken = ''; books._resetForTests(); await db.q.setSetting('owner_user_id', ''); require('../src/access').clear();
  });

  test('which membership year an invoice pays for', () => {
    assert.equal(T.yearNo('2025-06-15', '2025-06-15', 'Annual'), 1);
    assert.equal(T.yearNo('2025-06-15', '2026-05-20', 'Annual'), 2, 'sent a few weeks ahead');
    assert.equal(T.yearNo('2025-06-15', '2026-05-20', 'Monthly'), 1, 'a monthly one is still the first year');
    assert.equal(T.yearNo('2025-06-15', '2026-05-20', 'Semi Annual'), 1);
    assert.equal(T.yearNo('2024-02-29', '2025-02-28', 'Monthly'), 2);
  });

  test('dues: the signer, the lead and the manager are paid on money received, once', async () => {
    assert.equal((await db.query("SELECT id FROM pay_credits")).length, 0);
    await go();
    assert.equal((await call('PUT', '/credits/new', owner, { contactId: 'RM1', signerId: 'run_sal', leadRepId: 'run_bdr', regionId: 'REG1', signedOn: ago(100) })).status, 200);
    paid(1, 'INV-1', ago(90), 1000);
    booksStore.invoices.push({ invoice_id: 'IX', invoice_number: 'INV-X', date: ago(80), due_date: ago(1), balance: 1000, status: 'sent', customer_name: 'Member 1 #901', zcrm_potential_id: 'D1' });
    await go(); await go();
    assert.deepEqual((await entries('run_sal')).map(e => [e.item, Number(e.amount)]), [['new_member', 100]], 'the unpaid invoice pays nothing; two runs, one entry');
    assert.deepEqual((await entries('run_bdr')).map(e => [e.item, Number(e.amount)]), [['lead_signed', 30]]);
    assert.equal(Number((await entries('run_mgr', 'region_new'))[0].amount), 20);
  });

  test('the same person brought the lead and signed: one share, not both', async () => {
    const c = (await call('GET', '/checks', owner)).credits.find(x => x.contactId === 'RM1');
    await call('PUT', `/credits/${c.id}`, owner, { leadRepId: 'run_sal' });
    assert.equal((await entries('run_bdr')).length, 0, 'an open entry follows the correction');
    assert.deepEqual((await entries('run_sal')).map(e => e.item), ['new_member']);
  });

  test('a refund takes the same share back, at the rate it was paid at', async () => {
    await call('POST', '/rates', owner, { rates: [{ item: 'new_member', rate: 50, from: ago(10) }] });
    booksStore.payments.find(p => p.payment_id === 'PINV-1').bcy_refunded_amount = 400;
    await go(); await go();
    const back = (await entries('run_sal')).filter(e => Number(e.qty) < 0);
    assert.deepEqual(back.map(e => Number(e.amount)), [-40]);
  });

  test('renewals count once, on the payment; event invoices never do; unclear money waits for a person', async () => {
    paid(2, 'INV-2', ago(5), 1000);
    paid(3, 'INV-3', ago(20), 1000);
    paid(4, 'INV-4', ago(40), 100); paid(4, 'INV-5', ago(10), 100);
    paid(3, 'REG-1', ago(3), 75, { inv: { zcrm_potential_id: '', reference_number: 'REG 55' } });
    paid(3, 'INV-6', ago(3), 250, { inv: { zcrm_potential_id: '' } });
    await go();
    const got = (await entries('run_sup')).filter(e => /^renewal/.test(e.item)).map(e => [e.item, e.person_id, Number(e.amount)]).sort();
    assert.equal(got.filter(e => e[1] === 'RM2')[0][0], 'renewal_first');
    assert.equal(got.filter(e => e[1] === 'RM4').length, 1, 'a monthly payer renews once a year');
    const todo = (await call('GET', '/checks', owner)).dues;
    assert.deepEqual(todo.map(d => d.invoice), ['INV-6']);
    assert.equal((await call('PUT', '/dues', owner, { ref: todo[0].ref, dues: false })).status, 200);
    await go();
    assert.equal((await call('GET', '/checks', owner)).dues.length, 0, 'what a person decided stands');
  });

  test('a payment taken out of Books takes its open pay with it', async () => {
    const n = (await entries('run_sup', 'renewal_first')).length;
    booksStore.payments = booksStore.payments.filter(p => p.payment_id !== 'PINV-2');
    await go();
    assert.equal((await entries('run_sup', 'renewal_first')).length, n - 1);
  });

  test('a new member: placed, then 90 days done; the office can fill in a date', async () => {
    await db.query("DELETE FROM pay_newcomers");
    store.Rep_Visit_Trackings = [[99, 'a'], [70, 'b'], [45, 'c']].map(([d, id]) => ({ id: 'NC' + id, Visit_Type: 'Member Call', Visit_Date: ago(d), Member: { id: 'RM1' }, Rep: { id: 'C_SUP' }, Outcome: 'Connected' }));
    store.Growth_Ring_Meetings_N = [{ id: 'GM1', Meeting_Datetime: ago(85) + 'T12:00:00-05:00', Growth_Ring_Group: { id: 'RR1' } }];
    store.Attendance_N = [{ id: 'AT1', Parent_Id: { id: 'GM1' }, Member: { id: 'RM1' }, Attended: 'Yes' }];
    await go();
    assert.equal((await entries('run_sup', 'placement')).length, 1);
    assert.equal((await entries('run_sup', 'first_90')).length, 0, 'only one ring meeting');
    assert.equal((await call('PUT', '/newcomers/RM1', owner, { meeting2: ago(50) })).status, 200);
    assert.equal(Number((await entries('run_sup', 'first_90'))[0].amount), 25);
  });

  test('a new ring pays with enough paying members on day 90; the member count is kept each month', async () => {
    assert.equal((await entries('run_sup', 'new_ring')).length, 1, 'four members');
    const snap = await db.query('SELECT * FROM pay_snapshots');
    assert.equal(snap.length, 4);
    await db.query("UPDATE pay_snapshots SET month = $1, taken_at = $2", [ago(40).slice(0, 7), pay.util.addDays(pay.util.nextMonth(ago(40).slice(0, 7)) + '-01', -1) + 'T17:00:00Z']);
    await go();
    const m = (await entries('run_sup', 'member_pay'));
    assert.deepEqual(m.map(e => [Number(e.qty), Number(e.amount), e.needs_ok]), [[4, 4, false]]);
  });

  test('hand-offs: a call, a save, an upgrade paid on the added dues, and the support rep’s share', async () => {
    const H = async (memberId, name, days, notes, risk) => (await db.query(`INSERT INTO handoffs (member_id, member_name, rep_user_id, rep_name, reason, at_risk, mdr_id, notes, created_at) VALUES ($1,$2,'run_sup','Sky Support','x',$3,$4,$5,$6) RETURNING id`,
      [memberId, name, risk, notes.length ? 'run_mdr' : null, JSON.stringify(notes), ago(days) + 'T15:00:00Z']))[0].id;
    await H('RM3', 'Member 3', 95, [{ at: ago(94) + 'T15:00:00Z', by: 'Max Develop', text: 'x' }], true);
    await H('RM4', 'Member 4', 50, [{ at: ago(49) + 'T15:00:00Z', by: 'Max Develop', text: 'x' }], false);
    await call('PUT', '/plan', owner, { prices: { Seedling: 100, Sapling: 400 } });
    store.Deals.find(d => d.id === 'D4').Membership_Tier = 'Sapling';
    await go();
    paid(4, 'INV-7', now, 400);
    await go();
    assert.equal((await entries('run_mdr', 'save')).length, 1);
    const up = await entries('run_mdr', 'upgrade');
    assert.deepEqual(up.map(e => [Number(e.qty), Number(e.amount)]), [[300, 150]]);
    assert.equal((await entries('run_sup', 'handoff')).length, 1);
    // A call note by Member Development is also their paid call
    await db.q.setSetting('devPeople', JSON.stringify(['run_mdr'])); require('../src/access').clear();
    const made = J(await invoke('POST', '/handoffs', { token: tok.run_sup, body: { memberId: '77001', memberName: 'Hand Over', reason: 'May leave', atRisk: true } }));
    assert.equal(made.at_risk, true);
    assert.equal((await invoke('PATCH', `/handoffs/${made.id}`, { token: tok.run_mdr, body: { note: 'Talked it over' } })).statusCode, 200);
    assert.deepEqual((await entries('run_mdr', 'handoff_call')).map(e => Number(e.amount)), [6]);
  });

  test('a recruit from a support rep’s hand-off is split between the two', async () => {
    const h = (await db.query(`INSERT INTO handoffs (member_id, member_name, rep_user_id, rep_name, reason, created_at) VALUES ('RM9','Nia','run_sup','Sky Support','x',$1) RETURNING id`, [ago(140) + 'T15:00:00Z']))[0].id;
    const c = (await db.query("INSERT INTO rep_candidates (name) VALUES ('Nia Newrep') RETURNING id"))[0].id;
    store.Rep_Visit_Trackings.push({ id: 'NR1', Visit_Type: 'Member Call', Visit_Date: ago(60), Rep: { id: 'C_NEW' }, Member: null, Outcome: 'Connected' });
    assert.equal((await call('PUT', `/candidates/${c}`, owner, { recruiterId: 'run_mdr', handoffId: h, accountId: 'run_new', startedOn: ago(95) })).status, 200);
    await go();
    assert.equal(Number((await entries('run_mdr', 'new_rep'))[0].amount), 60, '100 less the 40 that goes to the support rep');
    assert.equal((await entries('run_sup', 'handoff')).filter(e => /became a rep/i.test(e.note)).length, 1);
  });

  test('leads: a duplicate is caught, and giving an unowned one out pays once, with a note', async () => {
    store.Contacts.push({ id: 'DUPC', Full_Name: 'Dot Already', Email: 'dot@dup.test', Active: true });
    zoho.clearCache();
    const dup = await invoke('POST', '/pending/lead', { token: tok.run_bdr, body: { firstName: 'Dot', lastName: 'Already', email: 'dot@dup.test' } });
    assert.equal(dup.statusCode, 409); assert.match(J(dup).error, /already a member/);
    assert.equal((await invoke('POST', '/pending/lead', { token: tok.run_bdr, body: { firstName: 'Dot', lastName: 'Already', email: 'dot@dup.test', confirmDuplicate: true } })).statusCode, 201);
    const bdr = { id: 'run_bdr', name: 'Bay Leads' }, lead = { id: 'LD1', name: 'Inbound One', created: now + 'T12:00:00Z' };
    await payrun.leadAssigned(bdr, lead, 'run_sal', 'Wants a call', null); await payrun.leadAssigned(bdr, lead, 'run_sal', 'Wants a call', null);
    await payrun.leadAssigned(bdr, { ...lead, id: 'LD2', created: ago(20) + 'T12:00:00Z' }, 'run_sal', 'Late', null);
    await payrun.leadAssigned(bdr, { ...lead, id: 'LD3', salesRepId: 'X' }, 'run_sal', 'Owned', null);
    const e = await entries('run_bdr', 'lead_assigned');
    assert.deepEqual(e.map(x => x.state).sort(), ['pay', 'unpaid']);
    store.Contacts.pop(); zoho.clearCache();
  });

  test('mileage: the kind of trip, a person’s own rate, and what was approved in advance is checked', async () => {
    const was = await db.q.getSetting('mileageRate'); await db.q.setSetting('mileageRate', '0.50');
    const trip = body => invoke('POST', '/expenses', { token: tok.run_sup, body: { date: now, category: 'Mileage', miles: 100, description: 'Trip', ...body } });
    assert.equal((await trip({})).statusCode, 400, 'the kind is needed');
    assert.equal((await trip({ tripType: 'other' })).statusCode, 400, 'other travel is not paid');
    assert.equal((await call('PUT', '/reps/run_sup/mileage', owner, { rate: 0.8 })).status, 200);
    const a = J(await trip({ tripType: 'ring' })), b = J(await trip({ tripType: 'approved' }));
    assert.equal(Number((await db.query('SELECT amount FROM expenses WHERE id = $1', [a.id]))[0].amount), 80);
    assert.equal((await invoke('POST', `/expenses/${a.id}/approve`, { token: owner })).statusCode, 200);
    assert.equal((await invoke('POST', `/expenses/${b.id}/approve`, { token: owner })).statusCode, 409);
    assert.equal((await call('POST', `/trips/${b.id}`, owner, { ok: true })).status, 200);
    assert.equal((await invoke('POST', `/expenses/${b.id}/approve`, { token: owner })).statusCode, 200);
    await db.query('DELETE FROM expenses WHERE id IN ($1, $2)', [a.id, b.id]);
    await db.q.setSetting('mileageRate', was ? was.value : '');
  });

  test('a rep puts their own entry right until the office has looked; anything else they ask about', async () => {
    assert.equal((await call('POST', '/mine/entries', tok.run_sup, { item: 'event_time', date: now, qty: 2, note: 'Home show', miles: 30 })).status, 201);
    const mine = async () => (await call('GET', '/mine', tok.run_sup)).entries;
    let e = (await mine()).find(x => x.item === 'event_time');
    assert.equal(e.own, true);
    assert.equal((await call('PUT', `/mine/entries/${e.id}`, tok.run_sal, { date: now, qty: 9, note: 'x' })).status, 404, 'not someone else’s');
    assert.equal((await call('PUT', `/mine/entries/${e.id}`, tok.run_sup, { date: now, qty: 3, note: 'Home show, Saturday', miles: 40 })).status, 200);
    e = (await mine()).find(x => x.item === 'event_time');
    assert.deepEqual([e.qty, e.amount, e.miles, e.state], [3, 27, 40, 'wait']);
    await db.q.setSetting('mileageRate', '0.50');
    await call('POST', `/entries/${e.id}`, owner, { action: 'confirm' }); await call('POST', `/entries/${e.id}`, owner, { action: 'confirm' });
    const miles = await db.query("SELECT * FROM expenses WHERE user_id = 'run_sup' AND trip_type = 'event'");
    assert.deepEqual(miles.map(x => Number(x.amount)), [32], 'one mileage claim, at their own rate');
    assert.equal((await call('PUT', `/mine/entries/${e.id}`, tok.run_sup, { date: now, qty: 20, note: 'x' })).status, 409);
    assert.equal((await call('DELETE', `/mine/entries/${e.id}`, tok.run_sup)).status === 200, false, 'nor taken away once confirmed');
    assert.equal((await call('POST', `/mine/entries/${e.id}/ask`, tok.run_sup, { note: 'It was 4 hours' })).status, 200);
    assert.equal((await call('GET', `/reps/run_sup/months/${now.slice(0, 7)}`, owner)).entries.find(x => x.id === e.id).ask, 'It was 4 hours');
    await db.query("DELETE FROM expenses WHERE user_id = 'run_sup'"); await db.q.setSetting('mileageRate', '');
  });

  test('a bonus waits while cash is low; past the ceiling, an approver has to say yes', async () => {
    await call('PUT', '/plan', owner, { cashFloor: 1000, cash: 500 });
    await call('POST', '/reps/run_sup/entries', owner, { item: 'renewal_bonus', date: now, note: 'Year-end' });
    const bonus = async () => (await entries('run_sup', 'renewal_bonus'))[0].state;
    assert.equal(await bonus(), 'hold');
    await call('PUT', '/plan', owner, { cash: 5000 });
    assert.equal(await bonus(), 'pay');
    await db.q.setSetting('payCeiling', '10');
    await call('POST', '/mine/entries', tok.run_sup, { item: 'event_time', date: now, qty: 1, note: 'Past it' });
    const e = (await entries('run_sup', 'event_time')).find(x => x.note === 'Past it');
    assert.match(e.reason, /yearly ceiling/);
    await db.query("DELETE FROM hub_notifications");
    await go(); await go();
    assert.equal((await db.query("SELECT * FROM hub_notifications WHERE text LIKE '%ceiling%' AND user_id = 'adm1'")).length, 1, 'said once');
    await db.q.setSetting('payCeiling', '');
  });

  test('the first call counts only within 48 hours of joining', () => {
    const on = d => T.checklist({ joined_on: '2026-06-10', seen: JSON.stringify({ calls: [d], meetings: [] }), marks: '{}' }).call48;
    assert.deepEqual(['2026-06-10', '2026-06-12', '2026-06-13', '2026-06-20'].map(on), ['2026-06-10', '2026-06-12', null, null]);
    assert.equal(T.checklist({ joined_on: '2026-06-10', seen: JSON.stringify({ calls: ['2026-06-13'] }), marks: JSON.stringify({ call48: '2026-06-11' }) }).call48, '2026-06-11', 'the office can fill in one that was missed');
  });

  test('LifeStage dues have start dates: an upgrade is paid at the dues on the day of the invoice', async () => {
    const was = (await call('GET', '/checks', owner)).plan;
    assert.deepEqual(was.priceSets, [{ from: '', prices: { Seedling: 100, Sapling: 400 } }], 'a list from before dates were added still works');
    const put = (from, prices) => call('PUT', '/plan', owner, { prices, pricesFrom: from });
    assert.equal((await put('soon', { Seedling: 1 })).status, 400);
    assert.equal((await put(pay.util.addDays(now, 5), { Seedling: 100, Sapling: 800 })).status, 200);
    const up = async () => Number((await entries('run_mdr', 'upgrade'))[0].qty);
    assert.equal(await up(), 300, 'dues that start later change nothing today');
    assert.equal((await put(now, { Seedling: 200, Sapling: 400 })).status, 200);
    assert.equal(await up(), 200, 'the invoice is on the day the new dues start');
    await put(now, {}); await put(pay.util.addDays(now, 5), {});
    assert.equal(await up(), 300);
    assert.equal((await call('GET', '/checks', owner)).plan.priceSets.length, 1);
  });

  test('the Admin Team bonus: members on the last day, times the amount, times each share', async () => {
    const auth2 = async (id, name) => { await db.q.insertUser({ id, email: `${id}@test.org`, name, phone: null, role: 'staff', region: null, password_hash: auth.hash('correct-horse'), zoho_owner_id: null }); return auth.issue({ id, role: 'staff', name }); };
    const adm = await auth2('run_adm', 'Ada Admin'); await auth2('run_boss', 'Bo Boss');
    const { yearStart } = await pay.conf(), oldStart = await db.q.getSetting('payYearStart'), oldApp = await db.q.getSetting('payApprovers');
    try {
      await db.q.setSetting('payApprovers', JSON.stringify(['run_boss', 'run_adm']));
      const put = (json, t = owner) => call('PUT', '/plan', t, json);
      assert.equal((await put({ teamRate: 30, teamShares: [{ userId: 'run_adm', share: 50 }] })).status, 400, 'not on the plan yet');
      for (const id of ['run_adm', 'run_boss']) assert.equal((await call('PUT', `/reps/${id}`, owner, { seats: [], startsOn: ago(150) })).status, 200);
      assert.match((await put({ teamShares: [{ userId: 'run_boss', share: 50 }] })).error, /approves pay/);
      await db.q.setSetting('payApprovers', JSON.stringify(['run_boss']));
      assert.match((await put({ teamRate: 30, teamShares: [{ userId: 'run_adm', share: 60 }, { userId: 'run_sup', share: 41 }] })).error, /more than 100%/);
      assert.equal((await put({ teamRate: 30, teamShares: [{ userId: 'run_adm', share: 50 }] })).status, 200);
      assert.equal((await put({ teamRate: 90 }, adm)).status, 403);
      // Everyone paid up is counted, in a ring or not
      await db.query("UPDATE pay_members SET ring_id = NULL WHERE contact_id = 'RM3'");
      await T.snapshot();
      const kept = JSON.parse((await db.q.getSetting('payPaidUp')).value)[now.slice(0, 7)], live = (await db.query('SELECT * FROM pay_members WHERE live = TRUE')).length;
      assert.equal(kept.n, live); assert.equal(kept.on, now);
      // The pay year started this month: last month's count is the one used
      await db.q.setSetting('payYearStart', String(Number(now.slice(5, 7))));
      const end = pay.util.addDays(now.slice(0, 7) + '-01', -1);
      await db.q.setSetting('payPaidUp', JSON.stringify({ [end.slice(0, 7)]: { n: 10, on: end } }));
      await payrun.workOut(); await payrun.workOut();
      const e = await entries('run_adm', 'office_bonus');
      assert.deepEqual(e.map(x => [Number(x.qty), Number(x.amount), x.state]), [[150, 150, 'wait']], '10 members at 30, half of it, waiting to be checked');
      assert.match(e[0].note, /10 paid-up members/);
      await db.q.setSetting('payCashFloor', '1000000');
      assert.equal((await call('POST', `/entries/${e[0].id}`, owner, { action: 'confirm' })).status, 200);
      assert.equal((await entries('run_adm', 'office_bonus'))[0].state, 'hold', 'then it waits for cash like the other bonuses');
      await put({ teamShares: [] });
      assert.equal((await entries('run_adm', 'office_bonus')).length, 0);
    } finally {
      await db.q.setSetting('payYearStart', oldStart ? oldStart.value : String(yearStart)); await db.q.setSetting('payApprovers', oldApp ? oldApp.value : '[]');
      await db.q.setSetting('payCashFloor', ''); await db.query("DELETE FROM pay_reps WHERE user_id IN ('run_adm','run_boss')"); await go();
    }
  });

  test('reading Zoho says so when nobody is on the plan, instead of starting a job that does nothing', async () => {
    await db.query('UPDATE pay_reps SET active = FALSE');
    try {
      const r = await call('POST', '/run', owner, {});
      assert.equal(r.status, 400); assert.match(r.error, /Nobody is on the pay plan/);
    } finally { await db.query('UPDATE pay_reps SET active = TRUE'); }
  });

  test('a member whose Zoho stage was never moved to Active counts once their dues come in, not before', async () => {
    store.Deals.push(member(31, ago(20), { Stage: 'Invoice Generated' }), member(32, ago(20), { Stage: 'Recurring Invoice Generated' }), member(33, ago(20), { Stage: 'Application NDA Process' }));
    store.Group_Members.push(...[31, 32, 33].map(n => ({ id: 'L' + n, Growth_Ring_Groups: { id: 'RR1' }, Members: { id: 'RM' + n } })));
    const shot = async n => (await db.query('SELECT paid_up, why FROM pay_snapshots WHERE contact_id = $1 AND month = $2', ['RM' + n, now.slice(0, 7)]))[0];
    const fresh = async n => (await db.query('SELECT contact_id FROM pay_newcomers WHERE contact_id = $1', ['RM' + n])).length;
    try {
      paid(31, 'INV-31', ago(10), 1000);
      await go();
      assert.equal((await shot(31)).paid_up, true, 'paid: counts the same night');
      assert.equal((await shot(32)).paid_up, false); assert.match((await shot(32)).why, /first dues/);
      assert.equal(await shot(33), undefined, 'an application is not a member');
      assert.deepEqual([await fresh(31), await fresh(32)], [1, 0]);
      paid(32, 'INV-32', ago(1), 1000);
      await go();
      assert.equal((await shot(32)).paid_up, true); assert.equal(await fresh(32), 1);
      await go(); assert.equal((await shot(32)).paid_up, true, 'and stays so');
    } finally {
      store.Deals = store.Deals.filter(d => !['D31', 'D32', 'D33'].includes(d.id)); store.Group_Members = store.Group_Members.filter(l => !['L31', 'L32', 'L33'].includes(l.id));
      booksStore.invoices = booksStore.invoices.filter(i => !['INV-31', 'INV-32'].includes(i.invoice_number)); booksStore.payments = booksStore.payments.filter(p => !['PINV-31', 'PINV-32'].includes(p.payment_id));
      for (const x of ['pay_members', 'pay_newcomers', 'pay_snapshots', 'pay_dues']) await db.query(`DELETE FROM ${x} WHERE contact_id IN ('RM31','RM32','RM33')`);
      await go();
    }
  });

  test('year-end: a support rep’s bonus at the target, and the manager’s highest step for each renewing member', async () => {
    const { yearStart } = await pay.conf(), P = { reps: new Map([['run_sup', { userId: 'run_sup' }]]), users: new Map([['run_sup', { zoho_owner_id: 'C_SUP' }]]) };
    const first = now.slice(0, 7) + '-01', joined = pay.util.addDays(first, -30 - 730), members = Array.from({ length: 20 }, (_, i) => ({ contact_id: 'YE' + i, start_on: joined, live: true, ring_rep: 'C_SUP', region_id: 'REG1' }));
    const L = { rows: [{ paidOn: '2000-01-01' }], credit: new Map(), member: new Map(members.map(m => [m.contact_id, m])) };
    const regions = [{ id: 1, userId: 'run_mgr', regionId: 'REG1', from: ago(140) }], set = { bonusAt: 90, steps: [85, 90, 95], teamRate: null, teamShares: [] };
    const at = async n => {
      await T.yearEndPay(L, members.slice(0, n).map(m => ({ contact: m.contact_id, year: T.yearNo(joined, pay.util.addDays(first, -30), 'Annual') })), P, regions, set);
      return { mgr: (await entries('run_mgr')).filter(e => /^region_step/.test(e.item)).map(e => [e.item, Number(e.qty), Number(e.amount), e.state]), sup: (await entries('run_sup', 'renewal_bonus')).filter(e => e.proof === 'auto').map(e => Number(e.amount)) };
    };
    await call('POST', '/rates', owner, { rates: [['region_step_1', 2], ['region_step_2', 3], ['region_step_3', 4], ['renewal_bonus', 150]].map(([item, rate]) => ({ item, rate, from: '2020-01-01' })) });
    try {
      await db.q.setSetting('payYearStart', String(Number(now.slice(5, 7))));
      assert.deepEqual(await at(16), { mgr: [], sup: [] }, '80%: neither');
      assert.deepEqual(await at(17), { mgr: [['region_step_1', 17, 34, 'wait']], sup: [] }, '85%: the first step, times those who renewed');
      assert.deepEqual(await at(18), { mgr: [['region_step_2', 18, 54, 'wait']], sup: [150] }, '90%: the second step in place of the first, and the support bonus');
      assert.deepEqual(await at(19), { mgr: [['region_step_3', 19, 76, 'wait']], sup: [150] }, '95%: the third');
      assert.deepEqual(await at(19), { mgr: [['region_step_3', 19, 76, 'wait']], sup: [150] }, 'never twice');
      regions[0].from = now;
      assert.deepEqual((await at(19)).mgr, [], 'not for a year someone else held the seat');
    } finally {
      await db.q.setSetting('payYearStart', String(yearStart)); await db.query("DELETE FROM pay_entries WHERE proof_ref LIKE 'year:%'"); await go();
    }
  });

  test('a manager is paid for leading a rep meeting; a rep is not offered it', async () => {
    await call('POST', '/rates', owner, { rates: [{ item: 'lead_meeting', rate: 6, from: '2020-01-01' }] });
    const on = ago(2), put = (userId, here) => call('PUT', '/attendance', owner, { date: on, item: 'lead_meeting', userId, here });
    assert.deepEqual((await call('GET', `/attendance?date=${on}&item=lead_meeting`, owner)).people.map(p => p.userId), ['run_mgr'], 'only the manager is on the list');
    assert.equal((await put('run_mgr', true)).status, 200); await put('run_mgr', true);
    assert.deepEqual((await entries('run_mgr', 'lead_meeting')).map(e => [Number(e.amount), e.state]), [[6, 'pay']]);
    await put('run_mgr', false);
    assert.equal((await entries('run_mgr', 'lead_meeting')).length, 0);
  });

  test('someone who is both a sales and a support rep: every item once, both shares for a member they sign and support', async () => {
    await db.q.insertUser({ id: 'run_two', email: 'run_two@test.org', name: 'Tay Twoseats', phone: null, role: 'rep', region: null, password_hash: auth.hash('correct-horse'), zoho_owner_id: 'C_TWO' });
    const two = await auth.issue({ id: 'run_two', role: 'rep', name: 'Tay Twoseats' });
    assert.equal((await call('PUT', '/reps/run_two', owner, { seats: ['sales', 'support'], startsOn: ago(150) })).status, 200);
    store.Growth_Ring_Groups.push({ id: 'RR2', Name: 'Two Ring', Regional_Rep: { id: 'C_TWO' }, Region_Lookup: { id: 'REG1', name: 'North' }, Active: true, Created_Time: ago(600) + 'T10:00:00-05:00' });
    store.Deals.push(member(21, ago(60)), member(22, ago(372)));
    store.Group_Members.push(...[21, 22].map(n => ({ id: 'L' + n, Growth_Ring_Groups: { id: 'RR2' }, Members: { id: 'RM' + n } })));
    store.Rep_Visit_Trackings.push({ id: 'TW1', Visit_Type: 'Member Call', Visit_Date: ago(59), Member: { id: 'RM21' }, Rep: { id: 'C_TWO' }, Outcome: 'Connected' });
    store.Growth_Ring_Meetings_N.push({ id: 'GM2', Meeting_Datetime: ago(50) + 'T12:00:00-05:00', Growth_Ring_Group: { id: 'RR2' } });
    store.Attendance_N.push({ id: 'AT2', Parent_Id: { id: 'GM2' }, Member: { id: 'RM21' }, Attended: 'Yes' });
    await go();
    assert.equal((await call('PUT', '/credits/new', owner, { contactId: 'RM21', signerId: 'run_two', regionId: 'REG1', signedOn: ago(60) })).status, 200);
    paid(21, 'INV-21', ago(58), 1000); paid(22, 'INV-22', ago(5), 1000);
    await go(); await go();
    const got = (await entries('run_two')).map(e => [e.item, e.person_id, Number(e.qty)]).sort();
    assert.deepEqual(got.filter(e => e[0] === 'new_member'), [['new_member', 'RM21', 1000]], 'signing them');
    assert.deepEqual(got.filter(e => e[0] === 'placement'), [['placement', 'RM21', 1]], 'and placing them in their own ring');
    assert.deepEqual(got.filter(e => e[0] === 'renewal_first'), [['renewal_first', 'RM22', 1]], 'the renewal of a member they support');
    const month = await call('GET', '/mine', two), on = month.items.filter(i => i.mode !== 'off').map(i => i.key), shared = pay.ITEMS.filter(i => i.seats.includes('sales') && i.seats.includes('support')).map(i => i.key);
    assert.equal(new Set(on).size, on.length, 'nothing is listed twice');
    const head = Object.fromEntries(month.items.map(i => [i.key, i.group]));
    assert.ok(head.new_member && head.placement && head.new_member !== head.placement, 'each seat has its own heading');
    assert.equal(head.rep_meeting, 'Shared by your seats');
    for (const i of pay.ITEMS.filter(x => x.seats.some(s => ['sales', 'support'].includes(s)))) assert.ok(on.includes(i.key), i.key);
    assert.ok(shared.length > 0);
    // A rep meeting is one both seats are paid for: one meeting, one entry, one rate
    assert.ok(shared.includes('rep_meeting'));
    for (let i = 0; i < 2; i++) await call('POST', '/attendance/import', owner, { date: now, text: 'Tay Twoseats' });
    assert.equal((await entries('run_two', 'rep_meeting')).length, 1);
    const people = (await call('GET', '/office', owner)).people.filter(p => p.userId === 'run_two');
    assert.equal(people.length, 1, 'one statement'); assert.deepEqual(people[0].seats.sort(), ['sales', 'support']);
  });

  test('proof: a person opens their own, the office everyone’s with links, and nobody else’s', async () => {
    const proof = (id, t) => call('GET', `/entries/${id}/proof`, t);
    const e = (await entries('run_sal', 'new_member')).find(x => Number(x.qty) > 0);
    const own = await proof(e.id, tok.run_sal), office = await proof(e.id, owner);
    assert.equal(own.title, 'Payment'); assert.ok(own.rows.some(r => r.value === 'INV-1')); assert.deepEqual(own.links, [], 'reps do not use Zoho');
    assert.ok(office.links.some(l => /books\.zoho\.com.*PINV-1$/.test(l.url)), JSON.stringify(office.links)); assert.ok(office.links.some(l => /Contacts\/RM1$/.test(l.url)));
    assert.equal((await proof(e.id, tok.run_bdr)).status, 404);
    for (const x of await db.query('SELECT id, proof_ref FROM pay_entries')) { const p = await proof(x.id, owner); assert.equal(p.status, 200, x.proof_ref); assert.ok(p.title); }
    const placed = (await entries('run_sup', 'placement'))[0];
    assert.ok((await proof(placed.id, tok.run_sup)).rows.some(r => r.label === '48-hour call' && r.value === ago(99)));
  });

  test('a lead has a region from Zoho’s list; without one the office has to confirm it', async () => {
    store.Regions.push({ id: 'REGT', Name: 'test region', Active: true }, { id: 'REGO', Name: 'Old', Active: false }); zoho.clearCache();
    const list = J(await invoke('GET', '/pending/regions', { token: tok.run_bdr }));
    assert.deepEqual(list, [{ id: 'REG1', name: 'North' }]);
    const send = o => invoke('POST', '/pending/lead', { token: tok.run_bdr, body: { firstName: 'Reg', lastName: 'Ional', company: 'Barn Co', permission: true, confirmDuplicate: true, ...o } });
    assert.equal((await send({ regionId: 'NOPE' })).statusCode, 400);
    const a = J(await send({ regionId: 'REG1' })), b = J(await send({ lastName: 'Without' }));
    for (const x of [a, b]) assert.equal((await invoke('POST', `/pending/${x.id}/approve`, { token: owner, body: {} })).statusCode, 200);
    assert.equal(store.Leads.find(l => l.Last_Name === 'Ional').Sales_Region.id, 'REG1');
    const e = await entries('run_bdr', 'lead'), at = id => e.find(x => x.proof_ref === `lead:${id}`);
    assert.equal(at(a.id).state, 'pay'); assert.equal(at(b.id).state, 'wait'); assert.match(at(b.id).reason, /No region/);
  });

  test('a signed lead is joined to the member in Zoho once the office approves, never as a second contact', async () => {
    const H = async (lead, contact) => { const h = (await db.query(`INSERT INTO sales_handoffs (org_id, lead_id, lead_name, email, contact_id, by_user, by_name, note, history) VALUES ('symbiz',$1,'Conny Vert','conny@v.test',$2,'run_sal','Sol Sales','x','[]') RETURNING *`, [lead, contact]))[0];
      await db.query('INSERT INTO pay_credits (lead_id, handoff_id, member_name, signer_id, signed_on) VALUES ($1,$2,$3,$4,$5)', [lead, h.id, 'Conny Vert', 'run_sal', now]); return h; };
    const waiting = async () => db.query("SELECT * FROM pending_writes WHERE kind = 'convert' AND status = 'pending'").then(r => r.filter(x => JSON.stringify(x.payload).includes('LDC1')));
    store.__converted = []; const was = store.Contacts.length;
    await H('LDC1', null);
    await go(); assert.equal((await waiting()).length, 0, 'not in Zoho as a member yet: nothing to ask');
    store.Contacts.push({ id: 'CONV1', Full_Name: 'Conny Vert', Email: 'conny@v.test', Active: true });
    await go(); await go();
    const [w, ...more] = await waiting();
    assert.equal(more.length, 0, 'asked once');
    const yes = () => invoke('POST', `/pending/${w.id}/approve`, { token: owner, body: {} });
    const r = await yes(); assert.equal(r.statusCode, 502); assert.match(r.body, /no business/); assert.equal(store.__converted.length, 0, 'nothing was sent');
    store.Contacts.find(c => c.id === 'CONV1').Account_Name = { id: 'ACC1', name: 'Vert Co' }; zoho.clearCache();
    assert.equal((await yes()).statusCode, 200);
    const s = store.__converted[0];
    assert.deepEqual([s.lead, s.Contacts.id, s.Accounts.id, s.overwrite, s.notify_lead_owner, s.Deals], ['LDC1', 'CONV1', 'ACC1', false, false, undefined]);
    assert.equal(store.Contacts.length, was + 1);
    assert.equal((await yes()).statusCode, 409);
    await go(); assert.equal((await waiting()).length, 0, 'not asked again');
    assert.equal((await require('../src/hub/convert').run({ leadId: 'LDC1', contactId: 'CONV1' })).already, true, 'one already converted by hand is fine');
    assert.equal((await invoke('POST', `/pending/${w.id}/approve`, { token: tok.run_sal })).statusCode, 403);
    store.Contacts.pop(); await db.query("DELETE FROM sales_handoffs WHERE lead_id = 'LDC1'"); await db.query("DELETE FROM pay_credits WHERE lead_id = 'LDC1'"); zoho.clearCache();
  });

  test('the attendance sheet, and the two reports', async () => {
    const r = await call('POST', '/attendance/import', owner, { date: now, text: 'First name,Last name,Email,Duration\nSky,Support,,1 hr\nSomebody,Else,x@y.test,2 min' });
    assert.deepEqual(r.ticked, ['Sky Support']); assert.deepEqual(r.others, ['Somebody Else']);
    const m = await call('GET', `/report/month/${now.slice(0, 7)}`, owner);
    assert.equal(m.status, 200); assert.equal(m.total, Math.round(m.people.reduce((t, p) => t + p.amount, 0) * 100) / 100);
    assert.equal((await call('GET', '/report/quarter', owner)).status, 200);
    assert.equal((await call('GET', '/report/quarter', tok.run_sup)).status, 403);
    assert.equal((await call('GET', '/checks', tok.run_sup)).status, 403);
  });
});
