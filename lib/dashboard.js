import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import { readAllFinanceData, DATA_DIR, VAULT_FINANCE_DIR } from './writer.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const OUTPUT_DIR = join(__dirname, '..', 'output');
const CHART_LIB_PATH = join(__dirname, '..', 'node_modules', 'chart.js', 'dist', 'chart.umd.min.js');

/**
 * Serialize a value for embedding inside a <script> block.
 *
 * Plain JSON.stringify is unsafe here: a string containing "</script>" would
 * close the block early, and U+2028/U+2029 are literal line terminators in
 * JavaScript source. Escaping these as \u sequences keeps the output valid
 * JSON while making it inert as markup.
 */
function jsonForScript(value) {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

/**
 * Read the charting library to inline into the dashboard.
 *
 * The dashboard displays full net worth, so the page loads nothing over the
 * network — no CDN script, no webfont. Everything ships inside the HTML file.
 */
function readChartLibrary() {
  if (!existsSync(CHART_LIB_PATH)) {
    throw new Error(
      'Charting library not found. Run `npm install` before generating the dashboard.\n' +
      `  Expected: ${CHART_LIB_PATH}`
    );
  }
  return readFileSync(CHART_LIB_PATH, 'utf-8');
}

/**
 * Read budget targets from the vault.
 */
function readBudgetTargets() {
  const filePath = join(VAULT_FINANCE_DIR, 'budget-targets.md');
  if (!existsSync(filePath)) return {};

  const content = readFileSync(filePath, 'utf-8');
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!match) return {};

  const targets = {};
  for (const line of match[1].split(/\r?\n/)) {
    const colonIdx = line.indexOf(':');
    if (colonIdx === -1) continue;
    const key = line.slice(0, colonIdx).trim();
    const value = line.slice(colonIdx + 1).trim();
    if (key !== 'type' && /^-?\d+(\.\d+)?$/.test(value)) {
      targets[key] = parseFloat(value);
    }
  }
  return targets;
}

/**
 * Read net worth history from data file.
 */
function readNetWorthHistory() {
  const historyPath = join(DATA_DIR, 'networth-history.json');
  if (!existsSync(historyPath)) return [];
  try {
    return JSON.parse(readFileSync(historyPath, 'utf-8'));
  } catch {
    return [];
  }
}

/**
 * Get current year-month string.
 */
function getCurrentYearMonth() {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
}

/**
 * Generate the HTML dashboard from vault data.
 */
