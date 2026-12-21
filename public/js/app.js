// ── Shared utilities ────────────────────────────────────────────────────────

function escHtml(s) {
  if (!s) return '';
  return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
}

// ── Modern Chart.js defaults (applied once, app-wide) ───────────────────────
// Clean, premium look: no vertical chartjunk, faint horizontal grid, no axis
// borders, soft rounded tooltips with point markers, circle legend keys,
// rounded bars, smooth lines, points hidden until hover.
(function modernizeCharts() {
  if (typeof Chart === 'undefined') return;
  const GRID  = 'rgba(255,255,255,0.05)';
  const MUTED = 'rgba(147,152,163,0.9)';
  Chart.defaults.font.family = "-apple-system, BlinkMacSystemFont, 'Inter', 'Segoe UI', sans-serif";
  Chart.defaults.font.size = 11;
  Chart.defaults.color = MUTED;
  Chart.defaults.borderColor = GRID;
  Chart.defaults.maintainAspectRatio = false;

  Object.assign(Chart.defaults.plugins.legend.labels, {
    usePointStyle: true, pointStyle: 'circle', boxWidth: 7, boxHeight: 7, padding: 14
  });
  Object.assign(Chart.defaults.plugins.tooltip, {
    backgroundColor: 'rgba(18,18,22,0.96)', borderColor: 'rgba(255,255,255,0.10)',
    borderWidth: 1, cornerRadius: 10, padding: 10, boxPadding: 6, usePointStyle: true,
    titleColor: '#f4efe7', bodyColor: '#d8cfc4',
    titleFont: { weight: '700', size: 12 }, bodyFont: { size: 12 }
  });
  Object.assign(Chart.defaults.elements.bar,   { borderRadius: 6, borderSkipped: false });
  Object.assign(Chart.defaults.elements.line,  { tension: 0.4, borderWidth: 2 });
  Object.assign(Chart.defaults.elements.point, { radius: 0, hoverRadius: 5, hitRadius: 12 });

  // No axis borders / inset ticks on any scale (generic scale defaults — the
  // per-type scales.{category,linear} have no own grid/border objects in v4,
  // so mutating them directly throws; assign fresh objects below instead).
  Chart.defaults.scale.border.display = false;
  Chart.defaults.scale.grid.drawTicks = false;
  Chart.defaults.scale.ticks.padding = 8;
  // Category axis (x on most charts) = no gridlines; linear axis = faint grid.
  Chart.defaults.scales.category.grid = { display: false };
  Chart.defaults.scales.linear.grid = { color: GRID };
})();

// ── Web Push subscribe / unsubscribe helpers ────────────────────────────────
function urlBase64ToUint8Array(base64) {
  const pad = '='.repeat((4 - base64.length % 4) % 4);
  const b = (base64 + pad).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(b);
  return Uint8Array.from(raw, c => c.charCodeAt(0));
}

async function subscribePush() {
  if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
    throw new Error('Push not supported by this browser. Install the PWA on your home screen.');
  }
  const perm = await Notification.requestPermission();
  if (perm !== 'granted') throw new Error('Permission denied');

  const reg = await navigator.serviceWorker.ready;
  const { publicKey } = await fetch('/api/push/vapid-public-key').then(r => r.json());
  if (!publicKey) throw new Error('Server did not return a VAPID key');

  const sub = await reg.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: urlBase64ToUint8Array(publicKey)
  });
  await api('/api/push/subscribe', { method: 'POST', body: sub.toJSON() });
}

async function unsubscribePush() {
  if (!('serviceWorker' in navigator)) return;
  const reg = await navigator.serviceWorker.ready;
  const sub = await reg.pushManager.getSubscription();
  if (!sub) return;
  await api('/api/push/unsubscribe', { method: 'POST', body: { endpoint: sub.endpoint } });
  await sub.unsubscribe();
}

// Open a modal listing transactions filtered by category/payee/month/year
async function showFilteredTransactions({ category, payee, month, year, date, title, subtitle }) {
  const trendBtn = payee
    ? `<button class="btn btn-ghost btn-sm" id="ftx-payee-trend" data-payee="${escHtml(payee)}" style="margin-top:8px">📈 View trend</button>`
    : '';
  // The global "whose money" filter applies here too — say so.
  await loadPeople();
  const pfOn = isMultiPerson() && getPersonFilter() !== 'all';
  const sub = [subtitle, pfOn ? `${personFilterLabel()} only` : ''].filter(Boolean).join(' · ');
  openModal(`
    <h2 style="margin-bottom:2px">${escHtml(title || 'Transactions')}</h2>
    ${sub ? `<p style="color:var(--text-muted);font-size:13px;margin-bottom:8px">${escHtml(sub)}</p>` : ''}
    ${trendBtn}
    <div id="filtered-tx-list" style="color:var(--text-muted);margin-top:12px">Loading…</div>
  `);
  document.getElementById('ftx-payee-trend')?.addEventListener('click', e => {
    showPayeeTrend(e.currentTarget.dataset.payee);
  });

  const params = new URLSearchParams({ limit: '300' });
  if (category) params.set('category', category);
  if (payee)    params.set('payee', payee);
  if (month)    params.set('month', month);
  if (year)     params.set('year', year);
  if (date)     params.set('date', date);

  try {
    const { rows } = await api(`/api/transactions?${params}${pfOn ? personQS('&') : ''}`);
    const list = document.getElementById('filtered-tx-list');
    if (!list) return;

    if (!rows || rows.length === 0) {
      list.innerHTML = '<p style="color:var(--text-muted);text-align:center;padding:24px 0">No transactions found.</p>';
      return;
    }

    const total = rows.reduce((s, t) => s + t.amount, 0);
    const multi = isMultiPerson();
    // Whole household shown: who these transactions belong to.
    const whoSplit = (multi && !pfOn) ? (() => {
      const m = new Map();
      rows.forEach(t => m.set(t.person_id ?? null, (m.get(t.person_id ?? null) || 0) + Math.abs(t.amount)));
      return m.size > 1 ? splitBarHtml([...m.entries()].map(([person_id, value]) => ({ person_id, value })), { height: 6 }) : '';
    })() : '';
    list.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:center;padding:10px 14px;background:var(--surface2);border-radius:8px;margin-bottom:${whoSplit ? '10px' : '14px'};font-size:12px">
        <span style="color:var(--text-muted)">${rows.length} transaction${rows.length > 1 ? 's' : ''}</span>
        <span style="font-weight:700;font-size:14px">${fmt(total)}</span>
      </div>
      ${whoSplit ? `<div style="margin-bottom:14px;font-size:12px">${whoSplit}</div>` : ''}
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Date</th>
              <th>Payee</th>
              <th>Category</th>
              <th style="text-align:right">Amount</th>
            </tr>
          </thead>
          <tbody>
            ${rows.map(t => {
              const clickable = !!t.receipt_path;
              const attrs = clickable
                ? `data-receipt="${escHtml(t.receipt_path)}" style="cursor:pointer" title="Click to view receipt"`
                : '';
              return `
                <tr ${attrs}>
                  <td style="white-space:nowrap;color:var(--text-muted)">${fmtDate(t.date)}</td>
                  <td>${escHtml(t.payee)}${clickable ? ' <span style="color:var(--accent);font-size:12px;margin-left:4px" aria-label="Has receipt">📎</span>' : ''}${multi ? ` <span style="display:inline-block;margin-left:4px">${personBadge(t.person_id)}</span>` : ''}</td>
                  <td style="color:var(--text-muted)">${t.category ? escHtml(t.category) : '—'}</td>
                  <td style="text-align:right">${fmt(t.amount)}</td>
                </tr>`;
            }).join('')}
          </tbody>
        </table>
      </div>
    `;

    list.addEventListener('click', e => {
      const tr = e.target.closest('tr[data-receipt]');
      if (tr && typeof viewReceipt === 'function') viewReceipt(tr.dataset.receipt);
    });
  } catch (e) {
    const list = document.getElementById('filtered-tx-list');
    if (list) list.innerHTML = `<p style="color:var(--danger)">Failed to load: ${escHtml(e.message)}</p>`;
  }
}

// Per-merchant cumulative trend modal — sibling to category trend, scoped to one payee
let __payeeTrendChart = null;
async function showPayeeTrend(payee, defaultMonths = 6) {
  if (!payee) return;
  await loadPeople();
  openModal(`
    <h2 style="margin-bottom:2px">📈 ${escHtml(payee)}</h2>
    <p style="color:var(--text-muted);font-size:13px;margin-bottom:14px">Cumulative spend by day of month — compare pace across months.${isMultiPerson() && getPersonFilter() !== 'all' ? ` <b style="color:var(--text)">${escHtml(personFilterLabel())} only.</b>` : ''}</p>
    <div style="display:flex;justify-content:flex-end;margin-bottom:12px">
      <select id="payee-trend-months" class="tx-filter-select-panel" style="width:auto">
        <option value="3">Last 3 months</option>
        <option value="6" selected>Last 6 months</option>
        <option value="12">Last 12 months</option>
      </select>
    </div>
    <div style="position:relative;height:340px"><canvas id="payee-trend-chart"></canvas></div>
    <div id="payee-trend-summary" style="margin-top:14px;font-size:12px;color:var(--text-muted)"></div>
  `);

  const render = async (months) => {
    if (__payeeTrendChart) { try { __payeeTrendChart.destroy(); } catch (_) {} __payeeTrendChart = null; }
    const canvas = document.getElementById('payee-trend-chart');
    if (!canvas || typeof Chart === 'undefined') return;
    const rows = await api(`/api/charts/payee-trend?payee=${encodeURIComponent(payee)}&months=${months}${isMultiPerson() ? personQS('&') : ''}`).catch(() => []);

    const byMonth = {};
    rows.forEach(r => {
      if (!byMonth[r.month]) byMonth[r.month] = {};
      byMonth[r.month][r.day] = (byMonth[r.month][r.day] || 0) + r.total;
    });

    const today = new Date();
    const monthList = [];
    for (let i = months - 1; i >= 0; i--) {
      const d = new Date(today.getFullYear(), today.getMonth() - i, 1);
      monthList.push(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`);
    }

    const colors = ['#94a3b8','#7da0ff','#9b7bff','#22d3ee','#fbbf24','#ff8c6b','#60a5fa','#f472b6','#57cf8e','#fb923c','#c084fc','#e879f9'];
    const datasets = monthList.map((m, idx) => {
      const isCurrent = idx === monthList.length - 1;
      const dayData = byMonth[m] || {};
      const [yr, mo] = m.split('-').map(Number);
      const daysIn = new Date(yr, mo, 0).getDate();
      const cumulative = [];
      let running = 0;
      for (let d = 1; d <= daysIn; d++) {
        running += dayData[d] || 0;
        cumulative.push(running);
      }
      while (cumulative.length < 31) cumulative.push(null);
      const color = isCurrent ? 'rgba(94,139,255,0.95)' : colors[(monthList.length - 2 - idx) % colors.length];
      return {
        label: new Date(yr, mo - 1, 1).toLocaleString('default', { month: 'short', year: '2-digit' }),
        data: cumulative,
        borderColor: color,
        backgroundColor: 'transparent',
        borderWidth: isCurrent ? 2.5 : 1.5,
        borderDash: isCurrent ? [] : [4, 4],
        tension: 0.3,
        pointRadius: 0,
        pointHoverRadius: 4,
        _month: m,
        _total: running
      };
    });

    __payeeTrendChart = new Chart(canvas, {
      type: 'line',
      data: { labels: Array.from({ length: 31 }, (_, i) => i + 1), datasets },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        interaction: { mode: 'index', intersect: false },
        onClick: (evt, els) => {
          if (!els.length) return;
          const m = datasets[els[0].datasetIndex]._month;
          showFilteredTransactions({
            payee, month: m,
            title: `${payee} — ${m}`,
            subtitle: 'Transactions this month'
          });
        },
        plugins: {
          legend: { position: 'top', align: 'end', labels: { color: '#9b938a', font: { size: 11 }, boxWidth: 14, padding: 10 } },
          tooltip: {
            callbacks: {
              title: ctx => `Day ${ctx[0].label}`,
              label: ctx => ctx.raw == null ? '' : ` ${ctx.dataset.label}: $${ctx.raw.toLocaleString('en-US', { minimumFractionDigits: 2 })}`
            }
          }
        },
        scales: {
          x: {
            ticks: { color: '#9b938a', maxTicksLimit: 10 },
            grid: { color: 'rgba(255,255,255,0.05)' },
            title: { display: true, text: 'Day of month', color: '#9b938a', font: { size: 11 } }
          },
          y: {
            beginAtZero: true,
            ticks: { color: '#9b938a', callback: v => '$' + v.toLocaleString() },
            grid: { color: 'rgba(255,255,255,0.05)' }
          }
        }
      }
    });
    canvas.style.cursor = 'pointer';

    // Summary line: current MTD vs same-day last month
    const summaryEl = document.getElementById('payee-trend-summary');
    if (summaryEl) {
      const curDs  = datasets[datasets.length - 1];
      const prevDs = datasets[datasets.length - 2];
      const dayOf  = today.getDate();
      const curVal = curDs?.data?.[dayOf - 1] || 0;
      const prevVal = prevDs?.data?.[dayOf - 1];
      if (curVal === 0 && (prevVal || 0) === 0) {
        summaryEl.textContent = 'No data for this merchant in the selected range.';
      } else if (prevVal != null && prevVal > 0) {
        const diff = curVal - prevVal;
        const pct = (diff / prevVal) * 100;
        summaryEl.innerHTML = `MTD: <strong style="color:var(--text)">${fmtCur(curVal)}</strong> · `
          + `Same day last month: <strong style="color:var(--text)">${fmtCur(prevVal)}</strong> · `
          + `<span style="color:${diff > 0 ? 'var(--danger)' : 'var(--success)'};font-weight:600">${diff > 0 ? '+' : ''}${pct.toFixed(1)}%</span>`;
      } else {
        summaryEl.textContent = `MTD: ${fmtCur(curVal)} (no comparable data last month)`;
      }
    }
  };

  document.getElementById('payee-trend-months').addEventListener('change', e => {
    render(parseInt(e.target.value));
  });

  await render(defaultMonths);
}

function fmt(amount) {
  if (amount === null || amount === undefined) return '—';
  const n = parseFloat(amount);
  const cls = n >= 0 ? 'amount-positive' : 'amount-negative';
  const str = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(Math.abs(n));
  return `<span class="${cls}">${n >= 0 ? '+' : '-'}${str}</span>`;
}

function fmtCur(n) {
  return new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(n);
}

function fmtDate(d) {
  if (!d) return '—';
  const [y, m, day] = d.split('-');
  return `${m}/${day}/${y}`;
}

async function api(path, opts = {}) {
  const res = await fetch(path, {
    ...opts,
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    body: opts.body && typeof opts.body === 'object' ? JSON.stringify(opts.body) : opts.body
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: res.statusText }));
    throw new Error(err.error || 'Request failed');
  }
  return res.json();
}

