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
 * Who belongs where:
 *  - The owner of the organisation (Rep Hub's owner; before anyone has claimed
 *    ownership, every Rep Hub admin) is an admin of every workspace.
 *  - Member Support is today's Rep Hub. Everyone with a Rep Hub account is in
 *    it already, with a role that follows their Rep Hub role. It is managed in
 *    Rep Hub, so it cannot be edited here.
 *  - Every other workspace has its own list, kept in `memberships` and edited
 *    by that workspace's admins.
 *
 * Rep Hub itself is not changed by any of this.
 */
const { q, query, one, audit } = require('../db');
const auth = require('../auth');
const access = require('../access');

const ORG = { id: 'symbiz', name: 'Symbiz' };

/* The workspace catalogue. status: live (in use), preview (being tried out),
   planned (shown so people know it is coming; cannot be opened). */
const CATALOGUE = [
  { key: 'member-support', name: 'Member Support', status: 'live', sort: 1, url: '/',
    blurb: 'Reps, Growth Rings, visits, members and hours. Today\'s Rep Hub.' },
  { key: 'sales', name: 'Sales', status: 'preview', sort: 2, url: '/hub/sales',
    blurb: 'Leads, the lead map and the weekly numbers. Read-only while it is tried out.' },
  { key: 'leadership', name: 'Leadership', status: 'planned', sort: 3, url: null,
    blurb: 'The weekly L10 meeting, rocks, scorecard and issues. Planned for January.' },
  { key: 'operations', name: 'Operations', status: 'planned', sort: 4, url: null,
    blurb: 'Events, summits and the back office. Planned for 2027.' },
];
const byKey = Object.fromEntries(CATALOGUE.map(w => [w.key, w]));

/* Roles inside a workspace, most powerful first */
const ROLES = ['admin', 'manager', 'member', 'viewer'];
const ROLE_LABEL = { admin: 'Workspace admin', manager: 'Manager', member: 'Member', viewer: 'Viewer' };
const rank = r => { const i = ROLES.indexOf(r); return i < 0 ? 99 : i; };

/* Rep Hub role → Member Support role */
const FROM_REPHUB = { admin: 'admin', staff: 'manager', rep: 'member' };

/** The organisation and its workspaces exist once; created on first use. */
let seeded = false;
async function seed() {
  if (seeded) return;
  await query('INSERT INTO organisations (id, name) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING', [ORG.id, ORG.name]);
  for (const w of CATALOGUE) {
    await query(`INSERT INTO workspaces (id, org_id, key, name, status, sort) VALUES ($1,$2,$3,$4,$5,$6)
      ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, status = EXCLUDED.status, sort = EXCLUDED.sort`,
    [`${ORG.id}:${w.key}`, ORG.id, w.key, w.name, w.status, w.sort]);
  }
  seeded = true;
}
const wsId = key => `${ORG.id}:${key}`;

/** Is this person the organisation's owner (an admin everywhere)? */
async function isOrgOwner(user) {
  if (!user || user.role === 'rep') return false;
  const owner = await access.ownerId();
  return owner ? user.id === owner : user.role === 'admin';
}

/** This person's role in one workspace, or null. */
async function roleIn(user, key, { owner } = {}) {
  if (!user || !byKey[key]) return null;
  if (owner ?? await isOrgOwner(user)) return 'admin';
  if (key === 'member-support') return FROM_REPHUB[user.role] || null;
  const row = await one('SELECT role FROM memberships WHERE workspace_id = $1 AND user_id = $2', [wsId(key), user.id]);
  return row ? row.role : null;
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
        return res.status(403).json({ error: `Your account is not in the ${ws.name} workspace. Ask its admin to add you.`, workspace: key });
      }
      req.workspace = { key, role };
      next();
    } catch (e) { next(e); }
  }];
}

