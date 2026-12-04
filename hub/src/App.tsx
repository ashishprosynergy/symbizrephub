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
import { Approvals, Calendar, Coverage, Members, RepManager, Rings, Summits, Visits } from './sales/Tabs';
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
  // Sales tabs, as Mel listed them on 1 Dec, grouped the same way
  const nav: NavItem[] = ws?.key === 'sales' && ws.role ? [
    { path: '/sales', label: 'Overview', icon: 'chart', group: 'Overview' },
    { path: '/sales/reps', label: 'Rep manager', icon: 'people', group: 'Overview' },
    { path: '/sales/approvals', label: 'Approvals', icon: 'check', group: 'Overview' },
    { path: '/sales/calendar', label: 'Calendar', icon: 'calendar', group: 'Overview' },
    { path: '/sales/summits', label: 'Summits', icon: 'star', group: 'Overview' },
    { path: '/sales/leads', label: 'Leads', icon: 'list', group: 'Records' },
    { path: '/sales/members', label: 'Members', icon: 'people', group: 'Records' },
    { path: '/sales/map', label: 'Map', icon: 'map', group: 'Records' },
    { path: '/sales/rings', label: 'Rings', icon: 'grid', group: 'Records' },
    { path: '/sales/visits', label: 'Calls & visits', icon: 'phone', group: 'Records' },
    { path: '/sales/handoffs', label: 'Onboarding', icon: 'handoff', group: 'Records' },
    { path: '/sales/conversions', label: 'Reports', icon: 'trend', group: 'Reporting' },
    { path: '/sales/coverage', label: 'Coverage', icon: 'map', group: 'Reporting' },
    { path: '/sales/team', label: 'Team & areas', icon: 'grid', group: 'Setup' },
    ...(ws.canManage ? [{ path: '/sales/people', label: 'People', icon: 'people', group: 'Setup' }] : []),
    { path: '/sales/settings', label: 'Settings', icon: 'gear', group: 'Setup' },
  ] : [];

  let page;
  if (path === '/') page = <Launcher me={me} />;
  else if (!ws) page = <NotFound />;
  else if (!ws.role) page = <NoAccess name={ws.name} planned={ws.status === 'planned'} />;
  else if (path === `/${ws.key}/people`) page = ws.role === 'admin' ? <People wsKey={ws.key} meId={me.user.id} /> : <NoAccess name={ws.name} people />;
  else if (ws.key === 'sales') {
    const SALES: Record<string, () => JSX.Element> = {
      '/sales': () => <SalesDashboard />, '/sales/reps': () => <RepManager />, '/sales/approvals': () => <Approvals />,
      '/sales/calendar': () => <Calendar />, '/sales/summits': () => <Summits />, '/sales/leads': () => <Leads />,
      '/sales/members': () => <Members />, '/sales/map': () => <LeadMap />, '/sales/rings': () => <Rings />,
      '/sales/visits': () => <Visits />, '/sales/handoffs': () => <Handoffs />, '/sales/conversions': () => <Conversions />,
      '/sales/coverage': () => <Coverage />, '/sales/team': () => <Team />, '/sales/settings': () => <Team part="settings" />,
    };
    page = SALES[path] ? SALES[path]() : <NotFound />;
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
