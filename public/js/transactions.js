const transactionsModule = {
  page: 0,
  pageSize: 50,
  filters: {},
  total: 0,

  async init() {
    this.page = 0;
    this.filters = {};
    await loadPeople();
    await this.render();
  },

  async render() {
    // Generate last 24 months for period dropdown
    const monthOptions = ['<option value="">All time</option>'];
    const d = new Date();
    for (let i = 0; i < 24; i++) {
      const val   = d.toISOString().slice(0, 7);
      const label = d.toLocaleString('default', { month: 'long', year: 'numeric' });
      monthOptions.push(`<option value="${val}" ${i === 0 ? 'selected' : ''}>${label}</option>`);
      d.setMonth(d.getMonth() - 1);
    }

    document.getElementById('view').innerHTML = `
      <div class="tx-page-head" style="display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:16px">
        <h1 style="margin:0">Transactions</h1>
        <div style="display:flex;gap:8px;flex-wrap:wrap;justify-content:flex-end">
          <button class="btn btn-ghost btn-sm" id="income-btn" onclick="transactionsModule.openIncomeModal()"
            title="Log your regular paycheck — pre-filled from your saved default">
            💰 Add income
          </button>
          <button class="btn btn-ghost btn-sm" onclick="transactionsModule.scanReceiptAI()"
            title="Photograph a receipt — the AI extracts it and adds a transaction for you to review">
            📸 Scan &amp; auto-add
          </button>
        </div>
      </div>
      <div id="tx-person-filter">${personFilterBar()}</div>
      <input type="file" id="ingest-file" accept="image/*" capture="environment" style="display:none">

      <div class="card tx-search-card">
        <!-- Search + filter icon row -->
        <div class="tx-searchbar-row">
          <div class="tx-search-wrap">
            <svg class="tx-search-icon" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="2">
              <circle cx="8.5" cy="8.5" r="5.5"/><path d="M15 15l-3-3"/>
            </svg>
            <input type="text" id="filter-search" class="tx-search-input"
              placeholder="Search payee or notes…" autocomplete="off" autocorrect="off">
            <button id="filter-clear-x" class="tx-clear-x" style="display:none"
              onclick="transactionsModule.clearFilters()" title="Clear">✕</button>
          </div>
          <button id="filter-toggle-btn" class="tx-filter-toggle" onclick="transactionsModule.toggleFilterPanel()" title="Filter by period">
            <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="2">
              <path d="M3 5h14M6 10h8M9 15h2"/>
            </svg>
            <span class="tx-filter-dot" id="filter-dot" style="display:none"></span>
          </button>
        </div>

        <!-- Collapsible filter panel -->
        <div class="tx-filter-panel" id="filter-panel" style="display:none">
          <div class="tx-filter-panel-inner">
            <div>
              <label class="tx-filter-label">Period</label>
              <select id="filter-month" class="tx-filter-select-panel">
                ${monthOptions.join('')}
              </select>
            </div>
            <button class="btn btn-ghost btn-sm" onclick="transactionsModule.clearFilters()">Clear filters</button>
          </div>
        </div>
      </div>

      <div class="card" style="margin-top:12px;padding:8px">
        <div id="tx-body" class="list-grid">
          <div style="text-align:center;padding:32px;color:var(--text-muted)">Loading…</div>
        </div>
        <div class="pagination" id="tx-pagination" style="padding:12px 8px 4px"></div>
      </div>
    `;

    document.getElementById('filter-month').addEventListener('change', () => this.applyFilters());

    let searchTimer;
    document.getElementById('filter-search').addEventListener('input', e => {
      document.getElementById('filter-clear-x').style.display = e.target.value ? 'flex' : 'none';
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => this.applyFilters(), 300);
    });

    this.bindPersonChips();
    this.markPayday();
    await this.applyFilters();
  },

  // "Whose money" chips: picking one re-renders just the chips + the list.
  bindPersonChips() {
    bindPersonFilter(async () => {
      const box = document.getElementById('tx-person-filter');
      if (box) box.innerHTML = personFilterBar();
      this.bindPersonChips();
      this.page = 0;
      await this.loadRows();
    });
  },

  // Light up the income button when anyone's payday (from their saved paycheck)
  // arrives; the button then opens the form on that paycheck.
  markPayday() {
    api('/api/income/paychecks').then(info => {
      const btn = document.getElementById('income-btn');
      if (!btn) return;
      const today = new Date().toISOString().slice(0, 10);
      const due = duePaychecks(info?.paychecks, today);
      btn.classList.toggle('btn-success', due.length > 0);
      btn.classList.toggle('btn-ghost', due.length === 0);
      btn.textContent = due.length > 1 ? `💰 ${due.length} paydays due`
        : due.length ? `💰 Payday — log ${due[0].earner} ${fmtCur(due[0].amount)}`
        : '💰 Add income';
      btn.onclick = () => this.openIncomeModal(due[0]?.id);
    }).catch(() => {});
  },

  toggleFilterPanel() {
    const panel = document.getElementById('filter-panel');
    const btn   = document.getElementById('filter-toggle-btn');
    const open  = panel.style.display === 'none';
    panel.style.display = open ? 'block' : 'none';
    btn.classList.toggle('tx-filter-toggle--active', open);
  },

  async applyFilters() {
    this.page = 0;
    const month  = document.getElementById('filter-month')?.value || '';
    const search = document.getElementById('filter-search')?.value.trim() || '';
    this.filters = {};
    if (month)  this.filters.month  = month;
    if (search) this.filters.search = search;

    // Show dot on filter icon when period is not default (current month)
    const dot = document.getElementById('filter-dot');
    if (dot) dot.style.display = (month && month !== new Date().toISOString().slice(0, 7)) ? 'block' : 'none';

    await this.loadRows();
  },

  async clearFilters() {
    this.page = 0;
    this.filters = {};
    const today = new Date().toISOString().slice(0, 7);
    const fm = document.getElementById('filter-month');
    const fs = document.getElementById('filter-search');
    const cx = document.getElementById('filter-clear-x');
    const dot = document.getElementById('filter-dot');
    if (fm)  fm.value = today;
    if (fs)  fs.value = '';
    if (cx)  cx.style.display = 'none';
    if (dot) dot.style.display = 'none';
    await this.loadRows();
  },

  async loadRows() {
    const params = new URLSearchParams({
      limit: this.pageSize,
      offset: this.page * this.pageSize,
      ...this.filters
    });
    const { rows, total } = await api(`/api/transactions?${params}${personQS('&')}`);
    const multi = isMultiPerson();
    this.total = total;

    const tbody = document.getElementById('tx-body');
    if (!tbody) return;
    if (rows.length === 0) {
      tbody.innerHTML = `<div class="empty-state" style="padding:32px"><div class="empty-icon">📭</div><p>No transactions found</p></div>`;
    } else {
      tbody.innerHTML = rows.map(r => {
        const isIncome  = r.amount > 0;
        const amtClass  = isIncome ? 'amount-positive' : 'amount-negative';
        const amtColor  = isIncome ? 'var(--success)' : 'var(--danger)';
        const catBadge  = r.category
          ? `<span class="badge badge-blue">${escHtml(r.category)}</span>`
          : `<span class="badge badge-gray">—</span>`;
        const reviewBadge = r.needs_review
          ? ` <span class="badge badge-yellow" title="AI-extracted from a receipt — confirm the details">Review</span>`
          : '';
        const notes = r.notes
          ? ` <span style="color:var(--text-muted)">· ${escHtml(r.notes)}</span>`
          : '';
        return `
        <div class="list-row">
          ${payeeLogoHtml(r.payee, r.amount)}
          <div class="list-row-main">
            <div class="list-row-title">${escHtml(r.payee)}${reviewBadge}</div>
            <div class="list-row-sub">${multi ? personBadge(r.person_id) + ' ' : ''}${catBadge} <span style="color:var(--text-muted)">${fmtDate(r.date)}</span>${notes}</div>
          </div>
          <div class="list-row-trail">
            <div class="list-row-amount ${amtClass}" style="color:${amtColor}">${fmt(r.amount)}</div>
            <div class="list-row-actions" style="white-space:nowrap">
              ${r.needs_review ? `<button class="btn btn-ghost btn-sm" onclick="transactionsModule.confirmReview(${r.id})" title="Confirm — looks right" style="color:var(--success)">✓</button>` : ''}
              ${r.receipt_path ? `<button class="btn btn-ghost btn-sm" onclick="viewReceipt('${escHtml(r.receipt_path)}')" title="View receipt">📎</button>` : ''}
              <button class="btn btn-ghost btn-sm" onclick="transactionsModule.openEditModal(${r.id})">Edit</button>
              <button class="btn btn-danger btn-sm" onclick="transactionsModule.deleteRow(${r.id})">Del</button>
            </div>
          </div>
        </div>`;
      }).join('');
    }

    const pag = document.getElementById('tx-pagination');
    if (pag) {
      const pages = Math.ceil(total / this.pageSize);
      pag.innerHTML = `
        <span>${total} records${getPersonFilter() !== 'all' ? ` · ${escHtml(personFilterLabel())}` : ''} · Page ${this.page + 1} of ${Math.max(1, pages)}</span>
        <button class="btn btn-ghost btn-sm" onclick="transactionsModule.prevPage()" ${this.page === 0 ? 'disabled' : ''}>← Prev</button>
        <button class="btn btn-ghost btn-sm" onclick="transactionsModule.nextPage()" ${(this.page + 1) * this.pageSize >= total ? 'disabled' : ''}>Next →</button>
      `;
    }
  },

  async prevPage() { if (this.page > 0) { this.page--; await this.loadRows(); } },
  async nextPage() { if ((this.page + 1) * this.pageSize < this.total) { this.page++; await this.loadRows(); } },

  async openAddModal() {
    const today = new Date().toISOString().slice(0, 10);
    const [categories, payees] = await Promise.all([
      api('/api/categories').catch(() => []),
      api('/api/payees').catch(() => []),
      loadPeople()
    ]);
    openModal(`
      <h2>Add Transaction</h2>
      <form id="tx-form" style="margin-top:16px">
        <div class="form-group" style="margin-bottom:16px">
          <label>Type *</label>
          <div class="tx-type-toggle">
            <button type="button" class="toggle-opt toggle-expense active" id="type-expense" onclick="setTxType('expense')">− Expense</button>
            <button type="button" class="toggle-opt toggle-income" id="type-income" onclick="setTxType('income')">+ Income</button>
          </div>
        </div>
        <div class="form-row">
          <div class="form-group">
            <label>Date *</label>
            <input type="date" id="tx-date" value="${today}" required>
          </div>
          <div class="form-group">
            <label>Payee *</label>
            <input type="text" id="tx-payee" placeholder="e.g. Grocery Store" list="payee-list"
              autocomplete="off" required>
            ${buildPayeeDatalist(payees)}
          </div>
        </div>
        <div class="form-row">
          <div class="form-group">
            <label>Amount *</label>
            <input type="number" id="tx-amount" step="0.01" min="0.01" placeholder="42.50" required>
          </div>
          <div class="form-group">
            <label style="display:flex;justify-content:space-between;align-items:center">
              Category
              <button type="button" class="btn btn-ghost btn-sm" style="padding:2px 8px;font-size:11px" onclick="manageCategoriesModal()">Manage ✏</button>
            </label>
            ${buildCategorySelect(categories, '')}
          </div>
        </div>
        ${whoseFieldHtml(undefined)}
        <div class="form-group" style="margin-bottom:16px">
          <label>Notes</label>
          <textarea id="tx-notes" placeholder="Optional notes…"></textarea>
        </div>
        <div class="form-group" style="margin-bottom:20px">
          <label>Receipt (optional)</label>
          <input type="file" id="tx-receipt" accept="image/*,.pdf">
          <p style="font-size:11px;color:var(--text-muted);margin-top:6px">JPG, PNG, WebP or PDF · max 10 MB</p>
        </div>
        <div style="display:flex;gap:10px;justify-content:flex-end">
          <button type="button" class="btn btn-ghost" onclick="closeModal()">Cancel</button>
          <button type="submit" class="btn btn-primary">Add Transaction</button>
        </div>
      </form>
    `);
    document.getElementById('tx-form').onsubmit = e => { e.preventDefault(); this.submitAdd(); };

    // "Whose" only counts once someone picks it (or a paycheck sets it); left
    // alone, the server decides — a matching "Assign to person" rule, else me.
    document.getElementById('tx-person')?.addEventListener('change', e => { e.target.dataset.touched = '1'; });

    // Picking "+ Income" fills a saved paycheck (whoever's payday is due, else
    // your own, else the first) into any field still empty.
    document.getElementById('type-income')?.addEventListener('click', async () => {
      const info = await api('/api/income/paychecks').catch(() => null);
      // Someone else already picked in "Whose" → their paycheck first.
      const chosen = readPersonSelect('tx-person');
      const theirs = chosen != null && chosen !== myPersonId()
        && (info?.paychecks || []).find(p => p.person_id === chosen);
      const def = theirs || pickPaycheck(info?.paychecks, myPersonId(), new Date().toISOString().slice(0, 10))
        || info?.suggestion;
      if (!def) return;
      // Whose income: the paycheck's person (a suggestion may be Shared/null).
      setPersonSelect('tx-person', def.person_id);
      const payeeEl  = document.getElementById('tx-payee');
      const amountEl = document.getElementById('tx-amount');
      const sel      = document.getElementById('tx-category');
      if (payeeEl && !payeeEl.value) payeeEl.value = def.payee;
      if (amountEl && !amountEl.value) amountEl.value = Number(def.amount).toFixed(2);
      if (sel && !sel.value && def.category) {
        const match = Array.from(sel.options).find(o => o.value.toLowerCase() === def.category.toLowerCase());
        if (match) sel.value = match.value;
      }
    });

    // Receipt OCR: when an image is attached, try to pre-fill payee + amount
    document.getElementById('tx-receipt')?.addEventListener('change', async e => {
      const file = e.target.files[0];
      if (!file || !file.type.startsWith('image/')) return; // skip PDFs
      const payeeEl = document.getElementById('tx-payee');
      const amountEl = document.getElementById('tx-amount');
      // Don't overwrite anything the user already typed
      if (payeeEl?.value && amountEl?.value) return;
      toast('Reading receipt…');
      try {
        const fd = new FormData();
        fd.append('receipt', file);
        const r = await fetch('/api/receipts/ocr', { method: 'POST', body: fd });
        if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || 'OCR failed');
        const { payee, amount } = await r.json();
        let filled = [];
        if (payee && payeeEl && !payeeEl.value) { payeeEl.value = payee; filled.push('payee'); }
        if (amount && amountEl && !amountEl.value) { amountEl.value = amount.toFixed(2); filled.push('amount'); }
        toast(filled.length ? `Scanned: ${filled.join(' + ')} — review before saving` : 'Receipt scanned (nothing matched)');
      } catch (err) {
        toast('Receipt scan failed: ' + err.message, 'error');
      }
    });

    // Smart category suggester: auto-fill on payee blur if category not yet picked
    document.getElementById('tx-payee')?.addEventListener('blur', async e => {
      const payee = e.target.value.trim();
      if (!payee) return;
      const sel = document.getElementById('tx-category');
      if (!sel || sel.value) return; // user already picked one
      try {
        const { category } = await api(`/api/payees/suggest-category?payee=${encodeURIComponent(payee)}`);
        if (!category) return;
        // Match against existing options (case-insensitive)
        const match = Array.from(sel.options).find(o => o.value.toLowerCase() === category.toLowerCase());
        if (match && !sel.value) {
          sel.value = match.value;
          // Tiny visual cue that we filled it for them
          sel.style.transition = 'box-shadow 0.4s';
          sel.style.boxShadow = '0 0 0 2px var(--accent)';
          setTimeout(() => { sel.style.boxShadow = ''; }, 800);
        }
      } catch (_) {}
    });
  },

  async submitAdd() {
    const isExpense = document.getElementById('type-expense').classList.contains('active');
    const rawAmount = parseFloat(document.getElementById('tx-amount').value);
    const body = {
      date: document.getElementById('tx-date').value,
      payee: document.getElementById('tx-payee').value,
      amount: isExpense ? -Math.abs(rawAmount) : Math.abs(rawAmount),
      category: getTxCategory(),
      notes: document.getElementById('tx-notes').value || null,
      ...(document.getElementById('tx-person')?.dataset.touched
        ? { person_id: readPersonSelect('tx-person') } : {})
    };
    try {
      // Include this device's push endpoint so the server can skip notifying us
      const myEndpoint = await getCurrentPushEndpoint();
      const headers = myEndpoint ? { 'X-Push-Endpoint': myEndpoint } : {};
      const newTx = await api('/api/transactions', { method: 'POST', body, headers });

      // Upload receipt if one was selected
      const receiptFile = document.getElementById('tx-receipt')?.files[0];
      if (receiptFile && newTx?.id) {
        const formData = new FormData();
        formData.append('receipt', receiptFile);
        await fetch(`/api/transactions/${newTx.id}/receipt`, { method: 'POST', body: formData });
      }

      closeModal();
      toast('Transaction added');
      if (document.getElementById('tx-body')) await this.loadRows();
      else refreshCurrentView();
    } catch (e) { toast(e.message, 'error'); }
  },

  // 💰 Add income: a short form pre-filled from a saved paycheck. Each earner in
  // the household (or each job) has one; the chips at the top switch between
  // them. "Remember as …'s paycheck" saves amount/payee/frequency and ticks
  // itself when you change them, so a raise is just: edit the amount, add.
  // Saving or adding a paycheck is admin-only (server 403s); anyone can log.
  async openIncomeModal(selectId) {
    const today = new Date().toISOString().slice(0, 10);
    const [info, categories, payees] = await Promise.all([
      api('/api/income/paychecks').catch(() => ({ paychecks: [], suggestion: null })),
      api('/api/categories').catch(() => []),
      api('/api/payees').catch(() => []),
      loadPeople()
    ]);
    const paychecks = info.paychecks || [];
    const isAdmin   = document.body.dataset.role === 'admin';
    const multi     = isMultiPerson();
    const freqs     = { weekly: 'Weekly', biweekly: 'Every 2 weeks', monthly: 'Monthly' };
    const pick      = paychecks.find(p => p.id === selectId) || pickPaycheck(paychecks, myPersonId(), today);
    this._income = { paychecks, suggestion: info.suggestion, today, categories, selected: null };

    const chips = paychecks.map(p => `
      <button type="button" class="paycheck-chip" data-id="${escHtml(p.id)}"
        onclick="transactionsModule.selectPaycheck('${escHtml(p.id)}')">
        ${isPaydayDue(p, today) ? '<span class="paycheck-due" title="Payday"></span>' : ''}
        <span class="person-dot" style="--pc:${safeColor(p.color)}"></span>
        <span class="paycheck-chip-name">${escHtml(p.earner)}</span>
        <span class="paycheck-chip-amt">${fmtCur(p.amount)}</span>
      </button>`).join('') + (isAdmin && paychecks.length ? `
      <button type="button" class="paycheck-chip paycheck-chip-new" data-id=""
        onclick="transactionsModule.selectPaycheck('')">+ Someone else</button>` : '');

    openModal(`
      <h2>Add Income</h2>
      ${chips ? `<div class="paycheck-chips" role="group" aria-label="Whose paycheck">${chips}</div>` : ''}
      <p id="inc-summary" style="font-size:12px;color:var(--text-muted);margin-top:8px"></p>
      <form id="income-form" style="margin-top:16px">
        <div class="form-row">
          <div class="form-group">
            <label>Date *</label>
            <input type="date" id="inc-date" value="${today}" required>
          </div>
          <div class="form-group">
            <label>Payee *</label>
            <input type="text" id="inc-payee" placeholder="e.g. Employer"
              list="payee-list" autocomplete="off" required>
            ${buildPayeeDatalist(payees)}
          </div>
        </div>
        <div class="form-row">
          <div class="form-group">
            <label>Amount *</label>
            <input type="number" id="inc-amount" step="0.01" min="0.01" placeholder="2000.00" required>
          </div>
          <div class="form-group">
            <label>Category</label>
            ${buildCategorySelect(categories, '')}
          </div>
        </div>
        <div class="form-group" style="margin-bottom:16px">
          <label>Notes</label>
          <textarea id="inc-notes" placeholder="Optional notes…"></textarea>
        </div>
        ${multi || isAdmin ? `
        <div class="form-row">
          ${multi ? `
          <div class="form-group">
            <label for="inc-person">${isAdmin ? 'Whose paycheck' : 'Whose income'}</label>
            ${personSelectHtml('inc-person', undefined, { includeShared: false })}
          </div>` : ''}
          ${isAdmin ? `
          <div class="form-group">
            <label>Paid</label>
            <select id="inc-frequency">
              ${Object.entries(freqs).map(([v, l]) => `<option value="${v}">${l}</option>`).join('')}
            </select>
          </div>` : ''}
        </div>` : ''}
        ${isAdmin ? `
        <div class="form-group" style="flex-direction:row;align-items:center;gap:10px;margin-bottom:20px">
          <input type="checkbox" id="inc-remember" style="width:auto;margin:0">
          <label for="inc-remember" id="inc-remember-label" style="margin:0;cursor:pointer">Remember this paycheck</label>
        </div>` : ''}
        <div style="display:flex;gap:10px;justify-content:flex-end">
          <button type="button" class="btn btn-ghost" onclick="closeModal()">Cancel</button>
          <button type="submit" class="btn btn-success">Add Income</button>
        </div>
      </form>
    `);
    document.getElementById('income-form').onsubmit = e => { e.preventDefault(); this.submitIncome(); };

    // Changing what the selected paycheck holds ticks "Remember" so a raise sticks.
    const differs = () => {
      const p = this._income.selected;
      if (!p) return false;
      return Number(document.getElementById('inc-amount').value) !== Number(p.amount) ||
        document.getElementById('inc-payee').value.trim().toLowerCase() !== String(p.payee).toLowerCase() ||
        (getTxCategory() || '') !== (p.category || '') ||
        document.getElementById('inc-frequency').value !== p.frequency ||
        this.incomePerson() !== p.person_id;
    };
    if (isAdmin) {
      ['inc-amount', 'inc-payee', 'tx-category', 'inc-frequency', 'inc-person'].forEach(id =>
        document.getElementById(id)?.addEventListener(id === 'inc-person' ? 'change' : 'input', () => {
          if (differs()) document.getElementById('inc-remember').checked = true;
          this.labelRemember();
        }));
    }
    this.selectPaycheck(pick ? pick.id : '');
  },

  // Fill the income form from one saved paycheck, or ('') start a new one.
  selectPaycheck(id) {
    const st = this._income;
    if (!st) return;
    const freqs = { weekly: 'weekly', biweekly: 'every 2 weeks', monthly: 'monthly' };
    const p = st.paychecks.find(x => x.id === id) || null;
    st.selected = p;
    document.querySelectorAll('.paycheck-chip').forEach(c => {
      const on = c.dataset.id === (p ? p.id : '');
      c.classList.toggle('active', on);
      c.setAttribute('aria-pressed', on);
    });

    // A brand-new household with no paychecks yet starts from the latest income.
    const first = !st.paychecks.length;
    const src = p || (first ? (st.suggestion || {}) : {});
    const set = (elId, v) => { const el = document.getElementById(elId); if (el) el.value = v; };
    set('inc-date', p && isPaydayDue(p, st.today) ? p.next_date : st.today);
    set('inc-payee', src.payee || '');
    set('inc-amount', src.amount ? Number(src.amount).toFixed(2) : '');
    set('inc-notes', src.notes || '');
    // Whose: the paycheck's person; a new one defaults to someone without a
    // paycheck yet (first-ever: whoever got the last income), else me.
    const unpaid = peopleList().find(x => !st.paychecks.some(pc => pc.person_id === x.id));
    setPersonSelect('inc-person', p ? p.person_id
      : first ? (src.person_id ?? myPersonId())
      : (unpaid ? unpaid.id : myPersonId()));
    set('inc-frequency', src.frequency || 'weekly');
    const sel = document.getElementById('tx-category');
    if (sel) {
      const want = src.category || st.categories.find(c => /^(income|salary|paycheck)$/i.test(c)) || '';
      const match = Array.from(sel.options).find(o => o.value.toLowerCase() === want.toLowerCase());
      sel.value = match ? match.value : '';
      if (typeof onCategoryChange === 'function') onCategoryChange();
    }
    const remember = document.getElementById('inc-remember');
    if (remember) remember.checked = !p;   // new paychecks are remembered by default
    this.labelRemember();

    const summary = document.getElementById('inc-summary');
    if (summary) {
      summary.textContent = p
        ? `${p.earner}: ${fmtCur(p.amount)} ${freqs[p.frequency] || ''} from ${p.payee}` +
          (p.last_date ? ` · last logged ${fmtDate(p.last_date)}` : '')
        : first
          ? (src.payee ? 'Pre-filled from your last income. Tick "Remember" to save it as a paycheck.'
                       : 'Fill it in once and tick "Remember". Next time it\'s one tap.')
          : 'Add another earner\'s paycheck. Fill it in once and next time it\'s one tap.';
    }
  },

  // Whose income the form logs: the person picker, else (one-person household)
  // the selected paycheck's person, else me.
  incomePerson() {
    const v = readPersonSelect('inc-person');
    if (v !== undefined) return v;
    return this._income?.selected?.person_id ?? myPersonId();
  },

  labelRemember() {
    const label = document.getElementById('inc-remember-label');
    if (!label) return;
    const pid = this.incomePerson();
    label.textContent = pid != null ? `Remember as ${personName(pid)}'s paycheck` : 'Remember this paycheck';
  },

  async submitIncome() {
    const body = {
      date: document.getElementById('inc-date').value,
      payee: document.getElementById('inc-payee').value,
      amount: Math.abs(parseFloat(document.getElementById('inc-amount').value)),
      category: getTxCategory(),
      notes: document.getElementById('inc-notes').value || null
    };
    const personId = this.incomePerson();
    if (personId !== null) body.person_id = personId;
    const remember = document.getElementById('inc-remember')?.checked;
    if (remember && personId == null) {
      toast('Pick whose paycheck this is, or untick "Remember"', 'error');
      document.getElementById('inc-person')?.focus();
      return;
    }
    try {
      const myEndpoint = await getCurrentPushEndpoint();
      const headers = myEndpoint ? { 'X-Push-Endpoint': myEndpoint } : {};
      await api('/api/transactions', { method: 'POST', body, headers });

      let msg = 'Income added';
      if (remember) {
        const { date, ...fields } = body;
        const paycheck = { ...fields, person_id: personId, frequency: document.getElementById('inc-frequency').value };
        const sel = this._income?.selected;
        try {
          await api(sel ? `/api/income/paychecks/${encodeURIComponent(sel.id)}` : '/api/income/paychecks',
                    { method: sel ? 'PUT' : 'POST', body: paycheck });
          msg = `Income added · ${personName(personId)}'s paycheck saved`;
        } catch (e) {
          msg = null;
          toast(`Income added, but the paycheck wasn't saved: ${e.message}`, 'error');
        }
      }
      closeModal();
      if (msg) toast(msg);
      if (document.getElementById('tx-body')) { this.markPayday(); await this.loadRows(); }
      else refreshCurrentView();
    } catch (e) { toast(e.message, 'error'); }
  },

  // 📸 Scan & auto-add: photograph/upload a receipt and hand it to the local-LLM
  // ingest workflow. Fire-and-forget — the server returns 202 immediately and a
  // push notification arrives once the (needs-review) transaction is created.
  scanReceiptAI() {
    const input = document.getElementById('ingest-file');
    if (!input) return;
    input.value = '';
    input.onchange = async e => {
      const file = e.target.files[0];
      if (!file) return;
      if (!file.type.startsWith('image/')) { toast('Pick an image (JPG, PNG or WebP)', 'error'); return; }
      toast('Reading receipt with AI…');
      try {
        const fd = new FormData();
        fd.append('receipt', file);
        const r = await fetch('/api/receipts/ingest', { method: 'POST', body: fd });
        if (r.status === 202) {
          toast("Scanning — you'll get a notification when it's added for review");
        } else {
          throw new Error((await r.json().catch(() => ({}))).error || 'Upload failed');
        }
      } catch (err) {
        toast('Receipt scan failed: ' + err.message, 'error');
      }
    };
    input.click();
  },

  // One-tap confirm: clear the needs_review flag on an AI-extracted transaction.
  async confirmReview(id) {
    try {
      await api(`/api/transactions/${id}/confirm`, { method: 'POST' });
      toast('Confirmed');
      await this.loadRows();
    } catch (e) { toast(e.message, 'error'); }
  },

  async openEditModal(id) {
    const [row, categories, payees] = await Promise.all([
      api(`/api/transactions/${id}`).catch(() => null),
      api('/api/categories').catch(() => []),
      api('/api/payees').catch(() => []),
      loadPeople()
    ]);
    if (!row) return;

    const isIncome = row.amount >= 0;
    openModal(`
      <h2>Edit Transaction</h2>
      <form id="tx-edit-form" style="margin-top:16px">
        <div class="form-group" style="margin-bottom:16px">
          <label>Type *</label>
          <div class="tx-type-toggle">
            <button type="button" class="toggle-opt toggle-expense${isIncome ? '' : ' active'}" id="type-expense" onclick="setTxType('expense')">− Expense</button>
            <button type="button" class="toggle-opt toggle-income${isIncome ? ' active' : ''}" id="type-income" onclick="setTxType('income')">+ Income</button>
          </div>
        </div>
        <div class="form-row">
          <div class="form-group">
            <label>Date *</label>
            <input type="date" id="tx-date" value="${row.date}" required>
          </div>
          <div class="form-group">
            <label>Payee *</label>
            <input type="text" id="tx-payee" value="${escHtml(row.payee)}" list="payee-list"
              autocomplete="off" required>
            ${buildPayeeDatalist(payees)}
          </div>
        </div>
        <div class="form-row">
          <div class="form-group">
            <label>Amount *</label>
            <input type="number" id="tx-amount" step="0.01" min="0.01" value="${Math.abs(row.amount)}" required>
          </div>
          <div class="form-group">
            <label style="display:flex;justify-content:space-between;align-items:center">
              Category
              <button type="button" class="btn btn-ghost btn-sm" style="padding:2px 8px;font-size:11px" onclick="manageCategoriesModal()">Manage ✏</button>
            </label>
            ${buildCategorySelect(categories, row.category || '')}
          </div>
        </div>
        ${whoseFieldHtml(row.person_id ?? null)}
        <div class="form-group" style="margin-bottom:16px">
          <label>Notes</label>
          <textarea id="tx-notes">${escHtml(row.notes || '')}</textarea>
        </div>
        <div class="form-group" style="margin-bottom:20px">
          <label>Receipt (optional)</label>
          <div id="receipt-section">${buildReceiptSection(id, row.receipt_path)}</div>
        </div>
        <div style="display:flex;gap:10px;justify-content:flex-end">
          <button type="button" class="btn btn-ghost" onclick="closeModal()">Cancel</button>
          <button type="submit" class="btn btn-primary">Save Changes</button>
        </div>
      </form>
    `);
    document.getElementById('tx-edit-form').onsubmit = e => { e.preventDefault(); this.submitEdit(id); };
  },

  async submitEdit(id) {
    const isExpense = document.getElementById('type-expense').classList.contains('active');
    const rawAmount = parseFloat(document.getElementById('tx-amount').value);
    const body = {
      date: document.getElementById('tx-date').value,
      payee: document.getElementById('tx-payee').value,
      amount: isExpense ? -Math.abs(rawAmount) : Math.abs(rawAmount),
      category: getTxCategory(),
      notes: document.getElementById('tx-notes').value || null,
      person_id: readPersonSelect('tx-person')
    };
    try {
      await api(`/api/transactions/${id}`, { method: 'PUT', body });
      closeModal();
      toast('Transaction updated');
      await this.loadRows();
    } catch (e) { toast(e.message, 'error'); }
  },

  async deleteRow(id) {
    if (!confirm('Delete this transaction?')) return;
    try {
      await api(`/api/transactions/${id}`, { method: 'DELETE' });
      toast('Transaction deleted');
      await this.loadRows();
    } catch (e) { toast(e.message, 'error'); }
  }
};

