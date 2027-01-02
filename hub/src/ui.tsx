import { Children, Fragment, isValidElement, useCallback, useEffect, useRef, useState, type ReactElement, type ReactNode } from 'react';

type Opt = { value: string; label: string; group?: string };

/** Read <option> and <optgroup> children the way a plain <select> would */
function readOptions(children: ReactNode, group?: string, out: Opt[] = []): Opt[] {
  Children.forEach(children, c => {
    if (!isValidElement(c)) return;
    const el = c as ReactElement<{ value?: unknown; label?: string; children?: ReactNode }>;
    if (el.type === Fragment) readOptions(el.props.children, group, out);
    else if (el.type === 'optgroup') readOptions(el.props.children, el.props.label, out);
    else if (el.type === 'option') {
      const text = Children.toArray(el.props.children).join('');
      out.push({ value: el.props.value != null ? String(el.props.value) : text, label: text, group });
    }
  });
  return out;
}

/** A drop-down in the hub's own type and colours. A plain <select> opens its list in the computer's
    system font; this one matches the page. Same props as <select> (value, onChange, disabled, required,
    className, aria-label, and <option>/<optgroup> children), so it swaps in one for one.
    The list floats over the page, so a scrolling table, drawer or map never cuts it off. */
export function Select({ value, onChange, children, disabled, required, className = '', title, ...rest }: {
  value: string | number | null | undefined; onChange?: (e: { target: { value: string } }) => void; children: ReactNode;
  disabled?: boolean; required?: boolean; className?: string; title?: string; 'aria-label'?: string;
}) {
  const options = readOptions(children);
  const v = String(value ?? '');
  const [at, setAt] = useState<{ top: number; left: number; width: number; up: boolean } | null>(null);
  const btn = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const typed = useRef({ text: '', at: 0 });
  useEffect(() => {
    if (!at) return;
    const inside = (t: EventTarget | null) => !!t && (list.current?.contains(t as Node) || btn.current?.contains(t as Node));
    const down = (e: MouseEvent) => { if (!inside(e.target)) setAt(null); };
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape' || e.key === 'Tab') { setAt(null); if (e.key === 'Escape') btn.current?.focus(); } };
    const away = (e: Event) => { if (!inside(e.target)) setAt(null); };
    document.addEventListener('mousedown', down); document.addEventListener('keydown', key);
    window.addEventListener('scroll', away, true); window.addEventListener('resize', away); window.addEventListener('blur', away);
    const on = list.current?.querySelector<HTMLButtonElement>('button.on') || list.current?.querySelector<HTMLButtonElement>('button');
    on?.focus(); on?.scrollIntoView({ block: 'nearest' });
    return () => { document.removeEventListener('mousedown', down); document.removeEventListener('keydown', key); window.removeEventListener('scroll', away, true); window.removeEventListener('resize', away); window.removeEventListener('blur', away); };
  }, [at]);
  function open() {
    const r = btn.current!.getBoundingClientRect();
    const up = r.bottom + 300 > window.innerHeight && r.top > 300;
    const width = Math.max(r.width, 200);
    setAt({ top: up ? r.top - 4 : r.bottom + 4, left: Math.max(8, Math.min(r.left, window.innerWidth - width - 8)), width, up });
  }
  function pick(x: string) { setAt(null); btn.current?.focus(); if (x !== v) onChange?.({ target: { value: x } }); }
  /** Typing letters jumps to the first choice that starts with them, as a plain drop-down does */
  function jump(e: React.KeyboardEvent) {
    if (e.key.length !== 1 || e.ctrlKey || e.metaKey || e.altKey) return false;
    const now = Date.now();
    typed.current = { text: (now - typed.current.at < 800 ? typed.current.text : '') + e.key.toLowerCase(), at: now };
    const i = options.findIndex(o => o.label.toLowerCase().startsWith(typed.current.text));
    if (i < 0) return true;
    if (at) list.current?.querySelectorAll<HTMLButtonElement>('button')[i]?.focus();
    else pick(options[i].value);
    return true;
  }
  const shown = options.find(o => o.value === v) || options[0];
  let lastGroup: string | undefined;
  return (
    <span className="select-wrap">
      <button ref={btn} type="button" className={`picker ${className}`.trim()} disabled={disabled} title={title}
        aria-label={rest['aria-label']} aria-haspopup="listbox" aria-expanded={!!at}
        onClick={() => (at ? setAt(null) : open())}
        onKeyDown={e => { if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); open(); } else if (jump(e)) e.preventDefault(); }}>
        <span className={!shown || shown.value === '' ? 'muted' : ''}>{shown?.label ?? ''}</span><Icon name="chevron" size={14} />
      </button>
      {required && <input className="select-required" tabIndex={-1} aria-hidden required value={v} onChange={() => {}}
        onInvalid={() => btn.current?.focus()} />}
      {at && (
        <div ref={list} className="menu picker-menu" role="listbox" aria-label={rest['aria-label']}
          style={{ position: 'fixed', top: at.top, left: at.left, minWidth: at.width, transform: at.up ? 'translateY(-100%)' : undefined }}
          onKeyDown={e => {
            if (jump(e)) { e.preventDefault(); return; }
            if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp' && e.key !== 'Home' && e.key !== 'End') return;
            e.preventDefault();
            const b = [...list.current!.querySelectorAll<HTMLButtonElement>('button')];
            const i = b.indexOf(document.activeElement as HTMLButtonElement);
            const n = e.key === 'Home' ? 0 : e.key === 'End' ? b.length - 1 : Math.max(0, Math.min(b.length - 1, i + (e.key === 'ArrowDown' ? 1 : -1)));
            b[n]?.focus();
          }}>
          {options.map((o, i) => {
            const head = o.group !== lastGroup && o.group ? <div className="menu-sep" key={'g' + i}>{o.group}</div> : null;
            lastGroup = o.group;
            return [head, <button key={i} type="button" role="option" aria-selected={o.value === v} className={o.value === v ? 'on' : ''}
              onClick={() => pick(o.value)}>{o.label}</button>];
          })}
        </div>
      )}
    </span>
  );
}

