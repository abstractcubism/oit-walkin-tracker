// Activity log: who opened or changed each walk-in, and when.
//
// Every change goes through here (dashboard, Slack Claim box, the iPad, the retention rule), and
// is written in the same database transaction as the change itself, so the log can't miss one.
// Rows are only ever added, never edited or deleted, and none of them hold the walk-in's personal
// details (no NetID, name, description or note text), so the retention rule doesn't need to touch them.
const { db, now } = require('./db');

db.exec(`
CREATE TABLE IF NOT EXISTS walkin_events (
  id         INTEGER PRIMARY KEY,
  walkin_id  INTEGER NOT NULL REFERENCES walkins(id),
  at         TEXT NOT NULL,
  actor      TEXT,          -- consultant's email; NULL for the iPad and the retention rule
  via        TEXT NOT NULL, -- dashboard | slack | ipad | system
  action     TEXT NOT NULL,
  detail     TEXT
);
CREATE INDEX IF NOT EXISTS walkin_events_walkin ON walkin_events(walkin_id, id);
`);

// Opening the same walk-in again within this many minutes (or right after changing it) isn't logged
// again, so a page refresh doesn't fill the log.
const VIEW_QUIET_MINUTES = 10;

const insert = db.prepare('INSERT INTO walkin_events (walkin_id, at, actor, via, action, detail) VALUES (?, ?, ?, ?, ?, ?)');

function record(walkinId, action, { actor = null, via = 'dashboard', detail = null } = {}) {
  insert.run(Number(walkinId), now(), actor, via, action, detail == null ? null : String(detail));
}

function viewed(walkinId, actor) {
  const since = new Date(Date.now() - VIEW_QUIET_MINUTES * 60e3).toISOString();
  const recent = db.prepare('SELECT 1 FROM walkin_events WHERE walkin_id = ? AND actor = ? AND at >= ? LIMIT 1').get(Number(walkinId), actor, since);
  if (!recent) record(walkinId, 'viewed', { actor });
}

// One plain sentence per event, shared by the walk-in page and the Sheet's Activity tab.
const CONSENT = {
  signed: 'Signed the permission form on the iPad',
  phone: 'Chose to sign the permission form in DocuSign on their phone',
  confirmed: 'Marked the permission form as signed',
};
function describe(e) {
  switch (e.action) {
    case 'checked_in': return 'Checked in on the iPad';
    case 'viewed': return 'Opened this walk-in';
    case 'claimed': return 'Claimed it';
    case 'released': return 'Released the claim';
    case 'assigned': {
      const u = db.prepare('SELECT name FROM users WHERE email = ?').get(e.detail);
      return `Assigned it to ${(u && u.name) || e.detail}`;
    }
    case 'ticket': {
      const [from, to] = String(e.detail || '').split('>');
      if (!from) return `Added ticket ${to}`;
      if (!to) return `Removed ticket ${from}`;
      return `Changed ticket from ${from} to ${to}`;
    }
    case 'notes': return 'Edited the notes';
    case 'resolved': return 'Resolved it';
    case 'left':
      if (e.detail === 'self_solved') return e.via === 'ipad' ? 'Said they were all set on the iPad' : 'Marked it fixed by themselves';
      return 'Marked it left / no-show';
    case 'reopened': return 'Reopened it';
    case 'consent': return CONSENT[e.detail] || 'Updated the permission form';
    case 'erased': return 'Personal details erased by the retention rule';
    default: return e.action;
  }
}

const VIA = { slack: 'Slack', ipad: 'iPad', system: 'Automatic', dashboard: 'Dashboard' };

function list(walkinId) {
  return db.prepare(`SELECT e.id, e.at, e.actor, u.name AS actor_name, e.via, e.action, e.detail
    FROM walkin_events e LEFT JOIN users u ON u.email = e.actor WHERE e.walkin_id = ? ORDER BY e.id`).all(Number(walkinId))
    .map((e) => ({ ...e, text: describe(e) }));
}

module.exports = { record, viewed, list, describe, VIA, VIEW_QUIET_MINUTES };
