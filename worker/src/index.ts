// Deploy trigger: 2026-11-04 — no logic change, only to trigger a Workers Builds deployment
// Duesy — Cloudflare Worker API (TypeScript, D1 SQLite, no external deps)
// All money is integer minor units; zero-decimal currencies in whole units.
// Balances/suggestions are per currency, never converted. Activity log is append-only.
import { CURRENCIES, CATEGORIES, equalSplit, percentSplit, balanceOf, simplify, formatAmount } from './logic';
import { notifyGroupMembers, notifyUsers } from './push';
import { budgetStatus, nextAlert, type AlertState, type Budget, type Share } from '../../shared/budget';

export interface Env { DB: D1Database; TURNSTILE_SECRET?: string; VAPID_PRIVATE_KEY?: string; GOOGLE_CLIENT_SECRET?: string; }
type Row = Record<string, any>;
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`);
const nowIso = () => new Date().toISOString();
// CORS: the ONE place to edit when the frontend origin changes. This list
// holds exactly one origin: the current frontend,
// https://duesy.wk-io.workers.dev (workers.dev subdomain wk-io).
// No localhost or other origins are allowed. Requests with no Origin
// header (curl, non-browser) get no Allow-Origin header — that is correct,
// they are not browser-CORS-gated, and auth still applies to them.
const ALLOWED_ORIGINS = ['https://duesy.wk-io.workers.dev'];
function corsHeaders(origin: string | null): Record<string, string> {
  if (!origin || !ALLOWED_ORIGINS.includes(origin)) return {};
  return { 'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Headers': 'Content-Type, Authorization', 'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS', 'Vary': 'Origin' };
}
const json = (data: any, status = 200, origin: string | null = null) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json', ...corsHeaders(origin) } });
const err = (message: string, status = 400, origin: string | null = null) => json({ error: message }, status, origin);
// Group icon REMOVED 2026-11-04, per Wai: "i rather user inputs the emoji
// into the group name itself". The frontend icon picker was reverted first
// (commit 69ed0f47); this removes the server side too, so group writes no
// longer require a groups.icon column — a database without migration 0003
// applied works fine (that migration is now optional/legacy, not required).
// Reads still return icon: g.icon || null from SELECT * (undefined -> null
// when the column is absent, the stored value when it is present), so old
// data is never deleted and old group_icon_changed activity entries still
// render; the frontend simply ignores the field. Any body.icon sent by an
// old client is ignored, not validated and not stored.
// Session expiry: 14-day sliding (idle) window. A session is expired when
// it has been idle longer than this since its last activity (last_seen_at,
// falling back to created_at). The last_seen_at update below is throttled
// to once per hour so an active session does not cost a D1 write per request.
const SESSION_TTL_MS = 14 * 24 * 60 * 60 * 1000;
const SESSION_TOUCH_INTERVAL_MS = 60 * 60 * 1000;
// Rate limits (see rate-limit helpers below; all D1-backed, no dashboard
// rules, Durable Objects, or KV). Tunable constants — change here only.
const LOGIN_FAILED_LIMIT = 5;
const LOGIN_FAILED_WINDOW_MS = 15 * 60 * 1000;
const RATE_LIMIT_DAY_MS = 24 * 60 * 60 * 1000;
// FEEDBACK, Nov 2026: 10 submissions/hour per user. Fails open like
// the others (pre-0002 the rate_limits table does not exist).
const FEEDBACK_LIMIT_PER_HOUR = 10;
const FEEDBACK_WINDOW_MS = 60 * 60 * 1000;

async function hashPassword(password: string, saltB64: string): Promise<string> {
  const salt = Uint8Array.from(atob(saltB64), c => c.charCodeAt(0));
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', salt: salt as BufferSource, iterations: 100000, hash: 'SHA-256' }, key, 256);
  return btoa(String.fromCharCode(...new Uint8Array(bits)));
}
function newSalt(): string {
  const b = new Uint8Array(16); crypto.getRandomValues(b);
  return btoa(String.fromCharCode(...b));
}
// GOOGLE SIGN-IN, Nov 2026: authorization-code flow (full-page
// redirect, reliable in a PWA — popups are flaky on iOS Home Screen).
// The frontend redirects to Google with redirect_uri = the app root;
// Google returns a code, which the frontend sends to
// POST /api/auth/google (or /api/me/google/link). The Worker exchanges
// the code for tokens (needs the GOOGLE_CLIENT_SECRET runtime secret,
// never in the repo), then calls Google's userinfo endpoint with the
// access token — Google validates the token, so no JWT verification
// is needed in the Worker. The Client ID is public by design (it is
// in the frontend auth URL); only the secret is sensitive. Returns
// the verified { sub, email, email_verified, name } or throws.
const GOOGLE_CLIENT_ID = '710021216622-44ldbet58qcftfakusmu9i24qto6nr40.apps.googleusercontent.com';
const GOOGLE_REDIRECT_URI = 'https://duesy.wk-io.workers.dev/';
async function googleUserFromCode(env: Env, code: string): Promise<{ sub: string; email: string; email_verified: boolean; name: string }> {
  if (!env.GOOGLE_CLIENT_SECRET) throw new Error('Google sign-in is not configured, try again later');
  let tokRes: Response;
  try {
    tokRes = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ code, client_id: GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET, redirect_uri: GOOGLE_REDIRECT_URI, grant_type: 'authorization_code' }),
    });
  } catch {
    throw new Error('Could not reach Google, try again');
  }
  const tokData: any = await tokRes.json().catch(() => ({}));
  const accessToken = tokData?.access_token;
  if (!tokRes.ok || !accessToken) throw new Error('Google sign-in failed, try again');
  let infoRes: Response;
  try {
    infoRes = await fetch('https://openidconnect.googleapis.com/v1/userinfo', { headers: { Authorization: `Bearer ${accessToken}` } });
  } catch {
    throw new Error('Could not reach Google, try again');
  }
  const info: any = await infoRes.json().catch(() => ({}));
  if (!infoRes.ok || !info?.sub || !info?.email) throw new Error('Google sign-in failed, try again');
  return { sub: String(info.sub), email: String(info.email), email_verified: info.email_verified === true, name: String(info.name || '') };
}
// Announcement + unread feedback replies for /api/me (Haven-style). Wrapped
// so a Worker deployed before migration 0013 still answers /api/me.
async function meExtras(env: Env, userId: string): Promise<{ announcements: any[]; announcement: Row | null; unreadReplies: number }> {
  let announcements: any[] = [];
  let unreadReplies = 0;
  try {
    // Announcements live now or starting within a day (Home shows each at its
    // start and hides it at its end without asking again), minus the ones
    // this person dismissed. Same as nwk2/haven.
    const now = Date.now();
    const rows = await env.DB.prepare(`SELECT a.id, a.kind, a.title, a.text, a.dismissible, a.starts_at, a.ends_at FROM announcements a
      WHERE a.ends_at > ?1 AND a.starts_at <= ?2
        AND NOT EXISTS (SELECT 1 FROM announcement_dismissals d WHERE d.announcement_id = a.id AND d.user_id = ?3)
      ORDER BY a.starts_at DESC LIMIT 20`).bind(now, now + 86_400_000, userId).all<Row>();
    announcements = (rows.results || []).map(annOut);
  } catch { /* before migration 0015 */ }
  try {
    const unread = await env.DB.prepare('SELECT COUNT(*) AS n FROM feedback WHERE user_id=? AND user_unread=1').bind(userId).first<Row>();
    unreadReplies = Number(unread?.n || 0);
  } catch { /* before migration 0013 */ }
  // announcement: the newest live one, for app builds from before the stack.
  const live = announcements.filter(a => a.startsAt <= Date.now());
  return { announcements, announcement: live[0] ? { id: live[0].id, text: live[0].text } : null, unreadReplies };
}
const annOut = (r: Row) => ({ id: r.id, kind: r.kind || 'info', title: r.title || null, text: r.text, dismissible: !!Number(r.dismissible ?? 1), startsAt: Number(r.starts_at), endsAt: Number(r.ends_at), ...(r.dismissed !== undefined ? { dismissed: Number(r.dismissed) } : {}) });
// Admin input for an announcement (Haven's rules): kind, optional title (60),
// message (280), dismissible, startsAt < endsAt (epoch ms).
function annInput(body: any): { ok: true; v: any[] } | { ok: false; error: string } {
  const kind = String(body.kind || 'info');
  if (!['info', 'warn', 'ok'].includes(kind)) return { ok: false, error: 'Unknown type' };
  const text = String(body.text || '').trim();
  if (!text) return { ok: false, error: 'A message is required' };
  const startsAt = Number(body.startsAt), endsAt = Number(body.endsAt);
  if (!Number.isFinite(startsAt) || !Number.isFinite(endsAt) || !(endsAt > startsAt)) return { ok: false, error: '"Until" must be after "Show from"' };
  const title = String(body.title || '').trim().slice(0, 60) || null;
  return { ok: true, v: [kind, title, text.slice(0, 280), body.dismissible === false ? 0 : 1, startsAt, endsAt] };
}
// A feedback thread: the original message first, then replies in order.
async function feedbackThread(env: Env, f: Row): Promise<any[]> {
  const rows = await env.DB.prepare('SELECT id, author, text, created_at FROM feedback_messages WHERE feedback_id=? ORDER BY created_at').bind(f.id).all<Row>();
  return [{ id: `${f.id}-0`, author: 'user', text: f.message, createdAt: f.created_at }, ...(rows.results || []).map((m: Row) => ({ id: m.id, author: m.author, text: m.text, createdAt: m.created_at }))];
}
const feedbackLabel = (status: string, hasAdmin: boolean) => (hasAdmin ? 'Replied' : status === 'done' ? 'Done' : 'Sent');

// Exchange rates for home-currency estimates (display only: nothing in a
// group is ever converted). Mid-market rates from Frankfurter, free and
// keyless; cached in D1 and refreshed at most every FX_MAX_AGE_MS. If a
// refresh fails, the last cached rates are served (the app shows their date).
const FX_MAX_AGE_MS = 6 * 60 * 60 * 1000;
async function fxRates(env: Env, base: string): Promise<Row | null> {
  const cached = await env.DB.prepare('SELECT base, rate_date, rates, fetched_at FROM fx_rates WHERE base=?').bind(base).first<Row>();
  if (cached && Date.now() - Number(cached.fetched_at) < FX_MAX_AGE_MS) return cached;
  try {
    const quotes = (CURRENCIES as readonly string[]).filter(c => c !== base).join(',');
    const res = await fetch(`https://api.frankfurter.dev/v2/rates?base=${base}&quotes=${quotes}`, { headers: { accept: 'application/json' } });
    if (!res.ok) throw new Error(`frankfurter ${res.status}`);
    const data: any = await res.json();
    // v2 returns [{ date, base, quote, rate }]; accept the v1 { date, rates } shape too.
    const rates: Record<string, number> = {};
    let date: string | null = null;
    if (Array.isArray(data)) { for (const r of data) if (r && typeof r.quote === 'string' && Number(r.rate) > 0) { rates[r.quote] = Number(r.rate); date = date || r.date || null; } }
    else if (data && data.rates) { for (const [k, v] of Object.entries(data.rates)) if (Number(v) > 0) rates[k] = Number(v); date = data.date || null; }
    if (Object.keys(rates).length === 0) throw new Error('frankfurter: no rates');
    const row = { base, rate_date: date, rates: JSON.stringify(rates), fetched_at: Date.now() };
    await env.DB.prepare('INSERT OR REPLACE INTO fx_rates (base, rate_date, rates, fetched_at) VALUES (?,?,?,?)').bind(row.base, row.rate_date, row.rates, row.fetched_at).run();
    return row;
  } catch { return cached || null; }
}