export function generateDashboard() {
  if (!existsSync(OUTPUT_DIR)) mkdirSync(OUTPUT_DIR, { recursive: true });

  const { monthlyNotes, accountNotes } = readAllFinanceData();
  const budgetTargets = readBudgetTargets();
  const networthHistory = readNetWorthHistory();
  const currentMonth = getCurrentYearMonth();

  // --- Aggregate data ---
  const EXCLUDED_CATEGORIES = new Set(['transfers', 'mortgage']);

  // Current month spending by category
  const currentCategories = monthlyNotes
    .filter(n => n.type === 'category-monthly' && n.date === currentMonth && !EXCLUDED_CATEGORIES.has(n.category))
    .reduce((acc, n) => {
      acc[n.category] = (acc[n.category] || 0) + (n.amount || 0);
      return acc;
    }, {});

  // All-time monthly summaries for cash flow
  const monthlySummaries = monthlyNotes
    .filter(n => n.type === 'monthly-summary')
    .reduce((acc, n) => {
      if (!acc[n.date]) acc[n.date] = { income: 0, expenses: 0 };
      acc[n.date].income += n.income || 0;
      acc[n.date].expenses += n.expenses || 0;
      return acc;
    }, {});

  // Net worth from accounts
  const assets = accountNotes
    .filter(n => n['account-type'] === 'asset')
    .reduce((sum, n) => sum + (n.balance || 0), 0);
  const liabilities = accountNotes
    .filter(n => n['account-type'] === 'liability')
    .reduce((sum, n) => sum + Math.abs(n.balance || 0), 0);
  const netWorth = assets - liabilities;

  const liquidAssets = accountNotes
    .filter(n => n['account-type'] === 'asset' && !n.registered)
    .reduce((sum, n) => sum + (n.balance || 0), 0);
  const liquidNetWorth = liquidAssets - liabilities;

  // Asset breakdown by category
  const assetsByCategory = {};
  for (const a of accountNotes.filter(n => n['account-type'] === 'asset')) {
    const cat = a.category || 'other';
    assetsByCategory[cat] = (assetsByCategory[cat] || 0) + (a.balance || 0);
  }

  // Liability breakdown
  const liabilitiesByAccount = accountNotes
    .filter(n => n['account-type'] === 'liability')
    .map(a => ({ name: a.name || a.file, balance: Math.abs(a.balance || 0) }))
    .sort((a, b) => b.balance - a.balance);

  // Net worth delta (vs previous snapshot)
  let nwDelta = null;
  if (networthHistory.length >= 2) {
    const prev = networthHistory[networthHistory.length - 2];
    nwDelta = netWorth - prev.netWorth;
  }

  // Budget comparison data
  const budgetData = [];
  const allCategories = new Set([...Object.keys(currentCategories), ...Object.keys(budgetTargets)]);
  for (const cat of allCategories) {
    if (cat === 'type' || EXCLUDED_CATEGORIES.has(cat)) continue;
    budgetData.push({
      category: cat,
      actual: currentCategories[cat] || 0,
      target: budgetTargets[cat] || 0,
    });
  }
  budgetData.sort((a, b) => b.actual - a.actual);

  // Cash flow timeline (last 6 months)
  const sortedMonths = Object.keys(monthlySummaries).sort().slice(-6);
  const cashFlowData = sortedMonths.map(m => ({
    month: m,
    income: monthlySummaries[m].income,
    expenses: monthlySummaries[m].expenses,
  }));

  // Spending breakdown for donut chart
  const spendingBreakdown = Object.entries(currentCategories)
    .sort((a, b) => b[1] - a[1]);

  // Sort accounts: assets first (largest first), then liabilities (largest abs first)
  const sortedAccounts = [
    ...accountNotes.filter(a => a['account-type'] === 'asset').sort((a, b) => (b.balance || 0) - (a.balance || 0)),
    ...accountNotes.filter(a => a['account-type'] === 'liability').sort((a, b) => Math.abs(b.balance || 0) - Math.abs(a.balance || 0)),
  ];

  // --- Generate HTML ---
  const html = buildHTML({
    chartLibrary: readChartLibrary(),
    currentMonth,
    budgetData,
    cashFlowData,
    spendingBreakdown,
    netWorth,
    liquidNetWorth,
    assets,
    liabilities,
    nwDelta,
    assetsByCategory,
    liabilitiesByAccount,
    networthHistory,
    accountNotes: sortedAccounts,
  });

  writeFileSync(join(OUTPUT_DIR, 'dashboard.html'), html);
}

