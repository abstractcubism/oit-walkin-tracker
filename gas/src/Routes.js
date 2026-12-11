// The same /api routes as the Node server (src/server.js), so the pages work unchanged.
// The pages call them through google.script.run (see Main.js and the page shim).

const sha256Hex = (s) => Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, s, Utilities.Charset.UTF_8)
  .map((b) => ((b + 256) % 256).toString(16).padStart(2, '0')).join('');
const newToken = () => (Utilities.getUuid() + Utilities.getUuid()).replace(/-/g, '');

const NETID_RE = /^[a-z]{2,8}[0-9]{1,6}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MIN_DESCRIPTION = 10;
const MIN_OTHER = 2;
const SELF_SOLVE_MINUTES = 5;
const CONSENT_WINDOW_MINUTES = 15;
const TV_WINDOW_HOURS = 12;
const CONSENT_DEFAULT_URL = 'http://go.rutgers.edu/softwareFORM';
const CONSENT_DEFAULT_TEXT = [
  'I hereby authorize OIT to attempt to fix problems with my device, with the understanding that specific results cannot be guaranteed. I recognize that there may be circumstances in which my device cannot be repaired or a desired service cannot be configured, and may need to be referred to an authorized repair center. The service provided by OIT is complimentary and the duration of the service cannot be predicted. Every attempt will be made to fix the problem as quickly as possible.',
  'I authorize the technician(s) providing the service to install anti-virus or any other necessary software on my device to perform required services. I understand that some software may remain on my device after completion of the service to ensure the future security and functionality of the device. I understand that in the process of working on my device there is a potential for data loss. I am responsible for any necessary backups of my data so that in the event of such loss, the data can be restored. OIT will not be responsible for data loss or data recovery.',
  'I understand there are risks inherent in attempting to fix any device problems. It is possible there may be damage of system data or data loss caused by already existing problems such as viruses, poorly configured software, or hardware problems/failures. It is also possible that unintentional damage may occur to my device while receiving assistance. I agree to hold OIT staff harmless from damages resulting from such problems.',
  'I understand that no changes will be made to my device while I am not present, and agree that I will remain nearby and available throughout service to my device so that I can authorize changes, updates and supply password credentials as necessary.',
  'I have read the above, understand its contents, and voluntarily agree to its terms.',
].join('\n\n');
const CONSENT_MAX = 2400;

function consentSettings() {
  const url = Db.getSetting('consent_url', CONSENT_DEFAULT_URL);
  return { on: Db.getSetting('consent_on', '1') === '1' && !!url, url, text: Db.getSetting('consent_text', CONSENT_DEFAULT_TEXT) };
}

// QR codes for self-help links and the DocuSign form, drawn as SVG here.
function qrSvg(url) {
  const cache = CacheService.getScriptCache();
  const key = 'qr:' + sha256Hex(url).slice(0, 32);
  const hit = cache.get(key);
  if (hit) return hit;
  const qr = qrcode(0, 'M');
  qr.addData(url);
  qr.make();
  const n = qr.getModuleCount();
  let d = '';
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (qr.isDark(r, c)) d += `M${c} ${r}h1v1h-1z`;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${n} ${n}" shape-rendering="crispEdges"><path fill="#141414" d="${d}"/></svg>`;
  cache.put(key, svg, 21600);
  return svg;
}