async function authUser(req: Request, env: Env): Promise<Row | null> {
  const tok = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
  if (!tok) return null;
  // MEDIUM FIX, Nov 2026: sessions + users used to be two sequential
  // queries on EVERY request. One JOIN does it in one round-trip.
  // MIGRATION SAFETY (unchanged): sessions.last_seen_at only exists
  // after migration 0002. Selecting it before then throws, so fall
  // back to a JOIN without it — expiry then uses the session's
  // created_at (a fixed 14 days) instead of the sliding window.
  // Aliases matter: users.created_at and sessions.created_at are
  // different dates; expiry uses the SESSION's dates only.
  let s: Row | null = null;
  try { s = await env.DB.prepare('SELECT u.id, u.name, u.email, u.created_at, u.is_admin, (u.google_sub IS NOT NULL) AS has_google, (u.password_hash <> \'\') AS has_password, u.theme, u.mode, u.home_currency, s.created_at AS session_created_at, s.last_seen_at AS session_last_seen_at FROM users u JOIN sessions s ON s.user_id = u.id WHERE s.token=?').bind(tok).first<Row>(); }
  catch { s = await env.DB.prepare('SELECT u.id, u.name, u.email, u.created_at, s.created_at AS session_created_at FROM users u JOIN sessions s ON s.user_id = u.id WHERE s.token=?').bind(tok).first<Row>(); }
  if (!s) return null;
  const lastActivity = s.session_last_seen_at || s.session_created_at;
  const lastMs = Date.parse(String(lastActivity));
  if (Number.isFinite(lastMs) && Date.now() - lastMs > SESSION_TTL_MS) {
    // Expired: delete so the token cannot be reused, then 401 downstream.
    try { await env.DB.prepare('DELETE FROM sessions WHERE token=?').bind(tok).run(); } catch {}
    return null;
  }
  // Sliding window: refresh last_seen_at, but at most once an hour, so an
  // active session does not cost a D1 write on every request. The UPDATE
  // is wrapped so a pre-0002 database (no column) cannot break auth.
  if (Number.isFinite(lastMs) && Date.now() - lastMs > SESSION_TOUCH_INTERVAL_MS) {
    try { await env.DB.prepare('UPDATE sessions SET last_seen_at=? WHERE token=?').bind(nowIso(), tok).run(); } catch {}
  }
  // FIX, 22 Nov 2026: the SELECT above fetches theme/mode/home_currency
  // but the return used to drop them, so GET /api/me (session restore on
  // every app reload) returned a user without home_currency. The app then
  // saw user.home_currency === undefined — not null, so the
  // HomeCurrencyPrompt never fired — and setHomeCurrency(undefined) turned
  // all home-currency estimates off. They only came back when the user
  // re-picked a currency in Settings (login/register/PATCH all include the
  // fields). Return the fields the SELECT already fetches.
  return { id: s.id, name: s.name, email: s.email, created_at: s.created_at, is_admin: Number(s.is_admin || 0), has_google: !!s.has_google, has_password: !!s.has_password, theme: s.theme, mode: s.mode, home_currency: s.home_currency };
}
// ADMIN, Nov 2026: separate admin user, separate login page. Admin
// endpoints must check this server-side on every call — hiding the
// admin UI in the frontend is not protection, since anyone can call
// the API directly. A regular user (is_admin=0, or pre-0005 where the
// column does not exist yet) gets the same generic 403 as an
// unauthenticated caller gets 401 elsewhere; the admin login endpoint
// below returns a generic error for the same reason (it must not leak
// whether an account exists or just is not admin).
async function authAdmin(req: Request, env: Env): Promise<Row | null> {
  const user = await authUser(req, env);
  if (!user || !user.is_admin) return null;
  return user;
}
async function myMember(env: Env, groupId: string, userId: string): Promise<Row | null> {
  return env.DB.prepare('SELECT * FROM group_members WHERE group_id=? AND user_id=?').bind(groupId, userId).first<Row>();
}
async function requireMember(req: Request, env: Env, groupId: string, origin: string | null = null): Promise<{ user: Row; member: Row } | Response> {
  const user = await authUser(req, env);
  if (!user) return err('Unauthorized', 401, origin);
  const member = await myMember(env, groupId, user.id);
  if (!member) return err('Not a group member', 403, origin);
  return { user, member };
}
// ---- Rate limiting (D1-backed, fails open) ----
// All helpers swallow errors: if migration 0002 has not been applied yet
// the rate_limits table does not exist, and a missing table must never
// break login/register — enforcement is simply absent until 0002 lands.
function clientIp(req: Request): string {
  return req.headers.get('CF-Connecting-IP') || 'unknown';
}
async function ratePrune(env: Env, now: number): Promise<void> {
  try { await env.DB.prepare('DELETE FROM rate_limits WHERE created_ms < ?').bind(now - RATE_LIMIT_DAY_MS).run(); } catch {}
}
async function rateCount(env: Env, kind: string, key: string, windowMs: number, now: number): Promise<number> {
  try {
    const r = await env.DB.prepare('SELECT COUNT(*) AS c FROM rate_limits WHERE kind=? AND key=? AND created_ms >= ?').bind(kind, key, now - windowMs).first<Row>();
    return Number(r?.c || 0);
  } catch { return 0; }
}
async function rateRecord(env: Env, kind: string, key: string, now: number): Promise<void> {
  try { await env.DB.prepare('INSERT INTO rate_limits (key, kind, created_ms) VALUES (?,?,?)').bind(key, kind, now).run(); } catch {}
}
async function rateClear(env: Env, kind: string, key: string): Promise<void> {
  try { await env.DB.prepare('DELETE FROM rate_limits WHERE kind=? AND key=?').bind(kind, key).run(); } catch {}
}
// LOG IDENTITY, Nov 2026: the Log is a payment audit log (expenses +
// settles), so the people in it are identified by MEMBER id, like
// everywhere else (expenses, splits, payments, balances) — not by name
// strings. Names are resolved live at read time (enrichActivity), so a
// rename relabels the log; the audit facts (who-by-id, amount, currency,
// when) never change, only the display label does. actor_name/detail are
// still written as fallback for rows whose member is gone, and old rows
// (all three ids NULL) keep rendering from those strings.
// MONEY EVENTS ONLY: only expense_added/expense_edited/
// expense_deleted/payment_recorded/payment_deleted are written.
// Group/member admin entries (group_created, member_added, ...) are
// not money and are no longer logged.
// MEDIUM FIX, Nov 2026: batched writes need the activity INSERT as a
// prepared statement, not an executed one, so it can go into the same
// env.DB.batch() call as the main write. D1 batch() runs its statements
// in a single transaction: if any statement fails, all roll back —
// that is what makes the batched writes below atomic, not just faster.
const MONEY_ACTIVITY_TYPES_SQL = "'expense_added','expense_edited','expense_deleted','payment_recorded','payment_deleted'";
function activityStmt(env: Env, groupId: string, actorId: string | null, actorName: string, type: string, amountMinor: number | null, currency: string | null, detail: string, fromId: string | null = null, toId: string | null = null) {
  return env.DB.prepare('INSERT INTO activity_log (id, group_id, actor_member_id, actor_name, from_member_id, to_member_id, type, amount_minor, currency, detail, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
    .bind(uid(), groupId, actorId, actorName, fromId, toId, type, amountMinor, currency, detail, nowIso());
}
// Resolve log names live from member ids. Old rows (all three ids NULL)
// and rows whose member is gone fall back to the stored strings, so the
// log stays readable for its whole history. Payment detail ("X -> Y")
// is rebuilt from resolved ids only when BOTH sides resolve; otherwise
// the stored detail stands, so a half-resolved row never shows
// "Name -> Unknown member".
function enrichActivity(members: any[], rows: any[]) {
  const byId = new Map((members||[]).map((m:any)=>[m.id, m.name]));
  const name = (id: string|null|undefined, fb: string|undefined) => (id && byId.get(id)) || fb || 'Unknown member';
  return rows.map((a:any)=>{
    const actorName = name(a.actor_member_id, a.actor_name);
    let detail = a.detail;
    if (a.type==='payment_recorded' || a.type==='payment_deleted') {
      if (a.from_member_id && a.to_member_id && byId.has(a.from_member_id) && byId.has(a.to_member_id)) {
        detail = `${byId.get(a.from_member_id)} -> ${byId.get(a.to_member_id)}`;
      } else if (a.detail) {
        // OLD ROWS (pre-refactor): the detail is the raw "uuid -> uuid"
        // string, because the member ids were never stored in columns.
        // Resolve each side to its member name so the Log shows names,
        // not UUIDs. A side that isn't a known member id is left as-is
        // (it may already be a name, or its member is gone).
        detail = a.detail.split(' -> ').map((pp: string) => byId.get(pp) || pp).join(' -> ');
      }
    }
    return {...a, actorName, detail};
  });
}
// RESET TOKENS, Nov 2026: 32 random bytes -> base64url (256-bit, not
// guessable). Only the SHA-256 hash is stored in password_resets; the
// plain token only ever appears in the link the admin copies and sends.
// Single-use is enforced by deletion: a successful reset deletes all
// tokens for that user, and generating a new token deletes the old ones
// first, so an old link cannot be reused after a newer one is issued.
function newResetToken(): string {
  const b = new Uint8Array(32); crypto.getRandomValues(b);
  let bin = ''; for (const x of b) bin += String.fromCharCode(x);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
async function hashToken(token: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
  return Array.from(new Uint8Array(buf)).map(x => x.toString(16).padStart(2, '0')).join('');
}
const RESET_TTL_MS = 24 * 60 * 60 * 1000;
export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    // Outer catch: without this, ANY throw inside a handler (e.g. a D1
    // error on a write) becomes a Cloudflare 500 HTML page with NO CORS
    // headers, which the browser blocks and Safari reports as only
    // "Load failed" — hiding the real server error. With this, a throw
    // returns a JSON error WITH the frontend origin, so the app shows
    // the actual message (e.g. "no such column: groups.icon") instead.
    // This does not fix a failing write; it makes the failure readable.
    try { return await handleRequest(req, env, ctx); }
    catch (e: any) { return err(e?.message || 'Internal error', 500, req.headers.get('Origin')); }
  }
};
async function handleRequest(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const origin = req.headers.get('Origin');
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: corsHeaders(origin) });
    const url = new URL(req.url);
    const path = url.pathname.replace(/\/$/, '') || '/';
    let body: any = {};
    if (req.method !== 'GET') { try { body = await req.json(); } catch { body = {}; } }

    // ---- Auth ----
    if (path === '/api/auth/login' && req.method === 'POST') {
      const { email, password } = body;
      // Rate limit: 5 failed attempts per 15 min per IP+email. Checked
      // BEFORE the password, so a blocked attempt never leaks whether the
      // email exists or the password was right. Fails open pre-0002.
      const loginKey = `${clientIp(req)}:${String(email || '').toLowerCase()}`;
      {
        const now = Date.now();
        await ratePrune(env, now);
        if (await rateCount(env, 'login_failed', loginKey, LOGIN_FAILED_WINDOW_MS, now) >= LOGIN_FAILED_LIMIT) return err('Too many failed attempts, try again in a few minutes', 429, origin);
      }
      const u = await env.DB.prepare('SELECT * FROM users WHERE email=?').bind(String(email||'').toLowerCase()).first<Row>();
      if (!u) { await rateRecord(env, 'login_failed', loginKey, Date.now()); return err('Invalid email or password', 401, origin); }
      if (!u.password_hash || !u.password_salt) { await rateRecord(env, 'login_failed', loginKey, Date.now()); return err('Invalid email or password', 401, origin); }
      if ((await hashPassword(password, u.password_salt)) !== u.password_hash) { await rateRecord(env, 'login_failed', loginKey, Date.now()); return err('Invalid email or password', 401, origin); }
      await rateClear(env, 'login_failed', loginKey);
      // Include created_at (u.created_at): same "User since" reason as
      // register — a fresh login session never calls /api/me, so without
      // this the line silently disappears until the next page reload.
      const user = { id: u.id, name: u.name, email: u.email, created_at: u.created_at, is_admin: Number(u.is_admin || 0), has_google: !!u.google_sub, has_password: !!u.password_hash, theme: u.theme || 'market', mode: u.mode || 'system', home_currency: u.home_currency ?? null };
      const token = uid();
      await env.DB.prepare('INSERT INTO sessions (token,user_id,created_at) VALUES (?,?,?)').bind(token, u.id, nowIso()).run();
      return json({ user, token }, 200, origin);
    }
    // ---- Google sign-in (no password, no Turnstile) ----
    // POST /api/auth/google { code }
    // Google already verified the user (bot check + email ownership),
    // so no Turnstile and no email verification are needed here.
    // Exchanges the code, reads the verified email + Google ID from
    // userinfo, then: (1) a user with this google_sub signs in as
    // themselves; (2) otherwise a user with this email gets the
    // google_sub linked (existing account, name kept — Google only
    // proves identity, it does not rename); (3) otherwise a new user
    // is created with the Google name (or the email prefix), no
    // password. A placeholder with this email is activated the same
    // way register does (name syncs to the Google name). Issues a
    // normal session, same shape as login.
    if (path === '/api/auth/google' && req.method === 'POST') {
      const { code } = body;
      if (!code) return err('Google sign-in failed, try again', 400, origin);
      let g: { sub: string; email: string; email_verified: boolean; name: string };
      try { g = await googleUserFromCode(env, String(code)); }
      catch (e: any) { return err(e?.message || 'Google sign-in failed, try again', 400, origin); }
      if (!g.email_verified) return err('Google could not verify this email address', 400, origin);
      const email = g.email.toLowerCase();
      // (1) Already linked by Google ID.
      let u = await env.DB.prepare('SELECT * FROM users WHERE google_sub=?').bind(g.sub).first<Row>();
      let id: string;
      let name: string;
      let isAdmin = 0;
      let createdAt: string;
      if (u) {
        id = String(u.id); name = String(u.name); isAdmin = Number(u.is_admin || 0); createdAt = String(u.created_at);
      } else {
        // (2) Existing account (or placeholder) with this email: link
        // the Google ID. The name is KEPT for a real account; a
        // placeholder's temporary name syncs to the Google name (same
        // as register activation).
        u = await env.DB.prepare('SELECT * FROM users WHERE email=?').bind(email).first<Row>();
        if (u) {
          id = String(u.id); isAdmin = Number(u.is_admin || 0); createdAt = String(u.created_at);
          if (u.password_hash) { name = String(u.name); } else { name = g.name || email.split('@')[0]; }
          await env.DB.prepare('UPDATE users SET google_sub=?, name=? WHERE id=?').bind(g.sub, name, id).run();
        } else {
          // (3) New user.
          id = uid(); name = g.name || email.split('@')[0]; isAdmin = 0; createdAt = nowIso();
          try { await env.DB.prepare('INSERT INTO users (id,name,email,password_salt,password_hash,google_sub,created_at,theme,mode) VALUES (?,?,?,?,?,?,?,?,?)').bind(id, name, email, '', '', g.sub, createdAt, 'market', 'system').run(); }
          catch { return err('Google sign-in failed, try again', 400, origin); }
        }
      }
      const user = { id, name, email, created_at: createdAt, is_admin: isAdmin, has_google: true, has_password: !!u?.password_hash, theme: u?.theme || 'market', mode: u?.mode || 'system', home_currency: u ? (u.home_currency ?? null) : null };
      const token = uid();
      await env.DB.prepare('INSERT INTO sessions (token,user_id,created_at) VALUES (?,?,?)').bind(token, id, nowIso()).run();
      return json({ user, token }, 200, origin);
    }
    if (path === '/api/auth/logout' && req.method === 'POST') {
      const tok = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
      if (tok) await env.DB.prepare('DELETE FROM sessions WHERE token=?').bind(tok).run();
      return json({ ok: true }, 200, origin);
    }
    if (path === '/api/me' && req.method === 'GET') {
      const user = await authUser(req, env); if (!user) return err('Unauthorized', 401, origin); return json({ user, ...(await meExtras(env, user.id)) }, 200, origin);
    }
    // POST /api/announcements/:id/dismiss hides it for this person on every
    // device; DELETE undoes (the app's 5-second Undo). Haven's model.
    const ad = path.match(/^\/api\/announcements\/([^/]+)\/dismiss$/);
    if (ad && (req.method === 'POST' || req.method === 'DELETE')) {
      const user = await authUser(req, env); if (!user) return err('Unauthorized', 401, origin);
      const id = decodeURIComponent(ad[1]);
      if (req.method === 'DELETE') {
        await env.DB.prepare('DELETE FROM announcement_dismissals WHERE user_id=? AND announcement_id=?').bind(user.id, id).run();
        return json({ ok: true }, 200, origin);
      }
      const a = await env.DB.prepare('SELECT dismissible FROM announcements WHERE id=?').bind(id).first<Row>();
      if (!a) return err('Announcement not found', 404, origin);
      if (!Number(a.dismissible)) return err('This announcement can’t be dismissed', 400, origin);
      await env.DB.prepare('INSERT OR IGNORE INTO announcement_dismissals (user_id, announcement_id, at) VALUES (?,?,?)').bind(user.id, id, Date.now()).run();
      return json({ ok: true }, 200, origin);
    }

    // GET /api/fx?base=SGD: today's rates for home-currency estimates.
    // { base, date, fetchedAt, rates: { MYR: 3.296, ... } } where rates[X] is
    // units of X per 1 base. Signed-in only (no open proxy).
    if (path === '/api/fx' && req.method === 'GET') {
      const user = await authUser(req, env); if (!user) return err('Unauthorized', 401, origin);
      const base = String(url.searchParams.get('base') || '');
      if (!(CURRENCIES as readonly string[]).includes(base)) return err('Unknown currency', 400, origin);
      const row = await fxRates(env, base);
      if (!row) return err('Rates unavailable right now', 503, origin);
      return json({ base, date: row.rate_date, fetchedAt: Number(row.fetched_at), rates: JSON.parse(row.rates) }, 200, origin);
    }

    // PATCH /api/me { name?, theme?, mode? }: edit name, or save appearance
    // (Haven-style: theme + System/Light/Dark, applied on all devices).
    if (path === '/api/me' && req.method === 'PATCH') {
      const user = await authUser(req, env); if (!user) return err('Unauthorized', 401, origin);
      const THEMES = ['market', 'tomato', 'night'], MODES = ['system', 'light', 'dark'];
      if (body.theme !== undefined && !THEMES.includes(body.theme)) return err('Unknown theme', 400, origin);
      if (body.mode !== undefined && !MODES.includes(body.mode)) return err('Unknown mode', 400, origin);
      if (body.homeCurrency !== undefined && body.homeCurrency !== 'none' && !(CURRENCIES as readonly string[]).includes(body.homeCurrency)) return err('Unknown currency', 400, origin);
      if (body.name !== undefined && !String(body.name).trim()) return err('Name is required', 400, origin);
      if (body.name === undefined && body.theme === undefined && body.mode === undefined && body.homeCurrency === undefined) return err('Name is required', 400, origin);
      await env.DB.prepare('UPDATE users SET name = COALESCE(?, name), theme = COALESCE(?, theme), mode = COALESCE(?, mode), home_currency = COALESCE(?, home_currency) WHERE id=?')
        .bind(body.name ?? null, body.theme ?? null, body.mode ?? null, body.homeCurrency ?? null, user.id).run();
      const next: Row = { ...user };
      if (body.name !== undefined) next.name = body.name;
      if (body.theme !== undefined) next.theme = body.theme;
      if (body.mode !== undefined) next.mode = body.mode;
      if (body.homeCurrency !== undefined) next.home_currency = body.homeCurrency;
      return json({ user: next }, 200, origin);
    }

    // ---- Change password (authenticated) ----
    // POST /api/me/password { currentPassword, newPassword }
    // CHANGE (user has a password): verifies the current password
    // (PBKDF2, same as login), then stores a new salt + hash (min 6
    // chars, must differ from the current password). SET (Google-only
    // user, no password yet): no current password to verify — just
    // sets the new one, so a Google-only account can add email/
    // password sign-in later. Either way, deletes ALL sessions for
    // the user — the change logs them out everywhere, including the
    // current session, same as the reset flow, so a lost/stolen
    // session cannot keep working after the change. The frontend
    // clears the token and shows Auth.
    if (path === '/api/me/password' && req.method === 'POST') {
      const user = await authUser(req, env); if (!user) return err('Unauthorized', 401, origin);
      const { currentPassword, newPassword } = body;
      if (!newPassword) return err('A new password is required', 400, origin);
      if (String(newPassword).length < 6) return err('New password must be at least 6 characters', 400, origin);
      const u = await env.DB.prepare('SELECT password_salt, password_hash FROM users WHERE id=?').bind(user.id).first<Row>();
      if (!u) return err('Current password is incorrect', 401, origin);
      if (u.password_hash && u.password_salt) {
        if (!currentPassword) return err('Current and new password are required', 400, origin);
        if (String(newPassword) === String(currentPassword)) return err('New password must be different from the current password', 400, origin);
        if ((await hashPassword(String(currentPassword), u.password_salt)) !== u.password_hash) return err('Current password is incorrect', 401, origin);
      }
      const salt = newSalt(); const hash = await hashPassword(String(newPassword), salt);
      await env.DB.batch([
        env.DB.prepare('UPDATE users SET password_salt=?, password_hash=? WHERE id=?').bind(salt, hash, user.id),
        env.DB.prepare('DELETE FROM sessions WHERE user_id=?').bind(user.id),
      ]);
      return json({ ok: true }, 200, origin);
    }

    // ---- Link a Google account (authenticated) ----
    // POST /api/me/google/link { code }
    // A signed-in user links their Google account to their existing
    // account, so they can sign in with Google next time. This is the
    // safe path when the Google email differs from the Duesy
    // email (the automatic email-match in /api/auth/google would
    // otherwise create a second account). Exchanges the code, reads
    // the Google ID, and sets google_sub on the CURRENT user (from
    // the session token). Rejects if this Google account is already
    // linked to a DIFFERENT user. The name is NOT changed — Google
    // only proves identity. Returns the updated user.
    if (path === '/api/me/google/link' && req.method === 'POST') {
      const user = await authUser(req, env); if (!user) return err('Unauthorized', 401, origin);
      const { code } = body;
      if (!code) return err('Google sign-in failed, try again', 400, origin);
      let g: { sub: string; email: string; email_verified: boolean; name: string };
      try { g = await googleUserFromCode(env, String(code)); }
      catch (e: any) { return err(e?.message || 'Google sign-in failed, try again', 400, origin); }
      if (!g.email_verified) return err('Google could not verify this email address', 400, origin);
      const other = await env.DB.prepare('SELECT id FROM users WHERE google_sub=?').bind(g.sub).first<Row>();
      if (other && String(other.id) !== String(user.id)) return err('This Google account is already linked to another account', 400, origin);
      await env.DB.prepare('UPDATE users SET google_sub=? WHERE id=?').bind(g.sub, user.id).run();
      return json({ user: { ...user, has_google: true } }, 200, origin);
    }

    // ---- Push subscriptions (authenticated) ----
    // POST /api/me/push-subscription { endpoint, keys: { p256dh, auth } }
    // Saves one device's Web Push subscription for the signed-in user.
    // A user may have several rows (phone + desktop); the endpoint is
    // unique per device. Upsert by endpoint so re-subscribing the same
    // device replaces its keys instead of duplicating the row.
    // DELETE /api/me/push-subscription { endpoint }
    // Removes one device's subscription (turning notifications off).
    // Scoped to the signed-in user, so a user can only delete their own.
    // Presence of a row IS the opt-in — no separate enabled flag.
    if (path === '/api/me/push-subscription' && req.method === 'POST') {
      const user = await authUser(req, env); if (!user) return err('Unauthorized', 401, origin);
      const endpoint = String(body.endpoint || '');
      const p256dh = String(body.keys?.p256dh || '');
      const auth = String(body.keys?.auth || '');
      if (!endpoint.startsWith('https://') || !p256dh || !auth) return err('A valid push subscription is required', 400, origin);
      await env.DB.prepare('INSERT INTO push_subscriptions (id, user_id, endpoint, p256dh, auth, created_at) VALUES (?,?,?,?,?,?) ON CONFLICT(endpoint) DO UPDATE SET user_id=excluded.user_id, p256dh=excluded.p256dh, auth=excluded.auth, created_at=excluded.created_at').bind(uid(), user.id, endpoint, p256dh, auth, nowIso()).run();
      return json({ ok: true }, 200, origin);
    }
    // GET /api/me/spending: your SHARE of every expense in every group
    // you're in (archived ones included — it's still money you spent),
    // for the My spending screen and the Home card. Compact rows; the app
    // groups them by month and converts to your home currency. Each group
    // carries `included` (migration 0017): whether it counts in YOUR My
    // spending. Excluded groups' shares are still returned, so the screen
    // can show what's left out.
    if (path === '/api/me/spending' && req.method === 'GET') {
      const user = await authUser(req, env); if (!user) return err('Unauthorized', 401, origin);
      return json(await spendingFor(env, user.id), 200, origin);
    }
    // PUT /api/me/spending/groups/:id  { include: boolean } — count this
    // group in your My spending or not. Your own view only.
    const spendInc = path.match(/^\/api\/me\/spending\/groups\/([^/]+)$/);
    if (spendInc && req.method === 'PUT') {
      const user = await authUser(req, env); if (!user) return err('Unauthorized', 401, origin);
      if (typeof body.include !== 'boolean') return err('include must be true or false', 400, origin);
      const r = await env.DB.prepare('UPDATE group_members SET include_in_spending=? WHERE group_id=? AND user_id=?').bind(body.include ? 1 : 0, spendInc[1], user.id).run();
      if (!r.meta || !r.meta.changes) return err('Not a group member', 404, origin);
      return json(await spendingFor(env, user.id), 200, origin);
    }
    if (path === '/api/me/push-subscription' && req.method === 'DELETE') {
      const user = await authUser(req, env); if (!user) return err('Unauthorized', 401, origin);
      const endpoint = String(body.endpoint || '');
      if (!endpoint) return err('An endpoint is required', 400, origin);
      await env.DB.prepare('DELETE FROM push_subscriptions WHERE endpoint=? AND user_id=?').bind(endpoint, user.id).run();
      return json({ ok: true }, 200, origin);
    }

    // ---- Feedback (auth-only) ----
    // POST /api/me/feedback { type, message, groupId?, buildId? }
    // One row per submission. The type must be bug / idea / question;
    // the message is trimmed and must be 1..2000 chars — the server is
    // the real guard here (the disabled Send button is UX only, a
    // direct API call must not be able to store an empty row). groupId,
    // when given, must be a group the user is a member of; NULL means
    // general feedback about no group. buildId is whatever the frontend
    // read from version.json (null when it could not fetch it) and is
    // stored as-is for the admin detail view. Rate limit: 10/hour per
    // user, D1-backed, fails open like the others.
    if (path === '/api/me/feedback' && req.method === 'POST') {
      const user = await authUser(req, env); if (!user) return err('Unauthorized', 401, origin);
      const type = String(body.type || '');
      if (type !== 'bug' && type !== 'idea' && type !== 'question') return err('Type must be bug, idea or question', 400, origin);
      const message = String(body.message || '').trim();
      if (!message) return err('A message is required', 400, origin);
      if (message.length > 2000) return err('Message must be 2000 characters or fewer', 400, origin);
      const rawGroupId = body.groupId == null ? '' : String(body.groupId);
      let groupId: string | null = null;
      if (rawGroupId) {
        const member = await myMember(env, rawGroupId, user.id);
        if (!member) return err('You are not a member of that group', 400, origin);
        groupId = rawGroupId;
      }
      const buildId = body.buildId == null || String(body.buildId) === '' ? null : String(body.buildId).slice(0, 64);
      {
        const now = Date.now();
        await ratePrune(env, now);
        if (await rateCount(env, 'feedback', user.id, FEEDBACK_WINDOW_MS, now) >= FEEDBACK_LIMIT_PER_HOUR) return err('Too many feedback submissions, try again later', 429, origin);
        await rateRecord(env, 'feedback', user.id, now);
      }
      const id = uid();
      await env.DB.prepare('INSERT INTO feedback (id, user_id, type, message, group_id, build_id, status, created_at) VALUES (?,?,?,?,?,?,?,?)').bind(id, user.id, type, message, groupId, buildId, 'open', nowIso()).run();
      return json({ id }, 200, origin);
    }

    // ---- Your messages (feedback threads, Haven-style) ----
    // GET /api/me/feedback: your feedback, most recent activity first,
    // labelled Sent / Replied / Done, with an unread flag for new replies.
    // GET /api/me/feedback/:id: the thread; opening it clears unread.
    // POST /api/me/feedback/:id/messages { text }: reply to the team; the
    // item goes back to open. Shares the feedback rate limit.
    if (path === '/api/me/feedback' && req.method === 'GET') {
      const user = await authUser(req, env); if (!user) return err('Unauthorized', 401, origin);
      const rows = await env.DB.prepare("SELECT f.id, f.type, f.message, f.status, f.created_at, COALESCE(f.updated_at, f.created_at) AS updated_at, f.user_unread, EXISTS (SELECT 1 FROM feedback_messages m WHERE m.feedback_id = f.id AND m.author = 'admin') AS has_admin FROM feedback f WHERE f.user_id=? ORDER BY COALESCE(f.updated_at, f.created_at) DESC LIMIT 50").bind(user.id).all<Row>();
      return json({ items: (rows.results || []).map((r: Row) => ({ id: r.id, type: r.type, message: r.message, status: r.status, createdAt: r.created_at, updatedAt: r.updated_at, unread: !!r.user_unread, label: feedbackLabel(r.status, !!r.has_admin) })) }, 200, origin);
    }
    const mf = path.match(/^\/api\/me\/feedback\/([^/]+)(\/messages)?$/);
    if (mf) {
      const user = await authUser(req, env); if (!user) return err('Unauthorized', 401, origin);
      const fid = decodeURIComponent(mf[1]);
      const f = await env.DB.prepare('SELECT * FROM feedback WHERE id=? AND user_id=?').bind(fid, user.id).first<Row>();
      if (!f) return err('Feedback not found', 404, origin);
      if (!mf[2] && req.method === 'GET') {
        const messages = await feedbackThread(env, f);
        if (f.user_unread) await env.DB.prepare('UPDATE feedback SET user_unread=0 WHERE id=?').bind(fid).run();
        return json({ id: f.id, type: f.type, status: f.status, createdAt: f.created_at, label: feedbackLabel(f.status, messages.some((m: any) => m.author === 'admin')), messages }, 200, origin);
      }
      if (mf[2] && req.method === 'POST') {
        const text = String(body.text || '').trim();
        if (!text) return err('A message is required', 400, origin);
        if (text.length > 2000) return err('Message must be 2000 characters or fewer', 400, origin);
        const now = Date.now();
        await ratePrune(env, now);
        if (await rateCount(env, 'feedback', user.id, FEEDBACK_WINDOW_MS, now) >= FEEDBACK_LIMIT_PER_HOUR) return err('Too many messages, try again later', 429, origin);
        await rateRecord(env, 'feedback', user.id, now);
        const at = nowIso();
        await env.DB.batch([
          env.DB.prepare("INSERT INTO feedback_messages (id, feedback_id, author, text, created_at) VALUES (?, ?, 'user', ?, ?)").bind(uid(), fid, text, at),
          env.DB.prepare("UPDATE feedback SET status='open', updated_at=? WHERE id=?").bind(at, fid),
        ]);
        return json({ ok: true }, 200, origin);
      }
      return err('Not found', 404, origin);
    }

    // ---- Password reset (public, token is the auth) ----
    // POST /api/auth/reset-password { token, newPassword }
    // Generic error for every failure (unknown / expired / already-used
    // token all look identical) so the endpoint cannot be used to probe
    // whether a token exists. On success: new salt + PBKDF2 hash, all
    // reset tokens for the user deleted (single-use), and all sessions
    // for the user deleted (the reset logs them out everywhere, so a
    // lost/stolen session cannot keep working after the reset).
    if (path === '/api/auth/reset-password' && req.method === 'POST') {
      const { token, newPassword } = body;
      if (!token || !newPassword || String(newPassword).length < 6) return err('This reset link is invalid or expired', 400, origin);
      const tokenHash = await hashToken(String(token));
      const row = await env.DB.prepare('SELECT * FROM password_resets WHERE token_hash=?').bind(tokenHash).first<Row>();
      if (!row || Date.parse(String(row.expires_at)) <= Date.now()) return err('This reset link is invalid or expired', 400, origin);
      const salt = newSalt(); const hash = await hashPassword(String(newPassword), salt);
      await env.DB.batch([
        env.DB.prepare('UPDATE users SET password_salt=?, password_hash=? WHERE id=?').bind(salt, hash, row.user_id),
        env.DB.prepare('DELETE FROM password_resets WHERE user_id=?').bind(row.user_id),
        env.DB.prepare('DELETE FROM sessions WHERE user_id=?').bind(row.user_id),
      ]);
      return json({ ok: true }, 200, origin);
    }

    // ---- Group invite links (public resolve + join) ----
    // An invite link is a bearer token for JOINING a group (not account
    // access). The token is stored in PLAINTEXT in group_invites (see
    // migration 0007) so any member can view and copy the current link
    // at any time — a hash would make the link unrecoverable. It is 32
    // random bytes (newResetToken), unguessable, and revocable.
    const inv = path.match(/^\/api\/invites\/([^/]+)(?:\/(.*))?$/);
    if (inv) {
      const token = decodeURIComponent(inv[1]); const sub = inv[2] || '';
      const invite = await env.DB.prepare('SELECT * FROM group_invites WHERE token=?').bind(token).first<Row>();
      if (!invite) return err('This invite link is invalid or has been revoked', 404, origin);
      const g = await env.DB.prepare('SELECT * FROM groups WHERE id=?').bind(invite.group_id).first<Row>();
      if (!g || g.is_archived) return err('This invite link is invalid or has been revoked', 404, origin);
      if (sub === '' && req.method === 'GET') {
        // Resolve the inviter's name: the member name if they are still
        // in the group, else their account name, else a generic label.
        let inviterName = 'Someone';
        if (invite.created_by_member_id) {
          const m = await env.DB.prepare('SELECT u.name FROM group_members gm JOIN users u ON u.id = gm.user_id WHERE gm.id=?').bind(invite.created_by_member_id).first<Row>();
          if (m) inviterName = String(m.name);
        }
        if (inviterName === 'Someone' && invite.created_by_user_id) {
          const u = await env.DB.prepare('SELECT name FROM users WHERE id=?').bind(invite.created_by_user_id).first<Row>();
          if (u) inviterName = String(u.name);
        }
        // ALREADY A MEMBER, Nov 2026: if the caller is logged in and
        // already a member, say so — the frontend opens the group instead
        // of showing the generic join screen (a link should land a member
        // in the group, not ask them to join it again).
        let alreadyMember = false;
        const au = await authUser(req, env);
        if (au) {
          const ex = await env.DB.prepare('SELECT id FROM group_members WHERE group_id=? AND user_id=?').bind(g.id, au.id).first<Row>();
          alreadyMember = !!ex;
        }
        return json({ groupId: g.id, groupName: g.name, inviterName, alreadyMember }, 200, origin);
      }
      if (sub === 'join' && req.method === 'POST') {
        const user = await authUser(req, env); if (!user) return err('Unauthorized', 401, origin);
        // Already a member? Join is a no-op — return the group detail
        // so the frontend can open the group.
        const existing = await env.DB.prepare('SELECT * FROM group_members WHERE group_id=? AND user_id=?').bind(g.id, user.id).first<Row>();
        if (existing) return json({ ok: true, alreadyMember: true, group: await groupDetail(env, g, user.id) }, 200, origin);
        // No placeholder claim any more: if this email matched a
        // placeholder, register activated THAT user row, so the caller IS
        // that user and alreadyMember (checked above) is true. Join just
        // inserts the membership; the UNIQUE(group_id, user_id) backstop
        // handles a double-tap race: if the INSERT fails, re-check — a
        // member row now exists.
        try {
          await env.DB.prepare('INSERT INTO group_members (id,group_id,user_id,created_at) VALUES (?,?,?,?)').bind(uid(), g.id, user.id, nowIso()).run();
        } catch {
          const again = await env.DB.prepare('SELECT * FROM group_members WHERE group_id=? AND user_id=?').bind(g.id, user.id).first<Row>();
          if (!again) throw new Error('Could not join this group');
        }
        return json({ ok: true, group: await groupDetail(env, g, user.id) }, 200, origin);
      }
      return err('Not found', 404, origin);
    }

    // ---- Admin (separate user, separate page) ----
    if (path === '/api/admin/login' && req.method === 'POST') {
      const { email, password } = body;
      const u = await env.DB.prepare('SELECT * FROM users WHERE email=?').bind(String(email || '').toLowerCase()).first<Row>();
      // Generic error for all failures: wrong email, wrong password, or
      // a real user who is not admin must be indistinguishable.
      if (!u) return err('Invalid admin credentials', 401, origin);
      if (!u.password_hash || !u.password_salt) return err('Invalid admin credentials', 401, origin);
      if ((await hashPassword(String(password || ''), u.password_salt)) !== u.password_hash) return err('Invalid admin credentials', 401, origin);
      if (!Number(u.is_admin || 0)) return err('Invalid admin credentials', 401, origin);
      const token = uid();
      await env.DB.prepare('INSERT INTO sessions (token,user_id,created_at) VALUES (?,?,?)').bind(token, u.id, nowIso()).run();
      return json({ user: { id: u.id, name: u.name, email: u.email }, token }, 200, origin);
    }
    // ADMIN SESSION RESTORE, Nov 2026: the admin token persists in
    // localStorage but adminUser was only ever set by a fresh login, so
    // a reload always dropped the admin back to the login form (the
    // stored token was never used to restore the session). The frontend
    // now calls this on load when a token exists: it validates the
    // token (authAdmin) and returns the admin user, so a reload keeps
    // the admin signed in. A dead token gets a 403 and the frontend
    // clears it, same as before.
    if (path === '/api/admin/me' && req.method === 'GET') {
      const admin = await authAdmin(req, env); if (!admin) return err('Admin access required', 403, origin);
      return json({ user: { id: admin.id, name: admin.name, email: admin.email } }, 200, origin);
    }
    if (path === '/api/admin/users' && req.method === 'GET') {
      const admin = await authAdmin(req, env); if (!admin) return err('Admin access required', 403, origin);
      const users = await env.DB.prepare('SELECT id, name, email, is_admin, created_at, LENGTH(COALESCE(password_hash,\'\')) > 0 AS has_password, google_sub IS NOT NULL AS google_linked FROM users WHERE LENGTH(password_hash) > 0 OR google_sub IS NOT NULL ORDER BY created_at DESC').bind().all<Row>();
      return json({ users: (users.results || []).map((u: any) => ({ id: u.id, name: u.name, email: u.email, isAdmin: !!u.is_admin, createdAt: u.created_at, hasPassword: !!u.has_password, googleLinked: !!u.google_linked })) }, 200, origin);
    }
    const ar = path.match(/^\/api\/admin\/users\/([^/]+)\/reset$/);
    if (ar && req.method === 'POST') {
      const admin = await authAdmin(req, env); if (!admin) return err('Admin access required', 403, origin);
      const targetId = decodeURIComponent(ar[1]);
      const target = await env.DB.prepare('SELECT id, name, email, password_hash FROM users WHERE id=?').bind(targetId).first<Row>();
      if (!target) return err('User not found', 404, origin);
      if (!target.password_hash) return err('This user signs in with Google and has no password to reset', 400, origin);
      // Invalidate any previous links for this user, then issue one new
      // link. The plain token is returned ONCE, here, for the admin to
      // copy and send himself — it is never stored, and never returned
      // again. The frontend builds the full link from its own origin.
      const token = newResetToken();
      const tokenHash = await hashToken(token);
      const expiresAt = new Date(Date.now() + RESET_TTL_MS).toISOString();
      await env.DB.batch([
        env.DB.prepare('DELETE FROM password_resets WHERE user_id=?').bind(targetId),
        env.DB.prepare('INSERT INTO password_resets (id,user_id,token_hash,expires_at,created_at,created_by_admin_id) VALUES (?,?,?,?,?,?)').bind(uid(), targetId, tokenHash, expiresAt, nowIso(), admin.id),
      ]);
      return json({ user: { id: target.id, name: target.name, email: target.email }, token, expiresAt }, 200, origin);
    }

    // ---- Admin: Groups module ----
    // The admin sees and manages EVERY group (not just their own), for
    // cleanup and stuck-member fixes. All endpoints require the admin
    // token (authAdmin). Delete follows the Option A rule: it never
    // destroys money history (hard-delete if clean, archive if the
    // group has expenses/payments). Remove reuses the member-facing
    // money guards (the admin does not bypass those) but overrides the
    // 'only the creator can remove account members' role check; the
    // creator still cannot be removed, and the admin cannot remove
    // their own membership here (that goes through Leave).
    if (path === '/api/admin/groups' && req.method === 'GET') {
      const admin = await authAdmin(req, env); if (!admin) return err('Admin access required', 403, origin);
      const [groupsRes, memRes, expRes, payRes] = await Promise.all([
        env.DB.prepare('SELECT g.*, u.name AS creator_name FROM groups g LEFT JOIN users u ON u.id = g.created_by_user_id ORDER BY g.created_at DESC').bind().all<Row>(),
        env.DB.prepare('SELECT group_id, COUNT(*) AS c FROM group_members GROUP BY group_id').bind().all<Row>(),
        env.DB.prepare('SELECT group_id, COUNT(*) AS c FROM expenses GROUP BY group_id').bind().all<Row>(),
        env.DB.prepare('SELECT group_id, COUNT(*) AS c FROM payments GROUP BY group_id').bind().all<Row>(),
      ]);
      const countMap = (rows: Row[]) => { const m: Record<string, number> = {}; for (const r of rows) m[String(r.group_id)] = Number(r.c || 0); return m; };
      const memCount = countMap(memRes.results || []); const expCount = countMap(expRes.results || []); const payCount = countMap(payRes.results || []);
      const groups = (groupsRes.results || []).map((g: any) => ({ id: g.id, name: g.name, defaultCurrency: g.default_currency, isArchived: !!g.is_archived, createdAt: g.created_at, createdByUserId: g.created_by_user_id, creatorName: g.creator_name || 'Someone', memberCount: memCount[g.id] || 0, expenseCount: expCount[g.id] || 0, paymentCount: payCount[g.id] || 0 }));
      return json({ groups }, 200, origin);
    }
    const ag = path.match(/^\/api\/admin\/groups\/([^/]+)(?:\/(.*))?$/);
    if (ag) {
      const admin = await authAdmin(req, env); if (!admin) return err('Admin access required', 403, origin);
      const groupId = decodeURIComponent(ag[1]); const sub = ag[2] || '';
      const g = await env.DB.prepare('SELECT * FROM groups WHERE id=?').bind(groupId).first<Row>();
      if (!g) return err('Group not found', 404, origin);
      if (sub === '' && req.method === 'GET') {
        const detail = await adminGroupDetail(env, groupId, admin.id);
        if (!detail) return err('Group not found', 404, origin);
        return json(detail, 200, origin);
      }
      if (sub === 'archive' && req.method === 'POST') {
        await env.DB.prepare('UPDATE groups SET is_archived=1 WHERE id=?').bind(groupId).run();
        return json(await adminGroupDetail(env, groupId, admin.id), 200, origin);
      }
      if (sub === 'restore' && req.method === 'POST') {
        await env.DB.prepare('UPDATE groups SET is_archived=0 WHERE id=?').bind(groupId).run();
        return json(await adminGroupDetail(env, groupId, admin.id), 200, origin);
      }
      if (sub === '' && req.method === 'DELETE') {
        const exps = await env.DB.prepare('SELECT COUNT(*) AS c FROM expenses WHERE group_id=?').bind(groupId).first<Row>();
        const pays = await env.DB.prepare('SELECT COUNT(*) AS c FROM payments WHERE group_id=?').bind(groupId).first<Row>();
        if (Number(exps?.c || 0) === 0 && Number(pays?.c || 0) === 0) {
          await env.DB.prepare('DELETE FROM groups WHERE id=?').bind(groupId).run();
          return json({ deleted: true }, 200, origin);
        }
        await env.DB.prepare('UPDATE groups SET is_archived=1 WHERE id=?').bind(groupId).run();
        return json({ archived: true }, 200, origin);
      }
      if (sub === 'invite/revoke' && req.method === 'POST') {
        // Revoke + regenerate, same as the member flow: the old link
        // stops working at once and a fresh link is returned. The admin
        // is not a member, so created_by_member_id is NULL (nullable).
        const token = newResetToken();
        await env.DB.batch([
          env.DB.prepare('DELETE FROM group_invites WHERE group_id=?').bind(groupId),
          env.DB.prepare('INSERT INTO group_invites (id,group_id,token,created_by_user_id,created_by_member_id,created_at) VALUES (?,?,?,?,?,?)').bind(uid(), groupId, token, admin.id, null, nowIso()),
        ]);
        return json({ token }, 200, origin);
      }
      const arm = sub.match(/^members\/([^/]+)$/);
      if (arm && req.method === 'DELETE') {
        const targetId = decodeURIComponent(arm[1]);
        const target = await env.DB.prepare('SELECT gm.*, u.password_hash FROM group_members gm JOIN users u ON u.id = gm.user_id WHERE gm.id=? AND gm.group_id=?').bind(targetId, groupId).first<Row>();
        if (!target) return err('Member not found', 404, origin);
        if (target.user_id === admin.id) return err('Use Leave group in Settings to remove yourself from a group', 400, origin);
        if (g.created_by_user_id && target.user_id === g.created_by_user_id) return err('The group creator cannot be removed', 403, origin);
        if (await hasAnyExpense(env, groupId, targetId)) return err('Member has expenses and cannot be removed', 403, origin);
        const payCount = await env.DB.prepare('SELECT COUNT(*) AS c FROM payments WHERE group_id=? AND (from_member_id=? OR to_member_id=?)').bind(groupId, targetId, targetId).first<Row>();
        if (Number(payCount?.c || 0) > 0) return err('Member has payments and cannot be removed', 403, origin);
        const summary = await groupSummary(env, groupId, admin.id);
        const bal = summary.balances.find((b: any) => b.memberId === targetId);
        if (bal && bal.balance !== 0) return err('Member must have a zero balance to be removed', 403, origin);
        await env.DB.prepare('DELETE FROM group_members WHERE id=?').bind(targetId).run();
        return json(await adminGroupDetail(env, groupId, admin.id), 200, origin);
      }
      return err('Not found', 404, origin);
    }

    // ---- Admin: Feedback module ----
    // GET /api/admin/feedback — every submission, newest first, with
    // the sender's name + join date and the group name resolved (the
    // admin detail view needs both without a second round-trip).
    // PATCH /api/admin/feedback/:id { status } — triage only; status
    // is open or done, nothing else is editable. A missing row 404s.
    // No in-app replies in v1, no push alert to the admin on new
    // feedback — the admin checks the tab.
    async function feedbackRow(env: Env, id: string): Promise<Row | null> {
      return env.DB.prepare('SELECT f.*, u.name AS sender_name, u.created_at AS sender_created_at, g.name AS group_name FROM feedback f JOIN users u ON u.id = f.user_id LEFT JOIN groups g ON g.id = f.group_id WHERE f.id=?').bind(id).first<Row>();
    }
    function mapFeedbackRow(r: Row): any {
      return { id: r.id, type: r.type, message: r.message, status: r.status, buildId: r.build_id || null, createdAt: r.created_at, groupId: r.group_id || null, groupName: r.group_name || null, senderId: r.user_id, senderName: r.sender_name, senderCreatedAt: r.sender_created_at, replied: !!r.has_admin, replyCount: Number(r.reply_count || 0), updatedAt: r.updated_at || r.created_at };
    }
    if (path === '/api/admin/feedback' && req.method === 'GET') {
      const admin = await authAdmin(req, env); if (!admin) return err('Admin access required', 403, origin);
      const rows = await env.DB.prepare("SELECT f.*, u.name AS sender_name, u.created_at AS sender_created_at, g.name AS group_name, (SELECT COUNT(*) FROM feedback_messages m WHERE m.feedback_id = f.id) AS reply_count, EXISTS (SELECT 1 FROM feedback_messages m WHERE m.feedback_id = f.id AND m.author = 'admin') AS has_admin FROM feedback f JOIN users u ON u.id = f.user_id LEFT JOIN groups g ON g.id = f.group_id ORDER BY COALESCE(f.updated_at, f.created_at) DESC").bind().all<Row>();
      return json({ feedback: (rows.results || []).map(mapFeedbackRow) }, 200, origin);
    }
    // GET /api/admin/feedback/:id: the item plus its thread.
    // POST /api/admin/feedback/:id/reply { text }: reply in the app (Haven-
    // style). Marks it unread for the sender and pushes them a notification;
    // the status is left alone so you can Mark done separately.
    const afr = path.match(/^\/api\/admin\/feedback\/([^/]+)(\/reply)?$/);
    if (afr && (req.method === 'GET' || (afr[2] && req.method === 'POST'))) {
      const admin = await authAdmin(req, env); if (!admin) return err('Admin access required', 403, origin);
      const id = decodeURIComponent(afr[1]);
      const row = await feedbackRow(env, id);
      if (!row) return err('Feedback not found', 404, origin);
      if (afr[2]) {
        const text = String(body.text || '').trim();
        if (!text) return err('A reply is required', 400, origin);
        if (text.length > 2000) return err('Reply must be 2000 characters or fewer', 400, origin);
        const at = nowIso();
        await env.DB.batch([
          env.DB.prepare("INSERT INTO feedback_messages (id, feedback_id, author, text, created_at) VALUES (?, ?, 'admin', ?, ?)").bind(uid(), id, text, at),
          env.DB.prepare('UPDATE feedback SET user_unread=1, updated_at=? WHERE id=?').bind(at, id),
        ]);
        ctx.waitUntil(notifyUsers(env, [row.user_id], { title: "Duesy team replied", body: text.length > 120 ? text.slice(0, 117) + '…' : text, url: '/?messages=1', tag: `feedback-${id}` }));
      }
      const fresh = await feedbackRow(env, id) as Row;
      const messages = await feedbackThread(env, fresh);
      return json({ ...mapFeedbackRow(fresh), replied: messages.some((m: any) => m.author === 'admin'), replyCount: messages.length - 1, messages }, 200, origin);
    }
    const af = path.match(/^\/api\/admin\/feedback\/([^/]+)$/);
    if (af && req.method === 'PATCH') {
      const admin = await authAdmin(req, env); if (!admin) return err('Admin access required', 403, origin);
      const id = decodeURIComponent(af[1]);
      const status = String(body.status || '');
      if (status !== 'open' && status !== 'done') return err('Status must be open or done', 400, origin);
      const row = await feedbackRow(env, id);
      if (!row) return err('Feedback not found', 404, origin);
      await env.DB.prepare('UPDATE feedback SET status=? WHERE id=?').bind(status, id).run();
      const updated = await feedbackRow(env, id);
      return json(mapFeedbackRow(updated as Row), 200, origin);
    }

    // ---- Admin: Announcements (Haven-style banner) ----
    // GET lists current and upcoming; POST { text, startsAt, endsAt } (epoch
    // ms, text up to 280 chars) schedules one; DELETE removes it early.
    if (path === '/api/admin/announcements' && req.method === 'GET') {
      const admin = await authAdmin(req, env); if (!admin) return err('Admin access required', 403, origin);
      const rows = await env.DB.prepare('SELECT a.id, a.kind, a.title, a.text, a.dismissible, a.starts_at, a.ends_at, (SELECT COUNT(*) FROM announcement_dismissals d WHERE d.announcement_id = a.id) AS dismissed FROM announcements a ORDER BY a.starts_at DESC LIMIT 50').all<Row>();
      return json({ announcements: (rows.results || []).map(annOut) }, 200, origin);
    }
    if (path === '/api/admin/announcements' && req.method === 'POST') {
      const admin = await authAdmin(req, env); if (!admin) return err('Admin access required', 403, origin);
      const r = annInput(body); if (!r.ok) return err(r.error, 400, origin);
      const id = uid();
      await env.DB.prepare('INSERT INTO announcements (kind, title, text, dismissible, starts_at, ends_at, id) VALUES (?,?,?,?,?,?,?)').bind(...r.v, id).run();
      return json({ id }, 200, origin);
    }
    const aa = path.match(/^\/api\/admin\/announcements\/([^/]+)$/);
    if (aa && req.method === 'PUT') {
      const admin = await authAdmin(req, env); if (!admin) return err('Admin access required', 403, origin);
      const id = decodeURIComponent(aa[1]);
      const r = annInput(body); if (!r.ok) return err(r.error, 400, origin);
      await env.DB.batch([
        env.DB.prepare('UPDATE announcements SET kind=?, title=?, text=?, dismissible=?, starts_at=?, ends_at=? WHERE id=?').bind(...r.v, id),
        ...(body.showAgain ? [env.DB.prepare('DELETE FROM announcement_dismissals WHERE announcement_id=?').bind(id)] : []),
      ]);
      return json({ ok: true }, 200, origin);
    }
    if (aa && req.method === 'DELETE') {
      const admin = await authAdmin(req, env); if (!admin) return err('Admin access required', 403, origin);
      const id = decodeURIComponent(aa[1]);
      await env.DB.batch([
        env.DB.prepare('DELETE FROM announcement_dismissals WHERE announcement_id=?').bind(id),
        env.DB.prepare('DELETE FROM announcements WHERE id=?').bind(id),
      ]);
      return json({ ok: true }, 200, origin);
    }

    // ---- Groups list / create ----
    if (path === '/api/groups' && req.method === 'GET') {
      const user = await authUser(req, env); if (!user) return err('Unauthorized', 401, origin);
      // ORDER, Jan 2027: most recently active first. Activity = the newest
      // expense or payment added in the group, or when you joined it if
      // nothing's been added since (so a brand-new group starts at the top
      // and a quiet one sinks). This query had no ORDER BY, so groups came
      // back in whatever order SQLite returned the membership rows —
      // oldest first in practice, but not guaranteed. Promise.all below
      // keeps this order. Timestamps are all nowIso() strings, so they
      // compare correctly as text; COALESCE because SQLite's scalar MAX()
      // is NULL if any argument is.
      const memberships = await env.DB.prepare(`SELECT gm.group_id FROM group_members gm WHERE gm.user_id=?
        ORDER BY MAX(
          COALESCE((SELECT MAX(e.created_at) FROM expenses e WHERE e.group_id = gm.group_id), ''),
          COALESCE((SELECT MAX(p.created_at) FROM payments p WHERE p.group_id = gm.group_id), ''),
          COALESCE(gm.created_at, '')
        ) DESC, gm.created_at DESC, gm.group_id`).bind(user.id).all<Row>();
      const active: any[] = []; const archived: any[] = []; const totals: Record<string, number> = {};
      // PERFORMANCE, Nov 2026: this loop used to await each group's
      // summary sequentially, so Home load cost was N x one-group cost.
      // Promise.all runs all groups in parallel; it preserves input
      // order, so active/archived order below is unchanged, and the
      // response shape is unchanged.
      const groupItems = await Promise.all((memberships.results || []).map(async (m) => {
        const g = await env.DB.prepare('SELECT * FROM groups WHERE id=?').bind(m.group_id).first<Row>();
        if (!g) return null;
        const detail = await groupSummary(env, g.id, user.id);
        // Additive fields only: balances (existing shape) is unchanged.
        // totals previously summed ALL members' balances, which nets to ~0 per
        // currency; it now sums only the requesting user's balances, so the
        // home hero ("owed to you" / "you owe") is meaningful.
        const myMember = (detail.members || []).find((mm: any) => mm.user_id === user.id) || null;
        const myBalances = myMember ? detail.balances.filter((b: any) => b.memberId === myMember.id) : [];
        const spentMap: Record<string, number> = {};
        for (const e of detail.expenses || []) spentMap[e.currency] = (spentMap[e.currency] || 0) + e.amount_minor;
        const item = {
          id: g.id, name: g.name, icon: g.icon || null, defaultCurrency: g.default_currency, isArchived: !!g.is_archived, createdByUserId: g.created_by_user_id || null, balances: detail.balances,
          memberCount: (detail.members || []).length, expenseCount: (detail.expenses || []).length,
          spent: Object.entries(spentMap).map(([currency, amount]) => ({ currency, amount })),
          myBalances: myBalances.map((b: any) => ({ currency: b.currency, balance: b.balance })),
        };
        return { item, isArchived: !!g.is_archived, myBalances };
      }));
      for (const entry of groupItems) {
        if (!entry) continue;
        if (entry.isArchived) archived.push(entry.item);
        else { active.push(entry.item); for (const b of entry.myBalances) totals[b.currency] = (totals[b.currency] || 0) + b.balance; }
      }
      return json({ active, archived, totals: Object.entries(totals).map(([currency, balance]) => ({ currency, balance })) }, 200, origin);
    }
    if (path === '/api/groups' && req.method === 'POST') {
      const user = await authUser(req, env); if (!user) return err('Unauthorized', 401, origin);
      const name = String(body.name || '').trim(); const currency = String(body.defaultCurrency || 'SGD');
      if (!name) return err('Group name is required', 400, origin);
      if (!(CURRENCIES as readonly string[]).includes(currency)) return err('Invalid currency', 400, origin);
      const gid = uid();
      // Batched + atomic: group + creator member in one transaction.
      // Previously, if the member INSERT failed, the group row stayed
      // behind as an orphan no one belonged to. Group creation is not
      // a money event, so the Log gets no entry for it.
      await env.DB.batch([
        env.DB.prepare('INSERT INTO groups (id,name,default_currency,is_archived,created_at,created_by_user_id) VALUES (?,?,?,?,?,?)').bind(gid, name, currency, 0, nowIso(), user.id),
        env.DB.prepare('INSERT INTO group_members (id,group_id,user_id,created_at) VALUES (?,?,?,?)').bind(uid(), gid, user.id, nowIso()),
      ]);
      return json({ id: gid, name, icon: null, defaultCurrency: currency, isArchived: false }, 201, origin);
    }

    // ---- Group-scoped routes ----
    const gm = path.match(/^\/api\/groups\/([^/]+)(?:\/(.*))?$/);
    if (gm) {
      const groupId = decodeURIComponent(gm[1]); const sub = gm[2] || '';
      // MEDIUM FIX, Nov 2026: the group lookup is independent of auth,
      // so run it concurrently with requireMember (auth + member lookup)
      // instead of sequentially before it. Error precedence is preserved
      // in code below (404 checked before the auth response), even
      // though the queries run in parallel.
      const [g, auth] = await Promise.all([
        env.DB.prepare('SELECT * FROM groups WHERE id=?').bind(groupId).first<Row>(),
        requireMember(req, env, groupId, origin),
      ]);
      if (!g) return err('Group not found', 404, origin);
      if (auth instanceof Response) return auth;
      const { user, member } = auth;
      // ARCHIVED READ-ONLY, Nov 2026: an archived group is view-only.
      // GET and POST /restore are allowed; every other write is 403.
      // This is the server enforcement — the frontend hiding buttons
      // is not the protection. Leave is also blocked: restore first,
      // then leave, so a restore-then-leave sequence is explicit.
      if (g.is_archived && req.method !== 'GET' && !(sub === 'restore' && req.method === 'POST')) {
        return err('This group is archived. Restore it to edit it again.', 403, origin);
      }

      if (sub === '' && req.method === 'GET') return json(await groupDetail(env, g, user.id), 200, origin);
      if (sub === 'activity' && req.method === 'GET') {
        // Cursor pagination, 50/page: before = created_at of the last
        // row shown, beforeId = its id (tie-break, since created_at
        // is ms-resolution and several rows can share it). Order must
        // match groupDetail: created_at DESC, id DESC, and the cursor
        // condition must match that order, otherwise a page boundary
        // can skip or repeat a row.
        const url = new URL(req.url);
        const before = url.searchParams.get('before'); const beforeId = url.searchParams.get('beforeId');
        if (!before || !beforeId) return err('before and beforeId are required', 400, origin);
        const rows = await env.DB.prepare(`SELECT * FROM activity_log WHERE group_id=? AND type IN (${MONEY_ACTIVITY_TYPES_SQL}) AND (created_at < ? OR (created_at = ? AND id < ?)) ORDER BY created_at DESC, id DESC LIMIT 51`).bind(groupId, before, before, beforeId).all<Row>();
        const list = rows.results || [];
        const members = await env.DB.prepare('SELECT gm.id, u.name FROM group_members gm JOIN users u ON u.id = gm.user_id WHERE gm.group_id=?').bind(groupId).all<Row>();
        return json({ activity: enrichActivity(members.results||[], list.slice(0, 50)), hasMore: list.length > 50 }, 200, origin);
      }
      if (sub === '' && req.method === 'PATCH') {
        const name = body.name !== undefined ? String(body.name).trim() : g.name;
        const currency = body.defaultCurrency !== undefined ? String(body.defaultCurrency) : g.default_currency;
        if (!name) return err('Group name is required', 400, origin);
        if (!(CURRENCIES as readonly string[]).includes(currency)) return err('Invalid currency', 400, origin);
        await env.DB.prepare('UPDATE groups SET name=?, default_currency=? WHERE id=?').bind(name, currency, groupId).run();
        return json(await groupDetail(env, { ...g, name, default_currency: currency }, user.id), 200, origin);
      }
      if (sub === 'archive' && req.method === 'POST') {
        await env.DB.prepare('UPDATE groups SET is_archived=1 WHERE id=?').bind(groupId).run();
        // Return full detail (not just {ok}) so the frontend can use it
        // directly instead of refetching — same pattern as every other
        // group write. Note the is_archived flag must be passed explicitly:
        // g is the pre-archive row, so groupDetail(g) would wrongly report
        // isArchived: false.
        return json(await groupDetail(env, { ...g, is_archived: 1 }, user.id), 200, origin);
      }
      if (sub === 'restore' && req.method === 'POST') {
        await env.DB.prepare('UPDATE groups SET is_archived=0 WHERE id=?').bind(groupId).run();
        return json(await groupDetail(env, { ...g, is_archived: 0 }, user.id), 200, origin);
      }
      // ---- Group invite link (any member) ----
      // One active link per group, multi-use, no expiry, revocable.
      // GET returns the current token (or null); POST creates (or
      // replaces) it; DELETE revokes it. The token is stored in
      // plaintext (see migration 0007) so any member can copy the
      // current link. The archived-group guard above already blocks
      // POST/DELETE on an archived group; GET is read-only.
      if (sub === 'invite' && req.method === 'GET') {
        const row = await env.DB.prepare('SELECT token FROM group_invites WHERE group_id=?').bind(groupId).first<Row>();
        return json({ token: row ? String(row.token) : null }, 200, origin);
      }
      if (sub === 'invite' && req.method === 'POST') {
        const token = newResetToken();
        await env.DB.batch([
          env.DB.prepare('DELETE FROM group_invites WHERE group_id=?').bind(groupId),
          env.DB.prepare('INSERT INTO group_invites (id,group_id,token,created_by_user_id,created_by_member_id,created_at) VALUES (?,?,?,?,?,?)').bind(uid(), groupId, token, user.id, member.id, nowIso()),
        ]);
        return json({ token }, 200, origin);
      }
      if (sub === 'invite' && req.method === 'DELETE') {
        await env.DB.prepare('DELETE FROM group_invites WHERE group_id=?').bind(groupId).run();
        return json({ ok: true }, 200, origin);
      }
      if (sub === 'leave' && req.method === 'POST') {
        const blocked = await hasAnyExpense(env, groupId, member.id);
        if (blocked) return err("You can't leave this group because you have an expense here, as payer or as a split participant, even if balances are settled.", 403, origin);
        // LEAVE GUARD, 2026-11-06: Leave was blocked only by expenses,
        // but deleting the member row also fails (FOREIGN KEY) while any
        // payment still references it — payments.from/to_member_id ->
        // group_members(id) has no cascade — and a non-zero balance
        // would be orphaned. So Leave now matches Remove: blocked by
        // expenses, payments, or a non-zero balance, with a clear
        // message instead of a raw D1 error. The member deletes the
        // payment(s) (they're a party to them) and settles, then leaves.
        const payCount = await env.DB.prepare('SELECT COUNT(*) AS c FROM payments WHERE group_id=? AND (from_member_id=? OR to_member_id=?)').bind(groupId, member.id, member.id).first<Row>();
        if (Number(payCount?.c || 0) > 0) return err('You have payments in this group and cannot leave — delete the recorded payments first.', 403, origin);
        const summary = await groupSummary(env, groupId, user.id);
        if (summary.balances.some((b:any) => b.memberId === member.id && b.balance !== 0)) return err('You must have a zero balance to leave this group', 403, origin);
        await env.DB.prepare('DELETE FROM group_members WHERE id=?').bind(member.id).run();
        // OPTION A, 2026-11-06: 'remaining' counts ACCOUNT members only
        // (user has a password). A group with only placeholders has no
        // real users — no one can open it, and no member can clean it up
        // — so it is treated as empty: the delete/archive branch below
        // runs (delete if clean, archive if it somehow has money
        // history), instead of leaving an orphan behind. This also makes
        // the creator-transfer NULL crash impossible: the transfer only
        // runs when other account members remain, so a next account
        // member always exists (the 'skip the UPDATE when none' guard
        // stays as a belt-and-braces safety net).
        const remaining = await env.DB.prepare('SELECT COUNT(*) AS c FROM group_members gm JOIN users u ON u.id = gm.user_id WHERE gm.group_id=? AND LENGTH(u.password_hash) > 0').bind(groupId).first<Row>();
        // CREATOR TRANSFER, 2026-11-05: if the leaver was the creator
        // and account members remain, creator passes to the earliest
        // remaining ACCOUNT member (created_at, then id for ties).
        // Placeholders cannot be creator (no user_id).
        if (Number(remaining?.c || 0) > 0 && g.created_by_user_id && user.id === g.created_by_user_id) {
          const next = await env.DB.prepare('SELECT gm.user_id FROM group_members gm JOIN users u ON u.id = gm.user_id WHERE gm.group_id=? AND LENGTH(u.password_hash) > 0 ORDER BY gm.created_at ASC, gm.id ASC LIMIT 1').bind(groupId).first<Row>();
          if (next?.user_id) await env.DB.prepare('UPDATE groups SET created_by_user_id=? WHERE id=?').bind(next.user_id, groupId).run();
        }
        if (Number(remaining?.c || 0) === 0) {
          const exps = await env.DB.prepare('SELECT COUNT(*) AS c FROM expenses WHERE group_id=?').bind(groupId).first<Row>();
          const pays = await env.DB.prepare('SELECT COUNT(*) AS c FROM payments WHERE group_id=?').bind(groupId).first<Row>();
          if (Number(exps?.c || 0) === 0 && Number(pays?.c || 0) === 0) {
            await env.DB.prepare('DELETE FROM groups WHERE id=?').bind(groupId).run();
            return json({ ok: true, groupDeleted: true }, 200, origin);
          }
          await env.DB.prepare('UPDATE groups SET is_archived=1 WHERE id=?').bind(groupId).run();
          return json({ ok: true, groupArchived: true }, 200, origin);
        }
        return json({ ok: true }, 200, origin);
      }
      if (sub === 'members' && req.method === 'POST') {
        // ONE-ENTITY USER, Nov 2026: manual add is ONLY for placeholders
        // (a real user joins via an invite link). This creates a
        // placeholder USER row (name + optional email, no password) and
        // a membership for it, in one batch. If the email matches an
        // existing user (real or placeholder), add THAT user instead —
        // their account name is used and the entered name is ignored
        // (one name per user). The UNIQUE(group_id, user_id) backstop
        // gives the 409 when they are already a member.
        const name = String(body.name || '').trim(); const email = body.email ? String(body.email).toLowerCase() : null;
        if (!name) return err('Member name is required', 400, origin);
        let userId: string | null = null;
        if (email) { const u = await env.DB.prepare('SELECT id FROM users WHERE email=?').bind(email).first<Row>(); if (u) userId = String(u.id); }
        try {
          if (userId) {
            await env.DB.prepare('INSERT INTO group_members (id,group_id,user_id,created_at) VALUES (?,?,?,?)').bind(uid(), groupId, userId, nowIso()).run();
          } else {
            const phId = uid();
            const phEmail = email || ('placeholder-' + phId + '@placeholder.invalid');
            await env.DB.batch([
              env.DB.prepare('INSERT INTO users (id,name,email,password_salt,password_hash,created_at,theme,mode) VALUES (?,?,?,?,?,?,?,?)').bind(phId, name, phEmail, '', '', nowIso(), 'market', 'system'),
              env.DB.prepare('INSERT INTO group_members (id,group_id,user_id,created_at) VALUES (?,?,?,?)').bind(uid(), groupId, phId, nowIso()),
            ]);
          }
        } catch { return err('That email is already a member of this group', 409, origin); }
        return json(await groupDetail(env, g, user.id), 201, origin);
      }
      const rm = sub.match(/^members\/([^/]+)$/);
      if (rm && req.method === 'PATCH') {
        // ONE-ENTITY USER, Nov 2026: the email lives on the USER row,
        // so this updates users.email for the member's user. Only a
        // placeholder user (no password yet) can have its email changed
        // — a real account's email is theirs. The duplicate check is
        // global (users.email is UNIQUE), not group-scoped.
        const targetId = decodeURIComponent(rm[1]);
        const target = await env.DB.prepare('SELECT gm.*, u.password_hash FROM group_members gm JOIN users u ON u.id = gm.user_id WHERE gm.id=? AND gm.group_id=?').bind(targetId, groupId).first<Row>();
        if (!target) return err('Member not found', 404, origin);
        if (target.password_hash) return err('Only placeholder members can have their email changed', 400, origin);
        const email = body.email ? String(body.email).trim().toLowerCase() : '';
        const at = email.indexOf('@'); const dot = email.lastIndexOf('.');
        if (!email || at <= 0 || dot <= at + 1 || dot >= email.length - 1) return err('A valid email is required', 400, origin);
        const dup = await env.DB.prepare('SELECT id FROM users WHERE email=? AND id!=?').bind(email, target.user_id).first<Row>();
        if (dup) return err('That email belongs to another account', 409, origin);
        try { await env.DB.prepare('UPDATE users SET email=? WHERE id=?').bind(email, target.user_id).run(); }
        catch { return err('That email belongs to another account', 409, origin); }
        return json(await groupDetail(env, g, user.id), 200, origin);
      }
      if (rm && req.method === 'DELETE') {
        const targetId = decodeURIComponent(rm[1]);
        // SERVER GUARD, 2026-11-04: self-removal must go through Leave
        // (POST /leave), not DELETE /members/:id. Leave has the
        // last-member cleanup (delete the group if empty, else archive
        // it) and the frontend navigates back to Home on it. DELETE on
        // your own row used to succeed in a solo group and leave a
        // 0-member orphan group in D1 that no one could see, restore
        // or delete. Rejecting here makes the API match the UI, where
        // your own row now has no Remove button at all.
        if (targetId === member.id) return err('Use Leave group in Settings to remove yourself from a group', 400, origin);
        const target = await env.DB.prepare('SELECT gm.*, u.password_hash FROM group_members gm JOIN users u ON u.id = gm.user_id WHERE gm.id=? AND gm.group_id=?').bind(targetId, groupId).first<Row>();
        if (!target) return err('Member not found', 404, origin);
        // HYBRID REMOVE RULE, 2026-11-05 (Wai): placeholders (no
        // password yet) may be removed by any member; account members
        // may be removed only by the group creator; the creator may
        // never be removed by anyone (creator leaves via Leave, which
        // transfers creator to the earliest remaining account member,
        // below).
        // This is IN ADDITION to, not instead of, the expense/payment/
        // balance guards below — a member with any expense, payment or
        // non-zero balance cannot be removed by anyone, creator included.
        // ONE-ENTITY USER, Nov 2026: placeholder-ness is "the user has
        // no password yet" (user_id is now always set). The creator
        // checks still key off user_id.
        const targetIsPlaceholder = !target.password_hash;
        if (!targetIsPlaceholder) {
          if (g.created_by_user_id && target.user_id === g.created_by_user_id) return err('The group creator cannot be removed', 403, origin);
          if (g.created_by_user_id && user.id !== g.created_by_user_id) return err('Only the group creator can remove account members', 403, origin);
        }
        if (await hasAnyExpense(env, groupId, targetId)) return err('Member has expenses and cannot be removed', 403, origin);
        const payCount = await env.DB.prepare('SELECT COUNT(*) AS c FROM payments WHERE group_id=? AND (from_member_id=? OR to_member_id=?)').bind(groupId, targetId, targetId).first<Row>();
        if (Number(payCount?.c || 0) > 0) return err('Member has payments and cannot be removed', 403, origin);
        const summary = await groupSummary(env, groupId, user.id);
        const bal = summary.balances.find(b => b.memberId === targetId);
        if (bal && bal.balance !== 0) return err('Member must have a zero balance to be removed', 403, origin);
        await env.DB.prepare('DELETE FROM group_members WHERE id=?').bind(targetId).run();
        return json(await groupDetail(env, g, user.id), 200, origin);
      }
      // ---- My budget (private to the requester) ----
      if (sub === 'budget' && req.method === 'PUT') {
        const kind = body.kind === 'monthly' ? 'monthly' : body.kind === 'total' ? 'total' : null;
        if (!kind) return err('Budget type must be total or monthly', 400, origin);
        const amountMinor = typeof body.amountMinor === 'number' && Number.isInteger(body.amountMinor) ? body.amountMinor : 0;
        if (amountMinor <= 0) return err('Enter a budget amount', 400, origin);
        const currency = String(body.currency || '');
        if (!(CURRENCIES as readonly string[]).includes(currency)) return err('Invalid currency', 400, origin);
        let endDate: string | null = null;
        if (kind === 'total' && body.endDate) {
          endDate = String(body.endDate).slice(0, 10);
          if (!/^\d{4}-\d{2}-\d{2}$/.test(endDate)) return err('End date must be YYYY-MM-DD', 400, origin);
        }
        let alertPct: number | null = null;
        if (body.alertPct !== null && body.alertPct !== undefined) {
          alertPct = Number(body.alertPct);
          if (!Number.isInteger(alertPct) || alertPct < 10 || alertPct > 99) return err('Warning threshold must be 10–99%', 400, origin);
        }
        const b: Budget = { kind, amountMinor, currency, endDate, alertPct };
        // Mark crossings that are already true as sent: setting or
        // changing a budget never sends a push about what's on screen.
        const today = String(body.today || '').slice(0, 10);
        const day = /^\d{4}-\d{2}-\d{2}$/.test(today) ? today : nowIso().slice(0, 10);
        const st = budgetStatus(b, await memberShares(env, groupId, member.id), (await budgetRates(env, currency)).rates, day);
        const alerts = nextAlert(null, st.periodKey, st.pct, alertPct, Date.now(), true).state;
        const ts = nowIso();
        await env.DB.prepare(`INSERT INTO member_budgets (id,group_id,member_id,kind,amount_minor,currency,end_date,alert_pct,alerts_sent,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)
          ON CONFLICT(member_id) DO UPDATE SET kind=excluded.kind, amount_minor=excluded.amount_minor, currency=excluded.currency, end_date=excluded.end_date, alert_pct=excluded.alert_pct, alerts_sent=excluded.alerts_sent, updated_at=excluded.updated_at`)
          .bind(uid(), groupId, member.id, kind, amountMinor, currency, endDate, alertPct, JSON.stringify(alerts), ts, ts).run();
        return json(await groupDetail(env, g, user.id), 200, origin);
      }
      if (sub === 'budget' && req.method === 'DELETE') {
        await env.DB.prepare('DELETE FROM member_budgets WHERE member_id=?').bind(member.id).run();
        return json(await groupDetail(env, g, user.id), 200, origin);
      }
      if (sub === 'expenses' && req.method === 'POST') return addExpense(env, g, user, body, origin, ctx);
      const de = sub.match(/^expenses\/([^/]+)$/);
      if (de && req.method === 'DELETE') {
        const e = await env.DB.prepare('SELECT * FROM expenses WHERE id=? AND group_id=?').bind(decodeURIComponent(de[1]), groupId).first<Row>();
        if (!e) return err('Expense not found', 404, origin);
        await env.DB.batch([
          env.DB.prepare('DELETE FROM expenses WHERE id=?').bind(e.id),
          activityStmt(env, groupId, member.id, user.name, 'expense_deleted', e.amount_minor, e.currency, e.description),
        ]);
        // PUSH, Nov 2026: notify the other members of this group that an
        // expense was deleted. Runs after the response (waitUntil) so the
        // delete is never delayed by a slow push service.
        ctx.waitUntil(checkBudgetAlerts(env, g, user.id, [String(e.date)]));
        ctx.waitUntil(notifyGroupMembers(env, groupId, user.id, { title: `Expense deleted in ${g.name}`, body: `${user.name} deleted ${e.description} · ${formatAmount(e.amount_minor, e.currency)}`, url: `/?group=${groupId}`, tag: `expense-${e.id}` }));
        return json(await groupDetail(env, g, user.id), 200, origin);
      }
      const pe = sub.match(/^expenses\/([^/]+)$/);
      if (pe && req.method === 'PATCH') {
        const e = await env.DB.prepare('SELECT * FROM expenses WHERE id=? AND group_id=?').bind(decodeURIComponent(pe[1]), groupId).first<Row>();
        if (!e) return err('Expense not found', 404, origin);
        return editExpense(env, g, user, e, body, origin, ctx);
      }
      if (sub === 'payments' && req.method === 'POST') return recordPayment(env, g, user, body, origin, ctx);
      const dp = sub.match(/^payments\/([^/]+)$/);
      if (dp && req.method === 'DELETE') {
        const p = await env.DB.prepare('SELECT * FROM payments WHERE id=? AND group_id=?').bind(decodeURIComponent(dp[1]), groupId).first<Row>();
        if (!p) return err('Payment not found', 404, origin);
        // LOG IDENTITY, Nov 2026: the from/to member IDs go in the
        // from_member_id/to_member_id COLUMNS now (resolved to names at
        // read time), not in the detail string — an earlier version put
        // raw IDs in the detail and the Log showed UUIDs. The names
        // below are only the fallback detail string, for rows read
        // before their members resolve (or if a member row is gone).
        // DELETE AUTH, Nov 2026: only the two parties to the payment
        // (debtor from_member_id, creditor to_member_id) may delete it.
        // An uninvolved member cannot erase someone else's settlement.
        // Same server-enforcement principle as the Settle guard: the
        // frontend hiding the button is not the protection.
        if (member.id !== p.from_member_id && member.id !== p.to_member_id) return err('Only the debtor or creditor can delete this payment', 403, origin);
        const payMembers = await env.DB.prepare('SELECT gm.id, u.name FROM group_members gm JOIN users u ON u.id = gm.user_id WHERE gm.group_id=?').bind(groupId).all<Row>();
        const payFromName = (payMembers.results || []).find((m: any) => m.id === p.from_member_id)?.name || p.from_member_id;
        const payToName = (payMembers.results || []).find((m: any) => m.id === p.to_member_id)?.name || p.to_member_id;
        await env.DB.batch([
          env.DB.prepare('DELETE FROM payments WHERE id=?').bind(p.id),
          activityStmt(env, groupId, member.id, user.name, 'payment_deleted', p.amount_minor, p.currency, `${payFromName} -> ${payToName}`, p.from_member_id, p.to_member_id),
        ]);
        return json(await groupDetail(env, g, user.id), 200, origin);
      }
      return err('Not found', 404, origin);
    }
    return err('Not found', 404, origin);
}