function mount(r, { wrap, kickBackground, netlifySite }) {
  /** Who I am and which workspaces I can open */
  r.get('/hub/me', auth.authRequired, wrap(async (req, res) => {
    await seed();
    const owner = await isOrgOwner(req.user);
    const mine = await query('SELECT w.key, m.role FROM memberships m JOIN workspaces w ON w.id = m.workspace_id WHERE m.user_id = $1',
      [req.user.id]);
    const direct = new Map(mine.map(m => [m.key, m.role]));
    const workspaces = CATALOGUE.map(w => {
      let role = owner ? 'admin' : (w.key === 'member-support' ? FROM_REPHUB[req.user.role] || null : direct.get(w.key) || null);
      if (w.status === 'planned') role = null;
      return { key: w.key, name: w.name, status: w.status, blurb: w.blurb, url: w.url, role,
        roleLabel: role ? (owner ? 'Owner' : ROLE_LABEL[role]) : null,
        canManage: role === 'admin' && w.key !== 'member-support' };
    });
    const u = req.user;
    res.json({ user: { id: u.id, name: u.name, email: u.email, rephubRole: u.role }, org: ORG, owner, workspaces,
      roles: ROLES.map(k => ({ key: k, label: ROLE_LABEL[k] })) });
  }));

  /** Who is in a workspace, and who could be added (its admins only) */
  r.get('/hub/workspaces/:key/people', ...requireWorkspaceParam('admin'), wrap(async (req, res) => {
    const key = req.params.key;
    const [users, rows, ownerId] = await Promise.all([
      q.allUsers(),
      query('SELECT user_id, role, added_by, created_at FROM memberships WHERE workspace_id = $1', [wsId(key)]),
      access.ownerId(),
    ]);
    const active = users.filter(u => u.active !== false);
    const isOwner = u => (ownerId ? u.id === ownerId : u.role === 'admin');
    const members = [];
    for (const u of active) {
      const base = { userId: u.id, name: u.name, email: u.email };
      if (isOwner(u)) { members.push({ ...base, role: 'admin', roleLabel: 'Owner', source: 'owner' }); continue; }
      if (key === 'member-support') {
        const role = FROM_REPHUB[u.role];
        if (role) members.push({ ...base, role, roleLabel: ROLE_LABEL[role], source: 'rephub' });
        continue;
      }
      const m = rows.find(x => x.user_id === u.id);
      if (m) members.push({ ...base, role: m.role, roleLabel: ROLE_LABEL[m.role] || m.role, source: 'direct', since: m.created_at });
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

  /** Add someone to a workspace or change their role */
  r.put('/hub/workspaces/:key/people/:userId', ...requireWorkspaceParam('admin'), wrap(async (req, res) => {
    const { key, userId } = req.params;
    if (key === 'member-support') return res.status(400).json({ error: 'Member Support people are managed in Rep Hub' });
    const role = String(req.body?.role || '');
    if (!ROLES.includes(role)) return res.status(400).json({ error: 'Choose a role' });
    const user = await q.userById(userId);
    if (!user || user.active === false) return res.status(404).json({ error: 'No active account for that person' });
    if (await isOrgOwner(user)) return res.status(400).json({ error: 'The owner is an admin of every workspace already' });
    await query(`INSERT INTO memberships (workspace_id, user_id, org_id, role, added_by) VALUES ($1,$2,$3,$4,$5)
      ON CONFLICT (workspace_id, user_id) DO UPDATE SET role = EXCLUDED.role`, [wsId(key), user.id, ORG.id, role, req.user.id]);
    await audit(req.user.id, 'hub.membership.set', { workspace: key, user: user.id, role }, req.ip);
    res.json({ ok: true });
  }));

  /** Take someone out of a workspace */
  r.delete('/hub/workspaces/:key/people/:userId', ...requireWorkspaceParam('admin'), wrap(async (req, res) => {
    const { key, userId } = req.params;
    if (key === 'member-support') return res.status(400).json({ error: 'Member Support people are managed in Rep Hub' });
    if (userId === req.user.id) {
      const admins = await one("SELECT COUNT(*)::int AS c FROM memberships WHERE workspace_id = $1 AND role = 'admin' AND user_id <> $2",
        [wsId(key), req.user.id]);
      if (!(await isOrgOwner(req.user)) && !(admins && admins.c)) {
        return res.status(400).json({ error: 'You are the only admin here. Make someone else an admin first.' });
      }
    }
    await query('DELETE FROM memberships WHERE workspace_id = $1 AND user_id = $2', [wsId(key), userId]);
    await audit(req.user.id, 'hub.membership.remove', { workspace: key, user: userId }, req.ip);
    res.json({ ok: true });
  }));

  require('./sales').mount(r, { guard: requireWorkspace('sales'), wrap, kickBackground, netlifySite });
}

/** requireWorkspace, with the workspace taken from the URL */
function requireWorkspaceParam(min) {
  return [auth.authRequired, (req, res, next) => requireWorkspace(req.params.key, min)[1](req, res, next)];
}

module.exports = { mount, CATALOGUE, ROLES, roleIn, isOrgOwner, requireWorkspace, ORG };
