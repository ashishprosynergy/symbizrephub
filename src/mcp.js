'use strict';
/**
 * Rep Hub for Claude (Jeremy, 28 Oct: "what do I need to do to give my
 * Claude access to the Rep Hub?").
 *
 * A Model Context Protocol server: Claude (claude.ai → Settings → Connectors
 * → Add custom connector) is given a private link, /api/mcp/<key>, made by
 * each person in Rep Hub (Access & security → Connect Claude). Every question
 * Claude asks is answered by Rep Hub's own API, signed in as that person, so
 * Claude sees exactly what they see in the app and nothing else. Read only:
 * Claude can look things up and summarise, never change anything.
 *
 * Streamable HTTP, stateless: each POST carries one JSON-RPC message (or a
 * batch) and gets a JSON answer. No sessions, so it suits Netlify Functions.
 */
const crypto = require('crypto');

const PROTOCOL = '2025-06-18';
const MAX_TEXT = 90000;

/* A list tool takes an optional search (matched against every text field)
   and a limit, so Claude can ask for just what it needs. */
const listArgs = (extra = {}) => ({
  type: 'object',
  properties: {
    search: { type: 'string', description: 'Only rows containing this text (a name, town, ring, business…). Case does not matter.' },
    limit: { type: 'integer', description: 'Most rows to return (default 100, at most 500).' },
    ...extra,
  },
});
const DEPT = { department: { type: 'string', enum: ['sales', 'member-support', 'leadership'], description: 'The department: sales, member-support or leadership.' } };
const dept = a => encodeURIComponent(String(a.department || '').toLowerCase().replace(/[^a-z-]/g, ''));
const weeks = a => Math.max(4, Math.min(53, parseInt(a.weeks, 10) || 13));
const day = v => /^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? v : '';
const TOOLS = [
  { name: 'overview', path: '/stats', description: 'Headline numbers: active members, rings, members not in a ring, calls overdue and due, renewals. Start here for "how are we doing".' },
  { name: 'list_rings', path: '/rings', list: true, description: 'Growth Rings with their rep, facilitator, member count, status, meeting rhythm and last/next rep visit.' },
  { name: 'list_members', path: '/members', list: true, description: 'Members with their ring, rep, membership level (Seedling, Sapling, Mighty Oak, Bookshelf), phone, email, address and dates. Use search for a name or town.' },
  { name: 'members_not_in_a_ring', path: '/members/no-ring', list: true, description: 'Active members who are not in any Growth Ring.' },
  { name: 'onboarding', path: '/onboarding', description: 'Where each member without a ring is in onboarding (Not started, First call completed, Prospecting, Visiting a group, Group deciding…), keyed by member id. Pair with members_not_in_a_ring for names.' },
  { name: 'calls_and_visits_logged', path: '/activities', list: true, description: 'Calls, meetings and visits reps have logged, with the outcome, notes and next due date.' },
  { name: 'rep_visits', path: '/visits', list: true, description: 'Ring visits booked and done.' },
  { name: 'ring_meetings', path: '/meetings', list: true, description: 'Growth Ring meetings (held, planned, cancelled) with attendance where taken.' },
  { name: 'events', path: '/events', list: true, description: 'Events and summits shown in Rep Hub, with dates, places and registration counts.' },
  { name: 'event_registrations', path: a => `/events/${encodeURIComponent(String(a.event_id || '').replace(/[^0-9]/g, ''))}/registrations`, list: true,
    args: { event_id: { type: 'string', description: 'The event id, from the events tool.' } }, required: ['event_id'],
    description: 'Everyone registered for one event, with their guests, status and contact details.' },
  { name: 'reps_overview', path: '/manager/snapshot', description: 'How each rep is doing: calls logged, rings never visited, quiet rings, overdue members and the warnings the office sees. Office only.' },
  { name: 'ar_over_60_days', path: '/members/ar', list: true, description: 'Members with unpaid invoices more than 60 days old, matched to their rep, and whether they have been contacted.' },
  { name: 'hours', path: '/time', list: true, description: 'Hours reps have logged, with status (submitted, approved, sent).' },
  { name: 'expenses', path: '/expenses', list: true, description: 'Expenses, mileage and driver claims, with status. Receipts are not included.' },
  { name: 'reports', path: '/reports', description: 'The list of reports Rep Hub can run, by key.' },
  { name: 'run_report', path: a => `/reports/${encodeURIComponent(String(a.key || '').replace(/[^a-z0-9-]/gi, ''))}`, list: true,
    args: { key: { type: 'string', description: 'The report key, from the reports tool.' } }, required: ['key'], description: 'Run one report and get its rows.' },
  { name: 'member_development_handoffs', path: '/handoffs', list: true, description: 'Members reps have handed to Member Development, with the reason, status and call notes.' },
  { name: 'oak_tree_coaches', path: '/coaches', list: true, description: 'Mighty Oak (Oak Tree) members, who is willing to coach and their areas of strength.' },
  { name: 'rep_candidates', path: '/candidates', description: 'People who might become reps, with their stage and notes. Only for the people the office has chosen.' },
  { name: 'summits', path: '/summits', list: true, description: 'Summits with their planning checklists and progress.' },
  { name: 'symbiz_calendar', path: '/calendar/symbiz', description: 'L10, facilitator and forum calls from the Symbiz calendar for the next 45 days, with join links.' },

  /* ── Symbiz Hub: every department (Sales, Member Support, Leadership). Each answers only if the
     person is in that department in the hub (the hub's owner is in all of them). Private messages
     between two people are deliberately left out. ── */
  { name: 'hub_departments', path: '/hub/me', description: 'Symbiz Hub: which departments this person is in and their role in each (admin, manager, member, viewer). Start here for anything about the hub.' },
  { name: 'hub_directory', path: '/hub/directory', list: true, rows: 'people', description: 'Everyone in the Symbiz Hub with their departments and roles.' },
  { name: 'department_team', path: a => `/hub/ws/${dept(a)}/team`, args: DEPT, required: ['department'], description: 'The people in one department and their roles.' },
  { name: 'department_l10', path: a => `/hub/ws/${dept(a)}/l10?weeks=${weeks(a)}`, args: { ...DEPT, weeks: { type: 'integer', description: 'Weeks of scorecard to include (4 to 53, default 13).' } }, required: ['department'],
    description: "One department's L10 (EOS): rocks, to-dos, issues, headlines, the weekly scorecard, the meeting schedule and past L10 meetings with ratings and recaps." },
  { name: 'department_meetings', path: a => `/hub/ws/${dept(a)}/meetings?from=${day(a.from)}&to=${day(a.to)}`, list: true, rows: 'meetings',
    args: { ...DEPT, from: { type: 'string', description: 'First day, YYYY-MM-DD (default 30 days ago).' }, to: { type: 'string', description: 'Last day, YYYY-MM-DD (default 120 days ahead).' } }, required: ['department'],
    description: "One department's meetings: title, time, link, agenda, notes, shared notes, who attended and the recap." },
  { name: 'department_chat', path: a => `/hub/ws/${dept(a)}/chat`, list: true, rows: 'messages', args: DEPT, required: ['department'],
    description: "One department's team chat (the latest messages). Private one-to-one messages are not included." },
  { name: 'sales_overview', path: '/hub/sales/summary', description: 'Sales headline numbers: leads, calls this week and month against quota, follow-ups due, conversions.' },
  { name: 'sales_leads', path: '/hub/sales/leads', list: true, rows: 'leads', description: 'Open sales leads from Zoho with status, source, state, sales rep and who has them in the hub. Use search for a name, business, state or status.' },
  { name: 'sales_lead_history', path: a => `/hub/sales/leads/${encodeURIComponent(String(a.lead_id || '').replace(/[^0-9A-Za-z]/g, ''))}/history`,
    args: { lead_id: { type: 'string', description: 'The lead id, from sales_leads.' } }, required: ['lead_id'], description: 'Every call, note and meeting on one lead, newest first.' },
  { name: 'sales_calls', path: a => `/hub/sales/calls?days=${Math.max(7, Math.min(400, parseInt(a.days, 10) || 90))}`, list: true, rows: 'calls',
    args: { days: { type: 'integer', description: 'How many days back (7 to 400, default 90).' } }, description: 'Sales calls and visits logged in the hub, with who made them, the result and notes.' },
  { name: 'sales_team', path: '/hub/sales/team', description: 'The Sales team: each person, their states (area), quota and settings.' },
  { name: 'sales_conversions', path: '/hub/sales/conversions', description: 'Leads converted to members, by month and by person.' },
  { name: 'sales_rings', path: '/hub/sales/rings', list: true, rows: 'rings', description: 'Growth Rings as Sales sees them: place, size, room for new members.' },
  { name: 'sales_handoffs', path: '/hub/sales/handoffs', list: true, rows: 'handoffs', description: 'New members Sales has handed to Member Support, with status and suggested ring.' },
  { name: 'sales_inactive_members', path: '/hub/sales/members/inactive', list: true, rows: 'members', description: 'Inactive (past) members Sales may win back.' },
  { name: 'leadership_overview', path: '/hub/leadership/overview', description: 'Leadership overview: the headline numbers across every department.' },
  { name: 'leadership_access', path: '/hub/leadership/access', description: 'Who has access to which department and with what role. Leadership admins only.' },
  { name: 'audit_log', path: a => `/hub/leadership/audit${a.search ? '?q=' + encodeURIComponent(String(a.search).slice(0, 80)) : ''}`, list: true, rows: 'entries',
    description: 'The audit log: every change in the hub, who made it and when, newest first. Search matches a person, action or detail. Leadership admins only.' },
  { name: 'system_health', path: a => `/hub/leadership/errors?days=${[1, 7, 30].includes(Number(a.days)) ? Number(a.days) : 7}`,
    args: { days: { type: 'integer', description: '1, 7 or 30 days (default 7).' } }, description: 'Faults on the server and crashes in browsers, grouped. Leadership admins only.' },
];

