'use strict';
/**
 * Symbiz Hub: one sign-in, a workspace per department.
 *
 *   Organisation  →  Workspace  →  Membership (a person and a role)
 *
 * The hub uses Rep Hub's accounts and sign-in (same people, same password,
 * same 2-step code), so nobody gets a second login. What it adds is the
 * question "which department workspaces can this person open, and as what?"
 *
 * Who controls what:
 *  - The owner of the organisation (Rep Hub's owner; before anyone has claimed
 *    ownership, every Rep Hub admin) has everything: an admin of every workspace.
 *  - Each workspace has its own admins. They run that workspace: they add and
 *    remove its people, choose their roles, and invite someone new.
 *  - Member Support is today's Rep Hub. Everyone with a Rep Hub account is in
 *    it, with a role that follows their Rep Hub role. It is managed in Rep Hub.
 *  - Inviting someone new from a workspace makes an account for that workspace
 *    only (a "hub-only" account): it is marked with a Member Support
 *    membership of 'none', so it is not in Member Support.
 *
 * Rep Hub itself is not changed by any of this.
 */
const crypto = require('crypto');
const { q, query, one, audit } = require('../db');
const cfg = require('../config');
const auth = require('../auth');
const access = require('../access');
const reminders = require('../reminders');

const ORG = { id: 'symbiz', name: 'Symbiz' };

/* The workspace catalogue. status: live (in use), preview (being tried out),
   planned (shown so people know it is coming; cannot be opened). */
const CATALOGUE = [
  { key: 'member-support', name: 'Member Support', status: 'live', sort: 1, url: '/hub/member-support',
    blurb: 'Reps, Growth Rings, visits, members and hours. Today\'s Rep Hub.' },
  { key: 'sales', name: 'Sales', status: 'live', sort: 2, url: '/hub/sales',
    blurb: 'Leads, the lead map, logging calls to Zoho, areas and the weekly numbers.' },
  { key: 'leadership', name: 'Leadership', status: 'live', sort: 3, url: '/hub/leadership',
    blurb: "Every department's numbers on one page, the L10 meeting, people and access, and the audit log." },
  { key: 'operations', name: 'Operations', status: 'planned', sort: 4, url: null,
    blurb: 'Events, summits and the back office. Planned for 2027.' },
];
const byKey = Object.fromEntries(CATALOGUE.map(w => [w.key, w]));

/* Roles inside a workspace, most powerful first */
const ROLES = ['admin', 'manager', 'member', 'viewer'];
const ROLE_LABEL = { admin: 'Workspace admin', manager: 'Manager', member: 'Member', viewer: 'Viewer' };
const rank = r => { const i = ROLES.indexOf(r); return i < 0 ? 99 : i; };

/* Kept on Member Support for accounts made from a workspace: not in it */
const NONE = 'none';

/* Rep Hub role → Member Support role */
const FROM_REPHUB = { admin: 'admin', staff: 'manager', rep: 'member' };

/** The organisation and its workspaces exist once; created on first use. */
let seeded = false;
async function seed() {
  if (seeded) return;
  await query('INSERT INTO organisations (id, name) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING', [ORG.id, ORG.name]);
  // Side by side: one wait for the database, not one per workspace
  await Promise.all(CATALOGUE.map(w => query(`INSERT INTO workspaces (id, org_id, key, name, status, sort) VALUES ($1,$2,$3,$4,$5,$6)
      ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, status = EXCLUDED.status, sort = EXCLUDED.sort`,
    [`${ORG.id}:${w.key}`, ORG.id, w.key, w.name, w.status, w.sort])));
  seeded = true;
}
const wsId = key => `${ORG.id}:${key}`;

/** Who someone is and which workspaces they can open. Also sent back with a
    sign-in, so the hub opens without asking a second time. */
