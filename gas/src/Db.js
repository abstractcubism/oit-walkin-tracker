// Storage: one Google Sheet, one tab per table. Row 1 is the header; the app owns these tabs
// (they're protected so only the script's owner can edit them).
//
// Every value is stored as plain text, so NetIDs and ticket numbers keep their exact form.
// Reads are cached for the length of one request; every write happens inside the script lock,
// so two consultants can never claim the same walk-in.

const TABLES = {
  walkins: {
    tab: 'Walk-ins',
    cols: ['id', 'created_at', 'location_id', 'device_id', 'netid', 'name', 'email', 'issue_type', 'description',
      'status', 'claimed_by', 'claimed_at', 'ticket', 'notes', 'closed_at', 'closed_by', 'close_reason',
      'consent', 'consent_at', 'consent_by', 'slack_status', 'slack_tries', 'slack_channel', 'slack_ts', 'purged_at'],
    nums: ['id', 'location_id', 'device_id', 'slack_tries'],
  },
  events: { tab: 'Activity', cols: ['id', 'walkin_id', 'at', 'actor', 'via', 'action', 'detail'], nums: ['id', 'walkin_id'] },
  users: { tab: 'Consultants', cols: ['email', 'name', 'role', 'active', 'slack_user_id', 'created_at'], nums: ['active'] },
  locations: { tab: 'Locations', cols: ['id', 'name', 'campus', 'active'], nums: ['id', 'active'] },
  issues: {
    tab: 'Issue buttons',
    cols: ['id', 'label', 'sort', 'active', 'options', 'help_url', 'help_title', 'option_help'],
    nums: ['id', 'sort', 'active'],
  },
  devices: {
    tab: 'Devices',
    cols: ['id', 'kind', 'location_id', 'token_hash', 'created_by', 'created_at', 'last_seen', 'revoked_at'],
    nums: ['id', 'location_id'],
  },
  settings: { tab: 'Settings', cols: ['key', 'value'], nums: [] },
};

// The queue, the TV and Slack only look at the newest walk-ins. Older ones still open are rare
// (they'd be from an earlier day); reports read the whole tab.
const RECENT_ROWS = 600;

