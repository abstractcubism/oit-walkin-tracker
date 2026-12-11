// Small helpers shared by every page. No framework, no build step.

// Admins can look at the app as a consultant or supervisor would ("View as" in the menu).
// Saved in this browser only; the server only lets an admin lower their own access this way.
const viewAs = () => { try { return localStorage.getItem('viewAs') || ''; } catch { return ''; } };
const isSupervisor = (role) => role === 'supervisor' || role === 'admin';
const ROLE_NAMES = { consultant: 'Consultant', supervisor: 'Supervisor', admin: 'Admin' };

async function api(path, body) {
  const headers = viewAs() ? { 'X-View-As': viewAs() } : {};
  const opts = body === undefined ? { headers } : { method: 'POST', headers: Object.assign(headers, { 'Content-Type': 'application/json' }), body: JSON.stringify(body) };
  const r = await fetch(path, opts);
  if (r.status === 401 && !location.pathname.startsWith('/kiosk') && !location.pathname.startsWith('/tv')) {
    location.href = '/login?next=' + encodeURIComponent(location.pathname + location.search);
    throw new Error('Signed out');
  }
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(data.error || `Request failed (${r.status})`), { status: r.status });
  return data;
}

// el('div', {class: 'x', onclick: fn}, 'text', child) -> element. Strings are always text, never HTML.
function el(tag, attrs, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (k === 'class') e.className = v;
    else e.setAttribute(k, v === true ? '' : v);
  }
  for (const k of kids.flat()) if (k != null && k !== false) e.append(k instanceof Node ? k : String(k));
  return e;
}

const fmtTime = (iso) => (iso ? new Date(iso).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : '');
const fmtDateTime = (iso) => (iso ? new Date(iso).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '');
function minutesSince(iso, until) {
  return Math.max(0, Math.round(((until ? new Date(until) : new Date()) - new Date(iso)) / 60000));
}
function ago(iso) {
  const m = minutesSince(iso);
  return m < 1 ? 'just now' : m < 60 ? `${m} min` : `${Math.floor(m / 60)}h ${m % 60}m`;
}
const who = (w) => w.netid || w.name || '(erased)';
const STATUS = { waiting: 'Waiting', claimed: 'Claimed', resolved: 'Resolved', left: 'Left' };
const chip = (s) => el('span', { class: 'chip ' + s }, STATUS[s] || s);
// "Left", or "Fixed it themselves" when they used the self-help link (or a consultant marked it so).
const closedLabel = (w) => (w.close_reason === 'self_solved' ? 'Fixed it themselves' : STATUS[w.status] || w.status);

// Software remediation permission form, the last iPad check-in step.
// ok = a consultant can work on the device; otherwise they should get it signed first.
function consentState(w) {
  switch (w.consent) {
    case 'signed': return { ok: true, short: 'Form signed', long: 'Signed on the iPad' };
    case 'confirmed': return { ok: true, short: 'Form signed', long: 'Marked signed by ' + (w.consent_by_name || w.consent_by || 'a consultant') };
    case 'phone': return { ok: false, short: 'Form: on phone', long: 'Signing the DocuSign form on their phone. Check it was finished.' };
    default: return { ok: false, short: 'Form not signed', long: 'Not signed' };
  }
}

// Status messages go into one live region that exists from page load, so screen readers
// announce them (WCAG 4.1.3). The same region shows the toast on screen.
function liveRegion() {
  let r = document.getElementById('toast');
  if (!r) { r = el('div', { id: 'toast', class: 'toast', role: 'status', 'aria-live': 'polite' }); document.body.append(r); }
  return r;
}
let toastTimer = null;
function toast(msg) {
  const t = liveRegion();
  t.textContent = '';
  // Clearing first and setting on the next frame makes repeat messages announce again.
  requestAnimationFrame(() => { t.textContent = msg; });
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.textContent = ''; }, 4000);
}
// Announce to screen readers only, without a visible toast.
function announce(msg) {
  let r = document.getElementById('announce');
  if (!r) { r = el('div', { id: 'announce', class: 'sr-only', role: 'status', 'aria-live': 'polite' }); document.body.append(r); }
  r.textContent = '';
  requestAnimationFrame(() => { r.textContent = msg; });
}
document.addEventListener('DOMContentLoaded', () => { liveRegion(); });

// The Rutgers R. Only the official file from University Communications and Marketing is ever shown
// (put it at public/brand/rutgers-logo.svg, see public/brand/README.md). Until it is there, the
// university's name shows in plain text. BRAND_ALT must say exactly what the file says.
const BRAND_SRC = '/brand/rutgers-logo.svg';
const BRAND_ALT = 'Rutgers University, Office of Information Technology';
function brandMark(attrs) {
  const box = el('span', Object.assign({ class: 'brandmark' }, attrs || {}));
  const text = () => box.replaceChildren(el('span', { class: 'brand-text' }, 'Rutgers University'));
  if (brandMark.missing) { text(); return box; }
  const img = el('img', { src: BRAND_SRC, alt: BRAND_ALT, height: '36' });
  img.addEventListener('error', () => { brandMark.missing = true; text(); });
  box.append(img);
  return box;
}

