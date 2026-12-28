'use strict';
/**
 * Sign-in (OAuth 2.1) for the Claude connector.
 *
 * The private-link connector (/api/mcp/<key>) answers as whoever made the link,
 * so a connector shared with a whole Claude team let everyone read Rep Hub as
 * that one person. This is the MCP authorization flow instead: the connector's
 * address is the same for everyone (/api/mcp), and each person who turns it on
 * is sent to the Symbiz Hub to sign in with their own account and press Allow.
 * Claude then holds a pass for that person only, and every answer comes from
 * Rep Hub's API as them, so they see what they are allowed to and no more.
 *
 * Pieces (MCP spec 2025-06-18, OAuth 2.1 with PKCE):
 *   /.well-known/oauth-protected-resource   where to sign in, for this connector
 *   /.well-known/oauth-authorization-server how to sign in (also answered as openid-configuration)
 *   POST /oauth/register                    Claude registers itself (RFC 7591), public client
 *   /hub/connect-claude                     the sign-in and Allow page (the hub's own sign-in)
 *   GET  /oauth/client, POST /oauth/approve that page's two calls
 *   POST /oauth/token                       code → passes; refresh rotates them
 *
 * A grant is a row in claude_links (kind 'oauth'), so it shows in Rep Hub's
 * Connect Claude list and "Switch off" ends it at once. Only hashes of codes
 * and passes are stored.
 */
const crypto = require('crypto');

const ACCESS_SECONDS = 3600;              // an hour; Claude refreshes on its own
const REFRESH_DAYS = 60;                  // unused for this long and the person signs in again
const CODE_SECONDS = 600;

const rand = () => crypto.randomBytes(32).toString('base64url');
const sha = v => crypto.createHash('sha256').update(String(v)).digest('hex');
const s256 = v => crypto.createHash('sha256').update(String(v)).digest('base64url');

/** This server's own address as the caller sees it: hub.symbiz.org or the netlify.app name */
function origin(req) {
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
  const local = /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host);
  const proto = local ? (String(req.headers['x-forwarded-proto'] || 'http').split(',')[0]) : 'https';
  return `${proto}://${host}`;
}
const resourceOf = req => `${origin(req)}/api/mcp`;

/** A redirect address Claude may register: https, or a loopback address for a desktop app */
function okRedirect(u) {
  try {
    const x = new URL(u);
    if (x.hash) return false;
    if (x.protocol === 'https:') return true;
    return x.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(x.hostname);
  } catch { return false; }
}
/** Loopback redirects may change port between runs (RFC 8252 §7.3) */
function sameRedirect(registered, given) {
  if (registered === given) return true;
  try {
    const a = new URL(registered), b = new URL(given);
    return a.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(a.hostname)
      && a.hostname === b.hostname && a.pathname === b.pathname && a.search === b.search;
  } catch { return false; }
}
const oauthError = (res, status, error, description) => res.status(status).set('Cache-Control', 'no-store')
  .json({ error, ...(description ? { error_description: description } : {}) });