// Payee logo helpers
const LOGO_COLORS = ['#6366f1','#a78bfa','#22d3ee','#fbbf24','#fb7185','#60a5fa','#f472b6','#fb923c','#34d399','#c084fc'];

// Curated payee → domain map. `null` means skip the favicon lookup and use the initial badge.
const PAYEE_ALIASES = {
  'send india': 'remitly.com',
  'irs refund': null,
  'income': null,
  'paycheck': null,
  'salary': null,
  'jimmy johns': 'jimmyjohns.com',
  'jimmyjohns': 'jimmyjohns.com',
  'five guys': 'fiveguys.com',
  'fiveguys': 'fiveguys.com',
  'remitly': 'remitly.com',
  'ollies': 'ollies.us',
  "ollie's": 'ollies.us',
  'meijer': 'meijer.com',
  'costco': 'costco.com',
  'dominos': 'dominos.com',
  "domino's": 'dominos.com',
  'grand indian cuisine': null,
  'amazon': 'amazon.com',
  'walmart': 'walmart.com',
  'target': 'target.com',
  'kroger': 'kroger.com',
  'aldi': 'aldi.us',
  'trader joes': 'traderjoes.com',
  "trader joe's": 'traderjoes.com',
  'whole foods': 'wholefoodsmarket.com',
  'starbucks': 'starbucks.com',
  'mcdonalds': 'mcdonalds.com',
  "mcdonald's": 'mcdonalds.com',
  'chick fil a': 'chick-fil-a.com',
  'chickfila': 'chick-fil-a.com',
  'chipotle': 'chipotle.com',
  'taco bell': 'tacobell.com',
  'subway': 'subway.com',
  'wendys': 'wendys.com',
  "wendy's": 'wendys.com',
  'panera': 'panerabread.com',
  'shell': 'shell.us',
  'bp': 'bp.com',
  'speedway': 'speedway.com',
  'exxon': 'exxon.com',
  'chevron': 'chevron.com',
  'netflix': 'netflix.com',
  'spotify': 'spotify.com',
  'disney plus': 'disneyplus.com',
  'disney+': 'disneyplus.com',
  'hulu': 'hulu.com',
  'youtube': 'youtube.com',
  'apple': 'apple.com',
  'apple.com/bill': 'apple.com',
  'icloud': 'icloud.com',
  'google': 'google.com',
  'uber': 'uber.com',
  'uber eats': 'ubereats.com',
  'lyft': 'lyft.com',
  'doordash': 'doordash.com',
  'grubhub': 'grubhub.com',
  'instacart': 'instacart.com',
  'venmo': 'venmo.com',
  'paypal': 'paypal.com',
  'cash app': 'cash.app',
  'zelle': 'zellepay.com',
  'water bill': 'gainestownship.org'
};

