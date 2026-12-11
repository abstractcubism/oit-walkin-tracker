// Storage: one Google Sheet, one tab per table. Row 1 is the header; the app owns these tabs
// (they're protected so only the script's owner can edit them).
//
// Every value is stored as plain text, so NetIDs and ticket numbers keep their exact form.
// Every write happens inside the script lock, so two consultants can never claim the same walk-in.
//
// Speed: reading a tab takes a few hundred milliseconds, and the queue asks every few seconds
// from every open screen. So the small tabs and the newest walk-ins are also kept in Apps
// Script's cache (shared by everyone, much faster than the Sheet). Each tab has a version number
// in the cache; any change bumps it once the change is saved, so nobody is served old rows.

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
// Tabs kept in the shared cache. The walk-ins and activity tabs can be large, so only their
// newest rows are (whole-tab reads, for reports and old walk-ins, go to the Sheet).
const CACHED = { users: true, locations: true, issues: true, devices: true, settings: true, walkins: true, events: true };
const BIG = { walkins: true, events: true };
const CACHE_SECONDS = 6 * 3600;

const Db = (() => {
  let book = null;
  const mem = {}; // table name -> rows, for this request only
  const dirty = {}; // tabs changed in this request, whose cache version is bumped once saved
  const vers = {}; // table name -> cache version, looked up once per request
  let inLock = false;

  // ---------- Shared cache ----------
  const cache = () => CacheService.getScriptCache();
  function version(name) {
    if (vers[name]) return vers[name];
    const c = cache();
    let v = c.get('v:' + name);
    if (!v) { v = Utilities.getUuid().slice(0, 8); c.put('v:' + name, v, CACHE_SECONDS); }
    vers[name] = v;
    return v;
  }

  // Each cache trip takes tens of milliseconds, so a request that needs several tabs gets them
  // all in two trips (their versions, then their rows) instead of two trips per tab.
  // want: table names, or 'walkins:600' for a table's newest rows. Anything not in the cache is
  // left for read() to fetch from the Sheet as usual.
  function prime(want) {
    const list = want.map((w) => { const [name, n] = String(w).split(':'); return { name, recent: n ? Number(n) : 0, key: w }; })
      .filter((x) => CACHED[x.name] && (!BIG[x.name] || x.recent) && !dirty[x.name] && !mem[x.key] && !mem[x.name]);
    if (!list.length) return;
    const c = cache();
    const names = list.map((x) => x.name).filter((n, i, a) => a.indexOf(n) === i && !vers[n]);
    if (names.length) {
      const got = c.getAll(names.map((n) => 'v:' + n));
      const fresh = {};
      names.forEach((n) => {
        vers[n] = got['v:' + n] || (fresh['v:' + n] = Utilities.getUuid().slice(0, 8));
      });
      if (Object.keys(fresh).length) c.putAll(fresh, CACHE_SECONDS);
    }
    const ckeys = list.map((x) => `t:${x.key}:${vers[x.name]}`);
    const heads = c.getAll(ckeys);
    list.forEach((x, i) => {
      const head = heads[ckeys[i]];
      if (head == null) return;
      if (head.indexOf('parts:') !== 0) mem[x.key] = JSON.parse(head);
      else { const hit = cacheGet(ckeys[i]); if (hit) mem[x.key] = hit; }
    });
  }
  // Values over 100 KB don't fit in one cache entry, so big ones are split.
  function cacheGet(key) {
    const c = cache();
    const head = c.get(key);
    if (head == null) return null;
    if (head.indexOf('parts:') !== 0) return JSON.parse(head);
    const n = Number(head.slice(6));
    const keys = Array.from({ length: n }, (_, i) => `${key}#${i}`);
    const got = c.getAll(keys);
    if (keys.some((k) => got[k] == null)) return null;
    return JSON.parse(keys.map((k) => got[k]).join(''));
  }
  function cachePut(key, value) {
    const s = JSON.stringify(value);
    const c = cache();
    const SIZE = 90000;
    try {
      if (s.length <= SIZE) return c.put(key, s, CACHE_SECONDS);
      const parts = {};
      for (let i = 0; i * SIZE < s.length; i++) parts[`${key}#${i}`] = s.slice(i * SIZE, (i + 1) * SIZE);
      c.putAll(parts, CACHE_SECONDS);
      c.put(key, 'parts:' + Object.keys(parts).length, CACHE_SECONDS);
    } catch (e) { /* too big or cache busy: just read the Sheet next time */ }
  }
  function bumpVersions() {
    const names = Object.keys(dirty);
    if (!names.length) return;
    const c = cache();
    const next = {};
    names.forEach((n) => { next['v:' + n] = vers[n] = Utilities.getUuid().slice(0, 8); delete dirty[n]; });
    c.putAll(next, CACHE_SECONDS);
  }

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
    const useCache = CACHED[name] && (!BIG[name] || recent) && !dirty[name];
    const ckey = useCache ? `t:${key}:${version(name)}` : null;
    if (ckey) {
      const hit = cacheGet(ckey);
      if (hit) { mem[key] = hit; return hit; }
    }
    const sh = sheet(name);
    const last = sh.getLastRow();
    const width = TABLES[name].cols.length;
    let rows = [];
    if (last >= 2) {
      const first = recent ? Math.max(2, last - recent + 1) : 2;
      rows = sh.getRange(first, 1, last - first + 1, width).getValues().map((v, i) => toRow(name, v, first + i));
    }
    mem[key] = rows;
    if (ckey) cachePut(ckey, rows);
    return rows;
  }

  const forget = (name) => Object.keys(mem).forEach((k) => { if (k === name || k.indexOf(name + ':') === 0) delete mem[k]; });

  // Each call to the Sheet is a trip to Google, so sizes learned once are kept for the request.
  const maxRows = {};
  const lastRows = {};

  function write(name, rowNumber, o) {
    const values = [toValues(name, o)];
    const sh = sheet(name);
    // Tabs start with 1,000 rows; add room (as plain text) when they fill up. Only new rows
    // (past the last one) can need it, so updates skip the check.
    if (rowNumber > (lastRows[name] || 0)) {
      const max = maxRows[name] || (maxRows[name] = sh.getMaxRows());
      if (rowNumber > max) {
        sh.insertRowsAfter(max, Math.max(500, rowNumber - max));
        maxRows[name] = sh.getMaxRows();
        sh.getRange(max + 1, 1, maxRows[name] - max, values[0].length).setNumberFormat('@');
      }
    }
    sh.getRange(rowNumber, 1, 1, values[0].length).setValues(values);
    dirty[name] = true;
    if (!inLock) { SpreadsheetApp.flush(); bumpVersions(); }
  }

  // Ids only ever grow, and new rows go at the bottom, so the next id is the last row's id + 1.
  // The last row and its id are asked of the Sheet once per locked request, then counted here.
  const lastIds = {};
  function insert(name, o) {
    const t = TABLES[name];
    const row = Object.assign({}, o);
    const sh = sheet(name);
    if (!(name in lastRows)) lastRows[name] = sh.getLastRow();
    const at = lastRows[name] + 1;
    if (t.cols[0] === 'id') {
      if (!(name in lastIds)) lastIds[name] = at > 2 ? Number(sh.getRange(at - 1, 1).getValue() || 0) : 0;
      row.id = lastIds[name] + 1;
      lastIds[name] = row.id;
    }
    write(name, at, row);
    lastRows[name] = at;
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
    inLock = true;
    try {
      // Re-read inside the lock, versions too, so a change someone saved a moment ago is seen.
      resetCache();
      flushViews(); // walk-in views waiting in the cache go first, so the log stays in order
      return fn();
    } finally {
      // Only now are the changes in the Sheet, so only now may others re-read them into the cache.
      try { SpreadsheetApp.flush(); bumpVersions(); } finally {
        inLock = false;
        lock.releaseLock();
      }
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
  const resetCache = () => [mem, vers, maxRows, lastRows, lastIds].forEach((o) => Object.keys(o).forEach((k) => delete o[k]));

  return { read, prime, version, cacheGet, cachePut, insert, update, find, byId, locked, getSetting, setSetting, ensureTabs, spreadsheet, forget, resetCache };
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