// Who is calling: the signed-in Google user (staff pages), and the iPad or TV link stored in this browser.
// Each part is only looked up when a route asks for it, so the iPad and TV screens never read
// the consultant list, and staff pages never look up device links they don't use.
function callerContext(tokens) {
  const email = String(Session.getActiveUser().getEmail() || '').toLowerCase();
  const ctx = { email };
  const lazy = (name, fn) => Object.defineProperty(ctx, name, {
    enumerable: true, configurable: true,
    get() { const v = fn(); Object.defineProperty(ctx, name, { value: v, enumerable: true }); return v; },
  });
  lazy('user', () => {
    if (!email) return null;
    let user = Db.find('users', (u) => u.email === email);
    if (appConfig().adminEmails.indexOf(email) >= 0 && (!user || user.role !== 'admin' || !user.active)) {
      user = Db.locked(() => {
        const u = Db.find('users', (x) => x.email === email);
        if (u) return Db.update('users', u, { role: 'admin', active: 1 });
        return Db.insert('users', { email, role: 'admin', active: 1, created_at: nowIso() });
      });
    }
    if (user && !user.active) user = null;
    // "View as" (admins only): see the app as a consultant or supervisor would. Only lowers access.
    if (user) {
      const viewAs = String((tokens && tokens.viewAs) || '').toLowerCase();
      user = Object.assign({}, user, { realRole: user.role });
      if (user.role === 'admin' && (viewAs === 'consultant' || viewAs === 'supervisor')) user.role = viewAs;
    }
    return user;
  });
  const device = (kind) => {
    const t = tokens && tokens[kind === 'kiosk' ? 'kiosk' : 'tv'];
    if (!t) return null;
    const h = sha256Hex(String(t));
    const d = Db.find('devices', (x) => x.token_hash === h && x.kind === kind && !x.revoked_at);
    if (!d) return null;
    const loc = Db.byId('locations', d.location_id);
    return Object.assign({}, d, { location_name: loc ? loc.name : '' });
  };
  lazy('device', () => device('kiosk'));
  lazy('display', () => device('display'));
  return ctx;
}

const ok = (body) => ({ status: 200, body: body === undefined ? { ok: true } : body });
const bad = (msg, code) => ({ status: code || 400, body: { error: msg } });