function payeeColor(name) {
  let h = 0;
  for (const c of String(name)) h = (Math.imul(h, 31) + c.charCodeAt(0)) | 0;
  return LOGO_COLORS[Math.abs(h) % LOGO_COLORS.length];
}
function payeeDomain(name) {
  const lower = name.toLowerCase().trim();
  if (Object.prototype.hasOwnProperty.call(PAYEE_ALIASES, lower)) {
    return PAYEE_ALIASES[lower];
  }
  return lower.replace(/[^a-z0-9]/g, '') + '.com';
}
function payeeLogoHtml(payee, amount) {
  if (!payee) return '';
  // Income transactions get a fixed $ badge instead of a favicon lookup
  if (amount > 0) {
    return `<span class="payee-logo-wrap">
      <span class="payee-initial" style="background:var(--success);display:flex">$</span>
    </span>`;
  }
  const domain  = payeeDomain(payee);
  const initial = payee.trim()[0].toUpperCase();
  const color   = payeeColor(payee);
  const uid     = Math.random().toString(36).slice(2);

  // Aliased to null OR no domain inferable → render initial directly
  if (!domain) {
    return `<span class="payee-logo-wrap">
      <span class="payee-initial" style="background:${color};display:flex">${initial}</span>
    </span>`;
  }

  // Google's favicon service has wider merchant coverage than DDG's ip3.
  // naturalWidth check catches the generic globe placeholder Google serves for unknown domains.
  return `<span class="payee-logo-wrap">
    <img class="payee-logo"
      src="https://www.google.com/s2/favicons?domain=${domain}&sz=64"
      alt="" loading="lazy" referrerpolicy="no-referrer"
      onload="if(this.naturalWidth&lt;=16){this.onerror=null;this.src='https://icons.duckduckgo.com/ip3/${domain}.ico'}"
      onerror="this.style.display='none';var f=document.getElementById('pi-${uid}');if(f)f.style.display='flex'">
    <span class="payee-initial" id="pi-${uid}" style="background:${color}">${initial}</span>
  </span>`;
}

