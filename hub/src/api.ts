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
}
export interface Lead {
  id: string; name: string; business: string; email: string; phone: string;
  street: string; city: string; state: string; zip: string; address: string;
  status: string; source: string; created: string | null; since: string | null;
  salesRepId: string | null; salesRep: string; region: string; followUp: string | null; lastActivity: string | null;
  lat: number | null; lng: number | null; assignedTo?: string | null;
}
export interface LeadsResponse {
  leads: Lead[]; total: number; located: number; noAddress: number; noState: number; unassigned: number; pending: number; at: string;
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
export interface LoggedCall { id: number; result: string; notes: string; at: string; by: string; inZoho: boolean }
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
export interface SalesCall { id: number; leadId: string; lead: string; userId: string; by: string; result: string; notes: string; at: string; inZoho: boolean }
