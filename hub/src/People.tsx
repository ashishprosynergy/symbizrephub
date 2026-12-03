import { useState } from 'react';
import { api, type PeopleResponse, type Role } from './api';
import { Card, ErrorBox, Loading, useLoad } from './ui';

/** Who is in a workspace and as what. Only its admins see this page. */
export function People({ wsKey, meId }: { wsKey: string; meId: string }) {
  const { data, error, busy, reload } = useLoad(() => api<PeopleResponse>(`/hub/workspaces/${wsKey}/people`), [wsKey]);
  const [adding, setAdding] = useState('');
  const [addRole, setAddRole] = useState<Role>('member');
  const [working, setWorking] = useState('');
  const [problem, setProblem] = useState('');

  async function setRole(userId: string, role: Role) {
    setProblem(''); setWorking(userId);
    try { await api(`/hub/workspaces/${wsKey}/people/${encodeURIComponent(userId)}`, { method: 'PUT', json: { role } }); reload(); setAdding(''); }
    catch (e) { setProblem((e as Error).message); }
    finally { setWorking(''); }
  }
  async function remove(userId: string, name: string) {
    if (!window.confirm(`Take ${name} out of this workspace? They keep their account and their other workspaces.`)) return;
    setProblem(''); setWorking(userId);
    try { await api(`/hub/workspaces/${wsKey}/people/${encodeURIComponent(userId)}`, { method: 'DELETE' }); reload(); }
    catch (e) { setProblem((e as Error).message); }
    finally { setWorking(''); }
  }

  if (busy && !data) return <Loading />;
  if (error) return <ErrorBox error={error} retry={reload} />;
  if (!data) return null;
  const editable = data.workspace.editable;

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>People in {data.workspace.name}</h1>
          <p className="muted">{editable
            ? 'Add anyone who has a Symbiz account and choose what they can do here. Their other workspaces are not affected.'
            : 'Everyone with a Rep Hub account is in Member Support, with a role that follows their Rep Hub role. Change people in Rep Hub.'}</p>
        </div>
      </div>
      {problem && <div className="alert" role="alert">{problem}</div>}

      {editable && (
        <Card title="Add someone">
          <div className="add-row">
            <select value={adding} onChange={e => setAdding(e.target.value)} aria-label="Person">
              <option value="">Choose a person…</option>
              {data.candidates.map(c => <option key={c.userId} value={c.userId}>{c.name} · {c.email}</option>)}
            </select>
            <select value={addRole} onChange={e => setAddRole(e.target.value as Role)} aria-label="Role">
              {data.roles.map(r => <option key={r.key} value={r.key}>{r.label}</option>)}
            </select>
            <button className="btn primary" disabled={!adding || !!working} onClick={() => setRole(adding, addRole)}>Add</button>
          </div>
          <p className="tiny muted">Not listed? They need an account first; for now accounts are made in Rep Hub.</p>
        </Card>
      )}

      <Card title={`${data.members.length} ${data.members.length === 1 ? 'person' : 'people'}`}>
        <div className="table-wrap">
          <table className="table">
            <thead><tr><th>Name</th><th>Email</th><th>Role</th>{editable && <th aria-label="Actions" />}</tr></thead>
            <tbody>
              {data.members.map(m => (
                <tr key={m.userId}>
                  <td>{m.name}{m.userId === meId && <span className="muted"> (you)</span>}</td>
                  <td className="muted">{m.email}</td>
                  <td>
                    {editable && m.source === 'direct'
                      ? <select value={m.role} disabled={working === m.userId} onChange={e => setRole(m.userId, e.target.value as Role)} aria-label={`Role for ${m.name}`}>
                          {data.roles.map(r => <option key={r.key} value={r.key}>{r.label}</option>)}
                        </select>
                      : <span className={`role role-${m.source}`}>{m.roleLabel}</span>}
                  </td>
                  {editable && <td className="right">{m.source === 'direct' &&
                    <button className="btn ghost small" disabled={working === m.userId} onClick={() => remove(m.userId, m.name)}>Remove</button>}</td>}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>

      <Card title="What each role can do">
        <dl className="roles-help">
          <dt>Workspace admin</dt><dd>Everything in the workspace, and choosing who is in it.</dd>
          <dt>Manager</dt><dd>Everything in the workspace, for the whole team.</dd>
          <dt>Member</dt><dd>Their own work in the workspace.</dd>
          <dt>Viewer</dt><dd>Can look but not change anything.</dd>
        </dl>
        <p className="tiny muted">While Sales is a read-only preview, every role sees the same pages.</p>
      </Card>
    </div>
  );
}
