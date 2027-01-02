'use strict';
/**
 * A new member's lead, joined to the member's own contact in Zoho, so the
 * people who found and signed them are never lost. The office approves each
 * one in Rep Hub's Approvals. Rep Hub never makes a second contact, business
 * or deal: with no contact or business to join the lead to, nothing is sent.
 */
const { q, query } = require('../db');
const zoho = require('../lib/zoho');
const { M } = require('../domain');

const digits = v => String(v || '').replace(/[^0-9A-Za-z_-]/g, '');
const payloadOf = r => (typeof r.payload === 'string' ? JSON.parse(r.payload) : r.payload || {});

/** Ask the office to join them. One request for each lead, even if it was sent back. */
async function ask(h) {
  if (!h || !h.lead_id || !h.contact_id) return null;
  const lead = String(h.lead_id);
  if ((await query("SELECT payload FROM pending_writes WHERE kind = 'convert'")).some(r => String(payloadOf(r).leadId) === lead)) return null;
  const [row] = await q.addWriteRequest({ kind: 'convert', repId: h.by_user || 'rep-hub', repName: h.by_name || 'Rep Hub', repZohoId: null,
    payload: { leadId: lead, contactId: String(h.contact_id), name: h.lead_name || '', company: h.business || '', email: h.email || '', phone: h.phone || '' },
    summary: `Convert the lead ${h.lead_name || lead} into their member record` });
  return row?.id || null;
}

/** Hand-offs whose member is known now but whose lead is still loose */
async function askMissing() {
  let n = 0;
  for (const h of await query(`SELECT h.*, COALESCE(h.contact_id, c.contact_id) AS member FROM sales_handoffs h JOIN pay_credits c ON c.handoff_id = h.id
    WHERE COALESCE(h.contact_id, c.contact_id) IS NOT NULL AND h.status <> 'Not joining'`)) if (await ask({ ...h, contact_id: h.member })) n++;
  return n;
}

/** The office said yes: convert the lead in Zoho into the contact that is already there */
async function run(p) {
  const leadId = digits(p.leadId), contactId = digits(p.contactId), c = await zoho.getRecord(M.CONTACT, contactId).catch(e => { if (e.status === 404) return null; throw e; });
  if (!c) throw new Error('the member is not in Zoho any more');
  const account = c.Account_Name?.id;
  // Without a business to use, Zoho would make a new one from the lead
  if (!account) throw new Error('this member has no business on their Zoho contact. Add it there, then approve this again');
  const done = { contactId, already: false };
  try {
    const out = await zoho.request(`/Leads/${leadId}/actions/convert`, { method: 'POST', body: { data: [{ overwrite: false, notify_lead_owner: false, notify_new_entity_owner: false,
      Accounts: { id: String(account) }, Contacts: { id: contactId } }] } });
    const r = out?.data?.[0];
    if (!r || r.status === 'error') throw Object.assign(new Error(r?.message || 'no answer came back'), { body: r });
  } catch (e) {
    const code = e.body?.data?.[0]?.code || e.body?.code;
    if (code !== 'ID_ALREADY_CONVERTED') throw e;
    done.already = true;
  }
  return done;
}

module.exports = { ask, askMissing, run };
