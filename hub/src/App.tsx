import { useCallback, useEffect, useRef, useState } from 'react';
import { PageGuard } from './errors';
import { api, session, whenSignedOut, type Me } from './api';
import { SignIn } from './SignIn';
import { ConnectClaude } from './ConnectClaude';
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
import { L10 } from './tools/L10';
import { Meetings, WsCalendar } from './tools/Meetings';
import { Chat } from './tools/Chat';
import { MyPay } from './pay/MyPay';
import { PayPlan } from './pay/PayPlan';
import { Directory } from './tools/Directory';
import { Messages } from './tools/DirectMessages';
import { RepHubFrame, RepScreen, homeOf, repPath, repViewOf, useRepNav } from './tools/RepHubFrame';
import { forgetWsTeams } from './tools/common';
import { Access, LeadershipOverview, LeadershipSettings, PeopleTabs } from './leadership/Leadership';
import { UserActivity } from './leadership/Activity';
import { Scorecards, TeamPerformance, TeamWorkload } from './leadership/Director';
import { ErrorBox, Icon, Loading, clearLoadCache } from './ui';
import { linkProps, usePath } from './router';
import { useUsage } from './usage';

/* Who I am and my workspaces, kept from the last visit (for this sign-in only),
   so the hub opens at once and is brought up to date behind. */
const ME_KEY = 'hub_me';
const tokenTag = () => (session.token || '').slice(-16);
function keptMe(): Me | null {
  try { const v = JSON.parse(localStorage.getItem(ME_KEY) || 'null'); return v && v.tag === tokenTag() && tokenTag() ? v.me : null; } catch { return null; }
}
function keepMe(me: Me | null) {
  try { if (me) localStorage.setItem(ME_KEY, JSON.stringify({ tag: tokenTag(), me })); else localStorage.removeItem(ME_KEY); } catch { /* private mode */ }
}

