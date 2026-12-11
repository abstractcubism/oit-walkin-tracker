// The rules for changing a walk-in, shared by the dashboard and the Slack buttons, so both
// behave exactly the same way. Same rules as src/walkins.js in the Node version.

const TICKET_RE = /^[A-Z]{3,6}\d{5,10}$/;
const TICKET_HELP = 'Ticket numbers look like INC0012345 or RITM0012345.';

// '' for blank, the upper-cased ticket if valid, or null if it doesn't look right.
function parseTicket(v) {
  const t = cleanStr(v, 20).toUpperCase();
  if (!t) return '';
  return TICKET_RE.test(t) ? t : null;
}

function userName(email) {
  if (!email) return null;
  const u = Db.find('users', (r) => r.email === email);
  return (u && u.name) || email;
}

// A walk-in as the pages expect it: with its location name and people's names filled in.
function decorate(w) {
  if (!w) return null;
  const loc = Db.byId('locations', w.location_id);
  const out = {};
  Object.keys(w).forEach((k) => { if (k !== '_row') out[k] = w[k]; });
  out.location = loc ? loc.name : '';
  out.claimed_by_name = w.claimed_by ? userName(w.claimed_by) : null;
  out.closed_by_name = w.closed_by ? userName(w.closed_by) : null;
  out.consent_by_name = w.consent_by ? userName(w.consent_by) : null;
  return out;
}

const findWalkin = (id) => Db.byId('walkins', id, RECENT_ROWS) || Db.byId('walkins', id);

// ---------- Activity log ----------
// Rows are only ever added, never edited, and hold no personal details.
const VIEW_QUIET_MINUTES = 10;

function recordEvent(walkinId, action, opts) {
  const o = opts || {};
  Db.insert('events', { walkin_id: Number(walkinId), at: nowIso(), actor: o.actor || null, via: o.via || 'dashboard', action, detail: o.detail == null ? null : String(o.detail) });
}

// Opening a walk-in is logged once per person per 10 minutes. Saving a row to the Sheet takes
// about a second, so the walk-in page doesn't wait for it: the view goes on a short list in the
// shared cache, and that list is saved to the Activity tab before the next change anyone makes
// (so the log stays in order) or by the 5-minute warm job, whichever comes first. The walk-in
// page shows listed views straight away. A note in the cache skips all this on reopens.
const VIEW_QUEUE = 'viewq';

function noteView(walkinId, actor) {
  const c = CacheService.getScriptCache();
  const key = `view:${Number(walkinId)}:${actor}`;
  if (c.get(key)) return;
  const lock = LockService.getScriptLock();
  if (lock.tryLock(5000)) {
    try {
      const q = JSON.parse(c.get(VIEW_QUEUE) || '[]');
      q.push({ walkin_id: Number(walkinId), actor, at: nowIso() });
      c.put(VIEW_QUEUE, JSON.stringify(q), CACHE_SECONDS);
    } finally { lock.releaseLock(); }
  } else {
    Db.locked(() => recordView(walkinId, actor, nowIso())); // very busy: save it now instead
  }
  c.put(key, '1', VIEW_QUIET_MINUTES * 60);
}

// Views waiting to be saved. Read-only; safe outside the lock.
const pendingViews = () => JSON.parse(CacheService.getScriptCache().get(VIEW_QUEUE) || '[]');

// Save waiting views to the Activity tab. Only call while holding the script lock (Db.locked
// does this first thing).
function flushViews() {
  const c = CacheService.getScriptCache();
  const q = JSON.parse(c.get(VIEW_QUEUE) || '[]');
  if (!q.length) return;
  q.forEach((v) => recordView(v.walkin_id, v.actor, v.at));
  c.remove(VIEW_QUEUE);
}

function recordView(walkinId, actor, at) {
  const since = new Date(Date.parse(at) - VIEW_QUIET_MINUTES * 60e3).toISOString();
  const recent = Db.read('events', 400).some((e) => e.walkin_id === Number(walkinId) && e.actor === actor && e.at >= since && e.at <= at);
  if (!recent) Db.insert('events', { walkin_id: Number(walkinId), at, actor, via: 'dashboard', action: 'viewed', detail: null });
}