// Returns this device's push subscription endpoint, or null if not subscribed.
// Used to tell the server "don't push the tx-added notification back at me."
async function getCurrentPushEndpoint() {
  try {
    if (!('serviceWorker' in navigator)) return null;
    const reg = await navigator.serviceWorker.ready;
    const sub = await reg.pushManager.getSubscription();
    return sub?.endpoint || null;
  } catch (_) { return null; }
}

function openModal(html) {
  document.getElementById('modal-content').innerHTML = html;
  document.getElementById('modal-overlay').classList.remove('hidden');
  document.body.style.overflow = 'hidden';
}

function closeModal() {
  document.getElementById('modal-overlay').classList.add('hidden');
  document.getElementById('modal-content').innerHTML = '';
  document.getElementById('modal-box')?.classList.remove('modal-box--receipt');
  document.body.style.overflow = '';
  if (typeof __payeeTrendChart !== 'undefined' && __payeeTrendChart) {
    try { __payeeTrendChart.destroy(); } catch (_) {}
    __payeeTrendChart = null;
  }
}

document.addEventListener('keydown', e => {
  if (e.key === 'Escape') closeModal();
});
document.getElementById('modal-overlay').addEventListener('click', e => {
  if (e.target === document.getElementById('modal-overlay')) closeModal();
});

// Any element with [data-receipt-preview="<filename>"] opens the receipt modal
document.addEventListener('click', e => {
  const el = e.target.closest('[data-receipt-preview]');
  if (el && typeof viewReceipt === 'function') {
    e.preventDefault();
    viewReceipt(el.dataset.receiptPreview);
  }
});

function toast(msg, type = 'success') {
  const el = document.createElement('div');
  const isMobile = window.innerWidth <= 768;
  el.style.cssText = `
    position:fixed; z-index:9999;
    ${isMobile ? 'bottom:20px;left:16px;right:16px;' : 'bottom:24px;right:24px;max-width:320px;'}
    background:var(--surface); border:1px solid var(--${type === 'error' ? 'danger' : 'success'});
    color:var(--${type === 'error' ? 'danger' : 'success'});
    padding:14px 18px; border-radius:10px; font-size:14px; font-weight:600;
    box-shadow:0 4px 24px rgba(0,0,0,0.5);
    pointer-events:none;  /* never swallow a tap meant for the modal buttons under it */
  `;
  el.textContent = msg;
  document.body.appendChild(el);
  setTimeout(() => el.remove(), 3500);
}

// ── Household people (shared by every page) ─────────────────────────────────
// Every transaction, subscription, bill and savings contribution belongs to a
// person or to "Shared" (person_id null = the household). Pages call
// `await loadPeople()` in init, then use these helpers so people look the same
// everywhere. The "whose money" filter is global: picked on any page, it
// applies on every page (and is remembered), via personQS() on API calls.

const SHARED_PERSON = { id: null, name: 'Shared', color: '#9b938a' };
let __people = null;   // { people: [...], me: <person id | null> }