async function meOf(u) {
  const [, owner, mine, pay] = await Promise.all([
    seed(),
    isOrgOwner(u),
    query('SELECT w.key, m.role FROM memberships m JOIN workspaces w ON w.id = m.workspace_id WHERE m.user_id = $1', [u.id]),
    require('./pay').accessOf(u).catch(() => null),      // My pay and Pay plan in the menu
  ]);
  const direct = new Map(mine.map(m => [m.key, m]));
  const workspaces = CATALOGUE.map(w => {
    let role = owner ? 'admin' : storedRole(w.key, u.role, direct.get(w.key));
    if (w.status === 'planned') role = null;
    return { key: w.key, name: w.name, status: w.status, blurb: w.blurb, url: w.url, role,
      roleLabel: role ? (owner ? 'Owner' : ROLE_LABEL[role]) : null,
      canManage: role === 'admin' && w.key !== 'member-support' };
  });
  return { user: { id: u.id, name: u.name, email: u.email, rephubRole: u.role }, org: ORG, owner, workspaces, pay: { mine: !!pay?.mine, office: !!pay?.review },
    roles: ROLES.map(k => ({ key: k, label: ROLE_LABEL[k] })) };
}

/** Is this person the organisation's owner (an admin everywhere)? */
async function isOrgOwner(user) {
  if (!user || user.role === 'rep') return false;
  const owner = await access.ownerId();
  return owner ? user.id === owner : user.role === 'admin';
}

/** A role from a stored membership row ('none' and missing are both "not in it") */
function storedRole(key, rephubRole, row) {
  if (key === 'member-support') return row && row.role === NONE ? null : FROM_REPHUB[rephubRole] || null;
  return row && row.role !== NONE ? row.role : null;
}

/** This person's role in one workspace, or null. */
async function roleIn(user, key, { owner } = {}) {
  if (!user || !byKey[key]) return null;
  if (owner ?? await isOrgOwner(user)) return 'admin';
  const row = await one('SELECT role FROM memberships WHERE workspace_id = $1 AND user_id = $2', [wsId(key), user.id]);
  return storedRole(key, user.role, row);
}

/** Express guard: signed in and at least `min` in workspace `key`. */
function requireWorkspace(key, min = 'viewer') {
  return [auth.authRequired, async (req, res, next) => {
    try {
      await seed();
      const ws = byKey[key];
      if (!ws) return res.status(404).json({ error: 'No such workspace' });
      if (ws.status === 'planned') return res.status(403).json({ error: `${ws.name} is not open yet` });
      const role = await roleIn(req.user, key);
      if (!role || rank(role) > rank(min)) {
        return res.status(403).json({ error: role
          ? `Only ${ws.name} admins can do that.`
          : `Your account is not in the ${ws.name} workspace. Ask its admin to add you.`, workspace: key });
      }
      req.workspace = { key, role };
      next();
    } catch (e) { next(e); }
  }];
}
/** requireWorkspace, with the workspace taken from the URL */
function requireWorkspaceParam(min) {
  return [auth.authRequired, (req, res, next) => requireWorkspace(req.params.key, min)[1](req, res, next)];
}

async function setMembership(key, userId, role, by) {
  await query(`INSERT INTO memberships (workspace_id, user_id, org_id, role, added_by) VALUES ($1,$2,$3,$4,$5)
    ON CONFLICT (workspace_id, user_id) DO UPDATE SET role = EXCLUDED.role`, [wsId(key), userId, ORG.id, role, by]);
}

const escHtml = v => String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** The invitation email. Returns whether it is on its way. */
async function sendInvite({ name, email, link, by, workspace, userId }) {
  if (!cfg.mail.enabled) return false;
  const first = escHtml(String(name).split(' ')[0]), from = escHtml(by.name || 'Symbiz');
  const html = `<!doctype html><html><body style="margin:0;background:#F2F5EC;font-family:-apple-system,Segoe UI,Arial,sans-serif;">
  <div style="max-width:520px;margin:0 auto;padding:26px 18px;">
    <h1 style="font-size:19px;color:#1E2A20;margin:0 0 8px;">You are invited to Symbiz Hub</h1>
    <p style="color:#3A4537;font-size:14.5px;line-height:1.6;margin:0 0 18px;">${first}, ${from} has added you to the
      <strong>${escHtml(workspace)}</strong> workspace. Choose a password to get started; you will sign in with this
      email address.</p>
    <p style="margin:0 0 18px;"><a href="${escHtml(link)}" style="display:inline-block;background:#2E5132;color:#fff;text-decoration:none;
      padding:11px 20px;border-radius:8px;font-weight:600;">Choose my password</a></p>
    <p style="color:#687163;font-size:12.5px;line-height:1.5;margin:0;">The link works for 7 days. If you were not expecting this, you can ignore it.</p>
  </div></body></html>`;
  try {
    await reminders.queueEmail(email, `${String(by.name || 'Symbiz').split(' ')[0]} has invited you to Symbiz Hub`, html,
      { userId, kind: 'invite', replyTo: by.email });
    return true;
  } catch (e) { console.error('[hub invite]', e.message); return false; }
}