function setTxType(type) {
  document.getElementById('type-expense').classList.toggle('active', type === 'expense');
  document.getElementById('type-income').classList.toggle('active', type === 'income');
}

function buildPayeeDatalist(payees) {
  const opts = (payees || [])
    .filter(Boolean)
    .map(p => `<option value="${escHtml(p)}"></option>`)
    .join('');
  return `<datalist id="payee-list">${opts}</datalist>`;
}

function buildCategorySelect(categories, selected) {
  const opts = categories.map(c =>
    `<option value="${escHtml(c)}" ${c === selected ? 'selected' : ''}>${escHtml(c)}</option>`
  ).join('');
  return `
    <select id="tx-category" onchange="onCategoryChange()">
      <option value="">— No category —</option>
      ${opts}
      <option value="__new__">＋ New category…</option>
    </select>
    <input type="text" id="tx-category-new" placeholder="Type new category name…"
      style="display:none;margin-top:8px" oninput="this.value=this.value">
  `;
}

function onCategoryChange() {
  const sel = document.getElementById('tx-category');
  const inp = document.getElementById('tx-category-new');
  if (!inp) return;
  inp.style.display = sel.value === '__new__' ? 'block' : 'none';
  if (sel.value === '__new__') inp.focus();
}

function getTxCategory() {
  const sel = document.getElementById('tx-category');
  if (!sel) return null;
  if (sel.value === '__new__') {
    return document.getElementById('tx-category-new')?.value?.trim() || null;
  }
  return sel.value || null;
}