const CONSENT_TEXT = {
  signed: 'Signed the permission form on the iPad',
  phone: 'Chose to sign the permission form in DocuSign on their phone',
  confirmed: 'Marked the permission form as signed',
};
function describeEvent(e) {
  switch (e.action) {
    case 'checked_in': return 'Checked in on the iPad';
    case 'viewed': return 'Opened this walk-in';
    case 'claimed': return 'Claimed it';
    case 'released': return 'Released the claim';
    case 'assigned': return `Assigned it to ${userName(e.detail)}`;
    case 'ticket': {
      const parts = String(e.detail || '').split('>');
      if (!parts[0]) return `Added ticket ${parts[1]}`;
      if (!parts[1]) return `Removed ticket ${parts[0]}`;
      return `Changed ticket from ${parts[0]} to ${parts[1]}`;
    }
    case 'notes': return 'Edited the notes';
    case 'resolved': return 'Resolved it';
    case 'left':
      if (e.detail === 'self_solved') return e.via === 'ipad' ? 'Said they were all set on the iPad' : 'Marked it fixed by themselves';
      return 'Marked it left / no-show';
    case 'reopened': return 'Reopened it';
    case 'consent': return CONSENT_TEXT[e.detail] || 'Updated the permission form';
    case 'erased': return 'Personal details erased by the retention rule';
    default: return e.action;
  }
}

function activityFor(walkinId) {
  // A walk-in's log starts with its check-in, so the newest events are enough unless that's not in them.
  const id = Number(walkinId);
  let events = Db.read('events', 3000).filter((e) => e.walkin_id === id);
  if (!events.length || events[0].action !== 'checked_in') events = Db.read('events').filter((e) => e.walkin_id === id);
  pendingViews().filter((v) => v.walkin_id === id).forEach((v) => events.push(Object.assign({ id: null, via: 'dashboard', action: 'viewed', detail: null }, v)));
  return events.map((e) => ({
    id: e.id, at: e.at, actor: e.actor, actor_name: e.actor ? userName(e.actor) : null,
    via: e.via, action: e.action, detail: e.detail, text: describeEvent(e),
  }));
}

// ---------- Roles ----------
// consultant < supervisor < admin. Supervisors can do everything except the Admin page.
const ROLES = ['consultant', 'supervisor', 'admin'];
const isSupervisorRole = (role) => role === 'supervisor' || role === 'admin';

// What a consultant may not do: change a walk-in someone else has claimed, assign one, or
// reopen a closed one. Returns an error message, or null if allowed.
function notAllowed(action, w, me, role) {
  if (isSupervisorRole(role)) return null;
  if (action === 'assign' || action === 'reopen') return 'Only a supervisor can do that.';
  if (action !== 'claim' && w.status === 'claimed' && w.claimed_by !== me) return `${userName(w.claimed_by)} has this one. Ask them or a supervisor.`;
  return null;
}

