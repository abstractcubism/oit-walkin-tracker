// Entry points.
//
//  doGet   Opens the app. Google has already checked the person is signed in to a Rutgers account
//          (the staff deployment only allows people in the domain). The shell page loads the
//          requested page (?p=/dashboard, /w/12, /kiosk, /tv, ...) in a frame and swaps pages in place.
//  apiCall What every page calls (through google.script.run) instead of fetch('/api/...').
//  page    Returns one page's HTML for the shell.
//  doPost  Slack button presses and the ticket box. Only used through the Slack link deployment.

const PAGES = ['setup', 'kiosk', 'tv', 'dashboard', 'walkin', 'reports', 'admin'];
// Parts every page shares, sent once (see gas/build.js); pages hold @@SHARED:name@@ markers.
const SHARED = ['css', 'common', 'icons'];
const pageFile = (f) => HtmlService.createHtmlOutputFromFile(f).getContent();
const withShared = (html) => html.replace(/@@SHARED:(\w+)@@/g, (m, k) => (SHARED.indexOf(k) >= 0 ? pageFile('shared_' + k) : m));

function doGet(e) {
  const email = String(Session.getActiveUser().getEmail() || '');
  if (!email) {
    // The Slack link deployment lets anyone reach this script (Slack can't sign in), so it
    // serves no pages. Staff use the other link.
    return HtmlService.createHtmlOutput('<p style="font:16px sans-serif;margin:2em">Open the walk-in tracker from the staff link while signed in to your Rutgers Google account.</p>')
      .setTitle('OIT Walk-ins');
  }
  // The shell with the pages for the screen being opened, ready-made by gas/build.js: two file
  // reads, no template to run, and an iPad or TV gets only its own page (about half the size).
  const t0 = Date.now();
  const p = String((e && e.parameter && e.parameter.p) || '');
  // Setup (and an address with no page) can lead anywhere, so those get every page.
  const kind = /^\/kiosk/.test(p) ? 'kiosk' : /^\/tv/.test(p) ? 'tv' : p && p !== '/' && !/^\/setup/.test(p) ? 'staff' : 'all';
  const html = pageFile('Shell').replace('@@BOOT@@', () => pageFile('boot_' + kind));
  console.log('doGet ' + kind + ' ' + (Date.now() - t0) + ' ms');
  return HtmlService.createHtmlOutput(html)
    .setTitle('OIT Walk-ins')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1, viewport-fit=cover');
}

// Asked for once, right after the page shows, with only what the opening page needs, in one
// trip instead of several. The iPad and TV screens need none of it (they ask for their own form or
// queue), so the shell doesn't call this for them. page: the page being opened ('dashboard', ...).
const BOOT_NEEDS = {
  setup: ['me', 'locations'], dashboard: ['me', 'locations', 'walkins'], walkin: ['me', 'walkin'],
  reports: ['me', 'locations'], admin: ['me', 'admin'],
};
// path: the page's address (for the walk-in page, which walk-in). Other answers the page will ask
// for come back in `extra`, by their API path, so the page draws after this one call.
function bootData(tokens, page, path) {
  const t0 = Date.now();
  Db.resetCache();
  try {
    const needs = BOOT_NEEDS[page] || ['me', 'locations', 'walkins']; // older shells send no page
    const ctx = callerContext(tokens || {});
    Db.prime(primeFor(needs.indexOf('walkins') >= 0 ? '/api/walkins' : needs.indexOf('walkin') >= 0 ? '/api/walkins/0' : '/api/me'));
    const me = routeApi('GET', '/api/me', null, ctx);
    let locations = null;
    let walkins = null;
    const extra = {};
    const add = (p) => { const r = routeApi('GET', p, null, ctx); r.at = new Date().toISOString(); extra[p] = r; };
    if (me.status === 200) {
      if (needs.indexOf('locations') >= 0) locations = routeApi('GET', '/api/locations', null, ctx);
      // (A browser that is also an iPad or TV asks for the queue itself; see the shell.)
      if (needs.indexOf('walkins') >= 0 && !(tokens && (tokens.kiosk || tokens.tv))) {
        walkins = routeApi('GET', '/api/walkins', null, ctx); // newest day, plus anything still open
        walkins.at = new Date().toISOString();
      }
      // The Admin page's lists.
      if (needs.indexOf('admin') >= 0) add('/api/admin');
      // The walk-in (opening it is logged as usual), and for supervisors the people to assign it to.
      const wid = /^\/w\/(\d+)$/.exec(String(path || ''));
      if (needs.indexOf('walkin') >= 0 && wid) {
        add('/api/walkins/' + wid[1]);
        if (isSupervisorRole(ctx.user.role)) add('/api/consultants');
      }
    }
    return { me, locations, walkins, extra };
  } finally {
    console.log('bootData ' + (page || '') + ' ' + (Date.now() - t0) + ' ms');
  }
}