async function manageCategoriesModal() {
  const categories = await api('/api/categories').catch(() => []);

  const renderList = (cats) => cats.length === 0
    ? '<p style="color:var(--text-muted);font-size:13px;padding:8px 0">No categories yet.</p>'
    : cats.map(c => `
        <div style="display:flex;justify-content:space-between;align-items:center;padding:8px 0;border-bottom:1px solid var(--border)">
          <span style="font-size:14px">${escHtml(c)}</span>
          <button class="btn btn-danger btn-sm" onclick="deleteCategory('${escHtml(c)}')">Remove</button>
        </div>`).join('');

  openModal(`
    <h2>Manage Categories</h2>
    <div style="margin:16px 0 20px">
      <div style="display:flex;gap:8px">
        <input type="text" id="new-cat-input" placeholder="New category name…" style="flex:1"
          onkeydown="if(event.key==='Enter'){event.preventDefault();addCategory()}">
        <button class="btn btn-primary" onclick="addCategory()">Add</button>
      </div>
    </div>
    <div id="cat-list">${renderList(categories)}</div>
  `);
}

async function addCategory() {
  const inp = document.getElementById('new-cat-input');
  const name = inp?.value?.trim();
  if (!name) return;
  try {
    await api('/api/categories', { method: 'POST', body: { name } });
    inp.value = '';
    const cats = await api('/api/categories');
    document.getElementById('cat-list').innerHTML = cats.length === 0
      ? '<p style="color:var(--text-muted);font-size:13px;padding:8px 0">No categories yet.</p>'
      : cats.map(c => `
          <div style="display:flex;justify-content:space-between;align-items:center;padding:8px 0;border-bottom:1px solid var(--border)">
            <span style="font-size:14px">${escHtml(c)}</span>
            <button class="btn btn-danger btn-sm" onclick="deleteCategory('${escHtml(c)}')">Remove</button>
          </div>`).join('');
    toast(`"${name}" added`);
  } catch (e) { toast(e.message, 'error'); }
}

