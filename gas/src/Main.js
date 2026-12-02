// Entry points.
//
//  doGet   Opens the app. Google has already checked the person is signed in to a Rutgers account
//          (the staff deployment only allows people in the domain). The shell page loads the
//          requested page (?p=/dashboard, /w/12, /kiosk, /tv, ...) in a frame and swaps pages in place.
//  apiCall What every page calls (through google.script.run) instead of fetch('/api/...').
//  page    Returns one page's HTML for the shell.
//  doPost  Slack button presses and the ticket box. Only used through the Slack link deployment.

const PAGES = ['setup', 'kiosk', 'tv', 'dashboard', 'walkin', 'reports', 'admin'];

function doGet(e) {
  const email = String(Session.getActiveUser().getEmail() || '');
  if (!email) {
    // The Slack link deployment lets anyone reach this script (Slack can't sign in), so it
    // serves no pages. Staff use the other link.
    return HtmlService.createHtmlOutput('<p style="font:16px sans-serif;margin:2em">Open the walk-in tracker from the staff link while signed in to your Rutgers Google account.</p>')
      .setTitle('OIT Walk-ins');
  }
  return HtmlService.createHtmlOutputFromFile('Shell')
    .setTitle('OIT Walk-ins')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1, viewport-fit=cover');
}

// One page's HTML. Only the known pages, so nothing else in the project can be read this way.
function page(name) {
  if (PAGES.indexOf(name) < 0) throw new Error('No such page.');
  return HtmlService.createHtmlOutputFromFile('page_' + name).getContent();
}

// method: GET or POST, path: '/api/...', body: JSON-able, tokens: { kiosk, tv } stored in this browser.
// Returns { status, body } (or { status, text, contentType, filename } for the CSV export),
// plus { device: { slot, token } } when an iPad or TV was just linked or unlinked.
function apiCall(method, path, body, tokens) {
  Db.resetCache();
  try {
    return routeApi(String(method || 'GET').toUpperCase(), String(path), body, callerContext(tokens || {}));
  } catch (err) {
    console.error(err && err.stack ? err.stack : err);
    return { status: 500, body: { error: /busy/.test(String(err && err.message)) ? err.message : 'Something went wrong on the server.' } };
  }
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
