'use strict';
/**
 * The proof behind one pay entry: the call note, visit report, payment,
 * attendance or hand-off it was paid on, read from where it is kept.
 * The person sees their own; whoever reviews pay sees everyone's, with links
 * to the record in Zoho and Zoho Books.
 */
const { query, one } = require('../db');
const cfg = require('../config');
const zoho = require('../lib/zoho');
const { M } = require('../domain');

const parse = (s, d) => { try { return (typeof s === 'string' ? JSON.parse(s) : s) ?? d; } catch { return d; } };
const crm = (module, id) => `https://crm.zoho.com/crm/tab/${module}/${encodeURIComponent(id)}`;
const paymentUrl = id => `https://books.zoho.com/app/${encodeURIComponent(cfg.books.orgId)}#/paymentsreceived/${encodeURIComponent(id)}`;

async function proofOf(e, U, payrun) {
  const ref = String(e.proof_ref || ''), [kind, a = '', b = ''] = ref.split(':'), rest = ref.slice(kind.length + 1);
  const rows = [], links = [], add = (label, value) => { if (value != null && value !== '') rows.push({ label, value: String(value) }); };
  const member = id => id && links.push({ label: 'Member in Zoho', url: crm('Contacts', id) });
  const name = async id => (id ? (await one('SELECT name FROM users WHERE id = $1', [id]))?.name || '' : '');
  const payment = async r => {
    const d = await one('SELECT * FROM pay_dues WHERE ref = $1', [r]);
    if (!d) return;
    add(d.kind === 'refund' ? 'Refunded on' : d.kind === 'credit' ? 'Credit note of' : 'Paid on', U.day(d.paid_on)); add('Amount', U.money(Number(d.amount))); add('Invoice', d.invoice_no); add('Customer', d.customer);
    const id = d.kind === 'refund' ? r.split(':')[1] : d.kind === 'credit' ? '' : r.split(':')[0];
    if (id && cfg.books.orgId) links.push({ label: 'Payment in Zoho Books', url: paymentUrl(id) });
  };
  let title = 'Entry';
  if (kind === 'zoho') {
    title = e.proof === 'visit' ? 'Visit report' : 'Call log';
    const z = await zoho.getRecord(M.ACTIVITY, a).catch(() => null);
    if (z) {
      add('Kind', z.Visit_Type); add('Date', z.Visit_Date); add('Logged for', z.Rep?.name); add('Ring', z.Growth_Ring_Group?.name); add('Member', z.Member?.name); add('How it went', z.Outcome); add('Notes', z.Visit_Notes);
      member(z.Member?.id);
    } else add('In Zoho', 'The record was not found. It may have been deleted there.');
  } else if (kind === 'lead') {
    title = 'Lead form';
    const w = await one('SELECT * FROM pending_writes WHERE id = $1', [parseInt(a, 10) || 0]), p = w && parse(w.payload, {});
    if (w) {
      add('Sent in', U.day(w.created_at)); add('Name', [p.firstName, p.lastName || p.name].filter(Boolean).join(' ')); add('Business', p.company); add('Region', p.regionName || (p.regionNone ? 'None of the regions' : '')); add('Email', p.email); add('Phone', p.phone);
      add('Agreed to be contacted', p.permission ? 'Yes' : 'No'); add('Office decision', { approved: 'Approved', rejected: `Sent back: ${w.note || ''}` }[w.status] || 'Waiting');
      if (w.zoho_id) links.push({ label: 'Lead in Zoho', url: crm('Leads', w.zoho_id) });
    }
  } else if (kind === 'assign') { title = 'Lead given out'; links.push({ label: 'Lead in Zoho', url: crm('Leads', a) }); } else if (['handoffcall', 'save', 'hand'].includes(kind)) {
    title = kind === 'handoffcall' ? 'Hand-off call' : 'Hand-off';
    const h = await one('SELECT * FROM handoffs WHERE id = $1', [parseInt(a, 10) || 0]);
    if (h) {
      add('Member', h.member_name); add('Handed off', U.day(h.created_at)); add('Handed off by', h.rep_name); add('Reason', h.reason); add('At risk of leaving', h.at_risk ? 'Yes' : 'No');
      const notes = parse(h.notes, []), n = kind === 'handoffcall' ? [notes[parseInt(b, 10)]] : notes;
      n.filter(Boolean).forEach(x => add(`Call by ${x.by || ''}, ${U.day(x.at)}`, x.text));
      member(h.member_id);
    }
  } else if (kind === 'dues') { title = 'Payment'; await payment(rest); member(e.person_id); } else if (kind === 'up') {
    title = 'Upgrade';
    const u = await one('SELECT * FROM pay_upgrades WHERE id = $1', [parseInt(a, 10) || 0]);
    if (u) { add('Moved', `${u.from_tier} to ${u.to_tier}`); add('Seen on', U.day(u.seen_on)); }
    await payment(rest.slice(a.length + 1)); member(e.person_id);
  } else if (kind === 'renew') {
    title = 'Renewal payment';
    for (const r of (await payrun.ledger()).rows.filter(x => x.contact === a && String(x.year) === b)) await payment(r.ref);
    member(a);
  } else if (kind === 'members') {
    title = 'Paid-up members';
    const u = await one('SELECT zoho_owner_id FROM users WHERE id = $1', [e.user_id]);
    for (const m of u?.zoho_owner_id ? await query('SELECT * FROM pay_snapshots WHERE month = $1 AND ring_rep = $2 AND paid_up = TRUE ORDER BY ring_name, name', [a, String(u.zoho_owner_id)]) : []) add(m.ring_name || 'Ring', m.name);
  } else if (kind === 'new') {
    title = 'First 90 days';
    const n = await one('SELECT * FROM pay_newcomers WHERE contact_id = $1', [a]), c = n && payrun._test.checklist(n);
    if (c) { add('Joined', c.joined); add('48-hour call', c.call48); add('30-day call', c.call30); add('60-day call', c.call60); add('First ring meeting', c.meeting1); add('Second ring meeting', c.meeting2); }
    member(a);
  } else if (kind === 'ring') {
    title = 'New ring';
    const x = await one('SELECT * FROM pay_rings WHERE ring_id = $1', [a]);
    if (x) { add('Ring', x.ring_name); add('Started', U.day(x.launched_on)); add('Checked', U.day(x.checked_on)); add('Paying members', x.paying); }
  } else if (kind === 'meeting') {
    title = 'Attendance'; add('Meeting on', a);
    for (const p of e.item === 'rep_meeting' ? await query('SELECT * FROM pay_meet_people WHERE met_on = $1 AND user_id = $2', [a, e.user_id]) : []) add('On Google Meet', `As ${p.name || 'a guest'}, ${p.minutes} minutes`);
    if (e.entered_by === e.user_id) add('Sent in by', await name(e.user_id));
  } else if (kind === 'recruit') title = 'Recruit'; else if (kind === 'year') title = 'Year-end figures'; else if (['reps', 'start'].includes(kind)) title = 'Region figures';
  else { title = e.proof === 'office' ? 'Added by the office' : 'Entered by hand'; add('Entered by', await name(e.entered_by)); add('Miles', e.miles); }
  if (!rows.some(x => x.label === 'Notes')) add('Note', e.note);
  if (e.decided_by) add('Checked by', await name(e.decided_by));
  return { title, rows, links };
}

function mount(r, { auth, wrap }) {
  const pay = require('./pay'), payrun = require('./payrun');
  r.get('/hub/pay/entries/:id/proof', auth.authRequired, wrap(async (req, res) => {
    const e = await one('SELECT * FROM pay_entries WHERE id = $1', [parseInt(req.params.id, 10) || 0]), can = await pay.accessOf(req.user);
    if (!e || (e.user_id !== req.user.id && !can.review)) return res.status(404).json({ error: 'No such entry' });
    const p = await proofOf(e, pay.util, payrun);
    res.json({ title: p.title, rows: p.rows, links: can.review ? p.links : [] });          // reps do not use Zoho
  }));
}

module.exports = { mount };