async function hasAnyExpense(env: Env, groupId: string, memberId: string): Promise<boolean> {
  const paid = await env.DB.prepare('SELECT COUNT(*) AS c FROM expenses WHERE group_id=? AND paid_by_member_id=?').bind(groupId, memberId).first<Row>();
  if (Number(paid?.c || 0) > 0) return true;
  const split = await env.DB.prepare('SELECT COUNT(*) AS c FROM expense_splits s JOIN expenses e ON e.id=s.expense_id WHERE e.group_id=? AND s.member_id=?').bind(groupId, memberId).first<Row>();
  return Number(split?.c || 0) > 0;
}

async function groupSummary(env: Env, groupId: string, _userId: string) {
  // PERFORMANCE, Nov 2026: this used to be O(members x currencies x
  // expenses) SEQUENTIAL D1 queries — for every member, for every
  // currency, for every expense, it re-queried expense_splits for that
  // expense. A group with 5 members, 2 currencies and 15 expenses did
  // ~150 sequential D1 round-trips per groupDetail call, and every write
  // (Save, Add expense) returned a groupDetail AND the frontend then
  // re-fetched it, doubling it again. On a Singapore phone hitting a
  // far-away D1, that was tens of seconds per update — the video at
  // 19:23 SGT shows exactly that: Save/Add-expense spinners spinning
  // for ages, then the user having to refresh the whole page to see
  // the (already persisted) data. Now: 4 queries, fetched in parallel,
  // all aggregation in memory. Response shape is unchanged.
  const [membersRes, expensesRes, paymentsRes, splitsRes] = await Promise.all([
    env.DB.prepare("SELECT gm.*, u.name, CASE WHEN u.email LIKE '%@placeholder.invalid' THEN NULL ELSE u.email END AS email, (LENGTH(u.password_hash) > 0) AS hasAccount FROM group_members gm JOIN users u ON u.id = gm.user_id WHERE gm.group_id=? ORDER BY gm.created_at").bind(groupId).all<Row>(),
    env.DB.prepare('SELECT * FROM expenses WHERE group_id=? ORDER BY date DESC, created_at DESC').bind(groupId).all<Row>(),
    env.DB.prepare('SELECT * FROM payments WHERE group_id=? ORDER BY date DESC, created_at DESC').bind(groupId).all<Row>(),
    env.DB.prepare('SELECT s.* FROM expense_splits s JOIN expenses e ON e.id=s.expense_id WHERE e.group_id=? ORDER BY s.rowid').bind(groupId).all<Row>(),
  ]);
  const members = membersRes.results || [];
  const expenses = expensesRes.results || [];
  const payments = paymentsRes.results || [];
  const splits = splitsRes.results || [];
  const currencies = new Set<string>();
  expenses.forEach(e=>currencies.add(e.currency)); payments.forEach(p=>currencies.add(p.currency));
  const expenseById = new Map<string, Row>(expenses.map((e: any) => [e.id, e]));
  const splitsByExpense: Record<string, Row[]> = {};
  for (const sp of splits) { (splitsByExpense[sp.expense_id] = splitsByExpense[sp.expense_id] || []).push(sp); }
  // In-memory aggregates, keyed memberId + currency. Share uses the
  // expense's currency (a split has no currency of its own).
  const key = (memberId: string, cur: string) => memberId + '\0' + cur;
  const paidMap = new Map<string, number>(); const shareMap = new Map<string, number>();
  const sentMap = new Map<string, number>(); const receivedMap = new Map<string, number>();
  for (const e of expenses) paidMap.set(key(e.paid_by_member_id, e.currency), (paidMap.get(key(e.paid_by_member_id, e.currency)) || 0) + e.amount_minor);
  for (const sp of splits) { const cur = expenseById.get(sp.expense_id)?.currency; if (!cur) continue; shareMap.set(key(sp.member_id, cur), (shareMap.get(key(sp.member_id, cur)) || 0) + sp.amount_minor); }
  for (const pay of payments) { sentMap.set(key(pay.from_member_id, pay.currency), (sentMap.get(key(pay.from_member_id, pay.currency)) || 0) + pay.amount_minor); receivedMap.set(key(pay.to_member_id, pay.currency), (receivedMap.get(key(pay.to_member_id, pay.currency)) || 0) + pay.amount_minor); }
  const balances: any[] = [];
  for (const m of members) {
    for (const cur of currencies) {
      const paid = paidMap.get(key(m.id, cur)) || 0; const share = shareMap.get(key(m.id, cur)) || 0;
      const sent = sentMap.get(key(m.id, cur)) || 0; const received = receivedMap.get(key(m.id, cur)) || 0;
      const bal = balanceOf({memberId:m.id, paid, share, sent, received});
      if (paid||share||sent||received||bal!==0) balances.push({ memberId: m.id, memberName: m.name, currency: cur, balance: bal, paid, share });
    }
  }
  return { members, expenses, payments, balances, splitsByExpense };

}