function mount(app, { query, one, auth, audit }) {
  /* ── discovery ── */
  const protectedResource = (req, res) => res.set('Cache-Control', 'public, max-age=300').json({
    resource: resourceOf(req),
    authorization_servers: [origin(req)],
    bearer_methods_supported: ['header'],
    scopes_supported: ['rephub.read'],
    resource_name: 'Symbiz Rep Hub',
  });
  const serverMeta = (req, res) => {
    const o = origin(req);
    res.set('Cache-Control', 'public, max-age=300').json({
      issuer: o,
      authorization_endpoint: `${o}/hub/connect-claude`,
      token_endpoint: `${o}/api/oauth/token`,
      registration_endpoint: `${o}/api/oauth/register`,
      revocation_endpoint: `${o}/api/oauth/revoke`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      scopes_supported: ['rephub.read'],
      service_documentation: `${o}/hub/`,
    });
  };
  app.get(/^\/\.well-known\/oauth-protected-resource(\/.*)?$/, protectedResource);
  app.get(/^\/\.well-known\/(oauth-authorization-server|openid-configuration)(\/.*)?$/, serverMeta);

  /* ── Claude registers itself ── */
  app.post('/oauth/register', async (req, res) => {
    const b = req.body || {};
    const uris = Array.isArray(b.redirect_uris) ? b.redirect_uris.map(String) : [];
    if (!uris.length || uris.length > 10 || !uris.every(okRedirect)) {
      return oauthError(res, 400, 'invalid_redirect_uri', 'Give one to ten https redirect addresses');
    }
    // Always a public client: a secret would add nothing, PKCE protects the code
    const id = 'c_' + crypto.randomBytes(16).toString('hex');
    const name = String(b.client_name || 'Claude').replace(/[\u0000-\u001f]/g, '').trim().slice(0, 100) || 'Claude';
    await query('INSERT INTO oauth_clients (client_id, name, redirect_uris) VALUES ($1,$2,$3)', [id, name, JSON.stringify(uris)]);
    res.status(201).set('Cache-Control', 'no-store').json({
      client_id: id, client_id_issued_at: Math.floor(Date.now() / 1000), client_name: name, redirect_uris: uris,
      token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], scope: 'rephub.read',
    });
  });

  const clientOf = async id => {
    const c = id ? await one('SELECT client_id, name, redirect_uris FROM oauth_clients WHERE client_id = $1', [String(id).slice(0, 80)]) : null;
    if (!c) return null;
    let uris = []; try { uris = JSON.parse(c.redirect_uris); } catch { /* none */ }
    return { id: c.client_id, name: c.name, uris };
  };

  /* ── the Allow page asks who is asking (no sign-in needed: it shows before signing in) ── */
  app.get('/oauth/client', async (req, res) => {
    const c = await clientOf(req.query.client_id);
    if (!c) return res.status(400).json({ error: 'This connection request is not recognised. Start again from Claude.' });
    const uri = String(req.query.redirect_uri || '');
    if (!c.uris.some(r => sameRedirect(r, uri))) return res.status(400).json({ error: 'This connection request has a return address Rep Hub does not know. Start again from Claude.' });
    let host = ''; try { host = new URL(uri).host; } catch { /* checked above */ }
    res.json({ name: c.name, returnsTo: host });
  });

  /* ── Allow: the signed-in person grants Claude their own access ── */
  app.post('/oauth/approve', auth.authRequired, async (req, res) => {
    const b = req.body || {};
    const c = await clientOf(b.client_id);
    const uri = String(b.redirect_uri || '');
    if (!c || !c.uris.some(r => sameRedirect(r, uri))) return res.status(400).json({ error: 'This connection request is not recognised. Start again from Claude.' });
    if (b.response_type && b.response_type !== 'code') return res.status(400).json({ error: 'Unsupported response type' });
    if (b.code_challenge_method !== 'S256' || !/^[A-Za-z0-9_-]{43,128}$/.test(String(b.code_challenge || ''))) {
      return res.status(400).json({ error: 'The request is missing its PKCE check. Start again from Claude.' });
    }
    // One grant per person per Claude registration: connecting again reuses it
    let link = await one(`SELECT id FROM claude_links WHERE user_id = $1 AND client_id = $2 AND kind = 'oauth' AND revoked_at IS NULL`, [req.user.id, c.id]);
    if (!link) {
      link = await one(`INSERT INTO claude_links (key_hash, user_id, label, kind, client_id) VALUES ($1,$2,$3,'oauth',$4) RETURNING id`,
        ['oauth:' + sha(rand()), req.user.id, `${c.name} (signed in)`.slice(0, 60), c.id]);
      await audit(req.user.id, 'claude.oauth.allowed', { id: link.id, client: c.name }, req.ip);
    }
    const code = rand();
    await query(`INSERT INTO oauth_codes (code_hash, client_id, link_id, redirect_uri, challenge, expires_at)
      VALUES ($1,$2,$3,$4,$5, now() + interval '${CODE_SECONDS} seconds')`, [sha(code), c.id, link.id, uri, String(b.code_challenge)]);
    const back = new URL(uri);
    back.searchParams.set('code', code);
    if (b.state) back.searchParams.set('state', String(b.state).slice(0, 1000));
    back.searchParams.set('iss', origin(req));
    res.json({ redirect: back.toString() });
  });

  /* ── passes ── */
  async function issue(linkId, clientId) {
    const access = rand(), refresh = rand();
    await query(`INSERT INTO oauth_tokens (token_hash, kind, link_id, client_id, expires_at) VALUES
      ($1,'access',$3,$4, now() + interval '${ACCESS_SECONDS} seconds'), ($2,'refresh',$3,$4, now() + interval '${REFRESH_DAYS} days')`,
    [sha(access), sha(refresh), linkId, clientId]);
    // Old, finished passes are no use to anyone
    query(`DELETE FROM oauth_tokens WHERE expires_at < now() - interval '1 day' OR revoked_at < now() - interval '1 day'`).catch(() => {});
    return { access_token: access, token_type: 'Bearer', expires_in: ACCESS_SECONDS, refresh_token: refresh, scope: 'rephub.read' };
  }
  const grantLive = id => one(`SELECT l.id FROM claude_links l JOIN users u ON u.id = l.user_id
    WHERE l.id = $1 AND l.revoked_at IS NULL AND u.active IS NOT FALSE`, [id]);

  app.post('/oauth/token', async (req, res) => {
    const b = req.body || {};
    const clientId = String(b.client_id || '');
    if (b.grant_type === 'authorization_code') {
      const row = await one(`UPDATE oauth_codes SET used_at = now() WHERE code_hash = $1 AND used_at IS NULL AND expires_at > now()
        RETURNING client_id, link_id, redirect_uri, challenge`, [sha(b.code || '')]);
      if (!row) return oauthError(res, 400, 'invalid_grant', 'The code is not valid or has been used');
      if (clientId && clientId !== row.client_id) return oauthError(res, 400, 'invalid_grant', 'The code was issued to another client');
      if (String(b.redirect_uri || '') !== row.redirect_uri) return oauthError(res, 400, 'invalid_grant', 'The redirect address does not match');
      if (!b.code_verifier || s256(b.code_verifier) !== row.challenge) return oauthError(res, 400, 'invalid_grant', 'The PKCE check failed');
      if (!(await grantLive(row.link_id))) return oauthError(res, 400, 'invalid_grant', 'This connection has been switched off');
      return res.set('Cache-Control', 'no-store').json(await issue(row.link_id, row.client_id));
    }
    if (b.grant_type === 'refresh_token') {
      const row = await one(`UPDATE oauth_tokens SET revoked_at = now() WHERE token_hash = $1 AND kind = 'refresh' AND revoked_at IS NULL AND expires_at > now()
        RETURNING link_id, client_id`, [sha(b.refresh_token || '')]);
      if (!row) return oauthError(res, 400, 'invalid_grant', 'Sign in again');
      if (clientId && clientId !== row.client_id) return oauthError(res, 400, 'invalid_grant', 'The pass was issued to another client');
      if (!(await grantLive(row.link_id))) return oauthError(res, 400, 'invalid_grant', 'This connection has been switched off');
      return res.set('Cache-Control', 'no-store').json(await issue(row.link_id, row.client_id));
    }
    return oauthError(res, 400, 'unsupported_grant_type');
  });

  /* Claude letting go of a pass (RFC 7009): always 200 */
  app.post('/oauth/revoke', async (req, res) => {
    const t = (req.body || {}).token;
    if (t) await query('UPDATE oauth_tokens SET revoked_at = now() WHERE token_hash = $1 AND revoked_at IS NULL', [sha(t)]).catch(() => {});
    res.status(200).end();
  });
}

/** The grant behind a pass Claude sent, or null */
async function linkForAccess(one, raw) {
  if (!raw || raw.length < 20 || raw.length > 200) return null;
  return one(`SELECT l.id, u.id AS user_id, u.role, u.name, u.email, u.active FROM oauth_tokens t
      JOIN claude_links l ON l.id = t.link_id JOIN users u ON u.id = l.user_id
    WHERE t.token_hash = $1 AND t.kind = 'access' AND t.revoked_at IS NULL AND t.expires_at > now() AND l.revoked_at IS NULL`, [sha(raw)]).catch(() => null);
}

/** 401 that tells Claude where to sign in */
function challenge(req, res, error = 'invalid_token') {
  res.status(401)
    .set('WWW-Authenticate', `Bearer resource_metadata="${origin(req)}/.well-known/oauth-protected-resource/api/mcp"${error ? `, error="${error}"` : ''}`)
    .json({ jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Sign in to Symbiz Rep Hub to use this connector' } });
}

module.exports = { mount, linkForAccess, challenge, origin, okRedirect, sameRedirect, s256, sha };
