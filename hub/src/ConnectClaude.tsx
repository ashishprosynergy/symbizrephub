import { useEffect, useState } from 'react';
import { api, type Me } from './api';
import { ErrorBox, Icon, Loading, Logo } from './ui';

/** Claude's connector sign-in (src/oauth.js): Claude sends the person here, they are
    already signed in (or have just signed in), and they press Allow. Claude then
    reads Rep Hub as this person, with what they may see and nothing more. */
export function ConnectClaude({ me, onSignOut }: { me: Me; onSignOut: () => void }) {
  const q = new URLSearchParams(window.location.search);
  const req = Object.fromEntries(['response_type', 'client_id', 'redirect_uri', 'code_challenge', 'code_challenge_method', 'state', 'scope', 'resource']
    .map(k => [k, q.get(k) || '']));
  const [client, setClient] = useState<{ name: string; returnsTo: string } | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!req.client_id || !req.redirect_uri) { setError('This page is opened by Claude when you connect Symbiz Rep Hub. Start again from Claude.'); return; }
    api<{ name: string; returnsTo: string }>(`/oauth/client?client_id=${encodeURIComponent(req.client_id)}&redirect_uri=${encodeURIComponent(req.redirect_uri)}`)
      .then(setClient).catch(e => setError((e as Error).message));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function allow() {
    setBusy(true); setError('');
    try {
      const out = await api<{ redirect: string }>('/oauth/approve', { method: 'POST', json: req });
      window.location.assign(out.redirect);
    } catch (e) { setError((e as Error).message); setBusy(false); }
  }
  function cancel() {
    const back = new URL(req.redirect_uri);
    back.searchParams.set('error', 'access_denied');
    if (req.state) back.searchParams.set('state', req.state);
    window.location.assign(back.toString());
  }

  return (
    <div className="center">
      <div className="signin-card connect-card">
        <Logo />
        <h1>Connect Claude</h1>
        {!client && !error && <Loading label="Checking the request…" />}
        {error && <ErrorBox error={error} />}
        {client && <>
          <p className="muted"><strong>{client.name}</strong> wants to read Symbiz Rep Hub and the Symbiz Hub as you.</p>
          <div className="connect-who"><Icon name="people" size={18} /><div><strong>{me.user.name}</strong><div className="tiny muted">{me.user.email}</div></div></div>
          <ul className="connect-list">
            <li><Icon name="check" size={16} />It sees what you can see in Rep Hub and your departments, and nothing more.</li>
            <li><Icon name="check" size={16} />It can only read. It can't change, add or delete anything.</li>
            <li><Icon name="check" size={16} />Switch it off any time in Rep Hub, under Access &amp; security → Connect Claude.</li>
          </ul>
          <div className="connect-actions">
            <button className="btn ghost" onClick={cancel} disabled={busy}>Cancel</button>
            <button className="btn primary" onClick={allow} disabled={busy}>{busy ? 'Connecting…' : 'Allow'}</button>
          </div>
          <p className="tiny muted">You will go back to {client.returnsTo || 'Claude'}. Not you? <button className="linkish" onClick={onSignOut}>Sign in as someone else</button></p>
        </>}
      </div>
    </div>
  );
}