function buildHTML(data) {
  const {
    chartLibrary, currentMonth, budgetData, cashFlowData, spendingBreakdown,
    netWorth, liquidNetWorth, assets, liabilities, nwDelta,
    assetsByCategory, liabilitiesByAccount, networthHistory, accountNotes,
  } = data;

  const escapeHTML = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const fmtCAD = (n) => `$${Math.abs(n).toLocaleString('en-CA', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  const fmtSigned = (n) => `${n >= 0 ? '+' : '-'}$${Math.abs(n).toLocaleString('en-CA', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

  const categoryColors = [
    '#818cf8', '#a78bfa', '#c084fc', '#e879f9',
    '#f472b6', '#fb923c', '#fbbf24', '#34d399',
    '#22d3ee', '#60a5fa', '#f87171', '#4ade80',
  ];

  // Asset category labels and colors
  const assetCatLabels = { checking: 'Checking', savings: 'Savings', investment: 'Investments' };
  // Modified for motivation: Investments get a vibrant "growth" emerald, savings a solid blue, checking a sharp cyan
  const assetCatColors = { checking: '#06b6d4', savings: '#3b82f6', investment: '#10b981' };

  const deltaHtml = nwDelta !== null
    ? `<div class="nw-delta ${nwDelta >= 0 ? 'up' : 'down'}">${nwDelta >= 0 ? '▲' : '▼'} ${fmtSigned(nwDelta)} since last snapshot</div>`
    : `<div class="nw-delta neutral">First snapshot — trend starts building from here</div>`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Ledger — Net Worth Dashboard</title>
  <script>${chartLibrary}</script>
  <style>
    :root {
      --bg: #0a0a0f;
      --surface: #141420;
      --surface-alt: #1c1c2e;
      --border: #262640;
      --text: #e8e8f0;
      --text-muted: #7878a0;
      --accent: #818cf8;
      --accent-glow: rgba(129, 140, 248, 0.15);
      --green: #34d399;
      --green-muted: rgba(52, 211, 153, 0.12);
      --red: #f87171;
      --red-muted: rgba(248, 113, 113, 0.12);
      --yellow: #fbbf24;
    }

    * { margin: 0; padding: 0; box-sizing: border-box; }

    body {
      font-family: 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', system-ui, sans-serif;
      background: var(--bg);
      color: var(--text);
      line-height: 1.5;
      padding: 32px;
      max-width: 1200px;
      margin: 0 auto;
    }

    /* --- Hero Section --- */
    .hero {
      text-align: center;
      padding: 48px 24px;
      margin-bottom: 32px;
      background: linear-gradient(135deg, var(--surface) 0%, var(--surface-alt) 100%);
      border: 1px solid var(--border);
      border-radius: 20px;
      position: relative;
      overflow: hidden;
    }

    .hero::before {
      content: '';
      position: absolute;
      top: -50%;
      left: -50%;
      width: 200%;
      height: 200%;
      background: radial-gradient(ellipse at center, var(--accent-glow) 0%, transparent 60%);
      pointer-events: none;
    }

    .hero-label {
      font-size: 0.8rem;
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: 0.15em;
      color: var(--accent);
      margin-bottom: 12px;
      position: relative;
    }

    .hero-number {
      font-size: 4rem;
      font-weight: 800;
      font-variant-numeric: tabular-nums;
      line-height: 1.1;
      position: relative;
      animation: fadeIn 0.6s ease-out;
    }

    .hero-number.positive { color: var(--green); }
    .hero-number.negative { color: var(--text); }

    .nw-delta {
      font-size: 0.9rem;
      font-weight: 500;
      margin-top: 12px;
      position: relative;
    }

    .nw-delta.up { color: var(--green); }
    .nw-delta.down { color: var(--red); }
    .nw-delta.neutral { color: var(--text-muted); }

    @keyframes fadeIn {
      from { opacity: 0; transform: translateY(12px); }
      to { opacity: 1; transform: translateY(0); }
    }

    /* --- Cards --- */
    .grid-3 {
      display: grid;
      grid-template-columns: repeat(3, 1fr);
      gap: 16px;
      margin-bottom: 24px;
    }

    .card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 14px;
      padding: 20px 24px;
    }

    .card h2 {
      font-size: 0.7rem;
      text-transform: uppercase;
      letter-spacing: 0.08em;
      color: var(--text-muted);
      font-weight: 600;
      margin-bottom: 8px;
    }

    .card-value {
      font-size: 1.75rem;
      font-weight: 700;
      font-variant-numeric: tabular-nums;
    }

    .card-value.green { color: var(--green); }
    .card-value.red { color: var(--red); }
    .card-value.muted { color: var(--text-muted); }

    .card-sub {
      font-size: 0.75rem;
      color: var(--text-muted);
      margin-top: 4px;
    }

    /* --- Chart Containers --- */
    .chart-box {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 14px;
      padding: 24px;
      margin-bottom: 20px;
    }

    .chart-box h2 {
      font-size: 0.9rem;
      font-weight: 600;
      margin-bottom: 16px;
      color: var(--text);
    }

    .chart-row {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 20px;
      margin-bottom: 20px;
    }

    /* --- Accounts Table --- */
    .accounts-table {
      width: 100%;
      border-collapse: collapse;
      font-size: 0.85rem;
    }

    .accounts-table th {
      text-align: left;
      color: var(--text-muted);
      font-weight: 500;
      padding: 10px 14px;
      border-bottom: 1px solid var(--border);
      font-size: 0.7rem;
      text-transform: uppercase;
      letter-spacing: 0.06em;
    }

    .accounts-table td {
      padding: 12px 14px;
      border-bottom: 1px solid var(--border);
    }

    .accounts-table tr:last-child td { border-bottom: none; }

    .accounts-table tr:hover { background: var(--surface-alt); }

    .tag {
      display: inline-block;
      padding: 3px 10px;
      border-radius: 6px;
      font-size: 0.7rem;
      font-weight: 600;
      letter-spacing: 0.02em;
    }

    .tag-asset { background: var(--green-muted); color: var(--green); }
    .tag-liability { background: var(--red-muted); color: var(--red); }

    .footer {
      text-align: center;
      color: var(--text-muted);
      font-size: 0.7rem;
      margin-top: 32px;
      padding-top: 16px;
      border-top: 1px solid var(--border);
    }

    @media (max-width: 768px) {
      body { padding: 16px; }
      .grid-3 { grid-template-columns: 1fr; }
      .chart-row { grid-template-columns: 1fr; }
      .hero-number { font-size: 2.5rem; }
    }
  </style>
</head>
<body>

  <!-- Hero: Net Worth -->
  <div class="hero">
    <div class="hero-label">Net Worth</div>
    <div class="hero-number ${netWorth >= 0 ? 'positive' : 'negative'}">${netWorth < 0 ? '-' : ''}${fmtCAD(netWorth)}</div>
    ${deltaHtml}
  </div>

  <!-- Summary Cards -->
  <div class="grid-3">
    <div class="card">
      <h2>Total Assets</h2>
      <div class="card-value green">${fmtCAD(assets)}</div>
    </div>
    <div class="card">
      <h2>Total Liabilities</h2>
      <div class="card-value red">${fmtCAD(liabilities)}</div>
    </div>
    <div class="card">
      <h2>Liquid Net Worth</h2>
      <div class="card-value muted">${liquidNetWorth < 0 ? '-' : ''}${fmtCAD(liquidNetWorth)}</div>
      <div class="card-sub">Excludes registered accounts (RRSP, LIRA, RESP)</div>
    </div>
  </div>

  <!-- Net Worth Trend -->
  <div class="chart-box">
    <h2>Net Worth Over Time</h2>
    <canvas id="networthTrendChart" height="80"></canvas>
  </div>

  <!-- Asset Breakdown + Liabilities -->
  <div class="chart-row">
    <div class="chart-box">
      <h2>Assets by Category</h2>
      <canvas id="assetBreakdownChart"></canvas>
    </div>
    <div class="chart-box">
      <h2>Liabilities</h2>
      <canvas id="liabilityChart"></canvas>
    </div>
  </div>

  <!-- Cash Flow + Spending -->
  <div class="chart-row">
    <div class="chart-box">
      <h2>Cash Flow (Last 6 Months)</h2>
      <canvas id="cashFlowChart"></canvas>
    </div>
    <div class="chart-box">
      <h2>Spending Breakdown — ${currentMonth}</h2>
      <canvas id="donutChart"></canvas>
    </div>
  </div>

  <!-- Accounts Table -->
  <div class="chart-box">
    <h2>All Accounts</h2>
    <table class="accounts-table">
      <thead>
        <tr>
          <th>Account</th>
          <th>Type</th>
          <th>Institution</th>
          <th style="text-align:right">Balance</th>
          <th>As Of</th>
        </tr>
      </thead>
      <tbody>
        ${accountNotes.map(a => `
        <tr>
          <td>${escapeHTML(a.name || a.file)}</td>
          <td><span class="tag tag-${escapeHTML(a['account-type'])}">${escapeHTML(a['account-type'])}</span></td>
          <td>${escapeHTML(a.institution || '—')}</td>
          <td style="text-align:right; font-variant-numeric:tabular-nums; color:${a['account-type'] === 'liability' ? 'var(--red)' : 'var(--green)'}">${a['account-type'] === 'liability' ? '-' : ''}${fmtCAD(a.balance || 0)}</td>
          <td style="color:var(--text-muted)">${escapeHTML(a['as-of'] || '—')}</td>
        </tr>`).join('')}
      </tbody>
    </table>
  </div>

  <div class="footer">Ledger Dashboard • Generated ${new Date().toLocaleDateString('en-CA')} at ${new Date().toLocaleTimeString('en-CA', { hour: '2-digit', minute: '2-digit' })}</div>

  <script>
    Chart.defaults.color = '#7878a0';
    Chart.defaults.borderColor = '#262640';
    Chart.defaults.font.family = "-apple-system, BlinkMacSystemFont, 'Segoe UI', system-ui, sans-serif";

    const fmtCAD = (v) => '$' + Math.abs(v).toLocaleString('en-CA', { minimumFractionDigits: 0, maximumFractionDigits: 0 });

    // --- Net Worth Trend Line ---
    const nwHistory = ${jsonForScript(networthHistory)};
    if (nwHistory.length > 0) {
      new Chart(document.getElementById('networthTrendChart'), {
        type: 'line',
        data: {
          labels: nwHistory.map(h => h.date),
          datasets: [
            {
              label: 'Net Worth',
              data: nwHistory.map(h => h.netWorth),
              borderColor: '#818cf8',
              backgroundColor: 'rgba(129, 140, 248, 0.08)',
              borderWidth: 2.5,
              pointRadius: nwHistory.length < 20 ? 5 : 3,
              pointBackgroundColor: '#818cf8',
              pointBorderColor: '#141420',
              pointBorderWidth: 2,
              fill: true,
              tension: 0.3,
            },
            {
              label: 'Liquid Net Worth',
              data: nwHistory.map(h => h.liquidNetWorth),
              borderColor: '#4b5563',
              backgroundColor: 'transparent',
              borderWidth: 1.5,
              borderDash: [5, 5],
              pointRadius: 0,
              fill: false,
              tension: 0.3,
            }
          ]
        },
        options: {
          responsive: true,
          interaction: { intersect: false, mode: 'index' },
          plugins: {
            legend: { position: 'top', labels: { boxWidth: 12, padding: 16 } },
            tooltip: {
              callbacks: {
                label: (ctx) => ctx.dataset.label + ': ' + fmtCAD(ctx.parsed.y)
              }
            }
          },
          scales: {
            x: { grid: { display: false } },
            y: {
              grid: { color: '#1c1c2e' },
              ticks: { callback: (v) => fmtCAD(v) }
            }
          }
        }
      });
    }

    // --- Asset Breakdown Donut ---
    const assetCats = ${jsonForScript(Object.entries(assetsByCategory).map(([k, v]) => ({
      label: assetCatLabels[k] || k,
      value: Math.round(v * 100) / 100,
      color: assetCatColors[k] || '#60a5fa'
    })))};
    if (assetCats.length > 0) {
      new Chart(document.getElementById('assetBreakdownChart'), {
        type: 'doughnut',
        data: {
          labels: assetCats.map(c => c.label),
          datasets: [{
            data: assetCats.map(c => c.value),
            backgroundColor: assetCats.map(c => c.color),
            borderWidth: 0,
          }]
        },
        options: {
          responsive: true,
          cutout: '62%',
          plugins: {
            legend: { position: 'bottom', labels: { boxWidth: 10, padding: 14 } },
            tooltip: { callbacks: { label: (ctx) => ctx.label + ': ' + fmtCAD(ctx.parsed) } }
          }
        }
      });
    }

    // --- Liabilities Horizontal Bar ---
    const liabilities = ${jsonForScript(liabilitiesByAccount)};
    if (liabilities.length > 0) {
      new Chart(document.getElementById('liabilityChart'), {
        type: 'bar',
        data: {
          labels: liabilities.map(l => l.name),
          datasets: [{
            data: liabilities.map(l => l.balance),
            backgroundColor: '#e11d48',
            borderRadius: 6,
          }]
        },
        options: {
          indexAxis: 'y',
          responsive: true,
          plugins: {
            legend: { display: false },
            tooltip: { callbacks: { label: (ctx) => fmtCAD(ctx.parsed.x) } }
          },
          scales: {
            x: { grid: { display: false }, ticks: { callback: (v) => fmtCAD(v) } },
            y: { grid: { display: false } }
          }
        }
      });
    }

    // --- Cash Flow Grouped Bar ---
    const cashFlow = ${jsonForScript(cashFlowData)};
    if (cashFlow.length > 0) {
      new Chart(document.getElementById('cashFlowChart'), {
        type: 'bar',
        data: {
          labels: cashFlow.map(d => d.month),
          datasets: [
            {
              label: 'Income',
              data: cashFlow.map(d => d.income),
              backgroundColor: '#34d399',
              borderRadius: 4,
            },
            {
              label: 'Expenses',
              data: cashFlow.map(d => d.expenses),
              backgroundColor: '#f87171',
              borderRadius: 4,
            }
          ]
        },
        options: {
          responsive: true,
          plugins: {
            legend: { position: 'top', labels: { boxWidth: 10, padding: 14 } },
            tooltip: { callbacks: { label: (ctx) => ctx.dataset.label + ': ' + fmtCAD(ctx.parsed.y) } }
          },
          scales: {
            x: { grid: { display: false } },
            y: { grid: { color: '#1c1c2e' }, ticks: { callback: (v) => fmtCAD(v) } }
          }
        }
      });
    }

    // --- Spending Breakdown Donut ---
    const spending = ${jsonForScript(spendingBreakdown)};
    if (spending.length > 0) {
      new Chart(document.getElementById('donutChart'), {
        type: 'doughnut',
        data: {
          labels: spending.map(d => d[0]),
          datasets: [{
            data: spending.map(d => d[1]),
            backgroundColor: ${jsonForScript(categoryColors)}.slice(0, spending.length),
            borderWidth: 0,
          }]
        },
        options: {
          responsive: true,
          cutout: '62%',
          plugins: {
            legend: { position: 'bottom', labels: { boxWidth: 10, padding: 12 } },
            tooltip: { callbacks: { label: (ctx) => ctx.label + ': ' + fmtCAD(ctx.parsed) } }
          }
        }
      });
    }
  </script>
</body>
</html>`;
}