// ADMIN GROUP DETAIL, Nov 2026 (Groups module): the admin sees every
// group, not just their own. Summary-only money: counts + totals per
// currency, never individual expense rows, per-member balances, or the
// activity log — enough to act, not friends' individual expenses in
// groups the admin is not a member of. Per-member remove guards are
// computed from the summary data (no extra queries): a member has an
// expense if they paid one or are a split participant; a payment if
// they are from/to on one; a non-zero balance if any balance row is
// non-zero. isClean (no expenses, no payments) drives whether the UI
// shows Delete.
async function adminGroupDetail(env: Env, groupId: string, adminUserId: string) {
  const g = await env.DB.prepare('SELECT g.*, u.name AS creator_name FROM groups g LEFT JOIN users u ON u.id = g.created_by_user_id WHERE g.id=?').bind(groupId).first<Row>();
  if (!g) return null;
  const s = await groupSummary(env, groupId, '');
  const inv = await env.DB.prepare('SELECT token FROM group_invites WHERE group_id=?').bind(groupId).first<Row>();
  const totals: Record<string, number> = {};
  for (const e of s.expenses) totals[e.currency] = (totals[e.currency] || 0) + e.amount_minor;
  const paidBy = new Set(s.expenses.map((e: any) => e.paid_by_member_id));
  const splitBy = new Set<string>(); for (const k of Object.keys(s.splitsByExpense)) for (const sp of s.splitsByExpense[k]) splitBy.add(sp.member_id);
  const payBy = new Set<string>(); for (const p of s.payments) { payBy.add(p.from_member_id); payBy.add(p.to_member_id); }
  const nonZero = new Set(s.balances.filter((b: any) => b.balance !== 0).map((b: any) => b.memberId));
  const members = s.members.map((m: any) => {
    const hasExpense = paidBy.has(m.id) || splitBy.has(m.id);
    const hasPayment = payBy.has(m.id);
    const hasBalance = nonZero.has(m.id);
    const isCreator = !!g.created_by_user_id && m.user_id === g.created_by_user_id;
    let removeBlocked: string | null = null;
    if (m.user_id === adminUserId) removeBlocked = 'Use Leave group to remove yourself';
    else if (isCreator) removeBlocked = 'The group creator cannot be removed';
    else if (hasExpense) removeBlocked = 'Member has expenses and cannot be removed';
    else if (hasPayment) removeBlocked = 'Member has payments and cannot be removed';
    else if (hasBalance) removeBlocked = 'Member must have a zero balance to be removed';
    return { id: m.id, userId: m.user_id, name: m.name, email: m.email, hasAccount: !!m.hasAccount, isCreator, createdAt: m.created_at, canRemove: !removeBlocked, removeBlocked };
  });
  return {
    id: g.id, name: g.name, defaultCurrency: g.default_currency, isArchived: !!g.is_archived,
    createdAt: g.created_at, createdByUserId: g.created_by_user_id, creatorName: g.creator_name || 'Someone',
    memberCount: members.length, expenseCount: s.expenses.length, paymentCount: s.payments.length,
    totals, members, inviteToken: inv ? String(inv.token) : null,
    isClean: s.expenses.length === 0 && s.payments.length === 0,
  };
}

