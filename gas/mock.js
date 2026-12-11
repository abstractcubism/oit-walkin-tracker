// A small stand-in for Apps Script, so the Apps Script version can be tested and tried on a
// laptop without deploying: an in-memory spreadsheet, script properties, lock, cache, and a
// fake UrlFetchApp. Used by test/gas.test.js and gas/dev.js. Not part of the deployed app.
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const crypto = require('crypto');

function makeSheet(name) {
  const rows = []; // array of arrays (strings)
  let frozen = 0;
  const protection = {
    setDescription() { return protection; }, addEditor() {}, getEditors() { return []; }, removeEditors() {},
    canDomainEdit() { return false; }, setDomainEdit() {},
  };
  let protectedSheet = false;
  const sh = {
    rows,
    getName: () => name,
    getLastRow: () => {
      for (let i = rows.length - 1; i >= 0; i--) if ((rows[i] || []).some((v) => v !== '' && v != null)) return i + 1;
      return 0;
    },
    maxRows: 1000,
    getMaxRows() { return Math.max(rows.length, sh.maxRows); },
    insertRowsAfter(after, n) { sh.maxRows = Math.max(sh.maxRows, after + n); },
    getMaxColumns: () => 26,
    deleteColumns() {},
    setFrozenRows(n) { frozen = n; },
    protect() { protectedSheet = true; return protection; },
    getProtections() { return protectedSheet ? [protection] : []; },
    getRange(r, c, nr = 1, nc = 1) {
      if (r - 1 + nr > sh.getMaxRows()) throw new Error('The coordinates of the range are outside the dimensions of the sheet.');
      const range = {
        getValues() {
          const out = [];
          for (let i = 0; i < nr; i++) {
            const row = rows[r - 1 + i] || [];
            out.push(Array.from({ length: nc }, (_, j) => (row[c - 1 + j] == null ? '' : row[c - 1 + j])));
          }
          return out;
        },
        getValue() { return range.getValues()[0][0]; },
        setValues(values) {
          values.forEach((vals, i) => {
            const at = r - 1 + i;
            while (rows.length <= at) rows.push([]);
            vals.forEach((v, j) => { rows[at][c - 1 + j] = v == null ? '' : String(v); });
          });
          return range;
        },
        setNumberFormat() { return range; },
        setFontWeight() { return range; },
      };
      return range;
    },
  };
  return sh;
}

function makeBook() {
  const sheets = {};
  return {
    sheets,
    getSheetByName: (n) => sheets[n] || null,
    insertSheet: (n) => (sheets[n] = makeSheet(n)),
  };
}

// opts: { props, user, fetch(url, params) -> { code, body } }
function createGas(opts = {}) {
  const dist = opts.dist || path.join(__dirname, 'dist');
  const book = makeBook();
  const props = Object.assign({}, opts.props || {});
  const cache = new Map();
  const state = { user: opts.user || '', fetch: opts.fetch || (() => ({ code: 200, body: '{"ok":true}' })), fetches: [], triggers: [], cacheTrips: 0 };
  // Like Apps Script, refuse HTML that doesn't parse as a page: here, a doctype anywhere but the
  // start once scripts and styles are set aside (what a bare JSON bundle of pages looks like).
  const checkHtml = (content) => {
    const rest = String(content).replace(/<script\b[\s\S]*?<\/script>/gi, '').replace(/<style\b[\s\S]*?<\/style>/gi, '').trim();
    if (rest.slice(1).search(/<!doctype/i) >= 0) throw new Error('Malformed HTML content: ' + rest.slice(0, 80));
    return content;
  };
  const htmlOut = (raw) => {
    const content = checkHtml(raw);
    const o = { getContent: () => content, setTitle: () => o, addMetaTag: () => o, setFaviconUrl: () => o };
    return o;
  };
  const ctx = {
    console: { log() {}, warn() {}, error: opts.quiet === false ? console.error : () => {} },
    SpreadsheetApp: {
      getActiveSpreadsheet: () => book, openById: () => book, flush() {},
      ProtectionType: { SHEET: 'SHEET' },
    },
    Session: {
      getActiveUser: () => ({ getEmail: () => state.user }),
      getEffectiveUser: () => ({ getEmail: () => 'owner@scarletmail.rutgers.edu' }),
    },
    LockService: { getScriptLock: () => ({ tryLock: () => true, waitLock() {}, releaseLock() {} }) },
    CacheService: {
      // state.cacheTrips counts calls, as each is one trip to Google's cache in the real thing.
      getScriptCache: () => ({
        get: (k) => (state.cacheTrips++, cache.has(k) ? cache.get(k) : null),
        getAll: (ks) => (state.cacheTrips++, Object.fromEntries(ks.filter((k) => cache.has(k)).map((k) => [k, cache.get(k)]))),
        put: (k, v) => {
          if (String(v).length > 100000) throw new Error('Argument too large');
          cache.set(k, String(v));
        },
        putAll: (o) => Object.entries(o).forEach(([k, v]) => cache.set(k, String(v))),
        remove: (k) => cache.delete(k),
      }),
    },
    PropertiesService: {
      getScriptProperties: () => ({ getProperty: (k) => (k in props ? props[k] : null), getProperties: () => Object.assign({}, props) }),
    },
    Utilities: {
      DigestAlgorithm: { SHA_256: 'sha256' }, Charset: { UTF_8: 'utf8' },
      computeDigest: (alg, s) => Array.from(crypto.createHash('sha256').update(String(s), 'utf8').digest()).map((b) => (b > 127 ? b - 256 : b)),
      getUuid: () => crypto.randomUUID(),
    },
    UrlFetchApp: {
      fetch(url, params) {
        state.fetches.push({ url, params, body: params && params.payload ? JSON.parse(params.payload) : null });
        const r = state.fetch(url, params) || { code: 200, body: '' };
        return { getResponseCode: () => r.code || 200, getContentText: () => (typeof r.body === 'string' ? r.body : JSON.stringify(r.body)) };
      },
    },
    ContentService: { createTextOutput: (t) => ({ getContent: () => t }) },
    HtmlService: {
      createHtmlOutput: (s) => htmlOut(s),
      // Like Apps Script, drop HTML comments from the file (outside scripts it's what the real one does).
      createHtmlOutputFromFile: (n) => htmlOut(fs.readFileSync(path.join(dist, `${n}.html`), 'utf8').replace(/<!--[\s\S]*?-->/g, '')),
    },
    ScriptApp: {
      getProjectTriggers: () => state.triggers.map((h) => ({ getHandlerFunction: () => h })),
      newTrigger(h) {
        const t = { timeBased: () => t, everyDays: () => t, everyMinutes: () => t, atHour: () => t, create: () => state.triggers.push(h) };
        return t;
      },
    },
  };
  vm.createContext(ctx);
  const files = fs.readdirSync(dist).filter((f) => f.endsWith('.js')).sort();
  vm.runInContext(files.map((f) => fs.readFileSync(path.join(dist, f), 'utf8')).join('\n;\n'), ctx, { filename: 'gas-bundle.js' });

  return {
    ctx, book, props, state,
    as(email) { state.user = email; return this; },
    // Fresh request: Apps Script starts each call with no memory of the last one.
    call(fn, ...args) {
      vm.runInContext('appConfig.cached = null;', ctx);
      return JSON.parse(JSON.stringify(ctx[fn](...args) ?? null));
    },
    api(method, p, body, tokens) { return this.call('apiCall', method, p, body, tokens || {}); },
  };
}

module.exports = { createGas };