// ── Receipt helpers ──────────────────────────────────────────────────────────

function buildReceiptSection(txId, receiptPath) {
  const isImage = receiptPath && /\.(jpg|jpeg|png|webp)$/i.test(receiptPath);
  const isPdf   = receiptPath && /\.pdf$/i.test(receiptPath);
  const safePath = receiptPath ? escHtml(receiptPath) : '';

  const existing = receiptPath ? `
    <div class="receipt-preview" id="receipt-preview">
      ${isImage
        ? `<img src="/receipts/${safePath}" alt="Receipt" data-receipt-preview="${safePath}" style="max-width:100%;max-height:160px;border-radius:6px;border:1px solid var(--border);cursor:zoom-in">`
        : isPdf
          ? `<button type="button" class="btn btn-ghost btn-sm" data-receipt-preview="${safePath}">📄 View PDF Receipt</button>`
          : ''
      }
      <div style="margin-top:8px">
        <button type="button" class="btn btn-danger btn-sm" onclick="removeReceipt(${txId})">Remove Receipt</button>
      </div>
    </div>` : '';

  return `
    ${existing}
    <div id="receipt-upload" style="margin-top:${receiptPath ? '12px' : '0'}">
      <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
        <input type="file" id="receipt-file" accept="image/*,.pdf" style="flex:1;min-width:0">
        <button type="button" class="btn btn-ghost btn-sm" onclick="uploadReceipt(${txId})">Upload</button>
      </div>
      <p style="font-size:11px;color:var(--text-muted);margin-top:6px">JPG, PNG, WebP or PDF · max 10 MB</p>
    </div>
  `;
}