function routeApi(method, path, body, ctx) {
  const [p, qs] = String(path).split('?');
  const q = {};
  (qs || '').split('&').filter(Boolean).forEach((kv) => {
    const i = kv.indexOf('=');
    const k = decodeURIComponent(i < 0 ? kv : kv.slice(0, i));
    q[k] = i < 0 ? '' : decodeURIComponent(kv.slice(i + 1).replace(/\+/g, ' '));
  });
  body = body || {};
  const seg = p.replace(/^\/api\//, '').split('/');
  const route = `${method} ${seg.map((s) => (/^\d+$/.test(s) ? ':id' : s)).join('/')}`;
  const idParam = Number(seg.filter((s) => /^\d+$/.test(s))[0]);

  const needUser = () => {
    if (ctx.user) return null;
    if (!ctx.email) return bad('Open this app while signed in to your Rutgers Google account.', 401);
    // The shell shows a full-page message with this email, so people know which account to add.
    const r = bad('Your account is not on the consultant list. Ask an admin to add you.', 403);
    r.body.notListed = ctx.email;
    return r;
  };
  const needSup = () => needUser() || (isSupervisorRole(ctx.user.role) ? null : bad('Supervisors only.', 403));
  const needAdmin = () => needUser() || (ctx.user.role === 'admin' ? null : bad('Admins only.', 403));
  const needDevice = () => (ctx.device ? null : bad('This iPad is not set up.', 401));
  const needDisplay = () => (ctx.display ? null : bad('This screen is not linked.', 401));
  const R = ROUTES[route] || ROUTES[route.replace(/\/[^/:]+$/, '/:action')];
  if (!R) return bad('Not found.', 404);
  const guard = { user: needUser, sup: needSup, admin: needAdmin, device: needDevice, display: needDisplay, none: () => null }[R[0]]();
  if (guard) return guard;
  const res = R[1]({ body, q, id: idParam, ctx, action: seg[seg.length - 1] });
  if (method === 'POST' && seg[0] === 'admin' && res.status === 200 && !res.device) {
    res.body = Object.assign({ ok: true }, adminData());
  }
  return res;
}

const ROUTES = {
  'POST auth/logout': ['none', () => ok()],

  'GET me': ['user', ({ ctx }) => ok({
    email: ctx.user.email, name: ctx.user.name, role: ctx.user.role, realRole: ctx.user.realRole,
    device: ctx.device ? { location: ctx.device.location_name } : null,
    display: ctx.display ? { location: ctx.display.location_name } : null,
    servicenowUrl: appConfig().servicenowUrl,
    consentOn: consentSettings().on,
  })],

  'GET locations': ['user', () => ok(Db.read('locations').filter((l) => l.active)
    .map((l) => ({ id: l.id, name: l.name, campus: l.campus || 'Other' }))
    .sort((a, b) => a.campus.localeCompare(b.campus) || a.name.localeCompare(b.name)))],

  // ---------- iPad and TV links ----------
  'POST kiosk/setup': ['user', ({ body, ctx }) => linkDevice('kiosk', body, ctx)],
  'POST kiosk/unlink': ['user', ({ ctx }) => unlinkDevice('kiosk', ctx)],
  'POST tv/setup': ['user', ({ body, ctx }) => linkDevice('display', body, ctx)],
  'POST tv/unlink': ['user', ({ ctx }) => unlinkDevice('display', ctx)],

  'GET kiosk/info': ['device', ({ ctx }) => {
    touchDevice(ctx.device.id);
    return ok(Object.assign({ location: ctx.device.location_name }, kioskForm()));
  }],

  'POST kiosk/walkins': ['device', ({ body, ctx }) => {
    const netid = cleanStr(body.netid, 20).toLowerCase();
    const name = cleanStr(body.name, 100);
    const email = cleanStr(body.email, 200).toLowerCase();
    const issueType = cleanStr(body.issue_type, 100);
    const description = cleanStr(body.description, 1000);
    if (netid) {
      if (!NETID_RE.test(netid)) return bad('That NetID doesn\'t look right. It\'s usually letters then numbers, like abc123.');
    } else {
      if (!name) return bad('Enter your NetID, or your name and email.');
      if (!EMAIL_RE.test(email)) return bad('Enter a valid email address.');
    }
    if (issueType) {
      const parts = issueType.split(' · ');
      const known = Db.find('issues', (r) => r.label === parts[0] && r.active);
      if (!known) return bad('Please pick one of the issue buttons.');
      const opts = parseOptionsList(known.options);
      if (opts.length && opts.indexOf(parts[1]) < 0) return bad(`Pick which ${parts[0]} it is: ${opts.join(' or ')}.`);
      if (!opts.length && parts[1]) return bad('Please pick one of the issue buttons.');
      if (isOtherOption(parts[1]) && description.length < MIN_OTHER) return bad(`Type which ${parts[0].toLowerCase()} you need help with.`);
    } else if (description.length < MIN_DESCRIPTION) {
      return bad('Tap the issue that fits best, or tell us a bit more about what you need.');
    }
    const w = Db.locked(() => {
      const row = Db.insert('walkins', {
        created_at: nowIso(), location_id: ctx.device.location_id, device_id: ctx.device.id,
        netid: netid || null, name: netid ? (name || null) : name, email: netid ? null : email,
        issue_type: issueType || null, description: description || null, status: 'waiting',
        slack_status: slackMode() === 'off' ? 'off' : 'pending', slack_tries: 0,
      });
      recordEvent(row.id, 'checked_in', { via: 'ipad' });
      return row;
    });
    slackSend(w.id);
    return ok({ ok: true, id: w.id });
  }],

  'POST kiosk/walkins/:id/self-solved': ['device', ({ id, ctx }) => {
    const since = new Date(Date.now() - SELF_SOLVE_MINUTES * 60e3).toISOString();
    const done = Db.locked(() => {
      const w = findWalkin(id);
      if (!w || w.device_id !== ctx.device.id || w.status !== 'waiting' || w.created_at < since) return false;
      Db.update('walkins', w, { status: 'left', close_reason: 'self_solved', closed_at: nowIso() });
      recordEvent(id, 'left', { via: 'ipad', detail: 'self_solved' });
      return true;
    });
    if (!done) return bad('A consultant already has you. Let them know you\'re all set.', 409);
    slackRefresh(id);
    return ok();
  }],

  'POST kiosk/walkins/:id/consent': ['device', ({ id, body, ctx }) => {
    if (!consentSettings().on) return bad('The permission form is turned off.', 409);
    if (body.method !== 'phone') return bad('Sign the form in DocuSign on your phone.');
    const since = new Date(Date.now() - CONSENT_WINDOW_MINUTES * 60e3).toISOString();
    const done = Db.locked(() => {
      const w = findWalkin(id);
      if (!w || w.device_id !== ctx.device.id || ['waiting', 'claimed'].indexOf(w.status) < 0 || w.created_at < since || w.consent) return false;
      Db.update('walkins', w, { consent: 'phone', consent_at: nowIso(), consent_by: null });
      recordEvent(id, 'consent', { via: 'ipad', detail: 'phone' });
      return true;
    });
    if (!done) return bad('This check-in can\'t be changed here any more. Let your consultant know.', 409);
    return ok();
  }],

  // ---------- TV queue screen ----------
  'GET tv/queue': ['display', ({ q, ctx }) => {
    const d = ctx.display;
    const since = new Date(Date.now() - TV_WINDOW_HOURS * 3600e3).toISOString();
    const today = q.since && !isNaN(Date.parse(q.since)) ? new Date(q.since).toISOString() : since;
    const recent = Db.read('walkins', RECENT_ROWS).filter((w) => w.location_id === d.location_id);
    const rows = recent.filter((w) => ['waiting', 'claimed'].indexOf(w.status) >= 0 && w.created_at >= since)
      .sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id - b.id);
    const tvWho = (w) => {
      if (w.netid) return w.netid;
      const parts = String(w.name || '').trim().split(/\s+/).filter(Boolean);
      return parts.length > 1 ? `${parts[0]} ${parts[parts.length - 1][0].toUpperCase()}.` : parts[0] || 'Guest';
    };
    // Consultant's first name only. Never their NetID or email: with no name on file, '' ("a consultant").
    const by = (w) => {
      const u = w.claimed_by && Db.find('users', (x) => x.email === w.claimed_by);
      return String((u && u.name) || '').trim().split(/\s+/)[0] || '';
    };
    const callingSince = Date.now() - appConfig().tvCallingMinutes * 60e3;
    const claimed = rows.filter((w) => w.status === 'claimed').sort((a, b) => b.claimed_at.localeCompare(a.claimed_at));
    const pick = (w) => ({ id: w.id, who: tvWho(w), issue: w.issue_type || 'Something else', at: w.created_at });
    touchDevice(d.id);
    return ok({
      location: d.location_name,
      calling: claimed.filter((w) => Date.parse(w.claimed_at) >= callingSince).map((w) => Object.assign(pick(w), { by: by(w) })),
      waiting: rows.filter((w) => w.status === 'waiting').map(pick),
      helping: claimed.filter((w) => Date.parse(w.claimed_at) < callingSince).map((w) => ({ id: w.id, who: tvWho(w), by: by(w) })),
      helpedToday: recent.filter((w) => w.status === 'resolved' && w.closed_at >= today).length,
    });
  }],

  // ---------- Dashboard ----------
  'GET walkins': ['user', ({ q }) => {
    let rows = Db.read('walkins', RECENT_ROWS);
    if (q.view === 'open') rows = rows.filter((w) => w.status === 'waiting' || w.status === 'claimed');
    else {
      const since = q.since && !isNaN(Date.parse(q.since)) ? new Date(q.since).toISOString() : new Date(Date.now() - 24 * 3600e3).toISOString();
      rows = rows.filter((w) => w.created_at >= since || w.status === 'waiting' || w.status === 'claimed');
    }
    if (q.location) rows = rows.filter((w) => w.location_id === Number(q.location));
    return ok(rows.slice().reverse().slice(0, 500).map(decorate));
  }],

  'GET walkins/:id': ['user', ({ id, ctx }) => {
    const w = findWalkin(id);
    if (!w) return bad('Walk-in not found.', 404);
    noteView(id, ctx.user.email); // opening it shows personal details
    return ok(Object.assign(decorate(findWalkin(id)), { activity: activityFor(id) }));
  }],

  'POST walkins/:id/:action': ['user', ({ id, action, body, ctx }) => {
    const r = Db.locked(() => actOn(id, action, ctx.user.email, body, 'dashboard', ctx.user.role));
    if (r.error) return bad(r.error, r.code);
    slackRefresh(id);
    return ok(Object.assign(decorate(findWalkin(id)), { activity: activityFor(id) }));
  }],

  // ---------- Reports ----------
  'GET consultants': ['sup', () => ok(Db.read('users').filter((u) => u.active)
    .map((u) => ({ email: u.email, name: u.name, role: u.role }))
    .sort((a, b) => String(a.name || a.email).localeCompare(String(b.name || b.email))))],

  'GET reports': ['sup', ({ q }) => {
    const sel = reportRows(q);
    const rows = sel.rows;
    const avg = (pairs) => {
      const v = pairs.filter((x) => x[0] && x[1]).map((x) => (Date.parse(x[1]) - Date.parse(x[0])) / 60000);
      return v.length ? Math.round((v.reduce((s, n) => s + n, 0) / v.length) * 10) / 10 : null;
    };
    const group = (keyFn, extra) => {
      const m = {};
      rows.forEach((w) => { const k = keyFn(w); if (k == null) return; (m[k] = m[k] || []).push(w); });
      return Object.keys(m).map((k) => Object.assign({ label: k, n: m[k].length }, extra ? extra(m[k]) : {})).sort((a, b) => b.n - a.n);
    };
    const locName = {};
    Db.read('locations').forEach((l) => { locName[l.id] = l.name; });
    return ok({
      from: sel.from, to: sel.to, location: sel.loc,
      totals: {
        total: rows.length,
        resolved: rows.filter((w) => w.status === 'resolved').length,
        left_count: rows.filter((w) => w.status === 'left' && !w.close_reason).length,
        self_solved: rows.filter((w) => w.close_reason === 'self_solved').length,
        open: rows.filter((w) => w.status === 'waiting' || w.status === 'claimed').length,
        avg_wait_min: avg(rows.map((w) => [w.created_at, w.claimed_at])),
        avg_handle_min: avg(rows.map((w) => [w.claimed_at, w.closed_at])),
      },
      byLocation: group((w) => locName[w.location_id] || '?', (g) => ({ avg_wait_min: avg(g.map((w) => [w.created_at, w.claimed_at])) })),
      byIssue: group((w) => w.issue_type || 'Something else', (g) => ({ self_solved: g.filter((w) => w.close_reason === 'self_solved').length })),
      byConsultant: group((w) => (w.claimed_by ? userName(w.claimed_by) : null)),
      times: rows.map((w) => w.created_at),
    });
  }],

  'GET reports/export.csv': ['sup', ({ q }) => {
    const sel = reportRows(q, true);
    const cols = ['id', 'created_at', 'location', 'netid', 'name', 'email', 'issue_type', 'description', 'status',
      'claimed_by', 'claimed_at', 'ticket', 'closed_at', 'closed_by', 'close_reason', 'notes', 'consent', 'consent_at', 'consent_by'];
    const cell = (v) => {
      let s = v == null ? '' : String(v);
      if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
      return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const csv = [cols.join(','), ...sel.rows.map(decorate).map((r) => cols.map((c) => cell(r[c])).join(','))].join('\r\n');
    return { status: 200, text: csv, contentType: 'text/csv', filename: `walkins-${sel.from.slice(0, 10)}-to-${sel.to.slice(0, 10)}.csv` };
  }],

  // ---------- Admin ----------
  'GET admin': ['admin', () => ok(adminData())],

  'POST admin/consent': ['admin', ({ body }) => {
    const url = String(body.url || '').trim();
    if (body.on !== false && !url) return bad('Add the DocuSign form link. People sign the form there.');
    if (url && !/^https?:\/\/[^\s]+$/i.test(url)) return bad('The form link must start with https:// or http://');
    if (url.length > 300) return bad('That link is too long for a QR code people can scan easily.');
    const text = String(body.text || '').split(/\n\s*\n/).map((x) => x.replace(/\s+/g, ' ').trim()).filter(Boolean).join('\n\n');
    if (text.length < 20) return bad('Enter the permission text people agree to.');
    if (text.length > CONSENT_MAX) return bad(`Keep the text under ${CONSENT_MAX} characters so it fits on the iPad.`);
    Db.locked(() => {
      Db.setSetting('consent_on', body.on === false ? '0' : '1');
      Db.setSetting('consent_url', url);
      Db.setSetting('consent_text', text);
    });
    return ok();
  }],

  'POST admin/users': ['admin', ({ body, ctx }) => {
    const email = cleanStr(body.email, 200).toLowerCase();
    const role = ROLES.indexOf(body.role) >= 0 ? body.role : 'consultant';
    if (!EMAIL_RE.test(email)) return bad('Enter a valid email.');
    const domains = appConfig().allowedDomains;
    if (domains.indexOf(email.split('@')[1]) < 0) return bad(`Email must end in ${domains.map((d) => '@' + d).join(' or ')}.`);
    const active = body.active === false ? 0 : 1;
    if (email === ctx.user.email && (!active || role !== 'admin')) return bad('You can\'t remove your own admin access.');
    const name = cleanStr(body.name, 100) || null;
    Db.locked(() => {
      const u = Db.find('users', (x) => x.email === email);
      if (u) Db.update('users', u, { role, active, name: name || u.name });
      else Db.insert('users', { email, name, role, active, created_at: nowIso() });
    });
    return ok();
  }],

  'POST admin/users/slack': ['admin', ({ body }) => {
    const email = cleanStr(body.email, 200).toLowerCase();
    const sid = cleanStr(body.slack_user_id, 20).toUpperCase();
    if (sid && !/^[UW][A-Z0-9]{6,19}$/.test(sid)) return bad('Slack member IDs look like U012ABCDEF. In Slack: profile, ⋮, Copy member ID.');
    const found = Db.locked(() => {
      const u = Db.find('users', (x) => x.email === email);
      if (!u) return false;
      if (sid) Db.read('users').filter((x) => x.slack_user_id === sid && x.email !== email).forEach((x) => Db.update('users', Db.find('users', (y) => y.email === x.email), { slack_user_id: null }));
      Db.update('users', Db.find('users', (x) => x.email === email), { slack_user_id: sid || null });
      return true;
    });
    return found ? ok() : bad('No consultant with that email.', 404);
  }],

  'POST admin/locations': ['admin', ({ body }) => {
    const extra = {};
    if (typeof body.campus === 'string') extra.campus = cleanStr(body.campus, 60) || null;
    return saveRow('locations', 'name', 100, body, extra);
  }],

  'POST admin/issues': ['admin', ({ body }) => {
    const extra = {};
    if (!(body.sort == null || body.sort === '')) extra.sort = Number(body.sort);
    else if (!body.id) extra.sort = 100;
    if (typeof body.options === 'string') extra.options = parseOptionsList(body.options).map((o) => o.slice(0, 40)).join(',');
    if (String(body.label || '').indexOf(' · ') >= 0) return bad('Button text can\'t contain " · ".');
    if (typeof body.help_url === 'string') {
      const u = body.help_url.trim();
      if (u && !/^https:\/\/[^\s]+$/i.test(u)) return bad('The self-help link must start with https://');
      if (u.length > 300) return bad('That link is too long for a QR code people can scan easily.');
      extra.help_url = u || null;
      extra.help_title = cleanStr(body.help_title, 80) || null;
    }
    if (body.option_help && typeof body.option_help === 'object') {
      const out = {};
      for (const k of Object.keys(body.option_help)) {
        const v = body.option_help[k];
        const u = String((v && v.url) || '').trim();
        if (!u) continue;
        if (!/^https:\/\/[^\s]+$/i.test(u)) return bad(`The self-help link for ${cleanStr(k, 40)} must start with https://`);
        if (u.length > 300) return bad('That link is too long for a QR code people can scan easily.');
        out[cleanStr(k, 40)] = { url: u, title: cleanStr(v.title, 80) };
      }
      extra.option_help = JSON.stringify(out);
    }
    return saveRow('issues', 'label', 60, body, extra);
  }],

  'POST admin/devices/:id/revoke': ['admin', ({ id }) => {
    Db.locked(() => { const d = Db.byId('devices', id); if (d) Db.update('devices', d, { revoked_at: nowIso() }); });
    return ok();
  }],
};

// The iPad form: issue buttons, self-help QR codes and the permission form. The same for every
// iPad, and it only changes when an admin edits the issue buttons or the form, so it's built once
// and kept in the shared cache (one cache trip instead of the tabs plus a trip per QR code).
function kioskForm() {
  const c = CacheService.getScriptCache();
  const key = `kform:${Db.version('issues')}:${Db.version('settings')}`;
  const hit = c.get(key);
  if (hit) return JSON.parse(hit);
  const consent = consentSettings();
  const rows = Db.read('issues').filter((r) => r.active).sort((a, b) => (a.sort || 0) - (b.sort || 0) || a.label.localeCompare(b.label));
  const form = {
    minDescription: MIN_DESCRIPTION,
    minOther: MIN_OTHER,
    consent: consent.on ? { text: consent.text, url: consent.url || null, qr: consent.url ? qrSvg(consent.url) : null } : null,
    issues: rows.map((r) => {
      const options = parseOptionsList(r.options);
      const optionHelp = {};
      const oh = parseOptionHelpMap(r.option_help, options);
      Object.keys(oh).forEach((o) => { optionHelp[o] = Object.assign({}, oh[o], { qr: qrSvg(oh[o].url) }); });
      return { label: r.label, options, help: r.help_url ? { url: r.help_url, title: r.help_title || '', qr: qrSvg(r.help_url) } : null, optionHelp };
    }),
  };
  try { c.put(key, JSON.stringify(form), CACHE_SECONDS); } catch (e) { /* too big for one entry: build it each time */ }
  return form;
}

// Everything the Admin page shows, in one answer. Also sent back after each Admin change, so the
// page redraws from that answer instead of asking again (one trip per save instead of two).
function adminData() {
  return {
    users: Db.read('users').map((u) => ({ email: u.email, name: u.name, role: u.role, active: u.active, slack_user_id: u.slack_user_id }))
      .sort((a, b) => b.active - a.active || a.role.localeCompare(b.role) || a.email.localeCompare(b.email)),
    locations: Db.read('locations').map(strip).sort((a, b) => b.active - a.active || String(a.campus).localeCompare(String(b.campus)) || a.name.localeCompare(b.name)),
    issues: Db.read('issues').map(strip).sort((a, b) => b.active - a.active || a.sort - b.sort || a.label.localeCompare(b.label)),
    devices: Db.read('devices').filter((d) => !d.revoked_at).map((d) => {
      const l = Db.byId('locations', d.location_id);
      return { id: d.id, kind: d.kind, location: l ? l.name : '', created_by: d.created_by, created_at: d.created_at, last_seen: d.last_seen };
    }).reverse(),
    adminEmails: appConfig().adminEmails,
    retentionDays: appConfig().retentionDays,
    slack: slackMode(),
    // The Sheet is where everything is stored now; this keeps the Admin page's summary line happy.
    sheets: { mode: 'on', target: 'stored in this Google Sheet', tab: TABLES.walkins.tab, queued: 0, activityQueued: 0 },
    consent: Object.assign(consentSettings(), { max: CONSENT_MAX, defaultText: CONSENT_DEFAULT_TEXT }),
  };
}

function strip(r) {
  const o = {};
  Object.keys(r).forEach((k) => { if (k !== '_row') o[k] = r[k]; });
  return o;
}

// Add a new row (no id) or edit/enable/disable an existing one (with id).
function saveRow(table, col, max, body, extra) {
  const value = cleanStr(body[col], max);
  const active = body.active === false ? 0 : 1;
  return Db.locked(() => {
    const clash = value && Db.find(table, (r) => String(r[col]).toLowerCase() === value.toLowerCase() && r.id !== Number(body.id));
    if (clash) return bad('That one already exists.');
    if (body.id) {
      const r = Db.byId(table, body.id);
      if (!r) return bad('Not found.', 404);
      const fields = Object.assign({ active }, extra);
      if (value) fields[col] = value;
      Db.update(table, r, fields);
    } else {
      if (!value) return bad('Enter a name.');
      const row = Object.assign({ active: 1 }, extra);
      row[col] = value;
      Db.insert(table, row);
    }
    return ok();
  });
}

// The walk-ins a report covers. Walk-ins are added in time order, so when the range starts
// after the oldest of the newest 600 (the usual "this week"), those cached rows are all it needs
// and the Sheet isn't read at all. Longer ranges read the whole tab; for the on-screen report
// (not the CSV export) that read is kept in the shared cache without personal details, so
// changing filters or reopening the page doesn't read it again until a walk-in changes.
const REPORT_COLS = ['id', 'created_at', 'location_id', 'issue_type', 'status', 'claimed_by', 'claimed_at', 'closed_at', 'closed_by', 'close_reason'];
function reportSource(from, full) {
  const recent = Db.read('walkins', RECENT_ROWS);
  if (recent.length < RECENT_ROWS || (recent.length && recent[0].created_at <= from)) return recent;
  if (full) return Db.read('walkins');
  const key = 'rep:' + Db.version('walkins');
  const hit = Db.cacheGet(key);
  if (hit) return hit.map((v) => { const o = {}; REPORT_COLS.forEach((k, i) => { o[k] = v[i]; }); return o; });
  const rows = Db.read('walkins');
  Db.cachePut(key, rows.map((w) => REPORT_COLS.map((k) => w[k])));
  return rows;
}

function reportRows(q, full) {
  const from = q.from && !isNaN(Date.parse(q.from)) ? new Date(q.from).toISOString() : new Date(Date.now() - 7 * 24 * 3600e3).toISOString();
  const to = q.to && !isNaN(Date.parse(q.to)) ? new Date(q.to).toISOString() : new Date().toISOString();
  const lid = Number(q.location);
  const loc = Number.isInteger(lid) && lid > 0 ? lid : null;
  const pick = (w) => w.created_at >= from && w.created_at < to && (!loc || w.location_id === loc);
  return { from, to, loc, rows: reportSource(from, full).filter(pick) };
}

function linkDevice(kind, body, ctx) {
  const loc = Db.byId('locations', body.location_id);
  if (!loc || !loc.active) return bad('Pick a location.');
  const token = newToken();
  const old = kind === 'kiosk' ? ctx.device : ctx.display;
  Db.locked(() => {
    if (old) Db.update('devices', Db.byId('devices', old.id), { revoked_at: nowIso() });
    Db.insert('devices', { kind, location_id: loc.id, token_hash: sha256Hex(token), created_by: ctx.user.email, created_at: nowIso() });
  });
  return { status: 200, body: { ok: true }, device: { slot: kind === 'kiosk' ? 'kiosk' : 'tv', token } };
}

function unlinkDevice(kind, ctx) {
  const old = kind === 'kiosk' ? ctx.device : ctx.display;
  if (old) Db.locked(() => Db.update('devices', Db.byId('devices', old.id), { revoked_at: nowIso() }));
  return { status: 200, body: { ok: true }, device: { slot: kind === 'kiosk' ? 'kiosk' : 'tv', token: '' } };
}

// Last-seen is only for the Admin page, so it's written at most every 10 minutes.
function touchDevice(id) {
  const d = Db.byId('devices', id);
  if (d && (!d.last_seen || Date.now() - Date.parse(d.last_seen) > 10 * 60e3)) {
    Db.locked(() => Db.update('devices', Db.byId('devices', id), { last_seen: nowIso() }));
  }
}