const textOf = v => typeof v === 'string' ? v : JSON.stringify(v);
function trimRows(data, args, key = 'rows') {
  let rows = Array.isArray(data) ? data : (data && Array.isArray(data[key]) ? data[key] : null);
  if (!rows) return data;
  const want = String(args.search || '').trim().toLowerCase();
  if (want) rows = rows.filter(r => textOf(r).toLowerCase().includes(want));
  const limit = Math.min(500, Math.max(1, parseInt(args.limit, 10) || 100));
  const out = { total: rows.length, returned: Math.min(limit, rows.length), rows: rows.slice(0, limit) };
  if (!Array.isArray(data)) { const { [key]: _all, ...restOf } = data; return { ...restOf, ...out }; }
  return out;
}
function asText(data) {
  let text = JSON.stringify(data, null, 1);
  if (text.length > MAX_TEXT) text = text.slice(0, MAX_TEXT) + '\n… (cut short: ask with a search or a smaller limit)';
  return text;
}

/**
 * Answer one JSON-RPC message. `callApi(path)` asks Rep Hub's API as the
 * person who owns the link and resolves to { status, data }.
 */
async function handleMessage(msg, { callApi, who }) {
  const reply = result => ({ jsonrpc: '2.0', id: msg.id, result });
  const fail = (code, message) => ({ jsonrpc: '2.0', id: msg.id ?? null, error: { code, message } });
  if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') return fail(-32600, 'Invalid request');
  const isNotice = msg.id === undefined || msg.id === null;
  switch (msg.method) {
    case 'initialize':
      return reply({
        protocolVersion: (msg.params && msg.params.protocolVersion) || PROTOCOL,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'symbiz-rep-hub', title: 'Symbiz Rep Hub', version: '1.1.0' },
        instructions: `Symbiz Network's Rep Hub: Growth Rings, members, reps, calls, events and summits, read from Zoho CRM and Rep Hub. ` +
          `Also the Symbiz Hub's departments (Sales, Member Support, Leadership): leads, sales calls, L10s, meetings, team chat and the audit log; ` +
          `call hub_departments first to see which this person can open. Private one-to-one messages are never available. ` +
          `You are signed in as ${who}, and see what they see in the app. Read only. Member numbers follow the name (e.g. "Amos Zook #0901"). ` +
          `Use search and limit on list tools rather than fetching everything.`,
      });
    case 'ping': return reply({});
    case 'tools/list':
      return reply({ tools: TOOLS.map(t => {
        const inputSchema = t.list ? listArgs(t.args) : { type: 'object', properties: { ...(t.args || {}) } };
        if (t.required) inputSchema.required = t.required;
        return { name: t.name, title: t.name.replace(/_/g, ' ').replace(/^./, c => c.toUpperCase()), description: t.description,
          inputSchema, annotations: { readOnlyHint: true, openWorldHint: false } };
      }) });
    case 'tools/call': {
      const p = msg.params || {}, args = p.arguments || {};
      const tool = TOOLS.find(t => t.name === p.name);
      if (!tool) return fail(-32602, `Unknown tool: ${p.name}`);
      for (const k of tool.required || []) if (!args[k]) return reply({ isError: true, content: [{ type: 'text', text: `Missing ${k}` }] });
      const path = typeof tool.path === 'function' ? tool.path(args) : tool.path;
      try {
        const { status, data } = await callApi(path);
        if (status >= 400) return reply({ isError: true, content: [{ type: 'text', text: (data && data.error) || `Rep Hub answered ${status}` }] });
        return reply({ content: [{ type: 'text', text: asText(tool.list ? trimRows(data, args, tool.rows) : data) }] });
      } catch (e) {
        return reply({ isError: true, content: [{ type: 'text', text: 'Rep Hub could not answer: ' + e.message }] });
      }
    }
    default:
      if (isNotice || msg.method.startsWith('notifications/')) return null;     // nothing to answer
      return fail(-32601, `Method not found: ${msg.method}`);
  }
}

const newKey = () => crypto.randomBytes(24).toString('hex');
const hashKey = k => crypto.createHash('sha256').update(String(k)).digest('hex');

module.exports = { TOOLS, handleMessage, newKey, hashKey, trimRows, PROTOCOL };