async function loadPeople(force = false) {
  if (!__people || force) {
    __people = await api('/api/people').catch(() => ({ people: [], me: null }));
  }
  return __people.people || [];
}
function peopleList() { return __people?.people || []; }
function myPersonId() { return __people?.me ?? null; }
// A plain hex colour or the Shared grey — person colours go into style attributes.
function safeColor(c) { return /^#[0-9a-f]{6}$/i.test(String(c || '')) ? c : SHARED_PERSON.color; }
function personById(id) {
  if (id === null || id === undefined || id === '' || id === 'shared') return SHARED_PERSON;
  return peopleList().find(p => p.id === Number(id)) || { id: Number(id), name: 'Removed person', color: SHARED_PERSON.color };
}
function personName(id)  { return personById(id).name; }
function personColor(id) { return safeColor(personById(id).color); }
// Is there more than one person to tell apart? (Splits/filters hide otherwise.)
function isMultiPerson() { return peopleList().length > 1; }

// Small coloured name chip for a row/card.
function personBadge(id) {
  const p = personById(id);
  return `<span class="person-badge" style="--pc:${safeColor(p.color)}" title="${escHtml(p.name)}"><span class="person-dot"></span>${escHtml(p.name)}</span>`;
}

// <select> of people (+ Shared). `selected`: a person id, null for Shared.
// Read it back with readPersonSelect(id) → number | null.
function personSelectHtml(selectId, selected, { includeShared = true } = {}) {
  const sel = selected === undefined ? myPersonId() : selected;
  const opts = peopleList().map(p =>
    `<option value="${p.id}" ${sel !== null && Number(sel) === p.id ? 'selected' : ''}>${escHtml(p.name)}${p.id === myPersonId() ? ' (me)' : ''}</option>`);
  // A row owned by someone inactive/unknown keeps that owner selected, so saving
  // the form doesn't silently hand the row to whoever is listed first.
  if (sel !== null && sel !== undefined && !peopleList().some(p => p.id === Number(sel))) {
    opts.unshift(`<option value="${Number(sel)}" selected>${escHtml(personName(sel))} (inactive)</option>`);
  }
  if (includeShared) opts.push(`<option value="shared" ${sel === null ? 'selected' : ''}>Shared (household)</option>`);
  return `<select id="${selectId}" class="person-select">${opts.join('')}</select>`;
}
function readPersonSelect(selectId) {
  const el = document.getElementById(selectId);
  if (!el) return undefined;
  return el.value === 'shared' || el.value === '' ? null : Number(el.value);
}

// Global "whose money" filter: 'all' | 'shared' | '<person id>'.
const PERSON_FILTER_KEY = 'fh-person-filter';
function getPersonFilter() {
  let v = 'all';
  try { v = localStorage.getItem(PERSON_FILTER_KEY) || 'all'; } catch (_) {}
  // A remembered person who has since been removed falls back to everyone, and
  // so does any filter once the household is down to one person (the chips are
  // hidden then, so a leftover filter could hide rows with no way to undo it).
  if (__people && !isMultiPerson()) return 'all';
  if (v !== 'all' && v !== 'shared' && __people && !peopleList().some(p => String(p.id) === v)) v = 'all';
  return v;
}
function setPersonFilter(v) {
  try { localStorage.setItem(PERSON_FILTER_KEY, v || 'all'); } catch (_) {}
}
// Query-string fragment for the current filter: '' for everyone, else
// `${joiner}person=<v>`. Use joiner '?' when it's the first parameter.
function personQS(joiner = '&') {
  const v = getPersonFilter();
  return v === 'all' ? '' : `${joiner}person=${encodeURIComponent(v)}`;
}
function personFilterLabel() {
  const v = getPersonFilter();
  return v === 'all' ? 'Everyone' : personName(v === 'shared' ? null : v);
}

// The chip row: Everyone · each person · Shared. Renders nothing for a
// one-person household. Put the returned HTML in a page header and call
// bindPersonFilter(onChange) after it's in the DOM; onChange defaults to
// re-rendering the current page.
function personFilterBar() {
  if (!isMultiPerson()) return '';
  const cur = getPersonFilter();
  const chip = (v, label, color) =>
    `<button type="button" class="person-chip${cur === v ? ' active' : ''}" data-person-filter="${v}" aria-pressed="${cur === v}"` +
    (color ? ` style="--pc:${safeColor(color)}"` : '') + `>${color ? '<span class="person-dot"></span>' : ''}${escHtml(label)}</button>`;
  return `<div class="person-filter" role="group" aria-label="Whose money">${[
    chip('all', 'Everyone'),
    ...peopleList().map(p => chip(String(p.id), p.name, p.color)),
    chip('shared', 'Shared', SHARED_PERSON.color),
  ].join('')}</div>`;
}
function bindPersonFilter(onChange = refreshCurrentView) {
  document.querySelectorAll('[data-person-filter]').forEach(btn => {
    btn.onclick = () => { setPersonFilter(btn.dataset.personFilter); onChange(btn.dataset.personFilter); };
  });
}

// A horizontal stacked bar of one total split by person. parts: [{ person_id, value }].
function splitBarHtml(parts, { height = 8, showLegend = true, money = true } = {}) {
  const rows = (parts || []).filter(p => p.value > 0).sort((a, b) => b.value - a.value);
  const total = rows.reduce((a, p) => a + p.value, 0);
  if (!total) return '';
  const fmtV = v => money ? fmtCur(v) : String(v);
  const segs = rows.map(p =>
    `<span class="split-seg" style="width:${(p.value / total * 100).toFixed(2)}%;background:${personColor(p.person_id)}" title="${escHtml(personName(p.person_id))}: ${fmtV(p.value)} (${(p.value / total * 100).toFixed(0)}%)"></span>`).join('');
  const legend = showLegend ? `<div class="person-legend">${rows.map(p =>
    `<span class="person-legend-i"><span class="person-dot" style="--pc:${personColor(p.person_id)}"></span>${escHtml(personName(p.person_id))} <b>${fmtV(p.value)}</b> <span class="person-legend-pct">${(p.value / total * 100).toFixed(0)}%</span></span>`).join('')}</div>` : '';
  return `<div class="split-bar" style="height:${height}px">${segs}</div>${legend}`;
}

// Chart.js: one dataset per person present in `rows` (+ Shared), for stacked
// bars. rows: [{ <labelKey>, person_id, <valueKey> }]; labels: x-axis values.
function personDatasets(rows, labels, { labelKey = 'month', valueKey = 'income' } = {}) {
  const ids = [...new Set(rows.filter(r => r[valueKey] > 0).map(r => r.person_id ?? null))];
  ids.sort((a, b) => (a === null) - (b === null) || (a ?? 0) - (b ?? 0));
  return ids.map(id => ({
    label: personName(id),
    data: labels.map(l => rows.filter(r => r[labelKey] === l && (r.person_id ?? null) === id)
                              .reduce((a, r) => a + (r[valueKey] || 0), 0)),
    backgroundColor: personColor(id),
    borderRadius: 4,
    stack: valueKey,
  }));
}

// ── Sidebar / Hamburger ──────────────────────────────────────────────────────

const hamburger = document.getElementById('hamburger');
const sidebar = document.getElementById('sidebar');
const overlay = document.getElementById('sidebar-overlay');

function openSidebar() {
  sidebar.classList.add('open');
  overlay.classList.add('visible');
  hamburger.classList.add('open');
  // Hide the bottom nav + FAB while the drawer is open so the drawer footer
  // (Edit Profile / Sign Out) is reachable and the two nav bars don't clash.
  document.body.classList.add('drawer-open');
  document.body.style.overflow = 'hidden';
}

function closeSidebar() {
  sidebar.classList.remove('open');
  overlay.classList.remove('visible');
  hamburger.classList.remove('open');
  document.body.classList.remove('drawer-open');
  document.body.style.overflow = '';
}

hamburger.addEventListener('click', () => {
  sidebar.classList.contains('open') ? closeSidebar() : openSidebar();
});
overlay.addEventListener('click', closeSidebar);

// Close sidebar on nav link tap (mobile)
document.querySelectorAll('.nav-link').forEach(a => {
  a.addEventListener('click', () => {
    if (window.innerWidth <= 768) closeSidebar();
  });
});

// ── Top nav more dropdown ────────────────────────────────────────────────────

function toggleTopNavMore() {
  document.getElementById('top-nav-dropdown')?.classList.toggle('hidden');
}

document.addEventListener('click', e => {
  const dd = document.getElementById('top-nav-dropdown');
  const btn = document.getElementById('top-nav-more-btn');
  if (dd && btn && !dd.classList.contains('hidden')) {
    if (!btn.contains(e.target) && !dd.contains(e.target)) {
      dd.classList.add('hidden');
    }
  }
});

// ── Router ───────────────────────────────────────────────────────────────────

const routes = {
  '#/dashboard':     () => dashboardModule.init(),
  '#/transactions':  () => transactionsModule.init(),
  '#/budget':        () => budgetModule.init(),
  '#/savings':       () => savingsModule.init(),
  '#/subscriptions': () => subscriptionsModule.init(),
  '#/reminders':     () => remindersModule.init(),
  '#/charts':        () => chartsModule.init(),
  '#/ask':           () => askModule.init(),
  '#/import':        () => importModule.init(),
  '#/year-review':   () => yearReviewModule.init(),
  '#/rules':         () => rulesModule.init(),
  '#/people':        () => peopleModule.init(),
};

function route() {
  const hash = location.hash || '#/dashboard';
  const handler = routes[hash];
  document.querySelectorAll('.nav-link').forEach(a => {
    a.classList.toggle('active', a.getAttribute('href') === hash);
  });
  document.querySelectorAll('.bn-tab[data-route]').forEach(a => {
    a.classList.toggle('active', a.getAttribute('data-route') === hash);
  });
  document.querySelectorAll('.nav-pill[data-route]').forEach(a => {
    a.classList.toggle('active', a.getAttribute('data-route') === hash);
  });
  document.querySelectorAll('.top-nav-drop-item[data-route]').forEach(a => {
    a.classList.toggle('active', a.getAttribute('data-route') === hash);
  });
  // Scroll content to top on navigation
  window.scrollTo(0, 0);
  if (handler) handler();
  else document.getElementById('view').innerHTML =
    '<div class="empty-state"><div class="empty-icon">404</div><p>Page not found</p></div>';
}

function refreshCurrentView() {
  const hash = location.hash || '#/dashboard';
  const handler = routes[hash];
  if (handler) handler();
}

window.addEventListener('hashchange', route);
window.addEventListener('load', async () => {
  route();
  try {
    const me = await api('/api/auth/me');
    loadPeople().catch(() => {});
    // Expose the role on <body> so styles/controls can gate on it. The server is
    // the security boundary (it 403s a disallowed write regardless); this is UX.
    document.body.dataset.role = me.role || 'viewer';
    const el = document.getElementById('sidebar-username');
    if (el && me.username) el.textContent = me.username;
    if (me.username) {
      document.querySelectorAll('.user-avatar').forEach(avatar => {
        avatar.textContent = me.username.slice(0, 2).toUpperCase();
        avatar.title = `Signed in as ${me.username}`;
      });
    }
  } catch (_) {}
});

async function editProfileModal() {
  let me = { username: '', display_name: '' };
  try { me = await api('/api/auth/me'); } catch (_) {}

  const isSecureContext = window.isSecureContext;
  const pushSupported = isSecureContext
    && 'serviceWorker' in navigator
    && 'PushManager' in window
    && 'Notification' in window;
  let pushEnabled = false;
  if (pushSupported) {
    try {
      const reg = await navigator.serviceWorker.ready;
      const sub = await reg.pushManager.getSubscription();
      pushEnabled = !!sub && Notification.permission === 'granted';
    } catch (_) {}
  }
  const pushUnsupportedReason = !isSecureContext
    ? 'Push requires HTTPS. Serve the app over TLS to enable (see README).'
    : 'Not supported in this browser. Install the PWA on your home screen.';

  // Role is read-only here — it's assigned by Authentik group membership.
  const ROLE_META = {
    admin:  { label: 'Admin',  icon: '🛡️', desc: 'Full access — manage everything.' },
    member: { label: 'Member', icon: '✏️', desc: 'Everyday access — add & edit, mark bills paid, contribute to goals.' },
    viewer: { label: 'Viewer', icon: '👁️', desc: 'Read-only access.' },
  };
  const role = ROLE_META[me.role] || { label: me.role || 'Unknown', icon: '•', desc: '' };

  openModal(`
    <h2>Edit Profile</h2>
    <form id="profile-form" style="margin-top:16px">
      <div class="form-group" style="margin-bottom:14px">
        <label>Display Name</label>
        <input type="text" id="profile-name" value="${escHtml(me.display_name || '')}"
          placeholder="What should we call you?" maxlength="60" autocomplete="name">
        <div style="font-size:11px;color:var(--text-muted);margin-top:6px">
          Shown in the greeting on the dashboard. Leave blank to use your username (${escHtml(me.username || '')}).
        </div>
      </div>

      <div style="background:var(--surface2);border-radius:10px;padding:14px;margin-bottom:18px">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:12px">
          <div>
            <div style="font-size:13px;font-weight:600;margin-bottom:2px">🔔 Push Notifications</div>
            <div style="font-size:11px;color:var(--text-muted)">
              ${pushSupported
                ? (pushEnabled ? 'Enabled on this device.' : 'Get bill reminders, budget alerts, and weekly insights.')
                : pushUnsupportedReason}
            </div>
          </div>
          ${pushSupported
            ? `<button type="button" class="btn ${pushEnabled ? 'btn-ghost' : 'btn-primary'} btn-sm" id="push-toggle" style="white-space:nowrap">
                ${pushEnabled ? 'Disable' : 'Enable'}
              </button>`
            : ''}
        </div>
        ${pushSupported && pushEnabled ? `
          <button type="button" class="btn btn-ghost btn-sm" id="push-test" style="margin-top:10px;font-size:11px">
            Send test notification
          </button>` : ''}
      </div>

      <div style="background:var(--surface2);border-radius:10px;padding:14px;margin-bottom:18px">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:12px">
          <div>
            <div style="font-size:13px;font-weight:600;margin-bottom:2px">${role.icon} Role</div>
            <div style="font-size:11px;color:var(--text-muted)">
              ${escHtml(role.desc)} Managed in Authentik.
            </div>
          </div>
          <span style="white-space:nowrap;font-size:12px;font-weight:700;padding:5px 12px;border-radius:999px;
            background:var(--surface);border:1px solid var(--border);color:var(--text)">
            ${escHtml(role.label)}
          </span>
        </div>
      </div>

      <div style="display:flex;gap:10px;justify-content:flex-end">
        <button type="button" class="btn btn-ghost" onclick="closeModal()">Cancel</button>
        <button type="submit" class="btn btn-primary">Save</button>
      </div>
    </form>
  `);

  document.getElementById('push-toggle')?.addEventListener('click', async () => {
    try {
      if (pushEnabled) {
        await unsubscribePush();
        toast('Notifications disabled on this device');
      } else {
        await subscribePush();
        toast('Notifications enabled. You\'ll get alerts for bills, budgets, and insights.');
      }
      // refresh modal state
      editProfileModal();
    } catch (e) { toast(e.message, 'error'); }
  });

  document.getElementById('push-test')?.addEventListener('click', async () => {
    try {
      const r = await api('/api/push/test', { method: 'POST', body: {} });
      if (r.sent > 0) {
        toast(`Test sent to ${r.sent} device${r.sent === 1 ? '' : 's'}`);
      } else if (r.errors && r.errors.length > 0) {
        const e = r.errors[0];
        toast(`Push failed (HTTP ${e.statusCode || '?'}): ${e.body || 'unknown'}`, 'error');
      } else {
        toast('No active subscriptions found on the server.', 'error');
      }
    } catch (e) { toast(e.message, 'error'); }
  });
  document.getElementById('profile-form').onsubmit = async e => {
    e.preventDefault();
    const name = document.getElementById('profile-name').value.trim();
    try {
      await api('/auth/profile', { method: 'POST', body: { display_name: name } });
      closeModal();
      toast('Profile updated');
      // Refresh dashboard greeting if currently shown
      if ((location.hash || '#/dashboard') === '#/dashboard') refreshCurrentView();
    } catch (e) { toast(e.message, 'error'); }
  };
}

// ── Dashboard ────────────────────────────────────────────────────────────────

const dashboardModule = {
  async init() {
    const view = document.getElementById('view');
    view.innerHTML = '<h1>Dashboard</h1><p style="color:var(--text-muted)">Loading...</p>';

    const today = new Date();
    const currentMonth = today.toISOString().slice(0, 7);
    const todayStr = today.toISOString().slice(0, 10);

    // Household people + the global "whose money" filter. `split` = show
    // per-person breakdowns (several people, nobody singled out).
    await loadPeople();
    const multi  = isMultiPerson();
    // A one-person household never filters (there's no chip bar to undo it).
    const pFilter = multi ? getPersonFilter() : 'all';
    const split  = multi && pFilter === 'all';
    const pq     = multi ? personQS('&') : '';
    const inFilter = pid => pFilter === 'all'
      || (pFilter === 'shared' ? (pid ?? null) === null : String(pid) === pFilter);

    const [summary, remindersAll, subs, byCategory, allMonthTx, budgetStatus, trend, catMonthly, priceAlertsAll, savingsGoals, me, personMonthly, catByPerson] = await Promise.all([
      api(`/api/transactions/summary?month=${currentMonth}${pq}`),
      api(`/api/reminders?paid=0&upcoming_days=30${pq}`),
      api(`/api/subscriptions?active=1${pq}`),
      api(`/api/charts/category-breakdown?month=${currentMonth}${pq}`),
      api(`/api/transactions?limit=500&month=${currentMonth}${pq}`),
      api(`/api/budgets/status?month=${currentMonth}${pq}`).catch(() => []),
      api(`/api/charts/spending-trend?range=ytd${pq}`).catch(() => []),
      api(`/api/charts/category-monthly?range=ytd${pq}`).catch(() => []),
      api('/api/subscriptions/price-alerts').catch(() => []),
      api('/api/savings-goals?active=1').catch(() => []),
      api('/api/auth/me').catch(() => ({ username: null, display_name: null })),
      split ? api('/api/charts/person-monthly?range=ytd').catch(() => []) : Promise.resolve([]),
      split ? api(`/api/charts/category-by-person?month=${currentMonth}`).catch(() => []) : Promise.resolve([])
    ]);
    const recentTx = { rows: (allMonthTx.rows || []).slice(0, 5) };

    // Bills: the filter applies to the card (client-side too, in case the
    // endpoint ignores ?person=); the sidebar overdue badge stays household-wide.
    const reminders = (remindersAll || []).filter(r => inFilter(r.person_id));
    // Price alerts follow the (already filtered) subscriptions list.
    const subIds = new Set((subs || []).map(s => s.id));
    const priceAlerts = pFilter === 'all' ? priceAlertsAll
      : (Array.isArray(priceAlertsAll) ? priceAlertsAll.filter(a => subIds.has(a.id)) : []);

    const overdueAll = (remindersAll || []).filter(r => r.due_date < todayStr);
    const overdueReminders = reminders.filter(r => r.due_date < todayStr);

    const badge = document.getElementById('overdue-badge');
    const mobileDot = document.getElementById('mobile-overdue-dot');
    if (overdueAll.length > 0) {
      badge.textContent = `${overdueAll.length} overdue bill${overdueAll.length > 1 ? 's' : ''}`;
      badge.classList.remove('hidden');
      if (mobileDot) mobileDot.style.display = 'block';
    } else {
      badge.classList.add('hidden');
      if (mobileDot) mobileDot.style.display = 'none';
    }

    const monthName = today.toLocaleString('default', { month: 'long', year: 'numeric' });
    const subTotal = subs.reduce((a, s) => {
      if (s.billing_cycle === 'monthly') return a + Math.abs(s.amount);
      if (s.billing_cycle === 'yearly') return a + Math.abs(s.amount) / 12;
      if (s.billing_cycle === 'weekly') return a + Math.abs(s.amount) * 4.33;
      return a;
    }, 0);

    // Savings rate
    const savingsRate = summary.income > 0
      ? Math.min(100, Math.max(0, (summary.net / summary.income) * 100))
      : 0;
    const spentPct = summary.income > 0
      ? Math.min(100, (Math.abs(summary.expenses) / summary.income * 100))
      : 100;
    const savedPct = Math.max(0, savingsRate);
    const savingsColor = savingsRate >= 20 ? 'var(--success)' : savingsRate >= 0 ? 'var(--warning)' : 'var(--danger)';

    const savingsBar = summary.income > 0 ? `
      <div class="card" style="margin-bottom:16px;padding:14px 18px">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px">
          <span style="font-size:11px;color:var(--text-muted);font-weight:600;text-transform:uppercase;letter-spacing:0.05em">Savings Rate — ${monthName}</span>
          <span style="font-weight:700;font-size:15px;color:${savingsColor}">${savingsRate.toFixed(1)}%</span>
        </div>
        <div style="height:8px;background:var(--surface2);border-radius:4px;overflow:hidden;position:relative">
          <div style="position:absolute;left:0;top:0;bottom:0;width:${spentPct.toFixed(1)}%;background:var(--danger);border-radius:4px 0 0 4px"></div>
          <div style="position:absolute;left:${spentPct.toFixed(1)}%;top:0;bottom:0;width:${savedPct.toFixed(1)}%;background:var(--success);border-radius:0 4px 4px 0"></div>
        </div>
        <div style="display:flex;justify-content:space-between;margin-top:6px;font-size:11px;color:var(--text-muted)">
          <span>Spent ${fmtCur(Math.abs(summary.expenses))}</span>
          <span>Saved ${fmtCur(Math.max(0, summary.net))}</span>
        </div>
      </div>` : '';

    // ── Household split (this month; summary.by_person is always the whole household)
    const pctOf = (v, t) => t > 0 ? Math.round(v / t * 100) : 0;
    const byPerson     = Array.isArray(summary.by_person) ? summary.by_person : [];
    const incomeParts  = byPerson.map(p => ({ person_id: p.person_id, value: Number(p.income) || 0 }));
    const expenseParts = byPerson.map(p => ({ person_id: p.person_id, value: Number(p.expenses) || 0 }));
    const hhIncome  = incomeParts.reduce((a, p) => a + p.value, 0);
    const hhExpense = expenseParts.reduce((a, p) => a + p.value, 0);
    const myId = myPersonId();
    // One plain sentence about who brought the money in.
    const incomeSentence = (() => {
      const earners = incomeParts.filter(p => p.value > 0).sort((a, b) => b.value - a.value);
      if (earners.length === 0) return 'No income recorded yet this month.';
      if (earners.length === 1) return `${personName(earners[0].person_id)} brought in all of this month's income.`;
      const focus = earners.find(p => p.person_id !== null && p.person_id !== myId) || earners[1];
      return `${personName(focus.person_id)} brought in ${pctOf(focus.value, hhIncome)}% of this month's income.`;
    })();
    const sharedSpend = expenseParts.filter(p => p.person_id === null).reduce((a, p) => a + p.value, 0);
    const spendSentence = sharedSpend > 0
      ? `${fmtCur(sharedSpend)} (${pctOf(sharedSpend, hhExpense)}%) of spending was shared.`
      : '';
    // A single person (or Shared) is selected: their share of the household.
    const viewShare = (multi && pFilter !== 'all') ? {
      inc: pctOf(Number(summary.income) || 0, hhIncome),
      exp: pctOf(Math.abs(Number(summary.expenses) || 0), hhExpense)
    } : null;
    const filterTag = viewShare ? ` · ${escHtml(personFilterLabel())}` : '';
    // A flex-filled bar segmented by person (inside an existing bar track).
    const personSegFill = (parts, widthPct, cls) => {
      const live = (parts || []).filter(p => p.value > 0);
      const tot = live.reduce((a, p) => a + p.value, 0);
      if (!tot) return null;
      return `<div class="${cls}" style="width:${widthPct}%;display:flex;gap:1px;overflow:hidden;background:transparent">${live.map(p =>
        `<span style="flex:${p.value.toFixed(2)} 1 0;min-width:2px;background:${personColor(p.person_id)}" title="${escHtml(personName(p.person_id))}: ${fmtCur(p.value)}"></span>`).join('')}</div>`;
    };
    const personDotLegend = ids => `<div class="person-legend" style="margin-top:12px">${ids.map(id =>
      `<span class="person-legend-i"><span class="person-dot" style="--pc:${personColor(id)}"></span>${escHtml(personName(id))}</span>`).join('')}</div>`;
    const sortIds = ids => [...new Set(ids.map(i => i ?? null))].sort((a, b) => (a === null) - (b === null) || (a ?? 0) - (b ?? 0));

    const hhLabelStyle = 'font-size:11px;color:var(--text-muted);font-weight:600;text-transform:uppercase;letter-spacing:0.05em';
    const householdCard = !split ? '' : `
      <div class="card dash-household-card" style="margin-bottom:16px">
        <div class="dash-card-head" style="margin-bottom:14px">
          <h2 style="margin-bottom:0">👥 Household</h2>
          <span style="font-size:11px;color:var(--text-muted)">${escHtml(monthName)}</span>
        </div>
        <div style="margin-bottom:16px">
          <div style="display:flex;justify-content:space-between;align-items:baseline;margin-bottom:8px">
            <span style="${hhLabelStyle}">Income by person</span>
            <span style="font-weight:700;font-size:14px">${fmtCur(hhIncome)}</span>
          </div>
          ${splitBarHtml(incomeParts, { height: 10 }) || '<p style="color:var(--text-muted);font-size:13px;margin:0">No income yet this month.</p>'}
        </div>
        <div>
          <div style="display:flex;justify-content:space-between;align-items:baseline;margin-bottom:8px">
            <span style="${hhLabelStyle}">Spending by person</span>
            <span style="font-weight:700;font-size:14px">${fmtCur(hhExpense)}</span>
          </div>
          ${splitBarHtml(expenseParts, { height: 10 }) || '<p style="color:var(--text-muted);font-size:13px;margin:0">No spending yet this month.</p>'}
        </div>
        <p style="font-size:13px;margin:14px 0 0;line-height:1.5">${escHtml(incomeSentence)}${spendSentence ? ' ' + escHtml(spendSentence) : ''}</p>
        <div style="display:flex;flex-wrap:wrap;gap:6px;margin-top:12px" role="group" aria-label="Net by person — tap to view only that person">
          ${byPerson.map(p => {
            const net = (Number(p.income) || 0) - (Number(p.expenses) || 0);
            const v = p.person_id === null ? 'shared' : String(p.person_id);
            return `<button type="button" class="person-chip" data-person-filter="${v}" style="--pc:${personColor(p.person_id)};min-height:30px;padding:4px 11px;font-size:12px" title="Show only ${escHtml(personName(p.person_id))}">
              <span class="person-dot"></span>${escHtml(personName(p.person_id))}
              <span style="font-variant-numeric:tabular-nums;color:${net >= 0 ? 'var(--success)' : 'var(--danger)'}">${net >= 0 ? '+' : '−'}${fmtCur(Math.round(Math.abs(net))).replace('.00', '')} net</span>
            </button>`;
          }).join('')}
        </div>
      </div>`;

    // Expense Categories — donut + legend (top 5 + "N Others")
    const CAT_PALETTE = ['#b45c32','#7fc68a','#f4a055','#ec85b5','#e26b6b','#8a6bd6','#5e8bff','#d99b4a'];
    const catTotal = byCategory.reduce((s, c) => s + c.total, 0);
    const catTop = byCategory.slice(0, 5);
    const catOthers = byCategory.slice(5);
    const othersSum = catOthers.reduce((s, c) => s + c.total, 0);
    const donutSegments = catTop.map((c, i) => ({
      name: c.category || 'Uncategorized',
      total: c.total,
      color: CAT_PALETTE[i % CAT_PALETTE.length]
    }));
    if (othersSum > 0) {
      donutSegments.push({
        name: `${catOthers.length} Other${catOthers.length > 1 ? 's' : ''}`,
        total: othersSum,
        color: CAT_PALETTE[5]
      });
    }
    // Build per-category 6-month series for sparklines
    const monthsSeq = (() => {
      const out = [];
      for (let i = 5; i >= 0; i--) {
        const d = new Date(today.getFullYear(), today.getMonth() - i, 1);
        out.push(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`);
      }
      return out;
    })();
    const catSeries = {}; // { categoryName: [m0, m1, ..., m5] }
    (Array.isArray(catMonthly) ? catMonthly : []).forEach(r => {
      if (!catSeries[r.category]) catSeries[r.category] = new Array(6).fill(0);
      const idx = monthsSeq.indexOf(r.month);
      if (idx >= 0) catSeries[r.category][idx] = Number(r.total) || 0;
    });

    const sparklineSvg = (data, color) => {
      if (!data || data.length < 2) return '';
      const w = 56, h = 18, padY = 2;
      const max = Math.max(...data, 1);
      const min = Math.min(...data);
      const range = max - min || 1;
      const stepX = w / (data.length - 1);
      const points = data.map((v, i) => {
        const x = i * stepX;
        const y = h - padY - ((v - min) / range) * (h - padY * 2);
        return `${x.toFixed(1)},${y.toFixed(1)}`;
      });
      const last = data[data.length - 1];
      const prev = data[data.length - 2];
      const trendColor = last > prev ? '#ff8c6b' : last < prev ? '#57cf8e' : color;
      const areaPoints = `0,${h} ${points.join(' ')} ${w},${h}`;
      return `<svg class="spark" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" aria-hidden="true">
        <polygon points="${areaPoints}" fill="${color}" fill-opacity="0.12"/>
        <polyline points="${points.join(' ')}" fill="none" stroke="${color}" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>
        <circle cx="${(w).toFixed(1)}" cy="${points[points.length - 1].split(',')[1]}" r="2" fill="${trendColor}"/>
      </svg>`;
    };

    const donutLegendHtml = donutSegments.map(s => {
      const pct = catTotal > 0 ? (s.total / catTotal * 100) : 0;
      // For aggregated "N Others" row, sum the underlying series
      let series;
      if (s.name.endsWith(' Others') || s.name.endsWith(' Other')) {
        series = new Array(6).fill(0);
        catOthers.forEach(c => {
          const sr = catSeries[c.category || 'Uncategorized'];
          if (sr) sr.forEach((v, i) => series[i] += v);
        });
      } else {
        series = catSeries[s.name] || [];
      }
      return `
        <li class="donut-legend-row">
          <span class="donut-legend-dot" style="background:${s.color}"></span>
          <span class="donut-legend-name">${escHtml(s.name)}</span>
          <span class="donut-legend-spark">${sparklineSvg(series, s.color)}</span>
          <span class="donut-legend-amt">${fmtCur(s.total).replace('.00', '')}</span>
          <span class="donut-legend-pct">${pct.toFixed(0)}%</span>
        </li>`;
    }).join('');
    const catDonutBlock = byCategory.length === 0
      ? '<p style="color:var(--text-muted);font-size:13px">No expense data this month.</p>'
      : `
        <div class="donut-wrap">
          <div class="donut-canvas-wrap">
            <canvas id="dash-category-donut"></canvas>
            <div class="donut-center">
              <div class="donut-center-amt">${fmtCur(catTotal).replace('.00', '')}</div>
              <div class="donut-center-label">This Month</div>
            </div>
          </div>
          <ul class="donut-legend">${donutLegendHtml}</ul>
        </div>`;

    // ── Sankey: income sources → Income → expense categories ───────────────
    const sankeyData = (() => {
      const incomeByPayee = {};
      allMonthTx.rows?.forEach(r => {
        if (r.amount > 0) {
          const key = r.payee || 'Unknown';
          incomeByPayee[key] = (incomeByPayee[key] || 0) + r.amount;
        }
      });
      const incomeList = Object.entries(incomeByPayee)
        .map(([name, value]) => ({ name, value }))
        .sort((a, b) => b.value - a.value);

      const expenseList = byCategory.slice().sort((a, b) => b.total - a.total)
        .map(c => ({ name: c.category || 'Uncategorized', value: c.total }));

      // Income per person (for the household view of the flow)
      const incomeByPerson = new Map();
      allMonthTx.rows?.forEach(r => {
        if (r.amount > 0) {
          const k = r.person_id ?? null;
          incomeByPerson.set(k, (incomeByPerson.get(k) || 0) + r.amount);
        }
      });
      const personIncomeList = [...incomeByPerson.entries()]
        .map(([id, value]) => ({ name: personName(id), value, color: personColor(id) }))
        .sort((a, b) => b.value - a.value);

      const totalIn  = incomeList.reduce((s, n) => s + n.value, 0);
      const totalOut = expenseList.reduce((s, n) => s + n.value, 0);
      return { incomeList, expenseList, totalIn, totalOut, personIncomeList };
    })();

    const buildSankeySvg = () => {
      const { incomeList, expenseList, totalIn, totalOut } = sankeyData;
      if (totalIn === 0 && totalOut === 0) {
        return '<div class="sankey-empty">No cash flow data this month.</div>';
      }

      const SOURCE_COLORS = ['#5e8bff','#4a7dd4','#6c8ef5','#8a6bd6','#9b7bff','#7fc68a','#d99b4a'];
      const MAX_SRC = 5, MAX_CAT = 8;
      let sources = incomeList.slice(0, MAX_SRC);
      if (incomeList.length > MAX_SRC) {
        const rest = incomeList.slice(MAX_SRC).reduce((s, n) => s + n.value, 0);
        if (rest > 0) sources.push({ name: `${incomeList.length - MAX_SRC} Other`, value: rest });
      }
      sources = sources.map((s, i) => ({ ...s, color: SOURCE_COLORS[i % SOURCE_COLORS.length] }));

      let cats = expenseList.slice(0, MAX_CAT).map((c, i) => ({
        ...c, color: CAT_PALETTE[i % CAT_PALETTE.length]
      }));
      if (expenseList.length > MAX_CAT) {
        const rest = expenseList.slice(MAX_CAT).reduce((s, n) => s + n.value, 0);
        if (rest > 0) cats.push({ name: `${expenseList.length - MAX_CAT} Other`, value: rest, color: CAT_PALETTE[6] });
      }

      // Balance sides: add Savings on right if surplus, Deficit on left if shortfall
      const savings = Math.max(0, totalIn - totalOut);
      const deficit = Math.max(0, totalOut - totalIn);
      const rightNodes = [
        ...cats,
        ...(savings > 0 ? [{ name: 'Savings', value: savings, color: '#7fc68a' }] : [])
      ];
      if (deficit > 0) sources.push({ name: 'Deficit', value: deficit, color: '#e26b6b' });

      // Handle case where only one side has data
      if (sources.length === 0) sources = [{ name: 'No income', value: rightNodes.reduce((s, n) => s + n.value, 0) || 1, color: '#6c8ef5' }];
      if (rightNodes.length === 0) return '<div class="sankey-empty">No expenses this month.</div>';

      const leftTotal  = sources.reduce((s, n) => s + n.value, 0);
      const rightTotal = rightNodes.reduce((s, n) => s + n.value, 0);
      const grandTotal = Math.max(leftTotal, rightTotal);

      const W = 820, H = 440;
      const padTop = 18, padBot = 18;
      const availH = H - padTop - padBot;
      const gap = 4;
      const nodeW = 12;

      // Unified scale — nodes + ribbons on both columns use the same px-per-$
      const gapsMax = Math.max((sources.length - 1), (rightNodes.length - 1)) * gap;
      const scale = grandTotal > 0 ? (availH - gapsMax) / grandTotal : 0;

      const leftX  = 150;
      const midX   = W / 2 - nodeW / 2;
      const rightX = W - 150 - nodeW;

      let ly = padTop;
      sources.forEach(n => { n.height = n.value * scale; n.y = ly; ly += n.height + gap; });

      const midHeight = grandTotal * scale;
      const midY = padTop;

      let ry = padTop;
      rightNodes.forEach(n => { n.height = n.value * scale; n.y = ry; ry += n.height + gap; });

      // Stack sub-flows inside the middle node (no gaps on middle — flows pool together)
      let mlc = midY;
      sources.forEach(s => { s.midH = s.height; s.midY = mlc; mlc += s.midH; });
      let mrc = midY;
      rightNodes.forEach(n => { n.midH = n.height; n.midY = mrc; mrc += n.midH; });

      const flowPath = (x1, yTop1, yBot1, x2, yTop2, yBot2) => {
        const cx = (x1 + x2) / 2;
        return `M ${x1} ${yTop1} C ${cx} ${yTop1} ${cx} ${yTop2} ${x2} ${yTop2} L ${x2} ${yBot2} C ${cx} ${yBot2} ${cx} ${yBot1} ${x1} ${yBot1} Z`;
      };

      const leftFlows = sources.map(s => `
        <path class="sankey-flow" fill="${s.color}" d="${flowPath(leftX + nodeW, s.y, s.y + s.height, midX, s.midY, s.midY + s.midH)}">
          <title>${escHtml(s.name)}: ${fmtCur(s.value)}</title>
        </path>`).join('');

      const rightFlows = rightNodes.map(n => `
        <path class="sankey-flow" fill="${n.color}" d="${flowPath(midX + nodeW, n.midY, n.midY + n.midH, rightX, n.y, n.y + n.height)}">
          <title>${escHtml(n.name)}: ${fmtCur(n.value)}</title>
        </path>`).join('');

      const labelFor = (node, side, total) => {
        const pct = total > 0 ? (node.value / total * 100).toFixed(1) : '0';
        const amt = fmtCur(node.value).replace('.00', '');
        const cy  = node.y + node.height / 2;
        const tx  = side === 'left' ? leftX - 10 : rightX + nodeW + 10;
        const anchor = side === 'left' ? 'end' : 'start';
        return `
          <text class="sankey-node-label" x="${tx}" y="${(cy - 4).toFixed(1)}" text-anchor="${anchor}">${escHtml(node.name)}</text>
          <text class="sankey-node-label sankey-node-label--amt" x="${tx}" y="${(cy + 10).toFixed(1)}" text-anchor="${anchor}">${amt} (${pct}%)</text>`;
      };

      const leftNodesSvg = sources.map(n => `
        <rect class="sankey-node" x="${leftX}" y="${n.y}" width="${nodeW}" height="${n.height}" fill="${n.color}" rx="2"/>
        ${labelFor(n, 'left', totalIn)}`).join('');

      const midLabel = `
        <text class="sankey-node-label" x="${midX + nodeW / 2}" y="${midY + midHeight / 2 - 4}" text-anchor="middle">Income</text>
        <text class="sankey-node-label sankey-node-label--amt" x="${midX + nodeW / 2}" y="${midY + midHeight / 2 + 10}" text-anchor="middle">${fmtCur(totalIn).replace('.00', '')} (100%)</text>`;
      const midNodeSvg = `
        <rect class="sankey-node" x="${midX}" y="${midY}" width="${nodeW}" height="${midHeight}" fill="#5e8bff" rx="2"/>
        ${midLabel}`;

      const rightNodesSvg = rightNodes.map(n => `
        <rect class="sankey-node" x="${rightX}" y="${n.y}" width="${nodeW}" height="${n.height}" fill="${n.color}" rx="2"/>
        ${labelFor(n, 'right', rightTotal)}`).join('');

      return `<svg class="sankey-svg" viewBox="0 0 ${W} ${H}" xmlns="http://www.w3.org/2000/svg" preserveAspectRatio="xMidYMid meet">
        ${leftFlows}
        ${rightFlows}
        ${leftNodesSvg}
        ${midNodeSvg}
        ${rightNodesSvg}
      </svg>`;
    };

    // ── Mobile (vertical) sankey: top=sources, middle=Income bar, bottom=categories
    const buildSankeyMobile = () => {
      const { incomeList, expenseList, totalIn, totalOut } = sankeyData;
      if (totalIn === 0 && totalOut === 0) {
        return '<div class="sankey-empty">No cash flow data this month.</div>';
      }
      const MAX_CAT = 6;

      // Income: collapse all sources into a single bar instead of per-payee —
      // or one bar per person (in their colour) in the household view.
      const { personIncomeList } = sankeyData;
      let sources = totalIn > 0
        ? (split && personIncomeList.length > 0
            ? personIncomeList.map(p => ({ ...p }))
            : [{ name: 'Income', value: totalIn, color: '#5e8bff' }])
        : [];

      let cats = expenseList.slice(0, MAX_CAT).map((c, i) => ({ ...c, color: CAT_PALETTE[i % CAT_PALETTE.length] }));
      if (expenseList.length > MAX_CAT) {
        const rest = expenseList.slice(MAX_CAT).reduce((s, n) => s + n.value, 0);
        if (rest > 0) cats.push({ name: `${expenseList.length - MAX_CAT} Other`, value: rest, color: CAT_PALETTE[6] });
      }

      const savings = Math.max(0, totalIn - totalOut);
      const deficit = Math.max(0, totalOut - totalIn);
      const rightNodes = [
        ...cats,
        ...(savings > 0 ? [{ name: 'Savings', value: savings, color: '#7fc68a' }] : [])
      ];
      if (deficit > 0) sources.push({ name: 'Deficit', value: deficit, color: '#e26b6b' });
      if (sources.length === 0) sources = [{ name: 'No income', value: rightNodes.reduce((s, n) => s + n.value, 0) || 1, color: '#6c8ef5' }];
      if (rightNodes.length === 0) return '<div class="sankey-empty">No expenses this month.</div>';

      const leftTotal  = sources.reduce((s, n) => s + n.value, 0);
      const rightTotal = rightNodes.reduce((s, n) => s + n.value, 0);
      const grandTotal = Math.max(leftTotal, rightTotal);

      const W = 360, H = 280;
      const padX = 12;
      const availW = W - 2 * padX;
      const gap = 3;
      const nodeH = 10;
      const topY = 16;
      const midY = H / 2 - nodeH / 2;
      const botY = H - 16 - nodeH;

      const gapsMax = Math.max(sources.length - 1, rightNodes.length - 1) * gap;
      const scale = grandTotal > 0 ? (availW - gapsMax) / grandTotal : 0;

      let lx = padX;
      sources.forEach(n => { n.width = n.value * scale; n.x = lx; lx += n.width + gap; });
      let rx = padX;
      rightNodes.forEach(n => { n.width = n.value * scale; n.x = rx; rx += n.width + gap; });

      const midWidth = grandTotal * scale;
      const midX = padX;

      let mlc = midX;
      sources.forEach(s => { s.midW = s.width; s.midX = mlc; mlc += s.midW; });
      let mrc = midX;
      rightNodes.forEach(n => { n.midW = n.width; n.midX = mrc; mrc += n.midW; });

      // Vertical flow ribbon: top edge from xL1→xL2, bottom edge from xR2→xR1
      const flowPath = (xL1, xR1, y1, xL2, xR2, y2) => {
        const cy = (y1 + y2) / 2;
        return `M ${xL1} ${y1} C ${xL1} ${cy} ${xL2} ${cy} ${xL2} ${y2} L ${xR2} ${y2} C ${xR2} ${cy} ${xR1} ${cy} ${xR1} ${y1} Z`;
      };

      const topFlows = sources.map(s => `
        <path class="sankey-flow" fill="${s.color}" d="${flowPath(s.x, s.x + s.width, topY + nodeH, s.midX, s.midX + s.midW, midY)}">
          <title>${escHtml(s.name)}: ${fmtCur(s.value)}</title>
        </path>`).join('');

      const botFlows = rightNodes.map(n => `
        <path class="sankey-flow" fill="${n.color}" d="${flowPath(n.midX, n.midX + n.midW, midY + nodeH, n.x, n.x + n.width, botY)}">
          <title>${escHtml(n.name)}: ${fmtCur(n.value)}</title>
        </path>`).join('');

      const sourceBars = sources.map(s => `
        <rect class="sankey-node" x="${s.x}" y="${topY}" width="${s.width}" height="${nodeH}" fill="${s.color}" rx="2"/>`).join('');
      const middleBar  = `<rect class="sankey-node" x="${midX}" y="${midY}" width="${midWidth}" height="${nodeH}" fill="#5e8bff" rx="2"/>
        <text class="sankey-node-label" x="${W/2}" y="${midY - 4}" text-anchor="middle">Income · ${fmtCur(totalIn).replace('.00','')}</text>`;
      const catBars   = rightNodes.map(n => `
        <rect class="sankey-node" x="${n.x}" y="${botY}" width="${n.width}" height="${nodeH}" fill="${n.color}" rx="2"/>`).join('');

      // Compact legend rows shown below the SVG
      const legendItem = (n, total) => {
        const pct = total > 0 ? (n.value / total * 100).toFixed(0) : '0';
        return `<li class="sankey-leg-row">
          <span class="sankey-leg-dot" style="background:${n.color}"></span>
          <span class="sankey-leg-name">${escHtml(n.name)}</span>
          <span class="sankey-leg-amt">${fmtCur(n.value).replace('.00','')}</span>
          <span class="sankey-leg-pct">${pct}%</span>
        </li>`;
      };

      const svg = `<svg class="sankey-svg sankey-svg--mobile" viewBox="0 0 ${W} ${H}" xmlns="http://www.w3.org/2000/svg" preserveAspectRatio="xMidYMid meet">
        ${topFlows}
        ${botFlows}
        ${sourceBars}
        ${middleBar}
        ${catBars}
      </svg>`;

      return `${svg}
        <div class="sankey-legend-grid">
          <div class="sankey-leg-col">
            <div class="sankey-leg-head">Income</div>
            <ul class="sankey-leg-list">${sources.map(n => legendItem(n, leftTotal)).join('')}</ul>
          </div>
          <div class="sankey-leg-col">
            <div class="sankey-leg-head">Out</div>
            <ul class="sankey-leg-list">${rightNodes.map(n => legendItem(n, rightTotal)).join('')}</ul>
          </div>
        </div>`;
    };

    const sankeySvgHtml = buildSankeySvg();
    const sankeyMobileHtml = buildSankeyMobile();
    const sankeyRangeLabel = monthName.toUpperCase();

    // Cash Flow (6-month trend)
    const trendRows = Array.isArray(trend) ? trend : [];
    const flowIncome  = trendRows.map(r => Number(r.income) || 0);
    const flowExpense = trendRows.map(r => Number(r.expenses) || 0);
    const flowNet     = flowIncome.map((v, i) => v - flowExpense[i]);
    const totalIncome   = flowIncome.reduce((a, b) => a + b, 0);
    const totalExpenses = flowExpense.reduce((a, b) => a + b, 0);
    const netCashFlow   = totalIncome - totalExpenses;
    const cashPerMonth  = trendRows.length > 0 ? netCashFlow / trendRows.length : 0;
    const flowLabels = trendRows.map(r => {
      const [y, m] = r.month.split('-');
      return new Date(Number(y), Number(m) - 1, 1).toLocaleString('default', { month: 'short' });
    });
    const flowRangeLabel = trendRows.length > 0
      ? `${flowLabels[0]} – Current`
      : '—';

    // Household view: income (and spending) per person per month, same range.
    const trendMonths = trendRows.map(r => r.month);
    const pmRows = (split && Array.isArray(personMonthly))
      ? personMonthly.filter(r => trendMonths.includes(r.month)) : [];
    const overviewIncomeSets = pmRows.some(r => r.income > 0)
      ? personDatasets(pmRows, trendMonths, { valueKey: 'income' }) : null;
    const flowIncomeSets  = overviewIncomeSets ? personDatasets(pmRows, trendMonths, { valueKey: 'income' }) : null;
    const flowExpenseSets = overviewIncomeSets ? personDatasets(pmRows, trendMonths, { valueKey: 'expenses' }) : null;
    const ytdIncomeParts = (() => {
      const m = new Map();
      pmRows.forEach(r => m.set(r.person_id ?? null, (m.get(r.person_id ?? null) || 0) + (Number(r.income) || 0)));
      return [...m.entries()].map(([person_id, value]) => ({ person_id, value }));
    })();
    const ytdExpenseParts = (() => {
      const m = new Map();
      pmRows.forEach(r => m.set(r.person_id ?? null, (m.get(r.person_id ?? null) || 0) + (Number(r.expenses) || 0)));
      return [...m.entries()].map(([person_id, value]) => ({ person_id, value }));
    })();
    const SPEND_OUTLINE = '#e26b6b';
    const overviewLegendHtml = overviewIncomeSets
      ? `<span class="dash-legend-i"><span class="dash-legend-dot" style="background:rgba(226,107,107,0.22);border:1.5px solid ${SPEND_OUTLINE};box-sizing:border-box"></span>Spending</span>`
        + overviewIncomeSets.map(d => `<span class="dash-legend-i"><span class="dash-legend-dot" style="background:${d.backgroundColor}"></span>${escHtml(d.label)} income</span>`).join('')
      : `<span class="dash-legend-i"><span class="dash-legend-dot" style="background:#5e8bff"></span>Spending</span>
              <span class="dash-legend-i"><span class="dash-legend-dot" style="background:#57cf8e"></span>Income</span>`;

    // Recent transactions
    const txRows = (recentTx.rows || []);
    const recentList = txRows.length === 0
      ? '<p style="color:var(--text-muted);font-size:13px">No transactions this month.</p>'
      : txRows.map(r => {
          const clickable = !!r.receipt_path;
          const attrs = clickable
            ? `data-receipt="${escHtml(r.receipt_path)}" style="display:flex;justify-content:space-between;align-items:center;padding:11px 0;border-bottom:1px solid var(--border);cursor:pointer" title="Click to view receipt"`
            : `style="display:flex;justify-content:space-between;align-items:center;padding:11px 0;border-bottom:1px solid var(--border)"`;
          return `
            <div class="dash-recent-row" ${attrs}>
              <div style="display:flex;align-items:center;gap:10px;min-width:0">
                ${typeof payeeLogoHtml === 'function' ? payeeLogoHtml(r.payee, r.amount) : ''}
                <div style="min-width:0">
                  <div style="font-size:13px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${escHtml(r.payee)}${clickable ? ' <span style="color:var(--accent);font-size:12px;margin-left:2px">📎</span>' : ''}</div>
                  <div style="font-size:11px;color:var(--text-muted);display:flex;align-items:center;gap:6px;flex-wrap:wrap">${fmtDate(r.date)}${r.category ? ' · ' + escHtml(r.category) : ''}${multi ? ' ' + personBadge(r.person_id) : ''}</div>
                </div>
              </div>
              <div style="font-size:14px;white-space:nowrap;margin-left:12px">${fmt(r.amount)}</div>
            </div>`;
        }).join('');

    // Budget overview — colored icon rows
    const BUDGET_ICONS = {
      food:         { emoji: '🍽', bg: '#f2994a' },
      groceries:    { emoji: '🛒', bg: '#f2994a' },
      dining:       { emoji: '🍽', bg: '#f2994a' },
      transport:    { emoji: '🚗', bg: '#e26b6b' },
      auto:         { emoji: '🚗', bg: '#e26b6b' },
      gas:          { emoji: '⛽', bg: '#e26b6b' },
      household:    { emoji: '🏠', bg: '#b45c32' },
      home:         { emoji: '🏠', bg: '#b45c32' },
      rent:         { emoji: '🏠', bg: '#b45c32' },
      health:       { emoji: '⚕', bg: '#ec85b5' },
      medical:      { emoji: '⚕', bg: '#ec85b5' },
      entertainment:{ emoji: '🎬', bg: '#7fc68a' },
      shopping:     { emoji: '🛍', bg: '#9b7bff' },
      travel:       { emoji: '✈', bg: '#60a5fa' },
      utilities:    { emoji: '⚡', bg: '#fbbf24' },
      subscriptions:{ emoji: '🔁', bg: '#9b7bff' },
      drinks:       { emoji: '🍺', bg: '#f2994a' }
    };
    const pickBudgetIcon = (name) => {
      const lower = (name || '').toLowerCase();
      for (const key of Object.keys(BUDGET_ICONS)) {
        if (lower.includes(key)) return BUDGET_ICONS[key];
      }
      return { emoji: (name || '?').trim().charAt(0).toUpperCase(), bg: '#5e8bff' };
    };
    const budgetSection = budgetStatus.length === 0 ? '' : (() => {
      const sorted = [...budgetStatus].sort((a, b) => (b.spent / b.budget) - (a.spent / a.budget));
      const totalBudget = budgetStatus.reduce((s, b) => s + b.budget, 0);
      const totalSpent  = budgetStatus.reduce((s, b) => s + b.spent, 0);
      const totalPct    = totalBudget > 0 ? (totalSpent / totalBudget) * 100 : 0;
      const rows = sorted.slice(0, 6).map(b => {
        const pct    = b.budget > 0 ? b.spent / b.budget * 100 : 0;
        const barPct = Math.min(100, pct);
        const over   = b.spent > b.budget;
        const icon   = pickBudgetIcon(b.category);
        const fillColor = over ? '#e26b6b' : pct >= 80 ? '#f4a055' : icon.bg;
        return `
          <div class="bdg-row" data-bdg-cat="${escHtml(b.category)}" style="cursor:pointer">
            <div class="bdg-icon" style="background:${icon.bg}">${icon.emoji}</div>
            <div class="bdg-body">
              <div class="bdg-top">
                <span class="bdg-name">${escHtml(b.category)}</span>
                <span class="bdg-pct" style="color:${over ? '#e26b6b' : 'var(--text-muted)'}">${pct.toFixed(1)}%</span>
              </div>
              <div class="bdg-bar">${(split && personSegFill((b.by_person || []).map(x => ({ person_id: x.person_id, value: Number(x.spent) || 0 })), barPct.toFixed(1), 'bdg-bar-fill'))
                || `<div class="bdg-bar-fill" style="width:${barPct.toFixed(1)}%;background:${fillColor}"></div>`}</div>
              <div class="bdg-meta">${fmtCur(b.spent)} of ${fmtCur(b.budget)}${over ? ' · over' : ''}</div>
            </div>
          </div>`;
      }).join('');
      const overCount = budgetStatus.filter(b => b.spent > b.budget).length;
      return `
        <div class="card bdg-card" style="margin-bottom:16px">
          <div class="bdg-head">
            <h2 style="margin-bottom:0">Budget${filterTag ? `<span style="font-size:12px;color:var(--text-muted);font-weight:500">${filterTag}</span>` : ''}</h2>
            ${overCount > 0
              ? `<span class="badge badge-red">⚠ ${overCount} over limit</span>`
              : '<a href="#/budget" style="font-size:12px;color:var(--accent);text-decoration:none;font-weight:600">Manage →</a>'}
          </div>
          <div class="bdg-total">
            <div class="bdg-total-top">
              <span class="bdg-total-label">Total Budget</span>
              <span class="bdg-total-amounts">${fmtCur(totalSpent)} <span class="bdg-total-of">of ${fmtCur(totalBudget)}</span></span>
            </div>
            <div class="bdg-bar bdg-bar--total"><div class="bdg-bar-fill" style="width:${Math.min(100, totalPct).toFixed(1)}%;background:rgba(255,255,255,0.9)"></div></div>
            <div class="bdg-total-pct-wrap"><span class="bdg-total-pct">${totalPct.toFixed(1)}%</span></div>
          </div>
          <div class="bdg-grid">${rows}</div>
          ${split ? personDotLegend(sortIds(budgetStatus.flatMap(b => (b.by_person || []).filter(x => x.spent > 0).map(x => x.person_id)))) : ''}
          ${budgetStatus.length > 6 ? `<div style="margin-top:14px"><a href="#/budget" style="font-size:12px;color:var(--accent);text-decoration:none;font-weight:600">View all ${budgetStatus.length} →</a></div>` : ''}
        </div>`;
    })();

    // ── Smart Insights ───────────────────────────────────────────────────────
    const smartInsights = (() => {
      const insights = [];
      const mtdSpend  = Math.abs(summary.expenses || 0);
      const daysIn    = new Date(today.getFullYear(), today.getMonth() + 1, 0).getDate();
      const dailyRate = today.getDate() > 0 ? mtdSpend / today.getDate() : 0;
      const projected = dailyRate * daysIn;

      const trendArr = Array.isArray(trend) ? trend : [];
      // Last calendar month's row (a filtered person may have gaps in the series)
      const prevKey = (() => { const d = new Date(today.getFullYear(), today.getMonth() - 1, 1); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`; })();
      const prevTrend = trendArr.find(r => r.month === prevKey) || null;
      const prevExpense = prevTrend ? Math.abs(prevTrend.expenses) : 0;

      // 1. Pace vs last month
      if (prevExpense > 50 && projected > 0) {
        const diffPct = ((projected - prevExpense) / prevExpense) * 100;
        if (Math.abs(diffPct) >= 5) {
          const faster = diffPct > 0;
          insights.push({
            icon: faster ? '📈' : '📉',
            headline: `Spending ${Math.abs(diffPct).toFixed(0)}% ${faster ? 'faster' : 'slower'} than last month`,
            detail: `${fmtCur(projected)} projected · ${fmtCur(prevExpense)} last month`,
            tone: faster ? 'warn' : 'good'
          });
        }
      }

      // 2. Biggest category jump from last month
      const curMonthIdx = monthsSeq.length - 1;
      const prevMonthIdx = monthsSeq.length - 2;
      const catChanges = Object.entries(catSeries).map(([cat, series]) => {
        const cur = series[curMonthIdx] || 0;
        const prev = series[prevMonthIdx] || 0;
        if (prev < 50) return null; // ignore noise
        const diff = cur - prev;
        return { cat, cur, prev, diff, pct: (diff / prev) * 100 };
      }).filter(Boolean);
      const biggestUp = catChanges.filter(c => c.diff > 30).sort((a, b) => b.diff - a.diff)[0];
      if (biggestUp) {
        insights.push({
          icon: '🚀',
          headline: `${biggestUp.cat} up ${biggestUp.pct.toFixed(0)}% this month`,
          detail: `${fmtCur(biggestUp.cur)} so far · was ${fmtCur(biggestUp.prev)} last month`,
          drillCategory: biggestUp.cat,
          tone: 'warn'
        });
      } else {
        const biggestDown = catChanges.filter(c => c.diff < -30).sort((a, b) => a.diff - b.diff)[0];
        if (biggestDown) {
          insights.push({
            icon: '✅',
            headline: `${biggestDown.cat} down ${Math.abs(biggestDown.pct).toFixed(0)}% this month`,
            detail: `${fmtCur(biggestDown.cur)} so far · was ${fmtCur(biggestDown.prev)} last month`,
            drillCategory: biggestDown.cat,
            tone: 'good'
          });
        }
      }

      // 3. Day-of-week pattern
      const DOW = ['Sundays','Mondays','Tuesdays','Wednesdays','Thursdays','Fridays','Saturdays'];
      const dowTotals = [0,0,0,0,0,0,0];
      const dowCounts = [0,0,0,0,0,0,0];
      (allMonthTx.rows || []).forEach(r => {
        if (r.amount < 0) {
          const d = new Date(r.date + 'T00:00:00');
          const idx = d.getDay();
          dowTotals[idx] += Math.abs(r.amount);
          dowCounts[idx]++;
        }
      });
      const maxDow = Math.max(...dowTotals);
      const totalSpend = dowTotals.reduce((a, b) => a + b, 0);
      if (maxDow > 0 && totalSpend > 0) {
        const maxIdx = dowTotals.indexOf(maxDow);
        const share = (maxDow / totalSpend) * 100;
        if (share >= 25) {
          insights.push({
            icon: '📅',
            headline: `${DOW[maxIdx]} are your biggest spending days`,
            detail: `${fmtCur(maxDow)} this month · ${share.toFixed(0)}% of total`,
            tone: 'neutral'
          });
        }
      }

      // 4. Top merchant
      const merchantTotals = {};
      (allMonthTx.rows || []).forEach(r => {
        if (r.amount < 0 && r.payee) {
          const k = r.payee.trim();
          if (!merchantTotals[k]) merchantTotals[k] = { total: 0, count: 0 };
          merchantTotals[k].total += Math.abs(r.amount);
          merchantTotals[k].count += 1;
        }
      });
      const topMerchant = Object.entries(merchantTotals)
        .map(([k, v]) => ({ name: k, ...v }))
        .sort((a, b) => b.total - a.total)[0];
      if (topMerchant && topMerchant.count >= 2) {
        insights.push({
          icon: '🏆',
          headline: `${topMerchant.name} is your top merchant`,
          detail: `${fmtCur(topMerchant.total)} across ${topMerchant.count} visits`,
          drillPayee: topMerchant.name,
          tone: 'neutral'
        });
      }

      return insights.slice(0, 4); // cap at 4 to keep card compact
    })();

    const insightsCard = smartInsights.length === 0 ? '' : `
      <div class="card insights-card" style="margin-bottom:16px">
        <div class="dash-card-head" style="margin-bottom:12px">
          <h2 style="margin-bottom:0;display:flex;align-items:center;gap:8px">💡 Smart Insights</h2>
        </div>
        <div class="insights-list">
          ${smartInsights.map(i => {
            const attrs = i.drillCategory
              ? `data-insight-cat="${escHtml(i.drillCategory)}"`
              : i.drillPayee
                ? `data-insight-payee="${escHtml(i.drillPayee)}"`
                : '';
            return `<div class="insight-row insight-row--${i.tone}" ${attrs}${attrs ? ' style="cursor:pointer"' : ''}>
              <div class="insight-icon">${i.icon}</div>
              <div class="insight-body">
                <div class="insight-headline">${escHtml(i.headline)}</div>
                <div class="insight-detail">${escHtml(i.detail)}</div>
              </div>
            </div>`;
          }).join('')}
        </div>
      </div>`;

    // ── Subscription Price-Hike Alerts ───────────────────────────────────────
    const priceAlertList = Array.isArray(priceAlerts) ? priceAlerts : [];
    const priceAlertCard = priceAlertList.length === 0 ? '' : `
      <div class="card price-alert-card" style="margin-bottom:16px;border:1px solid rgba(248,113,113,0.35)">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px">
          <h2 style="margin-bottom:0;display:flex;align-items:center;gap:8px">⚠ Price Hike${priceAlertList.length > 1 ? 's' : ''} Detected</h2>
          <span style="font-size:11px;color:var(--text-muted)">${priceAlertList.length} subscription${priceAlertList.length > 1 ? 's' : ''}</span>
        </div>
        <div>
          ${priceAlertList.slice(0, 4).map(a => `
            <div style="display:flex;justify-content:space-between;align-items:center;padding:10px 0;border-bottom:1px solid var(--border)">
              <div style="min-width:0">
                <div style="font-size:13px;font-weight:600">${escHtml(a.name)}</div>
                <div style="font-size:11px;color:var(--text-muted)">Charged ${fmtDate(a.last_charge_date)}</div>
              </div>
              <div style="text-align:right;white-space:nowrap;margin-left:12px">
                <div style="font-size:13px;font-weight:700">${fmtCur(a.previous_amount)} → ${fmtCur(a.current_amount)}</div>
                <div style="font-size:11px;color:var(--danger);font-weight:600">+${fmtCur(a.increase)} (+${a.pct_increase.toFixed(1)}%)</div>
              </div>
            </div>`).join('')}
          ${priceAlertList.length > 4 ? `<div style="margin-top:10px;font-size:12px;color:var(--text-muted)">+${priceAlertList.length - 4} more — <a href="#/subscriptions" style="color:var(--accent);text-decoration:none">manage subscriptions →</a></div>` : ''}
        </div>
      </div>`;

    // ── Savings Goals card ───────────────────────────────────────────────────
    // Reuses the savingsModule pace/progress logic so the dashboard mirrors the
    // /savings page exactly. Clickable → manage. Hidden when no active goals.
    const savingsList = Array.isArray(savingsGoals) ? savingsGoals : [];
    const savingsCard = (savingsList.length === 0 || typeof savingsModule === 'undefined') ? '' : (() => {
      // Who put the money in: a split under each goal (household view), or
      // the selected person's own contributions.
      const goalPeopleHtml = g => {
        if (!multi) return '';
        const parts = (g.by_person || []).map(x => ({ person_id: x.person_id, value: Number(x.amount) || 0 }));
        const extra = Number(g.unattributed) > 0
          ? `<div style="font-size:11px;color:var(--text-muted);margin-top:4px">+ ${fmtCur(g.unattributed)} saved before people were tracked</div>` : '';
        if (split) {
          const bar = splitBarHtml(parts, { height: 4 });
          return bar ? `<div style="margin-top:8px;font-size:11px">${bar}${extra}</div>` : '';
        }
        const mine = parts.filter(x => inFilter(x.person_id)).reduce((a, x) => a + x.value, 0);
        return `<div style="font-size:11px;color:var(--text-muted);margin-top:4px">${escHtml(personFilterLabel())} put in <b style="color:var(--text)">${fmtCur(mine)}</b></div>`;
      };
      const rows = savingsList.slice(0, 4).map(g => {
        const pct      = g.target_amount > 0 ? (g.saved_amount / g.target_amount) * 100 : 0;
        const barPct   = Math.min(100, Math.max(0, pct));
        const reached  = g.saved_amount >= g.target_amount;
        const barColor = reached ? 'var(--success)' : pct >= 75 ? 'var(--accent)' : pct >= 40 ? 'var(--accent2)' : 'var(--warning)';
        const pace     = savingsModule.pace(g);
        const paceLine = pace
          ? `<span style="color:${pace.tone === 'good' ? 'var(--success)' : pace.tone === 'warn' ? 'var(--warning)' : 'var(--text-muted)'}">${escHtml(pace.label)}</span>`
          : (reached ? '<span style="color:var(--success)">🎉 reached</span>' : `<span style="color:var(--text-muted)">${fmtCur(Math.max(0, g.target_amount - g.saved_amount))} to go</span>`);
        return `
          <div style="margin-bottom:12px">
            <div style="display:flex;justify-content:space-between;align-items:baseline;margin-bottom:6px">
              <span style="font-size:13px;font-weight:600">${reached ? '🎉 ' : ''}${escHtml(g.name)}</span>
              <span style="font-size:12px;color:var(--text-muted)">${fmtCur(g.saved_amount)} <span style="opacity:.7">/ ${fmtCur(g.target_amount)}</span></span>
            </div>
            <div class="budget-bar-track"><div class="budget-bar-fill" style="width:${barPct.toFixed(1)}%;background:${barColor}"></div></div>
            <div style="display:flex;justify-content:space-between;margin-top:5px;font-size:11px">
              ${paceLine}
              <span style="color:${barColor};font-weight:600">${pct.toFixed(0)}%</span>
            </div>
            ${goalPeopleHtml(g)}
          </div>`;
      }).join('');
      return `
        <div class="card" style="margin-bottom:16px">
          <div class="dash-card-head" style="margin-bottom:12px">
            <h2 style="margin-bottom:0;display:flex;align-items:center;gap:8px">🎯 Savings Goals</h2>
            <a href="#/savings" class="dash-see-more">Manage →</a>
          </div>
          ${rows}
          ${savingsList.length > 4 ? `<div style="margin-top:4px"><a href="#/savings" class="dash-see-more">View all ${savingsList.length} →</a></div>` : ''}
        </div>`;
    })();

    const allRows    = allMonthTx.rows || [];
    const dayOfMonth = today.getDate();
    const daysInMonth = new Date(today.getFullYear(), today.getMonth() + 1, 0).getDate();

    // ── Largest Transactions (top 5 expenses this month) ─────────────────────
    const largest = allRows
      .filter(r => r.amount < 0)
      .sort((a, b) => a.amount - b.amount)
      .slice(0, 5);
    const largestHtml = largest.length === 0
      ? '<p style="color:var(--text-muted);font-size:13px">No expenses this month.</p>'
      : largest.map(r => `
          <div class="largest-row">
            <div class="largest-left">
              ${typeof payeeLogoHtml === 'function' ? payeeLogoHtml(r.payee, r.amount) : ''}
              <div class="largest-body">
                <div class="largest-name">${escHtml(r.payee)}</div>
                <div class="largest-meta">${fmtDate(r.date)}${r.category ? ' · ' + escHtml(r.category) : ''}${multi ? ' ' + personBadge(r.person_id) : ''}</div>
              </div>
            </div>
            <div class="largest-amt expense-text">${fmtCur(Math.abs(r.amount))}</div>
          </div>`).join('');

    // ── Spending by Day of Week ──────────────────────────────────────────────
    const dowNames  = ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'];
    const dowTotals = new Array(7).fill(0);
    const dowCounts = new Array(7).fill(0);
    allRows.forEach(r => {
      if (r.amount >= 0) return;
      // Parse date as local to avoid UTC offset bumping Sun→Sat etc.
      const [y, m, d] = r.date.split('-').map(Number);
      const dow = new Date(y, m - 1, d).getDay();
      dowTotals[dow] += Math.abs(r.amount);
      dowCounts[dow] += 1;
    });
    const dowMax = Math.max(...dowTotals, 1);
    const dowPeakIdx = dowTotals.indexOf(Math.max(...dowTotals));
    const dowHtml = dowTotals.every(t => t === 0)
      ? '<p style="color:var(--text-muted);font-size:13px">No expenses this month.</p>'
      : `<div class="dow-grid">
          ${dowNames.map((name, i) => {
            const h = (dowTotals[i] / dowMax) * 100;
            const isPeak = i === dowPeakIdx && dowTotals[i] > 0;
            return `
              <div class="dow-col${isPeak ? ' dow-col--peak' : ''}" title="${name}: ${fmtCur(dowTotals[i])} across ${dowCounts[i]} tx">
                <div class="dow-amt">${dowTotals[i] > 0 ? fmtCur(dowTotals[i]).replace('.00', '') : ''}</div>
                <div class="dow-bar-wrap"><div class="dow-bar" style="height:${Math.max(h, 2).toFixed(1)}%"></div></div>
                <div class="dow-label">${name}</div>
              </div>`;
          }).join('')}
        </div>`;

    // ── Cumulative spending for current month (from transaction list) ──────────
    const dailyExpenseMap = {};
    (allMonthTx.rows || []).forEach(r => {
      if (r.amount < 0) {
        const day = parseInt(r.date.slice(8, 10));
        dailyExpenseMap[day] = (dailyExpenseMap[day] || 0) + Math.abs(r.amount);
      }
    });
    const cumulData = [];
    let runningCumul = 0;
    for (let d = 1; d <= dayOfMonth; d++) {
      runningCumul += dailyExpenseMap[d] || 0;
      cumulData.push(parseFloat(runningCumul.toFixed(2)));
    }
    const lastMonthLabel = new Date(today.getFullYear(), today.getMonth() - 1, 1)
      .toLocaleString('default', { month: 'short' });
    const prevMonthKey = (() => { const d = new Date(today.getFullYear(), today.getMonth() - 1, 1); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`; })();
    const prevMonthTrendRow = trendRows.find(r => r.month === prevMonthKey) || null;
    let prevPaceLine = null;
    if (prevMonthTrendRow) {
      const prevExp = prevMonthTrendRow.expenses || 0;
      const prevDate = new Date(today.getFullYear(), today.getMonth() - 1, 1);
      const daysInPrevMonth = new Date(prevDate.getFullYear(), prevDate.getMonth() + 1, 0).getDate();
      const dailyPace = prevExp / daysInPrevMonth;
      prevPaceLine = Array.from({ length: dayOfMonth }, (_, i) =>
        parseFloat(((i + 1) * dailyPace).toFixed(2))
      );
    }

    // ── Bills list for duo grid ──────────────────────────────────────────────
    const billsListHtml = reminders.length === 0
      ? '<p style="color:var(--text-muted);font-size:13px">No upcoming bills.</p>'
      : reminders.slice(0, 5).map(r => {
          const overdue = r.due_date < todayStr;
          const daysUntil = Math.round((new Date(r.due_date) - new Date(todayStr)) / 86400000);
          const dueLabel = overdue
            ? `${Math.abs(daysUntil)}d overdue`
            : daysUntil === 0 ? 'Due today' : `in ${daysUntil}d`;
          return `
            <div style="display:flex;justify-content:space-between;align-items:center;padding:9px 0;border-bottom:1px solid var(--border)">
              <div style="display:flex;align-items:center;gap:9px">
                <div style="width:7px;height:7px;border-radius:50%;flex-shrink:0;background:${overdue ? 'var(--danger)' : daysUntil <= 3 ? 'var(--warning)' : 'var(--success)'}"></div>
                <div>
                  <div style="font-size:13px;font-weight:600">${escHtml(r.title)}</div>
                  <div style="font-size:11px;color:${overdue ? 'var(--danger)' : 'var(--text-muted)'};font-weight:${overdue ? '600' : '400'}">${dueLabel}${multi ? ' ' + personBadge(r.person_id) : ''}</div>
                </div>
              </div>
              <div style="font-size:13px;font-weight:600;color:var(--text-muted)">${r.amount ? fmtCur(Math.abs(r.amount)) : '—'}</div>
            </div>`;
        }).join('');

    // ── Stacked donut for right panel ────────────────────────────────────────
    const catDonutBlockStack = byCategory.length === 0
      ? '<p style="color:var(--text-muted);font-size:13px">No expense data this month.</p>'
      : `<div class="donut-wrap--stacked">
          <div class="donut-canvas-wrap" style="width:160px;height:160px">
            <canvas id="dash-category-donut"></canvas>
            <div class="donut-center">
              <div class="donut-center-amt" style="font-size:19px">${fmtCur(catTotal).replace('.00', '')}</div>
              <div class="donut-center-label">Total</div>
            </div>
          </div>
          <ul class="donut-legend" style="width:100%">${donutLegendHtml}</ul>
        </div>`;

    // ── Savings bar inner (no card wrapper) ──────────────────────────────────
    const savingsBarInner = summary.income > 0 ? `
      <div style="margin-top:10px">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:7px">
          <span style="font-size:11px;color:var(--text-muted);font-weight:600;text-transform:uppercase;letter-spacing:0.05em">Savings Rate</span>
          <span style="font-weight:700;font-size:14px;color:${savingsColor}">${savingsRate.toFixed(1)}%</span>
        </div>
        <div style="height:7px;background:var(--surface2);border-radius:4px;overflow:hidden;position:relative">
          <div style="position:absolute;left:0;top:0;bottom:0;width:${spentPct.toFixed(1)}%;background:var(--danger);border-radius:4px 0 0 4px"></div>
          <div style="position:absolute;left:${spentPct.toFixed(1)}%;top:0;bottom:0;width:${savedPct.toFixed(1)}%;background:var(--success);border-radius:0 4px 4px 0"></div>
        </div>
        <div style="display:flex;justify-content:space-between;margin-top:5px;font-size:11px;color:var(--text-muted)">
          <span>Spent ${fmtCur(Math.abs(summary.expenses))}</span>
          <span>Saved ${fmtCur(Math.max(0, summary.net))}</span>
        </div>
      </div>` : '';

    // Greeting
    const hour = today.getHours();
    const greeting = hour < 12 ? 'Good morning' : hour < 17 ? 'Good afternoon' : 'Good evening';
    const dateLabel = today.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' });

    // Net hero colour + label
    const netPositive = summary.net >= 0;
    const netLabel    = netPositive ? 'surplus' : 'deficit';
    const netClass    = netPositive ? 'positive' : 'negative';

    // Month progress (day N of M)
    const monthProgress = (dayOfMonth / daysInMonth) * 100;
    const ringRadius = 18;
    const ringCirc = 2 * Math.PI * ringRadius;
    const ringOffset = ringCirc * (1 - monthProgress / 100);

    view.innerHTML = `
    <div class="dash-enter">
      <!-- Greeting -->
      <div class="dash-greet">
        <div>
          <div class="dash-greet-hi">${greeting}${(me?.display_name || me?.username) ? ', ' + escHtml(me.display_name || me.username) : ''} <span class="wave">👋</span></div>
          <div class="dash-greet-date">${dateLabel} · ${monthName}</div>
          ${multi ? `<div class="dash-greet-date" style="display:flex;align-items:center;gap:6px;margin-top:4px">Viewing:
            ${pFilter === 'all'
              ? '<b style="color:var(--text)">Everyone</b> · whole household'
              : personBadge(pFilter === 'shared' ? null : pFilter) + ' only'}</div>` : ''}
        </div>
        <div class="dash-month-ring" title="Day ${dayOfMonth} of ${daysInMonth}">
          <svg viewBox="0 0 48 48" width="48" height="48">
            <circle cx="24" cy="24" r="${ringRadius}" fill="none" stroke="var(--surface2)" stroke-width="4"/>
            <circle cx="24" cy="24" r="${ringRadius}" fill="none" stroke="url(#ringGrad)" stroke-width="4"
              stroke-linecap="round"
              stroke-dasharray="${ringCirc.toFixed(2)}"
              stroke-dashoffset="${ringOffset.toFixed(2)}"
              transform="rotate(-90 24 24)"/>
            <defs>
              <linearGradient id="ringGrad" x1="0" y1="0" x2="1" y2="1">
                <stop offset="0%" stop-color="#5e8bff"/>
                <stop offset="100%" stop-color="#7da0ff"/>
              </linearGradient>
            </defs>
            <text x="24" y="28" text-anchor="middle" style="fill:var(--text);font-size:12px;font-weight:700;font-family:system-ui">${dayOfMonth}</text>
          </svg>
          <div class="dash-month-ring-sub">of ${daysInMonth}</div>
        </div>
      </div>

      ${personFilterBar()}

      <!-- KPI cards (Maple top row) -->
      <div class="kpi-grid">
        <div class="kpi-card kpi-card--feature">
          <div class="kpi-label">Net ${netLabel} · ${today.toLocaleString('default', { month: 'short' })}</div>
          <div class="kpi-value dash-hero-amount--${netClass}">${netPositive ? '+' : ''}${fmtCur(summary.net)}</div>
          <span class="kpi-badge" style="color:${savingsColor};background:rgba(94,139,255,0.10)">${savingsRate.toFixed(0)}% saved</span>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">Income · ${today.toLocaleString('default', { month: 'short' })}</div>
          <div class="kpi-value">${fmtCur(summary.income)}</div>
          <span class="kpi-badge kpi-badge--muted">${allRows.filter(r => r.amount > 0).length} deposits${viewShare && hhIncome > 0 ? ` · ${viewShare.inc}% of household` : ''}</span>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">Spending · ${today.toLocaleString('default', { month: 'short' })}</div>
          <div class="kpi-value">${fmtCur(Math.abs(summary.expenses))}</div>
          <span class="kpi-badge kpi-badge--danger">${spentPct.toFixed(0)}% of income${viewShare && hhExpense > 0 ? ` · ${viewShare.exp}% of household` : ''}</span>
        </div>
      </div>

      <!-- Spending overview (grouped bars) + Top categories (progress bars) -->
      <div class="dash-overview-grid">
        <div class="card">
          <div class="dash-card-head">
            <h2 style="margin-bottom:0">Spending overview${filterTag ? `<span style="font-size:12px;color:var(--text-muted);font-weight:500">${filterTag}</span>` : ''}</h2>
            <div class="dash-legend" style="flex-wrap:wrap;justify-content:flex-end;row-gap:4px">${overviewLegendHtml}</div>
          </div>
          ${trendRows.length === 0
            ? '<p style="color:var(--text-muted);font-size:13px">No trend data yet.</p>'
            : '<div class="dash-overview-chart"><canvas id="dash-overview-bars"></canvas></div>'}
        </div>
        <div class="card">
          <div class="dash-card-head"><h2 style="margin-bottom:0">Top categories${filterTag ? `<span style="font-size:12px;color:var(--text-muted);font-weight:500">${filterTag}</span>` : ''}</h2></div>
          ${(() => {
            const ranked = donutSegments.filter(s => !/\bOthers?$/.test(s.name)).slice(0, 4);
            if (ranked.length === 0) return '<p style="color:var(--text-muted);font-size:13px">No expense data this month.</p>';
            const maxT = Math.max(...ranked.map(s => s.total), 1);
            const cols = ['#5e8bff', '#57cf8e', '#ffb15e', '#ff8c6b'];
            // Household view: each bar is split by who spent it.
            const cbp = split && Array.isArray(catByPerson) ? catByPerson : [];
            const usedIds = [];
            const html = ranked.map((s, i) => {
              const w = Math.max(4, s.total / maxT * 100).toFixed(0);
              const parts = cbp.filter(r => r.category === s.name).map(r => ({ person_id: r.person_id, value: Number(r.total) || 0 }));
              parts.forEach(pp => pp.value > 0 && usedIds.push(pp.person_id));
              const fill = (parts.length && personSegFill(parts, w, 'cat-bar-fill'))
                || `<div class="cat-bar-fill" style="width:${w}%;background:${cols[i]}"></div>`;
              return `
              <div class="cat-bar-row" data-bar-cat="${escHtml(s.name)}">
                <div class="cat-bar-head"><span>${escHtml(s.name)}</span><span class="cat-bar-amt">${fmtCur(s.total).replace('.00', '')}</span></div>
                <div class="cat-bar-track">${fill}</div>
              </div>`;
            }).join('');
            return html + (usedIds.length ? personDotLegend(sortIds(usedIds)) : '');
          })()}
        </div>
      </div>

      <!-- 2-column layout -->
      <div class="dash-layout">

        <!-- ── MAIN COLUMN ── -->
        <div class="dash-main-col">

          ${priceAlertCard}

          <div class="dash-section"><span class="dash-section-label">This month</span><span class="dash-section-rule"></span></div>

          ${householdCard}

          <!-- Spending pace chart -->
          <div class="card dash-spend-card">
            <div class="dash-spend-hdr">
              <div>
                <div class="dash-spend-label">Spending pace${filterTag}</div>
                <div class="dash-spend-amount">${fmtCur(Math.abs(summary.expenses))}</div>
                <div class="dash-spend-sub">
                  <span style="color:var(--accent)">•</span> ${monthName}
                  ${prevPaceLine ? `<span class="dash-vs-label">— vs ${lastMonthLabel}</span>` : ''}
                </div>
              </div>
              <div class="dash-spend-right-stats">
                <div class="dash-mini-stat">
                  <div class="dash-mini-stat-l">Subscriptions</div>
                  <div class="dash-mini-stat-v">${fmtCur(subTotal)}<span style="font-size:10px;color:var(--text-muted)">/mo</span></div>
                </div>
              </div>
            </div>
            <div class="dash-spend-chart-wrap">
              <canvas id="dash-cumulative-chart"></canvas>
            </div>
          </div>

          ${insightsCard}

          <div class="dash-section"><span class="dash-section-label">Activity</span><span class="dash-section-rule"></span></div>

          <!-- Latest Tx + Upcoming Bills -->
          <div class="dash-duo-grid">
            <div class="card">
              <div class="dash-card-head">
                <h2 style="margin-bottom:0">Latest Transactions</h2>
                <a href="#/transactions" class="dash-see-more">See all →</a>
              </div>
              ${recentList}
            </div>
            <div class="card">
              <div class="dash-card-head">
                <h2 style="margin-bottom:0">Upcoming Bills</h2>
                ${overdueReminders.length > 0
                  ? `<span class="badge badge-red">⚠ ${overdueReminders.length} overdue</span>`
                  : '<span style="font-size:12px;color:var(--success);font-weight:600">✓ All clear</span>'}
              </div>
              ${billsListHtml}
              ${reminders.length > 5 ? `<div style="margin-top:10px"><a href="#/reminders" class="dash-see-more">View all ${reminders.length} →</a></div>` : ''}
            </div>
          </div>

          <!-- Cash Flow (pill bars) -->
          <div class="card dash-flow-card">
            <div class="dash-card-head">
              <h2 style="margin-bottom:0">Cash Flow${filterTag ? `<span style="font-size:12px;color:var(--text-muted);font-weight:500">${filterTag}</span>` : ''}</h2>
              <span class="dash-flow-range">${flowRangeLabel}</span>
            </div>
            ${trendRows.length === 0
              ? '<p style="color:var(--text-muted);font-size:13px">No trend data yet.</p>'
              : `<div class="flow-chart"><canvas id="dash-cash-flow"></canvas></div>
                 <div class="flow-stats">
                   <div class="flow-stat"><span class="flow-stat-label">Total Income</span><span class="flow-stat-val">${fmtCur(totalIncome).replace('.00','')}</span></div>
                   <div class="flow-stat"><span class="flow-stat-label">Total Expenses</span><span class="flow-stat-val">${fmtCur(totalExpenses).replace('.00','')}</span></div>
                   <div class="flow-stat"><span class="flow-stat-label">Net Cash Flow</span><span class="flow-stat-val ${netCashFlow >= 0 ? 'flow-stat-pos' : 'flow-stat-neg'}">${fmtCur(netCashFlow).replace('.00','')}</span></div>
                   <div class="flow-stat"><span class="flow-stat-label">Cash Flow / Mo</span><span class="flow-stat-val">${fmtCur(cashPerMonth).replace('.00','')}</span></div>
                 </div>
                 ${flowIncomeSets ? `
                 <div style="font-size:11px;color:var(--text-muted);margin-top:6px;text-align:center">Bars are split by person — above the line is income, below is spending</div>
                 <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:16px;margin-top:14px">
                   <div><div style="${hhLabelStyle};margin-bottom:8px">Income by person · ${escHtml(flowRangeLabel)}</div>${splitBarHtml(ytdIncomeParts)}</div>
                   <div><div style="${hhLabelStyle};margin-bottom:8px">Spending by person · ${escHtml(flowRangeLabel)}</div>${splitBarHtml(ytdExpenseParts)}</div>
                 </div>` : ''}`
            }
          </div>

          <!-- Where Money Flows (Sankey) -->
          <div class="card sankey-card" style="margin-bottom:16px">
            <div class="dash-card-head">
              <h2 style="margin-bottom:0">Where Money Flows</h2>
              <span class="sankey-range">${sankeyRangeLabel}</span>
            </div>
            <div class="sankey-wrap">${sankeyMobileHtml}</div>
          </div>

          <div class="dash-section"><span class="dash-section-label">Planning</span><span class="dash-section-rule"></span></div>

          <!-- Budget -->
          ${budgetSection}

        </div>

        <!-- ── RIGHT PANEL ── -->
        <div class="dash-right-panel">

          <!-- Category Breakdown -->
          <div class="card" style="margin-bottom:16px">
            <div class="dash-card-head">
              <h2 style="margin-bottom:0">Category Breakdown${filterTag ? `<span style="font-size:12px;color:var(--text-muted);font-weight:500">${filterTag}</span>` : ''}</h2>
            </div>
            ${catDonutBlockStack}
          </div>

          <!-- Income + Savings Rate -->
          <div class="card" style="margin-bottom:16px">
            <h2>Income This Month${filterTag ? `<span style="font-size:12px;color:var(--text-muted);font-weight:500">${filterTag}</span>` : ''}</h2>
            <div class="dash-income-big">${fmtCur(summary.income)}</div>
            ${split && hhIncome > 0 ? `<div style="margin-top:10px">${splitBarHtml(incomeParts)}</div>` : ''}
            ${viewShare && hhIncome > 0 ? `<div style="font-size:12px;color:var(--text-muted);margin-top:4px">${viewShare.inc}% of the household's ${fmtCur(hhIncome)}</div>` : ''}
            ${savingsBarInner}
          </div>

          <!-- Savings Goals -->
          ${savingsCard}

          <!-- Largest Expenses -->
          <div class="card">
            <div class="dash-card-head">
              <h2 style="margin-bottom:0">Largest Expenses</h2>
              <a href="#/transactions" class="dash-see-more">All →</a>
            </div>
            <div class="largest-list">${largestHtml}</div>
          </div>

        </div>

      </div>
    </div>
    `;

    // "Whose money" chips (filter bar + the Household card's net chips)
    bindPersonFilter();

    // Make dashboard budget rows clickable → filtered transactions
    document.querySelectorAll('.bdg-row[data-bdg-cat]').forEach(row => {
      row.addEventListener('click', () => {
        const cat = row.dataset.bdgCat;
        showFilteredTransactions({
          category: cat, month: currentMonth,
          title: cat, subtitle: `Transactions in ${monthName}`
        });
      });
    });

    // Top-categories progress bars → drill into that category's transactions
    document.querySelectorAll('.cat-bar-row[data-bar-cat]').forEach(row => {
      row.style.cursor = 'pointer';
      row.addEventListener('click', () => {
        const cat = row.dataset.barCat;
        showFilteredTransactions({
          category: cat, month: currentMonth,
          title: cat, subtitle: `Transactions in ${monthName}`
        });
      });
    });

    // Make dashboard Recent rows with receipts clickable → view receipt
    document.querySelectorAll('.dash-recent-row[data-receipt]').forEach(row => {
      row.addEventListener('click', () => {
        if (typeof viewReceipt === 'function') viewReceipt(row.dataset.receipt);
      });
    });

    // Smart Insight rows: drill into transactions for the relevant slice
    document.querySelectorAll('.insight-row[data-insight-cat]').forEach(row => {
      row.addEventListener('click', () => {
        const cat = row.dataset.insightCat;
        showFilteredTransactions({
          category: cat, month: currentMonth,
          title: cat, subtitle: `Transactions in ${monthName}`
        });
      });
    });
    document.querySelectorAll('.insight-row[data-insight-payee]').forEach(row => {
      row.addEventListener('click', () => {
        const p = row.dataset.insightPayee;
        showFilteredTransactions({
          payee: p, month: currentMonth,
          title: p, subtitle: `Transactions in ${monthName}`
        });
      });
    });

    // Expense Categories donut
    const donutCanvas = document.getElementById('dash-category-donut');
    if (donutCanvas && typeof Chart !== 'undefined' && donutSegments.length > 0) {
      if (this._donutChart) this._donutChart.destroy();
      this._donutChart = new Chart(donutCanvas, {
        type: 'doughnut',
        data: {
          labels: donutSegments.map(s => s.name),
          datasets: [{
            data: donutSegments.map(s => s.total),
            backgroundColor: donutSegments.map(s => s.color),
            borderColor: 'rgba(0,0,0,0)',
            borderWidth: 0,
            borderRadius: 4,
            hoverOffset: 6,
            spacing: 2
          }]
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          cutout: '72%',
          layout: { padding: 4 },
          onClick: (evt, els) => {
            if (!els.length) return;
            const seg = donutSegments[els[0].index];
            // Skip the aggregated "N Others" segment (no single category to drill into)
            if (/\bOthers?$/.test(seg.name)) return;
            showFilteredTransactions({
              category: seg.name, month: currentMonth,
              title: seg.name, subtitle: `Transactions in ${monthName}`
            });
          },
          plugins: {
            legend: { display: false },
            tooltip: { enabled: false }
          }
        }
      });
      donutCanvas.style.cursor = 'pointer';
    }

    // Spending overview — grouped bars (spend vs income per month), Maple-style
    const overviewCanvas = document.getElementById('dash-overview-bars');
    if (overviewCanvas && typeof Chart !== 'undefined' && trendRows.length > 0) {
      if (this._overviewChart) this._overviewChart.destroy();
      this._overviewChart = new Chart(overviewCanvas, {
        type: 'bar',
        data: {
          labels: flowLabels,
          // Household view: spending (outlined) beside income stacked by person.
          datasets: overviewIncomeSets
            ? [
                { label: 'Spending', data: flowExpense, backgroundColor: 'rgba(226,107,107,0.22)', borderColor: SPEND_OUTLINE, borderWidth: 1.5, borderRadius: 5, maxBarThickness: 18, stack: 'expenses' },
                ...overviewIncomeSets.map(d => ({ ...d, label: `${d.label} income`, maxBarThickness: 18 }))
              ]
            : [
                { label: 'Spending', data: flowExpense, backgroundColor: '#5e8bff', borderRadius: 5, maxBarThickness: 18 },
                { label: 'Income',   data: flowIncome,  backgroundColor: '#57cf8e', borderRadius: 5, maxBarThickness: 18 }
              ]
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          interaction: overviewIncomeSets ? { mode: 'index', intersect: false } : undefined,
          plugins: {
            legend: { display: false },
            tooltip: {
              filter: item => !overviewIncomeSets || Number(item.raw) !== 0,
              callbacks: {
                label: ctx => ` ${ctx.dataset.label}: ${fmtCur(ctx.raw)}`,
                footer: items => overviewIncomeSets
                  ? `Income total: ${fmtCur(flowIncome[items[0]?.dataIndex] || 0)}`
                  : ''
              }
            }
          },
          scales: {
            x: { stacked: !!overviewIncomeSets, ticks: { color: '#9b938a', font: { size: 11 } }, grid: { display: false } },
            y: {
              stacked: !!overviewIncomeSets,
              ticks: { color: '#9b938a', font: { size: 10 }, callback: v => '$' + (v >= 1000 ? (v / 1000).toFixed(1) + 'k' : Math.round(v)) },
              grid: { color: 'rgba(255,255,255,0.06)', drawTicks: false }
            }
          }
        }
      });
    }

    // Cumulative spending chart (filled area + last month pace dashed line)
    const cumulCanvas = document.getElementById('dash-cumulative-chart');
    if (cumulCanvas && typeof Chart !== 'undefined' && cumulData.length > 0) {
      if (this._cumulChart) this._cumulChart.destroy();
      const dayLabels = Array.from({ length: dayOfMonth }, (_, i) => String(i + 1));
      const datasets = [
        {
          label: `${monthName} (actual)`,
          data: cumulData,
          borderColor: 'rgba(94,139,255,0.95)',
          backgroundColor: ctx => {
            const { chart } = ctx;
            const { ctx: c, chartArea } = chart;
            if (!chartArea) return 'rgba(94,139,255,0.15)';
            const g = c.createLinearGradient(0, chartArea.top, 0, chartArea.bottom);
            g.addColorStop(0, 'rgba(94,139,255,0.42)');
            g.addColorStop(1, 'rgba(94,139,255,0.00)');
            return g;
          },
          borderWidth: 2.5,
          tension: 0.4,
          fill: true,
          pointRadius: 0,
          pointHoverRadius: 5,
          pointHoverBackgroundColor: '#5e8bff'
        }
      ];
      if (prevPaceLine) {
        datasets.push({
          label: `${lastMonthLabel} (pace)`,
          data: prevPaceLine,
          borderColor: 'rgba(220,224,232,0.28)',
          backgroundColor: 'transparent',
          borderWidth: 1.5,
          borderDash: [6, 4],
          tension: 0.4,
          fill: false,
          pointRadius: 0
        });
      }
      this._cumulChart = new Chart(cumulCanvas, {
        type: 'line',
        data: { labels: dayLabels, datasets },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          interaction: { mode: 'index', intersect: false },
          plugins: {
            legend: { display: false },
            tooltip: {
              callbacks: {
                label: ctx => ` ${ctx.dataset.label}: ${fmtCur(ctx.raw)}`
              }
            }
          },
          scales: {
            x: {
              ticks: { color: '#9398a3', font: { size: 10 }, maxTicksLimit: 10 },
              grid: { display: false }
            },
            y: {
              ticks: {
                color: '#9398a3',
                font: { size: 10 },
                callback: v => '$' + (v >= 1000 ? (v / 1000).toFixed(1) + 'k' : Math.round(v))
              },
              grid: { color: 'rgba(255,255,255,0.07)', drawTicks: false }
            }
          }
        }
      });
    }

    // Cash Flow chart — pill-shaped stacked bars (income above 0, expenses below) + dashed net line
    const flowCanvas = document.getElementById('dash-cash-flow');
    if (flowCanvas && typeof Chart !== 'undefined' && trendRows.length > 0) {
      if (this._flowChart) this._flowChart.destroy();
      // Household view: income stacked by person above 0, spending by person
      // below 0 (lighter); only the outermost segment gets the pill cap.
      const outerIdx = sets => flowLabels.map((_, i) => {
        let last = -1;
        sets.forEach((d, k) => { if ((d.data[i] || 0) > 0) last = k; });
        return last;
      });
      const flowPersonSets = (flowIncomeSets && flowExpenseSets) ? (() => {
        const topI = outerIdx(flowIncomeSets), botI = outerIdx(flowExpenseSets);
        return [
          ...flowIncomeSets.map((d, k) => ({
            type: 'bar', label: `${d.label} income`, data: d.data, backgroundColor: d.backgroundColor,
            borderRadius: ctx => topI[ctx.dataIndex] === k ? { topLeft: 14, topRight: 14, bottomLeft: 0, bottomRight: 0 } : 0,
            borderSkipped: false, maxBarThickness: 26, stack: 'flow', order: 2
          })),
          ...flowExpenseSets.map((d, k) => ({
            type: 'bar', label: `${d.label} spending`, data: d.data.map(v => -v), backgroundColor: d.backgroundColor + '99',
            borderRadius: ctx => botI[ctx.dataIndex] === k ? { topLeft: 0, topRight: 0, bottomLeft: 14, bottomRight: 14 } : 0,
            borderSkipped: false, maxBarThickness: 26, stack: 'flow', order: 2
          }))
        ];
      })() : null;
      this._flowChart = new Chart(flowCanvas, {
        data: {
          labels: flowLabels,
          datasets: flowPersonSets ? [...flowPersonSets, {
              type: 'line',
              label: 'Net',
              data: flowNet,
              borderColor: 'rgba(234,242,255,0.7)',
              backgroundColor: 'rgba(234,242,255,0.05)',
              borderDash: [5, 5],
              borderWidth: 1.5,
              tension: 0.35,
              pointRadius: 4,
              pointHoverRadius: 6,
              pointBackgroundColor: '#fff',
              pointBorderColor: ctx => (ctx.raw >= 0 ? '#57cf8e' : '#ff8c6b'),
              pointBorderWidth: 2,
              order: 1
            }] : [
            {
              type: 'bar',
              label: 'Income',
              data: flowIncome,
              backgroundColor: 'rgba(52,211,153,0.9)',
              borderRadius: { topLeft: 14, topRight: 14, bottomLeft: 0, bottomRight: 0 },
              borderSkipped: false,
              maxBarThickness: 26,
              stack: 'flow',
              order: 2
            },
            {
              type: 'bar',
              label: 'Expenses',
              data: flowExpense.map(e => -e),
              backgroundColor: 'rgba(251,113,133,0.82)',
              borderRadius: { topLeft: 0, topRight: 0, bottomLeft: 14, bottomRight: 14 },
              borderSkipped: false,
              maxBarThickness: 26,
              stack: 'flow',
              order: 2
            },
            {
              type: 'line',
              label: 'Net',
              data: flowNet,
              borderColor: 'rgba(234,242,255,0.7)',
              backgroundColor: 'rgba(234,242,255,0.05)',
              borderDash: [5, 5],
              borderWidth: 1.5,
              tension: 0.35,
              pointRadius: 4,
              pointHoverRadius: 6,
              pointBackgroundColor: '#fff',
              pointBorderColor: ctx => (ctx.raw >= 0 ? '#57cf8e' : '#ff8c6b'),
              pointBorderWidth: 2,
              order: 1
            }
          ]
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          plugins: {
            legend: { display: false },
            tooltip: {
              filter: item => !flowPersonSets || Number(item.raw) !== 0,
              callbacks: {
                label: ctx => {
                  const v = Math.abs(Number(ctx.raw));
                  return ` ${ctx.dataset.label}: $${v.toLocaleString('en-US', { minimumFractionDigits: 2 })}`;
                }
              }
            }
          },
          scales: {
            x: {
              stacked: true,
              ticks: { color: '#9398a3', font: { size: 11, weight: '600' } },
              grid: { display: false }
            },
            y: {
              stacked: true,
              ticks: {
                color: '#9398a3', font: { size: 10 },
                callback: v => v === 0 ? '0' : '$' + (Math.abs(v) >= 1000 ? (Math.abs(v) / 1000).toFixed(1) + 'k' : Math.abs(v))
              },
              grid: { color: 'rgba(255,255,255,0.10)', drawTicks: false, borderDash: [3, 3] }
            }
          }
        }
      });
    }
  }
};