// ---------- Changes ----------
// Apply one action as consultant `me` (their email). Call inside Db.locked.
// Returns {} on success or { code, error }.
function actOn(id, action, me, body, via, role) {
  body = body || {};
  via = via || 'dashboard';
  const w = findWalkin(id);
  if (!w) return { code: 404, error: 'Walk-in not found.' };
  const no = notAllowed(action, w, me, role || 'consultant');
  if (no) return { code: 403, error: no };
  const log = (what, detail) => recordEvent(w.id, what, { actor: me, via, detail });
  const now = nowIso();
  switch (action) {
    case 'claim':
      if (w.status !== 'waiting') {
        const who = userName(w.claimed_by);
        return { code: 409, error: who && w.status === 'claimed' ? `Already claimed by ${who}.` : 'This walk-in is no longer waiting.' };
      }
      Db.update('walkins', w, { status: 'claimed', claimed_by: me, claimed_at: now });
      log('claimed');
      return {};
    case 'assign': {
      // A supervisor hands a walk-in to someone on the consultant list (or takes it over).
      if (['waiting', 'claimed'].indexOf(w.status) < 0) return { code: 409, error: 'This walk-in is already closed.' };
      const to = cleanStr(body.email, 200).toLowerCase();
      if (!Db.find('users', (u) => u.email === to && u.active)) return { code: 400, error: 'Pick someone on the consultant list.' };
      if (w.status === 'claimed' && w.claimed_by === to) return {};
      Db.update('walkins', w, { status: 'claimed', claimed_by: to, claimed_at: now });
      log('assigned', to);
      return {};
    }
    case 'unclaim':
      if (w.status !== 'claimed') return { code: 409, error: 'This walk-in is not claimed.' };
      Db.update('walkins', w, { status: 'waiting', claimed_by: null, claimed_at: null });
      log('released');
      return {};
    case 'update': {
      const fields = {};
      if ('ticket' in body) {
        const t = parseTicket(body.ticket);
        if (t === null) return { code: 400, error: TICKET_HELP };
        fields.ticket = t || null;
      }
      if ('notes' in body) fields.notes = cleanStr(body.notes, 2000) || null;
      Object.keys(fields).forEach((k) => { if (fields[k] === w[k]) delete fields[k]; });
      if ('ticket' in fields) log('ticket', `${w.ticket || ''}>${fields.ticket || ''}`);
      if ('notes' in fields) log('notes');
      if (Object.keys(fields).length) Db.update('walkins', w, fields);
      return {};
    }
    case 'resolve':
      if (['waiting', 'claimed'].indexOf(w.status) < 0) return { code: 409, error: 'This walk-in is already closed.' };
      if (appConfig().requireTicket && !w.ticket) return { code: 400, error: 'Add the ServiceNow ticket number first.' };
      Db.update('walkins', w, { status: 'resolved', closed_at: now, closed_by: me, claimed_by: w.claimed_by || me, claimed_at: w.claimed_at || now });
      log('resolved');
      return {};
    case 'left': {
      if (['waiting', 'claimed'].indexOf(w.status) < 0) return { code: 409, error: 'This walk-in is already closed.' };
      const reason = body.reason === 'self_solved' ? 'self_solved' : null;
      Db.update('walkins', w, { status: 'left', close_reason: reason, closed_at: now, closed_by: me });
      log('left', reason);
      return {};
    }
    case 'consent':
      if (['signed', 'confirmed'].indexOf(w.consent) >= 0) return { code: 409, error: 'The permission form is already signed.' };
      Db.update('walkins', w, { consent: 'confirmed', consent_at: now, consent_by: me });
      log('consent', 'confirmed');
      return {};
    case 'reopen':
      if (['resolved', 'left'].indexOf(w.status) < 0) return { code: 409, error: 'This walk-in is still open.' };
      Db.update('walkins', w, { status: w.claimed_by ? 'claimed' : 'waiting', closed_at: null, closed_by: null, close_reason: null });
      log('reopened');
      return {};
    default:
      return { code: 404, error: 'Unknown action.' };
  }
}

// ---------- Retention ----------
// Erases personal details from closed walk-ins older than RETENTION_DAYS. Counts, times,
// locations, issue types and ticket numbers stay, so reports still work. (Google Sheets keeps
// version history, so the owner should also limit who can open the Sheet.)
function purgeOld() {
  const days = appConfig().retentionDays;
  if (!days || days <= 0) return 0;
  const cutoff = new Date(Date.now() - days * 24 * 3600e3).toISOString();
  const erased = Db.locked(() => {
    const stamp = nowIso();
    const hits = Db.read('walkins').filter((w) => w.created_at < cutoff && !w.purged_at && (w.status === 'resolved' || w.status === 'left'));
    hits.forEach((w) => {
      Db.update('walkins', w, { netid: null, name: null, email: null, description: null, notes: null, purged_at: stamp });
      recordEvent(w.id, 'erased', { via: 'system' });
    });
    return hits;
  });
  erased.forEach((w) => slackRefresh(w.id));
  return erased.length;
}
