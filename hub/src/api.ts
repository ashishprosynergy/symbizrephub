/* Talks to Rep Hub's API. The hub shares Rep Hub's sign-in, so the session is
   kept under the same name: signing in here also signs you in to Member
   Support (Rep Hub), and the other way round. */
const TOKEN = 'rephub_token';
const DEVICE = 'rephub_device';

const read = (k: string) => { try { return localStorage.getItem(k); } catch { return null; } };
const write = (k: string, v: string | null) => {
  try { if (v) localStorage.setItem(k, v); else localStorage.removeItem(k); } catch { /* private mode */ }
};

export const session = {
  get token() { return read(TOKEN); },
  set token(v: string | null) { write(TOKEN, v); },
  get device() { return read(DEVICE); },
  set device(v: string | null) { write(DEVICE, v); },
};

export class ApiError extends Error {
  status: number; body: Record<string, unknown>;
  constructor(status: number, body: Record<string, unknown>) {
    super(String(body.error || `Request failed (${status})`));
    this.status = status; this.body = body;
  }
}

let onSignedOut: () => void = () => {};
export function whenSignedOut(fn: () => void) { onSignedOut = fn; }

export async function api<T = unknown>(path: string, init: RequestInit & { json?: unknown } = {}): Promise<T> {
  const headers: Record<string, string> = { ...(init.headers as Record<string, string> || {}) };
  if (session.token) headers.authorization = `Bearer ${session.token}`;
  let body = init.body;
  if (init.json !== undefined) { headers['content-type'] = 'application/json'; body = JSON.stringify(init.json); }
  const res = await fetch('/api' + path, { ...init, headers, body });
  let data: Record<string, unknown> = {};
  try { data = await res.json(); } catch { /* empty */ }
  if (res.status === 401 && session.token && !path.startsWith('/auth/')) { session.token = null; onSignedOut(); }
  if (!res.ok) throw new ApiError(res.status, data);
  return data as T;
}

/* ── shapes ── */
export type Role = 'admin' | 'manager' | 'member' | 'viewer';
export interface Workspace {
  key: string; name: string; status: 'live' | 'preview' | 'planned'; blurb: string; url: string | null;
  role: Role | null; roleLabel: string | null; canManage: boolean;
}
export interface Me {
  user: { id: string; name: string; email: string; rephubRole: string };
  org: { id: string; name: string }; owner: boolean; workspaces: Workspace[];
  roles: { key: Role; label: string }[];
  pay?: { mine: boolean; office: boolean };
}
export interface Lead {
  id: string; name: string; business: string; email: string; phone: string;
  street: string; city: string; state: string; zip: string; address: string;
  status: string; source: string; created: string | null; since: string | null;
  salesRepId: string | null; salesRep: string; region: string; followUp: string | null; lastActivity: string | null;
  lat: number | null; lng: number | null; assignedTo?: string | null;
}
export interface LeadsResponse {
  leads: Lead[]; total: number; located: number; noAddress: number; noState: number; noPhone: number; noEmail: number; unassigned: number; pending: number; at: string;
}
export interface SalesSummary {
  members: { active: number; joinedYear: number; joinedQuarter: number; year: string; quarter: string };
  calls: { thisWeek: number | null; mine: number; quota: number; weekStart: string };
  events: { id: string; title: string; type: string; date: string; time: string; city: string; state: string; format: string; registrationCount: number | null }[];
  at: string;
}
export interface Person { userId: string; name: string; email: string; role?: Role; roleLabel?: string; source?: 'owner' | 'rephub' | 'direct'; invited?: boolean }
export interface PeopleResponse {
  workspace: { key: string; name: string; editable: boolean };
  members: Person[]; candidates: Person[]; roles: { key: Role; label: string }[];
}
export interface SalesPerson { userId: string; name: string; email: string; role: Role | 'owner'; states: string[] }
export interface SalesTeam {
  people: SalesPerson[]; myId: string; myStates: string[]; myRole: Role;
  settings: { quota: number; weeklyEmail: boolean; mailOn: boolean; ringSize: number; virtualRingSize: number };
  callResults: string[];
  contactKinds: string[]; resultsByKind: Record<string, string[]>;
}
export interface MapMember { id: string; name: string; business: string; city: string; state: string; rings: string[]; lat: number | null; lng: number | null }
export interface Ring {
  id: string; name: string; virtual: boolean; members: number; size: number; room: number; sizeFromZoho: boolean;
  rep: string; facilitator: string; state: string; lat: number | null; lng: number | null;
}
export interface RingsResponse {
  members: MapMember[]; rings: Ring[]; sizes: { inPerson: number; virtual: number };
  pending: number; located: number; total: number; at: string;
}
export interface ConvRow { name: string; leads: number; converted: number }
export interface Conversions {
  from: string; to: string;
  months: { month: string; leads: number; converted: number; joined: number }[];
  bySource: ConvRow[]; byRep: ConvRow[];
  totals: { leads: number; converted: number; joined: number; medianDays: number | null };
  recent: { id: string; name: string; source: string; rep: string; converted: string | null; days: number | null }[];
  at: string;
}
export interface HistoryEntry { id: string; kind: string; at: string | null; result: string; notes: string; title: string; by: string; fromHub: boolean }
export interface LeadHistory { entries: HistoryEntry[]; internalNotes: string; leadNotes: string; partial: boolean }
export interface InactiveMember { id: string; name: string; business: string; city: string; state: string; status: string; memberSince: string | null; joined: string | null }
export interface LoggedCall { id: number; kind?: string; result: string; notes: string; at: string; by: string; inZoho: boolean }
export interface Handoff {
  id: number; leadId: string; name: string; business: string; phone: string; email: string; city: string; state: string;
  contactId: string | null; ringId: string | null; ringName: string; note: string; by: string;
  status: string; reply: string; repliedBy: string; done: boolean;
  history: { at: string; by: string; status: string; note: string }[]; at: string; updatedAt: string;
}
export interface HandoffsResponse { handoffs: Handoff[]; statuses: string[] }
export interface SalesEvent {
  id: string; title: string; type: string; date: string; time: string; venue: string; city: string; state: string;
  format: string; status: string; rep: string; registered: number | null; attended: number | null; joinLink: string; onPortal: boolean;
}
export interface SalesCall { id: number; kind?: string; leadId: string; lead: string; userId: string; by: string; result: string; notes: string; at: string; inZoho: boolean }

