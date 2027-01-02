'use strict';
/**
 * Performance pay, the part nobody has to type: each night this reads Zoho and
 * Zoho Books, keeps what it saw in its own tables, and works out the pay that
 * follows from it. Every entry it makes points at its proof and goes through
 * pay.settle(), so a second run, or a run after a correction, changes only
 * what is different and never a month that has been reviewed.
 *
 *   read      memberships, rings, calls, attendance (Zoho); payments (Books)
 *   keep      pay_members, pay_dues, pay_snapshots, pay_newcomers, pay_rings
 *   work out  dues shares, renewals, members, new members, rings, hand-offs,
 *             recruits, regions, year-end
 *
 * Pay on dues follows customer payments, never invoices. A payment is matched
 * to a member by the membership on its invoice, then by member number when the
 * invoice is plainly dues. Anything else waits on the "Payments to check" list.
 *
 * Amounts, prices and targets are settings, not code.
 */
const { q, query, one, audit, setting } = require('../db');
const cfg = require('../config');
const zoho = require('../lib/zoho');
const books = require('../lib/books');
const access = require('../access');
const { M } = require('../domain');
const pay = () => require('./pay');
const U = new Proxy({}, { get: (_, k) => pay().util[k] });

const WINDOW = 400;        // days of payments read again each night (catches refunds and deleted payments)
const EARLY = 60;          // an annual invoice this many days ahead of the anniversary is for the year to come
const OVERDUE = 30;        // dues this many days past due: not a paid-up member
const RING_MIN = 4;        // paying members a new ring needs on day 90
const TRIPS = { ring: 'Ring visit or meeting', event: 'Requested show or sales event', summit: 'Summit', approved: 'Approved in advance', other: 'Other travel' };
// Lowest dues to highest. Mighty Oak is the old name of Oak Tree.
const TIERS = ['Seedling', 'Sapling', 'Bookshelf', 'Oak Tree'];
const tierOf = t => (t === 'Mighty Oak' ? 'Oak Tree' : t || '');
const isTest = n => /\btest\b/i.test(n || '');
const numberOf = name => (String(name || '').match(/#\s*0*(\d+)\s*$/) || [])[1] || '';
const digits = v => String(v || '').replace(/[^0-9A-Za-z_-]/g, '');
const days = (a, b) => Math.round((new Date(b + 'T12:00:00Z') - new Date(a + 'T12:00:00Z')) / 864e5);
const parse = (s, d) => { try { return JSON.parse(s) ?? d; } catch { return d; } };
/** The day something happened where Symbiz works */
const eastern = t => (t ? /^\d{4}-\d{2}-\d{2}$/.test(t) ? t : new Date(t).toLocaleDateString('en-CA', { timeZone: 'America/New_York' }) : null);
const lastDay = m => U.addDays(U.nextMonth(m) + '-01', -1);
/** start + n years; 29 February becomes 28 February */
function anniversary(start, n) {
  const y = Number(start.slice(0, 4)) + n, d = `${y}${start.slice(4)}`;
  return U.isDay(d) ? d : `${y}-02-28`;
}
/** Which membership year an invoice pays for: 1 is the first */
function yearNo(start, invoiceOn, frequency) {
  // Only a yearly invoice is sent well ahead. A monthly one a few weeks before is still the old year's.
  const on = /annual/i.test(frequency || '') && !/semi/i.test(frequency || '') ? U.addDays(invoiceOn, EARLY) : invoiceOn;
  let n = 1;
  while (n < 60 && anniversary(start, n) <= on) n++;
  return n;
}

/* ── settings of the plan: who set them is in the change log ── */
const PLAN = { payTargets: '{}', payPrices: '{}', payUpgradeMonths: '6', payCashAccount: '', payDevSpent: '', payDevCap: '', payCashFloor: '', payTeam: '{}' };
/** LifeStage dues as they changed over time, oldest first: [{ from, prices }]. Kept before dates were added, a plain list has no start. */
function priceSets(raw) {
  const v = parse(raw, {});
  return (Array.isArray(v) ? v : Object.keys(v || {}).length ? [{ from: '', prices: v }] : []).filter(x => x && x.prices).map(x => ({ from: x.from || '', prices: x.prices })).sort((a, b) => a.from.localeCompare(b.from));
}
/** The dues in force on a day */
const pricesOn = (sets, day) => (sets.filter(s => s.from <= day).pop() || { prices: {} }).prices;
async function plan() {
  const s = {};
  for (const k of Object.keys(PLAN)) s[k] = await setting(k, PLAN[k]);
  const t = parse(s.payTargets, {}) || {}, sets = priceSets(s.payPrices), team = parse(s.payTeam, {}) || {};
  return { bonusAt: Number(t.bonusAt) || null, steps: [0, 1, 2].map(i => Number((t.steps || [])[i]) || null), prices: pricesOn(sets, U.today()), priceSets: sets,
    teamRate: Number(team.rate) || null, teamShares: (team.shares || []).filter(x => x && x.userId && Number(x.share) > 0).map(x => ({ userId: String(x.userId), share: Number(x.share) })),
    upgradeMonths: Math.max(1, parseInt(s.payUpgradeMonths, 10) || 6), cashAccount: s.payCashAccount || '', cashFloor: Number(s.payCashFloor) || null,
    devSpent: s.payDevSpent === '' ? null : Number(s.payDevSpent), devCap: s.payDevCap === '' ? null : Number(s.payDevCap) };
}

/* ═════════ who is who ═════════ */
async function people() {
  const users = await q.everyUser(), reps = (await query('SELECT * FROM pay_reps')).map(pay().repOut);
  const byContact = new Map();
  for (const u of users) if (u.zoho_owner_id && u.active !== false) byContact.set(String(u.zoho_owner_id), u.id);
  return { users: new Map(users.map(u => [u.id, u])), byContact, reps: new Map(reps.map(r => [r.userId, r])) };
}
const regionRows = async () => (await query('SELECT * FROM pay_regions ORDER BY starts_on, id')).map(r => ({ id: r.id, regionId: r.region_id,
  region: r.region_name || '', userId: r.user_id, from: U.day(r.starts_on), to: U.day(r.ends_on), isNew: !!r.new_region }));
/** The manager of a region on a day */
const managerOn = (rows, regionId, date) => (rows.filter(r => r.regionId === String(regionId || '') && r.from <= date && (!r.to || r.to >= date)).pop() || {}).userId || null;

/** The first day anyone's pay starts: nothing before it needs looking at */
const begins = async () => (await query('SELECT starts_on FROM pay_reps')).map(r => U.day(r.starts_on)).filter(Boolean).sort()[0] || U.today();
const waitingDues = async () => query("SELECT * FROM pay_dues WHERE status = 'check' AND paid_on >= $1 ORDER BY paid_on DESC LIMIT 300", [await begins()]);

/* ═════════ reading ═════════ */
/** Every ring that counts, by id */
async function readRings() {
  const rows = await zoho.coqlPaged(`select id, Name, Regional_Rep, Region_Lookup, Active, Created_Time from ${M.RING} where id is not null limit 200`);
  return new Map(rows.filter(r => r.Active !== false && !isTest(r.Name) && !/inactive|oak grove|bookshelf/i.test(r.Name || '')).map(r => [String(r.id), {
    id: String(r.id), name: r.Name || '', rep: r.Regional_Rep?.id ? String(r.Regional_Rep.id) : null, region: r.Region_Lookup?.id ? String(r.Region_Lookup.id) : null,
    regionName: r.Region_Lookup?.name || '', made: eastern(r.Created_Time) }]));
}

const havePaid = async () => new Set((await query("SELECT contact_id FROM pay_dues WHERE status = 'matched' AND kind = 'payment' AND amount > 0")).map(r => r.contact_id));

/** Memberships and the ring each member is in → pay_members. A move to a higher LifeStage is noted. */
async function readMembers(rings) {
  const [deals, links] = await Promise.all([
    zoho.coqlPaged(`select id, Contact_Name, Membership_Tier, Stage, Start_Date, Expiry_Date, Billing_Frequency, Created_Time from Deals where Contact_Name is not null limit 200`),
    zoho.coqlPaged(`select id, Growth_Ring_Groups, Members, Primary_Group from ${M.GROUP_MEMBER} where id is not null limit 200`)]);
  if (!deals.length) throw new Error('Zoho sent no memberships, so nothing was changed');
  const ringOf = new Map();
  for (const l of links) {
    const c = l.Members?.id && String(l.Members.id), r = rings.get(String(l.Growth_Ring_Groups?.id || ''));
    if (c && r && (!ringOf.has(c) || l.Primary_Group === true)) ringOf.set(c, r);      // in two rings: their main one counts
  }
  const by = new Map();
  for (const d of deals) { const id = d.Contact_Name?.id && String(d.Contact_Name.id); if (id && !isTest(d.Contact_Name.name)) by.set(id, [...(by.get(id) || []), d]); }
  const was = new Map((await query('SELECT * FROM pay_members')).map(r => [r.contact_id, r])), now = U.today();
  // Zoho's stage is moved to Active by hand, sometimes months after the dues came in. Until it is, the payment in Books decides.
  const billed = s => /invoice generated/i.test(s || ''), live = s => (/active/i.test(s || '') && !/inactive/i.test(s || '')) || billed(s);
  const paying = await havePaid();
  let count = 0;
  for (const [id, ds] of by) {
    const open = ds.filter(d => live(d.Stage));
    const cur = (open.length ? open : ds).slice().sort((a, b) => String(a.Start_Date || '').localeCompare(String(b.Start_Date || ''))).pop();
    const starts = ds.map(d => d.Start_Date).filter(Boolean).sort(), made = ds.map(d => eastern(d.Created_Time)).filter(Boolean).sort();
    const ring = ringOf.get(id), old = was.get(id), tier = tierOf(cur.Membership_Tier);
    // Someone who has left keeps the ring they were in: it counts in that rep's renewal rate
    const at = ring ? [ring.id, ring.name, ring.rep, ring.region, ring.regionName]
      : open.length ? [null, null, null, null, null] : [old?.ring_id || null, old?.ring_name || null, old?.ring_rep || null, old?.region_id || null, old?.region_name || null];
    await query(`INSERT INTO pay_members (contact_id, name, deals, live, tier, frequency, start_on, made_on, ended_on, ring_id, ring_name, ring_rep, region_id, region_name, unpaid, seen_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,now()) ON CONFLICT (contact_id) DO UPDATE SET name = EXCLUDED.name, deals = EXCLUDED.deals, live = EXCLUDED.live,
        tier = EXCLUDED.tier, frequency = EXCLUDED.frequency, start_on = EXCLUDED.start_on, made_on = EXCLUDED.made_on, ended_on = EXCLUDED.ended_on, ring_id = EXCLUDED.ring_id,
        ring_name = EXCLUDED.ring_name, ring_rep = EXCLUDED.ring_rep, region_id = EXCLUDED.region_id, region_name = EXCLUDED.region_name, unpaid = EXCLUDED.unpaid, seen_at = now()`,
    [id, cur.Contact_Name.name || '', JSON.stringify(ds.map(d => String(d.id))), open.length > 0, tier || null, cur.Billing_Frequency || null, starts[0] || null, made[0] || null,
      open.length ? null : cur.Expiry_Date || null, ...at, open.length > 0 && open.every(d => billed(d.Stage)) && !paying.has(id)]);
    const up = TIERS.indexOf(tier), from = old ? TIERS.indexOf(tierOf(old.tier)) : -1;
    if (open.length && from >= 0 && up > from) {
      await query('INSERT INTO pay_upgrades (contact_id, name, from_tier, to_tier, seen_on) VALUES ($1,$2,$3,$4,$5)', [id, cur.Contact_Name.name || '', tierOf(old.tier), tier, now]);
    }
    count++;
  }
  return { members: count, rings: rings.size };
}

async function pages(path, key, params, most = 25) {
  const out = [];
  for (let page = 1; page <= most; page++) {
    const body = await books.call(path, { query: { per_page: 200, page, ...params } });
    out.push(...(body[key] || []));
    if (!body.page_context?.has_more_page) return out;
  }
  throw new Error(`Zoho Books has more ${key} than can be read at once`);
}

/** Which member an invoice's money belongs to, and whether it is dues */
function matchInvoice(inv, maps, customer) {
  const byDeal = inv && inv.zcrm_potential_id && maps.deal.get(String(inv.zcrm_potential_id));
  if (byDeal) return { contact: byDeal, status: 'matched', why: 'Membership on the invoice' };
  const no = numberOf(inv?.customer_name || customer), hit = no ? maps.number.get(no) || [] : [];
  const contact = hit.length === 1 ? hit[0] : null;
  if (!inv) return { contact, status: 'check', why: 'The invoice was not found' };
  if (/^REG\b/i.test(inv.reference_number || '')) return { contact, status: 'other', why: 'Event registration' };
  const dues = inv.cf_billing_frequency || (inv.custom_field_hash || {}).cf_billing_frequency;
  if (dues && contact) return { contact, status: 'matched', why: 'Member number; the invoice has a billing frequency' };
  return { contact, status: 'check', why: dues ? 'No single member has this number' : 'The invoice does not say it is for a membership' };
}

/** Customer payments and refunds → pay_dues, one row for each payment on each invoice */
async function readPayments() {
  if (!(await books.configured().catch(() => false))) throw new Error('Zoho Books is not connected');
  const now = U.today(), from = U.addDays(now, -WINDOW);
  const [payments, invoices, members, had] = await Promise.all([
    pages('/customerpayments', 'customerpayments', { date_start: from, sort_column: 'date', sort_order: 'D' }),
    pages('/invoices', 'invoices', { date_start: U.addDays(from, -120), sort_column: 'date', sort_order: 'D' }),
    query('SELECT contact_id, name, deals, ring_id, ring_name, ring_rep FROM pay_members'), query('SELECT * FROM pay_dues')]);
  const maps = { deal: new Map(), number: new Map() }, ring = new Map(members.map(m => [m.contact_id, m]));
  for (const m of members) {
    parse(m.deals, []).forEach(d => maps.deal.set(String(d), m.contact_id));
    const n = numberOf(m.name); if (n) maps.number.set(n, [...(maps.number.get(n) || []), m.contact_id]);
  }
  const byNo = new Map(invoices.map(i => [i.invoice_number, i])), have = new Map(had.map(r => [r.ref, r])), seen = new Set();
  const put = async r => {
    seen.add(r.ref);
    const old = have.get(r.ref), at = ring.get(r.contact || '') || {};
    if (!old) {
      await query(`INSERT INTO pay_dues (ref, kind, payment_ref, invoice_id, invoice_no, invoice_on, customer, contact_id, paid_on, amount, status, why, frequency, ring_id, ring_name, ring_rep)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) ON CONFLICT DO NOTHING`,
      [r.ref, r.kind || 'payment', r.paymentRef || null, r.invoiceId || null, r.invoiceNo || null, r.invoiceOn || null, r.customer || null, r.contact || null, r.paidOn, r.amount,
        r.status, r.why || null, r.frequency || null, at.ring_id || null, at.ring_name || null, at.ring_rep || null]);
      return;
    }
    // What the office decided stands; the ring is the one they were in when the money first came in
    const c = old.decided_by ? { contact: old.contact_id, status: old.status, why: old.why } : r;
    await query(`UPDATE pay_dues SET contact_id = $2, status = $3, why = $4, amount = $5, paid_on = $6, invoice_on = $7, frequency = $8,
        ring_id = COALESCE(ring_id, $9), ring_name = COALESCE(ring_name, $10), ring_rep = COALESCE(ring_rep, $11), seen_at = now() WHERE ref = $1`,
    [r.ref, c.contact || null, c.status, c.why || null, r.amount, r.paidOn, r.invoiceOn || null, r.frequency || null, at.ring_id || null, at.ring_name || null, at.ring_rep || null]);
  };
  for (const p of payments) {
    const numbers = String(p.invoice_numbers || '').split(',').map(s => s.trim()).filter(Boolean);
    if (!numbers.length || !p.date || p.date < from || (p.payment_status && !/paid|success/i.test(p.payment_status))) continue;
    let parts = [{ no: numbers[0], amount: U.cents(Number(p.amount || 0) - Number(p.unused_amount || 0)) }];
    if (numbers.length > 1) {
      // One payment over several invoices: Books' own split
      const known = numbers.map(n => have.get(`${p.payment_id}:${n}`));
      parts = known.every(Boolean) ? known.map(k => ({ no: k.invoice_no, amount: Number(k.amount) }))
        : ((await books.call(`/customerpayments/${digits(p.payment_id)}`)).payment?.invoices || []).map(i => ({ no: i.invoice_number, amount: U.cents(i.amount_applied) }));
    }
    for (const x of parts) {
      const inv = byNo.get(x.no), m = matchInvoice(inv, maps, p.customer_name);
      await put({ ref: `${p.payment_id}:${x.no}`, invoiceId: inv?.invoice_id, invoiceNo: x.no, invoiceOn: inv?.date || p.date, customer: p.customer_name, ...m, paidOn: p.date,
        amount: x.amount, frequency: inv && (inv.cf_billing_frequency || (inv.custom_field_hash || {}).cf_billing_frequency) });
    }
    // Money given back: a row of its own, so a month already paid is put right on the next one
    const back = U.cents(p.bcy_refunded_amount || 0);
    if (back > 0) {
      const told = U.cents(had.filter(r => r.kind === 'refund' && String(r.ref).startsWith(`refund:${p.payment_id}:`)).reduce((t, r) => t - Number(r.amount), 0));
      if (back > told) {
        const inv = byNo.get(parts[0].no), m = matchInvoice(inv, maps, p.customer_name), first = have.get(`${p.payment_id}:${parts[0].no}`);
        await put({ ref: `refund:${p.payment_id}:${Math.round(back * 100)}`, kind: 'refund', paymentRef: `${p.payment_id}:${parts[0].no}`, invoiceNo: parts[0].no, invoiceOn: inv?.date || p.date,
          customer: p.customer_name, ...m, ...(first?.decided_by ? { contact: first.contact_id, status: first.status } : {}),
          ...(parts.length > 1 ? { status: 'check', why: 'Part of a payment for several invoices was refunded' } : {}), paidOn: now, amount: -U.cents(back - told), frequency: inv?.cf_billing_frequency });
      }
    }
  }
  // A payment taken out of Books (a check that bounced): gone here too, and taken back if it was already paid on
  let gone = 0;
  for (const r of had) {
    if (r.kind !== 'payment' || r.status === 'gone' || seen.has(r.ref) || U.day(r.paid_on) < U.addDays(from, 2)) continue;
    const paidOut = await one('SELECT id FROM pay_entries WHERE proof_ref = $1 AND statement_id IS NOT NULL LIMIT 1', [`dues:${r.ref}`]);
    if (paidOut) {
      const ref = `refund:${r.ref}:gone`;
      if (!have.has(ref)) await put({ ref, kind: 'refund', paymentRef: r.ref, invoiceNo: r.invoice_no, invoiceOn: U.day(r.invoice_on), customer: r.customer, contact: r.contact_id,
        status: r.status, why: 'The payment was removed from Zoho Books', paidOn: now, amount: -Number(r.amount), frequency: r.frequency });
    } else await query("UPDATE pay_dues SET status = 'gone', why = 'The payment was removed from Zoho Books' WHERE ref = $1", [r.ref]);
    gone++;
  }
  // Dues long past due: not a paid-up member
  const late = new Map();
  for (const i of invoices) {
    if (!(Number(i.balance) > 0) || !i.due_date || /draft|void|pending|approved/i.test(i.status || '')) continue;
    const m = matchInvoice(i, maps);
    if (m.status === 'matched' && (!late.has(m.contact) || i.due_date < late.get(m.contact))) late.set(m.contact, i.due_date);
  }
  await query('UPDATE pay_members SET overdue_on = NULL WHERE overdue_on IS NOT NULL');
  const paying = await havePaid();
  for (const m of await query('SELECT contact_id FROM pay_members WHERE unpaid = TRUE')) if (paying.has(m.contact_id)) await query('UPDATE pay_members SET unpaid = FALSE WHERE contact_id = $1', [m.contact_id]);
  for (const [c, d] of late) await query('UPDATE pay_members SET overdue_on = $2 WHERE contact_id = $1', [c, d]);
  return { payments: payments.length, removed: gone, toCheck: (await waitingDues()).length };
}

/** Credit notes: Books does not say whether one gives paid dues back, so each waits for a person */
async function readCreditNotes() {
  const notes = await pages('/creditnotes', 'creditnotes', { date_start: U.addDays(U.today(), -120) }, 5);
  const members = await query('SELECT contact_id, name FROM pay_members');
  let n = 0;
  for (const c of notes) {
    if (/draft|void/i.test(c.status || '') || !(Number(c.total) > 0)) continue;
    const no = numberOf(c.customer_name), hit = no ? members.filter(m => numberOf(m.name) === no) : [];
    const r = await query(`INSERT INTO pay_dues (ref, kind, invoice_no, invoice_on, customer, contact_id, paid_on, amount, status, why) VALUES ($1,'credit',$2,$3,$4,$5,$6,$7,'check',$8)
      ON CONFLICT DO NOTHING RETURNING ref`, [`credit:${c.creditnote_id}`, c.creditnote_number || null, c.date, c.customer_name || null, hit.length === 1 ? hit[0].contact_id : null,
      U.today(), -U.cents(c.total), 'A credit note. Does it give back dues that were already paid?']);
    n += r.length;
  }
  return { newNotes: n };
}

/** The balance the bonus rule looks at */
async function readCash() {
  const p = await plan();
  if (!p.cashAccount) return { skipped: 'No bank account is chosen' };
  const a = ((await books.call('/bankaccounts')).bankaccounts || []).find(x => String(x.account_name || '').toLowerCase() === p.cashAccount.toLowerCase());
  if (!a) throw new Error(`Zoho Books has no bank account called "${p.cashAccount}"`);
  const balance = Number(a.balance ?? a.bcy_balance);
  if (!Number.isFinite(balance)) throw new Error('Zoho Books did not give a balance');
  await q.setSetting('payCash', JSON.stringify({ balance, at: new Date().toISOString(), by: 'Zoho Books' }));
  return { read: true };
}

const readActivity = async since => (await zoho.coqlPaged(`select id, Visit_Type, Visit_Date, Rep, Member, Outcome, Growth_Ring_Group from ${M.ACTIVITY} where Visit_Date >= '${since}' limit 200`))
  .filter(a => a.Visit_Date && a.Visit_Date >= since).map(a => ({ type: a.Visit_Type || '', on: a.Visit_Date, rep: a.Rep?.id ? String(a.Rep.id) : null,
    member: a.Member?.id ? String(a.Member.id) : null, done: !a.Outcome || a.Outcome === 'Connected' }));

/** New members, their calls and the ring meetings they came to → pay_newcomers */
async function readNewcomers(acts) {
  const now = U.today(), since = U.addDays(now, -150);
  const [members, sent, had] = await Promise.all([query('SELECT * FROM pay_members WHERE live = TRUE AND unpaid = FALSE'), query('SELECT contact_id, created_at FROM sales_handoffs WHERE contact_id IS NOT NULL'),
    query('SELECT * FROM pay_newcomers')]);
  const handed = new Map(sent.map(h => [h.contact_id, eastern(h.created_at)])), kept = new Map(had.map(r => [r.contact_id, r]));
  const list = [];
  for (const m of members) {
    const start = U.day(m.start_on), joined = kept.has(m.contact_id) ? U.day(kept.get(m.contact_id).joined_on)
      : handed.get(m.contact_id) || (start && start >= U.addDays(since, -60) ? [start, U.day(m.made_on) || start].sort().pop() : null);
    if (joined && joined >= since) list.push({ m, joined });
  }
  const ids = list.map(x => x.m.contact_id), came = new Map(ids.map(i => [i, []]));
  for (let i = 0; i < ids.length; i += 50) {
    const rows = await zoho.coqlPaged(`select id, Parent_Id, Member, Attended from Attendance_N where Member in (${ids.slice(i, i + 50).map(x => `'${digits(x)}'`).join(',')}) and Attended = 'Yes' limit 200`);
    const yes = rows.filter(a => a.Attended === 'Yes' && a.Parent_Id?.id && came.has(String(a.Member?.id)));
    const meets = [...new Set(yes.map(a => String(a.Parent_Id.id)))], when = new Map();
    for (let k = 0; k < meets.length; k += 50) {
      const r = await zoho.coqlPaged(`select id, Meeting_Datetime from ${M.MEETING} where id in (${meets.slice(k, k + 50).map(x => `'${digits(x)}'`).join(',')}) limit 200`);
      r.forEach(x => when.set(String(x.id), eastern(x.Meeting_Datetime)));
    }
    yes.forEach(a => { const d = when.get(String(a.Parent_Id.id)); if (d && d <= now) came.get(String(a.Member.id)).push(d); });
  }
  for (const { m, joined } of list) {
    const calls = acts.filter(a => a.member === m.contact_id && /member call/i.test(a.type) && a.done).map(a => a.on);
    const seen = { calls: [...new Set(calls)].sort(), meetings: [...new Set(came.get(m.contact_id))].sort() };
    await query(`INSERT INTO pay_newcomers (contact_id, name, joined_on, seen) VALUES ($1,$2,$3,$4)
      ON CONFLICT (contact_id) DO UPDATE SET name = EXCLUDED.name, seen = EXCLUDED.seen, updated_at = now()`, [m.contact_id, m.name, joined, JSON.stringify(seen)]);
  }
  return { newMembers: list.length };
}
/** The onboarding checklist of one new member: each step's date, or nothing yet.
    The first call is within 48 hours; Zoho keeps only dates, so that is the day they joined or the two after. */
function checklist(row) {
  const joined = U.day(row.joined_on), seen = parse(row.seen, {}), marks = parse(row.marks, {}), at = d => days(joined, d);
  const calls = (seen.calls || []).filter(d => d >= joined), meets = (seen.meetings || []).filter(d => d >= joined && at(d) <= 90);
  const call = (from, to) => calls.find(d => at(d) >= from && at(d) <= to) || null;
  const s = { call48: marks.call48 || call(0, 2), call30: marks.call30 || call(15, 45), call60: marks.call60 || call(46, 90),
    meeting1: marks.meeting1 || meets[0] || null, meeting2: marks.meeting2 || meets.filter(d => d !== marks.meeting1)[marks.meeting1 ? 0 : 1] || null };
  const day60 = U.addDays(joined, 60), day90 = U.addDays(joined, 90);
  const placed = s.call48 && s.meeting1 && s.meeting1 <= day60 && s.call48 <= day60 ? [s.call48, s.meeting1].sort().pop() : null;
  const all = [s.call48, s.call30, s.call60, s.meeting1, s.meeting2];
  return { joined, day60, day90, ...s, placed, done90: all.every(d => d && d <= day90) };
}

/** Rings that started while the plan was running: paying members on day 90 */
async function readNewRings(rings, since) {
  for (const r of rings.values()) {
    if (r.made && r.made >= since) {
      await query(`INSERT INTO pay_rings (ring_id, ring_name, ring_rep, launched_on) VALUES ($1,$2,$3,$4)
        ON CONFLICT (ring_id) DO NOTHING`, [r.id, r.name, r.rep, r.made]);
    }
  }
  const now = U.today();
  for (const r of await query('SELECT * FROM pay_rings WHERE checked_on IS NULL')) {
    const ring = rings.get(r.ring_id);
    if (ring) await query('UPDATE pay_rings SET ring_name = $2, ring_rep = $3 WHERE ring_id = $1', [r.ring_id, ring.name, ring.rep]);
    if (U.addDays(U.day(r.launched_on), 90) > now) continue;
    const n = (await query('SELECT * FROM pay_members WHERE ring_id = $1 AND live = TRUE', [r.ring_id])).filter(m => paidUp(m, now).ok).length;
    await query('UPDATE pay_rings SET paying = $2, checked_on = $3 WHERE ring_id = $1', [r.ring_id, n, now]);
  }
}

const paidUp = (m, on) => (!m.live ? { ok: false, why: 'The membership is not active' }
  : m.unpaid ? { ok: false, why: 'The first dues have not come in yet' }
  : m.overdue_on && days(U.day(m.overdue_on), on) > OVERDUE ? { ok: false, why: `Dues unpaid since ${U.day(m.overdue_on)}` } : { ok: true, why: null });

/** Who is a paid-up member, and whose ring they are in. This month's picture is taken again each night, so the last one is the last day's. */
async function snapshot() {
  const now = U.today(), month = now.slice(0, 7);
  const all = await query('SELECT * FROM pay_members WHERE live = TRUE'), rows = all.filter(m => m.ring_id);
  // Every paid-up member, in a ring or not: what the Admin Team bonus is worked out on
  if (all.length) {
    const kept = parse(await setting('payPaidUp', '{}'), {});
    kept[month] = { n: all.filter(m => paidUp(m, now).ok).length, on: now };
    await q.setSetting('payPaidUp', JSON.stringify(Object.fromEntries(Object.entries(kept).sort().slice(-36))));
  }
  if (!rows.length) return { members: 0 };
  await query('DELETE FROM pay_snapshots WHERE month = $1', [month]);
  let n = 0;
  for (const m of rows) {
    const p = paidUp(m, now);
    await query(`INSERT INTO pay_snapshots (month, contact_id, name, ring_id, ring_name, ring_rep, region_id, paid_up, why) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT DO NOTHING`,
      [month, m.contact_id, m.name, m.ring_id, m.ring_name, m.ring_rep, m.region_id, p.ok, p.why]);
    if (p.ok) n++;
  }
  return { paidUp: n };
}

/* ═════════ working it out ═════════
   Each of these reads only Rep Hub's own tables, so it can be run again after
   any correction without asking Zoho or Books. */
async function ledger() {
  const [rows, members, credits] = await Promise.all([query("SELECT * FROM pay_dues WHERE status = 'matched' ORDER BY paid_on, ref"), query('SELECT * FROM pay_members'),
    query('SELECT * FROM pay_credits WHERE contact_id IS NOT NULL')]);
  const member = new Map(members.map(m => [m.contact_id, m])), credit = new Map(credits.map(c => [c.contact_id, c]));
  const paid = new Map(rows.map(r => [r.ref, r]));
  return { member, credit, rows: rows.map(r => {
    const m = member.get(r.contact_id), c = credit.get(r.contact_id), start = c ? U.day(c.signed_on) : U.day(m?.start_on), on = U.day(r.invoice_on) || U.day(r.paid_on);
    const from = r.payment_ref && paid.get(r.payment_ref);
    return { ref: r.ref, kind: r.kind, duesOn: from ? U.day(from.invoice_on) || U.day(from.paid_on) : on, contact: r.contact_id, name: m?.name || c?.member_name || r.customer || '', amount: Number(r.amount), paidOn: U.day(r.paid_on), invoice: r.invoice_no || '',
      rateOn: from ? U.day(from.paid_on) : null, year: start ? yearNo(start, on, r.frequency || m?.frequency) : null, start, credit: c, ring: r.ring_name || '', ringRep: r.ring_rep };
  }) };
}

/** Shares of dues: the signing rep, the lead's rep, the regional manager */
async function duesPay(L, P, regions) {
  const want = [], add = (userId, item, r, note) => userId && want.push({ userId, item, date: r.paidOn, rateOn: r.rateOn, qty: r.amount, personId: r.contact, person: r.name,
    ref: `dues:${r.ref}`, note: `${r.amount < 0 ? 'Given back' : 'Paid'} on invoice ${r.invoice}${note ? `, ${note}` : ''}` });
  for (const r of L.rows) {
    const c = r.credit;
    if (!c || !r.year) continue;
    if (r.year === 1) {
      add(c.signer_id, 'new_member', r, 'first year');
      if (c.lead_rep_id && c.lead_rep_id !== c.signer_id) add(c.lead_rep_id, 'lead_signed', r, 'first year');      // one or the other, never both
      add(c.manager_id, 'region_new', r, 'first year');
    } else {
      if (r.year === 2 && P.reps.get(c.signer_id)?.active) add(c.signer_id, 'new_member_renewal', r, 'first renewal');
      // Only for members who joined while they held the seat, and only while they still hold it
      if (c.manager_id && managerOn(regions, c.region_id, r.rateOn || r.paidOn) === c.manager_id) add(c.manager_id, 'region_renewal', r, `year ${r.year}`);
    }
  }
  return pay().settle('dues:', want);
}

/** One renewal for each member and year, on the first payment for it */
function renewals(L) {
  const by = new Map();
  for (const r of L.rows) {
    if (!r.year || r.year < 2) continue;
    const k = `${r.contact}:${r.year}`, e = by.get(k) || { contact: r.contact, name: r.name, year: r.year, net: 0, on: null, ring: '', ringRep: null, invoice: '' };
    e.net += r.amount;
    if (r.amount > 0 && (!e.on || r.paidOn < e.on)) Object.assign(e, { on: r.paidOn, ring: r.ring, ringRep: r.ringRep, invoice: r.invoice });
    by.set(k, e);
  }
  return [...by.values()].filter(e => e.on && e.net > 0);
}
const renewalPay = (R, P) => pay().settle('renew:', R.filter(e => P.byContact.get(e.ringRep || '')).map(e => ({ userId: P.byContact.get(e.ringRep), item: e.year === 2 ? 'renewal_first' : 'renewal',
  date: e.on, personId: e.contact, person: e.name, ring: e.ring, ref: `renew:${e.contact}:${e.year}`, note: `Renewed for year ${e.year}, invoice ${e.invoice}` })));

async function memberPay(P) {
  const rows = await query(`SELECT month, ring_rep, COUNT(*) AS n, MAX(taken_at) AS at FROM pay_snapshots WHERE paid_up = TRUE AND ring_rep IS NOT NULL GROUP BY month, ring_rep`);
  const want = [], now = U.today();
  for (const r of rows) {
    const userId = P.byContact.get(r.ring_rep), end = lastDay(r.month), taken = eastern(r.at);
    if (!userId || end > now) continue;
    want.push({ userId, item: 'member_pay', date: end, qty: Number(r.n), ref: `members:${r.month}`, note: `${r.n} paid-up ${Number(r.n) === 1 ? 'member' : 'members'} in their rings on ${taken}`,
      needsOk: taken < end, okReason: taken < end ? `Counted on ${taken}, not on the last day of the month` : null });
  }
  return pay().settle('members:', want);
}

async function newcomerPay(P) {
  const rows = await query(`SELECT n.*, m.ring_rep, m.ring_name FROM pay_newcomers n JOIN pay_members m ON m.contact_id = n.contact_id WHERE m.ring_rep IS NOT NULL`);
  const want = [], now = U.today();
  for (const r of rows) {
    const c = checklist(r), userId = P.byContact.get(r.ring_rep), base = { userId, personId: r.contact_id, person: r.name, ring: r.ring_name };
    if (!userId) continue;
    if (c.placed) want.push({ ...base, item: 'placement', date: c.placed, ref: `new:${r.contact_id}:placed`, note: `Joined ${c.joined}, called ${c.call48}, first ring meeting ${c.meeting1}` });
    if (c.done90 && c.day90 <= now) want.push({ ...base, item: 'first_90', date: c.day90, ref: `new:${r.contact_id}:90`, note: `Calls ${c.call48}, ${c.call30}, ${c.call60}; ring meetings ${c.meeting1}, ${c.meeting2}` });
  }
  return pay().settle('new:', want);
}
async function ringPay(P) {
  const rows = await query('SELECT * FROM pay_rings WHERE checked_on IS NOT NULL AND paying >= $1', [RING_MIN]);
  return pay().settle('ring:', rows.filter(r => P.byContact.get(r.ring_rep || '')).map(r => ({ userId: P.byContact.get(r.ring_rep), item: 'new_ring', date: U.addDays(U.day(r.launched_on), 90),
    ringId: r.ring_id, ring: r.ring_name, ref: `ring:${r.ring_id}`, note: `Started ${U.day(r.launched_on)}, ${r.paying} paying members on day 90` })));
}

/** Hand-offs to Member Development: members saved, upgrades, and the hand-offs that led somewhere */
async function handoffPay(L, R, P, set) {
  const now = U.today(), hands = (await query('SELECT * FROM handoffs')).map(h => ({ ...h, on: eastern(h.created_at), calls: parse(h.notes, []).map(n => eastern(n.at)).filter(Boolean) }));
  const mdrs = [...P.reps.values()].filter(r => r.active && r.seats.includes('mdr')).map(r => r.userId), sole = mdrs.length === 1 ? mdrs[0] : null;
  const saves = [], ups = [], out = [];
  for (const h of hands.filter(x => x.at_risk)) {
    const m = L.member.get(h.member_id), renewed = R.filter(e => e.contact === h.member_id && e.on >= h.on).sort((a, b) => a.on.localeCompare(b.on))[0], d90 = U.addDays(h.on, 90);
    const had = await one("SELECT entry_date FROM pay_entries WHERE proof_ref = $1 LIMIT 1", [`save:${h.id}`]);
    const still = d90 <= now && (had || (m && paidUp(m, d90).ok));       // settled on day 90, not looked at again later
    const on = renewed && renewed.on <= (d90 <= now ? d90 : now) ? renewed.on : still ? d90 : renewed?.on, userId = h.mdr_id || sole;
    if (on && userId) saves.push({ userId, item: 'save', date: on, personId: h.member_id, person: h.member_name, ref: `save:${h.id}`, needsOk: !h.mdr_id, okReason: h.mdr_id ? null : 'No call to this member is logged on the hand-off',
      note: renewed && renewed.on === on ? `Handed off ${h.on}, renewed ${on}` : `Handed off ${h.on}, still paying 90 days on` });
  }
  const upRows = await query('SELECT * FROM pay_upgrades WHERE ok = TRUE');
  for (const u of upRows) {
    const on = U.day(u.seen_on), far = new Date(on + 'T12:00:00Z'); far.setUTCMonth(far.getUTCMonth() - set.upgradeMonths);
    const h = u.handoff_id ? hands.find(x => x.id === u.handoff_id)
      : hands.filter(x => x.member_id === u.contact_id && x.on <= on && x.calls.some(c => c <= on && c >= far.toISOString().slice(0, 10))).pop();
    if (!h) continue;
    if (!u.handoff_id) await query('UPDATE pay_upgrades SET handoff_id = $2, mdr_id = $3 WHERE id = $1', [u.id, h.id, h.mdr_id || sole]);
    if (h.rep_user_id) out.push({ userId: h.rep_user_id, item: 'handoff', date: on, personId: u.contact_id, person: u.name, ref: `hand:${h.id}`, note: `Handed off ${h.on}, moved from ${u.from_tier} to ${u.to_tier}` });
    const mdr = u.mdr_id || h.mdr_id || sole;
    if (!mdr) continue;
    // The added part of each payment in the first year at the higher LifeStage
    for (const r of L.rows) if (r.contact === u.contact_id && (r.rateOn || r.paidOn) >= on && (r.rateOn || r.paidOn) < anniversary(on, 1)) {
      // At the dues in force when the invoice was made
      const was = pricesOn(set.priceSets, r.duesOn), before = Number(was[u.from_tier]), after = Number(was[u.to_tier]);
      if (!(after > before)) continue;
      ups.push({ userId: mdr, item: 'upgrade', date: r.paidOn, rateOn: r.rateOn, qty: U.cents(r.amount * (after - before) / after), personId: r.contact, person: r.name, ref: `up:${u.id}:${r.ref}`,
        note: `${u.from_tier} to ${u.to_tier}: the added part of ${U.money(r.amount)} on invoice ${r.invoice}` });
    }
  }
  // A handed-off member who became a rep: paid when that rep is active at 90 days
  const became = await recruits(P, null);
  for (const c of became) if (c.hand && !out.some(o => o.ref === `hand:${c.hand.id}`)) out.push({ userId: c.hand.rep_user_id, item: 'handoff', date: c.day90, personId: c.hand.member_id, person: c.name, ref: `hand:${c.hand.id}`, note: `Became a rep, active on day 90` });
  return { saves: await pay().settle('save:', saves), upgrades: await pay().settle('up:', ups), handoffs: await pay().settle('hand:', out) };
}

/** Candidates who became reps and were active in their first 90 days. Once seen it is kept. */
async function recruits(P, acts) {
  const rows = await query('SELECT * FROM rep_candidates WHERE account_id IS NOT NULL AND started_on IS NOT NULL'), now = U.today(), out = [];
  const kept = parse(await setting('payRecruits', '{}'), {});
  for (const c of rows) {
    const from = U.day(c.started_on), day90 = U.addDays(from, 90), u = P.users.get(c.account_id), k = `${c.id}:${from}:${c.account_id}`;
    if (day90 > now || !u) continue;
    if (!kept[k] && acts) {
      const call = acts.find(a => a.rep && a.rep === String(u.zoho_owner_id || '-') && a.on >= from && a.on <= day90);
      const lead = call ? null : await one("SELECT created_at FROM pending_writes WHERE kind = 'lead' AND rep_id = $1 AND created_at >= $2 AND created_at < $3 LIMIT 1", [c.account_id, from, U.addDays(day90, 1)]);
      if (u.active !== false && (call || lead)) { kept[k] = call ? `${call.type} on ${call.on}` : `Lead on ${eastern(lead.created_at)}`; await q.setSetting('payRecruits', JSON.stringify(kept)); }
    }
    if (!kept[k]) continue;
    const hand = c.handoff_id ? await one('SELECT * FROM handoffs WHERE id = $1', [c.handoff_id]) : null;
    // Recruiting someone you handed off yourself is the full amount, not a split
    out.push({ id: c.id, name: c.name, recruiter: c.recruiter_id, ok: c.bonus_ok_by, from, day90, did: kept[k], hand: hand && hand.rep_user_id && hand.rep_user_id !== c.recruiter_id ? hand : null });
  }
  return out;
}
const recruitPay = (list, P) => pay().settle('recruit:', list.filter(c => c.recruiter).map(c => {
  const seats = P.reps.get(c.recruiter)?.seats || [], ask = seats.length > 0 && seats.every(s => s === 'bdr') && !c.ok;
  return { userId: c.recruiter, item: 'new_rep', date: c.day90, person: c.name, ref: `recruit:${c.id}`, splitItem: c.hand ? 'handoff' : null, needsOk: ask, okReason: ask ? 'This had to be approved in advance' : null,
    note: `Started ${c.from}, active by day 90 (${c.did})${c.hand ? `. Came from ${c.hand.rep_name || 'a support rep'}'s hand-off, so it is split` : ''}` };
}));

/** Regional managers: active reps each month, and the start-up milestones of a new region */
async function regionPay(regions, recruited, rings, acts, P, L) {
  const now = U.today(), out = {};
  const zr = await zoho.coqlPaged('select id, Name, Region_Rep, Sales_Rep, Active from Regions where id is not null limit 200');
  const repsIn = new Map(), put = (region, rep) => region && rep && repsIn.set(String(region), (repsIn.get(String(region)) || new Set()).add(String(rep)));
  zr.forEach(r => { put(r.id, r.Region_Rep?.id); put(r.id, r.Sales_Rep?.id); });
  for (const r of rings.values()) put(r.region, r.rep);
  const names = new Map([...P.users.values()].filter(u => u.zoho_owner_id).map(u => [String(u.zoho_owner_id), u.name]));
  for (const month of [U.addDays(now.slice(0, 7) + '-01', -1).slice(0, 7), now.slice(0, 7)]) {
    const end = lastDay(month);
    if (end > now) continue;
    const leads = new Set((await query("SELECT DISTINCT rep_zoho_id FROM pending_writes WHERE kind = 'lead' AND created_at >= $1 AND created_at < $2", [month + '-01', U.addDays(end, 1)])).map(x => String(x.rep_zoho_id)));
    const active = new Set([...acts.filter(a => a.rep && a.on.slice(0, 7) === month && /call|visit/i.test(a.type)).map(a => a.rep), ...leads]);
    const by = new Map();
    for (const r of regions) if (managerOn(regions, r.regionId, end) === r.userId) for (const c of repsIn.get(r.regionId) || []) {
      if (active.has(c) && P.byContact.get(c) !== r.userId) by.set(r.userId, (by.get(r.userId) || new Set()).add(c));
    }
    out[month] = await pay().settle(`reps:${month}`, [...by].map(([userId, set]) => ({ userId, item: 'active_rep', date: end, qty: set.size, ref: `reps:${month}`,
      note: `Logged a call, visit or lead: ${[...set].map(c => names.get(c) || 'a rep').sort().join(', ')}` })));
  }
  const want = [];
  for (const r of regions.filter(x => x.isNew)) {
    const first = recruited.filter(c => c.recruiter === r.userId && c.from >= r.from).sort((a, b) => a.day90.localeCompare(b.day90))[0];
    if (first) want.push({ userId: r.userId, item: 'region_start', date: first.day90, person: r.region, ref: `start:${r.id}:rep`, note: `First recruit active at 90 days: ${first.name}` });
    const joined = [...L.credit.values()].filter(c => c.manager_id === r.userId && c.region_id === r.regionId && U.day(c.signed_on) >= r.from)
      .map(c => (L.rows.find(x => x.contact === c.contact_id && x.year === 1 && x.amount > 0) || {}).paidOn).filter(Boolean).sort();
    if (joined.length >= 10) want.push({ userId: r.userId, item: 'region_start', date: joined[9], person: r.region, ref: `start:${r.id}:members`, note: `The region's first 10 new members` });
  }
  out.start = await pay().settle('start:', want);
  return out;
}

/** How many of the members due to renew in a pay year did */
function renewalRate(L, R, from, to, pick) {
  const firstPaid = L.rows.length ? L.rows.reduce((d, r) => (r.paidOn < d ? r.paidOn : d), '9999') : '9999', did = new Set(R.map(e => `${e.contact}:${e.year}`));
  const out = { due: 0, renewed: 0, firstDue: 0, firstRenewed: 0 };
  for (const m of L.member.values()) {
    const start = U.day(L.credit.get(m.contact_id)?.signed_on || m.start_on);
    if (!start || !pick(m)) continue;
    let n = 1;
    while (anniversary(start, n) < from) n++;
    const on = anniversary(start, n);
    if (on > to || on > U.today() || (!m.live && U.day(m.ended_on) && U.day(m.ended_on) < U.addDays(on, -EARLY))) continue;
    // Before Rep Hub kept payments, being a member still is the only sign
    const ok = did.has(`${m.contact_id}:${n + 1}`) || (on < U.addDays(firstPaid, EARLY) && !!m.live);
    out.due++; if (ok) out.renewed++;
    if (n === 1) { out.firstDue++; if (ok) out.firstRenewed++; }
  }
  return out;
}
const pct = (a, b) => (b ? Math.round(a / b * 1000) / 10 : null);

/** Year-end: worked out in the three months after the pay year ends, and always looked at by a person first */
async function yearEndPay(L, R, P, regions, set) {
  const { yearStart } = await pay().conf(), now = U.today(), y = pay().yearOf(now, yearStart), from = `${y}-${String(yearStart).padStart(2, '0')}-01`;
  if (days(from, now) > 92) return { skipped: 'Not year-end' };
  const last = anniversary(from, -1), end = U.addDays(from, -1), want = [];
  const say = r => `${r.renewed} of ${r.due} members due renewed (${pct(r.renewed, r.due)}%)`;
  if (set.bonusAt) for (const rep of P.reps.values()) {
    const c = String(P.users.get(rep.userId)?.zoho_owner_id || '');
    const r = c ? renewalRate(L, R, last, end, m => m.ring_rep === c) : { due: 0 };
    if (r.due && r.renewed / r.due * 100 >= set.bonusAt) want.push({ userId: rep.userId, item: 'renewal_bonus', date: from, ref: `year:${y}:bonus`, note: say(r), needsOk: true, okReason: 'Check the renewals before this is paid' });
  }
  for (const userId of new Set(regions.map(r => r.userId))) {
    const mine = new Set(regions.filter(r => managerOn(regions, r.regionId, end) === userId).map(r => r.regionId)), r = renewalRate(L, R, last, end, m => mine.has(m.region_id));
    const rate = r.due ? r.renewed / r.due * 100 : 0, step = set.steps.reduce((k, at, i) => (at && rate >= at ? i + 1 : k), 0);
    if (step) want.push({ userId, item: `region_step_${step}`, date: from, qty: r.renewed, ref: `year:${y}:region`, note: say(r), needsOk: true, okReason: 'Check the renewals before this is paid' });
  }
  const count = parse(await setting('payPaidUp', '{}'), {})[end.slice(0, 7)];
  if (set.teamRate && count?.n) for (const t of set.teamShares) {
    want.push({ userId: t.userId, item: 'office_bonus', date: from, qty: U.cents(count.n * set.teamRate * t.share / 100), ref: `year:${y}:team`, needsOk: true,
      okReason: count.on < end ? `Members were counted on ${count.on}, not on the last day of the year` : 'Check the member count before this is paid',
      note: `${count.n} paid-up members on ${count.on}, at ${U.money(set.teamRate)} each, ${t.share}% share` });
  }
  return pay().settle(`year:${y}:`, want);
}

/** A hand-off from Sales made before the member was in Zoho: linked once they are */
async function linkCredits() {
  let n = 0;
  for (const c of await query('SELECT c.*, h.email FROM pay_credits c JOIN sales_handoffs h ON h.id = c.handoff_id WHERE c.contact_id IS NULL')) {
    const email = String(c.email || '').toLowerCase().replace(/'/g, '');
    if (!email) continue;
    const hit = (await zoho.coql(`select id, Email, Full_Name from ${M.CONTACT} where Email = '${email}' limit 5`)).filter(x => String(x.Email || '').toLowerCase() === email);
    if (hit.length !== 1 || await one('SELECT id FROM pay_credits WHERE contact_id = $1', [String(hit[0].id)])) continue;
    await query('UPDATE pay_credits SET contact_id = $2, member_name = $3, updated_at = now() WHERE id = $1', [c.id, String(hit[0].id), hit[0].Full_Name || c.member_name]);
    await query('UPDATE sales_handoffs SET contact_id = $2 WHERE id = $1 AND contact_id IS NULL', [c.handoff_id, String(hit[0].id)]);
    n++;
  }
  return { linked: n, toConvert: await require('./convert').askMissing() };
}

/** At 90% of the yearly ceiling, and again when it is reached, the people who decide are told once */
async function ceilingAlert() {
  const c = await pay().conf();
  if (!c.ceiling) return null;
  const y = pay().yearOf(U.today(), c.yearStart), spent = await pay().spentIn(y, c.yearStart), at = spent >= c.ceiling ? 100 : spent >= c.ceiling * 0.9 ? 90 : 0;
  const key = `${y}:${c.ceiling}:${at}`;
  if (!at || (await setting('payCeilingSaid', '')) === key) return { spent };
  await q.setSetting('payCeilingSaid', key);
  await pay().notify([...new Set([...c.reviewers, ...c.approvers, await access.ownerId()])].filter(Boolean),
    at === 100 ? 'Plan pay has reached its yearly ceiling. New work now needs a pay approver before it is paid' : 'Plan pay is past 90% of its yearly ceiling', '/pay', null);
  return { told: at };
}

/** Everything that needs only Rep Hub's own tables: after the office corrects something */
async function workOut() {
  const [L, P, regions, set] = await Promise.all([ledger(), people(), regionRows(), plan()]), R = renewals(L);
  await duesPay(L, P, regions); await renewalPay(R, P); await memberPay(P); await newcomerPay(P); await ringPay(P);
  await handoffPay(L, R, P, set); await recruitPay(await recruits(P, null), P); await yearEndPay(L, R, P, regions, set);
}

let running = false;
/** The nightly run. One step failing never stops the others; each says how it went on the Pay plan page. */
async function nightly({ budgetMs = 8 * 60 * 1000 } = {}) {
  if (running) return { busy: true };
  const on = await query('SELECT starts_on FROM pay_reps WHERE active = TRUE');
  if (!on.length) return null;                                    // nobody is on the plan: ask Zoho and Books nothing
  running = true;
  const t0 = Date.now(), steps = [];
  const step = async (name, fn) => {
    if (Date.now() - t0 > budgetMs) { steps.push({ name, ok: false, text: 'Not reached in time' }); return null; }
    try { const r = await fn(); steps.push({ name, ok: true, text: r?.skipped || '' }); return r ?? true; } catch (e) {
      console.error(`[payrun] ${name}:`, e.message); steps.push({ name, ok: false, text: String(e.message).slice(0, 200) }); return null;
    }
  };
  try {
    const now = U.today(), since = on.map(r => U.day(r.starts_on)).filter(Boolean).sort()[0] || now;
    await step('New members from Sales', linkCredits);
    const rings = await step('Rings', readRings);
    const members = rings && await step('Memberships', () => readMembers(rings));
    const acts = await step('Calls and visits', () => readActivity(U.addDays(now, -240)));
    const money = members && await step('Payments in Zoho Books', readPayments);
    if (money) { await step('Credit notes', readCreditNotes); }
    await step('Bank balance', readCash);
    if (members) {
      await step('New members', () => (acts ? readNewcomers(acts) : Promise.reject(new Error('Needs the calls'))));
      await step('New rings', () => readNewRings(rings, U.addDays(since, -90)));
      await step('Members on the last day', snapshot);
      const P = await people(), regions = await regionRows(), set = await plan(), L = await ledger(), R = renewals(L);
      await step('Shares of dues', () => duesPay(L, P, regions));
      await step('Renewals', () => renewalPay(R, P));
      await step('Member pay', () => memberPay(P));
      await step('Placements and first 90 days', () => newcomerPay(P));
      await step('New ring pay', () => ringPay(P));
      const got = acts && await step('Recruits', () => recruits(P, acts));
      if (got) { await step('Recruit pay', () => recruitPay(got, P)); await step('Regional managers', () => regionPay(regions, got, rings, acts, P, L)); }
      await step('Hand-offs', () => handoffPay(L, R, P, set));
      await step('Year-end', () => yearEndPay(L, R, P, regions, set));
    }
    await step('Yearly ceiling', ceilingAlert);
    for (const r of await query('SELECT user_id FROM pay_reps WHERE active = TRUE')) await pay().reprice(r.user_id);
  } finally {
    running = false;
    await q.setSetting('payRun', JSON.stringify({ at: new Date().toISOString(), steps })).catch(() => {});
  }
  return { steps: steps.filter(s => !s.ok).map(s => `${s.name}: ${s.text}`), ran: steps.length };
}

/* ═════════ what other screens tell it ═════════ */
/** Sales hands a new member over: who signed them, whose lead it was, which region and its manager */
async function creditFromHandoff(user, h, { lead, ring, signerId }, ip) {
  const [entered, given, regions] = await Promise.all([one("SELECT rep_id FROM pending_writes WHERE kind = 'lead' AND zoho_id = $1 LIMIT 1", [String(h.lead_id)]),
    one('SELECT user_id FROM sales_assignments WHERE lead_id = $1', [String(h.lead_id)]), regionRows()]);
  const on = U.today(), region = lead?.regionId ? { id: String(lead.regionId), name: lead.region } : ring?.regionId ? { id: String(ring.regionId), name: ring.regionName } : null;
  const row = { signer: signerId || given?.user_id || user.id, leadRep: entered?.rep_id || null, manager: region ? managerOn(regions, region.id, on) : null };
  const made = await one(`INSERT INTO pay_credits (contact_id, member_name, lead_id, handoff_id, signer_id, lead_rep_id, region_id, region_name, manager_id, signed_on)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT DO NOTHING RETURNING id`, [h.contact_id || null, h.lead_name || null, String(h.lead_id), h.id, row.signer, row.leadRep, region?.id || null, region?.name || null, row.manager, on]);
  if (made) await audit(user.id, 'pay.credit.set', { credit: made.id, member: h.lead_name, before: null, after: { signer: row.signer, leadRep: row.leadRep, region: region?.name || '', manager: row.manager } }, ip);
  return made?.id || null;
}

/** An inbound lead nobody had, checked and given to a rep with a note */
async function leadAssigned(user, lead, toUserId, note, ip) {
  const rep = await pay().repOf(user.id), item = pay().itemBy.lead_assigned;
  if (!rep?.active || pay().ruleFor(rep, item).mode === 'off' || toUserId === user.id) return null;
  if (lead.salesRepId || await one("SELECT id FROM pending_writes WHERE kind = 'lead' AND zoho_id = $1 LIMIT 1", [String(lead.id)])) return null;      // a rep already owns it
  const made = eastern(lead.created) || U.today();
  return pay().addEntry(user.id, { item: 'lead_assigned', date: U.today(), person: U.clean([lead.name, lead.business].filter(Boolean).join(' of ')), note: U.long(note), proof: 'assign', ref: `assign:${lead.id}`,
    mode: pay().ruleFor(rep, item).mode, ruleReason: U.businessDays(made, U.today()) > 2 ? 'Given to a rep more than 2 business days after it came in' : !String(note || '').trim() ? 'No note was written' : null }, user.id, ip);
}

/** Member Development's call note on a hand-off: the first to call takes it on, and it counts as their call */
async function handoffCalled(user, h, index, note, ip) {
  if (!h.mdr_id) await query('UPDATE handoffs SET mdr_id = $2 WHERE id = $1 AND mdr_id IS NULL', [h.id, user.id]);
  const rep = await pay().repOf(user.id), rule = rep && pay().ruleFor(rep, pay().itemBy.handoff_call);
  if (!rep?.active || rule.mode === 'off') return null;
  return pay().addEntry(user.id, { item: 'handoff_call', date: U.today(), personId: h.member_id, person: h.member_name, ring: h.ring_name, note: U.long(note), proof: 'call', ref: `handoffcall:${h.id}:${index}`, mode: rule.mode }, user.id, ip);
}

/** A lead already in Zoho as an open lead or a member: same email, same phone, or same person at the same business */
async function leadDuplicate(b) {
  const email = String(b.email || '').trim().toLowerCase().replace(/'/g, ''), phone = String(b.phone || '').replace(/\D/g, '').slice(-10);
  const flat = s => String(s || '').toLowerCase().replace(/#\s*\d+\s*$/, '').replace(/[^a-z0-9]/g, ''), name = flat([b.firstName, b.lastName || b.name].filter(Boolean).join(' ')), firm = flat(b.company);
  const [leads, members] = await Promise.all([zoho.coql('select id, Full_Name, Company, Email, Phone, Mobile, Is_Active from Leads where Is_Active = true limit 200'),
    zoho.coql(`select id, Full_Name, Account_Name, Email, Phone, Mobile, Active from ${M.CONTACT} where Active = true limit 200`)]);
  const same = (x, business) => (email && String(x.Email || '').toLowerCase() === email && 'email') || (phone.length === 10 && [x.Phone, x.Mobile].some(p => String(p || '').replace(/\D/g, '').slice(-10) === phone) && 'phone number')
    || (name && firm && flat(x.Full_Name) === name && flat(business) === firm && 'name and business') || null;
  for (const [kind, rows] of [['a member', members.filter(x => x.Active !== false)], ['a lead', leads.filter(x => x.Is_Active !== false)]]) for (const x of rows) {
    const by = same(x, kind === 'a lead' ? x.Company : x.Account_Name?.name);
    if (by) return { kind, name: x.Full_Name || '', by };
  }
  return null;
}

/** Mileage on an expense: this person's rate, and whether the trip is one the plan pays */
async function tripFor(user, b) {
  const rep = await pay().repOf(user.id), rate = rep?.active && rep.mileageRate ? rep.mileageRate : parseFloat(await setting('mileageRate', '')) || null;
  if (!rep?.active) return { rate, type: TRIPS[b.tripType] ? b.tripType : null };
  if (!TRIPS[b.tripType]) throw Object.assign(new Error('Pick what kind of trip it was'), { trip: true });
  if (b.tripType === 'other') throw Object.assign(new Error('The pay plan does not pay for other travel. If it was agreed beforehand, pick "Approved in advance"'), { trip: true });
  return { rate, type: b.tripType };
}
const tripWaits = x => x && x.trip_type === 'approved' && !x.trip_ok_by;

/** Miles on a visit report or an event entry become a mileage expense of their own */
async function milesExpense(userId, { date, miles, type, what, ringId }) {
  const n = Number(miles) || 0;
  if (!(n > 0 && n <= 5000)) return null;
  const rep = await pay().repOf(userId), u = await q.userById(userId), rate = (rep?.active && rep.mileageRate) || parseFloat(await setting('mileageRate', '')) || 0;
  if (!rate) return null;
  const [row] = await q.addExpense({ userId, repName: u?.name, date, amount: U.cents(n * rate), category: 'Mileage', description: `${n} miles: ${what} (at $${rate.toFixed(2)} a mile)`, ringId, tripType: type, miles: n });
  return row?.id || null;
}

/** A Google Meet attendance sheet (or any list of names) → who on the plan is on it */
async function namesIn(text, P) {
  const flat = s => String(s || '').toLowerCase().replace(/[^a-z]/g, ''), lines = String(text || '').slice(0, 200000).split(/\r?\n/).map(l => l.trim()).filter(Boolean).slice(0, 2000);
  const cells = lines.map(l => l.split(/[,;\t]/).map(c => c.replace(/^"|"$/g, '').trim())), found = new Set(), used = new Set();
  for (const rep of P.reps.values()) {
    const u = P.users.get(rep.userId); if (!rep.active || !u) continue;
    const name = flat(u.name), email = String(u.email || '').toLowerCase();
    cells.forEach((row, i) => { if (row.some(c => c.toLowerCase() === email) || row.some(c => flat(c) === name) || (row.length > 1 && flat(row[0] + row[1]) === name)) { found.add(rep.userId); used.add(i); } });
  }
  return { found: [...found], others: cells.filter((r, i) => !used.has(i) && !/^(first name|name|email|participant)/i.test(r[0])).map(r => r.slice(0, 2).filter(c => /[a-z]/i.test(c)).join(' ')).filter(Boolean).slice(0, 50) };
}

/* ═════════ reports ═════════ */
async function monthReport(month) {
  const P = await people(), rows = (await query('SELECT * FROM pay_entries WHERE pay_month = $1', [month])).map(e => ({ ...pay().entryOut(e), userId: e.user_id }));
  const name = id => P.users.get(id)?.name || '', items = new Map(), by = new Map(), seats = new Map();
  for (const e of rows.filter(x => x.state === 'pay')) {
    items.set(e.item, { item: e.name, count: (items.get(e.item)?.count || 0) + 1, amount: U.cents((items.get(e.item)?.amount || 0) + e.amount) });
    by.set(e.userId, U.cents((by.get(e.userId) || 0) + e.amount));
    // An item two seats share goes to the one this person holds
    const held = P.reps.get(e.userId)?.seats || [], seat = (pay().itemBy[e.item]?.seats || []).find(s => held.includes(s)) || 'other';
    seats.set(seat, U.cents((seats.get(seat) || 0) + e.amount));
  }
  const pick = f => rows.filter(f).map(e => ({ id: e.id, who: name(e.userId), item: e.name, date: e.date, about: [e.person, e.ring].filter(Boolean).join(', '), reason: e.reason, note: e.note }));
  return { month, monthName: U.monthName(month), total: U.sum(rows.filter(e => e.state === 'pay'), e => e.amount),
    people: [...by].map(([id, amount]) => ({ name: name(id), amount })).sort((a, b) => b.amount - a.amount), seats: [...seats].map(([seat, amount]) => ({ seat, amount })), items: [...items.values()].sort((a, b) => b.amount - a.amount),
    over: pick(e => /^Past the limit/.test(e.reason)), late: pick(e => /^The visit report was filed/.test(e.reason)),
    noProof: pick(e => e.state !== 'unpaid' && e.item !== 'adjustment' && ((['office', 'claim', 'hours', 'cold'].includes(e.proof) && !e.note) || /No note/.test(e.reason))) };
}
/** quarter: "2027-1" is the first three months of the pay year that starts in 2027 */
async function quarterReport(key) {
  const c = await pay().conf(), set = await plan(), now = U.today(), [y, n] = String(key || '').split('-').map(Number);
  const year = y > 2000 ? y : pay().yearOf(now, c.yearStart), m0 = `${year}-${String(c.yearStart).padStart(2, '0')}`;
  const all = Array.from({ length: 11 }).reduce(l => [...l, U.nextMonth(l[l.length - 1])], [m0]), cur = Math.max(0, all.indexOf(now.slice(0, 7)));
  const k = n >= 1 && n <= 4 ? n : Math.floor(cur / 3) + 1, months = all.slice(k * 3 - 3, k * 3), from = months[0] + '-01', to = lastDay(months[2]);
  const L = await ledger(), R = renewals(L), rows = await query("SELECT item, amount, pay_month, entry_date, person_id FROM pay_entries WHERE state IN ('pay','hold')");
  const inQ = rows.filter(e => months.includes(e.pay_month)), first = L.rows.filter(r => r.year === 1 && r.paidOn >= from && r.paidOn <= to);
  const newDues = U.sum(first, r => r.amount), paidOut = U.sum(inQ.filter(e => ['new_member', 'lead_signed', 'region_new'].includes(e.item)), e => Number(e.amount));
  const rate = renewalRate(L, R, from, to, () => true), cost = U.sum(inQ, e => Number(e.amount));
  return { year, quarter: k, from, to, pay: cost, yearPay: await pay().spentIn(year, c.yearStart), ceiling: c.ceiling || null, share: c.ceiling ? U.cents(c.ceiling / 4) : null,
    newDues, newDuesPaidOut: paidOut, newDuesShare: pct(paidOut, newDues), renewal: { ...rate, rate: pct(rate.renewed, rate.due), firstRate: pct(rate.firstRenewed, rate.firstDue) },
    devSpent: set.devSpent, devCap: set.devCap, cash: c.cash, cashFloor: c.cashFloor || null, toCheck: (await waitingDues()).length };
}

/* ═════════ routes ═════════ */
function mount(r, { guard, run, notSelf, onPlan, monthParam, netlifySite }) {
  const no = (...a) => U.no(...a), int = v => parseInt(v, 10) || 0;
  const nameById = async () => { const n = await pay().nameMap(); return id => (id ? n[id] || '' : ''); };
  const userOr = async v => { if (!v) return null; const u = await q.userById(String(v)); if (!u) throw no(400, 'Pick a person from the list'); return u.id; };
  const own = (req, ...list) => { if (list.includes(req.user.id)) throw no(403, 'This decides your own pay, so someone else has to do it'); };
  const repUser = async contact => (contact ? (await one('SELECT id FROM users WHERE zoho_owner_id = $1 LIMIT 1', [contact]))?.id || null : null);

  /* Everything a person may need to check, set right or answer */
  r.get('/hub/pay/checks', ...guard('review'), run(async (req, res) => {
    const who = await nameById(), now = U.today();
    const [dues, credits, members, fresh, rings, regions, events, trips, set, ran, hand, cands] = await Promise.all([
      waitingDues(), query('SELECT * FROM pay_credits ORDER BY signed_on DESC, id DESC LIMIT 300'),
      query('SELECT contact_id, name, live, start_on, made_on, tier, ring_name, region_id, region_name FROM pay_members ORDER BY name'), query('SELECT n.*, m.ring_name, m.ring_rep, m.live FROM pay_newcomers n LEFT JOIN pay_members m ON m.contact_id = n.contact_id ORDER BY n.joined_on DESC LIMIT 200'),
      query('SELECT * FROM pay_rings ORDER BY launched_on DESC'), regionRows(), query('SELECT * FROM pay_events ORDER BY event_date DESC LIMIT 50'),
      query("SELECT id, user_id, rep_name, entry_date, amount, miles, description FROM expenses WHERE trip_type = 'approved' AND trip_ok_by IS NULL AND status = 'Submitted' ORDER BY entry_date"), plan(), setting('payRun', 'null'),
      query("SELECT id, member_id, member_name, rep_name, reason, at_risk, mdr_id, created_at FROM handoffs ORDER BY created_at DESC LIMIT 200"), query('SELECT id, name, stage, recruiter_id, handoff_id, account_id, started_on, bonus_ok_by FROM rep_candidates WHERE archived = FALSE ORDER BY name')]);
    const has = new Set(credits.map(c => c.contact_id)), since = U.addDays(now, -365), firstStart = await begins();
    const regionNames = new Map(members.filter(m => m.region_id).map(m => [m.region_id, m.region_name]));
    regions.forEach(x => regionNames.set(x.regionId, x.region || regionNames.get(x.regionId)));
    res.json({ run: parse(ran, null), plan: set, trips: TRIPS,
      dues: dues.map(d => ({ ref: d.ref, kind: d.kind, invoice: d.invoice_no || '', customer: d.customer || '', contactId: d.contact_id, date: U.day(d.paid_on), amount: Number(d.amount), why: d.why || '' })),
      credits: credits.map(c => ({ id: c.id, contactId: c.contact_id, member: c.member_name || '', signedOn: U.day(c.signed_on), signerId: c.signer_id, signer: who(c.signer_id), leadRepId: c.lead_rep_id, leadRep: who(c.lead_rep_id),
        regionId: c.region_id, region: c.region_name || '', managerId: c.manager_id, manager: who(c.manager_id), linked: !!c.contact_id, checkedBy: who(c.checked_by) })),
      // Joined since shortly before the plan started, with nobody credited
      missing: members.filter(m => m.live && !has.has(m.contact_id) && U.day(m.start_on) && U.day(m.start_on) >= [since, U.addDays(firstStart, -60)].sort().pop()).map(m => ({ contactId: m.contact_id, name: m.name, startOn: U.day(m.start_on), ring: m.ring_name || '', regionId: m.region_id })),
      members: members.filter(m => m.live).map(m => ({ id: m.contact_id, name: m.name })),
      newcomers: fresh.filter(n => n.live !== false).map(n => ({ id: n.contact_id, name: n.name, ring: n.ring_name || '', ...checklist(n), marks: parse(n.marks, {}) })),
      rings: rings.map(x => ({ id: x.ring_id, name: x.ring_name, launchedOn: U.day(x.launched_on), day90: U.addDays(U.day(x.launched_on), 90), checkedOn: U.day(x.checked_on), paying: x.paying == null ? null : Number(x.paying), need: RING_MIN })),
      regions: [...regionNames].map(([id, name]) => ({ id, name })).sort((a, b) => String(a.name).localeCompare(String(b.name))),
      managers: regions.map(x => ({ ...x, name: who(x.userId) })), events: events.map(e => ({ id: e.id, date: U.day(e.event_date), name: e.name, people: parse(e.user_ids, []).map(who) })),
      waitingTrips: trips.map(x => ({ id: x.id, who: x.rep_name || who(x.user_id), date: U.day(x.entry_date), amount: Number(x.amount), miles: Number(x.miles) || 0, what: x.description || '', self: x.user_id === req.user.id })),
      handoffs: hand.map(h => ({ id: h.id, memberId: h.member_id, member: h.member_name || '', rep: h.rep_name || '', reason: h.reason || '', atRisk: !!h.at_risk, mdrId: h.mdr_id, mdr: who(h.mdr_id), on: eastern(h.created_at) })),
      candidates: cands.map(c => ({ id: c.id, name: c.name, stage: c.stage, recruiterId: c.recruiter_id, recruiter: who(c.recruiter_id), handoffId: c.handoff_id, accountId: c.account_id, account: who(c.account_id), startedOn: U.day(c.started_on), okBy: who(c.bonus_ok_by) })),
      people: (await q.allUsers()).filter(u => u.active !== false).map(u => ({ userId: u.id, name: u.name })).sort((a, b) => String(a.name).localeCompare(String(b.name))) });
  }));

  /** Read Zoho and Books again now. On Netlify it goes to the background job. */
  r.post('/hub/pay/run', ...guard('review'), run(async (req, res) => {
    if (!(await one('SELECT user_id FROM pay_reps WHERE active = TRUE LIMIT 1'))) throw no(400, 'Nobody is on the pay plan yet, so there is nothing to read. Add a person in Set-up first');
    await audit(req.user.id, 'pay.run', {}, req.ip);
    const site = netlifySite(req);
    if (site && await require('../routes').kickBackground(site, 'nightly-background?pay=1')) return res.json({ started: true });
    res.json({ started: false, ...(await nightly({ budgetMs: 20000 })) });
  }));

  /** Who is credited with a member. Changing it moves pay that is not locked yet. */
  r.put('/hub/pay/credits/:id', ...guard('review'), run(async (req, res) => {
    const b = req.body || {}, id = int(req.params.id), was = id ? await one('SELECT * FROM pay_credits WHERE id = $1', [id]) : null;
    if (id && !was) throw no(404, 'That record is gone');
    const contact = was?.contact_id || digits(b.contactId) || null, m = contact && await one('SELECT name FROM pay_members WHERE contact_id = $1', [contact]);
    if (!was && !m) throw no(400, 'Pick the member');
    const signer = b.signerId !== undefined ? await userOr(b.signerId) : was?.signer_id || null, leadRep = b.leadRepId !== undefined ? await userOr(b.leadRepId) : was?.lead_rep_id || null;
    const on = b.signedOn || U.day(was?.signed_on), region = b.regionId !== undefined ? digits(b.regionId) || null : was?.region_id || null, regions = await regionRows();
    if (!U.isDay(on)) throw no(400, 'Pick the date they joined');
    const regionName = region ? regions.find(x => x.regionId === region)?.region || (await one('SELECT region_name FROM pay_members WHERE region_id = $1 LIMIT 1', [region]))?.region_name || null : null;
    const manager = region ? managerOn(regions, region, on) : null;
    own(req, was?.signer_id, was?.lead_rep_id, was?.manager_id, signer, leadRep, manager);
    const vals = [contact, m?.name || was?.member_name || null, signer, leadRep, region, regionName, manager, on, req.user.id];
    const row = was ? await one('UPDATE pay_credits SET contact_id = $2, member_name = $3, signer_id = $4, lead_rep_id = $5, region_id = $6, region_name = $7, manager_id = $8, signed_on = $9, checked_by = $10, updated_at = now() WHERE id = $1 RETURNING id', [id, ...vals])
      : await one('INSERT INTO pay_credits (contact_id, member_name, signer_id, lead_rep_id, region_id, region_name, manager_id, signed_on, checked_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT DO NOTHING RETURNING id', vals);
    if (!row) throw no(409, 'This member already has a record');
    const who = await nameById();
    await audit(req.user.id, 'pay.credit.set', { credit: row.id, member: vals[1], before: was ? { signer: who(was.signer_id), leadRep: who(was.lead_rep_id), region: was.region_name || '', signedOn: U.day(was.signed_on) } : null,
      after: { signer: who(signer), leadRep: who(leadRep), region: regionName || '', signedOn: on } }, req.ip);
    await workOut();
    // Already on a reviewed statement: that stays, and the office is told to put it right by hand
    const locked = contact ? await query("SELECT user_id, SUM(amount) AS t FROM pay_entries WHERE person_id = $1 AND proof_ref LIKE 'dues:%' AND statement_id IS NOT NULL GROUP BY user_id", [contact]) : [];
    const moved = locked.filter(x => ![signer, leadRep, manager].includes(x.user_id) && Number(x.t) !== 0);
    res.json({ ok: true, id: row.id, warning: moved.length ? `Already paid on this member to ${moved.map(x => `${who(x.user_id)} (${U.money(Number(x.t))})`).join(', ')}. Put that right with an adjustment.` : '' });
  }));

  /** A payment Rep Hub could not place: whose dues it is, or not dues at all */
  r.put('/hub/pay/dues', ...guard('review'), run(async (req, res) => {
    const b = req.body || {}, d = await one('SELECT * FROM pay_dues WHERE ref = $1', [String(b.ref || '')]);
    if (!d) throw no(404, 'That payment is gone');
    const contact = b.dues ? digits(b.contactId || d.contact_id) : d.contact_id;
    if (b.dues && !(await one('SELECT contact_id FROM pay_members WHERE contact_id = $1', [contact]))) throw no(400, 'Pick the member');
    const c = contact && await one('SELECT * FROM pay_credits WHERE contact_id = $1', [contact]), m = contact && await one('SELECT ring_id, ring_name, ring_rep FROM pay_members WHERE contact_id = $1', [contact]);
    own(req, c?.signer_id, c?.lead_rep_id, c?.manager_id, await repUser(m?.ring_rep));
    await query('UPDATE pay_dues SET status = $2, contact_id = $3, decided_by = $4, why = $5, ring_id = COALESCE(ring_id, $6), ring_name = COALESCE(ring_name, $7), ring_rep = COALESCE(ring_rep, $8) WHERE ref = $1',
      [d.ref, b.dues ? 'matched' : 'other', contact || null, req.user.id, b.dues ? 'Matched by the office' : 'Not dues (the office)', m?.ring_id || null, m?.ring_name || null, m?.ring_rep || null]);
    await audit(req.user.id, 'pay.dues.matched', { invoice: d.invoice_no, customer: d.customer, amount: Number(d.amount), dues: !!b.dues, member: contact || '' }, req.ip);
    await workOut();
    res.json({ ok: true });
  }));

  /** The onboarding checklist: dates Rep Hub could not see */
  r.put('/hub/pay/newcomers/:id', ...guard('review'), run(async (req, res) => {
    const n = await one('SELECT n.*, m.ring_rep FROM pay_newcomers n LEFT JOIN pay_members m ON m.contact_id = n.contact_id WHERE n.contact_id = $1', [req.params.id]), b = req.body || {};
    if (!n) throw no(404, 'That member is not on the list');
    own(req, await repUser(n.ring_rep));
    const marks = parse(n.marks, {}), before = { ...marks, joined: U.day(n.joined_on) };
    for (const k of ['call48', 'call30', 'call60', 'meeting1', 'meeting2']) if (b[k] !== undefined) {
      if (b[k] && (!U.isDay(b[k]) || b[k] > U.today())) throw no(400, 'Pick a date that has passed');
      if (b[k]) marks[k] = b[k]; else delete marks[k];
    }
    const joined = b.joined || U.day(n.joined_on);
    if (!U.isDay(joined)) throw no(400, 'Pick the date they joined');
    await query('UPDATE pay_newcomers SET marks = $2, joined_on = $3, updated_at = now(), updated_by = $4 WHERE contact_id = $1', [n.contact_id, JSON.stringify(marks), joined, req.user.id]);
    await audit(req.user.id, 'pay.newcomer.set', { member: n.name, before, after: { ...marks, joined } }, req.ip);
    await newcomerPay(await people());
    res.json({ ok: true });
  }));

  r.put('/hub/pay/rings/:id', ...guard('review'), run(async (req, res) => {
    const x = await one('SELECT * FROM pay_rings WHERE ring_id = $1', [req.params.id]), on = String(req.body?.launchedOn || '');
    if (!x) throw no(404, 'That ring is not on the list');
    own(req, await repUser(x.ring_rep));
    if (!U.isDay(on)) throw no(400, 'Pick the date the ring started');
    await query('UPDATE pay_rings SET launched_on = $2, checked_on = NULL, paying = NULL, set_by = $3 WHERE ring_id = $1', [x.ring_id, on, req.user.id]);
    await audit(req.user.id, 'pay.ring.set', { ring: x.ring_name, before: { startedOn: U.day(x.launched_on) }, after: { startedOn: on } }, req.ip);
    await ringPay(await people());
    res.json({ ok: true });
  }));

  /** One manager for each region, from a date. A new one ends the one before. */
  r.post('/hub/pay/regions', ...guard('review'), run(async (req, res) => {
    const b = req.body || {}, region = digits(b.regionId), from = String(b.from || ''), userId = await userOr(b.userId), name = U.clean(b.region, 120);
    if (!region || !U.isDay(from)) throw no(400, 'Pick the region and the date it starts');
    const cur = (await regionRows()).filter(x => x.regionId === region && !x.to).pop();
    own(req, userId, cur?.userId);
    if (cur && cur.from >= from) throw no(400, `The manager now started on ${cur.from}. Pick a later date.`);
    if (cur) await query('UPDATE pay_regions SET ends_on = $2 WHERE id = $1', [cur.id, U.addDays(from, -1)]);
    if (userId) await query('INSERT INTO pay_regions (region_id, region_name, user_id, starts_on, new_region, set_by) VALUES ($1,$2,$3,$4,$5,$6)', [region, name, userId, from, !!b.isNew, req.user.id]);
    const who = await nameById();
    await audit(req.user.id, 'pay.region.set', { region: name, before: { manager: who(cur?.userId) }, after: { manager: who(userId) }, from }, req.ip);
    await workOut();
    res.json({ ok: true });
  }));

  /** Ask people to work an event. They see it when they log their hours. */
  r.post('/hub/pay/events', ...guard('review'), run(async (req, res) => {
    const b = req.body || {}, name = U.clean(b.name, 160), ids = [...new Set((Array.isArray(b.userIds) ? b.userIds : []).map(String))];
    if (!name || !U.isDay(b.date)) throw no(400, 'Enter the event and its date');
    if (!ids.length) throw no(400, 'Pick who is asked to work it');
    for (const id of ids) await onPlan(id);
    await query('INSERT INTO pay_events (event_date, name, user_ids, asked_by) VALUES ($1,$2,$3,$4)', [b.date, name, JSON.stringify(ids), req.user.id]);
    await audit(req.user.id, 'pay.event.asked', { date: b.date, note: name }, req.ip);
    await pay().notify(ids, `You are asked to work ${name} on ${b.date}. Log your hours on My pay afterwards`, '/my-pay', req.user.id);
    res.status(201).json({ ok: true });
  }));
  r.delete('/hub/pay/events/:id', ...guard('review'), run(async (req, res) => { await query('DELETE FROM pay_events WHERE id = $1', [int(req.params.id)]); res.json({ ok: true }); }));
  r.get('/hub/pay/mine/events', ...guard('mine'), run(async (req, res) => {
    res.json((await query('SELECT * FROM pay_events WHERE event_date >= $1 ORDER BY event_date DESC', [U.addDays(U.today(), -60)])).filter(e => parse(e.user_ids, []).includes(req.user.id) && U.day(e.event_date) <= U.today())
      .map(e => ({ id: e.id, date: U.day(e.event_date), name: e.name })));
  }));

  /** A trip marked "approved in advance" counts only once it is confirmed */
  r.post('/hub/pay/trips/:id', ...guard('review'), run(async (req, res) => {
    const x = await one("SELECT id, user_id, amount FROM expenses WHERE id = $1 AND trip_type = 'approved' AND trip_ok_by IS NULL AND status = 'Submitted'", [int(req.params.id)]);
    if (!x) throw no(404, 'That trip is not waiting');
    own(req, x.user_id);
    const ok = req.body?.ok === true, note = U.clean(req.body?.note, 300);
    if (!ok && !note) throw no(400, 'Say why: the person sees it');
    if (ok) await query('UPDATE expenses SET trip_ok_by = $2 WHERE id = $1', [x.id, req.user.id]);
    else await q.declineExpense(x.id, req.user.id, note);
    await audit(req.user.id, ok ? 'pay.trip.confirmed' : 'pay.trip.declined', { rep: x.user_id, total: Number(x.amount), note: note || undefined }, req.ip);
    res.json({ ok: true });
  }));

  /** Hand-offs and recruits: the links the pay follows */
  r.put('/hub/pay/handoffs/:id', ...guard('review'), run(async (req, res) => {
    const h = await one('SELECT * FROM handoffs WHERE id = $1', [int(req.params.id)]), b = req.body || {};
    if (!h) throw no(404, 'That hand-off is gone');
    const mdr = b.mdrId !== undefined ? await userOr(b.mdrId) : h.mdr_id, risk = typeof b.atRisk === 'boolean' ? b.atRisk : !!h.at_risk;
    own(req, h.mdr_id, mdr, h.rep_user_id);
    await query('UPDATE handoffs SET at_risk = $2, mdr_id = $3 WHERE id = $1', [h.id, risk, mdr]);
    const who = await nameById();
    await audit(req.user.id, 'pay.handoff.set', { member: h.member_name, before: { atRisk: !!h.at_risk, calledBy: who(h.mdr_id) }, after: { atRisk: risk, calledBy: who(mdr) } }, req.ip);
    await workOut();
    res.json({ ok: true });
  }));
  r.put('/hub/pay/candidates/:id', ...guard('review'), run(async (req, res) => {
    const c = await one('SELECT * FROM rep_candidates WHERE id = $1', [int(req.params.id)]), b = req.body || {};
    if (!c) throw no(404, 'That candidate is gone');
    const rec = b.recruiterId !== undefined ? await userOr(b.recruiterId) : c.recruiter_id, acc = b.accountId !== undefined ? await userOr(b.accountId) : c.account_id;
    const hand = b.handoffId !== undefined ? int(b.handoffId) || null : c.handoff_id, on = b.startedOn !== undefined ? b.startedOn || null : U.day(c.started_on);
    const h = hand && await one('SELECT * FROM handoffs WHERE id = $1', [hand]);
    if (hand && !h) throw no(400, 'Pick the hand-off from the list');
    if (on && !U.isDay(on)) throw no(400, 'Pick the date they started');
    if (rec && rec === acc) throw no(400, 'Someone cannot recruit themself');
    own(req, c.recruiter_id, rec, h?.rep_user_id);
    const okBy = b.bonusOk === undefined ? c.bonus_ok_by : b.bonusOk ? c.bonus_ok_by || req.user.id : null;
    await query('UPDATE rep_candidates SET recruiter_id = $2, account_id = $3, handoff_id = $4, started_on = $5, bonus_ok_by = $6, updated_at = now() WHERE id = $1', [c.id, rec, acc, hand, on, okBy]);
    const who = await nameById(), say = (x, d) => ({ recruiter: who(x.recruiter_id), account: who(x.account_id), handoff: x.handoff_id || '', startedOn: d || '', approvedInAdvance: who(x.bonus_ok_by) });
    await audit(req.user.id, 'pay.recruit.set', { member: c.name, before: say(c, U.day(c.started_on)), after: say({ recruiter_id: rec, account_id: acc, handoff_id: hand, bonus_ok_by: okBy }, on) }, req.ip);
    await workOut();
    res.json({ ok: true });
  }));

  /** Targets, LifeStage dues, the bank account and the development budget */
  r.put('/hub/pay/plan', ...guard('approve'), run(async (req, res) => {
    const b = req.body || {}, was = await plan(), num = (v, what, top = 1e7) => { if (v == null || v === '') return null; const n = Number(v); if (!Number.isFinite(n) || n < 0 || n > top) throw no(400, `${what} is not right`); return n; };
    if (b.bonusAt !== undefined || b.steps !== undefined) await q.setSetting('payTargets', JSON.stringify({ bonusAt: b.bonusAt === undefined ? was.bonusAt : num(b.bonusAt, 'The bonus target', 100),
      steps: b.steps === undefined ? was.steps : [0, 1, 2].map(i => num((b.steps || [])[i], 'A target', 100)) }));
    if (b.prices !== undefined) {
      const from = String(b.pricesFrom || ''), prices = Object.fromEntries(TIERS.map(t => [t, num((b.prices || {})[t], `The dues for ${t}`)]).filter(([, v]) => v));
      if (from && !U.isDay(from)) throw no(400, 'Pick the date these dues start');
      // A set with nothing in it takes that date away again
      await q.setSetting('payPrices', JSON.stringify([...was.priceSets.filter(s => s.from !== from), ...(Object.keys(prices).length ? [{ from, prices }] : [])].sort((x, y) => x.from.localeCompare(y.from))));
    }
    if (b.teamRate !== undefined || b.teamShares !== undefined) {
      const shares = b.teamShares === undefined ? was.teamShares : (Array.isArray(b.teamShares) ? b.teamShares : []).map(x => ({ userId: String(x.userId || ''), share: num(x.share, 'A share', 100) })).filter(x => x.share);
      const P = await people(), { approvers } = await pay().conf(), share = (list, id) => list.find(x => x.userId === id)?.share || 0;
      for (const x of shares) {
        if (!P.reps.get(x.userId)?.active) throw no(400, 'Add that person to the pay plan first');
        if (approvers.includes(x.userId)) throw no(400, `${P.users.get(x.userId)?.name || 'That person'} approves pay, so they take no Admin Team bonus`);
      }
      if (new Set(shares.map(x => x.userId)).size !== shares.length) throw no(400, 'Each person can have one share');
      if (U.sum(shares, x => x.share) > 100) throw no(400, 'The shares come to more than 100%');
      const rate = b.teamRate === undefined ? was.teamRate : num(b.teamRate, 'The amount for each member', 1000);
      if (share(shares, req.user.id) !== share(was.teamShares, req.user.id) || (share(shares, req.user.id) && rate !== was.teamRate)) throw no(403, 'Nobody can set their own share. Someone else has to do this one.');
      await q.setSetting('payTeam', JSON.stringify({ rate, shares }));
    }
    if (b.upgradeMonths !== undefined) { const n = num(b.upgradeMonths, 'The months', 36); if (!Number.isInteger(n) || n < 1) throw no(400, 'Enter whole months'); await q.setSetting('payUpgradeMonths', String(n)); }
    if (b.cashAccount !== undefined) await q.setSetting('payCashAccount', U.clean(b.cashAccount, 120));
    for (const [k, s, what] of [['cashFloor', 'payCashFloor', 'The amount'], ['devSpent', 'payDevSpent', 'The amount spent'], ['devCap', 'payDevCap', 'The budget']]) if (b[k] !== undefined) await q.setSetting(s, String(num(b[k], what) ?? ''));
    if (b.cash !== undefined) await q.setSetting('payCash', JSON.stringify(b.cash === '' || b.cash == null ? null : { balance: num(b.cash, 'The balance'), at: new Date().toISOString(), by: req.user.name }));
    await audit(req.user.id, 'pay.plan.set', { before: was, after: await plan() }, req.ip);
    await workOut();
    for (const x of await query('SELECT user_id FROM pay_reps')) await pay().reprice(x.user_id);
    res.json({ ok: true });
  }));

  /** Google Meet's attendance sheet, or any list of names: ticks everyone on the plan who is on it */
  r.post('/hub/pay/attendance/import', ...guard('review'), run(async (req, res) => {
    const b = req.body || {}, item = pay().itemBy[b.item || 'rep_meeting'];
    if (!item || item.how !== 'meeting') throw no(400, 'Pick which meeting item');
    if (!U.isDay(b.date) || b.date > U.today()) throw no(400, 'Pick the date of the meeting');
    const P = await people(), list = await namesIn(b.text, P), out = { ticked: [], others: list.others, skipped: [] };
    for (const id of list.found) {
      const rep = P.reps.get(id), mode = pay().ruleFor(rep, item).mode, name = P.users.get(id)?.name || '';
      if (id === req.user.id || mode === 'off') { out.skipped.push(name); continue; }
      await pay().addEntry(id, { item: item.key, date: b.date, proof: 'meeting', ref: `meeting:${b.date}`, mode, note: 'From the attendance sheet', decidedBy: req.user.id }, req.user.id, req.ip);
      out.ticked.push(name);
    }
    res.json(out);
  }));

  r.get('/hub/pay/report/month/:month', ...guard('review'), run(async (req, res) => res.json(await monthReport(monthParam(req.params.month)))));
  r.get('/hub/pay/report/quarter', ...guard('review'), run(async (req, res) => res.json(await quarterReport(req.query.q))));
}

module.exports = { mount, nightly, workOut, ledger, creditFromHandoff, leadAssigned, handoffCalled, leadDuplicate, tripFor, tripWaits, milesExpense, TRIPS,
  _test: { yearNo, checklist, matchInvoice, anniversary, namesIn, renewalRate, priceSets, pricesOn, yearEndPay, snapshot, plan } };