async function uploadReceipt(txId) {
  const fileInput = document.getElementById('receipt-file');
  const file = fileInput?.files[0];
  if (!file) { toast('Select a file first', 'error'); return; }

  const formData = new FormData();
  formData.append('receipt', file);

  try {
    const res = await fetch(`/api/transactions/${txId}/receipt`, { method: 'POST', body: formData });
    if (!res.ok) { const e = await res.json(); throw new Error(e.error || 'Upload failed'); }
    const data = await res.json();
    document.getElementById('receipt-section').innerHTML = buildReceiptSection(txId, data.receipt_path);
    toast('Receipt uploaded');
  } catch (e) { toast(e.message, 'error'); }
}

async function removeReceipt(txId) {
  if (!confirm('Remove this receipt?')) return;
  try {
    await api(`/api/transactions/${txId}/receipt`, { method: 'DELETE' });
    document.getElementById('receipt-section').innerHTML = buildReceiptSection(txId, null);
    toast('Receipt removed');
  } catch (e) { toast(e.message, 'error'); }
}

function viewReceipt(filename) {
  const src = '/receipts/' + encodeURIComponent(filename);
  const isPdf = /\.pdf$/i.test(filename);

  if (isPdf) {
    openModal(`<div class="receipt-modal receipt-modal--pdf">
      <iframe src="${src}#toolbar=0&navpanes=0" title="Receipt PDF"></iframe>
    </div>`);
  } else {
    openModal(`<div class="receipt-modal receipt-modal--img">
      <img src="${src}" alt="Receipt">
    </div>`);
  }
  document.getElementById('modal-box')?.classList.add('modal-box--receipt');
}