// The tabs a request will look at, fetched from the shared cache in one go (see Db.prime).
// The small tabs are cheap to bring along; the walk-ins only for the routes that show them.
const SMALL_TABS = ['users', 'locations', 'issues', 'devices', 'settings'];
function primeFor(path) {
  const p = String(path).split('?')[0];
  if (/^\/api\/walkins\/\d+$/.test(p)) return SMALL_TABS.concat(['walkins:' + RECENT_ROWS, 'events:3000']);
  if (/^\/api\/(walkins|tv\/queue|reports)/.test(p)) return SMALL_TABS.concat(['walkins:' + RECENT_ROWS]);
  return SMALL_TABS;
}

// One page's HTML. Only the known pages, so nothing else in the project can be read this way.
function page(name) {
  if (PAGES.indexOf(name) < 0) throw new Error('No such page.');
  return withShared(pageFile('page_' + name));
}

// method: GET or POST, path: '/api/...', body: JSON-able, tokens: { kiosk, tv } stored in this browser.
// Returns { status, body } (or { status, text, contentType, filename } for the CSV export),
// plus { device: { slot, token } } when an iPad or TV was just linked or unlinked.
function apiCall(method, path, body, tokens) {
  const t0 = Date.now();
  Db.resetCache();
  try {
    // Changes re-read what they touch inside the lock, so they only bring the small tabs along.
    Db.prime(String(method || 'GET').toUpperCase() === 'GET' ? primeFor(path) : SMALL_TABS);
    return routeApi(String(method || 'GET').toUpperCase(), String(path), body, callerContext(tokens || {}));
  } catch (err) {
    console.error(err && err.stack ? err.stack : err);
    return { status: 500, body: { error: /busy/.test(String(err && err.message)) ? err.message : 'Something went wrong on the server.' } };
  } finally {
    // Shows in Apps Script's Executions page, to see which calls are slow.
    console.log(method + ' ' + String(path).split('?')[0] + ' ' + (Date.now() - t0) + ' ms');
  }
}

// Every 5 minutes (a trigger made by setupApp): read the small tabs and the newest walk-ins into
// the shared cache, so the first person after a quiet spell doesn't wait for the Sheet.
function warm() {
  Db.resetCache();
  if (pendingViews().length) Db.locked(() => {}); // saves walk-in views waiting in the cache
  ['users', 'locations', 'issues', 'devices', 'settings'].forEach((n) => Db.read(n));
  Db.read('walkins', RECENT_ROWS);
  Db.read('events', 3000);
  kioskForm(); // the iPad form, so an iPad waking up gets it from the cache
}

function doPost(e) {
  let payload = null;
  try {
    payload = JSON.parse((e && e.parameter && e.parameter.payload) || 'null');
  } catch (err) { /* not from Slack */ }
  if (!payload || !slackTrusted(payload)) {
    return ContentService.createTextOutput('Not allowed.');
  }
  Db.resetCache();
  try {
    slackInteraction(payload);
  } catch (err) {
    console.error(err && err.stack ? err.stack : err);
    slackTell(payload, 'Something went wrong. Use the "Open walk-in" link instead.');
  }
  return ContentService.createTextOutput('');
}
