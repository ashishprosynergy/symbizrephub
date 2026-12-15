/* Everyone at Symbiz and which departments they are in */
import { useMemo, useState } from 'react';
import { api, type DirPerson } from '../api';
import { Card, ErrorBox, Icon, Loading, Select, useLoad } from '../ui';
import { linkProps } from '../router';
import { backPath, openChat } from './DirectMessages';

export function Directory({ meId }: { meId?: string }) {
  const dir = useLoad(() => api<{ people: DirPerson[] }>('/hub/directory'));
  const [q, setQ] = useState('');
  const [ws, setWs] = useState('');
  const all = dir.data?.people || [];
  const spaces = useMemo(() => {
    const m = new Map<string, string>();
    all.forEach(p => p.workspaces.forEach(w => m.set(w.key, w.name)));
    return [...m.entries()];
  }, [all]);
  const t = q.trim().toLowerCase();
  const list = all.filter(p => (!ws || p.workspaces.some(w => w.key === ws)) && (!t || `${p.name} ${p.email} ${p.region} ${p.title}`.toLowerCase().includes(t)));
  return (
    <div className="page">
      <div className="page-head"><div><a className="back-link" {...linkProps(backPath())}><Icon name="back" size={16} /> Back</a><h1>Directory</h1><p className="muted">Everyone at Symbiz with a hub account, and the departments they work in.</p></div></div>
      {dir.error && <ErrorBox error={dir.error} retry={dir.reload} />}
      <div className="filters">
        <input type="search" placeholder="Search name, email, region" value={q} onChange={e => setQ(e.target.value)} aria-label="Search people" />
        <Select value={ws} onChange={e => setWs(e.target.value)} aria-label="Department"><option value="">Every department</option>
          {spaces.map(([k, n]) => <option key={k} value={k}>{n}</option>)}</Select>
      </div>
      <Card title={dir.data ? `${list.length} ${list.length === 1 ? 'person' : 'people'}` : 'People'}>
        {!dir.data ? <Loading /> : (
          <div className="table-wrap">
            <table className="table">
              <thead><tr><th>Name</th><th>Departments</th><th>Email</th><th>Phone</th><th><span className="sr-only">Message</span></th></tr></thead>
              <tbody>{list.map(p => (
                <tr key={p.userId}>
                  <td><strong>{p.name}</strong><div className="tiny muted">{[p.title, p.region].filter(Boolean).join(' · ')}</div></td>
                  <td>{p.workspaces.map(w => <span key={w.key} className={`tag ws-tag ws-${w.key}`} title={w.role}>{w.name}</span>)}</td>
                  <td><a href={`mailto:${p.email}`}>{p.email}</a></td>
                  <td className="nowrap">{p.phone ? <a href={`tel:${p.phone}`}>{p.phone}</a> : <span className="muted">–</span>}</td>
                  <td className="nowrap">{p.userId !== meId && <button className="btn small" onClick={() => openChat(p.userId)}><Icon name="chat" size={14} /> Message</button>}</td>
                </tr>
              ))}</tbody>
            </table>
          </div>
        )}
      </Card>
    </div>
  );
}