/** The same drop-down from a list: a placeholder choice first, then the options */
export function Picker({ value, options, onChange, placeholder, label }:
  { value: string; options: { value: string; label: string }[]; onChange: (v: string) => void; placeholder: string; label: string }) {
  return (
    <Select value={value} onChange={e => onChange(e.target.value)} aria-label={label}>
      <option value="">{placeholder}</option>
      {options.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
    </Select>
  );
}

/** Splits a long list into pages; shows "1–25 of 681" with Previous and Next. */
export function usePages<T>(rows: T[], size = 25, reset: unknown = null) {
  const [page, setPage] = useState(0);
  useEffect(() => setPage(0), [reset]);
  const pages = Math.max(1, Math.ceil(rows.length / size));
  const p = Math.min(page, pages - 1);
  const shown = rows.slice(p * size, p * size + size);
  const pager = rows.length > size ? (
    <div className="pager">
      <span className="muted">{p * size + 1}–{Math.min(rows.length, p * size + size)} of {rows.length}</span>
      <button className="btn small" disabled={p === 0} onClick={() => setPage(p - 1)}>Previous</button>
      <span className="tiny muted">Page {p + 1} of {pages}</span>
      <button className="btn small" disabled={p >= pages - 1} onClick={() => setPage(p + 1)}>Next</button>
    </div>
  ) : null;
  return { shown, pager };
}

/* ── small shared pieces: the design system's building blocks ── */

export function Logo({ compact = false }: { compact?: boolean }) {
  return (
    <span className="logo">
      <img src="/symbiz-mark.png" width="30" height="30" alt="" aria-hidden="true" className="logo-mark" />
      {!compact && <span className="logo-text">Symbiz <em>Hub</em></span>}
    </span>
  );
}

const PATHS: Record<string, string> = {
  grid: 'M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h6v6h-6z',
  chart: 'M4 20V10M10 20V4M16 20v-7M22 20H2',
  trend: 'M3 17l6-6 4 4 8-8M15 7h6v6',
  handoff: 'M4 12h12M12 6l6 6-6 6M20 4v16',
  list: 'M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01',
  map: 'M9 4 3 6v14l6-2 6 2 6-2V4l-6 2-6-2zM9 4v14M15 6v14',
  people: 'M16 20v-1a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v1M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM22 20v-1a4 4 0 0 0-3-3.9M16 3.1a4 4 0 0 1 0 7.8',
  chevron: 'M6 9l6 6 6-6',
  out: 'M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9',
  external: 'M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6M15 3h6v6M10 14 21 3',
  eye: 'M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12zM12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z',
  eyeoff: 'M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12zM12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM4 4l16 16',
  lock: 'M5 11h14v10H5zM8 11V7a4 4 0 0 1 8 0v4',
  refresh: 'M21 12a9 9 0 1 1-3-6.7L21 8M21 3v5h-5',
  download: 'M12 3v12M7 10l5 5 5-5M4 21h16',
  search: 'M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16zM21 21l-4.3-4.3',
  check: 'M20 6 9 17l-5-5',
  bell: 'M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9M10.3 21a1.9 1.9 0 0 0 3.4 0',
  chat: 'M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z',
  target: 'M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20zM12 18a6 6 0 1 0 0-12 6 6 0 0 0 0 12zM12 14a2 2 0 1 0 0-4 2 2 0 0 0 0 4z',
  video: 'M23 7l-7 5 7 5V7zM1 5h15v14H1z',
  shield: 'M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z',
  home: 'M3 10l9-7 9 7v10a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z',
  calendar: 'M4 6h16v15H4zM4 10h16M8 3v4M16 3v4',
  star: 'M12 3l2.8 5.7 6.2.9-4.5 4.4 1 6.2L12 17.3 6.5 20.2l1-6.2L3 9.6l6.2-.9z',
  phone: 'M22 16.9v3a2 2 0 0 1-2.2 2 19.8 19.8 0 0 1-8.6-3.1 19.5 19.5 0 0 1-6-6A19.8 19.8 0 0 1 2.1 4.2 2 2 0 0 1 4.1 2h3a2 2 0 0 1 2 1.7c.1.9.4 1.8.7 2.7a2 2 0 0 1-.5 2.1L8 9.8a16 16 0 0 0 6 6l1.3-1.3a2 2 0 0 1 2.1-.4c.9.3 1.8.6 2.7.7a2 2 0 0 1 1.7 2z',
  back: 'M15 18l-6-6 6-6',
  up: 'M6 15l6-6 6 6',
  minus: 'M5 12h14',
  x: 'M18 6 6 18M6 6l12 12',
  expand: 'M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7',
  edit: 'M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z',
  trash: 'M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6',
  gear: 'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM12 2v3M12 19v3M4.2 4.2l2.1 2.1M17.7 17.7l2.1 2.1M2 12h3M19 12h3M4.2 19.8l2.1-2.1M17.7 6.3l2.1-2.1',
};
export function Icon({ name, size = 18 }: { name: keyof typeof PATHS | string; size?: number }) {
  return (
    <svg className="icon" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={PATHS[name] || ''} />
    </svg>
  );
}

/** A headline number. Not a chart: one value and what it means. */
export function Stat({ label, value, hint, tone }: { label: string; value: ReactNode; hint?: ReactNode; tone?: 'warn' }) {
  return (
    <div className={`stat${tone ? ' ' + tone : ''}`}>
      <div className="stat-label">{label}</div>
      <div className="stat-value">{value}</div>
      {hint && <div className="stat-hint">{hint}</div>}
    </div>
  );
}

/** One series of counts as horizontal bars, each labelled with its number.
    Single hue: the label names the series; values stay in text ink. */
export function BarList({ rows, onPick, empty = 'Nothing to show' }:
  { rows: { label: string; value: number }[]; onPick?: (label: string) => void; empty?: string }) {
  if (!rows.length) return <p className="muted">{empty}</p>;
  const max = Math.max(...rows.map(r => r.value), 1);
  const total = rows.reduce((s, r) => s + r.value, 0);
  return (
    <ul className="barlist">
      {rows.map(r => (
        <li key={r.label}>
          <button type="button" disabled={!onPick} onClick={() => onPick?.(r.label)}
            title={`${r.label}: ${r.value} (${Math.round((r.value / (total || 1)) * 100)}%)`}>
            <span className="bl-label">{r.label}</span>
            <span className="bl-track"><span className="bl-bar" style={{ width: `${(r.value / max) * 100}%` }} /></span>
            <span className="bl-value">{r.value.toLocaleString()}</span>
          </button>
        </li>
      ))}
    </ul>
  );
}

export function Card({ title, action, children, className = '' }: { title?: ReactNode; action?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={`card ${className}`}>
      {(title || action) && <header className="card-head">{title && <h2>{title}</h2>}{action}</header>}
      {children}
    </section>
  );
}

/** A spinner that only shows when loading takes a while, so quick pages don't flash */
export function Loading({ label = 'Loading…' }: { label?: string }) {
  const [show, setShow] = useState(false);
  useEffect(() => { const t = setTimeout(() => setShow(true), 250); return () => clearTimeout(t); }, []);
  return <div className={`loading${show ? ' shown' : ''}`} role="status" aria-busy="true">{show && <><span className="spinner" />{label}</>}</div>;
}
export function ErrorBox({ error, retry }: { error: string; retry?: () => void }) {
  return <div className="alert" role="alert">{error}{retry && <> <button className="linkish" onClick={retry}>Try again</button></>}</div>;
}

/** Load something from the API, with loading / error / reload */
/* What each page last loaded, so going back to a page shows it at once and refreshes it quietly
   instead of blanking to a spinner (the main cause of the hub feeling jumpy between pages). */
const loadCache = new Map<string, unknown>();
export function clearLoadCache() { loadCache.clear(); }

export function useLoad<T>(fn: () => Promise<T>, deps: unknown[] = []) {
  const key = fn.toString() + '|' + JSON.stringify(deps);
  const [data, setData] = useState<T | null>(() => (loadCache.has(key) ? loadCache.get(key) as T : null));
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(true);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const run = useCallback(() => {
    setBusy(true); setError('');
    setData(prev => (loadCache.has(key) ? loadCache.get(key) as T : prev));
    fn().then(d => { loadCache.set(key, d); setData(d); }).catch(e => setError(e.message || 'Something went wrong')).finally(() => setBusy(false));
  }, deps);
  useEffect(() => { run(); }, [run]);
  /** Put in a newer copy without asking the server again */
  const set = useCallback((d: T) => { loadCache.set(key, d); setData(d); }, [key]);
  return { data, error, busy, reload: run, set };
}

/* ── formatting ── */
export const fmtDate = (d: string | null | undefined) => {
  if (!d) return '';
  const x = new Date(d.length === 10 ? d + 'T12:00:00' : d);
  return isNaN(+x) ? d : x.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
};
export const ago = (d: string | null | undefined) => {
  if (!d) return '';
  const days = Math.floor((Date.now() - +new Date(d)) / 86400000);
  if (days <= 0) return 'today';
  if (days === 1) return 'yesterday';
  if (days < 30) return `${days} days ago`;
  return fmtDate(d);
};
export function countBy<T>(items: T[], key: (t: T) => string) {
  const m = new Map<string, number>();
  for (const i of items) { const k = key(i) || '(none)'; m.set(k, (m.get(k) || 0) + 1); }
  return [...m.entries()].map(([label, value]) => ({ label, value })).sort((a, b) => b.value - a.value);
}