function mount(r, { wrap, kickBackground, netlifySite, siteUrl, recordOwner }) {
  async function setupLink(req, userId) {
    const token = crypto.randomBytes(32).toString('hex');
    await q.addLoginToken(token, userId, new Date(Date.now() + 7 * 86400000).toISOString(), req.ip, 'setpassword');
    return `${siteUrl(req)}/hub/?setup=${token}`;
  }

  /** Who I am and which workspaces I can open */
  r.get('/hub/me', auth.authRequired, wrap(async (req, res) => { res.json(await meOf(req.user)); }));

  /** Who is in a workspace, and who could be added (its admins only) */
  r.get('/hub/workspaces/:key/people', ...requireWorkspaceParam('admin'), wrap(async (req, res) => {
    const key = req.params.key;
    const [users, rows, ownerId] = await Promise.all([
      q.allUsers(),
      query('SELECT user_id, role, created_at FROM memberships WHERE workspace_id = $1', [wsId(key)]),
      access.ownerId(),
    ]);
    const row = new Map(rows.map(x => [x.user_id, x]));
    const active = users.filter(u => u.active !== false);
    const isOwner = u => (ownerId ? u.id === ownerId : u.role === 'admin');
    const members = [];
    for (const u of active) {
      const base = { userId: u.id, name: u.name, email: u.email, invited: !u.last_login_at };
      if (isOwner(u)) { members.push({ ...base, role: 'admin', roleLabel: 'Owner', source: 'owner' }); continue; }
      const role = storedRole(key, u.role, row.get(u.id));
      if (!role) continue;
      members.push({ ...base, role, roleLabel: ROLE_LABEL[role], source: key === 'member-support' ? 'rephub' : 'direct' });
    }
    members.sort((a, b) => rank(a.role) - rank(b.role) || String(a.name).localeCompare(String(b.name)));
    const inIt = new Set(members.map(m => m.userId));
    res.json({
      workspace: { key, name: byKey[key].name, editable: key !== 'member-support' },
      members,
      candidates: key === 'member-support' ? []
        : active.filter(u => !inIt.has(u.id)).map(u => ({ userId: u.id, name: u.name, email: u.email }))
          .sort((a, b) => String(a.name).localeCompare(String(b.name))),
      roles: ROLES.map(k => ({ key: k, label: ROLE_LABEL[k] })),
    });
  }));

  /** Add someone who has an account, or change their role */
  r.put('/hub/workspaces/:key/people/:userId', ...requireWorkspaceParam('admin'), wrap(async (req, res) => {
    const { key, userId } = req.params;
    if (key === 'member-support') return res.status(400).json({ error: 'Member Support people are managed in Rep Hub' });
    const role = String(req.body?.role || '');
    if (!ROLES.includes(role)) return res.status(400).json({ error: 'Choose a role' });
    const user = await q.userById(userId);
    if (!user || user.active === false) return res.status(404).json({ error: 'No active account for that person' });
    if (await isOrgOwner(user)) return res.status(400).json({ error: 'The owner is an admin of every workspace already' });
    if (userId === req.user.id && role !== 'admin' && !(await isOrgOwner(req.user)) && !(await otherAdmins(key, userId))) {
      return res.status(400).json({ error: 'You are the only admin here. Make someone else an admin first.' });
    }
    await setMembership(key, user.id, role, req.user.id);
    await audit(req.user.id, 'hub.membership.set', { workspace: key, user: user.id, role }, req.ip);
    res.json({ ok: true });
  }));

  /** Take someone out of a workspace */
  r.delete('/hub/workspaces/:key/people/:userId', ...requireWorkspaceParam('admin'), wrap(async (req, res) => {
    const { key, userId } = req.params;
    if (key === 'member-support') return res.status(400).json({ error: 'Member Support people are managed in Rep Hub' });
    if (userId === req.user.id && !(await isOrgOwner(req.user)) && !(await otherAdmins(key, userId))) {
      return res.status(400).json({ error: 'You are the only admin here. Make someone else an admin first.' });
    }
    await query('DELETE FROM memberships WHERE workspace_id = $1 AND user_id = $2', [wsId(key), userId]);
    await audit(req.user.id, 'hub.membership.remove', { workspace: key, user: userId }, req.ip);
    res.json({ ok: true });
  }));

  /**
   * Invite someone new to this workspace: makes their account (for this
   * workspace only) and emails them a link to choose a password. Someone who
   * already has an account is simply added.
   */
  r.post('/hub/workspaces/:key/invite', ...requireWorkspaceParam('admin'), wrap(async (req, res) => {
    const key = req.params.key;
    if (key === 'member-support') return res.status(400).json({ error: 'Member Support people are added in Rep Hub' });
    const name = String(req.body?.name || '').trim().replace(/\s+/g, ' ').slice(0, 120);
    const email = String(req.body?.email || '').trim().toLowerCase();
    const role = String(req.body?.role || 'member');
    if (!name) return res.status(400).json({ error: 'Enter their name' });
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: 'Enter a real email address' });
    if (!ROLES.includes(role)) return res.status(400).json({ error: 'Choose a role' });

    const found = await q.anyUserByEmail(email);
    if (found && found.active === false) {
      return res.status(409).json({ error: 'That email belongs to an account that was switched off. Ask the owner to switch it back on.' });
    }
    if (found) {
      const user = await q.userById(found.id);
      if (await isOrgOwner(user)) return res.status(400).json({ error: 'The owner is an admin of every workspace already' });
      await setMembership(key, found.id, role, req.user.id);
      await audit(req.user.id, 'hub.membership.set', { workspace: key, user: found.id, role, via: 'invite' }, req.ip);
      return res.json({ ok: true, existing: true, name: user.name });
    }

    const id = `u_${Date.now().toString(36)}${crypto.randomBytes(2).toString('hex')}`;
    // Rep Hub's most limited role, with no Zoho contact: in Rep Hub itself it
    // sees nothing. Its password is unknowable until they choose their own.
    await q.insertUser({ id, email, name, phone: null, role: 'rep', region: null, zoho_owner_id: null,
      password_hash: auth.hash(crypto.randomBytes(24).toString('hex')) });
    await setMembership('member-support', id, NONE, req.user.id);
    await setMembership(key, id, role, req.user.id);
    const link = await setupLink(req, id);
    const sent = await sendInvite({ name, email, link, by: req.user, workspace: byKey[key].name, userId: id });
    await audit(req.user.id, 'hub.invite', { workspace: key, user: id, role, emailed: sent }, req.ip);
    // With email switched off, the admin gets the link to pass on themselves
    res.status(201).json({ ok: true, invited: true, emailed: sent, link: sent ? undefined : link });
  }));

  /** A new set-up link for someone invited who has not signed in yet */
  r.post('/hub/workspaces/:key/people/:userId/resend', ...requireWorkspaceParam('admin'), wrap(async (req, res) => {
    const { key, userId } = req.params;
    const user = await q.userById(userId);
    const m = await one('SELECT role FROM memberships WHERE workspace_id = $1 AND user_id = $2', [wsId(key), userId]);
    if (!user || !m || m.role === NONE) return res.status(404).json({ error: 'That person is not in this workspace' });
    if (user.last_login_at) return res.status(400).json({ error: 'They have signed in already. They can use "Forgotten your password?".' });
    const link = await setupLink(req, user.id);
    const sent = await sendInvite({ name: user.name, email: user.email, link, by: req.user, workspace: byKey[key].name, userId: user.id });
    await audit(req.user.id, 'hub.invite.resent', { workspace: key, user: user.id, emailed: sent }, req.ip);
    res.json({ ok: true, emailed: sent, link: sent ? undefined : link });
  }));

  require('./sales').mount(r, { need: min => requireWorkspace('sales', min), wrap, kickBackground, netlifySite, recordOwner, siteUrl });
  require('./search').mount(r, { wrap, requireWorkspaceParam, CATALOGUE });
  /* A crash in someone's browser, for Leadership → System health. Signed-in
     people only (the token is checked), so the log cannot be filled from outside. */
  r.post('/hub/errors', auth.authRequired, wrap(async (req, res) => {
    const b = req.body || {};
    await require('../errorlog').record({ source: 'browser', place: String(b.place || '').slice(0, 300),
      message: String(b.message || 'Browser error'), stack: b.stack ? String(b.stack) : null, userId: req.user.id });
    res.status(204).end();
  }));
  /** Leadership admins: what has gone wrong, grouped */
  r.get('/hub/leadership/errors', ...requireWorkspace('leadership', 'admin'), wrap(async (req, res) => {
    const out = await require('../errorlog').summary(req.query.days);
    // Emails Rep Hub has queued but not sent (Keturah, 18 Dec: exit emails sat a month unseen)
    const { query } = require('../db');
    const mail = await query(`SELECT count(*) FILTER (WHERE status IN ('pending','sending')) AS waiting,
        count(*) FILTER (WHERE status = 'failed' AND created_at > now() - interval '30 days') AS failed,
        min(created_at) FILTER (WHERE status IN ('pending','sending')) AS oldest,
        max(error) FILTER (WHERE status = 'failed' AND created_at > now() - interval '30 days') AS error
      FROM mail_outbox`).catch(() => []);
    const m = mail[0] || {};
    res.json({ ...out, outbox: { waiting: Number(m.waiting) || 0, failed: Number(m.failed) || 0, oldest: m.oldest || null, error: m.error || null } });
  }));
  require('./tools').mount(r, { wrap, requireWorkspaceParam, requireWorkspace, peopleIn, isOrgOwner, roleIn, rank, byKey, CATALOGUE, wsId, ROLES, ROLE_LABEL, storedRole, seed });
  require('./pay').mount(r, { wrap, netlifySite });
  require('./leadership').mount(r, { wrap, lead: min => requireWorkspace('leadership', min), siteUrl });
}

