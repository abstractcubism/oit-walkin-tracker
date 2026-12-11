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
    signOut: function () { H.signOut(); },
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
</script>`;

// Sign out means signing out of Google here (the app has no sign-in of its own).
const SIGN_OUT = "await api('/api/auth/logout', {}); location.href = '/login';";
function signOutToGoogle(code, file) {
  if (!code.includes(SIGN_OUT)) throw new Error(`${file}: Sign out code changed; update gas/build.js`);
  return code.split(SIGN_OUT).join('APP.signOut();');
}

// Smaller pages: comment-only lines dropped from scripts (blank lines are kept, as they may be
// inside a multi-line string), comments and extra spaces from the
// stylesheet. Only whole lines that are comments are dropped, so code is never touched.
const slimJs = (js) => js.split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n');
const slimCss = (css) => css.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\s*\n\s*/g, '\n').replace(/\n+/g, '\n').trim();
// Apps Script drops HTML comments from files it serves; do the same before bundling.
const noComments = (h) => h.replace(/<!--[\s\S]*?-->/g, '');

// What the first load carries, by the screen it opens on (see doGet in Main.js). An iPad or TV
// gets only its own page and setup (for the 3-second hold); staff get the staff pages.
const BUNDLES = {
  all: Object.keys(PAGES),
  staff: ['setup', 'dashboard', 'walkin', 'reports', 'admin'],
  kiosk: ['kiosk', 'setup'],
  tv: ['tv', 'setup'],
};
const bootSafe = (s) => s.replace(/<\//g, '<\\/').replace(/<!--/g, '<\\u0021--');

function build() {
  fs.rmSync(out, { recursive: true, force: true });
  fs.mkdirSync(out, { recursive: true });

  const css = slimCss(read(path.join(pub, 'app.css')));
  const logo = 'data:image/svg+xml;base64,' + fs.readFileSync(path.join(pub, 'brand', 'rutgers-logo.svg')).toString('base64');
  let common = read(path.join(pub, 'common.js'));
  common = common.replace("const BRAND_SRC = '/brand/rutgers-logo.svg';", `const BRAND_SRC = '${logo}';`);
  common = slimJs(adaptJs(signOutToGoogle(common, 'common.js')));
  const icons = slimJs(read(path.join(pub, 'icons.js')));

  // The stylesheet, common.js (with the logo) and icons are the same in every page, so they're
  // kept once (shared_*.html) and pages hold a plain-text marker (not an HTML comment: Apps Script strips those); the shell (and page() in Main.js) puts
  // them back. That keeps the first load about a third of the size.
  const shared = {
    css: `<style>\n${css}\n</style>`,
    common: `${SHIM}\n<script>\n${scriptSafe(common)}\n</script>`,
    icons: `<script>\n${scriptSafe(icons)}\n</script>`,
  };
  for (const [k, v] of Object.entries(shared)) fs.writeFileSync(path.join(out, `shared_${k}.html`), v);

  for (const [name, file] of Object.entries(PAGES)) {
    let html = read(path.join(pub, file));
    if (name === 'setup') html = signOutToGoogle(html, file);
    html = html.replace('<link rel="stylesheet" href="/app.css">', '@@SHARED:css@@');
    html = html.replace('<script src="/common.js"></script>', '@@SHARED:common@@');
    html = html.replace('<script src="/icons.js"></script>', '@@SHARED:icons@@');
    if (/(src|href)="\/(app\.css|common\.js|icons\.js)"/.test(html)) throw new Error(`${file}: asset not inlined`);
    // Adapt the page's own inline scripts (the ones without a src).
    html = html.replace(/<script>([\s\S]*?)<\/script>/g, (m, js) => `<script>${slimJs(adaptJs(js))}</script>`);
    html = html.replace(/<style>([\s\S]*?)<\/style>/g, (m, c) => `<style>${slimCss(c)}</style>`);
    fs.writeFileSync(path.join(out, `page_${name}.html`), html);
  }

  // The first-load bundles: each one file, so doGet reads one file instead of ten.
  const sharedOut = {};
  for (const k of Object.keys(shared)) sharedOut[k] = noComments(shared[k]);
  for (const [kind, names] of Object.entries(BUNDLES)) {
    const pages = {};
    for (const n of names) pages[n] = noComments(read(path.join(out, `page_${n}.html`)));
    // A whole <script> element: Apps Script checks every file it reads is valid HTML, and bare
    // JSON full of page markup isn't.
    fs.writeFileSync(path.join(out, `boot_${kind}.html`), `<script>var BOOT = ${bootSafe(JSON.stringify({ pages, shared: sharedOut }))};</script>`);
  }

  for (const f of fs.readdirSync(src)) fs.copyFileSync(path.join(src, f), path.join(out, f));
  // QR code generator (MIT, Kazuhiko Arase), used to draw the self-help and DocuSign codes.
  const qr = read(require.resolve('qrcode-generator'));
  fs.writeFileSync(path.join(out, 'Vendor_qrcode.js'), qr);
  return out;
}

if (require.main === module) console.log(`Built ${build()}`);
module.exports = { build, adaptJs, PAGES, BUNDLES, SHARED: ['css', 'common', 'icons'] };
