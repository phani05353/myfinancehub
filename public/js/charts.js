const chartsModule = {
  charts: [],
  _seq: {},

  destroyAll() {
    this.charts.forEach(c => c.destroy());
    this.charts = [];
  },

  // Replace whatever chart is on `canvas` with a new one. Destroying right
  // before creating (synchronously) avoids "canvas already in use" when two
  // reloads overlap (e.g. quick person-filter clicks).
  mountChart(canvas, config) {
    const old = (typeof Chart.getChart === 'function' && Chart.getChart(canvas)) || this.charts.find(c => c.canvas === canvas);
    if (old) { old.destroy(); this.charts = this.charts.filter(c => c !== old); }
    const chart = new Chart(canvas, config);
    this.charts.push(chart);
    return chart;
  },

  // Each loader takes a ticket; a slower, older response is dropped so the
  // charts always match the latest filter/month.
  ticket(key) { this._seq[key] = (this._seq[key] || 0) + 1; return this._seq[key]; },
  stale(key, t) { return this._seq[key] !== t; },

  // " · Sam" / " · Shared" for chart titles; '' when viewing everyone.
  filterSuffix() {
    return getPersonFilter() === 'all' ? '' : ` · ${personFilterLabel()}`;
  },

  updateFilterTags() {
    const suffix = this.filterSuffix();
    document.querySelectorAll('#view .pf-tag').forEach(el => { el.textContent = suffix; });
    const sub = document.getElementById('charts-subtitle');
    if (sub) {
      sub.textContent = getPersonFilter() === 'all'
        ? 'Visual insights into your spending and income.'
        : (getPersonFilter() === 'shared'
          ? 'Visual insights — showing Shared (household) money only.'
          : `Visual insights — showing ${personFilterLabel()}’s money only.`);
    }
    const cur = getPersonFilter();
    document.querySelectorAll('[data-person-filter]').forEach(b => {
      const on = b.dataset.personFilter === cur;
      b.classList.toggle('active', on);
      b.setAttribute('aria-pressed', String(on));
    });
  },

  async onPersonFilterChange() {
    this.updateFilterTags();
    await Promise.all([
      this.loadCharts(),
      this.loadTrend(),
      this.loadHeatmap(),
      this.loadCategoryTrend()
    ]);
  },

  async init() {
    this.destroyAll();
    const [months, categories] = await Promise.all([
      api('/api/charts/available-months'),
      api('/api/categories').catch(() => []),
      loadPeople().catch(() => [])
    ]);
    const multi = isMultiPerson();
    const pfTag = '<span class="pf-tag" style="color:var(--text-muted);font-weight:500;font-size:0.8em"></span>';
    const hhHead = (title, sub) => `
          <div style="margin-bottom:12px">
            <h2 style="margin-bottom:2px">${title}</h2>
            <p style="color:var(--text-muted);font-size:12px;margin:0">${sub}</p>
          </div>`;
    const currentMonth = months[0] || new Date().toISOString().slice(0, 7);
    const years = [...new Set(months.map(m => m.slice(0, 4)))];
    const currentYear = years[0] || String(new Date().getFullYear());
    const sortedCats = [...categories].sort((a, b) => a.localeCompare(b));
    const defaultCat = sortedCats[0] || '';

    document.getElementById('view').innerHTML = `
      <div class="dash-card-head" style="margin-bottom:16px;flex-wrap:wrap">
        <div>
          <h1 style="margin-bottom:4px">Charts</h1>
          <p id="charts-subtitle" style="color:var(--text-muted);font-size:13px;margin:0">Visual insights into your spending and income.</p>
        </div>
        <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
          <label for="chart-month" style="color:var(--text-muted);font-size:13px;white-space:nowrap">Month</label>
          <select id="chart-month" class="tx-filter-select-panel" style="width:auto;flex:none;min-width:120px">
            ${months.map(m => `<option value="${m}" ${m === currentMonth ? 'selected' : ''}>${m}</option>`).join('')}
          </select>
        </div>
      </div>
      ${personFilterBar()}

      ${multi ? `
      <section id="household-split" style="margin-bottom:20px">
        <div class="dash-card-head" style="margin-bottom:12px;align-items:flex-end;flex-wrap:wrap">
          <div>
            <h2 style="margin-bottom:2px">Household split</h2>
            <p style="color:var(--text-muted);font-size:12px;margin:0">Who earns and spends what — always the whole household, one colour per person.</p>
          </div>
          <select id="hh-range" class="tx-filter-select-panel" style="width:auto;flex:none;min-width:150px" aria-label="Household split range">
            <option value="3">Last 3 months</option>
            <option value="6" selected>Last 6 months</option>
            <option value="12">Last 12 months</option>
            <option value="ytd">Year to date</option>
          </select>
        </div>
        <div class="charts-grid">
          <div class="card">
            ${hhHead('Income by person', 'Monthly income, stacked by earner.')}
            <div id="hh-income-split" style="margin-bottom:12px"></div>
            <div class="chart-container"><canvas id="hh-income-chart"></canvas></div>
          </div>
          <div class="card">
            ${hhHead('Spending by person', 'Monthly spending, stacked by person — Shared is household spending.')}
            <div id="hh-expense-split" style="margin-bottom:12px"></div>
            <div class="chart-container"><canvas id="hh-expense-chart"></canvas></div>
          </div>
        </div>
        <div class="card" style="margin-top:16px">
          ${hhHead('Categories by person <span id="hh-cat-month" style="color:var(--text-muted);font-weight:500;font-size:0.8em"></span>', 'Top categories for the selected month, split by who spent it.')}
          <div class="chart-container chart-container--tall" id="hh-cat-wrap"><canvas id="hh-cat-chart"></canvas></div>
        </div>
      </section>` : ''}

      <div class="charts-grid">
        <div class="card">
          <div class="dash-card-head" style="margin-bottom:16px">
            <h2 style="margin-bottom:0">Spending by Payee${pfTag}</h2>
          </div>
          <div class="chart-container"><canvas id="payee-chart"></canvas></div>
        </div>
        <div class="card">
          <div class="dash-card-head" style="margin-bottom:16px">
            <h2 style="margin-bottom:0">Category Breakdown${pfTag}</h2>
          </div>
          <div class="chart-container"><canvas id="category-chart"></canvas></div>
        </div>
      </div>

      <div class="card" style="margin-top:20px">
        <div class="dash-card-head" style="margin-bottom:16px">
          <h2 style="margin-bottom:0">Income vs Expenses Trend${pfTag}</h2>
          <select id="trend-months" class="tx-filter-select-panel" style="width:auto;flex:none;min-width:150px">
            <option value="3">Last 3 months</option>
            <option value="6" selected>Last 6 months</option>
            <option value="12">Last 12 months</option>
          </select>
        </div>
        <div class="chart-container chart-container--tall"><canvas id="trend-chart"></canvas></div>
      </div>

      <div class="card" style="margin-top:20px">
        <div class="dash-card-head" style="margin-bottom:6px;align-items:flex-start;flex-wrap:wrap">
          <div>
            <h2 style="margin-bottom:4px">Category Trend${pfTag}</h2>
            <p style="color:var(--text-muted);font-size:12px;margin:0">Cumulative spend by day of month — compare pace across months.</p>
          </div>
          <div style="display:flex;gap:8px;flex-wrap:wrap">
            <select id="cat-trend-cat" class="tx-filter-select-panel" style="width:auto">
              ${sortedCats.map(c => `<option value="${c}" ${c === defaultCat ? 'selected' : ''}>${c}</option>`).join('')}
            </select>
            <select id="cat-trend-months" class="tx-filter-select-panel" style="width:auto">
              <option value="3">Last 3 months</option>
              <option value="6" selected>Last 6 months</option>
              <option value="12">Last 12 months</option>
            </select>
          </div>
        </div>
        <div class="chart-container chart-container--tall" style="margin-top:14px"><canvas id="cat-trend-chart"></canvas></div>
      </div>

      <div class="card" style="margin-top:20px">
        <div class="dash-card-head" style="margin-bottom:16px">
          <h2 style="margin-bottom:0">Spending Heatmap${pfTag}</h2>
          <select id="heatmap-year" class="tx-filter-select-panel" style="width:auto">
            ${years.map(y => `<option value="${y}" ${y === currentYear ? 'selected' : ''}>${y}</option>`).join('')}
          </select>
        </div>
        <div id="heatmap-container"></div>
      </div>

      <div class="card" style="margin-top:20px">
        <div class="dash-card-head" style="margin-bottom:16px">
          <h2 style="margin-bottom:0">Top Payees — Details${pfTag}</h2>
        </div>
        <div id="payee-table"></div>
      </div>
    `;

    document.getElementById('chart-month').addEventListener('change', () => {
      this.loadCharts();
      this.loadCategoryByPerson();
    });
    document.getElementById('trend-months').addEventListener('change', () => this.loadTrend());
    document.getElementById('heatmap-year').addEventListener('change', () => this.loadHeatmap());
    document.getElementById('cat-trend-cat')?.addEventListener('change', () => this.loadCategoryTrend());
    document.getElementById('cat-trend-months')?.addEventListener('change', () => this.loadCategoryTrend());
    document.getElementById('hh-range')?.addEventListener('change', () => this.loadPersonMonthly());
    // Re-render just the filterable charts; the household split is the
    // whole household by design, so it stays put.
    bindPersonFilter(() => this.onPersonFilterChange());
    this.updateFilterTags();

    if (multi) await Promise.all([this.loadPersonMonthly(), this.loadCategoryByPerson()]);
    await this.loadCharts();
    await this.loadTrend();
    await this.loadHeatmap();
    await this.loadCategoryTrend();
  },

  // ── Household split (whole household, one series per person + Shared) ──

  // Month labels for the household range: every month in the window (so a
  // month with no income still shows as a gap), plus any month the server
  // returned that falls outside it.
  rangeMonths(range, rows) {
    const now = new Date();
    const count = range === 'ytd' ? now.getMonth() + 1 : Math.max(1, parseInt(range) || 6);
    const list = [];
    for (let i = count - 1; i >= 0; i--) {
      const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
      list.push(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`);
    }
    rows.forEach(r => { if (r.month && !list.includes(r.month)) list.push(r.month); });
    return list.sort();
  },

  // Shared options for stacked person charts (vertical or horizontal).
  stackedOptions({ horizontal = false, onClick } = {}) {
    const money = v => '$' + Number(v).toLocaleString();
    const valueAxis = { stacked: true, beginAtZero: true, ticks: { color: '#9b938a', callback: money }, grid: { color: 'rgba(255,255,255,0.05)' } };
    const labelAxis = { stacked: true, ticks: { color: horizontal ? '#f4efe7' : '#9b938a', font: { size: 11 } }, grid: { display: false } };
    return {
      indexAxis: horizontal ? 'y' : 'x',
      responsive: true, maintainAspectRatio: false,
      interaction: { mode: 'index', intersect: false },
      onClick,
      plugins: {
        legend: { position: 'top', align: 'end', labels: { color: '#9b938a', font: { size: 11 }, boxWidth: 12, padding: 10 } },
        tooltip: {
          filter: item => item.raw > 0,
          callbacks: {
            label: ctx => ` ${ctx.dataset.label}: ${fmtCur(ctx.raw)}`,
            footer: items => items.length > 1 ? `Total: ${fmtCur(items.reduce((a, i) => a + (i.raw || 0), 0))}` : ''
          }
        }
      },
      scales: horizontal ? { x: valueAxis, y: labelAxis } : { x: labelAxis, y: valueAxis }
    };
  },

  // Swap a chart canvas for a muted message (or back) without losing the canvas.
  setEmpty(canvas, message) {
    const wrap = canvas.parentElement;
    let msg = wrap.querySelector('.chart-empty');
    if (!message) { if (msg) msg.remove(); canvas.style.display = ''; return; }
    const old = (typeof Chart.getChart === 'function' && Chart.getChart(canvas));
    if (old) { old.destroy(); this.charts = this.charts.filter(c => c !== old); }
    canvas.style.display = 'none';
    if (!msg) {
      msg = document.createElement('p');
      msg.className = 'chart-empty';
      msg.style.cssText = 'color:var(--text-muted);text-align:center;padding:24px 0;margin:0;font-size:13px';
      wrap.appendChild(msg);
    }
    msg.textContent = message;
  },

  async loadPersonMonthly() {
    const range = document.getElementById('hh-range')?.value || '6';
    const t = this.ticket('person-monthly');
    const qs = range === 'ytd' ? 'range=ytd' : `months=${encodeURIComponent(range)}`;
    const rows = await api(`/api/charts/person-monthly?${qs}`).catch(() => []);
    if (this.stale('person-monthly', t)) return;
    const labels = this.rangeMonths(range, rows);

    [
      { key: 'income', canvas: 'hh-income-chart', split: 'hh-income-split', empty: 'No income in this range.' },
      { key: 'expenses', canvas: 'hh-expense-chart', split: 'hh-expense-split', empty: 'No spending in this range.' }
    ].forEach(({ key, canvas: canvasId, split, empty }) => {
      const canvas = document.getElementById(canvasId);
      if (!canvas) return;
      const datasets = personDatasets(rows, labels, { valueKey: key });

      // Range total per person, as a split bar above the chart.
      const splitEl = document.getElementById(split);
      if (splitEl) {
        const totals = {};
        rows.forEach(r => { const id = r.person_id ?? 'shared'; totals[id] = (totals[id] || 0) + (r[key] || 0); });
        splitEl.innerHTML = splitBarHtml(Object.entries(totals).map(([id, value]) => ({ person_id: id === 'shared' ? null : Number(id), value })));
      }

      if (!datasets.length) { this.setEmpty(canvas, empty); return; }
      this.setEmpty(canvas, null);
      this.mountChart(canvas, {
        type: 'bar',
        data: { labels, datasets },
        options: this.stackedOptions({
          onClick: (evt, els) => {
            if (!els.length) return;
            const month = labels[els[0].index];
            showFilteredTransactions({ month, title: month, subtitle: 'All transactions this month' });
          }
        })
      });
      canvas.style.cursor = 'pointer';
    });
  },

  async loadCategoryByPerson() {
    const canvas = document.getElementById('hh-cat-chart');
    if (!canvas) return;
    const month = document.getElementById('chart-month')?.value;
    const t = this.ticket('category-by-person');
    const rows = await api(`/api/charts/category-by-person${month ? `?month=${encodeURIComponent(month)}` : ''}`).catch(() => []);
    if (this.stale('category-by-person', t)) return;
    const monthEl = document.getElementById('hh-cat-month');
    if (monthEl) monthEl.textContent = month ? ` · ${month}` : '';

    // Top 8 categories by household total.
    const totals = {};
    rows.forEach(r => { totals[r.category] = (totals[r.category] || 0) + (r.total || 0); });
    const cats = Object.keys(totals).sort((a, b) => totals[b] - totals[a]).slice(0, 8);
    const datasets = personDatasets(rows.filter(r => cats.includes(r.category)), cats, { labelKey: 'category', valueKey: 'total' });

    // Grow with the number of bars so labels never squash on mobile.
    const wrap = document.getElementById('hh-cat-wrap');
    if (wrap) wrap.style.height = cats.length ? `${Math.max(200, 60 + cats.length * 34)}px` : '';

    if (!datasets.length) { this.setEmpty(canvas, 'No spending this month.'); return; }
    this.setEmpty(canvas, null);
    const short = c => c.length > 22 ? c.slice(0, 22) + '…' : c;
    this.mountChart(canvas, {
      type: 'bar',
      data: { labels: cats.map(short), datasets },
      options: this.stackedOptions({
        horizontal: true,
        onClick: (evt, els) => {
          if (!els.length) return;
          const category = cats[els[0].index];
          showFilteredTransactions({
            category, month,
            title: category, subtitle: `Transactions in ${month}`
          });
        }
      })
    });
    canvas.style.cursor = 'pointer';
  },

  async loadCharts() {
    const month = document.getElementById('chart-month')?.value;
    if (!month) return;

    const t = this.ticket('month-charts');
    const [byPayee, byCategory] = await Promise.all([
      api(`/api/charts/monthly-by-payee?month=${month}${personQS()}`),
      api(`/api/charts/category-breakdown?month=${month}${personQS()}`)
    ]);
    if (this.stale('month-charts', t)) return;

    // Payee bar chart
    const payeeCtx = document.getElementById('payee-chart');
    if (payeeCtx) {
      const existing = this.charts.find(c => c.canvas.id === 'payee-chart');
      if (existing) { existing.destroy(); this.charts = this.charts.filter(c => c !== existing); }

      const labels = byPayee.map(p => p.payee.length > 20 ? p.payee.slice(0, 20) + '…' : p.payee);
      const data = byPayee.map(p => Math.abs(p.total));
      const colors = data.map((_, i) => `hsl(${220 + i * 18}, 70%, 60%)`);

      const chart = new Chart(payeeCtx, {
        type: 'bar',
        data: {
          labels,
          datasets: [{ label: 'Spending ($)', data, backgroundColor: colors, borderRadius: 4 }]
        },
        options: {
          indexAxis: 'y',
          responsive: true, maintainAspectRatio: false,
          onClick: (evt, els) => {
            if (!els.length) return;
            const p = byPayee[els[0].index];
            showFilteredTransactions({
              payee: p.payee, month,
              title: p.payee,
              subtitle: `Transactions in ${month}`
            });
          },
          plugins: {
            legend: { display: false },
            tooltip: { callbacks: { label: ctx => ' $' + ctx.raw.toLocaleString('en-US', { minimumFractionDigits: 2 }) } }
          },
          scales: {
            x: { ticks: { color: '#9b938a', callback: v => '$' + v.toLocaleString() }, grid: { color: 'rgba(255,255,255,0.05)' } },
            y: { ticks: { color: '#f4efe7', font: { size: 11 } }, grid: { display: false } }
          }
        }
      });
      payeeCtx.style.cursor = 'pointer';
      this.charts.push(chart);
    }

    // Category donut chart
    const catCtx = document.getElementById('category-chart');
    if (catCtx) {
      const existing = this.charts.find(c => c.canvas.id === 'category-chart');
      if (existing) { existing.destroy(); this.charts = this.charts.filter(c => c !== existing); }

      const palette = ['#5e8bff','#9b7bff','#22d3ee','#fbbf24','#ff8c6b','#60a5fa','#f472b6','#57cf8e','#fb923c','#c084fc'];
      const chart = new Chart(catCtx, {
        type: 'doughnut',
        data: {
          labels: byCategory.map(c => c.category),
          datasets: [{
            data: byCategory.map(c => c.total),
            backgroundColor: byCategory.map((_, i) => palette[i % palette.length]),
            borderWidth: 0,
            borderRadius: 4,
            spacing: 2,
            hoverOffset: 6
          }]
        },
        options: {
          responsive: true, maintainAspectRatio: false,
          cutout: '68%',
          onClick: (evt, els) => {
            if (!els.length) return;
            const c = byCategory[els[0].index];
            showFilteredTransactions({
              category: c.category, month,
              title: c.category || 'Uncategorized',
              subtitle: `Transactions in ${month}`
            });
          },
          plugins: {
            legend: { position: 'right', labels: { color: '#9b938a', font: { size: 11 }, padding: 12 } },
            tooltip: { callbacks: { label: ctx => ` ${ctx.label}: $${ctx.raw.toLocaleString('en-US', { minimumFractionDigits: 2 })}` } }
          }
        }
      });
      catCtx.style.cursor = 'pointer';
      this.charts.push(chart);
    }

    // Payee table
    const tbl = document.getElementById('payee-table');
    if (tbl) {
      if (byPayee.length === 0) {
        tbl.innerHTML = '<p style="color:var(--text-muted);text-align:center;padding:24px 0;margin:0">No expense data for this month.</p>';
      } else {
        const total = byPayee.reduce((s, p) => s + Math.abs(p.total), 0);
        tbl.innerHTML = `
          <div class="stats-grid" style="margin-bottom:16px">
            <div class="stat-card">
              <div style="color:var(--text-muted);font-size:12px;margin-bottom:4px">Total Spend</div>
              <div style="font-size:22px;font-weight:600;color:var(--text)">$${total.toLocaleString('en-US', { minimumFractionDigits: 2 })}</div>
            </div>
            <div class="stat-card">
              <div style="color:var(--text-muted);font-size:12px;margin-bottom:4px">Payees</div>
              <div style="font-size:22px;font-weight:600;color:var(--text)">${byPayee.length}</div>
            </div>
          </div>
          <div class="table-wrap">
            <table class="payee-detail-table">
              <thead><tr><th>Payee</th><th style="text-align:right">Txns</th><th style="text-align:right">Total</th><th class="hide-mobile">Share</th></tr></thead>
              <tbody>
                ${byPayee.map(p => {
                  const pct = total > 0 ? (Math.abs(p.total) / total * 100).toFixed(1) : 0;
                  return `<tr data-payee-trend="${escHtml(p.payee)}" style="cursor:pointer" title="Click to view trend">
                    <td data-label="Payee">${escHtml(p.payee)} <span style="color:var(--accent);font-size:11px;opacity:0.7">📈</span></td>
                    <td data-label="Txns" style="text-align:right;color:var(--text-muted)">${p.count}</td>
                    <td data-label="Total" style="text-align:right"><span class="amount-negative">$${Math.abs(p.total).toLocaleString('en-US', { minimumFractionDigits: 2 })}</span></td>
                    <td data-label="Share" class="hide-mobile">
                      <div style="display:flex;align-items:center;gap:8px">
                        <div style="flex:1;height:6px;background:var(--surface2);border-radius:3px;overflow:hidden;min-width:60px">
                          <div style="width:${pct}%;height:100%;background:var(--accent);border-radius:3px"></div>
                        </div>
                        <span style="color:var(--text-muted);font-size:11px;min-width:36px">${pct}%</span>
                      </div>
                    </td>
                  </tr>`;
                }).join('')}
              </tbody>
            </table>
          </div>
        `;
        tbl.querySelectorAll('tr[data-payee-trend]').forEach(row => {
          row.addEventListener('click', () => showPayeeTrend(row.dataset.payeeTrend));
        });
      }
    }
  },

  async loadHeatmap() {
    const year = document.getElementById('heatmap-year')?.value || new Date().getFullYear();
    const t = this.ticket('heatmap');
    const data = await api(`/api/charts/spending-heatmap?year=${year}${personQS()}`);
    if (this.stale('heatmap', t)) return;
    const container = document.getElementById('heatmap-container');
    if (!container) return;

    const dayMap = {};
    data.forEach(r => { dayMap[r.date] = +r.total; });

    const amounts = Object.values(dayMap);

    // Percentile thresholds so one big outlier doesn't compress all other days
    const sorted = [...amounts].sort((a, b) => a - b);
    const pct = p => sorted[Math.max(0, Math.floor(sorted.length * p) - 1)] ?? 0;
    const thresholds = [pct(0.4), pct(0.6), pct(0.75), pct(0.9)];

    // Light red → dark red: more spending = darker
    const palette = ['#fecaca', '#ff8c6b', '#ef4444', '#dc2626', '#7f1d1d'];
    const getColor = amount => {
      if (!amount) return null;
      if (amount <= thresholds[0]) return palette[0];
      if (amount <= thresholds[1]) return palette[1];
      if (amount <= thresholds[2]) return palette[2];
      if (amount <= thresholds[3]) return palette[3];
      return palette[4];
    };

    const pad2 = n => String(n).padStart(2, '0');
    const toDateStr = d => `${d.getFullYear()}-${pad2(d.getMonth()+1)}-${pad2(d.getDate())}`;

    // Start grid from the Sunday on or before Jan 1
    const jan1 = new Date(+year, 0, 1);
    const dec31 = new Date(+year, 11, 31);
    const gridStart = new Date(jan1);
    gridStart.setDate(gridStart.getDate() - gridStart.getDay());

    const weeks = [];
    let cur = new Date(gridStart);
    while (cur <= dec31) {
      const week = [];
      for (let d = 0; d < 7; d++) { week.push(new Date(cur)); cur.setDate(cur.getDate() + 1); }
      weeks.push(week);
    }

    const MONTHS = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
    const DAYS   = ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'];

    const monthLabels = weeks.map((week, wi) => {
      const inYear = week.find(d => d.getFullYear() === +year);
      if (!inYear) return '';
      if (wi === 0) return MONTHS[inYear.getMonth()];
      const prev = weeks[wi-1].find(d => d.getFullYear() === +year);
      return (!prev || inYear.getMonth() !== prev.getMonth()) ? MONTHS[inYear.getMonth()] : '';
    });

    let html = '<div class="heatmap-scroll"><table class="heatmap-table"><thead><tr><th style="width:28px"></th>';
    weeks.forEach((_, wi) => { html += `<th class="heatmap-month-label">${monthLabels[wi]}</th>`; });
    html += '</tr></thead><tbody>';

    for (let di = 0; di < 7; di++) {
      const showLabel = di === 1 || di === 3 || di === 5;
      html += `<tr><td class="heatmap-day-label">${showLabel ? DAYS[di] : ''}</td>`;
      weeks.forEach(week => {
        const date = week[di];
        const inYear = date.getFullYear() === +year;
        const ds = toDateStr(date);
        const amt = dayMap[ds] || 0;
        const bg = inYear ? (getColor(amt) || 'var(--surface2)') : 'transparent';
        const attrs = inYear ? `data-date="${ds}" data-amount="${amt.toFixed(2)}"` : '';
        html += `<td><div class="heatmap-cell${inYear ? ' heatmap-cell--active' : ''}" style="background:${bg}" ${attrs}></div></td>`;
      });
      html += '</tr>';
    }

    html += '</tbody></table></div>';
    html += `<div class="heatmap-legend">
      <span class="heatmap-legend-label">Less</span>
      <div class="heatmap-cell" style="background:var(--surface2)"></div>
      ${palette.map(c => `<div class="heatmap-cell" style="background:${c}"></div>`).join('')}
      <span class="heatmap-legend-label">More</span>
    </div>`;

    container.innerHTML = html;

    // Floating tooltip
    let tip = document.getElementById('heatmap-tip');
    if (!tip) {
      tip = document.createElement('div');
      tip.id = 'heatmap-tip';
      tip.className = 'heatmap-tooltip-fixed';
      document.body.appendChild(tip);
    }

    // The container outlives reloads (year / person filter), so bind once —
    // otherwise each reload stacks another click handler and opens N modals.
    if (container.dataset.bound) return;
    container.dataset.bound = '1';

    container.addEventListener('mouseover', e => {
      const cell = e.target.closest('.heatmap-cell--active');
      if (!cell) { tip.style.display = 'none'; return; }
      const amt = parseFloat(cell.dataset.amount);
      const [yr, mo, dy] = cell.dataset.date.split('-').map(Number);
      const label = new Date(yr, mo-1, dy).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
      tip.textContent = `${label} — ${amt > 0 ? '$' + amt.toFixed(2) : 'No spending'}`;
      tip.style.display = 'block';
    });
    container.addEventListener('mousemove', e => {
      tip.style.left = (e.clientX + 14) + 'px';
      tip.style.top  = (e.clientY - 38) + 'px';
    });
    container.addEventListener('mouseleave', () => { tip.style.display = 'none'; });

    container.addEventListener('click', e => {
      const cell = e.target.closest('.heatmap-cell--active');
      if (!cell) return;
      const ds = cell.dataset.date;
      const [yr, mo, dy] = ds.split('-').map(Number);
      const label = new Date(yr, mo-1, dy).toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });
      showFilteredTransactions({
        date: ds,
        title: label,
        subtitle: 'Transactions on this day'
      });
    });
  },

  async loadCategoryTrend() {
    const category = document.getElementById('cat-trend-cat')?.value;
    const monthsBack = parseInt(document.getElementById('cat-trend-months')?.value || 6);
    const canvas = document.getElementById('cat-trend-chart');
    if (!canvas) return;

    const existing = this.charts.find(c => c.canvas.id === 'cat-trend-chart');
    if (existing) { existing.destroy(); this.charts = this.charts.filter(c => c !== existing); }

    if (!category) {
      const ctx = canvas.getContext('2d');
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      return;
    }

    const t = this.ticket('cat-trend');
    const rows = await api(`/api/charts/category-trend?category=${encodeURIComponent(category)}&months=${monthsBack}${personQS()}`);
    if (this.stale('cat-trend', t)) return;

    // Group rows by month, then build a cumulative-by-day array for each month
    const byMonth = {};
    rows.forEach(r => {
      if (!byMonth[r.month]) byMonth[r.month] = {};
      byMonth[r.month][r.day] = (byMonth[r.month][r.day] || 0) + r.total;
    });

    // Always show the last N months even if empty, so user sees missing-data gaps
    const monthList = [];
    const now = new Date();
    for (let i = monthsBack - 1; i >= 0; i--) {
      const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
      monthList.push(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`);
    }

    const colors = ['#94a3b8', '#7da0ff', '#9b7bff', '#22d3ee', '#fbbf24', '#ff8c6b', '#60a5fa', '#f472b6', '#57cf8e', '#fb923c', '#c084fc', '#e879f9'];
    const datasets = monthList.map((m, idx) => {
      const isCurrent = idx === monthList.length - 1;
      const dayData = byMonth[m] || {};
      const [yr, mo] = m.split('-').map(Number);
      const daysInMonth = new Date(yr, mo, 0).getDate();
      const cumulative = [];
      let running = 0;
      for (let d = 1; d <= daysInMonth; d++) {
        running += dayData[d] || 0;
        cumulative.push(running);
      }
      // pad to 31 with nulls so the X-axis is consistent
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
        _month: m
      };
    });

    this.mountChart(canvas, {
      type: 'line',
      data: {
        labels: Array.from({ length: 31 }, (_, i) => i + 1),
        datasets
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        interaction: { mode: 'index', intersect: false },
        onClick: (evt, els) => {
          if (!els.length) return;
          const m = datasets[els[0].datasetIndex]._month;
          showFilteredTransactions({
            category, month: m,
            title: `${category} — ${m}`,
            subtitle: 'All transactions this month'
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
  },

  async loadTrend() {
    const months = document.getElementById('trend-months')?.value || 6;
    const t = this.ticket('trend');
    const raw = await api(`/api/charts/spending-trend?months=${months}${personQS()}`);
    if (this.stale('trend', t)) return;
    // Fill months with no rows (common under a person filter — e.g. before
    // someone started earning) with zeros so the x-axis keeps the full range.
    const byMonth = Object.fromEntries(raw.map(r => [r.month, r]));
    const trend = this.rangeMonths(String(months), raw).map(m => byMonth[m] || { month: m, income: 0, expenses: 0 });

    const trendCtx = document.getElementById('trend-chart');
    if (!trendCtx) return;
    const existing = this.charts.find(c => c.canvas.id === 'trend-chart');
    if (existing) { existing.destroy(); this.charts = this.charts.filter(c => c !== existing); }

    const chart = new Chart(trendCtx, {
      type: 'bar',
      data: {
        labels: trend.map(t => t.month),
        datasets: [
          { label: 'Income', data: trend.map(t => t.income), backgroundColor: 'rgba(52,211,153,0.6)', borderColor: '#57cf8e', borderWidth: 2, borderRadius: 4 },
          { label: 'Expenses', data: trend.map(t => t.expenses), backgroundColor: 'rgba(248,113,113,0.6)', borderColor: '#ff8c6b', borderWidth: 2, borderRadius: 4 }
        ]
      },
      options: {
        responsive: true, maintainAspectRatio: false,
        onClick: (evt, els) => {
          if (!els.length) return;
          const month = trend[els[0].index].month;
          showFilteredTransactions({
            month,
            title: month,
            subtitle: 'All transactions this month'
          });
        },
        plugins: {
          legend: { labels: { color: '#9b938a' } },
          tooltip: { callbacks: { label: ctx => ` ${ctx.dataset.label}: $${ctx.raw.toLocaleString('en-US', { minimumFractionDigits: 2 })}` } }
        },
        scales: {
          x: { ticks: { color: '#9b938a' }, grid: { color: 'rgba(255,255,255,0.05)' } },
          y: { ticks: { color: '#9b938a', callback: v => '$' + v.toLocaleString() }, grid: { color: 'rgba(255,255,255,0.05)' } }
        }
      }
    });
    trendCtx.style.cursor = 'pointer';
    this.charts.push(chart);
  }
};