/* ── shared tools (every workspace) ── */
export interface WsPerson { userId: string; name: string; role: Role; owner?: boolean }
export interface WsTeam { people: WsPerson[]; myId: string; myRole: Role }
export type ItemKind = 'rock' | 'todo' | 'issue' | 'headline';
export interface Item {
  id: number; kind: ItemKind; title: string; notes: string; ownerId: string | null; due: string | null;
  status: 'on' | 'off' | 'done' | 'dropped' | null; priority: number | null; done: boolean; doneAt: string | null;
  rank: number | null; term: 'short' | 'long' | null;
  milestones: Milestone[]; voters: string[]; recur: 'weekly' | 'monthly' | null; next?: Item;
  createdBy: string | null; createdAt: string; updatedAt: string;
}
export interface Milestone { id: string; title: string; due: string | null; done: boolean }
export interface Measure { id: number; name: string; ownerId: string | null; goal: number | null; dir: 'min' | 'max'; sort: number; source: string | null; rollup: 'sum' | 'avg' }
export interface AgendaSection { key: string; label: string; minutes: number; on?: boolean; hint?: string }
export interface L10Recap {
  minutes: number; attendees: string[]; rating: number | null; ratings: Record<string, number>;
  todos: { title: string; ownerId: string | null; due: string | null }[]; solved: { title: string }[];
  headlines: { title: string; ownerId: string | null }[]; messages: string; todoRate: { done: number; total: number };
  seconds?: Record<string, number>; notes?: string; agenda?: AgendaSection[];
}
export interface L10Schedule { day: number; time: string; minutes: number; link: string }
export interface Meeting {
  id: number; ws: string; kind: 'meeting' | 'l10'; title: string; startsAt: string; minutes: number; link: string; notes: string;
  startedAt: string | null; endedAt: string | null; ratings: Record<string, number>; createdBy: string | null;
  step: number; attendees: string[]; summary: L10Recap | null; emailed?: number; times: { s: Record<string, number>; at: string | null; p?: number };
  agenda: AgendaSection[]; sharedNotes: string; presenter: string | null; pausedAt: string | null;
}
export interface L10Data {
  weeks: string[]; thisWeek: string; items: Item[]; measures: Measure[];
  values: { measureId: number; week: string; value: number | null; auto?: boolean }[];
  meetings: Meeting[]; live: Meeting | null; canManage: boolean; canEdit: boolean;
  schedule: L10Schedule; todoRate: { done: number; total: number }; sources: Record<string, string>; stamp: string;
  agenda: AgendaSection[]; votesEach: number; meet?: boolean;
}
export interface ChatMsg { id: number; userId: string; name: string; body: string; deleted: boolean; at: string }
export interface DM { id: number; from: string; to: string; body: string; deleted: boolean; read: boolean; at: string; edited?: boolean }
export interface Convo { userId: string; name: string; unread: number; last: { body: string; deleted: boolean; at: string; mine: boolean } }
export interface Note { id: number; ws: string | null; text: string; link: string | null; read: boolean; at: string }
export interface DirPerson {
  userId: string; name: string; email: string; phone: string; region: string; title: string;
  workspaces: { key: string; name: string; role: string }[];
}

/* ── Leadership ── */
export interface Overview {
  at: string;
  sales: { openLeads: number; waiting: number; newThisMonth: number; callsThisWeek: number | null; quota: number; people: number | null;
    joined: Conversions['months']; totals: Conversions['totals'] | null; callsThisMonth: number | null; notContacted30: number | null; error?: string };
  support: { members: number; rings: number; ringsWithRoom: number; freeSeats: number; notInRing: number;
    visitsNext30: number | null; hoursWaiting: number | null; expensesWaiting: number | null;
    retention: { rate: number | null; joined: number; left: number; attrition26: number | null; at: string } | null; error?: string };
  hub: { signedIn7: number | null; accounts: number | null; meetingsThisWeek: number | null; faults7: number | null };
  handoffs: { open: number; new: number; placed: number };
  l10: { key: string; name: string; rocks: number; rocksOn: number; rocksDone: number; todosOpen: number; todosLate: number; issuesOpen: number; rating: number | null; rated: number }[];
}
export interface AccessData {
  workspaces: { key: string; name: string; editable: boolean }[];
  people: { userId: string; name: string; email: string; owner: boolean; roles: Record<string, Role | null> }[];
  roles: { key: Role; label: string }[]; isOwner: boolean;
}
export interface AuditEntry { id: number; userId: string | null; who: string; action: string; detail: unknown; at: string }