/** Everyone in a workspace, with their role there (the owner counts as admin) */
async function peopleIn(key) {
  await seed();
  const [users, rows, ownerId] = await Promise.all([
    q.allUsers(),
    query('SELECT user_id, role FROM memberships WHERE workspace_id = $1', [wsId(key)]),
    access.ownerId(),
  ]);
  const row = new Map(rows.map(x => [x.user_id, x]));
  const isOwner = u => (ownerId ? u.id === ownerId : u.role === 'admin');
  return users.filter(u => u.active !== false).map(u => {
    const role = isOwner(u) ? 'admin' : storedRole(key, u.role, row.get(u.id));
    return role ? { userId: u.id, name: u.name, email: u.email, role, owner: isOwner(u) } : null;
  }).filter(Boolean).sort((a, b) => String(a.name).localeCompare(String(b.name)));
}

async function otherAdmins(key, userId) {
  const row = await one("SELECT COUNT(*)::int AS c FROM memberships WHERE workspace_id = $1 AND role = 'admin' AND user_id <> $2",
    [wsId(key), userId]);
  return !!(row && row.c);
}

/** Each person's departments (live workspaces they are in), for many people at once */
async function departmentsOf(users) {
  await seed();
  const rows = await query('SELECT m.user_id, w.key, m.role FROM memberships m JOIN workspaces w ON w.id = m.workspace_id');
  const by = new Map();
  rows.forEach(r => { const k = String(r.user_id); if (!by.has(k)) by.set(k, new Map()); by.get(k).set(r.key, r); });
  const out = {};
  for (const u of users) {
    const owner = await isOrgOwner(u);
    const direct = by.get(String(u.id)) || new Map();
    out[u.id] = CATALOGUE.filter(w => w.status === 'live')
      .map(w => ({ key: w.key, name: w.name, role: owner ? 'admin' : storedRole(w.key, u.role, direct.get(w.key)) }))
      .filter(w => w.role);
  }
  return out;
}

module.exports = { mount, meOf, departmentsOf, CATALOGUE, ROLES, roleIn, isOrgOwner, requireWorkspace, ORG, peopleIn };