// ---- Personal budgets (Dec 2026) -----------------------------------
// Private to the member: groupDetail returns only the requester's own
// budget. The maths lives in shared/budget.ts (the app runs the same
// code for the Insights card and the Add expense hint); the Worker uses
// it for alerts. Rates are /api/fx rates with the BUDGET currency as the
// base, returned with the budget so the app converts exactly as alerts do.
function budgetFromRow(r: Row): Budget {
  return { kind: r.kind === 'monthly' ? 'monthly' : 'total', amountMinor: Number(r.amount_minor), currency: String(r.currency), endDate: r.end_date ? String(r.end_date) : null, alertPct: r.alert_pct === null || r.alert_pct === undefined ? null : Number(r.alert_pct) };
}
async function budgetRates(env: Env, base: string): Promise<{ rates: Record<string, number>; rateDate: string | null }> {
  const fx = await fxRates(env, base);
  if (!fx) return { rates: {}, rateDate: null };
  try { return { rates: JSON.parse(String(fx.rates)) || {}, rateDate: fx.rate_date ? String(fx.rate_date) : null }; } catch { return { rates: {}, rateDate: null }; }
}
async function budgetOut(env: Env, memberId: string) {
  const r = await env.DB.prepare('SELECT * FROM member_budgets WHERE member_id=?').bind(memberId).first<Row>();
  if (!r) return null;
  const b = budgetFromRow(r);
  return { ...b, ...(await budgetRates(env, b.currency)) };
}
async function memberShares(env: Env, groupId: string, memberId: string): Promise<Share[]> {
  const r = await env.DB.prepare('SELECT e.date, e.currency, s.amount_minor FROM expense_splits s JOIN expenses e ON e.id = s.expense_id WHERE e.group_id=? AND s.member_id=?').bind(groupId, memberId).all<Row>();
  return (r.results || []).map((x: any) => ({ date: String(x.date), currency: String(x.currency), minor: Number(x.amount_minor) }));
}
function readAlertState(raw: unknown): AlertState | null {
  if (!raw) return null;
  try { const o = JSON.parse(String(raw)); return o && typeof o.period === 'string' ? o : null; } catch { return null; }
}
const monthName = (key: string) => { const [y, m] = key.split('-').map(Number); return new Date(Date.UTC(y, m - 1, 1)).toLocaleDateString('en-GB', { month: 'long', timeZone: 'UTC' }); };
// After an expense is added, edited or deleted: re-check every budget in
// the group and push a warning / over-budget alert where one was just
// crossed. `dates` are the expense dates touched (old and new on an
// edit); monthly budgets are checked for those months only, and only
// push for the current month. The member who made the change gets no
// push (they saw the hint in the sheet); their crossing is still marked
// as sent so it doesn't arrive later.
async function checkBudgetAlerts(env: Env, g: Row, actorUserId: string, dates: string[]): Promise<void> {
  try {
    const rows = await env.DB.prepare('SELECT b.*, gm.user_id FROM member_budgets b JOIN group_members gm ON gm.id = b.member_id WHERE b.group_id=?').bind(g.id).all<Row>();
    const list = rows.results || [];
    if (!list.length) return;
    const now = Date.now();
    const thisMonth = new Set([new Date(now).toISOString().slice(0, 7), new Date(now + 14 * 3600000).toISOString().slice(0, 7), new Date(now - 12 * 3600000).toISOString().slice(0, 7)]);
    for (const r of list as any[]) {
      const b = budgetFromRow(r);
      if (b.alertPct === null) continue;
      const shares = await memberShares(env, g.id, String(r.member_id));
      const { rates } = await budgetRates(env, b.currency);
      const days = b.kind === 'monthly' ? [...new Set(dates.map(d => d.slice(0, 7)))].map(m => `${m}-15`) : [new Date(now).toISOString().slice(0, 10)];
      let state = readAlertState(r.alerts_sent);
      for (const day of days) {
        const st = budgetStatus(b, shares, rates, day);
        const silent = r.user_id === actorUserId || (b.kind === 'monthly' && !thisMonth.has(st.periodKey));
        const { send, state: next } = nextAlert(state, st.periodKey, st.pct, b.alertPct, now, silent);
        state = next;
        if (send) {
          const approx = st.converted ? '≈ ' : '';
          const label = b.kind === 'monthly' ? `${monthName(st.periodKey)}'s ` : '';
          const body = send === 'over'
            ? `You're ${approx}${formatAmount(-st.leftMinor, b.currency)} over ${label}budget of ${formatAmount(b.amountMinor, b.currency)}.`
            : `You've used ${Math.floor(st.pct)}% of ${label}budget of ${formatAmount(b.amountMinor, b.currency)}. ${approx}${formatAmount(Math.max(0, st.leftMinor), b.currency)} left.`;
          await notifyUsers(env, [String(r.user_id)], { title: `${g.name} · my budget`, body, url: `/?group=${g.id}`, tag: `budget-${g.id}` });
        }
      }
      await env.DB.prepare('UPDATE member_budgets SET alerts_sent=? WHERE id=?').bind(JSON.stringify(state), r.id).run();
    }
  } catch { /* alerts are best-effort; never fail the write that triggered them */ }
}

