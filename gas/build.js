// Builds the Apps Script project into gas/dist/, ready for `clasp push` (or copy-paste).
//
// The pages are the same files as the Node app (public/*.html). This step inlines their
// stylesheet, scripts and logo, and points fetch('/api/...'), links and location changes at the
// Apps Script shell instead (see src/Shell.html), so there's one copy of every page to maintain.
//
//   node gas/build.js
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const pub = path.join(root, 'public');
const src = path.join(__dirname, 'src');
const out = path.join(__dirname, 'dist');

const PAGES = { setup: 'setup.html', kiosk: 'kiosk.html', tv: 'tv.html', dashboard: 'dashboard.html', walkin: 'walkin.html', reports: 'reports.html', admin: 'admin.html' };

const read = (f) => fs.readFileSync(f, 'utf8');
const scriptSafe = (s) => s.replace(/<\/script/gi, '<\\/script');

// Browser code: send navigation and API calls through the shell.
function adaptJs(js) {
  const out = js
    .replace(/\blocation\.href\s*=\s*([^;\n]+);/g, 'APP.go($1);')
    .replace(/\blocation\.reload\(\)/g, 'APP.reload()')
    .replace(/\blocation\.(pathname|search)\b/g, 'APP.$1')
    .replace(/(^|[^.\w])fetch\(/g, '$1APP.fetch(');
  const left = out.match(/(^|[^.\w])location\.\w+/g);
  if (left) throw new Error(`Unhandled location use: ${left.join(', ')}`);
  return out;
}

// Runs first in every page: the APP object the adapted code above calls.
const SHIM = `<script>
(function () {
  var H = parent.WALKIN_HOST;
  window.APP = {
    get pathname() { return H.path; },
    get search() { return H.search; },
    go: function (u) { H.go(String(u)); },
    reload: function () { H.reload(); },
    fetch: function (p, o) { return H.fetch(p, o); },
  };
  // Links inside the app change the page in place; links to other sites open a new tab.
  document.addEventListener('click', function (e) {
    var a = e.target && e.target.closest && e.target.closest('a[href]');
    if (!a || e.defaultPrevented) return;
    var href = a.getAttribute('href') || '';
    if (/^\\/api\\//.test(href)) { e.preventDefault(); H.download(href); }
    else if (href.charAt(0) === '/') { e.preventDefault(); H.go(href); }
    else if (/^https?:/i.test(href)) { a.target = '_blank'; a.rel = 'noopener'; }
  });
})();
</script>
<style>#out { display: none !important; }</style>`;

function build() {
  fs.rmSync(out, { recursive: true, force: true });
  fs.mkdirSync(out, { recursive: true });

  const css = read(path.join(pub, 'app.css'));
  const logo = 'data:image/svg+xml;base64,' + fs.readFileSync(path.join(pub, 'brand', 'rutgers-logo.svg')).toString('base64');
  const signOut = "el('button', { onclick: async () => { await api('/api/auth/logout', {}); location.href = '/login'; } }, 'Sign out')";
  let common = read(path.join(pub, 'common.js'));
  if (!common.includes(signOut)) throw new Error('common.js: Sign out button changed; update gas/build.js');
  // Google handles sign-in, so there's no Sign out here (they'd sign out of Google instead).
  common = common.replace(signOut, 'null').replace("const BRAND_SRC = '/brand/rutgers-logo.svg';", `const BRAND_SRC = '${logo}';`);
  common = adaptJs(common);
  const icons = read(path.join(pub, 'icons.js'));

  for (const [name, file] of Object.entries(PAGES)) {
    let html = read(path.join(pub, file));
    html = html.replace('<link rel="stylesheet" href="/app.css">', () => `<style>\n${css}\n</style>`);
    html = html.replace('<script src="/common.js"></script>', () => `${SHIM}\n<script>\n${scriptSafe(common)}\n</script>`);
    html = html.replace('<script src="/icons.js"></script>', () => `<script>\n${scriptSafe(icons)}\n</script>`);
    if (/(src|href)="\/(app\.css|common\.js|icons\.js)"/.test(html)) throw new Error(`${file}: asset not inlined`);
    // Adapt the page's own inline scripts (the ones without a src).
    html = html.replace(/<script>([\s\S]*?)<\/script>/g, (m, js) => (js.includes('window.APP = {') ? m : `<script>${adaptJs(js)}</script>`));
    fs.writeFileSync(path.join(out, `page_${name}.html`), html);
  }

  for (const f of fs.readdirSync(src)) fs.copyFileSync(path.join(src, f), path.join(out, f));
  // QR code generator (MIT, Kazuhiko Arase), used to draw the self-help and DocuSign codes.
  const qr = read(require.resolve('qrcode-generator'));
  fs.writeFileSync(path.join(out, 'Vendor_qrcode.js'), qr);
  return out;
}

if (require.main === module) console.log(`Built ${build()}`);
module.exports = { build, adaptJs, PAGES };
