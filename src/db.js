const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const config = require('./config');

fs.mkdirSync(path.dirname(path.resolve(config.dbPath)), { recursive: true });
const db = new DatabaseSync(config.dbPath);
db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  email       TEXT PRIMARY KEY,
  name        TEXT,
  role        TEXT NOT NULL DEFAULT 'consultant' CHECK (role IN ('consultant','supervisor','admin')),
  active      INTEGER NOT NULL DEFAULT 1,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash  TEXT PRIMARY KEY,
  email       TEXT NOT NULL,
  expires_at  TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS locations (
  id      INTEGER PRIMARY KEY,
  name    TEXT NOT NULL UNIQUE,
  active  INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS issue_types (
  id      INTEGER PRIMARY KEY,
  label   TEXT NOT NULL UNIQUE,
  sort    INTEGER NOT NULL DEFAULT 100,
  active  INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS devices (
  id          INTEGER PRIMARY KEY,
  token_hash  TEXT NOT NULL UNIQUE,
  location_id INTEGER NOT NULL REFERENCES locations(id),
  created_by  TEXT NOT NULL,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  last_seen   TEXT,
  revoked_at  TEXT
);
CREATE TABLE IF NOT EXISTS walkins (
  id            INTEGER PRIMARY KEY,
  location_id   INTEGER NOT NULL REFERENCES locations(id),
  device_id     INTEGER REFERENCES devices(id),
  netid         TEXT,
  name          TEXT,
  email         TEXT,
  issue_type    TEXT,
  description   TEXT,
  status        TEXT NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting','claimed','resolved','left')),
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  claimed_by    TEXT,
  claimed_at    TEXT,
  ticket        TEXT,
  notes         TEXT,
  closed_at     TEXT,
  closed_by     TEXT,
  slack_status  TEXT NOT NULL DEFAULT 'pending' CHECK (slack_status IN ('pending','sent','failed','off')),
  slack_tries   INTEGER NOT NULL DEFAULT 0,
  purged_at     TEXT
);
CREATE INDEX IF NOT EXISTS walkins_status ON walkins(status);
CREATE INDEX IF NOT EXISTS walkins_created ON walkins(created_at);
`);

// OIT walk-in locations in New Brunswick, as [name, campus].
const LOCATIONS = [
  ['Help Desk', 'Busch'], ['ARC', 'Busch'],
  ['Academic Building', 'College Ave'], ['Alexander Library', 'College Ave'],
  ['Loree', 'Cook/Douglass'],
  ['Tillett', 'Livingston'],
];
try { db.exec('ALTER TABLE locations ADD COLUMN campus TEXT'); } catch { /* already there */ }
// First run: seed sensible defaults. Admins can change them on the Admin page.
if (db.prepare('SELECT COUNT(*) AS n FROM locations').get().n === 0) {
  const ins = db.prepare('INSERT INTO locations (name, campus) VALUES (?, ?)');
  LOCATIONS.forEach(([n, c]) => ins.run(n, c));
}
if (db.prepare('SELECT COUNT(*) AS n FROM issue_types').get().n === 0) {
  const ins = db.prepare('INSERT INTO issue_types (label, sort) VALUES (?, ?)');
  // Seven buttons plus the built-in "Something else" fills the iPad's 2-column grid evenly.
  ['Duo / 2FA', 'NetID Password', 'Wi-Fi', 'Canvas', 'Printing', 'Software', 'Laptop / Hardware']
    .forEach((l, i) => ins.run(l, (i + 1) * 10));
}
// Optional sub-choices for an issue button, comma-separated (e.g. Wi-Fi -> eduroam, RUatHome).
try { db.exec('ALTER TABLE issue_types ADD COLUMN options TEXT'); } catch { /* already there */ }

db.exec('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT)');
// Button names Leah tidied up (Dec 2026). Renames untouched buttons and the walk-ins already
// logged under them (e.g. "Software install · Adobe" -> "Software · Adobe"), so reports, the
// Sheet and Slack all show one name per issue. A button an admin renamed is left alone.
if (!db.prepare("SELECT 1 FROM meta WHERE key = 'issue_labels_v3'").get()) {
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const [from, to] of [['NetID password', 'NetID Password'], ['Software install', 'Software'], ['Laptop / hardware', 'Laptop / Hardware']]) {
      if (db.prepare('SELECT 1 FROM issue_types WHERE label = ?').get(to)) continue;
      if (!db.prepare('UPDATE issue_types SET label = ? WHERE label = ?').run(to, from).changes) continue;
      db.prepare('UPDATE walkins SET issue_type = ? WHERE issue_type = ?').run(to, from);
      const prefix = from + ' · ';
      db.prepare('UPDATE walkins SET issue_type = ? || substr(issue_type, ?) WHERE substr(issue_type, 1, ?) = ?')
        .run(to + ' · ', prefix.length + 1, prefix.length, prefix);
    }
    db.prepare("INSERT INTO meta (key, value) VALUES ('issue_labels_v3', '1')").run();
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
}
// Databases created before Nov 2026 had an "Email" button in the defaults; hide it if untouched.
if (!db.prepare("SELECT 1 FROM meta WHERE key = 'drop_email_default'").get()) {
  db.prepare("UPDATE issue_types SET active = 0 WHERE label = 'Email' AND sort = 40").run();
  db.prepare("INSERT INTO meta (key, value) VALUES ('drop_email_default', '1')").run();
}
if (!db.prepare("SELECT 1 FROM meta WHERE key = 'location_campus'").get()) {
  const set = db.prepare('UPDATE locations SET campus = ? WHERE name = ? AND campus IS NULL');
  set.run('Busch', 'Help Desk'); set.run('Busch', 'ARC'); set.run('College Ave', 'Academic Building');
  db.prepare("INSERT INTO meta (key, value) VALUES ('location_campus', '1')").run();
}
// Older databases: add the full location list and use the short "College Ave" campus name.
if (!db.prepare("SELECT 1 FROM meta WHERE key = 'locations_v2'").get()) {
  db.prepare("UPDATE locations SET campus = 'College Ave' WHERE campus = 'College Avenue'").run();
  const add = db.prepare('INSERT INTO locations (name, campus) SELECT ?, ? WHERE NOT EXISTS (SELECT 1 FROM locations WHERE lower(name) = lower(?))');
  LOCATIONS.forEach(([n, c]) => add.run(n, c, n));
  db.prepare("INSERT INTO meta (key, value) VALUES ('locations_v2', '1')").run();
}
if (!db.prepare("SELECT 1 FROM meta WHERE key = 'wifi_options'").get()) {
  db.prepare("UPDATE issue_types SET options = 'eduroam,RUatHome' WHERE label = 'Wi-Fi' AND options IS NULL").run();
  db.prepare("INSERT INTO meta (key, value) VALUES ('wifi_options', '1')").run();
}

// A linked device is either a check-in iPad ('kiosk') or a read-only TV queue screen ('display').
try { db.exec("ALTER TABLE devices ADD COLUMN kind TEXT NOT NULL DEFAULT 'kiosk'"); } catch { /* already there */ }

// Slack bot mode: where each walk-in was posted (so the post can be updated), and whether the
// post needs refreshing. Users can be linked to their Slack member ID.
for (const sql of [
  'ALTER TABLE walkins ADD COLUMN slack_channel TEXT',
  'ALTER TABLE walkins ADD COLUMN slack_ts TEXT',
  'ALTER TABLE walkins ADD COLUMN slack_sync INTEGER NOT NULL DEFAULT 0',
  'ALTER TABLE users ADD COLUMN slack_user_id TEXT',
]) {
  try { db.exec(sql); } catch { /* already there */ }
}

// Optional self-help page per issue button. When set, the iPad's confirmation screen shows a
// QR code for it ("While you wait, you can try this"). Only for issues people can fix themselves.
try { db.exec('ALTER TABLE issue_types ADD COLUMN help_url TEXT'); } catch { /* already there */ }
try { db.exec('ALTER TABLE issue_types ADD COLUMN help_title TEXT'); } catch { /* already there */ }
// Why a walk-in closed as 'left': NULL (left / no-show) or 'self_solved' (fixed it themselves).
try { db.exec('ALTER TABLE walkins ADD COLUMN close_reason TEXT'); } catch { /* already there */ }
// Starter self-help links (official Rutgers pages, checked Nov 2026). Admins can change or clear them.
if (!db.prepare("SELECT 1 FROM meta WHERE key = 'help_links_v1'").get()) {
  const set = db.prepare("UPDATE issue_types SET help_url = ?, help_title = ? WHERE label = ? AND help_url IS NULL");
  set.run('https://netid.rutgers.edu/displayForgottenPasswordForm.htm', 'Reset a forgotten NetID password', 'NetID Password');
  set.run('https://it.rutgers.edu/eduroam/', 'Set up eduroam Wi-Fi on your device', 'Wi-Fi');
  db.prepare("INSERT INTO meta (key, value) VALUES ('help_links_v1', '1')").run();
}
// Self-help link per sub-choice, e.g. a different QR code for eduroam and RUatHome.
// JSON: { "eduroam": { "url": "https://...", "title": "..." } }. Used before the button's own link.
try { db.exec('ALTER TABLE issue_types ADD COLUMN option_help TEXT'); } catch { /* already there */ }
// Rutgers IT Help knowledge base articles Leah picked (Nov 30 2026). Only replaces links that are
// still blank or still the v1 starters, so anything an admin set stays as it is.
if (!db.prepare("SELECT 1 FROM meta WHERE key = 'help_links_v2'").get()) {
  const kb = (id) => `https://ithelp.rutgers.edu/sp?id=kb_article_view&sys_kb_id=${id}`;
  const set = db.prepare(`UPDATE issue_types SET help_url = ?, help_title = ?
                          WHERE label = ? AND (help_url IS NULL OR help_url = '' OR help_url = ?)`);
  set.run(kb('768b57413bbbc310d2a63b44c3e45aff'), 'Add, remove or rename your Duo devices', 'Duo / 2FA', '');
  set.run(kb('8055e0853b168310c1df4d0864e45a84'), 'Reset a forgotten NetID password', 'NetID Password',
    'https://netid.rutgers.edu/displayForgottenPasswordForm.htm');
  set.run(kb('497df66bfbba0390b99ef5bef4efdcda'), 'Print from a laptop or mobile device', 'Printing', '');
  // Wi-Fi gets one article per network instead of one for the whole button.
  db.prepare(`UPDATE issue_types SET help_url = NULL, help_title = NULL, option_help = ?
              WHERE label = 'Wi-Fi' AND option_help IS NULL AND (help_url IS NULL OR help_url = 'https://it.rutgers.edu/eduroam/')`)
    .run(JSON.stringify({
      eduroam: { url: kb('f9348a043be8df50c1df4d0864e45ad8'), title: 'Connect to eduroam' },
      RUatHome: { url: kb('ec759eeb93ec1f101eefb2d97bba1019'), title: 'Connect your devices to RUatHome' },
    }));
  // Software: quick choices for the common ones. "Other" asks them to type which software.
  db.prepare("UPDATE issue_types SET options = 'Microsoft,Adobe,Zoom,Other' WHERE label = 'Software' AND (options IS NULL OR options = '')").run();
  db.prepare("INSERT INTO meta (key, value) VALUES ('help_links_v2', '1')").run();
}

// Software remediation consent, the last step of check-in. Walk-ins scan a QR code and sign the
// official DocuSign form on their phone ('phone'); a consultant marks it signed after checking
// ('confirmed'). NULL = never answered. 'signed' and consent_name/_text/_sig are from the
// earlier on-iPad signature and are no longer written; retention still erases them.
for (const col of ['consent TEXT', 'consent_name TEXT', 'consent_text TEXT', 'consent_sig TEXT', 'consent_at TEXT', 'consent_by TEXT']) {
  try { db.exec(`ALTER TABLE walkins ADD COLUMN ${col}`); } catch { /* already there */ }
}

// Small key/value settings kept in meta, editable on the Admin page.
const getSetting = (key, fallback) => {
  const r = db.prepare('SELECT value FROM meta WHERE key = ?').get(key);
  return r ? r.value : fallback;
};
const setSetting = (key, value) => db.prepare(`INSERT INTO meta (key, value) VALUES (?, ?)
  ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(key, String(value));

// "Wi-Fi" + "eduroam,RUatHome" -> ['eduroam', 'RUatHome']
const parseOptions = (s) => String(s || '').split(',').map((x) => x.trim()).filter(Boolean);
// Per-sub-choice self-help links, kept only for choices the button still has.
const parseOptionHelp = (s, options) => {
  let o = {};
  try { o = JSON.parse(s || '{}') || {}; } catch { /* bad JSON counts as none */ }
  return Object.fromEntries((options || []).filter((k) => o[k] && o[k].url).map((k) => [k, { url: o[k].url, title: o[k].title || '' }]));
};
// A sub-choice named "Other" needs them to type what it is (e.g. which software).
const isOtherOption = (o) => /^other$/i.test(String(o || '').trim());

// Supervisor role (Dec 2026): everything except the Admin page. Older databases only allowed
// consultant/admin, so the users table is rebuilt once with the wider rule.
if (!db.prepare("SELECT 1 FROM meta WHERE key = 'role_supervisor'").get()) {
  const sql = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'users'").get().sql;
  db.exec('BEGIN IMMEDIATE');
  try {
    if (!sql.includes("'supervisor'")) {
      db.exec('ALTER TABLE users RENAME TO users_old');
      db.exec(sql.replace("CHECK (role IN ('consultant','admin'))", "CHECK (role IN ('consultant','supervisor','admin'))").replace(/^CREATE TABLE "?users_old"?/, 'CREATE TABLE users').replace(/^CREATE TABLE users_old/, 'CREATE TABLE users'));
      db.exec('INSERT INTO users SELECT * FROM users_old');
      db.exec('DROP TABLE users_old');
    }
    db.prepare("INSERT INTO meta (key, value) VALUES ('role_supervisor', '1')").run();
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
}

// Roles, lowest to highest. Supervisors can do everything except the Admin page.
const ROLES = ['consultant', 'supervisor', 'admin'];
const isSupervisor = (role) => role === 'supervisor' || role === 'admin';

const now = () => new Date().toISOString();

// Run fn inside a transaction. Nested calls join the outer transaction.
let txDepth = 0;
function tx(fn) {
  if (txDepth > 0) return fn();
  db.exec('BEGIN IMMEDIATE');
  txDepth++;
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  } finally {
    txDepth--;
  }
}

module.exports = { ROLES, isSupervisor, db, now, tx, parseOptions, parseOptionHelp, isOtherOption, getSetting, setSetting };