async function deleteCategory(name) {
  if (!confirm(`Remove category "${name}"? This won't change existing transactions.`)) return;
  try {
    await api(`/api/categories/${encodeURIComponent(name)}`, { method: 'DELETE' });
    const cats = await api('/api/categories');
    document.getElementById('cat-list').innerHTML = cats.length === 0
      ? '<p style="color:var(--text-muted);font-size:13px;padding:8px 0">No categories yet.</p>'
      : cats.map(c => `
          <div style="display:flex;justify-content:space-between;align-items:center;padding:8px 0;border-bottom:1px solid var(--border)">
            <span style="font-size:14px">${escHtml(c)}</span>
            <button class="btn btn-danger btn-sm" onclick="deleteCategory('${escHtml(c)}')">Remove</button>
          </div>`).join('');
    toast(`"${name}" removed`);
  } catch (e) { toast(e.message, 'error'); }
}

// ── Paycheck helpers (household income) ──────────────────────────────────────
// A paycheck is "due" once its next payday (last logged + frequency) arrives.
function isPaydayDue(p, today) { return !!(p?.next_date && p.next_date <= today); }

function duePaychecks(paychecks, today) {
  return (paychecks || []).filter(p => isPaydayDue(p, today))
    .sort((a, b) => a.next_date.localeCompare(b.next_date));
}

// Which paycheck to offer first: the most overdue payday, else your own, else the first saved.
function pickPaycheck(paychecks, myPid, today) {
  const list = paychecks || [];
  const mine = myPid != null && list.find(p => p.person_id === myPid);
  return duePaychecks(list, today)[0] || mine || list[0] || null;
}

// ── Household people on transactions ─────────────────────────────────────────
// The "Whose" field on the add/edit forms. `selected`: undefined = me, null =
// Shared. One-person households don't see it (person_id is then left out of
// the body, so the server keeps its default / the row's current owner).
function whoseFieldHtml(selected) {
  if (!isMultiPerson()) return '';
  return `
        <div class="form-group" style="margin-bottom:16px">
          <label for="tx-person">Whose</label>
          ${personSelectHtml('tx-person', selected)}
        </div>`;
}

// Point a person <select> at a person id (null = Shared) if that option exists.
function setPersonSelect(selectId, personId) {
  const el = document.getElementById(selectId);
  if (!el || personId === undefined) return;
  const v = personId === null ? 'shared' : String(personId);
  if (Array.from(el.options).some(o => o.value === v)) { el.value = v; el.dataset.touched = '1'; }
}