// My spending (Dec 2026): your groups (with whether each counts) and your
// share of every expense in them, as compact rows.
async function spendingFor(env: Env, userId: string) {
  const [groupsRes, sharesRes] = await Promise.all([
    env.DB.prepare('SELECT g.id, g.name, g.icon, g.is_archived, gm.include_in_spending, (SELECT COUNT(*) FROM group_members x WHERE x.group_id = g.id) AS member_count FROM groups g JOIN group_members gm ON gm.group_id = g.id WHERE gm.user_id=?').bind(userId).all<Row>(),
    env.DB.prepare("SELECT e.group_id AS g, e.date AS d, e.currency AS c, CASE WHEN e.category='Uncategorized' THEN 'Other' ELSE COALESCE(e.category,'Other') END AS k, s.amount_minor AS m FROM expense_splits s JOIN expenses e ON e.id = s.expense_id JOIN group_members gm ON gm.id = s.member_id WHERE gm.user_id=? AND s.amount_minor <> 0").bind(userId).all<Row>(),
  ]);
  return {
    groups: (groupsRes.results || []).map((g: any) => ({ id: g.id, name: g.name, icon: g.icon || null, isArchived: !!g.is_archived, memberCount: Number(g.member_count), included: g.include_in_spending === null || g.include_in_spending === undefined ? true : !!Number(g.include_in_spending) })),
    shares: (sharesRes.results || []).map((r: any) => ({ g: r.g, d: r.d, c: r.c, k: r.k, m: Number(r.m) })),
  };
}

