// Try the Apps Script version on your own computer, with no Google account or deployment:
//
//   npm run gas:dev        then open http://localhost:3100
//
// It builds gas/dist, runs it against the fake Apps Script in gas/mock.js (an in-memory Sheet
// that starts empty each time), and stands in for google.script.run in the browser.
// You're signed in as DEV_USER (default test-admin@scarletmail.rutgers.edu, an admin).
// Open /as?email=someone@scarletmail.rutgers.edu to act as someone else. Slack is off.
const http = require('http');
const fs = require('fs');
const path = require('path');
const { build } = require('./build');
const { createGas } = require('./mock');

const PORT = Number(process.env.PORT || 3100);
const ADMIN = process.env.DEV_USER || 'test-admin@scarletmail.rutgers.edu';

function start(port = PORT) {
  const dist = build();
  const gas = createGas({ dist, props: { ADMIN_EMAILS: ADMIN, APP_URL: `http://localhost:${port}/` }, quiet: false });
  gas.call('setupApp');

  // Plays the part of google.script.run / history / url in the browser.
  const prelude = `<script>
  window.WALKIN_DEV = true;
  window.google = { script: {
    run: (function make(ok, fail) {
      var o = { withSuccessHandler: function (f) { return make(f, fail); }, withFailureHandler: function (f) { return make(ok, f); } };
      ['apiCall', 'page', 'bootData'].forEach(function (fn) {
        o[fn] = function () {
          fetch('/rpc', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ fn: fn, args: [].slice.call(arguments) }) })
            .then(function (r) { return r.json(); })
            .then(function (d) { if (d.error) throw new Error(d.error); ok && ok(d.result); })
            .catch(function (e) { fail && fail(e); });
        };
      });
      return o;
    })(),
    history: {
      push: function (s, p) { history.pushState(s, '', '?' + new URLSearchParams(p)); },
      replace: function (s, p) { history.replaceState(s, '', '?' + new URLSearchParams(p)); },
      setChangeHandler: function (f) { addEventListener('popstate', function () { f({ location: { parameter: Object.fromEntries(new URLSearchParams(location.search)) } }); }); },
    },
    url: { getLocation: function (f) { f({ parameter: Object.fromEntries(new URLSearchParams(location.search)) }); } },
  } };
  </script>`;

  const users = {}; // browser cookie -> email
  const server = http.createServer((req, res) => {
    const cookie = /devuser=([^;]+)/.exec(req.headers.cookie || '');
    const email = (cookie && users[cookie[1]]) || ADMIN;
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/as') {
      const id = Math.random().toString(36).slice(2);
      users[id] = String(url.searchParams.get('email') || ADMIN).toLowerCase();
      res.writeHead(302, { 'Set-Cookie': `devuser=${id}; Path=/`, Location: '/' });
      return res.end();
    }
    if (url.pathname === '/signed-out') {
      // Stands in for Google's sign-out: pick who to sign in as next.
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(`<!doctype html><meta name="viewport" content="width=device-width"><title>Signed out</title>
        <body style="font:16px system-ui;margin:2em;background:#f4f1ec"><h1 style="font-size:22px">Signed out</h1>
        <p>In the real app this signs out of Google. Here, pick who to sign in as:</p>
        <form action="/as"><label>Email <input name="email" value="${ADMIN}" size="40"></label> <button>Sign in</button></form>`);
    }
    if (url.pathname === '/rpc' && req.method === 'POST') {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        const { fn, args } = JSON.parse(body);
        let out;
        try {
          if (!['apiCall', 'page', 'bootData'].includes(fn)) throw new Error('Unknown function');
          out = { result: gas.as(email).call(fn, ...args) };
        } catch (e) { out = { error: e.message }; }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(out));
      });
      return;
    }
    if (url.pathname === '/') {
      const boot = gas.as(email).call('bootJson');
      const shell = fs.readFileSync(path.join(dist, 'Shell.html'), 'utf8').replace('<script>', prelude + '<script>').replace('<?!= boot ?>', () => boot);
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(shell);
    }
    res.writeHead(404); res.end('Not found');
  });
  return new Promise((r) => server.listen(port, () => r({ server, gas, port: server.address().port })));
}

if (require.main === module) {
  start().then(({ port }) => console.log(`Apps Script version (local stand-in) on http://localhost:${port}  (signed in as ${ADMIN})`));
}
module.exports = { start };
