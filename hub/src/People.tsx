import { useState } from 'react';
import { api, type PeopleResponse, type Role } from './api';
import { Card, ErrorBox, Loading, Select, useLoad } from './ui';

interface InviteAnswer { existing?: boolean; name?: string; invited?: boolean; emailed?: boolean; link?: string }

/** Who is in a workspace and as what. Its admins (and the owner) run this page. */
export function People({ wsKey, meId, tabs }: { wsKey: string; meId: string; tabs?: React.ReactNode }) {
  const { data, error, busy, reload } = useLoad(() => api<PeopleResponse>(`/hub/workspaces/${wsKey}/people`), [wsKey]);
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<Role>('member');
  const [pick, setPick] = useState('');
  const [pickRole, setPickRole] = useState<Role>('member');
  const [find, setFind] = useState('');
  const [open, setOpen] = useState(false);
  const [working, setWorking] = useState('');
  const [problem, setProblem] = useState('');
  const [done, setDone] = useState<{ text: string; link?: string } | null>(null);

  const path = (userId: string) => `/hub/workspaces/${wsKey}/people/${encodeURIComponent(userId)}`;
  async function run(id: string, fn: () => Promise<void>) {
    setProblem(''); setDone(null); setWorking(id);
    try { await fn(); reload(); } catch (e) { setProblem((e as Error).message); } finally { setWorking(''); }
  }
  const setRoleFor = (userId: string, r: Role) => run(userId, async () => { await api(path(userId), { method: 'PUT', json: { role: r } }); });
  const remove = (userId: string, who: string) => {
    if (!window.confirm(`Take ${who} out of this workspace? They keep their account and any other workspaces.`)) return;
    run(userId, async () => { await api(path(userId), { method: 'DELETE' }); });
  };
  const invite = (e: React.FormEvent) => {
    e.preventDefault();
    run('invite', async () => {
      const out = await api<InviteAnswer>(`/hub/workspaces/${wsKey}/invite`, { method: 'POST', json: { name, email, role } });
      setDone(out.existing ? { text: `${out.name} already had an account, so they have been added.` }
        : out.emailed ? { text: `Invitation sent to ${email}. They choose a password from the email, then sign in.` }
          : { text: `${name}'s account is made, but email is not switched on, so send them this link yourself (it works for 7 days):`, link: out.link });
      setName(''); setEmail('');
    });
  };
  const resend = (userId: string, who: string) => run(userId, async () => {
    const out = await api<InviteAnswer>(`${path(userId)}/resend`, { method: 'POST' });
    setDone(out.emailed ? { text: `A new invitation is on its way to ${who}.` } : { text: `Send ${who} this link yourself:`, link: out.link });
  });
  const addExisting = () => run(pick, async () => {
    const who = data?.candidates.find(c => c.userId === pick);
    await api(path(pick), { method: 'PUT', json: { role: pickRole } });
    setPick(''); setFind('');
    if (who) setDone({ text: `${who.name} is now in this workspace. They sign in with the login they already have.` });
  });

  if (busy && !data) return <Loading />;
  if (error) return <ErrorBox error={error} retry={reload} />;
  if (!data) return null;
  const editable = data.workspace.editable;
  const q = find.trim().toLowerCase();
  const matches = data.candidates.filter(c => !q || `${c.name} ${c.email}`.toLowerCase().includes(q)).slice(0, 8);
  const roleOptions = data.roles.map(r => <option key={r.key} value={r.key}>{r.label}</option>);

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>People in {data.workspace.name}</h1>
          <p className="muted">{editable
            ? `${data.workspace.name} admins run this workspace: they invite people, choose what each can do, and take people out. Other workspaces are not affected.`
            : 'Everyone with a Rep Hub account is in Member Support, with a role that follows their Rep Hub role. Change people in Rep Hub.'}</p>
        </div>
      </div>
      {tabs}
      {problem && <div className="alert" role="alert">{problem}</div>}
      {done && <div className="note" role="status">{done.text}{done.link && <><br /><input className="copy" readOnly value={done.link} onFocus={e => e.target.select()} /></>}</div>}

      {editable && data.candidates.length > 0 && (
        <Card title="Add someone who already has an account">
          <p className="tiny muted" style={{ marginTop: 0 }}>Anyone with a Rep Hub or hub login. Type a name or email, pick them, choose a role, then Add. They keep the login they have.</p>
          <div className="add-row">
            <div className="person-find">
              <input type="search" value={find} placeholder="Search by name or email" aria-label="Search people" autoComplete="off"
                role="combobox" aria-expanded={open && !pick} aria-controls="person-find-list"
                onFocus={() => setOpen(true)} onBlur={() => setTimeout(() => setOpen(false), 150)}
                onChange={e => { setFind(e.target.value); setPick(''); setOpen(true); }}
                onKeyDown={e => {
                  if (e.key === 'Enter') { e.preventDefault(); const first = matches[0]; if (first && !pick) { setPick(first.userId); setFind(first.name); setOpen(false); } else if (pick) addExisting(); }
                  if (e.key === 'Escape') setOpen(false);
                }} />
              {open && !pick && (
                <ul className="person-find-list" id="person-find-list" role="listbox">
                  {matches.length ? matches.map(c => (
                    <li key={c.userId} role="option" aria-selected={false}
                      onMouseDown={e => { e.preventDefault(); setPick(c.userId); setFind(c.name); setOpen(false); }}>
                      <strong>{c.name}</strong> <span className="muted">{c.email}</span>
                    </li>
                  )) : <li className="muted">No one matches. Invite them below instead.</li>}
                </ul>
              )}
            </div>
            <Select value={pickRole} onChange={e => setPickRole(e.target.value as Role)} aria-label="Role">{roleOptions}</Select>
            <button className="btn primary" disabled={!pick || !!working} onClick={addExisting}>Add</button>
          </div>
        </Card>
      )}

      {editable && (
        <Card title="Invite someone new">
          <form className="invite" onSubmit={invite}>
            <label>Name<input value={name} onChange={e => setName(e.target.value)} required placeholder="Their full name" /></label>
            <label>Email<input type="email" value={email} onChange={e => setEmail(e.target.value)} required placeholder="name@example.com" /></label>
            <label>Role<Select value={role} onChange={e => setRole(e.target.value as Role)}>{roleOptions}</Select></label>
            <button className="btn primary" disabled={working === 'invite'}>{working === 'invite' ? 'Inviting…' : 'Send invitation'}</button>
          </form>
          <p className="tiny muted">For someone with no login yet. They get an email to choose a password. If the email already has an account, they are simply added.</p>
        </Card>
      )}

      <Card title={`${data.members.length} ${data.members.length === 1 ? 'person' : 'people'}`}>
        <div className="table-wrap">
          <table className="table">
            <thead><tr><th>Name</th><th>Email</th><th>Role</th>{editable && <th aria-label="Actions" />}</tr></thead>
            <tbody>
              {data.members.map(m => (
                <tr key={m.userId}>
                  <td>{m.name}{m.userId === meId && <span className="muted"> (you)</span>}
                    {m.invited && m.source === 'direct' && <span className="pill quiet inline">Not signed in yet</span>}</td>
                  <td className="muted">{m.email}</td>
                  <td>
                    {editable && m.source === 'direct'
                      ? <Select value={m.role} disabled={working === m.userId} onChange={e => setRoleFor(m.userId, e.target.value as Role)} aria-label={`Role for ${m.name}`}>{roleOptions}</Select>
                      : <span className={`role role-${m.source}`}>{m.roleLabel}</span>}
                  </td>
                  {editable && <td className="right nowrap">{m.source === 'direct' && <>
                    {m.invited && <button className="btn ghost small" disabled={working === m.userId} onClick={() => resend(m.userId, m.name)}>Resend invite</button>}
                    <button className="btn ghost small" disabled={working === m.userId} onClick={() => remove(m.userId, m.name)}>Remove</button>
                  </>}</td>}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>

      <Card title="Who controls what">
        <dl className="roles-help">
          <dt>Owner</dt><dd>Everything, in every workspace. Can step into any workspace and change anything.</dd>
          <dt>Workspace admin</dt><dd>Runs this workspace: invites people, sets their roles, takes them out.</dd>
          <dt>Manager</dt><dd>Everything in the workspace, for the whole team.</dd>
          <dt>Member</dt><dd>Their own work in the workspace.</dd>
          <dt>Viewer</dt><dd>Can look but not change anything.</dd>
        </dl>
        <p className="tiny muted">In Sales, viewers can look but cannot log calls; managers and admins also set everyone's areas.</p>
      </Card>
    </div>
  );
}