async function groupDetail(env: Env, g: Row, userId: string) {
  const s = await groupSummary(env, g.id, userId);
  const myMemberRow = s.members.find(m=>m.user_id===userId) || null;
  // Reuse the splits already fetched by groupSummary — do NOT re-query
  // per expense here (that was a second N-query loop on top of the first).
  const splitsByExpense = s.splitsByExpense;
  // MEDIUM FIX, Nov 2026: activity and myHasExpense are independent
  // (both need only the group id + my member id, both already known
  // here), so fetch them in parallel instead of sequentially. They are
  // NOT removed from groupDetail: the frontend needs activity on the
  // Activity tab, myHasExpense for the Leave grey-out, and the category
  // breakdowns on Expenses — a true lazy load would need new endpoints
  // + frontend tab-triggered fetches, which is a bigger change for a
  // saving of only ~2 queries; the parallel fetch gets most of it.
  const [activity, myHas, myBudget] = await Promise.all([
    env.DB.prepare(`SELECT * FROM activity_log WHERE group_id=? AND type IN (${MONEY_ACTIVITY_TYPES_SQL}) ORDER BY created_at DESC, id DESC LIMIT 51`).bind(g.id).all<Row>(),
    myMemberRow ? hasAnyExpense(env, g.id, myMemberRow.id) : Promise.resolve(false),
    myMemberRow ? budgetOut(env, myMemberRow.id) : Promise.resolve(null),
  ]);
  const suggestions: any[] = [];
  const byCur = new Map<string, {memberId:string; balance:number}[]>();
  for (const b of s.balances) { if (!byCur.has(b.currency)) byCur.set(b.currency, []); byCur.get(b.currency)!.push({memberId:b.memberId, balance:b.balance}); }
  for (const [cur, bals] of byCur) for (const sug of simplify(bals, cur)) {
    const from = s.members.find(m=>m.id===sug.fromMemberId); const to = s.members.find(m=>m.id===sug.toMemberId);
    suggestions.push({ ...sug, fromName: from?.name, toName: to?.name, display: formatAmount(sug.amountMinor, cur) });
  }
  // Category breakdowns, per currency. Mine is server-computed from requester's shares only.
  const catGroup: Record<string, Record<string, number>> = {}; const catMine: Record<string, Record<string, number>> = {};
  for (const e of s.expenses) {
    const cat = e.category === 'Uncategorized' ? 'Other' : (e.category || 'Other');
    catGroup[e.currency] = catGroup[e.currency] || {}; catGroup[e.currency][cat] = (catGroup[e.currency][cat]||0) + e.amount_minor;
    if (myMemberRow) { catMine[e.currency] = catMine[e.currency] || {}; for (const sp of splitsByExpense[e.id]||[]) if (sp.member_id===myMemberRow.id) catMine[e.currency][cat] = (catMine[e.currency][cat]||0) + sp.amount_minor; }
  }
  const expensesOut = s.expenses.map(e=>({ ...e, category: e.category === 'Uncategorized' ? 'Other' : (e.category || 'Other'), splits: splitsByExpense[e.id]||[], payerName: s.members.find(m=>m.id===e.paid_by_member_id)?.name, display: formatAmount(e.amount_minor, e.currency) }));
  const paymentsOut = s.payments.map(p=>({ ...p, fromName: s.members.find(m=>m.id===p.from_member_id)?.name, toName: s.members.find(m=>m.id===p.to_member_id)?.name, display: formatAmount(p.amount_minor, p.currency) }));
  const balancesOut = s.balances.map(b=>({ ...b, display: formatAmount(b.balance, b.currency) }));
  return {
    id: g.id, name: g.name, icon: g.icon || null, defaultCurrency: g.default_currency, isArchived: !!g.is_archived,
    members: s.members, expenses: expensesOut, payments: paymentsOut, balances: balancesOut, suggestions,
    categoryGroup: catGroup, categoryMine: catMine,
    activity: enrichActivity(s.members, (activity.results||[]).slice(0, 50)),
    hasMoreActivity: (activity.results||[]).length > 50,
    myMemberId: myMemberRow?.id || null,
    myHasExpense: myHas,
    myBudget,
  };
}

