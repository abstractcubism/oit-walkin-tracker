// The Apps Script version (gas/), run against the stand-in in gas/mock.js.
const test = require('node:test');
const assert = require('node:assert/strict');
const { build } = require('../gas/build');
const { createGas } = require('../gas/mock');

const ADMIN = 'boss@scarletmail.rutgers.edu';
const CONSULTANT = 'abc123@scarletmail.rutgers.edu';
let dist;
test.before(() => { dist = build(); });

function fresh(props = {}) {
  const slack = { users: { U1: CONSULTANT, U2: 'nobody@example.com' } };
  const g = createGas({
    dist,
    props: Object.assign({ ADMIN_EMAILS: ADMIN, APP_URL: 'https://script.google.com/a/macros/rutgers.edu/s/ID/exec' }, props),
    fetch(url, params) {
      const body = params && params.payload ? JSON.parse(params.payload) : {};
      if (url.endsWith('/chat.postMessage')) return { body: { ok: true, channel: 'C1', ts: '111.222' } };
      if (url.endsWith('/users.info')) return { body: { ok: true, user: { profile: { email: slack.users[body.user] } } } };
      return { body: { ok: true } };
    },
  });
  g.call('setupApp');
  g.as(ADMIN);
  g.api('POST', '/api/admin/users', { email: CONSULTANT, name: 'Alex Consultant' });
  const kiosk = g.api('POST', '/api/kiosk/setup', { location_id: 1 }).device.token;
  const checkIn = (b) => g.api('POST', '/api/kiosk/walkins', b, { kiosk });
  return { g, kiosk, checkIn };
}

const SLACK = { SLACK_BOT_TOKEN: 'xoxb-test', SLACK_CHANNEL: 'C1', SLACK_VERIFICATION_TOKEN: 'vtok', SLACK_TEAM_ID: 'T1' };
const press = (g, actions, user = 'U1', extra = {}) => g.call('doPost', {
  parameter: { payload: JSON.stringify(Object.assign({ type: 'block_actions', token: 'vtok', team: { id: 'T1' }, user: { id: user }, response_url: 'https://hooks.slack.test/resp', actions }, extra)) },
});
const lastUpdate = (g) => g.state.fetches.filter((f) => f.url.endsWith('/chat.update')).pop();
const notes = (g) => g.state.fetches.filter((f) => f.url === 'https://hooks.slack.test/resp').map((f) => f.body.text);

