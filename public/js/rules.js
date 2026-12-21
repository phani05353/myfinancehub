const rulesModule = {
  async init() {
    await loadPeople().catch(() => []);
    document.getElementById('view').innerHTML = `
      <div class="dash-card-head" style="margin-bottom:20px;flex-wrap:wrap;gap:12px">
        <div>
          <h1 style="margin-bottom:2px;display:flex;align-items:center;gap:8px">⚡ Rules Engine</h1>
          <p style="color:var(--text-muted);font-size:13px;margin:0">Automatically categorise transactions${isMultiPerson() ? ' or assign them to a person' : ''} as they're added or imported</p>
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap">
          <button class="btn btn-ghost btn-sm" onclick="rulesModule.applyAll()">▶ Apply to Existing</button>
          <button class="btn btn-primary btn-sm" onclick="rulesModule.openAddModal()">+ Add rule</button>
        </div>
      </div>
      <div id="rules-list"></div>
    `;
    await this.load();
  },

  async load() {
    const rules = await api('/api/rules').catch(() => []);
    this.render(rules);
  },

  render(rules) {
    const el = document.getElementById('rules-list');
    if (!el) return;

    if (rules.length === 0) {
      el.innerHTML = `
        <div class="card empty-state" style="text-align:center;padding:40px 24px">
          <div class="empty-icon" style="font-size:40px">⚡</div>
          <p style="font-weight:600;margin-top:8px">No rules yet.</p>
          <p style="margin-top:8px;color:var(--text-muted);font-size:13px">Rules automatically set categories${isMultiPerson() ? ' or whose money it is' : ''} when transactions are added or imported.</p>
          <p style="margin-top:16px"><button class="btn btn-primary" onclick="rulesModule.openAddModal()">+ Add your first rule</button></p>
        </div>`;
      return;
    }

    el.innerHTML = `
      <div class="card" style="padding:0;overflow:hidden">
        <div class="dash-card-head" style="padding:14px 18px;border-bottom:1px solid var(--border);gap:10px">
          <span class="badge badge-gray">${rules.length} rule${rules.length !== 1 ? 's' : ''}</span>
          <span style="font-size:12px;color:var(--text-muted);font-weight:500">Processed top to bottom · last match wins</span>
        </div>
        ${rules.map((r, i) => this.rowHtml(r, i, rules.length)).join('')}
      </div>
    `;
  },

  rowHtml(r, i, total) {
    const fieldLabel = { payee: 'Payee', notes: 'Notes', amount: 'Amount' }[r.condition_field] || r.condition_field;
    const opLabel = {
      contains: 'contains', equals: 'equals', starts_with: 'starts with', ends_with: 'ends with',
      gt: '>', lt: '<', gte: '≥', lte: '≤', eq: '='
    }[r.condition_op] || r.condition_op;
    const actionHtml = this.actionHtml(r);

    return `
      <div class="rule-row ${r.enabled ? '' : 'rule-row--disabled'}" style="border-bottom:${i < total - 1 ? '1px solid var(--border)' : 'none'};${r.enabled ? '' : 'opacity:.55;'}display:flex;align-items:flex-start;gap:14px;padding:14px 18px;flex-wrap:wrap">
        <div class="rule-toggle" style="padding-top:2px">
          <label class="toggle-switch" title="${r.enabled ? 'Disable rule' : 'Enable rule'}">
            <input type="checkbox" ${r.enabled ? 'checked' : ''} onchange="rulesModule.toggleEnabled(${r.id}, this.checked)">
            <span class="toggle-slider"></span>
          </label>
        </div>
        <div class="rule-body" style="flex:1;min-width:200px">
          <div class="rule-name" style="font-weight:600;color:var(--text);margin-bottom:8px">${escHtml(r.name)}</div>
          <div class="rule-desc" style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:13px">
            <span class="rule-pill rule-pill--condition badge badge-blue">IF</span>
            <span class="rule-cond" style="color:var(--text-muted)"><strong style="color:var(--text)">${fieldLabel}</strong> ${opLabel} <strong style="color:var(--text)">"${escHtml(r.condition_value)}"</strong></span>
            <span class="rule-pill rule-pill--action badge badge-green">THEN</span>
            <span class="rule-action" style="color:var(--text-muted);display:inline-flex;align-items:center;gap:6px;flex-wrap:wrap">${actionHtml}</span>
          </div>
        </div>
        <div class="rule-actions" style="display:flex;gap:6px;flex-shrink:0">
          <button class="btn btn-ghost btn-sm" onclick="rulesModule.openEditModal(${r.id})">Edit</button>
          <button class="btn btn-danger btn-sm" onclick="rulesModule.deleteRule(${r.id})" title="Delete rule">✕</button>
        </div>
      </div>
    `;
  },

  // Person a set_person rule points at: null = Shared, else the numeric id.
  rulePersonId(r) {
    return r.action_value === 'shared' ? null : Number(r.action_value);
  },

  // Readable "THEN …" part of a rule row.
  actionHtml(r) {
    if (r.action_type === 'set_person') {
      return `Assign to → <span aria-hidden="true">👤</span>${personBadge(this.rulePersonId(r))}`;
    }
    if (r.action_type === 'set_category') {
      return `Set category → <strong style="color:var(--success)">${escHtml(r.action_value)}</strong>`;
    }
    return `${escHtml(r.action_type)} → <strong style="color:var(--success)">${escHtml(r.action_value)}</strong>`;
  },

  async toggleEnabled(id, enabled) {
    try {
      await api(`/api/rules/${id}`, { method: 'PUT', body: { enabled } });
      await this.load();
    } catch (e) { toast(e.message, 'error'); }
  },

  async applyAll() {
    if (!confirm(`Apply all enabled rules to every existing transaction? Categories${isMultiPerson() ? ' and people' : ''} will be updated where rules match.`)) return;
    try {
      const { updated } = await api('/api/rules/apply', { method: 'POST' });
      toast(updated > 0 ? `Updated ${updated} transaction${updated !== 1 ? 's' : ''}` : 'No transactions matched any rules');
    } catch (e) { toast(e.message, 'error'); }
  },

  async openAddModal() {
    const [categories] = await Promise.all([
      api('/api/categories').catch(() => []),
      loadPeople().catch(() => [])
    ]);
    openModal(`
      <h2 style="margin-bottom:16px;display:flex;align-items:center;gap:8px">⚡ Add Rule</h2>
      ${this.formHtml(null, categories)}
    `);
    document.getElementById('rule-form').onsubmit = e => { e.preventDefault(); this.submitSave(null); };
    this.updateOpOptions();
    this.updateActionType();
  },

  async openEditModal(id) {
    const [rules, categories] = await Promise.all([
      api('/api/rules'),
      api('/api/categories').catch(() => []),
      loadPeople().catch(() => [])
    ]);
    const rule = rules.find(r => r.id === id);
    if (!rule) return;
    openModal(`
      <h2 style="margin-bottom:16px;display:flex;align-items:center;gap:8px">⚡ Edit Rule</h2>
      ${this.formHtml(rule, categories)}
    `);
    document.getElementById('rule-form').onsubmit = e => { e.preventDefault(); this.submitSave(id); };
    this.updateOpOptions();
    this.updateActionType();
  },

  formHtml(rule, categories) {
    const textOps = [
      { v: 'contains',    l: 'contains' },
      { v: 'equals',      l: 'equals (exact)' },
      { v: 'starts_with', l: 'starts with' },
      { v: 'ends_with',   l: 'ends with' },
    ];
    const amtOps = [
      { v: 'gt',  l: '> greater than' },
      { v: 'lt',  l: '< less than' },
      { v: 'gte', l: '≥ at least' },
      { v: 'lte', l: '≤ at most' },
      { v: 'eq',  l: '= exactly' },
    ];
    const allOps = [...textOps, ...amtOps];
    const isPerson = rule?.action_type === 'set_person';
    // "Assign to person" only makes sense with more than one person (but keep an existing one editable).
    const offerPerson = isMultiPerson() || isPerson;
    const selCategory = rule && rule.action_type === 'set_category' ? rule.action_value : null;
    const selPerson = isPerson ? this.rulePersonId(rule) : undefined;

    return `
      <form id="rule-form">
        <div class="form-group" style="margin-bottom:14px">
          <label>Rule Name *</label>
          <input type="text" id="rule-name" placeholder="e.g. Tag Uber as Transport"
            value="${rule ? escHtml(rule.name) : ''}" required>
        </div>

        <div style="background:var(--surface2);border:1px solid var(--border);border-radius:var(--radius-sm);padding:14px;margin-bottom:14px">
          <div style="margin-bottom:10px"><span class="badge badge-blue">IF condition</span></div>
          <div class="form-row" style="margin-bottom:10px">
            <div class="form-group" style="margin-bottom:0">
              <label>Field</label>
              <select id="rule-field" onchange="rulesModule.updateOpOptions()" required>
                <option value="payee"  ${!rule || rule.condition_field === 'payee'  ? 'selected' : ''}>Payee</option>
                <option value="notes"  ${rule?.condition_field === 'notes'  ? 'selected' : ''}>Notes</option>
                <option value="amount" ${rule?.condition_field === 'amount' ? 'selected' : ''}>Amount</option>
              </select>
            </div>
            <div class="form-group" style="margin-bottom:0">
              <label>Operator</label>
              <select id="rule-op" required>
                ${allOps.map(o => `<option value="${o.v}" ${rule?.condition_op === o.v ? 'selected' : ''}>${o.l}</option>`).join('')}
              </select>
            </div>
          </div>
          <div class="form-group" style="margin-bottom:0">
            <label>Value *</label>
            <input type="text" id="rule-cond-value"
              placeholder="e.g. Uber" value="${rule ? escHtml(rule.condition_value) : ''}" required>
          </div>
        </div>

        <div style="background:var(--surface2);border:1px solid var(--border);border-radius:var(--radius-sm);padding:14px;margin-bottom:20px">
          <div style="margin-bottom:10px"><span class="badge badge-green">THEN action</span></div>
          ${offerPerson ? `
          <div class="form-group" style="margin-bottom:10px">
            <label>Action</label>
            <select id="rule-action-type" onchange="rulesModule.updateActionType()">
              <option value="set_category" ${isPerson ? '' : 'selected'}>Set category</option>
              <option value="set_person" ${isPerson ? 'selected' : ''}>Assign to person</option>
            </select>
          </div>` : ''}
          <div class="form-group" id="rule-category-group" style="margin-bottom:0">
            <label>Set Category to</label>
            <select id="rule-action-value">
              <option value="">— Select category —</option>
              ${categories.map(c => `<option value="${escHtml(c)}" ${selCategory === c ? 'selected' : ''}>${escHtml(c)}</option>`).join('')}
            </select>
          </div>
          ${offerPerson ? `
          <div class="form-group" id="rule-person-group" style="margin-bottom:0;display:none">
            <label>Assign to</label>
            ${personSelectHtml('rule-person', selPerson)}
            <div style="font-size:12px;color:var(--text-muted);margin-top:6px">Matching transactions become this person's money (or Shared for the household).</div>
          </div>` : ''}
        </div>

        <div style="display:flex;gap:10px;justify-content:flex-end">
          <button type="button" class="btn btn-ghost" onclick="closeModal()">Cancel</button>
          <button type="submit" class="btn btn-primary">Save Rule</button>
        </div>
      </form>
    `;
  },

  updateOpOptions() {
    const field = document.getElementById('rule-field')?.value;
    const opSel = document.getElementById('rule-op');
    if (!field || !opSel) return;

    const isAmount = field === 'amount';
    const textOps  = ['contains','equals','starts_with','ends_with'];
    const amtOps   = ['gt','lt','gte','lte','eq'];

    Array.from(opSel.options).forEach(opt => {
      const isAmtOp = amtOps.includes(opt.value);
      opt.hidden = isAmount ? !isAmtOp : isAmtOp;
    });

    // Reset to first visible option if current is hidden
    if (opSel.options[opSel.selectedIndex]?.hidden) {
      const first = Array.from(opSel.options).find(o => !o.hidden);
      if (first) opSel.value = first.value;
    }

    const placeholder = document.getElementById('rule-cond-value');
    if (placeholder) placeholder.placeholder = isAmount ? 'e.g. 50' : 'e.g. Uber';
  },

  // Show the category or the person picker to match the chosen action.
  updateActionType() {
    const type = document.getElementById('rule-action-type')?.value || 'set_category';
    const cat = document.getElementById('rule-category-group');
    const per = document.getElementById('rule-person-group');
    if (cat) cat.style.display = type === 'set_category' ? '' : 'none';
    if (per) per.style.display = type === 'set_person' ? '' : 'none';
    const name = document.getElementById('rule-name');
    if (name) name.placeholder = type === 'set_person' ? 'e.g. Pharmacy visits → one person' : 'e.g. Tag Uber as Transport';
  },

  async submitSave(id) {
    const name            = document.getElementById('rule-name').value.trim();
    const condition_field = document.getElementById('rule-field').value;
    const condition_op    = document.getElementById('rule-op').value;
    const condition_value = document.getElementById('rule-cond-value').value.trim();
    const action_type     = document.getElementById('rule-action-type')?.value || 'set_category';
    let action_value;
    if (action_type === 'set_person') {
      const pid = readPersonSelect('rule-person');
      action_value = pid === null || pid === undefined ? 'shared' : String(pid);
    } else {
      action_value = document.getElementById('rule-action-value').value;
    }

    if (!name || !condition_value || !action_value) {
      toast(action_type === 'set_category' && name && condition_value ? 'Please pick a category' : 'Please fill in all fields', 'error'); return;
    }

    const body = { name, condition_field, condition_op, condition_value, action_type, action_value };

    try {
      if (id) {
        await api(`/api/rules/${id}`, { method: 'PUT', body });
        toast('Rule updated');
      } else {
        await api('/api/rules', { method: 'POST', body });
        toast('Rule added');
      }
      closeModal();
      await this.load();
    } catch (e) { toast(e.message, 'error'); }
  },

  async deleteRule(id) {
    if (!confirm('Delete this rule?')) return;
    try {
      await api(`/api/rules/${id}`, { method: 'DELETE' });
      toast('Rule deleted');
      await this.load();
    } catch (e) { toast(e.message, 'error'); }
  }
};