export function App() {
  const [me, setMeState] = useState<Me | null>(() => keptMe());
  const setMe = useCallback((m: Me | null) => { setMeState(m); keepMe(m); }, []);
  const [signedIn, setSignedIn] = useState(!!session.token);
  const [error, setError] = useState('');
  const path = usePath();
  const repNav = useRepNav();
  useUsage(path, me, signedIn);

  const loadMe = useCallback(() => {
    setError('');
    api<Me>('/hub/me').then(setMe).catch(e => { if (session.token && !keptMe()) setError(e.message); });
  }, [setMe]);

  useEffect(() => { whenSignedOut(() => { setMe(null); setSignedIn(false); }); }, [setMe]);
  // Signed in just now with the workspaces in hand: nothing more to ask. Otherwise ask (behind the kept copy).
  const fresh = useRef(false);
  useEffect(() => { if (signedIn && !fresh.current) loadMe(); fresh.current = false; }, [signedIn, loadMe]);

  const signOut = () => { session.token = null; clearLoadCache(); forgetLeads(); forgetTeam(); forgetRings(); forgetHandoffs(); forgetWsTeams(); setMe(null); setSignedIn(false); };

  if (!signedIn) return <SignIn onSignedIn={m => { if (m) { fresh.current = true; setMe(m); } setSignedIn(true); }} />;
  if (error) return <div className="center"><ErrorBox error={error} retry={loadMe} /></div>;
  if (!me) return <div className="center"><Loading /></div>;
  // Claude's connector sign-in: a page of its own, outside the departments
  if (path === '/connect-claude') return <ConnectClaude me={me} onSignOut={signOut} />;

  // Which workspace is this page in?
  const wsKey = path === '/' ? null : path.split('/')[1];
  const ws = wsKey ? me.workspaces.find(w => w.key === wsKey) || null : null;
  // Messages and the Directory sit outside any workspace: keep the menu of the one
  // you came from, and remember where Back goes
  const outside = path === '/directory' || path === '/messages' || path.startsWith('/messages/') || path === '/my-pay' || path === '/pay';
  try {
    if (ws?.role) sessionStorage.setItem('hub_last_ws', ws.key);
    if (!outside) sessionStorage.setItem('hub_back', path);
  } catch { /* private mode */ }
  const lastWs = (() => { try { return sessionStorage.getItem('hub_last_ws') || ''; } catch { return ''; } })();
  const navWs = ws || (outside ? me.workspaces.find(w => w.key === lastWs && w.role) || null : null);
  // The shared tools, the same in every workspace but showing that workspace's team
  const tools = (key: string): NavItem[] => [
    { path: `/${key}/l10`, label: 'L10', icon: 'target', group: 'Team' },
    { path: `/${key}/meetings`, label: 'Meetings', icon: 'video', group: 'Team' },
    ...(key === 'sales' ? [] : [{ path: `/${key}/calendar`, label: key === 'member-support' ? 'Team calendar' : 'Calendar', icon: 'calendar', group: 'Team' }]),
    { path: `/${key}/chat`, label: 'Chat', icon: 'chat', group: 'Team' },
  ];
  // Sales tabs, as Mel listed them on 1 Dec, grouped the same way. Not in a Growth
  // Ring and Retention are office lists, so Sales admins and managers see them
  const salesOffice = navWs?.role === 'admin' || navWs?.role === 'manager';
  // Performance pay belongs to the person, so it is in every department's menu
  const payNav: NavItem[] = [
    // Every rep has it; inside Member Support it is already in Rep Hub's own menu
    ...((me.pay?.mine || me.user.rephubRole === 'rep') && !(navWs?.key === 'member-support' && repNav?.groups.some(g => g.items.some(i => i.id === 'mypay'))) ? [{ path: '/my-pay', label: 'My pay', icon: 'trend', group: 'Pay' }] : []),
    ...(me.pay?.office ? [{ path: '/pay', label: 'Pay plan', icon: 'check', group: 'Pay' }] : []),
  ];
  const wsNav: NavItem[] = navWs?.key === 'sales' && navWs.role ? [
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
    ...(salesOffice ? [{ path: '/sales/no-ring', label: 'Not in a Growth Ring', icon: 'people', group: 'Records' }] : []),
    { path: '/sales/handoffs', label: 'Onboarding', icon: 'handoff', group: 'Records' },
    { path: '/sales/conversions', label: 'Reports', icon: 'trend', group: 'Reporting' },
    { path: '/sales/coverage', label: 'Coverage', icon: 'map', group: 'Reporting' },
    ...(salesOffice ? [{ path: '/sales/retention', label: 'Retention', icon: 'trend', group: 'Reporting' }] : []),
    { path: '/sales/hours', label: 'Hours & expenses', icon: 'list', group: 'Reporting' },
    ...tools('sales'),
    { path: '/sales/team', label: 'Team & areas', icon: 'grid', group: 'Setup' },
    ...(navWs.canManage ? [{ path: '/sales/people', label: 'People', icon: 'people', group: 'Setup' }] : []),
    { path: '/sales/settings', label: 'Settings', icon: 'gear', group: 'Setup' },
  ] : navWs?.key === 'member-support' && navWs.role ? memberSupportNav(repNav, [...tools('member-support'),
    ...(navWs.canManage ? [{ path: '/member-support/people', label: 'People', icon: 'people', group: 'Setup' }] : [])]) : navWs?.key === 'leadership' && navWs.role ? [
    { path: '/leadership', label: 'Overview', icon: 'chart', group: 'Leadership' },
    { path: '/leadership/scorecards', label: 'Scorecards', icon: 'target', group: 'Leadership' },
    { path: '/leadership/team', label: 'Team performance', icon: 'trend', group: 'Leadership' },
    { path: '/leadership/workload', label: 'Team workload', icon: 'list', group: 'Leadership' },
    ...tools('leadership'),
    ...(navWs.role === 'admin' ? [
      { path: '/leadership/access', label: 'People & access', icon: 'people', group: 'Setup', also: ['/leadership/people'] },
      { path: '/leadership/activity', label: 'User activity', icon: 'list', group: 'Setup' },
    ] : []),
    ...(navWs.role === 'admin' ? [{ path: '/leadership/settings', label: 'Settings', icon: 'gear', group: 'Setup', also: ['/leadership/settings/health', '/leadership/settings/email', '/leadership/settings/meet', '/leadership/audit', '/leadership/health'] }] : []),
  ] : [];
  const nav = [...wsNav, ...payNav];

  let page;
  const tool = ws && ws.role ? path.slice(ws.key.length + 2) : '';
  if (path === '/') page = <Launcher me={me} />;
  else if (path === '/my-pay') page = <MyPay />;
  else if (path === '/pay') page = me.pay?.office ? <PayPlan /> : <NoAccess name="the pay plan" />;
  else if (path === '/directory') page = <Directory meId={me.user.id} />;
  else if (path === '/messages' || path.startsWith('/messages/')) page = <Messages meId={me.user.id} withId={path.slice('/messages/'.length) || ''} />;
  else if (!ws) page = <NotFound />;
  else if (!ws.role) page = <NoAccess name={ws.name} planned={ws.status === 'planned'} />;
  else if (path === `/${ws.key}/people`) page = ws.role === 'admin'
    ? <People wsKey={ws.key} meId={me.user.id} tabs={ws.key === 'leadership' ? <PeopleTabs on="team" /> : undefined} /> : <NoAccess name={ws.name} people />;
  else if (tool === 'l10') page = <L10 ws={ws.key} wsName={ws.name} />;
  else if (tool === 'meetings') page = <Meetings ws={ws.key} wsName={ws.name} />;
  else if (tool === 'chat') page = <Chat ws={ws.key} wsName={ws.name} />;
  else if (tool === 'calendar' && ws.key !== 'sales') page = <WsCalendar ws={ws.key} wsName={ws.name} />;
  else if (ws.key === 'leadership') {
    page = path === '/leadership' ? <LeadershipOverview />
      : path === '/leadership/access' && ws.role === 'admin' ? <Access />
      : path === '/leadership/activity' && ws.role === 'admin' ? <UserActivity />
      : path === '/leadership/scorecards' ? <Scorecards />
      : path === '/leadership/team' ? <TeamPerformance />
      : path === '/leadership/workload' ? <TeamWorkload />
      : path === '/leadership/settings/email' && ws.role === 'admin' ? <LeadershipSettings tab="email" />
      : path === '/leadership/settings/meet' && ws.role === 'admin' ? <LeadershipSettings tab="meet" />
        : (path === '/leadership/settings' || path === '/leadership/audit') && ws.role === 'admin' ? <LeadershipSettings tab="audit" />
          : (path === '/leadership/settings/health' || path === '/leadership/health') && ws.role === 'admin' ? <LeadershipSettings tab="health" /> : <NotFound />;
  } else if (ws.key === 'sales') {
    const SALES: Record<string, () => JSX.Element> = {
      '/sales': () => <SalesDashboard />, '/sales/reps': () => <RepManager />, '/sales/approvals': () => <Approvals />,
      '/sales/calendar': () => <Calendar />, '/sales/summits': () => <Summits />, '/sales/leads': () => <Leads />,
      '/sales/members': () => <Members />, '/sales/map': () => <LeadMap />, '/sales/rings': () => <Rings />,
      '/sales/visits': () => <Visits />, '/sales/handoffs': () => <Handoffs />, '/sales/conversions': () => <Conversions />,
      '/sales/coverage': () => <Coverage />, '/sales/team': () => <Team />, '/sales/settings': () => <Team part="settings" />,
      // The same screens as in Rep Hub, so both teams work from one list
      '/sales/hours': () => <RepScreen view="timesheet" title="Hours & expenses" />,
      ...(ws.role === 'admin' || ws.role === 'manager' ? {
        '/sales/no-ring': () => <RepScreen view="unaffiliated" title="Not in a Growth Ring" />,
        '/sales/retention': () => <RepScreen view="insights" title="Retention" />,
      } : {}),
    };
    page = SALES[path] ? SALES[path]() : <NotFound />;
  } else page = <NotFound />;

  // Member Support: Rep Hub's screens in one frame that stays loaded, with the
  // hub's own pages (L10, Meetings, Chat) shown in its place when picked.
  // The frame sits outside the page's guard, which starts afresh on every
  // address: inside it, each click in the menu reloaded all of Rep Hub, and a
  // few quick clicks froze the browser (Mel, 17 Dec).
  let frame: React.ReactNode = null;
  if (ws?.key === 'member-support' && ws.role) {
    const repView = repViewOf(tool, homeOf(repNav));
    const onRep = repView !== null || tool === '';
    frame = <RepHubFrame view={repView} hidden={!onRep} />;
    if (onRep) page = null;
  }

  return (
    <Shell me={me} current={navWs} nav={nav} path={path} onSignOut={signOut}>
      <PageGuard key="rephub">{frame}</PageGuard>
      <PageGuard key={path + window.location.search}>{page}</PageGuard>
    </Shell>
  );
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

/* Member Support's menu is Rep Hub's own, sent up from the frame, in the hub's
   style: same groups, same counts, only the screens this person may open. */
const REP_ICONS: Record<string, string> = {
  dash: 'chart', today: 'home', manager: 'people', approvals: 'check', calendar: 'calendar', summits: 'star', events: 'star',
  members: 'people', people: 'people', ar: 'list', map: 'map', allrings: 'grid', rings: 'grid', visits: 'phone', callsheet: 'phone',
  unaffiliated: 'people', onboarding: 'handoff', devel: 'handoff', candidates: 'people', reports: 'trend', coverage: 'map',
  insights: 'trend', timesheet: 'list', mypay: 'trend', resources: 'list', team: 'people', reminders: 'bell', settings: 'gear', checks: 'check', access: 'shield',
};
function memberSupportNav(rn: ReturnType<typeof useRepNav>, team: NavItem[]): NavItem[] {
  if (!rn || !rn.signedIn || !rn.groups.length) return [{ path: '/member-support', label: 'Rep Hub', icon: 'home', group: 'Member Support' }, ...team];
  const home = homeOf(rn);
  const groups = rn.groups.map(g => ({ name: g.group || 'Member Support', items: g.items.map(i => ({
    path: repPath(i.id, home), label: i.label, icon: REP_ICONS[i.id] || 'list', group: g.group || 'Member Support', badge: i.badge || undefined,
  })) }));
  // The team's own tools sit before Setup, which stays last
  const setup = groups.findIndex(g => g.name === 'Setup');
  const before = setup < 0 ? groups : groups.slice(0, setup), after = setup < 0 ? [] : groups.slice(setup);
  return [...before.flatMap(g => g.items), ...team, ...after.flatMap(g => g.items)];
}