async function addExpense(env: Env, g: Row, user: Row, body: any, origin: string | null = null, ctx?: ExecutionContext) {
  const members = await env.DB.prepare('SELECT * FROM group_members WHERE group_id=?').bind(g.id).all<Row>();
  const memberIds = new Set((members.results||[]).map(m=>m.id));
  const myMember = (members.results||[]).find((m:any)=>m.user_id===user.id);
  const currency = String(body.currency || g.default_currency);
  if (!(CURRENCIES as readonly string[]).includes(currency)) return err('Invalid currency', 400, origin);
  const amountMinor = typeof body.amountMinor === 'number' ? body.amountMinor : null;
  if (!amountMinor || amountMinor <= 0) return err('Amount must be positive', 400, origin);
  const paidBy = String(body.paidByMemberId || '');
  if (!memberIds.has(paidBy)) return err('Payer must be a group member', 400, origin);
  const description = String(body.description || '').trim(); if (!description) return err('Description is required', 400, origin);
  const category = (CATEGORIES as readonly string[]).includes(body.category) ? body.category : 'Other';
  const date = String(body.date || '').slice(0,10); if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return err('Date must be YYYY-MM-DD', 400, origin);
  const splitType = body.splitType || 'equal';
  const participants: string[] = Array.isArray(body.participants) ? body.participants.filter((id:string)=>memberIds.has(id)) : [];
  if (participants.length === 0) return err('At least one split participant is required', 400, origin);
  let amounts: number[];
  if (splitType === 'equal') amounts = equalSplit(amountMinor, participants.length, participants.indexOf(paidBy));
  else if (splitType === 'percent') {
    const percents = (body.percents || []) as number[];
    if (percents.length !== participants.length || Math.abs(percents.reduce((a:number,b:number)=>a+b,0) - 100) > 0.001) return err('Percentages must cover all participants and sum to 100', 400, origin);
    amounts = percentSplit(amountMinor, percents);
  } else if (splitType === 'exact') {
    const exact = (body.exactAmounts || []) as number[];
    if (exact.length !== participants.length || exact.reduce((a:number,b:number)=>a+b,0) !== amountMinor) return err('Exact amounts must cover all participants and sum to the total', 400, origin);
    amounts = exact;
  } else return err('Split type must be equal, exact or percent (shares are not supported)', 400, origin);
  if (amounts.reduce((a,b)=>a+b,0) !== amountMinor) return err('Splits do not sum to the total', 400, origin);
  const eid = uid();
  // MEDIUM FIX, Nov 2026: splits were inserted one sequential D1 write
  // per participant (5 participants = 5 write round-trips), and the
  // expense + splits + activity were not atomic — a mid-loop failure
  // left an expense with partial splits. One batch() call does all of
  // them in a single transaction: one round-trip, all-or-nothing.
  await env.DB.batch([
    env.DB.prepare('INSERT INTO expenses (id,group_id,paid_by_member_id,description,amount_minor,currency,category,date,created_at,created_by_user_id) VALUES (?,?,?,?,?,?,?,?,?,?)')
      .bind(eid, g.id, paidBy, description, amountMinor, currency, category, date, nowIso(), user.id),
    ...participants.map((pid, i) => env.DB.prepare('INSERT INTO expense_splits (id,expense_id,member_id,amount_minor) VALUES (?,?,?,?)').bind(uid(), eid, pid, amounts[i])),
    activityStmt(env, g.id, myMember?.id || null, user.name, 'expense_added', amountMinor, currency, description),
  ]);
  // PUSH, Nov 2026: notify the other members of this group. Runs after
  // the response (waitUntil) so the add is never delayed by a slow push
  // service. The actor is never notified about their own expense.
  if (ctx) ctx.waitUntil(checkBudgetAlerts(env, g, user.id, [date]));
  if (ctx) ctx.waitUntil(notifyGroupMembers(env, g.id, user.id, { title: `New expense in ${g.name}`, body: `${user.name} added ${description} · ${formatAmount(amountMinor, currency)}`, url: `/?group=${g.id}`, tag: `expense-${eid}` }));
  return json(await groupDetail(env, g, user.id), 201, origin);
}

// EDIT EXPENSE, Nov 2026: any member may edit any expense (same rule
// as delete — payments are not linked to specific expenses and balances
// are derived, so editing cannot break a settlement linkage; the audit
// trail is the safety net). Validation mirrors addExpense exactly. The
// expense row is UPDATED in place (no updated_at column — the activity
// log is the audit trail), its splits are replaced wholesale, and an
// expense_edited event is logged with the new description plus old ->
// new amount when the amount changed. One batch() = one transaction.
async function editExpense(env: Env, g: Row, user: Row, e: Row, body: any, origin: string | null = null, ctx?: ExecutionContext) {
  const members = await env.DB.prepare('SELECT * FROM group_members WHERE group_id=?').bind(g.id).all<Row>();
  const memberIds = new Set((members.results||[]).map(m=>m.id));
  const myMember = (members.results||[]).find((m:any)=>m.user_id===user.id);
  const currency = String(body.currency || g.default_currency);
  if (!(CURRENCIES as readonly string[]).includes(currency)) return err('Invalid currency', 400, origin);
  const amountMinor = typeof body.amountMinor === 'number' ? body.amountMinor : null;
  if (!amountMinor || amountMinor <= 0) return err('Amount must be positive', 400, origin);
  const paidBy = String(body.paidByMemberId || '');
  if (!memberIds.has(paidBy)) return err('Payer must be a group member', 400, origin);
  const description = String(body.description || '').trim(); if (!description) return err('Description is required', 400, origin);
  const category = (CATEGORIES as readonly string[]).includes(body.category) ? body.category : 'Other';
  const date = String(body.date || '').slice(0,10); if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return err('Date must be YYYY-MM-DD', 400, origin);
  const splitType = body.splitType || 'equal';
  const participants: string[] = Array.isArray(body.participants) ? body.participants.filter((id:string)=>memberIds.has(id)) : [];
  if (participants.length === 0) return err('At least one split participant is required', 400, origin);
  let amounts: number[];
  if (splitType === 'equal') amounts = equalSplit(amountMinor, participants.length, participants.indexOf(paidBy));
  else if (splitType === 'percent') {
    const percents = (body.percents || []) as number[];
    if (percents.length !== participants.length || Math.abs(percents.reduce((a:number,b:number)=>a+b,0) - 100) > 0.001) return err('Percentages must cover all participants and sum to 100', 400, origin);
    amounts = percentSplit(amountMinor, percents);
  } else if (splitType === 'exact') {
    const exact = (body.exactAmounts || []) as number[];
    if (exact.length !== participants.length || exact.reduce((a:number,b:number)=>a+b,0) !== amountMinor) return err('Exact amounts must cover all participants and sum to the total', 400, origin);
    amounts = exact;
  } else return err('Split type must be equal, exact or percent (shares are not supported)', 400, origin);
  if (amounts.reduce((a,b)=>a+b,0) !== amountMinor) return err('Splits do not sum to the total', 400, origin);
  const amountChanged = amountMinor !== e.amount_minor || currency !== e.currency;
  const detail = amountChanged ? `${description} \u00b7 ${formatAmount(e.amount_minor, e.currency)} \u2192 ${formatAmount(amountMinor, currency)}` : description;
  await env.DB.batch([
    env.DB.prepare('UPDATE expenses SET paid_by_member_id=?, description=?, amount_minor=?, currency=?, category=?, date=? WHERE id=?')
      .bind(paidBy, description, amountMinor, currency, category, date, e.id),
    env.DB.prepare('DELETE FROM expense_splits WHERE expense_id=?').bind(e.id),
    ...participants.map((pid, i) => env.DB.prepare('INSERT INTO expense_splits (id,expense_id,member_id,amount_minor) VALUES (?,?,?,?)').bind(uid(), e.id, pid, amounts[i])),
    activityStmt(env, g.id, myMember?.id || null, user.name, 'expense_edited', amountMinor, currency, detail),
  ]);
  // PUSH, Nov 2026: notify the other members of this group. Runs after
  // the response (waitUntil). The body mirrors the Log detail (old ->
  // new amount when it changed).
  if (ctx) ctx.waitUntil(checkBudgetAlerts(env, g, user.id, [date, String(e.date)]));
  if (ctx) ctx.waitUntil(notifyGroupMembers(env, g.id, user.id, { title: `Expense updated in ${g.name}`, body: `${user.name} edited ${detail}`, url: `/?group=${g.id}`, tag: `expense-${e.id}` }));
  return json(await groupDetail(env, g, user.id), 200, origin);
}

async function recordPayment(env: Env, g: Row, user: Row, body: any, origin: string | null = null, ctx?: ExecutionContext) {
  const members = await env.DB.prepare('SELECT gm.*, u.name, (LENGTH(u.password_hash) > 0) AS hasAccount FROM group_members gm JOIN users u ON u.id = gm.user_id WHERE gm.group_id=?').bind(g.id).all<Row>();
  const ids = new Set((members.results||[]).map(m=>m.id));
  const from = String(body.fromMemberId||''); const to = String(body.toMemberId||'');
  const currency = String(body.currency||''); const amountMinor = body.amountMinor;
  if (!ids.has(from) || !ids.has(to) || from===to) return err('Payment must be between two different group members', 400, origin);
  // SETTLE AUTH, Nov 2026: only the creditor (the person owed, toMemberId)
  // may record a payment — not the debtor, and not an uninvolved member.
  // This is the server enforcement; hiding/disabling the button in the
  // frontend alone would not stop a direct API call. Exception: if the
  // creditor is a placeholder (no password yet), they cannot log in to
  // confirm at all, so the debtor may record instead — the activity log
  // still records who did it (created_by_user_id).
  const myMemberRow = (members.results || []).find((m: any) => m.user_id === user.id);
  const toMemberRow = (members.results || []).find((m: any) => m.id === to);
  const creditorIsPlaceholder = toMemberRow && !toMemberRow.hasAccount;
  const allowed = myMemberRow && (myMemberRow.id === to || (creditorIsPlaceholder && myMemberRow.id === from));
  if (!allowed) return err('Only the person owed can record this payment (or the debtor, if the person owed has no account yet)', 403, origin);
  if (!amountMinor || amountMinor <= 0) return err('Amount must be positive', 400, origin);
  const date = String(body.date||'').slice(0,10); if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return err('Date must be YYYY-MM-DD', 400, origin);
  // Guard: payment must not exceed the outstanding simplified suggestion for that pair+currency at this moment (partial allowed, overpayment rejected).
  // MEDIUM FIX, Nov 2026: this used to call full groupDetail() just to
  // check the suggestion — paying for activity, hasAnyExpense and
  // category work that the check never uses — then call groupDetail()
  // AGAIN to return the result. Now the check runs on groupSummary
  // only (balances + simplify, in memory), and only the return call
  // is a full groupDetail. The from/to names come from the members
  // query already made above, not from a detail object.
  const summary = await groupSummary(env, g.id, user.id);
  const byCur = new Map<string, {memberId:string; balance:number}[]>();
  for (const b of summary.balances) { if (!byCur.has(b.currency)) byCur.set(b.currency, []); byCur.get(b.currency)!.push({memberId:b.memberId, balance:b.balance}); }
  let sug: any = null;
  for (const [cur, bals] of byCur) for (const sg of simplify(bals, cur)) if (sg.fromMemberId===from && sg.toMemberId===to && sg.currency===currency) sug = sg;
  if (!sug || amountMinor > sug.amountMinor) return err('Payment exceeds the outstanding amount for this pair and currency', 400, origin);
  const pid = uid();
  await env.DB.batch([
    env.DB.prepare('INSERT INTO payments (id,group_id,from_member_id,to_member_id,amount_minor,currency,date,created_at,created_by_user_id) VALUES (?,?,?,?,?,?,?,?,?)')
      .bind(pid, g.id, from, to, amountMinor, currency, date, nowIso(), user.id),
    activityStmt(env, g.id, myMemberRow?.id || null, user.name, 'payment_recorded', amountMinor, currency, `${summary.members.find((m:any)=>m.id===from)?.name} -> ${summary.members.find((m:any)=>m.id===to)?.name}`, from, to),
  ]);
  // PUSH, Nov 2026: notify the OTHER party to this payment (the debtor
  // if the creditor recorded it, or the creditor if the debtor recorded
  // it in the placeholder case). The actor is never notified about
  // their own payment. Runs after the response (waitUntil).
  if (ctx) {
    const fromMember = (members.results || []).find((m: any) => m.id === from);
    const toMember = (members.results || []).find((m: any) => m.id === to);
    const otherUserIds = [fromMember?.user_id, toMember?.user_id].filter((id: string) => id && id !== user.id);
    const fromName = fromMember?.name || from;
    const toName = toMember?.name || to;
    ctx.waitUntil(notifyUsers(env, otherUserIds, { title: `Payment in ${g.name}`, body: `${user.name} recorded ${formatAmount(amountMinor, currency)} · ${fromName} → ${toName}`, url: `/?group=${g.id}`, tag: `payment-${pid}` }));
  }
  return json(await groupDetail(env, g, user.id), 201, origin);
}