const Db = (() => {
  let book = null;
  const mem = {}; // table name -> rows, for this request only

  function spreadsheet() {
    if (book) return book;
    const id = PropertiesService.getScriptProperties().getProperty('SPREADSHEET_ID');
    book = id ? SpreadsheetApp.openById(id) : SpreadsheetApp.getActiveSpreadsheet();
    if (!book) throw new Error('No spreadsheet. Set the SPREADSHEET_ID script property, or create the script from the Sheet.');
    return book;
  }

  function sheet(name) {
    const t = TABLES[name];
    const sh = spreadsheet().getSheetByName(t.tab);
    if (!sh) throw new Error(`The "${t.tab}" tab is missing. Run setupApp once from the script editor.`);
    return sh;
  }

  function toRow(name, values, rowNumber) {
    const t = TABLES[name];
    const o = { _row: rowNumber };
    t.cols.forEach((c, i) => {
      const v = values[i];
      if (v === '' || v == null) o[c] = null;
      else if (t.nums.indexOf(c) >= 0) o[c] = Number(v);
      else o[c] = String(v);
    });
    return o;
  }

  function toValues(name, o) {
    return TABLES[name].cols.map((c) => (o[c] == null ? '' : String(o[c])));
  }

  // Whole table (or only its newest `recent` rows), as objects with a hidden _row number.
  function read(name, recent) {
    const key = recent ? `${name}:${recent}` : name;
    if (mem[name]) return recent ? mem[name].slice(-recent) : mem[name];
    if (mem[key]) return mem[key];
    const sh = sheet(name);
    const last = sh.getLastRow();
    const width = TABLES[name].cols.length;
    let rows = [];
    if (last >= 2) {
      const first = recent ? Math.max(2, last - recent + 1) : 2;
      rows = sh.getRange(first, 1, last - first + 1, width).getValues().map((v, i) => toRow(name, v, first + i));
    }
    mem[key] = rows;
    return rows;
  }

  const forget = (name) => Object.keys(mem).forEach((k) => { if (k === name || k.indexOf(name + ':') === 0) delete mem[k]; });

  function write(name, rowNumber, o) {
    const values = [toValues(name, o)];
    sheet(name).getRange(rowNumber, 1, 1, values[0].length).setNumberFormat('@').setValues(values);
  }

  // Ids only ever grow, and new rows go at the bottom, so the next id is the last row's id + 1.
  function nextId(name) {
    const sh = sheet(name);
    const last = sh.getLastRow();
    if (last < 2) return 1;
    return Number(sh.getRange(last, 1).getValue() || 0) + 1;
  }

  function insert(name, o) {
    const t = TABLES[name];
    const row = Object.assign({}, o);
    if (t.cols[0] === 'id') row.id = nextId(name);
    const sh = sheet(name);
    const at = sh.getLastRow() + 1;
    write(name, at, row);
    forget(name);
    row._row = at;
    return row;
  }

  // Change some fields of one row (as read earlier in this same locked request).
  function update(name, row, fields) {
    Object.assign(row, fields);
    write(name, row._row, row);
    forget(name);
    return row;
  }

  const find = (name, pred, recent) => read(name, recent).filter(pred)[0] || null;
  const byId = (name, id, recent) => find(name, (r) => r.id === Number(id), recent);

  // Run fn while holding the script lock: one change at a time, across everyone.
  function locked(fn) {
    const lock = LockService.getScriptLock();
    if (!lock.tryLock(20000)) throw new Error('The app is busy. Try again in a moment.');
    try {
      Object.keys(mem).forEach((k) => delete mem[k]); // re-read inside the lock
      const out = fn();
      SpreadsheetApp.flush();
      return out;
    } finally {
      lock.releaseLock();
    }
  }

  function getSetting(key, fallback) {
    const r = find('settings', (s) => s.key === key);
    return r ? (r.value == null ? '' : r.value) : fallback;
  }
  function setSetting(key, value) {
    const r = find('settings', (s) => s.key === key);
    if (r) update('settings', r, { value: String(value) });
    else insert('settings', { key, value: String(value) });
  }

  // Creates any missing tab with its header row, as plain text, protected from hand edits.
  function ensureTabs() {
    const ss = spreadsheet();
    Object.keys(TABLES).forEach((name) => {
      const t = TABLES[name];
      let sh = ss.getSheetByName(t.tab);
      if (!sh) sh = ss.insertSheet(t.tab);
      const header = sh.getRange(1, 1, 1, t.cols.length);
      header.setNumberFormat('@').setValues([t.cols]).setFontWeight('bold');
      sh.setFrozenRows(1);
      if (sh.getMaxColumns() > t.cols.length) sh.deleteColumns(t.cols.length + 1, sh.getMaxColumns() - t.cols.length);
      sh.getRange(1, 1, sh.getMaxRows(), t.cols.length).setNumberFormat('@');
      const p = sh.getProtections(SpreadsheetApp.ProtectionType.SHEET)[0] || sh.protect();
      p.setDescription('Written by the OIT walk-in tracker. Change things on the Admin page instead.');
      const me = Session.getEffectiveUser();
      p.addEditor(me);
      const others = p.getEditors().filter((u) => u.getEmail() !== me.getEmail());
      if (others.length) p.removeEditors(others);
      if (p.canDomainEdit()) p.setDomainEdit(false);
    });
  }

  // Start of a request: forget anything read before (Apps Script normally starts fresh anyway).
  const resetCache = () => Object.keys(mem).forEach((k) => delete mem[k]);

  return { read, insert, update, find, byId, locked, getSetting, setSetting, ensureTabs, spreadsheet, forget, resetCache };
})();

const nowIso = () => new Date().toISOString();
const cleanStr = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const parseOptionsList = (s) => String(s || '').split(',').map((x) => x.trim()).filter(Boolean);
function parseOptionHelpMap(s, options) {
  let o = {};
  try { o = JSON.parse(s || '{}') || {}; } catch (e) { /* bad JSON counts as none */ }
  const out = {};
  (options || []).forEach((k) => { if (o[k] && o[k].url) out[k] = { url: o[k].url, title: o[k].title || '' }; });
  return out;
}
const isOtherOption = (o) => /^other$/i.test(String(o || '').trim());
