// Declares peopleModule — the Household page (#/people). Every transaction,
// bill (reminder), subscription and savings contribution belongs to a person or
// to Shared (person_id null = the household). This page shows each person's
// month / year income, spending and net plus their saved paychecks, the
// household split for this month, and (admins only) adds, edits and removes
// people. Removing someone moves everything of theirs to Shared or to another
// person (DELETE /api/people/:id?into=). Mirrors the savings/budget module
// pattern (render → openModal → toast → reload). The server enforces admin-only
// writes; the role check here only hides controls.
const peopleModule = {
  PALETTE: ['#5e8bff', '#ff7eb6', '#4fd1c5', '#ffb15e', '#9b7bff', '#a3e635'],
  FREQ_LABEL: { weekly: 'Weekly', biweekly: 'Every 2 weeks', monthly: 'Monthly' },

  async init() {
    document.getElementById('view').innerHTML = `
      <div class="dash-card-head" style="margin-bottom:6px;flex-wrap:wrap;gap:12px">
        <h1 style="margin-bottom:0;flex:1">👥 Household</h1>
        <span id="people-admin-actions"></span>
      </div>
      <p style="color:var(--text-muted);font-size:13px;margin:0 0 20px">
        Every transaction, bill and subscription belongs to a person or to <b style="color:var(--text)">Shared</b> (the household as a whole).
      </p>
      <div id="people-split"></div>
      <div id="people-grid"><div class="empty-state"><p>Loading…</p></div></div>
    `;
    await this.load();
  },

  // app.js routes before /api/auth/me returns, so the role may not be on <body> yet.
  async isAdmin() {
    if (!document.body.dataset.role) {
      try { const me = await api('/api/auth/me'); document.body.dataset.role = me.role || 'viewer'; } catch (_) {}
    }
    return document.body.dataset.role === 'admin';
  },

  monthKey() {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
  },

  async load() {
    const month = this.monthKey();
    const year = month.slice(0, 4);
    const [, admin, monthRows, yearRows, pay] = await Promise.all([
      loadPeople(true),
      this.isAdmin(),
      api(`/api/people/summary?month=${month}`).catch(() => []),
      api(`/api/people/summary?year=${year}`).catch(() => []),
      api('/api/income/paychecks').catch(() => ({ paychecks: [] })),
    ]);
    // The page may have been navigated away from while loading.
    if (!document.getElementById('people-grid')) return;
    this.admin = admin;
    this.paychecks = pay?.paychecks || [];
    this.render(monthRows || [], yearRows || [], pay?.paychecks || [], month, year);
  },

  render(monthRows, yearRows, paychecks, month, year) {
    const actions = document.getElementById('people-admin-actions');
    actions.innerHTML = this.admin
      ? `<button class="btn btn-primary" onclick="peopleModule.openAddModal()">+ Add person</button>`
      : `<span class="badge badge-gray" title="Only an admin can add, edit or remove people">Read-only</span>`;

    const monthName = new Date(`${month}-01T00:00:00`).toLocaleString('en-US', { month: 'long', year: 'numeric' });
    document.getElementById('people-split').innerHTML = this.splitHtml(monthRows, monthName);

    const byId = (rows, id) => rows.find(r => (r.person_id ?? null) === id) || { income: 0, expenses: 0, net: 0, tx_count: 0 };
    const people = peopleList();
    const cards = people.map(p => this.cardHtml(p, byId(monthRows, p.id), byId(yearRows, p.id),
      paychecks.filter(c => c.person_id === p.id), monthName, year));
    cards.push(this.cardHtml(null, byId(monthRows, null), byId(yearRows, null), [], monthName, year));
    document.getElementById('people-grid').innerHTML = `
      <div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(min(100%,320px),1fr));gap:16px">
        ${cards.join('')}
      </div>
      ${people.length <= 1 ? `<p style="color:var(--text-muted);font-size:13px;margin-top:16px">
        Just one person so far.${this.admin ? ' Add someone to split income and spending between people.' : ''}</p>` : ''}`;
  },

  // Household totals this month, split by person (income and spending).
  splitHtml(rows, monthName) {
    const income = rows.reduce((a, r) => a + (r.income || 0), 0);
    const spent  = rows.reduce((a, r) => a + (r.expenses || 0), 0);
    const net = income - spent;
    const block = (label, total, key, emptyMsg) => `
      <div style="min-width:0">
        <div style="display:flex;justify-content:space-between;align-items:baseline;gap:8px;margin-bottom:8px">
          <span class="kpi-label">${label}</span>
          <span style="font-weight:700;font-variant-numeric:tabular-nums">${fmtCur(total)}</span>
        </div>
        ${splitBarHtml(rows.map(r => ({ person_id: r.person_id ?? null, value: r[key] || 0 }))) ||
          `<div style="font-size:12px;color:var(--text-muted)">${emptyMsg}</div>`}
      </div>`;
    return `
      <div class="card" style="padding:18px 20px;margin-bottom:20px">
        <div class="dash-card-head" style="margin-bottom:14px;flex-wrap:wrap;gap:8px">
          <h3 style="margin:0;flex:1">${escHtml(monthName)} · who brought in and spent what</h3>
          <span style="font-size:13px;color:var(--text-muted)">Net <b style="color:${net >= 0 ? 'var(--success)' : 'var(--danger)'};font-variant-numeric:tabular-nums">${fmtCur(net)}</b></span>
        </div>
        <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,260px),1fr));gap:18px 28px">
          ${block('Household income', income, 'income', 'No income logged this month yet.')}
          ${block('Household spending', spent, 'expenses', 'No spending logged this month yet.')}
        </div>
      </div>`;
  },

  statRow(label, s) {
    const net = (s.income || 0) - (s.expenses || 0);
    const cell = (v, color) => `<td style="text-align:right;padding:4px 0 4px 10px;font-variant-numeric:tabular-nums;${color ? `color:${color};` : ''}white-space:nowrap">${fmtCur(v)}</td>`;
    return `<tr>
      <td style="padding:4px 0;color:var(--text-muted);white-space:nowrap">${label}</td>
      ${cell(s.income || 0, 'var(--success)')}
      ${cell(s.expenses || 0)}
      ${cell(net, net >= 0 ? 'var(--success)' : 'var(--danger)')}
    </tr>`;
  },

  // One person's card (p === null → the Shared card).
  cardHtml(p, mon, yr, paychecks, monthName, year) {
    const shared = p === null;
    const color = shared ? safeColor(SHARED_PERSON.color) : safeColor(p.color);
    const name = shared ? 'Shared' : p.name;
    const login = shared
      ? '<span style="color:var(--text-muted)">The household as a whole — joint bills, groceries, rent</span>'
      : p.user_id
        ? `<span style="color:var(--text-muted)">🔑 Login: <span style="color:var(--text)">${escHtml(p.user_display_name || p.username || 'linked')}</span>${p.username && p.user_display_name && p.user_display_name !== p.username ? ` <span style="opacity:.75">(${escHtml(p.username)})</span>` : ''}</span>`
        : '<span style="color:var(--text-muted)">No login linked</span>';

    const payList = paychecks.length ? `
      <div style="margin-top:14px;border-top:1px solid var(--border);padding-top:12px">
        <div class="kpi-label" style="margin-bottom:6px">Saved paychecks</div>
        ${paychecks.map(c => `
          <div style="display:flex;justify-content:space-between;gap:10px;font-size:13px;padding:4px 0">
            <span style="min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">
              ${escHtml(c.payee)} <span style="color:var(--text-muted)">· ${escHtml(this.FREQ_LABEL[c.frequency] || c.frequency || '')}</span>
            </span>
            <span style="text-align:right;flex-shrink:0">
              <b style="font-variant-numeric:tabular-nums">${fmtCur(c.amount)}</b>
              <span style="display:block;font-size:11px;color:var(--text-muted)">${c.next_date ? `next ${fmtDate(c.next_date)}` : 'no payday logged yet'}</span>
            </span>
          </div>`).join('')}
      </div>` : (shared ? '' : `
      <div style="margin-top:14px;border-top:1px solid var(--border);padding-top:12px;font-size:12px;color:var(--text-muted)">No saved paychecks.</div>`);

    const filterVal = shared ? 'shared' : String(p.id);
    const adminBtns = (!shared && this.admin) ? `
      <button class="btn btn-ghost btn-sm" onclick="peopleModule.openEditModal(${p.id})">Edit</button>
      <button class="btn btn-danger btn-sm" onclick="peopleModule.openRemoveModal(${p.id})" title="Remove ${escHtml(name)}">Remove</button>` : '';

    return `
      <div class="card" style="padding:18px 20px;display:flex;flex-direction:column;border-top:3px solid ${color}">
        <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">
          <span class="person-dot" style="--pc:${color};width:12px;height:12px"></span>
          <h3 style="margin:0;font-size:17px;color:var(--text);min-width:0;overflow-wrap:anywhere">${escHtml(name)}</h3>
          ${!shared && p.is_me ? '<span class="badge badge-blue">me</span>' : ''}
        </div>
        <div style="font-size:12px;margin-top:6px">${login}</div>

        <table style="width:100%;min-width:0;border-collapse:collapse;font-size:13px;margin-top:14px">
          <thead><tr style="font-size:11px;color:var(--text-muted)">
            <th style="text-align:left;font-weight:500;padding:0 0 4px"></th>
            <th style="text-align:right;font-weight:500;padding:0 0 4px 10px">Income</th>
            <th style="text-align:right;font-weight:500;padding:0 0 4px 10px">Spent</th>
            <th style="text-align:right;font-weight:500;padding:0 0 4px 10px">Net</th>
          </tr></thead>
          <tbody>
            ${this.statRow(escHtml(monthName.split(' ')[0]), mon)}
            ${this.statRow(escHtml(String(year)), yr)}
          </tbody>
        </table>
        <div style="font-size:11px;color:var(--text-muted);margin-top:4px">${mon.tx_count || 0} transaction${mon.tx_count === 1 ? '' : 's'} this month · ${yr.tx_count || 0} this year</div>

        ${payList}

        <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:auto;padding-top:16px">
          <button class="btn btn-primary btn-sm" onclick="peopleModule.viewMoney('${filterVal}')">View ${shared ? 'shared' : 'their'} money →</button>
          ${adminBtns}
        </div>
      </div>`;
  },

  viewMoney(v) {
    setPersonFilter(String(v));
    location.hash = '#/dashboard';
  },

  // ── Admin modals ──────────────────────────────────────────────────────────

  swatchesHtml(selected) {
    const sel = String(selected || '').toLowerCase();
    return `<div id="person-swatches" role="radiogroup" aria-label="Colour" style="display:flex;gap:10px;flex-wrap:wrap">
      ${this.PALETTE.map(c => `
        <button type="button" data-color="${c}" role="radio" aria-checked="${c === sel}" aria-label="Colour ${c}"
          style="width:34px;height:34px;border-radius:50%;background:${c};cursor:pointer;padding:0;
                 border:3px solid ${c === sel ? 'var(--text)' : 'transparent'};box-shadow:0 0 0 1px var(--border-strong)"></button>`).join('')}
    </div>`;
  },

  bindSwatches() {
    const btns = document.querySelectorAll('#person-swatches [data-color]');
    btns.forEach(b => b.onclick = () => {
      btns.forEach(x => { x.style.borderColor = 'transparent'; x.setAttribute('aria-checked', 'false'); });
      b.style.borderColor = 'var(--text)';
      b.setAttribute('aria-checked', 'true');
    });
  },

  readSwatch() {
    return document.querySelector('#person-swatches [aria-checked="true"]')?.dataset.color || null;
  },

  // <select> of logins: "No login" + those not linked to anyone else.
  loginSelectHtml(logins, personId, currentUserId) {
    const free = logins.filter(l => l.person_id == null || l.person_id === personId);
    const label = l => `${l.display_name && l.display_name !== l.username ? `${l.display_name} (${l.username})` : l.username} · ${l.role}`;
    return `<select id="person-login">
      <option value="">No login linked</option>
      ${free.map(l => `<option value="${l.id}" ${l.id === currentUserId ? 'selected' : ''}>${escHtml(label(l))}</option>`).join('')}
    </select>
    <p style="font-size:11px;color:var(--text-muted);margin-top:6px">
      ${free.length ? 'Linking a login makes their new entries default to them.' : 'Every login is already linked to someone.'}
    </p>`;
  },

  formHtml(title, p, logins, submitLabel) {
    return `
      <h2>${title}</h2>
      <form id="person-form" style="margin-top:16px">
        <div class="form-group" style="margin-bottom:14px">
          <label>Name *</label>
          <input type="text" id="person-name" maxlength="40" placeholder="e.g. Sam" value="${escHtml(p?.name || '')}" required autofocus>
        </div>
        <div class="form-group" style="margin-bottom:14px">
          <label>Colour</label>
          ${this.swatchesHtml(p?.color || this.PALETTE.find(c => !peopleList().some(x => String(x.color).toLowerCase() === c)) || this.PALETTE[0])}
        </div>
        <div class="form-group" style="margin-bottom:20px">
          <label>Login</label>
          ${this.loginSelectHtml(logins, p?.id ?? null, p?.user_id ?? null)}
        </div>
        <div style="display:flex;gap:10px;justify-content:flex-end">
          <button type="button" class="btn btn-ghost" onclick="closeModal()">Cancel</button>
          <button type="submit" class="btn btn-primary">${submitLabel}</button>
        </div>
      </form>`;
  },

  readForm() {
    const login = document.getElementById('person-login')?.value || '';
    return {
      name: document.getElementById('person-name').value.trim(),
      color: this.readSwatch(),
      user_id: login ? Number(login) : null,
    };
  },

  async openAddModal() {
    const logins = await api('/api/people/logins').catch(() => []);
    openModal(this.formHtml('Add person', null, logins, 'Add person'));
    this.bindSwatches();
    document.getElementById('person-form').onsubmit = async e => {
      e.preventDefault();
      const body = this.readForm();
      if (!body.name) { toast('Name is required', 'error'); return; }
      try {
        await api('/api/people', { method: 'POST', body });
        closeModal();
        toast(`${body.name} added to the household`);
        await this.reload();
      } catch (err) { toast(err.message, 'error'); }
    };
  },

  async openEditModal(id) {
    const p = peopleList().find(x => x.id === id);
    if (!p) { toast('That person no longer exists', 'error'); await this.reload(); return; }
    const logins = await api('/api/people/logins').catch(() => []);
    openModal(this.formHtml(`Edit ${escHtml(p.name)}`, p, logins, 'Save changes'));
    this.bindSwatches();
    document.getElementById('person-form').onsubmit = async e => {
      e.preventDefault();
      const body = this.readForm();
      if (!body.name) { toast('Name is required', 'error'); return; }
      try {
        await api(`/api/people/${id}`, { method: 'PUT', body });
        closeModal();
        toast('Saved');
        await this.reload();
      } catch (err) { toast(err.message, 'error'); }
    };
  },

  openRemoveModal(id) {
    const p = peopleList().find(x => x.id === id);
    if (!p) { toast('That person no longer exists', 'error'); this.reload(); return; }
    const others = peopleList().filter(x => x.id !== id);
    const payCount = (this.paychecks || []).filter(c => c.person_id === id).length;
    const payNote = into => !payCount ? ''
      : into ? `Their saved paycheck${payCount > 1 ? 's move' : ' moves'} to ${personName(into)} too.`
      : `Moving to Shared drops their ${payCount} saved paycheck${payCount > 1 ? 's' : ''} (a paycheck needs an earner).`;
    openModal(`
      <h2 style="margin-bottom:2px">Remove ${escHtml(p.name)}?</h2>
      <p style="color:var(--text-muted);font-size:13px;margin-bottom:16px">
        Nothing is deleted — their history is handed to someone else.${p.user_id ? ` They sign in with their own login, so they can only be merged into another person (who takes over the login if they don't have one) — use this to fix a duplicate.` : ''}
      </p>
      <form id="remove-person-form">
        <div class="form-group" style="margin-bottom:8px">
          <label for="remove-into">Move their transactions, bills, subscriptions and savings to:</label>
          <select id="remove-into">
            ${p.user_id ? '' : '<option value="">Shared (household)</option>'}
            ${others.map(o => `<option value="${o.id}">${escHtml(o.name)}${o.is_me ? ' (me)' : ''}${o.user_id ? '' : ' (no login)'}</option>`).join('')}
          </select>
        </div>
        <p id="remove-paycheck-note" style="font-size:12px;color:var(--warning);margin:0 0 20px;min-height:1px">${escHtml(payNote(''))}</p>
        <div style="display:flex;gap:10px;justify-content:flex-end">
          <button type="button" class="btn btn-ghost" onclick="closeModal()">Cancel</button>
          <button type="submit" class="btn btn-danger">Remove ${escHtml(p.name)}</button>
        </div>
      </form>
    `);
    const sel = document.getElementById('remove-into');
    const note = document.getElementById('remove-paycheck-note');
    note.textContent = payNote(sel.value);
    note.style.color = sel.value ? 'var(--text-muted)' : 'var(--warning)';
    sel.onchange = () => {
      note.textContent = payNote(sel.value);
      note.style.color = sel.value ? 'var(--text-muted)' : 'var(--warning)';
    };
    document.getElementById('remove-person-form').onsubmit = async e => {
      e.preventDefault();
      const into = sel.value;
      const target = into ? personName(into) : 'Shared';
      try {
        await api(`/api/people/${id}${into ? `?into=${encodeURIComponent(into)}` : ''}`, { method: 'DELETE' });
        closeModal();
        if (getPersonFilter() === String(id)) setPersonFilter('all');
        toast(`${p.name} removed — everything moved to ${target}`);
        await this.reload();
      } catch (err) { toast(err.message, 'error'); }
    };
  },

  // load() re-fetches people with loadPeople(true), so the cache, the global
  // filter chips and every other page see the change.
  async reload() { await this.load(); },
};