// Link to a ticket in ServiceNow. nav_to.do keeps ServiceNow's normal frame; task.do covers
// incidents, requests, RITMs and tasks, so one format works for every ticket number.
function servicenowLink(base, ticket) {
  return `${base}/nav_to.do?uri=${encodeURIComponent('task.do?sysparm_query=number=' + ticket)}`;
}

// Top navigation for staff pages: skip link, Rutgers R, page links, who is signed in.
// The bar is drawn at once from who was signed in last time in this browser, then checked
// against the server; if that changed (another account, or a new role) the page reloads.
const ME_KEY = 'walkin.me';
function rememberedMe() {
  try { const m = JSON.parse(localStorage.getItem(ME_KEY) || 'null'); return m && m.viewAs === viewAs() ? m.me : null; } catch { return null; }
}
function rememberMe(me) {
  try { if (me) localStorage.setItem(ME_KEY, JSON.stringify({ viewAs: viewAs(), me })); else localStorage.removeItem(ME_KEY); } catch {}
}
async function staffNav(active) {
  const fresh = api('/api/me').then((me) => { rememberMe(me); return me; }, (e) => { rememberMe(null); throw e; });
  const known = rememberedMe();
  if (known) {
    drawStaffNav(active, known);
    fresh.then((me) => {
      if (me.email !== known.email || me.role !== known.role || me.realRole !== known.realRole) location.reload();
      else if (me.name !== known.name) drawStaffNav(active, me);
    }).catch(() => {});
    return known;
  }
  // First visit in this browser: the logo right away, the rest when the server answers.
  drawStaffNav(active, null);
  const me = await fresh;
  drawStaffNav(active, me);
  return me;
}
// Lucide "house" (ISC License), inlined because staff pages don't all load icons.js.
function homeIcon() {
  const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  for (const [k, v] of Object.entries({ viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': '2', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true', focusable: 'false', class: 'icon' })) s.setAttribute(k, v);
  s.innerHTML = '<path d="M15 21v-8a1 1 0 0 0-1-1h-4a1 1 0 0 0-1 1v8"/><path d="M3 10a2 2 0 0 1 .709-1.528l7-6a2 2 0 0 1 2.582 0l7 6A2 2 0 0 1 21 10v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>';
  return s;
}
function drawStaffNav(active, me) {
  const old = document.querySelector('body > header.staff');
  if (old) old.remove();
  if (!me) {
    document.body.prepend(el('header', { class: 'staff', 'aria-hidden': 'true' }, el('div', { class: 'topbar' }, el('span', { class: 'brand' }, brandMark()))));
    return;
  }
  // Home is the start screen (pick a location, or set this device up as a kiosk or TV).
  const links = [['/setup', 'Home', 'house'], ['/dashboard', 'Queue']];
  if (isSupervisor(me.role)) links.push(['/reports', 'Reports']);
  if (me.role === 'admin') links.push(['/admin', 'Admin']);
  // Admins only: switch what the app shows, to check what consultants and supervisors see.
  let switcher = null;
  if (me.realRole === 'admin') {
    const sel = el('select', { 'aria-label': 'View the app as', class: me.role === 'admin' ? 'view-as' : 'view-as on', onchange: () => {
      try { if (sel.value === 'admin') localStorage.removeItem('viewAs'); else localStorage.setItem('viewAs', sel.value); } catch {}
      location.href = '/dashboard';
    } }, Object.entries(ROLE_NAMES).map(([v, t]) => el('option', { value: v }, 'View as ' + t)));
    sel.value = me.role;
    switcher = sel;
  }
  const display = me.name || me.email.split('@')[0];
  const initials = display.split(/[\s.]+/).filter(Boolean).slice(0, 2).map((w) => w[0].toUpperCase()).join('');
  const main = document.querySelector('main');
  if (main && !main.id) main.id = 'main';
  const header = el('header', { class: 'staff' },
    el('a', { class: 'skip', href: '#main' }, 'Skip to main content'),
    el('nav', { class: 'topbar', 'aria-label': 'Main' },
      // The logo also goes home; it is skipped by Tab since the Home link right after it does the same.
      el('a', { class: 'brand', href: '/setup', tabindex: '-1', 'aria-label': 'Home' }, brandMark()),
      links.map(([href, label, ic]) => el('a', { href, class: 'nav', 'aria-current': href === active ? 'page' : null }, ic ? homeIcon() : null, label)),
      switcher,
      el('span', { class: 'me', title: me.email }, el('span', { class: 'avatar', 'aria-hidden': 'true' }, initials), el('span', { class: 'hide-sm' }, display)),
      el('button', { onclick: async () => { rememberMe(null); await api('/api/auth/logout', {}); location.href = '/login'; } }, 'Sign out')));
  document.body.prepend(header);
  labelEmptyHeaders();
}

// Table columns that hold only buttons get a name for screen readers (WCAG 1.3.1).
function labelEmptyHeaders() {
  document.querySelectorAll('th').forEach((th) => { if (!th.textContent.trim()) th.append(el('span', { class: 'sr-only' }, 'Actions')); });
}
