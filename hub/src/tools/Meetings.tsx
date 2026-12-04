/* Meetings and the workspace calendar */
import { useMemo, useState } from 'react';
import { api, type Meeting, type SalesEvent } from '../api';
import { Card, ErrorBox, Icon, Loading, useLoad } from '../ui';
import { addDaysIso, dayLabel, nameOf, possessive, timeOf, todayIso, useWsTeam } from './common';

const localInput = (d: Date) => new Date(+d - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
const nextHour = () => { const d = new Date(); d.setMinutes(0, 0, 0); d.setHours(d.getHours() + 1); return d; };

export function Meetings({ ws, wsName }: { ws: string; wsName: string }) {
  const list = useLoad(() => api<{ meetings: Meeting[]; canEdit: boolean }>(`/hub/ws/${ws}/meetings?from=${addDaysIso(todayIso(), -60)}&to=${addDaysIso(todayIso(), 180)}`), [ws]);
  const team = useWsTeam(ws);
  const [form, setForm] = useState<{ title: string; when: string; minutes: string; link: string; notes: string } | null>(null);
  const [problem, setProblem] = useState('');
  const [past, setPast] = useState(false);
  const now = Date.now();
  const all = list.data?.meetings || [];
  const shown = all.filter(m => past ? +new Date(m.startsAt) + m.minutes * 60000 < now : +new Date(m.startsAt) + m.minutes * 60000 >= now);
  if (past) shown.reverse();
  async function save() {
    if (!form) return;
    setProblem('');
    try {
      await api(`/hub/ws/${ws}/meetings`, { method: 'POST', json: { title: form.title, startsAt: new Date(form.when).toISOString(), minutes: Number(form.minutes), link: form.link, notes: form.notes } });
      setForm(null); list.reload();
    } catch (e) { setProblem((e as Error).message); }
  }
  async function remove(m: Meeting) {
    if (!confirm(`Remove "${m.title}"?`)) return;
    try { await api(`/hub/ws/${ws}/meetings/${m.id}`, { method: 'DELETE' }); list.reload(); } catch (e) { setProblem((e as Error).message); }
  }
  const canEdit = !!list.data?.canEdit;
  return (
    <div className="page">
      <div className="page-head">
        <div><h1>Meetings</h1><p className="muted">{possessive(wsName)} meetings, each with its video link. Several teams can meet at once.</p></div>
        <div className="nowrap">
          <span className="seg" style={{ marginRight: 8 }}><button className={!past ? 'on' : ''} onClick={() => setPast(false)}>Coming up</button>
            <button className={past ? 'on' : ''} onClick={() => setPast(true)}>Past</button></span>
          {canEdit && <button className="btn primary" onClick={() => setForm({ title: '', when: localInput(nextHour()), minutes: '60', link: '', notes: '' })}>New meeting</button>}
        </div>
      </div>
      {(list.error || problem) && <ErrorBox error={list.error || problem} />}
      {form && (
        <Card title="New meeting">
          <form className="form-grid" onSubmit={e => { e.preventDefault(); save(); }}>
            <label>Name<input value={form.title} onChange={e => setForm({ ...form, title: e.target.value })} placeholder="Weekly sales huddle" autoFocus required /></label>
            <label>When<input type="datetime-local" value={form.when} onChange={e => setForm({ ...form, when: e.target.value })} required /></label>
            <label>Minutes<input type="number" min={5} max={480} value={form.minutes} onChange={e => setForm({ ...form, minutes: e.target.value })} /></label>
            <label className="wide">Video link
              <span className="inline-form"><input value={form.link} onChange={e => setForm({ ...form, link: e.target.value })} placeholder="https://meet.google.com/…" />
                <a className="btn" href="https://meet.google.com/new" target="_blank" rel="noreferrer">Make a Google Meet <Icon name="external" size={14} /></a></span>
              <span className="tiny muted">"Make a Google Meet" opens a new meeting in Google; copy its link back here.</span></label>
            <label className="wide">Agenda or notes<textarea rows={3} value={form.notes} onChange={e => setForm({ ...form, notes: e.target.value })} /></label>
            <div className="wide"><button className="btn primary" disabled={!form.title.trim()}>Save and tell the team</button>{' '}
              <button type="button" className="btn ghost" onClick={() => setForm(null)}>Cancel</button></div>
          </form>
        </Card>
      )}
      <Card>
        {!list.data ? <Loading /> : !shown.length ? <p className="muted">{past ? 'No past meetings.' : 'Nothing planned.'}</p> : (
          <ul className="rows">{shown.map(m => {
            const live = +new Date(m.startsAt) <= now && now < +new Date(m.startsAt) + m.minutes * 60000;
            return (
              <li key={m.id}>
                <div style={{ minWidth: 0 }}>
                  <strong>{m.title}</strong>{m.kind === 'l10' && <span className="tag info"> L10</span>}{live && <span className="tag ok"> On now</span>}
                  <div className="small">{dayLabel(new Date(m.startsAt).toLocaleDateString('en-CA'))}, {timeOf(m.startsAt)} · {m.minutes} min
                    {m.createdBy && team && <span className="muted"> · set up by {nameOf(team, m.createdBy)}</span>}</div>
                  {m.notes && <div className="small muted pre">{m.notes}</div>}
                </div>
                <span className="nowrap">
                  {m.link && !past && <a className={`btn${live ? ' primary' : ''} small`} href={m.link} target="_blank" rel="noreferrer">Join <Icon name="external" size={13} /></a>}{' '}
                  {canEdit && (team?.myRole === 'admin' || team?.myRole === 'manager' || m.createdBy === team?.myId) &&
                    <button className="btn ghost small" onClick={() => remove(m)} aria-label={`Remove ${m.title}`}>✕</button>}
                </span>
              </li>
            );
          })}</ul>
        )}
      </Card>
    </div>
  );
}

/** A workspace's calendar: its meetings and Symbiz events, day by day */
export function WsCalendar({ ws, wsName }: { ws: string; wsName: string }) {
  const [past, setPast] = useState(false);
  const today = todayIso();
  const from = past ? addDaysIso(today, -60) : today, to = past ? addDaysIso(today, -1) : addDaysIso(today, 90);
  const meetings = useLoad(() => api<{ meetings: Meeting[] }>(`/hub/ws/${ws}/meetings?from=${from}&to=${to}`), [ws, from, to]);
  const events = useLoad(() => api<{ events: SalesEvent[] }>(`/hub/ws/${ws}/events`), [ws]);
  const items = useMemo(() => {
    const out: { date: string; time: string; kind: string; label: string; text: string; sub: string; link?: string }[] = [];
    for (const m of meetings.data?.meetings || []) out.push({ date: new Date(m.startsAt).toLocaleDateString('en-CA'), time: timeOf(m.startsAt),
      kind: 'meeting', label: m.kind === 'l10' ? 'L10' : 'Meeting', text: m.title, sub: `${m.minutes} min`, link: m.link });
    for (const e of events.data?.events || []) out.push({ date: e.date, time: e.time, kind: /summit/i.test(e.type) ? 'summit' : 'event',
      label: /summit/i.test(e.type) ? 'Summit' : 'Event', text: e.title,
      sub: [e.format === 'Virtual' ? 'Virtual' : [e.city, e.state].filter(Boolean).join(', '), e.registered != null ? `${e.registered} registered` : ''].filter(Boolean).join(' · ') });
    return out.filter(i => i.date >= from && i.date <= to);
  }, [meetings.data, events.data, from, to]);
  const days = [...new Set(items.map(i => i.date))].sort((a, b) => past ? b.localeCompare(a) : a.localeCompare(b));
  return (
    <div className="page">
      <div className="page-head">
        <div><h1>Calendar</h1><p className="muted">{possessive(wsName)} meetings and Symbiz events.</p></div>
        <span className="seg"><button className={!past ? 'on' : ''} onClick={() => setPast(false)}>Next 90 days</button>
          <button className={past ? 'on' : ''} onClick={() => setPast(true)}>Last 60 days</button></span>
      </div>
      {(meetings.error || events.error) && <ErrorBox error={meetings.error || events.error} />}
      <Card>
        {!meetings.data || !events.data ? <Loading /> : !days.length ? <p className="muted">Nothing {past ? 'in the last 60 days' : 'coming up'}.</p> : days.map(d => (
          <div className="cal-day" key={d}>
            <div className={`cal-date${d === today ? ' today' : ''}`}>{new Date(d + 'T12:00:00').toLocaleDateString(undefined, { day: 'numeric', month: 'short' })}
              <small>{d === today ? 'Today' : new Date(d + 'T12:00:00').toLocaleDateString(undefined, { weekday: 'long' })}</small></div>
            <div className="cal-items">{items.filter(i => i.date === d).map((i, n) => (
              <div className="cal-item" key={n}><span className={`cal-kind ${i.kind}`}>{i.label}</span>
                <div><strong>{i.text}</strong>{i.time && <span className="muted"> · {i.time}</span>}{i.sub && <div className="tiny muted">{i.sub}</div>}</div>
                {i.link && !past && <a className="btn small" href={i.link} target="_blank" rel="noreferrer" style={{ marginLeft: 'auto' }}>Join</a>}</div>
            ))}</div>
          </div>
        ))}
      </Card>
    </div>
  );
}
