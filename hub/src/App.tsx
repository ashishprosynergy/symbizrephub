import { useCallback, useEffect, useState } from 'react';
import { api, session, whenSignedOut, type Me } from './api';
import { SignIn } from './SignIn';
import { Shell, type NavItem } from './Shell';
import { Launcher } from './Launcher';
import { People } from './People';
import { SalesDashboard } from './sales/Dashboard';
import { Leads } from './sales/Leads';
import { LeadMap } from './sales/LeadMap';
import { Team } from './sales/Team';
import { Conversions } from './sales/Conversions';
import { Handoffs, forgetHandoffs } from './sales/Handoffs';
import { forgetLeads, forgetRings, forgetTeam } from './sales/data';
import { ErrorBox, Icon, Loading } from './ui';
import { linkProps, usePath } from './router';

export function App() {
  const [me, setMe] = useState<Me | null>(null);
  const [signedIn, setSignedIn] = useState(!!session.token);
  const [error, setError] = useState('');
  const path = usePath();

  const loadMe = useCallback(() => {
    setError('');
    api<Me>('/hub/me').then(setMe).catch(e => { if (session.token) setError(e.message); });
  }, []);

  useEffect(() => { whenSignedOut(() => { setMe(null); setSignedIn(false); }); }, []);
  useEffect(() => { if (signedIn) loadMe(); }, [signedIn, loadMe]);

  const signOut = () => { session.token = null; forgetLeads(); forgetTeam(); forgetRings(); forgetHandoffs(); setMe(null); setSignedIn(false); };

  if (!signedIn) return <SignIn onSignedIn={() => setSignedIn(true)} />;
  if (error) return <div className="center"><ErrorBox error={error} retry={loadMe} /></div>;
  if (!me) return <div className="center"><Loading /></div>;

  // Which workspace is this page in?
  const wsKey = path === '/' ? null : path.split('/')[1];
  const ws = wsKey ? me.workspaces.find(w => w.key === wsKey) || null : null;
  const nav: NavItem[] = ws?.key === 'sales' && ws.role ? [
    { path: '/sales', label: 'Dashboard', icon: 'chart' },
    { path: '/sales/leads', label: 'Leads', icon: 'list' },
    { path: '/sales/map', label: 'Map', icon: 'map' },
    { path: '/sales/conversions', label: 'Conversions', icon: 'trend' },
    { path: '/sales/handoffs', label: 'Hand-offs', icon: 'handoff' },
    { path: '/sales/team', label: 'Team & areas', icon: 'grid' },
    ...(ws.canManage ? [{ path: '/sales/people', label: 'People', icon: 'people' }] : []),
  ] : [];

  let page;
  if (path === '/') page = <Launcher me={me} />;
  else if (!ws) page = <NotFound />;
  else if (!ws.role) page = <NoAccess name={ws.name} planned={ws.status === 'planned'} />;
  else if (path === `/${ws.key}/people`) page = ws.role === 'admin' ? <People wsKey={ws.key} meId={me.user.id} /> : <NoAccess name={ws.name} people />;
  else if (ws.key === 'sales') {
    page = path === '/sales' ? <SalesDashboard /> : path === '/sales/leads' ? <Leads /> : path === '/sales/map' ? <LeadMap /> : path === '/sales/team' ? <Team /> : path === '/sales/conversions' ? <Conversions /> : path === '/sales/handoffs' ? <Handoffs /> : <NotFound />;
  } else page = <NotFound />;

  return <Shell me={me} current={ws} nav={nav} path={path} onSignOut={signOut}>{page}</Shell>;
}

function NoAccess({ name, planned, people }: { name: string; planned?: boolean; people?: boolean }) {
  return (
    <div className="page empty">
      <Icon name="lock" size={28} />
      <h1>{planned ? `${name} is not open yet` : people ? 'Only workspace admins can change who is in it' : `You are not in ${name}`}</h1>
      <p className="muted">{planned ? 'It is on the plan; it will appear here when it opens.'
        : people ? '' : 'Ask the workspace admin to add you. Your account is the same one you use for Rep Hub.'}</p>
      <a className="btn" {...linkProps('/')}>All workspaces</a>
    </div>
  );
}
function NotFound() {
  return (
    <div className="page empty">
      <h1>That page does not exist</h1>
      <a className="btn" {...linkProps('/')}>All workspaces</a>
    </div>
  );
}