test('builds every page with the shim and no leftover server paths', () => {
  const fs = require('node:fs');
  for (const f of fs.readdirSync(dist).filter((x) => x.startsWith('page_'))) {
    const html = fs.readFileSync(`${dist}/${f}`, 'utf8');
    assert.match(html, /@@SHARED:common@@/, f);
    assert.doesNotMatch(html, /src="\/(common|icons)\.js"|href="\/app\.css"/, f);
  }
  assert.match(fs.readFileSync(`${dist}/shared_common.html`, 'utf8'), /window\.APP = \{/, 'the shim is in the shared part');
});

test('only signed-in people on the consultant list get in', () => {
  const { g } = fresh();
  assert.equal(g.as('').api('GET', '/api/me').status, 401);
  const stranger = g.as('student@scarletmail.rutgers.edu').api('GET', '/api/me');
  assert.equal(stranger.status, 403);
  assert.equal(stranger.body.notListed, 'student@scarletmail.rutgers.edu', 'shell shows which account to add');
  assert.equal(g.as(CONSULTANT).api('GET', '/api/me').body.name, 'Alex Consultant');
  assert.equal(g.as(CONSULTANT).api('GET', '/api/admin').status, 403);
  assert.equal(g.as(ADMIN).api('GET', '/api/admin').status, 200);
  // The page HTML is only handed out for known pages, with the shared parts put back.
  assert.throws(() => g.call('page', '../Main'));
  assert.match(g.call('page', 'dashboard'), /window\.APP = \{/);
});

test('kiosk check-in, claim race, ticket and resolve', () => {
  const { g, checkIn } = fresh();
  assert.equal(checkIn({ netid: 'bad id' }).status, 400);
  assert.equal(checkIn({ netid: 'abc123' }).status, 400); // no issue
  assert.equal(checkIn({ netid: 'abc123', issue_type: 'Wi-Fi' }).status, 400); // needs eduroam/RUatHome
  assert.equal(checkIn({ netid: 'abc123', issue_type: 'Software · Other' }).status, 400); // which software?
  assert.equal(checkIn({ netid: 'abc123', issue_type: 'Wi-Fi · eduroam' }).body.id, 1);
  assert.equal(g.api('GET', '/api/kiosk/info').status, 401, 'kiosk needs its token');

  assert.equal(g.as(CONSULTANT).api('POST', '/api/walkins/1/claim', {}).body.status, 'claimed');
  const again = g.as(ADMIN).api('POST', '/api/walkins/1/claim', {});
  assert.equal(again.status, 409);
  assert.match(again.body.error, /Alex Consultant/);
  assert.equal(g.as(CONSULTANT).api('POST', '/api/walkins/1/resolve', {}).status, 400);
  assert.equal(g.api('POST', '/api/walkins/1/update', { ticket: 'nope' }).status, 400);
  assert.equal(g.api('POST', '/api/walkins/1/update', { ticket: 'inc0012345' }).body.ticket, 'INC0012345');
  const done = g.api('POST', '/api/walkins/1/resolve', {});
  assert.equal(done.body.status, 'resolved');
  assert.deepEqual(done.body.activity.map((a) => a.action), ['checked_in', 'claimed', 'ticket', 'resolved']);
  // Stored as plain text in the Sheet.
  const row = g.book.sheets['Walk-ins'].rows[1];
  assert.equal(row[4], 'abc123');
});

test('TV link sees only its queue, and unlinking stops it', () => {
  const { g, checkIn } = fresh();
  checkIn({ netid: 'xyz9', issue_type: 'Canvas', description: 'secret words here' });
  const tv = g.api('POST', '/api/tv/setup', { location_id: 1 }).device.token;
  const q = g.api('GET', '/api/tv/queue', null, { tv });
  assert.equal(q.body.waiting[0].who, 'xyz9');
  assert.equal(q.body.waiting[0].issue, 'Canvas');
  assert.equal(JSON.stringify(q.body).includes('secret'), false, 'no typed description on the TV');
  // Claimed: the consultant's first name, never their NetID; '' when no name is on file.
  checkIn({ netid: 'abc1', issue_type: 'Canvas' });
  g.as(CONSULTANT).api('POST', '/api/walkins/1/claim', {});
  g.as(ADMIN).api('POST', '/api/walkins/2/claim', {});
  const c = g.api('GET', '/api/tv/queue', null, { tv }).body.calling;
  assert.deepEqual(c.map((w) => [w.who, w.by]).sort(), [['abc1', ''], ['xyz9', 'Alex']]);
  g.as(ADMIN);
  assert.equal(JSON.stringify(q.body).includes('@'), false, 'no emails on the TV');
  g.api('POST', '/api/tv/unlink', {}, { tv });
  assert.equal(g.api('GET', '/api/tv/queue', null, { tv }).status, 401);
});

test('Slack: post with Claim, then ticket box and Resolve, all from the message', () => {
  const { g, checkIn } = fresh(SLACK);
  checkIn({ netid: 'abc123', issue_type: 'Printing' });
  const post = g.state.fetches.find((f) => f.url.endsWith('/chat.postMessage'));
  assert.ok(post, 'posted to Slack');
  assert.match(JSON.stringify(post.body.blocks), /abc123/, 'NetID in the post');
  assert.match(JSON.stringify(post.body.blocks), /exec\?p=%2Fw%2F1/, 'link to the walk-in');
  assert.equal(post.body.blocks.at(-1).elements[0].action_id, 'claim');

  press(g, [{ action_id: 'claim', value: '1', block_id: 'act-1' }]);
  const claimed = lastUpdate(g).body;
  assert.match(JSON.stringify(claimed.blocks), /Claimed by \*Alex Consultant\*/);
  const box = claimed.blocks.find((b) => b.type === 'input');
  assert.equal(box.dispatch_action, true);
  assert.equal(claimed.blocks.at(-1).elements[0].action_id, 'resolve');

  // Resolve without a ticket: a private note, nothing changes.
  press(g, [{ action_id: 'resolve', value: '1' }]);
  assert.match(notes(g).pop(), /ticket/);
  // Someone else can't change it.
  g.as(ADMIN).api('POST', '/api/admin/users', { email: 'nobody@scarletmail.rutgers.edu' });
  // Bad ticket, then a good one typed in the box.
  press(g, [{ action_id: 'ticket', block_id: box.block_id, value: 'hello' }]);
  assert.match(notes(g).pop(), /INC0012345/);
  press(g, [{ action_id: 'ticket', block_id: box.block_id, value: 'inc0099999' }]);
  assert.match(JSON.stringify(lastUpdate(g).body.blocks), /INC0099999/);
  press(g, [{ action_id: 'resolve', value: '1' }]);
  const resolved = lastUpdate(g).body;
  assert.match(JSON.stringify(resolved.blocks), /Resolved by \*Alex Consultant\*/);
  assert.equal(resolved.blocks.some((b) => b.type === 'actions' || b.type === 'input'), false);

  const w = g.as(ADMIN).api('GET', '/api/walkins/1').body;
  assert.equal(w.status, 'resolved');
  assert.deepEqual(w.activity.filter((a) => a.via === 'slack').map((a) => a.action), ['claimed', 'ticket', 'resolved']);
});

test('Slack: dashboard changes update the post; strangers and fakes are turned away', () => {
  const { g, checkIn } = fresh(SLACK);
  checkIn({ netid: 'abc123', issue_type: 'Printing' });
  g.as(ADMIN).api('POST', '/api/walkins/1/claim', {});
  assert.match(JSON.stringify(lastUpdate(g).body.blocks), /Claimed by/);

  // Someone else in Slack can't take or change a claimed walk-in.
  press(g, [{ action_id: 'ticket', block_id: 'ticket-1-x', value: 'INC0012345' }]);
  assert.match(notes(g).pop(), /has this one/);
  // Not on the consultant list.
  press(g, [{ action_id: 'claim', value: '1' }], 'U2');
  assert.match(notes(g).pop(), /isn't linked/);
  // Wrong verification token or workspace: ignored entirely.
  const before = g.state.fetches.length;
  press(g, [{ action_id: 'resolve', value: '1' }], 'U1', { token: 'wrong' });
  press(g, [{ action_id: 'resolve', value: '1' }], 'U1', { team: { id: 'T999' } });
  assert.equal(g.state.fetches.length, before);
  assert.equal(g.api('GET', '/api/walkins/1').body.ticket, null);
});

test('Slack outage: walk-in is saved, post retried later', () => {
  const { g, checkIn } = fresh(SLACK);
  const ok = g.state.fetch;
  g.state.fetch = () => ({ code: 500, body: { ok: false, error: 'fatal_error' } });
  assert.equal(checkIn({ netid: 'abc123', issue_type: 'Canvas' }).status, 200);
  g.state.fetch = ok;
  g.call('slackRetry');
  assert.ok(g.state.fetches.filter((f) => f.url.endsWith('/chat.postMessage')).length >= 2);
  assert.equal(g.book.sheets['Walk-ins'].rows[1][20], 'sent');
});

test('Slack webhook: post-only message with the NetID and a link to the walk-in, and a test post', () => {
  const HOOK = 'https://hooks.example.test/services/T/B/x';
  const { g, checkIn } = fresh({ SLACK_WEBHOOK_URL: HOOK });
  checkIn({ netid: 'abc123', issue_type: 'Printing' });
  const post = g.state.fetches.find((f) => f.url === HOOK);
  assert.ok(post, 'posted to the webhook');
  const blocks = JSON.stringify(post.body.blocks);
  assert.match(blocks, /abc123/, 'NetID in the post');
  assert.match(blocks, /exec\?p=%2Fw%2F1/, 'link to the walk-in');
  assert.equal(post.body.blocks.some((b) => b.type === 'actions' || b.type === 'input'), false, 'no buttons');
  assert.equal(g.state.fetches.some((f) => /slack\.com\/api/.test(f.url)), false, 'no Slack API calls');
  assert.equal(g.book.sheets['Walk-ins'].rows[1][20], 'sent');

  assert.equal(g.call('slackTestPost'), 'sent');
  assert.match(g.state.fetches.at(-1).body.text, /test post/);
  g.state.fetch = () => ({ code: 404, body: 'no_service' });
  assert.throws(() => g.call('slackTestPost'), /404 no_service/);
});

test('retention erases personal details from old closed walk-ins', () => {
  const { g, checkIn } = fresh({ RETENTION_DAYS: '1' });
  checkIn({ netid: 'abc123', issue_type: 'Canvas', description: 'my laptop' });
  g.api('POST', '/api/walkins/1/left', {});
  const row = g.book.sheets['Walk-ins'].rows[1];
  row[1] = new Date(Date.now() - 3 * 864e5).toISOString(); // created 3 days ago
  assert.equal(g.call('purgeOld'), 1);
  assert.equal(row[4], '');
  assert.equal(row[8], '');
  assert.ok(row[24]);
});

test('roles: consultants, supervisors, and an admin viewing as either', () => {
  const { g, checkIn } = fresh();
  g.as(ADMIN).api('POST', '/api/admin/users', { email: 'eve5@scarletmail.rutgers.edu', name: 'Eve' });
  g.api('POST', '/api/admin/users', { email: 'sam6@scarletmail.rutgers.edu', name: 'Sam', role: 'supervisor' });
  checkIn({ netid: 'role123', issue_type: 'Canvas' });

  g.as(CONSULTANT);
  assert.equal(g.api('GET', '/api/reports').status, 403);
  assert.equal(g.api('GET', '/api/consultants').status, 403);
  assert.equal(g.api('POST', '/api/walkins/1/assign', { email: 'eve5@scarletmail.rutgers.edu' }).status, 403);
  assert.equal(g.api('POST', '/api/walkins/1/claim', {}).status, 200);
  const blocked = g.as('eve5@scarletmail.rutgers.edu').api('POST', '/api/walkins/1/update', { ticket: 'INC0012345' });
  assert.equal(blocked.status, 403);
  assert.match(blocked.body.error, /Alex Consultant has this one/);

  g.as('sam6@scarletmail.rutgers.edu');
  assert.equal(g.api('GET', '/api/reports').status, 200);
  assert.equal(g.api('GET', '/api/admin').status, 403);
  const moved = g.api('POST', '/api/walkins/1/assign', { email: 'eve5@scarletmail.rutgers.edu' }).body;
  assert.equal(moved.claimed_by, 'eve5@scarletmail.rutgers.edu');
  assert.equal(moved.activity.at(-1).text, 'Assigned it to Eve');

  g.as(ADMIN);
  const me = g.api('GET', '/api/me', null, { viewAs: 'consultant' }).body;
  assert.deepEqual([me.role, me.realRole], ['consultant', 'admin']);
  assert.equal(g.api('GET', '/api/admin', null, { viewAs: 'consultant' }).status, 403);
  assert.equal(g.api('GET', '/api/reports', null, { viewAs: 'supervisor' }).status, 200);
  assert.equal(g.as(CONSULTANT).api('GET', '/api/admin', null, { viewAs: 'admin' }).status, 403);
});

test('speed: the queue is served from the shared cache, and changes show up right away', () => {
  const { g, checkIn } = fresh();
  checkIn({ netid: 'abc123', issue_type: 'Canvas' });
  let reads = 0;
  for (const sh of Object.values(g.book.sheets)) {
    const orig = sh.getRange;
    sh.getRange = (...a) => { reads++; return orig(...a); };
  }
  g.as(CONSULTANT).api('GET', '/api/walkins?view=open');
  reads = 0;
  assert.equal(g.as(ADMIN).api('GET', '/api/walkins?view=open').body[0].status, 'waiting');
  assert.equal(reads, 0, 'a second screen polling the queue reads nothing from the Sheet');
  g.as(CONSULTANT).api('POST', '/api/walkins/1/claim', {});
  assert.equal(g.as(ADMIN).api('GET', '/api/walkins?view=open').body[0].status, 'claimed', 'no stale cache after a change');
  // The first load brings every page and doesn't touch the Sheet.
  reads = 0;
  const shell = g.as(ADMIN).ctx.doGet({ parameter: {} }).getContent();
  const bootText = /var BOOT = (.*);<\/script>/.exec(shell)[1];
  assert.equal(Object.keys(JSON.parse(bootText).pages).length, 7);
  assert.equal(reads, 0, 'the page shows without waiting on the Sheet');
  // Then one call brings who's signed in, the locations and the last day of walk-ins.
  const d = g.as(ADMIN).call('bootData', {}, 'dashboard');
  assert.equal(d.me.body.email, ADMIN);
  assert.equal(d.locations.status, 200);
  assert.ok(Array.isArray(d.walkins.body));
  assert.doesNotMatch(bootText, /<\/script/i, 'safe inside a script tag');
  // Pages that don't show the queue don't get the walk-ins.
  const s = g.as(ADMIN).call('bootData', {}, 'setup');
  assert.equal(s.me.status, 200);
  assert.equal(s.locations.status, 200);
  assert.equal(s.walkins, null);
  // The Admin page gets its lists with the first call, and each save answers with the new lists.
  const a = g.as(ADMIN).call('bootData', {}, 'admin');
  assert.equal(a.locations, null);
  assert.equal(a.extra['/api/admin'].status, 200);
  assert.ok(a.extra['/api/admin'].body.users.some((u) => u.email === ADMIN));
  const saved = g.api('POST', '/api/admin/users', { email: 'new1@scarletmail.rutgers.edu', name: 'New Person' });
  assert.equal(saved.body.ok, true);
  assert.ok(saved.body.users.some((u) => u.email === 'new1@scarletmail.rutgers.edu'), 'the save answers with the updated list');
  assert.equal(g.api('POST', '/api/admin/users', { email: 'bad' }).body.users, undefined, 'errors stay plain');
  assert.equal(g.as(CONSULTANT).call('bootData', {}, 'admin').extra['/api/admin'].status, 403);
  // The walk-in page gets the walk-in (and, for supervisors, the people list) with the first call.
  checkIn({ netid: 'abc999', issue_type: 'Canvas' });
  const wk = g.as(ADMIN).call('bootData', {}, 'walkin', '/w/1');
  assert.equal(wk.extra['/api/walkins/1'].body.id, 1);
  assert.equal(wk.extra['/api/consultants'].status, 200);
  assert.equal(g.as(CONSULTANT).call('bootData', {}, 'walkin', '/w/1').extra['/api/consultants'], undefined);
});

test('speed: the iPad and TV screens don\'t touch the Sheet once the cache is warm', () => {
  const { g, kiosk } = fresh();
  g.as(ADMIN);
  const tv = g.api('POST', '/api/tv/setup', { location_id: 1 }).device.token;
  g.call('warm');
  g.api('GET', '/api/kiosk/info', null, { kiosk }); // marks the iPad as seen (a write, at most every 10 min)
  g.api('GET', '/api/tv/queue', null, { tv });
  g.api('GET', '/api/kiosk/info', null, { kiosk }); // re-fills the cache after those writes
  let reads = 0;
  const tabs = new Set();
  for (const sh of Object.values(g.book.sheets)) {
    const orig = sh.getRange;
    sh.getRange = (...a) => { reads++; tabs.add(sh.getName()); return orig(...a); };
  }
  g.state.cacheTrips = 0;
  const info = g.api('GET', '/api/kiosk/info', null, { kiosk });
  assert.equal(info.status, 200);
  assert.ok(info.body.issues.length && info.body.issues.find((i) => i.help).help.qr.startsWith('<svg'));
  assert.equal(reads, 0, 'the iPad form comes from the cache');
  assert.ok(g.state.cacheTrips <= 4, `the iPad form takes a few cache trips, not one per tab and QR code (${g.state.cacheTrips})`);
  g.state.cacheTrips = 0;
  assert.equal(g.api('GET', '/api/tv/queue', null, { tv }).status, 200);
  assert.equal(reads, 0, `the TV queue comes from the cache (${[...tabs]})`);
  assert.ok(g.state.cacheTrips <= 4, `the TV queue takes a few cache trips (${g.state.cacheTrips})`);
  // Even with someone signed in to Google on the iPad, the consultant list isn't looked at.
  g.state.cacheTrips = 0;
  g.as(CONSULTANT).api('GET', '/api/kiosk/info', null, { kiosk });
  assert.equal(reads, 0);

  // A changed issue button shows on the iPad right away.
  g.as(ADMIN).api('POST', '/api/admin/issues', { label: 'Email', sort: 5 });
  assert.equal(g.api('GET', '/api/kiosk/info', null, { kiosk }).body.issues[0].label, 'Email');
  // And a changed permission form too.
  const consent = g.api('GET', '/api/admin').body.consent;
  g.api('POST', '/api/admin/consent', { on: false, url: consent.url, text: consent.text });
  assert.equal(g.api('GET', '/api/kiosk/info', null, { kiosk }).body.consent, null);
});

test('tabs grow past their first 1,000 rows', () => {
  const { g, checkIn } = fresh();
  g.book.sheets['Walk-ins'].maxRows = 3; // header + 2 rows, so the 3rd walk-in needs more room
  for (let i = 0; i < 4; i++) assert.equal(checkIn({ netid: `abc${i + 1}`, issue_type: 'Canvas' }).status, 200);
  assert.equal(g.api('GET', '/api/walkins?view=open').body.length, 4);
});

test('speed: opening a walk-in logs the view without waiting on the Sheet, in order', () => {
  const { g, checkIn } = fresh();
  checkIn({ netid: 'abc123', issue_type: 'Canvas' });
  g.as(CONSULTANT).api('GET', '/api/walkins?view=open');
  let writes = 0;
  for (const sh of Object.values(g.book.sheets)) {
    const orig = sh.getRange;
    sh.getRange = (...a) => { const r = orig(...a); const sv = r.setValues; r.setValues = (v) => { writes++; return sv(v); }; return r; };
  }
  const w = g.as(CONSULTANT).api('GET', '/api/walkins/1').body;
  assert.equal(writes, 0, 'nothing written to the Sheet while the page waits');
  assert.equal(w.activity.at(-1).text, 'Opened this walk-in', 'the view shows straight away');
  assert.equal(g.book.sheets.Activity.getLastRow(), 2, 'only the check-in is saved so far');
  // The next change saves the view first, so the log stays in order.
  const claimed = g.api('POST', '/api/walkins/1/claim', {}).body;
  assert.deepEqual(claimed.activity.map((a) => a.action), ['checked_in', 'viewed', 'claimed']);
  assert.ok(claimed.activity.every((a) => a.id), 'all saved');
  // Opened again within 10 minutes: not logged twice.
  g.api('GET', '/api/walkins/1');
  g.call('warm');
  assert.equal(g.api('GET', '/api/walkins/1').body.activity.filter((a) => a.action === 'viewed').length, 1);
  // The warm job saves views that are waiting when nobody changes anything.
  g.as(ADMIN).api('GET', '/api/walkins/1');
  g.call('warm');
  assert.equal(g.book.sheets.Activity.getLastRow(), 5);
});

test('speed: reports for recent days come from the cache; long ranges still see everything', () => {
  const { g, checkIn } = fresh();
  for (let i = 0; i < 3; i++) checkIn({ netid: `abc${i + 1}`, issue_type: 'Canvas' });
  g.as(ADMIN);
  const to = new Date(Date.now() + 3600e3).toISOString(); // "now" can be the same millisecond as the check-ins
  const q = '?' + new URLSearchParams({ to });
  g.api('GET', '/api/reports' + q);
  let reads = 0;
  for (const sh of Object.values(g.book.sheets)) {
    const orig = sh.getRange;
    sh.getRange = (...a) => { reads++; return orig(...a); };
  }
  const r = g.api('GET', '/api/reports' + q).body;
  assert.equal(r.totals.total, 3);
  assert.equal(reads, 0, 'this week\'s report reads nothing from the Sheet');
  const csv = g.api('GET', '/api/reports/export.csv' + q).text;
  assert.match(csv, /abc3/, 'the export still has the details');
});

test('speed: the first load carries only the pages the screen needs', () => {
  const { g } = fresh();
  const boot = (p) => JSON.parse(/var BOOT = (.*);<\/script>/.exec(g.ctx.doGet({ parameter: p ? { p } : {} }).getContent())[1]);
  g.as(ADMIN);
  assert.deepEqual(Object.keys(boot('/kiosk').pages).sort(), ['kiosk', 'setup']);
  assert.deepEqual(Object.keys(boot('/tv').pages).sort(), ['setup', 'tv']);
  assert.deepEqual(Object.keys(boot('/dashboard').pages).sort(), ['admin', 'dashboard', 'reports', 'setup', 'walkin']);
  assert.equal(Object.keys(boot().pages).length, 7);
  assert.equal(Object.keys(boot('/kiosk').shared).length, 3);
});

test('reports over more than the newest 600 walk-ins read the whole tab once, then the cache', () => {
  const { g } = fresh();
  const old = new Date(Date.now() - 30 * 24 * 3600e3).toISOString();
  // 620 walk-ins, the first 20 a month old (written straight into the tab, as an old Sheet would have them).
  const sh = g.book.sheets['Walk-ins'];
  sh.maxRows = 2000;
  for (let i = 1; i <= 620; i++) {
    const at = i <= 20 ? old : new Date().toISOString();
    sh.getRange(i + 1, 1, 1, 10).setValues([[String(i), at, '1', '1', 'abc' + i, '', '', 'Canvas', '', 'resolved']]);
  }
  g.as(ADMIN);
  const q = '?' + new URLSearchParams({ from: new Date(Date.now() - 60 * 24 * 3600e3).toISOString(), to: new Date(Date.now() + 3600e3).toISOString() });
  assert.equal(g.api('GET', '/api/reports' + q).body.totals.total, 620);
  let reads = 0;
  const orig = sh.getRange;
  sh.getRange = (...a) => { reads++; return orig(...a); };
  assert.equal(g.api('GET', '/api/reports' + q).body.totals.total, 620);
  assert.equal(reads, 0, 'the second look comes from the cache');
  assert.match(g.api('GET', '/api/reports/export.csv' + q).text, /abc1,/, 'the export reads the details from the Sheet');
});

test('every built file is HTML Apps Script will accept on its own', () => {
  const fs = require('node:fs');
  const { g } = fresh();
  for (const f of fs.readdirSync(dist).filter((x) => x.endsWith('.html'))) {
    assert.doesNotThrow(() => g.ctx.HtmlService.createHtmlOutputFromFile(f.replace(/\.html$/, '')), f);
    if (f.startsWith('boot_')) assert.match(fs.readFileSync(`${dist}/${f}`, 'utf8'), /^<script>var BOOT = \{[\s\S]*\};<\/script>$/, f);
  }
});
