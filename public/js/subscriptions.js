// Calculate the next due date based on last transaction date and frequency
function nextDueFrom(lastDate, monthsSeen) {
  const d = new Date(lastDate + 'T00:00:00');
  if (monthsSeen >= 2) {
    d.setMonth(d.getMonth() + 1); // monthly
  } else {
    d.setFullYear(d.getFullYear() + 1); // assume yearly if only seen once
  }
  return d.toISOString().slice(0, 10);
}

// Monthly-normalised cost of one subscription (monthly ×1, yearly ÷12, weekly ×4.33).
// Keep in step with the server's AGENT subscriptions topic.
function subMonthlyCost(s) {
  if (s.billing_cycle === 'monthly') return Math.abs(s.amount);
  if (s.billing_cycle === 'yearly') return Math.abs(s.amount) / 12;
  if (s.billing_cycle === 'weekly') return Math.abs(s.amount) * 4.33;
  return 0;
}

const subscriptionsModule = {
  async init() {
    await loadPeople();
    await this.render();
  },

  // "Whose" form field — only shown when there is more than one person to pick from.
  whoFieldHtml(selectId, selected, extraStyle = '') {
    if (!isMultiPerson()) return '';
    return `<div class="form-group" style="${extraStyle}"><label>Whose</label>${personSelectHtml(selectId, selected)}</div>`;
  },

  // person_id to send: the select's value, or `fallback` when the field isn't shown.
  readWho(selectId, fallback) {
    const v = readPersonSelect(selectId);
    return v === undefined ? fallback : v;
  },

  async render() {
    const subs = await api('/api/subscriptions' + personQS('?'));
    const active = subs.filter(s => s.active);
    const paused = subs.filter(s => !s.active);

    const monthlyTotal = active.reduce((a, s) => a + subMonthlyCost(s), 0);

    const yearlyTotal = monthlyTotal * 12;

    // Per-person split of the monthly cost (Everyone view of a multi-person household only).
    let splitHtml = '';
    if (isMultiPerson() && getPersonFilter() === 'all' && monthlyTotal > 0) {
      const byPerson = new Map();
      active.forEach(s => {
        const k = s.person_id ?? null;
        byPerson.set(k, (byPerson.get(k) || 0) + subMonthlyCost(s));
      });
      splitHtml = splitBarHtml([...byPerson].map(([person_id, value]) => ({ person_id, value })));
    }

    document.getElementById('view').innerHTML = `
      <div style="display:flex;align-items:center;gap:12px;flex-wrap:wrap;margin-bottom:20px">
        <h1 style="margin-bottom:0;flex:1">Subscriptions</h1>
        <div style="display:flex;gap:8px;flex-shrink:0">
          <button class="btn btn-ghost" onclick="subscriptionsModule.openDetectModal()">⟳ Sync</button>
          <button class="btn btn-primary" onclick="subscriptionsModule.openAddModal()">+ Add</button>
        </div>
      </div>
      ${isMultiPerson() ? `<div style="margin:-8px 0 16px">${personFilterBar()}</div>` : ''}

      <div class="stats-grid" style="margin-bottom:24px">
        <div class="stat-card">
          <div class="label">Monthly Cost</div>
          <div class="value expense" style="font-size:22px">${new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(monthlyTotal)}<span style="font-size:13px;color:var(--text-muted);font-weight:400">/mo</span></div>
        </div>
        <div class="stat-card">
          <div class="label">Annual Cost</div>
          <div class="value expense" style="font-size:22px">${new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(yearlyTotal)}<span style="font-size:13px;color:var(--text-muted);font-weight:400">/yr</span></div>
        </div>
        <div class="stat-card">
          <div class="label">Active</div>
          <div class="value neutral" style="font-size:22px">${active.length}</div>
        </div>
        <div class="stat-card">
          <div class="label">Paused</div>
          <div class="value neutral" style="font-size:22px;color:var(--text-muted)">${paused.length}</div>
        </div>
      </div>

      ${splitHtml ? `
      <div class="card" style="margin-bottom:20px">
        <h2 style="margin-bottom:10px">Monthly cost by person</h2>
        ${splitHtml}
      </div>` : ''}

      <div class="card">
        <h2>Active Subscriptions</h2>
        ${this.renderTable(active, true)}
      </div>

      ${paused.length > 0 ? `
      <div class="card" style="margin-top:20px">
        <h2 style="color:var(--text-muted)">Paused Subscriptions</h2>
        ${this.renderTable(paused, false)}
      </div>` : ''}
    `;
    bindPersonFilter(() => this.render());
  },

  // Friendly "renews" label, Maple-style (Renews tomorrow / in N days)
  renewsLabel(dueDate, isOverdue) {
    if (isOverdue) return 'Overdue';
    const today = new Date(); today.setHours(0, 0, 0, 0);
    const due = new Date(dueDate + 'T00:00:00');
    const days = Math.round((due - today) / 86400000);
    if (days <= 0) return 'Renews today';
    if (days === 1) return 'Renews tomorrow';
    if (days <= 14) return `Renews in ${days} days`;
    return `Renews ${fmtDate(dueDate)}`;
  },

  renderTable(subs, isActive) {
    if (subs.length === 0) {
      return `<div class="empty-state" style="padding:32px"><div class="empty-icon">📋</div><p>No ${isActive ? 'active' : 'paused'} subscriptions</p></div>`;
    }
    const today = new Date().toISOString().slice(0, 10);
    const cycleShort = { monthly: '/mo', yearly: '/yr', weekly: '/wk' };
    return `<div class="list-grid">${subs
      .slice()
      .sort((a, b) => (a.next_due_date || '').localeCompare(b.next_due_date || ''))
      .map(s => {
        const isDueSoon = s.next_due_date <= new Date(Date.now() + 7 * 86400000).toISOString().slice(0, 10);
        const isOverdue = s.next_due_date < today;
        const rowCls = isOverdue ? ' overdue' : isDueSoon ? ' due-soon' : '';
        const dueCls = isOverdue ? 'color:var(--danger)' : isDueSoon ? 'color:var(--warning)' : 'color:var(--text-muted)';
        return `
          <div class="list-row${rowCls}">
            ${payeeLogoHtml(s.name, -1)}
            <div class="list-row-main">
              <div class="list-row-title">${escHtml(s.name)}${s.category ? ` <span class="badge badge-gray">${escHtml(s.category)}</span>` : ''}</div>
              <div class="list-row-sub" style="${dueCls}">${this.renewsLabel(s.next_due_date, isOverdue)}${isMultiPerson() ? ` <span style="margin-left:6px">${personBadge(s.person_id)}</span>` : ''}</div>
            </div>
            <div class="list-row-trail">
              <div class="list-row-amount">${fmt(-Math.abs(s.amount))}<span style="font-size:11px;color:var(--text-muted);font-weight:500">${cycleShort[s.billing_cycle] || ''}</span></div>
              <div class="list-row-actions">
                ${isOverdue || isDueSoon ? `<button class="btn btn-success btn-sm" onclick="subscriptionsModule.markPaid(${s.id})">✓ Paid</button>` : ''}
                <button class="btn btn-ghost btn-sm" onclick="subscriptionsModule.openEditModal(${s.id})">Edit</button>
                <button class="btn btn-ghost btn-sm" onclick="subscriptionsModule.toggleActive(${s.id}, ${s.active ? 0 : 1})">${s.active ? 'Pause' : 'Resume'}</button>
                <button class="btn btn-danger btn-sm" onclick="subscriptionsModule.deleteRow(${s.id})">Del</button>
              </div>
            </div>
          </div>`;
      })
      .join('')}</div>`;
  },

  async openDetectModal() {
    openModal('<h2>Detecting from Transactions…</h2><p style="color:var(--text-muted);margin-top:12px">Scanning for payees tagged with Subscriptions category…</p>');

    let suggestions;
    try {
      suggestions = await api('/api/subscriptions/detect');
    } catch (e) {
      toast(e.message, 'error');
      closeModal();
      return;
    }

    if (suggestions.length === 0) {
      openModal(`
        <h2>No New Subscriptions Found</h2>
        <p style="color:var(--text-muted);margin-top:12px">
          All payees with a <strong>Subscriptions</strong> category are already tracked,
          or no transactions with that category exist yet.
        </p>
        <p style="color:var(--text-muted);margin-top:8px;font-size:12px">
          In Actual Budget, tag subscription transactions with a category containing "Subscription"
          (e.g. "Subscriptions", "Streaming Subscriptions") to auto-detect them here.
        </p>
        <div style="margin-top:20px;text-align:right">
          <button class="btn btn-ghost" onclick="closeModal()">Close</button>
        </div>
      `);
      return;
    }

    openModal(`
      <h2>Detected Subscriptions (${suggestions.length})</h2>
      <p style="color:var(--text-muted);margin:8px 0 16px;font-size:13px">
        Found from transactions tagged with <strong>Subscriptions</strong> category.
        Select which ones to track:
      </p>
      <form id="detect-sub-form">
        <div style="max-height:360px;overflow-y:auto;margin-bottom:16px">
          ${suggestions.map((s, i) => `
            <div style="display:flex;align-items:flex-start;gap:12px;padding:12px;border:1px solid var(--border);border-radius:8px;margin-bottom:8px">
              <input type="checkbox" id="ds-check-${i}" checked style="width:auto;margin-top:3px;flex-shrink:0">
              <div style="flex:1;min-width:0">
                <div style="font-weight:600;margin-bottom:4px">${escHtml(s.payee)}</div>
                <div style="display:flex;gap:12px;flex-wrap:wrap">
                  <span style="color:var(--text-muted);font-size:12px">
                    Avg: <strong style="color:var(--danger)">$${s.avg_amount.toFixed(2)}</strong>
                  </span>
                  <span style="color:var(--text-muted);font-size:12px">
                    Seen: <strong>${s.months_seen} month${s.months_seen !== 1 ? 's' : ''}</strong>
                  </span>
                  <span style="color:var(--text-muted);font-size:12px">
                    Last: <strong>${fmtDate(s.last_date)}</strong>
                  </span>
                  <span class="badge badge-blue" style="font-size:11px">${escHtml(s.category || '')}</span>
                </div>
                <div style="display:flex;gap:8px;margin-top:8px;flex-wrap:wrap">
                  <div style="display:flex;flex-direction:column;gap:4px">
                    <label style="font-size:11px;color:var(--text-muted)">Amount ($)</label>
                    <input type="number" id="ds-amt-${i}" step="0.01" value="${s.avg_amount.toFixed(2)}"
                      style="width:100px;padding:4px 8px;font-size:12px">
                  </div>
                  <div style="display:flex;flex-direction:column;gap:4px">
                    <label style="font-size:11px;color:var(--text-muted)">Billing Cycle</label>
                    <select id="ds-cycle-${i}" style="padding:4px 8px;font-size:12px">
                      <option value="monthly" ${s.months_seen >= 2 ? 'selected' : ''}>Monthly</option>
                      <option value="yearly" ${s.months_seen < 2 ? 'selected' : ''}>Yearly</option>
                      <option value="weekly">Weekly</option>
                    </select>
                  </div>
                  <div style="display:flex;flex-direction:column;gap:4px">
                    <label style="font-size:11px;color:var(--text-muted)">Next Due</label>
                    <input type="date" id="ds-due-${i}" value="${nextDueFrom(s.last_date, s.months_seen)}"
                      style="padding:4px 8px;font-size:12px">
                  </div>
                  ${isMultiPerson() ? `
                  <div style="display:flex;flex-direction:column;gap:4px">
                    <label style="font-size:11px;color:var(--text-muted)">Whose</label>
                    ${personSelectHtml(`ds-person-${i}`).replace('<select ', '<select style="padding:4px 8px;font-size:12px;width:auto" ')}
                  </div>` : ''}
                </div>
              </div>
            </div>
          `).join('')}
        </div>
        <div style="display:flex;gap:10px;justify-content:flex-end">
          <button type="button" class="btn btn-ghost" onclick="closeModal()">Cancel</button>
          <button type="submit" class="btn btn-primary">Add Selected (${suggestions.length})</button>
        </div>
      </form>
    `);

    document.getElementById('detect-sub-form').onsubmit = async e => {
      e.preventDefault();
      let added = 0;
      for (let i = 0; i < suggestions.length; i++) {
        const checked = document.getElementById(`ds-check-${i}`)?.checked;
        if (!checked) continue;
        try {
          await api('/api/subscriptions', {
            method: 'POST',
            body: {
              name: suggestions[i].payee,
              payee: suggestions[i].payee,
              amount: parseFloat(document.getElementById(`ds-amt-${i}`).value),
              billing_cycle: document.getElementById(`ds-cycle-${i}`).value,
              next_due_date: document.getElementById(`ds-due-${i}`).value,
              category: suggestions[i].category || null,
              person_id: this.readWho(`ds-person-${i}`, myPersonId())
            }
          });
          added++;
        } catch (_) {}
      }
      closeModal();
      toast(`Added ${added} subscription${added !== 1 ? 's' : ''}`);
      await this.render();
    };
  },

  openAddModal() {
    const today = new Date().toISOString().slice(0, 10);
    openModal(`
      <h2>Add Subscription</h2>
      <form id="sub-form" style="margin-top:16px">
        <div class="form-row">
          <div class="form-group">
            <label>Name *</label>
            <input type="text" id="sub-name" placeholder="e.g. Netflix" required>
          </div>
          <div class="form-group">
            <label>Payee</label>
            <input type="text" id="sub-payee" placeholder="e.g. Netflix Inc.">
          </div>
        </div>
        <div class="form-row">
          <div class="form-group">
            <label>Amount *</label>
            <input type="number" id="sub-amount" step="0.01" placeholder="15.99" required>
          </div>
          <div class="form-group">
            <label>Billing Cycle *</label>
            <select id="sub-cycle">
              <option value="monthly">Monthly</option>
              <option value="yearly">Yearly</option>
              <option value="weekly">Weekly</option>
            </select>
          </div>
        </div>
        <div class="form-row">
          <div class="form-group">
            <label>Next Due Date *</label>
            <input type="date" id="sub-due" value="${today}" required>
          </div>
          <div class="form-group">
            <label>Category</label>
            <input type="text" id="sub-category" placeholder="e.g. Entertainment">
          </div>
        </div>
        <div class="form-group" style="margin-bottom:16px">
          <label>Notes</label>
          <textarea id="sub-notes" placeholder="Optional notes…"></textarea>
        </div>
        ${this.whoFieldHtml('sub-person', undefined, 'margin-bottom:16px')}
        <div style="display:flex;gap:10px;justify-content:flex-end">
          <button type="button" class="btn btn-ghost" onclick="closeModal()">Cancel</button>
          <button type="submit" class="btn btn-primary">Add Subscription</button>
        </div>
      </form>
    `);
    document.getElementById('sub-form').onsubmit = e => { e.preventDefault(); this.submitAdd(); };
  },

  async submitAdd() {
    const body = {
      name: document.getElementById('sub-name').value,
      payee: document.getElementById('sub-payee').value || null,
      amount: document.getElementById('sub-amount').value,
      billing_cycle: document.getElementById('sub-cycle').value,
      next_due_date: document.getElementById('sub-due').value,
      category: document.getElementById('sub-category').value || null,
      notes: document.getElementById('sub-notes').value || null,
      person_id: this.readWho('sub-person', myPersonId())
    };
    try {
      await api('/api/subscriptions', { method: 'POST', body });
      closeModal();
      toast('Subscription added');
      await this.render();
    } catch (e) { toast(e.message, 'error'); }
  },

  async openEditModal(id) {
    const s = await api(`/api/subscriptions/${id}`).catch(() => null);
    if (!s) return;

    openModal(`
      <h2>Edit Subscription</h2>
      <form id="sub-edit-form" style="margin-top:16px">
        <div class="form-row">
          <div class="form-group">
            <label>Name *</label>
            <input type="text" id="sub-name" value="${escHtml(s.name)}" required>
          </div>
          <div class="form-group">
            <label>Payee</label>
            <input type="text" id="sub-payee" value="${escHtml(s.payee || '')}">
          </div>
        </div>
        <div class="form-row">
          <div class="form-group">
            <label>Amount *</label>
            <input type="number" id="sub-amount" step="0.01" value="${Math.abs(s.amount)}" required>
          </div>
          <div class="form-group">
            <label>Billing Cycle *</label>
            <select id="sub-cycle">
              <option value="monthly" ${s.billing_cycle === 'monthly' ? 'selected' : ''}>Monthly</option>
              <option value="yearly" ${s.billing_cycle === 'yearly' ? 'selected' : ''}>Yearly</option>
              <option value="weekly" ${s.billing_cycle === 'weekly' ? 'selected' : ''}>Weekly</option>
            </select>
          </div>
        </div>
        <div class="form-row">
          <div class="form-group">
            <label>Next Due Date *</label>
            <input type="date" id="sub-due" value="${s.next_due_date}" required>
          </div>
          <div class="form-group">
            <label>Category</label>
            <input type="text" id="sub-category" value="${escHtml(s.category || '')}">
          </div>
        </div>
        <div class="form-group" style="margin-bottom:16px">
          <label>Notes</label>
          <textarea id="sub-notes">${escHtml(s.notes || '')}</textarea>
        </div>
        ${this.whoFieldHtml('sub-person', s.person_id ?? null, 'margin-bottom:16px')}
        <div style="display:flex;gap:10px;justify-content:flex-end">
          <button type="button" class="btn btn-ghost" onclick="closeModal()">Cancel</button>
          <button type="submit" class="btn btn-primary">Save Changes</button>
        </div>
      </form>
    `);
    document.getElementById('sub-edit-form').onsubmit = e => { e.preventDefault(); this.submitEdit(id); };
  },

  async submitEdit(id) {
    const body = {
      name: document.getElementById('sub-name').value,
      payee: document.getElementById('sub-payee').value || null,
      amount: parseFloat(document.getElementById('sub-amount').value),
      billing_cycle: document.getElementById('sub-cycle').value,
      next_due_date: document.getElementById('sub-due').value,
      category: document.getElementById('sub-category').value || null,
      notes: document.getElementById('sub-notes').value || null
    };
    // Only change whose it is when the field was shown (one-person households keep it as-is).
    const who = readPersonSelect('sub-person');
    if (who !== undefined) body.person_id = who;
    try {
      await api(`/api/subscriptions/${id}`, { method: 'PUT', body });
      closeModal();
      toast('Subscription updated');
      await this.render();
    } catch (e) { toast(e.message, 'error'); }
  },

  async toggleActive(id, newActive) {
    try {
      await api(`/api/subscriptions/${id}`, { method: 'PUT', body: { active: newActive } });
      toast(newActive ? 'Subscription resumed' : 'Subscription paused');
      await this.render();
    } catch (e) { toast(e.message, 'error'); }
  },

  async markPaid(id) {
    try {
      const result = await api(`/api/subscriptions/${id}/pay`, { method: 'POST', body: {} });
      const tail = result.skipped
        ? ' (using existing transaction)'
        : '';
      toast(`Marked paid. Next due: ${fmtDate(result.next_due_date)}${tail}`);
      await this.render();
    } catch (e) { toast(e.message, 'error'); }
  },

  async deleteRow(id) {
    if (!confirm('Delete this subscription?')) return;
    try {
      await api(`/api/subscriptions/${id}`, { method: 'DELETE' });
      toast('Subscription deleted');
      await this.render();
    } catch (e) { toast(e.message, 'error'); }
  }
};
