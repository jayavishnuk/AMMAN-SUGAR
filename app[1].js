(() => {
  'use strict';

  const STORAGE_KEY = 'amman_sugars_v1_state';

  const BAG_OPTIONS = [
    { label: '1 kg Bag', weightKg: 1 },
    { label: '5 kg Bag', weightKg: 5 },
    { label: '10 kg Bag', weightKg: 10 },
    { label: '30 kg Bag', weightKg: 30 }
  ];

  const BAG_WEIGHT_MAP = Object.fromEntries(BAG_OPTIONS.map((b) => [b.label, b.weightKg]));

  const DEFAULT_STATE = {
    settings: {
      businessName: 'Amman Sugars',
      currency: '₹',
      salespersons: {
        p1: 'Person 1',
        p2: 'Person 2',
        p3: 'Person 3'
      }
    },
    stockIns: [],
    sales: [],
    expenses: []
  };

  let state = loadState();
  let currentView = 'dashboard';
  let activeWindow = 'all';
  let activeAccountsTab = 'daybook';

  // ---------- Utilities ----------
  function clone(obj) {
    return JSON.parse(JSON.stringify(obj));
  }

  function todayStr() {
    const d = new Date();
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  }

  function currentMonthStr() {
    return todayStr().slice(0, 7);
  }

  function uid(prefix) {
    return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
  }

  function esc(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function num(val) {
    const n = Number(val);
    return Number.isFinite(n) ? n : 0;
  }

  function getBagWeightKg(grade) {
    return BAG_WEIGHT_MAP[grade] || 1;
  }

  function calcTotalKg(records) {
    return records.reduce((sum, r) => sum + num(r.bags) * getBagWeightKg(r.grade), 0);
  }

  function fmtMoney(amount) {
    const c = state.settings.currency || '₹';
    const val = num(amount);
    const sign = val < 0 ? '-' : '';
    const abs = Math.abs(val);
    return `${sign}${c}${abs.toLocaleString(undefined, { minimumFractionDigits: 0, maximumFractionDigits: 2 })}`;
  }

  function fmtBags(bags) {
    const b = num(bags);
    const formatted = b.toLocaleString(undefined, { minimumFractionDigits: 0, maximumFractionDigits: 2 });
    return `${formatted} ${Math.abs(b) === 1 ? 'Bag' : 'Bags'}`;
  }

  function fmtKgVal(kg) {
    return `${num(kg).toLocaleString(undefined, { minimumFractionDigits: 0, maximumFractionDigits: 2 })} kg`;
  }

  function fmtBagsKg(bags, grade) {
    return `${fmtBags(bags)} (${fmtKgVal(num(bags) * getBagWeightKg(grade))})`;
  }

  function fmtDate(dateStr) {
    if (!dateStr) return '—';
    const [y, m, d] = dateStr.split('-').map(Number);
    if (!y || !m || !d) return dateStr;
    const dt = new Date(y, m - 1, d);
    return dt.toLocaleDateString(undefined, { day: '2-digit', month: 'short', year: 'numeric' });
  }

  function fmtMonthLabel(ym) {
    if (!ym) return '';
    const [y, m] = ym.split('-').map(Number);
    const dt = new Date(y, m - 1, 1);
    return dt.toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
  }

  function getPaymentStatus(total, paid) {
    const t = num(total);
    const p = Math.max(0, num(paid));
    const due = Math.max(0, t - p);
    if (due <= 0.01) {
      return { kind: 'paid', label: 'Full Paid', pct: 100, due: 0, paid: t };
    }
    if (p > 0.01) {
      const pct = t > 0 ? Math.min(99, Math.max(1, Math.round((p / t) * 100))) : 0;
      return { kind: 'partial', label: `Partial Paid (${pct}%)`, pct, due, paid: p };
    }
    return { kind: 'credit', label: 'Full Due (Unpaid)', pct: 0, due: t, paid: 0 };
  }

  function showToast(msg) {
    const el = document.getElementById('toast');
    el.textContent = msg;
    el.hidden = false;
    clearTimeout(showToast._timer);
    showToast._timer = setTimeout(() => {
      el.hidden = true;
    }, 2800);
  }

  // ---------- Persistence ----------
  function normalizeState(parsed) {
    parsed = parsed && typeof parsed === 'object' ? parsed : {};
    return {
      settings: {
        ...DEFAULT_STATE.settings,
        ...(parsed.settings || {}),
        salespersons: {
          ...DEFAULT_STATE.settings.salespersons,
          ...((parsed.settings && parsed.settings.salespersons) || {})
        }
      },
      stockIns: Array.isArray(parsed.stockIns) ? parsed.stockIns : [],
      sales: Array.isArray(parsed.sales) ? parsed.sales : [],
      expenses: Array.isArray(parsed.expenses) ? parsed.expenses : []
    };
  }

  function loadState() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      return raw ? normalizeState(JSON.parse(raw)) : clone(DEFAULT_STATE);
    } catch {
      return clone(DEFAULT_STATE);
    }
  }

  // Firebase cloud persistence. The local copy remains as a recovery cache.
  let cloudDb = null;
  let cloudAuth = null;
  let signedInUser = null;
  let cloudReady = false;
  let cloudUnsubscribe = null;
  let cloudWriteQueue = Promise.resolve();
  let lastRenderedCloudState = '';

  const CLOUD_COLLECTION = 'businesses/amman-sugar/data';
  const CLOUD_PARTS = ['settings', 'stockIns', 'sales', 'expenses'];

  function cloudCollection() {
    return cloudDb.collection(CLOUD_COLLECTION);
  }

  function setCloudMessage(message, isError = false) {
    const el = document.getElementById('authMessage');
    if (!el) return;
    el.textContent = message || '';
    el.classList.toggle('is-error', Boolean(isError));
  }

  function showAuthGate(show) {
    const gate = document.getElementById('firebaseAuthGate');
    if (gate) gate.hidden = !show;
  }

  function showCloudUser(user) {
    const label = document.getElementById('cloudUserLabel');
    const signOut = document.getElementById('cloudSignOutBtn');
    if (label) label.textContent = user ? `Cloud: ${user.email || 'Administrator'}` : 'Cloud: signed out';
    if (signOut) signOut.hidden = !user;
  }

  async function writeCloudState(snapshotState) {
    if (!cloudDb || !signedInUser) throw new Error('Please sign in before saving cloud data.');
    const batch = cloudDb.batch();
    const collection = cloudCollection();
    CLOUD_PARTS.forEach((part) => {
      batch.set(collection.doc(part), {
        value: snapshotState[part],
        updatedAt: firebase.firestore.FieldValue.serverTimestamp(),
        updatedBy: signedInUser.uid
      });
    });
    await batch.commit();
  }

  function saveState() {
    // Always keep a local recovery copy, then queue a cloud write when signed in.
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    } catch (err) {
      console.warn('Could not update local recovery copy:', err);
    }
    if (!cloudReady || !cloudDb || !signedInUser) return;
    const snapshotState = clone(state);
    cloudWriteQueue = cloudWriteQueue
      .then(() => writeCloudState(snapshotState))
      .catch((err) => {
        console.error('Firebase save failed:', err);
        showToast(`Cloud save failed: ${err.message || 'Check connection and Firestore rules.'}`);
      });
  }

  function applyCloudSnapshot(snapshot) {
    const parts = {};
    snapshot.forEach((doc) => {
      if (CLOUD_PARTS.includes(doc.id)) parts[doc.id] = doc.data().value;
    });
    const incoming = normalizeState(parts);
    const signature = JSON.stringify(incoming);
    if (signature === lastRenderedCloudState) return;
    lastRenderedCloudState = signature;
    state = incoming;
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(state)); } catch (err) { console.warn(err); }
    if (cloudReady) renderCurrentView();
  }

  async function loadAndWatchCloudState() {
    const collection = cloudCollection();
    const firstSnapshot = await collection.get();
    if (firstSnapshot.empty) {
      // First signed-in device migrates its existing localStorage records to Firestore.
      state = loadState();
      await writeCloudState(state);
    } else {
      const parts = {};
      firstSnapshot.forEach((doc) => {
        if (CLOUD_PARTS.includes(doc.id)) parts[doc.id] = doc.data().value;
      });
      state = normalizeState(parts);
      // Repair a partially initialized cloud record without replacing existing categories.
      if (CLOUD_PARTS.some((part) => !Object.prototype.hasOwnProperty.call(parts, part))) {
        await writeCloudState(state);
      }
    }
    lastRenderedCloudState = JSON.stringify(state);
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(state)); } catch (err) { console.warn(err); }
    cloudReady = true;
    if (cloudUnsubscribe) cloudUnsubscribe();
    cloudUnsubscribe = collection.onSnapshot((snapshot) => {
      applyCloudSnapshot(snapshot);
    }, (err) => {
      console.error('Firestore live sync failed:', err);
      showToast(`Cloud sync error: ${err.message || 'Please check Firestore rules.'}`);
    });
  }

  function initFirebase() {
    const firebaseConfig = {
      apiKey: 'AIzaSyBzmtd-UAI0p7AOfVH6pqO1WLqCeQ1d4Y',
      authDomain: 'amman-sugar.firebaseapp.com',
      projectId: 'amman-sugar',
      storageBucket: 'amman-sugar.firebasestorage.app',
      messagingSenderId: '767252323081',
      appId: '1:767252323081:web:58e7ad047dd9c3026ad1d8',
      measurementId: 'G-6F7SS2HPV8'
    };

    try {
      if (!window.firebase || !firebase.initializeApp) throw new Error('Firebase SDK did not load. Check your internet connection.');
      if (!firebase.apps.length) firebase.initializeApp(firebaseConfig);
      cloudAuth = firebase.auth();
      cloudDb = firebase.firestore();
    } catch (err) {
      showAuthGate(true);
      setCloudMessage(err.message || 'Firebase could not initialize.', true);
      return;
    }

    const loginForm = document.getElementById('firebaseLoginForm');
    loginForm.addEventListener('submit', async (event) => {
      event.preventDefault();
      const email = document.getElementById('firebaseLoginEmail').value.trim();
      const password = document.getElementById('firebaseLoginPassword').value;
      const button = document.getElementById('firebaseLoginBtn');
      button.disabled = true;
      setCloudMessage('Signing in…');
      try {
        await cloudAuth.signInWithEmailAndPassword(email, password);
        document.getElementById('firebaseLoginPassword').value = '';
      } catch (err) {
        setCloudMessage(err.message || 'Sign-in failed.', true);
      } finally {
        button.disabled = false;
      }
    });

    document.getElementById('cloudSignOutBtn').addEventListener('click', async () => {
      if (!confirm('Sign out of AMMAN-SUGAR cloud account?')) return;
      cloudReady = false;
      if (cloudUnsubscribe) cloudUnsubscribe();
      cloudUnsubscribe = null;
      await cloudAuth.signOut();
    });

    cloudAuth.onAuthStateChanged(async (user) => {
      cloudReady = false;
      signedInUser = user || null;
      showCloudUser(user);
      if (!user) {
        showAuthGate(true);
        setCloudMessage('Sign in with your AMMAN-SUGAR administrator account.');
        return;
      }
      showAuthGate(false);
      setCloudMessage('Connecting to secure cloud storage…');
      try {
        await loadAndWatchCloudState();
        showAuthGate(false);
        setCloudMessage('Cloud storage connected.');
        const params = new URLSearchParams(window.location.search);
        const personParam = params.get('person');
        if (personParam === 'p1' || personParam === 'p2' || personParam === 'p3') {
          activeWindow = personParam;
          switchView('sales-windows');
        } else {
          switchView('dashboard');
        }
      } catch (err) {
        console.error('Could not load cloud data:', err);
        showAuthGate(true);
        setCloudMessage(`Signed in, but cloud access failed: ${err.message}. Check the Firestore security rules.`, true);
      }
    });
  }

  // ---------- Stock & Accounting Calculations ----------
  function getStockSummary() {
    const gradeMap = new Map();
    for (const opt of BAG_OPTIONS) {
      gradeMap.set(opt.label, {
        grade: opt.label,
        weightKg: opt.weightKg,
        inBags: 0,
        inCost: 0,
        outBags: 0,
        outRevenue: 0,
        availableBags: 0,
        availableKg: 0,
        avgCostPerBag: 0
      });
    }

    for (const item of state.stockIns) {
      const row = gradeMap.get(item.grade);
      if (!row) continue;
      row.inBags += num(item.bags);
      row.inCost += num(item.totalCost);
    }

    for (const sale of state.sales) {
      const row = gradeMap.get(sale.grade);
      if (!row) continue;
      row.outBags += num(sale.bags);
      row.outRevenue += num(sale.totalAmount);
    }

    let totalAvailableBags = 0;
    let totalAvailableKg = 0;
    let totalStockValue = 0;

    for (const row of gradeMap.values()) {
      row.availableBags = row.inBags - row.outBags;
      row.availableKg = row.availableBags * row.weightKg;
      row.avgCostPerBag = row.inBags > 0 ? row.inCost / row.inBags : 0;
      totalAvailableBags += row.availableBags;
      totalAvailableKg += row.availableKg;
      totalStockValue += Math.max(0, row.availableBags) * row.avgCostPerBag;
    }

    return {
      byGrade: Array.from(gradeMap.values()),
      gradeMap,
      totalAvailableBags,
      totalAvailableKg,
      totalStockValue
    };
  }

  function getAvgCostForGrade(grade) {
    const summary = getStockSummary();
    const row = summary.gradeMap.get(grade);
    return row ? row.avgCostPerBag : 0;
  }

  // ---------- Navigation & Views ----------
  const VIEW_META = {
    dashboard: ['Dashboard', 'Brown Sugar daily sales, stock balance & accounts'],
    'stock-in': ['Incoming Stock', 'Track incoming 1 kg, 5 kg, 10 kg & 30 kg Brown Sugar bags'],
    'sales-windows': ['3 Sales Windows', 'Separate daily sales windows for all three persons'],
    accounts: ['Accounts & Dues', 'Daybook, half-paid / pending customer dues, supplier payables & expenses'],
    reports: ['Monthly Review Report', 'Monthly stock expenses, sales revenue & profit/loss statement']
  };

  function switchView(viewName) {
    currentView = viewName;
    document.querySelectorAll('.view').forEach((v) => v.classList.remove('active'));
    const target = document.getElementById(`view-${viewName}`);
    if (target) target.classList.add('active');

    document.querySelectorAll('.nav-item, .bottom-nav-item').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.view === viewName);
    });

    const [title, sub] = VIEW_META[viewName] || [state.settings.businessName, ''];
    document.getElementById('pageTitle').textContent = title;
    document.getElementById('pageSubtitle').textContent = `${state.settings.businessName} — ${sub}`;

    renderCurrentView();
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  function renderCurrentView() {
    updateGlobalChrome();
    if (currentView === 'dashboard') renderDashboard();
    else if (currentView === 'stock-in') renderStockInView();
    else if (currentView === 'sales-windows') renderSalesWindowsView();
    else if (currentView === 'accounts') renderAccountsView();
    else if (currentView === 'reports') renderReportView();
  }

  function updateGlobalChrome() {
    const biz = state.settings.businessName || 'Amman Sugars';
    document.getElementById('sidebarBusinessName').textContent = biz;
    document.title = `${biz} — Brown Sugar Stock & Daily Sales`;

    const stock = getStockSummary();
    document.getElementById('sidebarStockBalance').textContent =
      `${fmtKgVal(stock.totalAvailableKg)} (${fmtBags(stock.totalAvailableBags)})`;

    document.getElementById('tabNameP1').textContent = state.settings.salespersons.p1;
    document.getElementById('tabNameP2').textContent = state.settings.salespersons.p2;
    document.getElementById('tabNameP3').textContent = state.settings.salespersons.p3;
  }

  // ---------- Dashboard View ----------
  function renderDashboard() {
    const today = todayStr();
    const month = currentMonthStr();
    const stock = getStockSummary();

    const todaySales = state.sales.filter((s) => s.date === today);
    const todaySalesRev = todaySales.reduce((a, b) => a + num(b.totalAmount), 0);
    const todaySalesBags = todaySales.reduce((a, b) => a + num(b.bags), 0);
    const todaySalesKg = calcTotalKg(todaySales);
    const todayCogs = todaySales.reduce((a, b) => a + num(b.bags) * getAvgCostForGrade(b.grade), 0);
    const todayExpenses = state.expenses
      .filter((e) => e.date === today)
      .reduce((a, e) => a + num(e.amount), 0);
    const todayProfit = todaySalesRev - todayCogs - todayExpenses;

    const todayStockIn = state.stockIns.filter((s) => s.date === today);
    const todayStockInCost = todayStockIn.reduce((a, b) => a + num(b.totalCost), 0);
    const todayStockInBags = todayStockIn.reduce((a, b) => a + num(b.bags), 0);
    const todayStockInKg = calcTotalKg(todayStockIn);

    const monthSales = state.sales.filter((s) => s.date.startsWith(month));
    const monthRev = monthSales.reduce((a, b) => a + num(b.totalAmount), 0);
    const monthCogs = monthSales.reduce((a, b) => a + num(b.bags) * getAvgCostForGrade(b.grade), 0);
    const monthStockExp = state.stockIns
      .filter((s) => s.date.startsWith(month))
      .reduce((a, b) => a + num(b.totalCost), 0);
    const monthOtherExp = state.expenses
      .filter((e) => e.date.startsWith(month))
      .reduce((a, e) => a + num(e.amount), 0);
    const monthNetProfit = monthRev - monthCogs - monthOtherExp;

    document.getElementById('dashboardKpis').innerHTML = `
      <div class="kpi-card">
        <span class="kpi-label">Today's Brown Sugar Sales</span>
        <strong class="kpi-value">${fmtMoney(todaySalesRev)}</strong>
        <span class="kpi-sub">${fmtBags(todaySalesBags)} (${fmtKgVal(todaySalesKg)}) • ${todaySales.length} bills</span>
      </div>
      <div class="kpi-card amber">
        <span class="kpi-label">Today's Incoming Stock</span>
        <strong class="kpi-value">${fmtMoney(todayStockInCost)}</strong>
        <span class="kpi-sub">${fmtBags(todayStockInBags)} (${fmtKgVal(todayStockInKg)}) purchased today</span>
      </div>
      <div class="kpi-card">
        <span class="kpi-label">Available Brown Sugar</span>
        <strong class="kpi-value">${fmtKgVal(stock.totalAvailableKg)}</strong>
        <span class="kpi-sub">${fmtBags(stock.totalAvailableBags)} • Valued ${fmtMoney(stock.totalStockValue)}</span>
      </div>
      <div class="kpi-card ${monthNetProfit >= 0 ? 'profit' : 'loss'}">
        <span class="kpi-label">${fmtMonthLabel(month)} Net Profit</span>
        <strong class="kpi-value">${monthNetProfit >= 0 ? '+' : ''}${fmtMoney(monthNetProfit)}</strong>
        <span class="kpi-sub">Today net: ${todayProfit >= 0 ? '+' : ''}${fmtMoney(todayProfit)} • Expenses: ${fmtMoney(monthOtherExp)} • Stock exp: ${fmtMoney(monthStockExp)}</span>
      </div>
    `;

    document.getElementById('dashboardSalespersons').innerHTML = ['p1', 'p2', 'p3']
      .map((pid) => {
        const name = state.settings.salespersons[pid];
        const pToday = todaySales.filter((s) => s.salespersonId === pid);
        const pRev = pToday.reduce((a, b) => a + num(b.totalAmount), 0);
        const pBags = pToday.reduce((a, b) => a + num(b.bags), 0);
        const pKg = calcTotalKg(pToday);
        const pCredit = state.sales
          .filter((s) => s.salespersonId === pid && num(s.paidAmount) < num(s.totalAmount) - 0.01)
          .reduce((a, b) => a + (num(b.totalAmount) - num(b.paidAmount)), 0);

        return `
          <button class="sp-mini-card ${pid}" type="button" data-open-window="${pid}">
            <div>
              <div class="sp-mini-title">${esc(name)}</div>
              <div class="sp-mini-sub">Today: ${fmtBags(pBags)} (${fmtKgVal(pKg)}) • ${pToday.length} sales • Pending: ${fmtMoney(pCredit)}</div>
            </div>
            <div class="sp-mini-right">
              <div class="sp-mini-amount num">${fmtMoney(pRev)}</div>
              <div class="sp-mini-sub">Open window →</div>
            </div>
          </button>
        `;
      })
      .join('');

    const combined = [
      ...state.stockIns.map((x) => {
        const st = getPaymentStatus(x.totalCost, x.paidAmount);
        return {
          kind: 'in',
          date: x.date,
          createdAt: x.createdAt || x.date,
          title: `Stock In: Brown Sugar (${x.grade}) from ${x.supplier}`,
          sub: `${fmtDate(x.date)} • ${fmtBagsKg(x.bags, x.grade)} @ ${fmtMoney(x.pricePerBag)}/bag`,
          amount: x.totalCost,
          statusText: st.kind === 'partial' ? `Partial • Paid ${fmtMoney(st.paid)} | Due ${fmtMoney(st.due)}` : st.kind === 'credit' ? `Full Due ${fmtMoney(st.due)}` : 'Paid',
          statusKind: st.kind
        };
      }),
      ...state.sales.map((x) => {
        const st = getPaymentStatus(x.totalAmount, x.paidAmount);
        return {
          kind: 'out',
          date: x.date,
          createdAt: x.createdAt || x.date,
          title: `Sale (${state.settings.salespersons[x.salespersonId]}): ${x.customer}`,
          sub: `${fmtDate(x.date)} • ${x.grade} • ${fmtBagsKg(x.bags, x.grade)}`,
          amount: x.totalAmount,
          statusText: st.kind === 'partial' ? `Partial (${st.pct}%) • Paid ${fmtMoney(st.paid)} | Due ${fmtMoney(st.due)}` : st.kind === 'credit' ? `Full Due ${fmtMoney(st.due)}` : 'Paid',
          statusKind: st.kind
        };
      })
    ]
      .sort((a, b) => (b.date + b.createdAt).localeCompare(a.date + a.createdAt))
      .slice(0, 8);

    document.getElementById('dashboardRecentActivity').innerHTML = combined.length
      ? combined
          .map(
            (item) => `
          <div class="activity-item">
            <div class="activity-left">
              <span class="badge ${item.kind === 'in' ? 'badge-in' : 'badge-out'}">${item.kind === 'in' ? 'IN' : 'SALE'}</span>
              <div style="min-width:0">
                <div class="activity-title">${esc(item.title)}</div>
                <div class="activity-sub">${esc(item.sub)}</div>
              </div>
            </div>
            <div class="activity-right">
              <strong class="num">${fmtMoney(item.amount)}</strong>
              <div><span class="badge ${item.statusKind === 'partial' ? 'badge-partial' : item.statusKind === 'credit' ? 'badge-credit' : 'badge-paid'}">${esc(item.statusText)}</span></div>
            </div>
          </div>
        `
          )
          .join('')
      : `<div class="empty-state">No transactions recorded yet. Tap <strong>+ Stock In</strong> or <strong>+ New Sale</strong> above to begin.</div>`;
  }

  // ---------- Incoming Stock View ----------
  function populateMonthFilter(selectEl) {
    const months = new Set([currentMonthStr()]);
    state.stockIns.forEach((s) => months.add(s.date.slice(0, 7)));
    const sorted = Array.from(months).sort().reverse();
    const prev = selectEl.value;
    selectEl.innerHTML =
      `<option value="all">All Months</option>` +
      sorted.map((m) => `<option value="${m}">${fmtMonthLabel(m)}</option>`).join('');
    if (prev && (prev === 'all' || months.has(prev))) selectEl.value = prev;
    else selectEl.value = 'all';
  }

  function renderStockInView() {
    const monthFilterEl = document.getElementById('stockInMonthFilter');
    populateMonthFilter(monthFilterEl);

    const query = document.getElementById('stockInSearch').value.trim().toLowerCase();
    const monthFilter = monthFilterEl.value;

    const filtered = state.stockIns
      .filter((item) => {
        if (monthFilter !== 'all' && !item.date.startsWith(monthFilter)) return false;
        if (!query) return true;
        return (
          item.supplier.toLowerCase().includes(query) ||
          item.grade.toLowerCase().includes(query) ||
          (item.notes || '').toLowerCase().includes(query)
        );
      })
      .sort((a, b) => b.date.localeCompare(a.date));

    const totalBags = filtered.reduce((a, b) => a + num(b.bags), 0);
    const totalKg = calcTotalKg(filtered);
    const totalExpense = filtered.reduce((a, b) => a + num(b.totalCost), 0);
    const totalTransport = filtered.reduce((a, b) => a + num(b.transportCost), 0);
    const totalDue = filtered.reduce((a, b) => a + Math.max(0, num(b.totalCost) - num(b.paidAmount)), 0);

    document.getElementById('stockInKpis').innerHTML = `
      <div class="kpi-card amber">
        <span class="kpi-label">Incoming Stock Expense</span>
        <strong class="kpi-value">${fmtMoney(totalExpense)}</strong>
        <span class="kpi-sub">Includes ${fmtMoney(totalTransport)} transport</span>
      </div>
      <div class="kpi-card">
        <span class="kpi-label">Brown Sugar Purchased</span>
        <strong class="kpi-value">${fmtKgVal(totalKg)}</strong>
        <span class="kpi-sub">${fmtBags(totalBags)} across ${filtered.length} entries</span>
      </div>
      <div class="kpi-card">
        <span class="kpi-label">Avg Landed Cost / kg</span>
        <strong class="kpi-value">${fmtMoney(totalKg > 0 ? totalExpense / totalKg : 0)}</strong>
        <span class="kpi-sub">Based on total weight &amp; transport</span>
      </div>
      <div class="kpi-card ${totalDue > 0 ? 'loss' : ''}">
        <span class="kpi-label">Supplier Balance Due</span>
        <strong class="kpi-value">${fmtMoney(totalDue)}</strong>
        <span class="kpi-sub">Pending credit to suppliers</span>
      </div>
    `;

    const wrap = document.getElementById('stockInTableWrap');
    if (!filtered.length) {
      wrap.innerHTML = `<div class="empty-state">No incoming Brown Sugar stock records yet. Click <strong>+ Add Incoming Stock</strong> to log a purchase.</div>`;
      return;
    }

    wrap.innerHTML = `
      <table class="data-table">
        <thead>
          <tr>
            <th>Date</th>
            <th>Bag Size</th>
            <th>Mill / Supplier</th>
            <th class="num">Qty</th>
            <th class="num">Rate/Bag</th>
            <th class="num">Transport</th>
            <th class="num">Total Expense</th>
            <th>Payment Status</th>
            <th>Actions</th>
          </tr>
        </thead>
        <tbody>
          ${filtered
            .map((item) => {
              const st = getPaymentStatus(item.totalCost, item.paidAmount);
              return `
                <tr>
                  <td>${fmtDate(item.date)}</td>
                  <td><strong>${esc(item.grade)}</strong></td>
                  <td>
                    <div>${esc(item.supplier)}</div>
                    ${item.notes ? `<div class="activity-sub">${esc(item.notes)}</div>` : ''}
                  </td>
                  <td class="num">${fmtBags(item.bags)}<div class="activity-sub">${fmtKgVal(num(item.bags) * getBagWeightKg(item.grade))}</div></td>
                  <td class="num">${fmtMoney(item.pricePerBag)}</td>
                  <td class="num">${fmtMoney(item.transportCost)}</td>
                  <td class="num"><strong>${fmtMoney(item.totalCost)}</strong></td>
                  <td>
                    ${
                      st.kind === 'partial'
                        ? `<span class="badge badge-partial">Partial (${st.pct}%)</span>
                           <div class="activity-sub">Paid ${fmtMoney(st.paid)} • Due ${fmtMoney(st.due)}</div>`
                        : st.kind === 'credit'
                        ? `<span class="badge badge-credit">Full Due ${fmtMoney(st.due)}</span>`
                        : `<span class="badge badge-paid">${esc(item.payMethod)}</span>`
                    }
                  </td>
                  <td>
                    <div class="entry-actions">
                      ${st.due > 0.01 ? `<button class="mini-action collect" type="button" data-pay-stock="${item.id}">Pay Due</button>` : ''}
                      <button class="mini-action" type="button" data-edit-stock="${item.id}">Edit</button>
                      <button class="mini-action del" type="button" data-del-stock="${item.id}">Delete</button>
                    </div>
                  </td>
                </tr>
              `;
            })
            .join('')}
        </tbody>
      </table>
    `;
  }

  // ---------- 3 Sales Windows View ----------
  function renderSalesWindowsView() {
    document.querySelectorAll('.window-tab').forEach((tab) => {
      tab.classList.toggle('active', tab.dataset.window === activeWindow);
    });

    const dateFilter = document.getElementById('salesDateFilter').value;
    const payFilter = document.getElementById('salesPayFilter').value;
    const container = document.getElementById('salesWindowsContainer');
    const personIds = activeWindow === 'all' ? ['p1', 'p2', 'p3'] : [activeWindow];
    container.classList.toggle('single-mode', activeWindow !== 'all');

    const today = todayStr();
    const month = currentMonthStr();

    container.innerHTML = personIds
      .map((pid) => {
        const name = state.settings.salespersons[pid];
        const allPersonSales = state.sales
          .filter((s) => s.salespersonId === pid)
          .sort((a, b) => b.date.localeCompare(a.date));

        const shownSales = allPersonSales.filter((s) => {
          if (dateFilter && s.date !== dateFilter) return false;
          if (payFilter !== 'all') {
            const st = getPaymentStatus(s.totalAmount, s.paidAmount);
            if (st.kind !== payFilter) return false;
          }
          return true;
        });

        const todayTotal = allPersonSales
          .filter((s) => s.date === today)
          .reduce((a, b) => a + num(b.totalAmount), 0);

        const shownRevenue = shownSales.reduce((a, b) => a + num(b.totalAmount), 0);
        const shownBags = shownSales.reduce((a, b) => a + num(b.bags), 0);
        const shownKg = calcTotalKg(shownSales);
        const monthTotal = allPersonSales
          .filter((s) => s.date.startsWith(month))
          .reduce((a, b) => a + num(b.totalAmount), 0);
        const pendingCredit = allPersonSales.reduce(
          (a, b) => a + Math.max(0, num(b.totalAmount) - num(b.paidAmount)),
          0
        );

        return `
          <section class="sales-window-panel" aria-label="Sales Window for ${esc(name)}">
            <div class="sw-header ${pid}">
              <div>
                <h2 class="sw-title">${esc(name)}</h2>
                <div class="sw-subtitle">Month: ${fmtMoney(monthTotal)} • Pending Due: ${fmtMoney(pendingCredit)}</div>
              </div>
              <div class="sw-actions">
                <button class="sw-icon-btn" type="button" data-rename-person="${pid}" title="Edit Name">Rename</button>
                <button class="sw-icon-btn" type="button" data-popout-window="${pid}" title="Open in separate browser window">↗ Window</button>
                <button class="sw-add-btn" type="button" data-new-sale-for="${pid}">+ Sale</button>
              </div>
            </div>
            <div class="sw-stats">
              <div class="sw-stat">
                <span>Today</span>
                <strong class="num">${fmtMoney(todayTotal)}</strong>
              </div>
              <div class="sw-stat">
                <span>${dateFilter || payFilter !== 'all' ? 'Filtered' : 'Total'} Sales</span>
                <strong class="num">${fmtMoney(shownRevenue)}</strong>
              </div>
              <div class="sw-stat">
                <span>Qty Sold</span>
                <strong class="num">${fmtBags(shownBags)} (${fmtKgVal(shownKg)})</strong>
              </div>
            </div>
            <div class="sw-list">
              ${
                shownSales.length
                  ? shownSales
                      .map((sale) => {
                        const st = getPaymentStatus(sale.totalAmount, sale.paidAmount);
                        const estCost = num(sale.bags) * getAvgCostForGrade(sale.grade);
                        const estProfit = num(sale.totalAmount) - estCost;
                        return `
                          <article class="sale-entry-card">
                            <div class="sale-entry-top">
                              <div>
                                <div class="sale-customer">${esc(sale.customer)}</div>
                                <div class="activity-sub">${fmtDate(sale.date)} • ${esc(sale.grade)} • ${fmtBagsKg(sale.bags, sale.grade)} @ ${fmtMoney(sale.pricePerBag)}</div>
                              </div>
                              <div class="sale-amount num">${fmtMoney(sale.totalAmount)}</div>
                            </div>
                            <div class="sale-entry-meta">
                              <span class="badge ${st.kind === 'partial' ? 'badge-partial' : st.kind === 'credit' ? 'badge-credit' : 'badge-paid'}">
                                ${
                                  st.kind === 'partial'
                                    ? `Partial Paid (${st.pct}%)`
                                    : st.kind === 'credit'
                                    ? `Full Due ${fmtMoney(st.due)}`
                                    : `Paid (${esc(sale.payMethod)})`
                                }
                              </span>
                              <span>Est. P&amp;L: <strong style="color:${estProfit >= 0 ? 'var(--success)' : 'var(--danger)'}">${estProfit >= 0 ? '+' : ''}${fmtMoney(estProfit)}</strong></span>
                            </div>
                            ${
                              st.kind === 'partial'
                                ? `<div class="partial-progress">
                                     <div class="partial-progress-top">
                                       <span>Paid: ${fmtMoney(st.paid)}</span>
                                       <span>Pending Due: ${fmtMoney(st.due)}</span>
                                     </div>
                                     <div class="partial-bar-track"><div class="partial-bar-fill" style="width:${st.pct}%"></div></div>
                                   </div>`
                                : ''
                            }
                            ${sale.notes ? `<div class="activity-sub">${esc(sale.notes)}</div>` : ''}
                            <div class="entry-actions">
                              ${st.due > 0.01 ? `<button class="mini-action collect" type="button" data-collect-sale="${sale.id}">Collect Pending (${fmtMoney(st.due)})</button>` : ''}
                              <button class="mini-action" type="button" data-edit-sale="${sale.id}">Edit</button>
                              <button class="mini-action del" type="button" data-del-sale="${sale.id}">Delete</button>
                            </div>
                          </article>
                        `;
                      })
                      .join('')
                  : `<div class="empty-state">No matching sales for ${esc(name)}.</div>`
              }
            </div>
          </section>
        `;
      })
      .join('');
  }

  // ---------- Accounts & Ledger View ----------
  function renderAccountsView() {
    document.querySelectorAll('.subtab').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.acctTab === activeAccountsTab);
    });

    const recFilterEl = document.getElementById('receivablesFilter');
    recFilterEl.hidden = activeAccountsTab !== 'receivables';

    const totalReceivables = state.sales.reduce(
      (a, s) => a + Math.max(0, num(s.totalAmount) - num(s.paidAmount)),
      0
    );
    const partialCount = state.sales.filter((s) => getPaymentStatus(s.totalAmount, s.paidAmount).kind === 'partial').length;
    const partialDueAmt = state.sales
      .filter((s) => getPaymentStatus(s.totalAmount, s.paidAmount).kind === 'partial')
      .reduce((a, s) => a + (num(s.totalAmount) - num(s.paidAmount)), 0);

    const totalPayables = state.stockIns.reduce(
      (a, s) => a + Math.max(0, num(s.totalCost) - num(s.paidAmount)),
      0
    );
    const totalCashIn = state.sales.reduce((a, s) => a + num(s.paidAmount), 0);
    const totalCashOut =
      state.stockIns.reduce((a, s) => a + num(s.paidAmount), 0) +
      state.expenses.reduce((a, e) => a + num(e.amount), 0);

    document.getElementById('accountsKpis').innerHTML = `
      <div class="kpi-card profit">
        <span class="kpi-label">Total Money Received</span>
        <strong class="kpi-value">${fmtMoney(totalCashIn)}</strong>
        <span class="kpi-sub">Includes full &amp; partial payments</span>
      </div>
      <div class="kpi-card amber">
        <span class="kpi-label">Half / Partial Paid Pending</span>
        <strong class="kpi-value">${fmtMoney(partialDueAmt)}</strong>
        <span class="kpi-sub">${partialCount} bills with partial payment received</span>
      </div>
      <div class="kpi-card ${totalReceivables > 0 ? 'loss' : ''}">
        <span class="kpi-label">Total Customer Balance Due</span>
        <strong class="kpi-value">${fmtMoney(totalReceivables)}</strong>
        <span class="kpi-sub">Partial + full credit pending collection</span>
      </div>
      <div class="kpi-card">
        <span class="kpi-label">Supplier Payable Due</span>
        <strong class="kpi-value">${fmtMoney(totalPayables)}</strong>
        <span class="kpi-sub">Total paid out: ${fmtMoney(totalCashOut)}</span>
      </div>
    `;

    const query = document.getElementById('accountsSearch').value.trim().toLowerCase();
    const wrap = document.getElementById('accountsContentWrap');
    const titleEl = document.getElementById('accountsSectionTitle');
    const descEl = document.getElementById('accountsSectionDesc');

    if (activeAccountsTab === 'daybook') {
      titleEl.textContent = 'Daily Account Daybook';
      descEl.textContent = 'All money received (full & partial payments) and paid out (stock purchases & expenses)';

      const rows = [
        ...state.sales.map((s) => {
          const st = getPaymentStatus(s.totalAmount, s.paidAmount);
          return {
            date: s.date,
            type: st.kind === 'partial' ? `Sale (Partial ${st.pct}%)` : st.kind === 'credit' ? 'Sale (Credit Due)' : 'Sale (Full Paid)',
            badge: st.kind === 'partial' ? 'badge-partial' : st.kind === 'credit' ? 'badge-credit' : 'badge-out',
            party: `${s.customer} (via ${state.settings.salespersons[s.salespersonId]})`,
            note: `${s.grade} • ${fmtBagsKg(s.bags, s.grade)} • Bill ${fmtMoney(s.totalAmount)}${st.due > 0.01 ? ` • Pending ${fmtMoney(st.due)}` : ''}`,
            inflow: num(s.paidAmount),
            outflow: 0
          };
        }),
        ...state.stockIns.map((s) => {
          const st = getPaymentStatus(s.totalCost, s.paidAmount);
          return {
            date: s.date,
            type: st.kind === 'partial' ? `Stock In (Partial ${st.pct}%)` : 'Money Out (Stock)',
            badge: 'badge-in',
            party: s.supplier,
            note: `${s.grade} • ${fmtBagsKg(s.bags, s.grade)} • Total ${fmtMoney(s.totalCost)}${st.due > 0.01 ? ` • Due ${fmtMoney(st.due)}` : ''}`,
            inflow: 0,
            outflow: num(s.paidAmount)
          };
        }),
        ...state.expenses.map((e) => ({
          date: e.date,
          type: e.category,
          badge: 'badge-exp',
          party: e.note,
          note: e.mode,
          inflow: 0,
          outflow: num(e.amount)
        }))
      ]
        .filter((r) => !query || r.party.toLowerCase().includes(query) || r.note.toLowerCase().includes(query) || r.type.toLowerCase().includes(query))
        .sort((a, b) => b.date.localeCompare(a.date));

      wrap.innerHTML = rows.length
        ? `<div class="table-responsive"><table class="data-table">
            <thead>
              <tr><th>Date</th><th>Type</th><th>Party / Particulars</th><th>Details</th><th class="num">In (+)</th><th class="num">Out (−)</th></tr>
            </thead>
            <tbody>
              ${rows
                .map(
                  (r) => `<tr>
                    <td>${fmtDate(r.date)}</td>
                    <td><span class="badge ${r.badge}">${esc(r.type)}</span></td>
                    <td><strong>${esc(r.party)}</strong></td>
                    <td>${esc(r.note)}</td>
                    <td class="num" style="color:var(--success)">${r.inflow > 0 ? fmtMoney(r.inflow) : '—'}</td>
                    <td class="num" style="color:var(--danger)">${r.outflow > 0 ? fmtMoney(r.outflow) : '—'}</td>
                  </tr>`
                )
                .join('')}
            </tbody>
          </table></div>`
        : `<div class="empty-state">No daybook entries yet.</div>`;
    } else if (activeAccountsTab === 'receivables') {
      titleEl.textContent = 'Customer Dues & Partial / Half Paid Bills';
      descEl.textContent = 'Clearly identify customers who paid half/part vs unpaid credit, and collect remaining balance';

      const recFilter = recFilterEl.value;
      const dues = state.sales
        .filter((s) => num(s.totalAmount) - num(s.paidAmount) > 0.01)
        .filter((s) => {
          const st = getPaymentStatus(s.totalAmount, s.paidAmount);
          if (recFilter === 'partial') return st.kind === 'partial';
          if (recFilter === 'unpaid') return st.kind === 'credit';
          return true;
        })
        .filter((s) => !query || s.customer.toLowerCase().includes(query) || state.settings.salespersons[s.salespersonId].toLowerCase().includes(query))
        .sort((a, b) => a.date.localeCompare(b.date));

      wrap.innerHTML = dues.length
        ? `<div class="table-responsive"><table class="data-table">
            <thead>
              <tr><th>Date</th><th>Customer</th><th>Salesperson</th><th>Status</th><th class="num">Bill Total</th><th class="num">Paid</th><th class="num">Pending Due</th><th>Action</th></tr>
            </thead>
            <tbody>
              ${dues
                .map((s) => {
                  const st = getPaymentStatus(s.totalAmount, s.paidAmount);
                  return `<tr>
                    <td>${fmtDate(s.date)}</td>
                    <td><strong>${esc(s.customer)}</strong><div class="activity-sub">${esc(s.grade)} • ${fmtBagsKg(s.bags, s.grade)}</div></td>
                    <td>${esc(state.settings.salespersons[s.salespersonId])}</td>
                    <td>
                      <span class="badge ${st.kind === 'partial' ? 'badge-partial' : 'badge-credit'}">
                        ${st.kind === 'partial' ? `Partial Paid (${st.pct}%)` : 'Full Unpaid'}
                      </span>
                    </td>
                    <td class="num">${fmtMoney(s.totalAmount)}</td>
                    <td class="num" style="color:var(--success)"><strong>${fmtMoney(st.paid)}</strong></td>
                    <td class="num" style="color:var(--danger)"><strong>${fmtMoney(st.due)}</strong></td>
                    <td><button class="btn btn-primary btn-xs" type="button" data-collect-sale="${s.id}">Collect Due</button></td>
                  </tr>`;
                })
                .join('')}
            </tbody>
          </table></div>`
        : `<div class="empty-state">No matching pending customer dues.</div>`;
    } else if (activeAccountsTab === 'payables') {
      titleEl.textContent = 'Supplier Payables';
      descEl.textContent = 'Incoming Brown Sugar purchases with pending balance to pay';

      const dues = state.stockIns
        .filter((s) => num(s.totalCost) - num(s.paidAmount) > 0.01)
        .filter((s) => !query || s.supplier.toLowerCase().includes(query))
        .sort((a, b) => a.date.localeCompare(b.date));

      wrap.innerHTML = dues.length
        ? `<div class="table-responsive"><table class="data-table">
            <thead>
              <tr><th>Date</th><th>Mill / Supplier</th><th>Bag Size</th><th>Status</th><th class="num">Total Cost</th><th class="num">Paid</th><th class="num">Balance Due</th><th>Action</th></tr>
            </thead>
            <tbody>
              ${dues
                .map((s) => {
                  const st = getPaymentStatus(s.totalCost, s.paidAmount);
                  return `<tr>
                    <td>${fmtDate(s.date)}</td>
                    <td><strong>${esc(s.supplier)}</strong></td>
                    <td>${esc(s.grade)} • ${fmtBagsKg(s.bags, s.grade)}</td>
                    <td><span class="badge ${st.kind === 'partial' ? 'badge-partial' : 'badge-credit'}">${st.kind === 'partial' ? `Partial (${st.pct}%)` : 'Full Unpaid'}</span></td>
                    <td class="num">${fmtMoney(s.totalCost)}</td>
                    <td class="num">${fmtMoney(s.paidAmount)}</td>
                    <td class="num" style="color:var(--danger)"><strong>${fmtMoney(st.due)}</strong></td>
                    <td><button class="btn btn-amber btn-xs" type="button" data-pay-stock="${s.id}">Pay Balance</button></td>
                  </tr>`;
                })
                .join('')}
            </tbody>
          </table></div>`
        : `<div class="empty-state">No pending supplier payments.</div>`;
    } else if (activeAccountsTab === 'expenses') {
      titleEl.textContent = 'Other Business Expenses';
      descEl.textContent = 'Godown rent, labour, fuel, packaging and utility expenses';

      const list = state.expenses
        .filter((e) => !query || e.note.toLowerCase().includes(query) || e.category.toLowerCase().includes(query))
        .sort((a, b) => b.date.localeCompare(a.date));

      wrap.innerHTML = list.length
        ? `<div class="table-responsive"><table class="data-table">
            <thead>
              <tr><th>Date</th><th>Category</th><th>Description</th><th>Paid From</th><th class="num">Amount</th><th>Action</th></tr>
            </thead>
            <tbody>
              ${list
                .map(
                  (e) => `<tr>
                    <td>${fmtDate(e.date)}</td>
                    <td><span class="badge badge-exp">${esc(e.category)}</span></td>
                    <td>${esc(e.note)}</td>
                    <td>${esc(e.mode)}</td>
                    <td class="num"><strong>${fmtMoney(e.amount)}</strong></td>
                    <td><button class="mini-action del" type="button" data-del-expense="${e.id}">Delete</button></td>
                  </tr>`
                )
                .join('')}
            </tbody>
          </table></div>`
        : `<div class="empty-state">No extra business expenses recorded yet. Click <strong>+ Other Expense</strong> above to add one.</div>`;
    }
  }

  // ---------- Monthly Review Report View ----------
  function renderReportView() {
    const monthInput = document.getElementById('reportMonthSelect');
    if (!monthInput.value) monthInput.value = currentMonthStr();
    const ym = monthInput.value;

    const mStockIns = state.stockIns.filter((s) => s.date.startsWith(ym));
    const mSales = state.sales.filter((s) => s.date.startsWith(ym));
    const mExpenses = state.expenses.filter((e) => e.date.startsWith(ym));

    const stockPurchaseCost = mStockIns.reduce((a, s) => a + num(s.bags) * num(s.pricePerBag), 0);
    const stockTransportCost = mStockIns.reduce((a, s) => a + num(s.transportCost), 0);
    const totalExpenseOnStocks = mStockIns.reduce((a, s) => a + num(s.totalCost), 0);
    const incomingBags = mStockIns.reduce((a, s) => a + num(s.bags), 0);
    const incomingKg = calcTotalKg(mStockIns);

    const outgoingBags = mSales.reduce((a, s) => a + num(s.bags), 0);
    const outgoingKg = calcTotalKg(mSales);
    const totalSalesRevenue = mSales.reduce((a, s) => a + num(s.totalAmount), 0);
    const totalCollected = mSales.reduce((a, s) => a + num(s.paidAmount), 0);
    const totalCreditDue = totalSalesRevenue - totalCollected;

    const costOfStocksSold = mSales.reduce((a, s) => a + num(s.bags) * getAvgCostForGrade(s.grade), 0);
    const tradingPL = totalSalesRevenue - costOfStocksSold;
    const tradingMarginPct = totalSalesRevenue > 0 ? (tradingPL / totalSalesRevenue) * 100 : 0;

    const otherBizExpenses = mExpenses.reduce((a, e) => a + num(e.amount), 0);
    const netOverallPL = tradingPL - otherBizExpenses;
    const netCashFlow = totalSalesRevenue - totalExpenseOnStocks - otherBizExpenses;

    const spRows = ['p1', 'p2', 'p3'].map((pid) => {
      const list = mSales.filter((s) => s.salespersonId === pid);
      const bags = list.reduce((a, s) => a + num(s.bags), 0);
      const kg = calcTotalKg(list);
      const rev = list.reduce((a, s) => a + num(s.totalAmount), 0);
      const collected = list.reduce((a, s) => a + num(s.paidAmount), 0);
      const cogs = list.reduce((a, s) => a + num(s.bags) * getAvgCostForGrade(s.grade), 0);
      const pl = rev - cogs;
      const share = totalSalesRevenue > 0 ? (rev / totalSalesRevenue) * 100 : 0;
      return {
        name: state.settings.salespersons[pid],
        count: list.length,
        bags,
        kg,
        rev,
        collected,
        due: rev - collected,
        pl,
        share
      };
    });

    const stockSummary = getStockSummary();
    const gradeRows = BAG_OPTIONS.map((opt) => {
      const grade = opt.label;
      const gIn = mStockIns.filter((x) => x.grade === grade);
      const gOut = mSales.filter((x) => x.grade === grade);
      const inBags = gIn.reduce((a, x) => a + num(x.bags), 0);
      const inExp = gIn.reduce((a, x) => a + num(x.totalCost), 0);
      const outBags = gOut.reduce((a, x) => a + num(x.bags), 0);
      const outRev = gOut.reduce((a, x) => a + num(x.totalAmount), 0);
      const avgCost = getAvgCostForGrade(grade);
      const outCogs = outBags * avgCost;
      const closing = stockSummary.gradeMap.get(grade)?.availableBags || 0;
      return {
        grade,
        inBags,
        inExp,
        outBags,
        outRev,
        pl: outRev - outCogs,
        closing,
        closingVal: Math.max(0, closing) * avgCost
      };
    });

    const [yr, mo] = ym.split('-').map(Number);
    const daysInMonth = new Date(yr, mo, 0).getDate();
    const dailyStats = [];
    for (let d = 1; d <= daysInMonth; d++) {
      const ds = `${ym}-${String(d).padStart(2, '0')}`;
      const daySales = mSales.filter((s) => s.date === ds).reduce((a, s) => a + num(s.totalAmount), 0);
      const dayStockExp = mStockIns.filter((s) => s.date === ds).reduce((a, s) => a + num(s.totalCost), 0);
      dailyStats.push({ day: d, sales: daySales, stockExp: dayStockExp });
    }
    const maxChartVal = Math.max(100, ...dailyStats.map((d) => Math.max(d.sales, d.stockExp)));
    const svgW = Math.max(660, daysInMonth * 24);
    const svgH = 190;
    const chartH = 140;

    const barsSvg = dailyStats
      .map((d, idx) => {
        const x = 18 + idx * 21;
        const sH = Math.round((d.sales / maxChartVal) * chartH);
        const eH = Math.round((d.stockExp / maxChartVal) * chartH);
        return `
          <g>
            <rect x="${x}" y="${152 - eH}" width="8" height="${eH}" rx="2" fill="#d97706">
              <title>Day ${d.day} Stock Expense: ${fmtMoney(d.stockExp)}</title>
            </rect>
            <rect x="${x + 9}" y="${152 - sH}" width="8" height="${sH}" rx="2" fill="#0f4c29">
              <title>Day ${d.day} Sales: ${fmtMoney(d.sales)}</title>
            </rect>
            <text x="${x + 8}" y="170" text-anchor="middle" font-size="9.5" fill="#57534e">${d.day}</text>
          </g>
        `;
      })
      .join('');

    const isProfit = tradingPL >= 0;

    document.getElementById('monthlyReportSheet').innerHTML = `
      <div class="report-header-card">
        <div>
          <h2>${esc(state.settings.businessName)} — Brown Sugar Monthly Review</h2>
          <p>Review Period: <strong>${fmtMonthLabel(ym)}</strong> • Generated on ${fmtDate(todayStr())}</p>
        </div>
        <div class="pl-verdict ${isProfit ? '' : 'is-loss'}">
          <span>Stock Trading ${isProfit ? 'Profit' : 'Loss'}</span>
          <strong class="num">${isProfit ? '+' : ''}${fmtMoney(tradingPL)} (${tradingMarginPct.toFixed(1)}%)</strong>
        </div>
      </div>

      <div class="kpi-grid">
        <div class="kpi-card amber">
          <span class="kpi-label">Expense on Stocks (Purchased)</span>
          <strong class="kpi-value">${fmtMoney(totalExpenseOnStocks)}</strong>
          <span class="kpi-sub">${fmtBags(incomingBags)} (${fmtKgVal(incomingKg)}) • Sugar: ${fmtMoney(stockPurchaseCost)} + Transport: ${fmtMoney(stockTransportCost)}</span>
        </div>
        <div class="kpi-card">
          <span class="kpi-label">Outgoing Stock Sales</span>
          <strong class="kpi-value">${fmtMoney(totalSalesRevenue)}</strong>
          <span class="kpi-sub">${fmtBags(outgoingBags)} (${fmtKgVal(outgoingKg)}) • Collected: ${fmtMoney(totalCollected)} • Due: ${fmtMoney(totalCreditDue)}</span>
        </div>
        <div class="kpi-card ${isProfit ? 'profit' : 'loss'}">
          <span class="kpi-label">Profit / Loss on Stocks Sold</span>
          <strong class="kpi-value">${isProfit ? '+' : ''}${fmtMoney(tradingPL)}</strong>
          <span class="kpi-sub">Sales (${fmtMoney(totalSalesRevenue)}) − Cost of Sold Stock (${fmtMoney(costOfStocksSold)})</span>
        </div>
        <div class="kpi-card ${netOverallPL >= 0 ? 'profit' : 'loss'}">
          <span class="kpi-label">Net Profit (After Expenses)</span>
          <strong class="kpi-value">${netOverallPL >= 0 ? '+' : ''}${fmtMoney(netOverallPL)}</strong>
          <span class="kpi-sub">Other expenses: ${fmtMoney(otherBizExpenses)} • Cash flow: ${netCashFlow >= 0 ? '+' : ''}${fmtMoney(netCashFlow)}</span>
        </div>
      </div>

      <div class="card">
        <div class="card-header">
          <div>
            <h3 class="card-title">Daily Stock Expense vs Outgoing Sales (${fmtMonthLabel(ym)})</h3>
            <p class="card-desc">Compare daily Brown Sugar purchases against daily sales revenue</p>
          </div>
        </div>
        <div class="chart-legend">
          <span><i class="legend-dot" style="background:#d97706"></i>Stock Purchase Expense</span>
          <span><i class="legend-dot" style="background:#0f4c29"></i>Outgoing Sales Revenue</span>
        </div>
        <div class="chart-wrap">
          <svg width="${svgW}" height="${svgH}" viewBox="0 0 ${svgW} ${svgH}" role="img" aria-label="Monthly daily sales vs expense chart">
            <line x1="12" y1="152" x2="${svgW - 10}" y2="152" stroke="#e5dfd3" stroke-width="1"/>
            ${barsSvg}
          </svg>
        </div>
      </div>

      <div class="card">
        <div class="card-header">
          <div>
            <h3 class="card-title">3 Salespersons Performance Breakdown</h3>
            <p class="card-desc">Individual contribution across the 3 sales windows</p>
          </div>
        </div>
        <div class="table-responsive">
          <table class="data-table">
            <thead>
              <tr>
                <th>Salesperson Window</th>
                <th class="num">Bills</th>
                <th class="num">Qty Sold</th>
                <th class="num">Total Sales</th>
                <th class="num">Collected</th>
                <th class="num">Pending Due</th>
                <th class="num">Est. Stock P&amp;L</th>
                <th class="num">Share</th>
              </tr>
            </thead>
            <tbody>
              ${spRows
                .map(
                  (r) => `<tr>
                    <td><strong>${esc(r.name)}</strong></td>
                    <td class="num">${r.count}</td>
                    <td class="num">${fmtBags(r.bags)}<div class="activity-sub">${fmtKgVal(r.kg)}</div></td>
                    <td class="num"><strong>${fmtMoney(r.rev)}</strong></td>
                    <td class="num">${fmtMoney(r.collected)}</td>
                    <td class="num">${fmtMoney(r.due)}</td>
                    <td class="num" style="color:${r.pl >= 0 ? 'var(--success)' : 'var(--danger)'}"><strong>${r.pl >= 0 ? '+' : ''}${fmtMoney(r.pl)}</strong></td>
                    <td class="num">${r.share.toFixed(1)}%</td>
                  </tr>`
                )
                .join('')}
            </tbody>
          </table>
        </div>
      </div>

      <div class="card">
        <div class="card-header">
          <div>
            <h3 class="card-title">Brown Sugar Bag Size Stock &amp; P&amp;L Summary</h3>
            <p class="card-desc">Monthly incoming stock expense, outgoing sales &amp; live closing balance (1 kg, 5 kg, 10 kg, 30 kg)</p>
          </div>
        </div>
        <div class="table-responsive">
          <table class="data-table">
            <thead>
              <tr>
                <th>Brown Sugar Bag Size</th>
                <th class="num">In Qty</th>
                <th class="num">Stock Expense</th>
                <th class="num">Out Qty</th>
                <th class="num">Sales Revenue</th>
                <th class="num">Bag P&amp;L</th>
                <th class="num">Closing Balance</th>
                <th class="num">Stock Value</th>
              </tr>
            </thead>
            <tbody>
              ${gradeRows
                .map(
                  (g) => `<tr>
                    <td><strong>${esc(g.grade)}</strong></td>
                    <td class="num">${fmtBagsKg(g.inBags, g.grade)}</td>
                    <td class="num">${fmtMoney(g.inExp)}</td>
                    <td class="num">${fmtBagsKg(g.outBags, g.grade)}</td>
                    <td class="num">${fmtMoney(g.outRev)}</td>
                    <td class="num" style="color:${g.pl >= 0 ? 'var(--success)' : 'var(--danger)'}"><strong>${g.pl >= 0 ? '+' : ''}${fmtMoney(g.pl)}</strong></td>
                    <td class="num"><strong>${fmtBagsKg(g.closing, g.grade)}</strong></td>
                    <td class="num">${fmtMoney(g.closingVal)}</td>
                  </tr>`
                )
                .join('')}
            </tbody>
          </table>
        </div>
      </div>
    `;
  }

  // ---------- Modals & Forms ----------
  function openModal(id) {
    document.getElementById(id).hidden = false;
  }

  function closeModal(id) {
    document.getElementById(id).hidden = true;
  }

  function populateBagSizeSelect(selectEl, selectedVal) {
    selectEl.innerHTML = BAG_OPTIONS.map((opt) => `<option value="${esc(opt.label)}">${esc(opt.label)}</option>`).join('');
    if (selectedVal && BAG_WEIGHT_MAP[selectedVal]) selectEl.value = selectedVal;
  }

  function populateSalespersonSelect(selectEl, selectedId) {
    const sp = state.settings.salespersons;
    selectEl.innerHTML = ['p1', 'p2', 'p3']
      .map((id) => `<option value="${id}">${esc(sp[id])}</option>`)
      .join('');
    if (selectedId) selectEl.value = selectedId;
  }

  // Incoming Stock Modal
  function openStockInModal(editId) {
    const form = document.getElementById('stockInForm');
    form.reset();
    document.getElementById('stockInId').value = '';
    populateBagSizeSelect(document.getElementById('siGrade'));
    document.getElementById('siDate').value = todayStr();
    document.getElementById('siTransport').value = '0';
    document.getElementById('siPayMethod').value = 'Paid (Bank/UPI)';
    document.getElementById('siPaidNowWrap').hidden = true;
    document.getElementById('stockInModalTitle').textContent = 'Record Incoming Brown Sugar Stock';

    if (editId) {
      const item = state.stockIns.find((x) => x.id === editId);
      if (item) {
        document.getElementById('stockInModalTitle').textContent = 'Edit Incoming Brown Sugar Stock';
        document.getElementById('stockInId').value = item.id;
        document.getElementById('siDate').value = item.date;
        populateBagSizeSelect(document.getElementById('siGrade'), item.grade);
        document.getElementById('siSupplier').value = item.supplier;
        document.getElementById('siBags').value = item.bags;
        document.getElementById('siPricePerBag').value = item.pricePerBag;
        document.getElementById('siTransport').value = item.transportCost;
        const st = getPaymentStatus(item.totalCost, item.paidAmount);
        document.getElementById('siPayMethod').value =
          st.kind === 'partial' ? 'Partial' : st.kind === 'credit' ? 'Credit' : item.payMethod;
        document.getElementById('siPaidAmount').value = item.paidAmount;
        document.getElementById('siPaidNowWrap').hidden = st.kind !== 'partial';
        document.getElementById('siNotes').value = item.notes || '';
      }
    }
    updateStockInPreview();
    openModal('stockInModal');
  }

  function updateStockInPreview() {
    const grade = document.getElementById('siGrade').value;
    const bagKg = getBagWeightKg(grade);
    const bags = num(document.getElementById('siBags').value);
    const rate = num(document.getElementById('siPricePerBag').value);
    const transport = num(document.getElementById('siTransport').value);
    const total = bags * rate + transport;
    const paidNow = num(document.getElementById('siPaidAmount').value);
    const pending = Math.max(0, total - paidNow);

    document.getElementById('siKgHint').textContent = `Total weight: ${fmtKgVal(bags * bagKg)} (${bagKg} kg/bag)`;
    document.getElementById('siPerKgHint').textContent = `Per kg: ${fmtMoney(rate / bagKg)}`;
    document.getElementById('siTotalPreview').textContent = fmtMoney(total);
    document.getElementById('siPendingHint').textContent = `Pending to supplier: ${fmtMoney(pending)}`;
  }

  // Outgoing Sale Modal
  function setSalePayType(payType) {
    document.getElementById('soPayType').value = payType;
    document.querySelectorAll('.pay-pill').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.payType === payType);
    });
    document.getElementById('soPayModeWrap').hidden = payType === 'credit';
    document.getElementById('soPaidNowWrap').hidden = payType !== 'partial';
    updateSalePreview();
  }

  function openSaleModal(defaultPersonId = 'p1', editId = null) {
    const form = document.getElementById('saleForm');
    form.reset();
    document.getElementById('saleId').value = '';
    populateSalespersonSelect(document.getElementById('soSalesperson'), defaultPersonId);
    populateBagSizeSelect(document.getElementById('soGrade'));
    document.getElementById('soDate').value = todayStr();
    document.getElementById('soPayMethod').value = 'Cash';
    setSalePayType('full');
    document.getElementById('saleModalTitle').textContent = 'Record Outgoing Brown Sugar Sale';

    if (editId) {
      const sale = state.sales.find((x) => x.id === editId);
      if (sale) {
        document.getElementById('saleModalTitle').textContent = 'Edit Outgoing Brown Sugar Sale';
        document.getElementById('saleId').value = sale.id;
        populateSalespersonSelect(document.getElementById('soSalesperson'), sale.salespersonId);
        document.getElementById('soDate').value = sale.date;
        populateBagSizeSelect(document.getElementById('soGrade'), sale.grade);
        document.getElementById('soCustomer').value = sale.customer;
        document.getElementById('soBags').value = sale.bags;
        document.getElementById('soPricePerBag').value = sale.pricePerBag;
        document.getElementById('soPaidAmount').value = sale.paidAmount;
        document.getElementById('soNotes').value = sale.notes || '';

        const st = getPaymentStatus(sale.totalAmount, sale.paidAmount);
        setSalePayType(st.kind === 'paid' ? 'full' : st.kind);

        const baseMode = String(sale.payMethod || 'Cash').replace('Partial (', '').replace(')', '');
        if (['Cash', 'UPI / Online', 'Bank Transfer'].includes(baseMode)) {
          document.getElementById('soPayMethod').value = baseMode;
        }
      }
    }
    updateSalePreview();
    openModal('saleModal');
  }

  function updateSalePreview() {
    const grade = document.getElementById('soGrade').value;
    const bagKg = getBagWeightKg(grade);
    const bags = num(document.getElementById('soBags').value);
    const rate = num(document.getElementById('soPricePerBag').value);
    const total = bags * rate;
    const paidNow = num(document.getElementById('soPaidAmount').value);
    const pending = Math.max(0, total - paidNow);

    const stock = getStockSummary();
    const avail = stock.gradeMap.get(grade)?.availableBags || 0;
    const avgCost = getAvgCostForGrade(grade);
    const estProfit = total - bags * avgCost;

    document.getElementById('soStockAvailHint').textContent = `Available: ${fmtBagsKg(avail, grade)} • Avg cost ${fmtMoney(avgCost)}/bag`;
    document.getElementById('soKgHint').textContent = `Total weight: ${fmtKgVal(bags * bagKg)} (${bagKg} kg/bag)`;
    document.getElementById('soPerKgHint').textContent = `Per kg: ${fmtMoney(rate / bagKg)}`;
    document.getElementById('soTotalPreview').textContent = fmtMoney(total);
    document.getElementById('soPendingHint').textContent = `Pending balance to collect: ${fmtMoney(pending)}`;

    const profitEl = document.getElementById('soProfitPreview');
    if (bags > 0 && rate > 0) {
      profitEl.textContent = `Est. Profit/Loss: ${estProfit >= 0 ? '+' : ''}${fmtMoney(estProfit)}`;
      profitEl.style.color = estProfit >= 0 ? 'var(--success)' : 'var(--danger)';
    } else {
      profitEl.textContent = 'Est. Profit: —';
      profitEl.style.color = 'var(--text-muted)';
    }
  }

  // Rename Modal
  function openRenameModal(focusPid = 'p1') {
    document.getElementById('renP1').value = state.settings.salespersons.p1;
    document.getElementById('renP2').value = state.settings.salespersons.p2;
    document.getElementById('renP3').value = state.settings.salespersons.p3;
    openModal('renameModal');
    const targetMap = { p1: 'renP1', p2: 'renP2', p3: 'renP3' };
    setTimeout(() => document.getElementById(targetMap[focusPid] || 'renP1')?.focus(), 50);
  }

  // Settings Modal
  function openSettingsModal() {
    document.getElementById('setBizName').value = state.settings.businessName;
    document.getElementById('setCurrency').value = state.settings.currency;
    document.getElementById('setP1Name').value = state.settings.salespersons.p1;
    document.getElementById('setP2Name').value = state.settings.salespersons.p2;
    document.getElementById('setP3Name').value = state.settings.salespersons.p3;
    openModal('settingsModal');
  }

  // ---------- CSV Export ----------
  function exportMonthlyCsv() {
    const ym = document.getElementById('reportMonthSelect').value || currentMonthStr();
    const mStockIns = state.stockIns.filter((s) => s.date.startsWith(ym));
    const mSales = state.sales.filter((s) => s.date.startsWith(ym));
    const mExpenses = state.expenses.filter((e) => e.date.startsWith(ym));

    const totalStockExp = mStockIns.reduce((a, s) => a + num(s.totalCost), 0);
    const totalSalesRev = mSales.reduce((a, s) => a + num(s.totalAmount), 0);
    const totalCogs = mSales.reduce((a, s) => a + num(s.bags) * getAvgCostForGrade(s.grade), 0);
    const tradingPL = totalSalesRev - totalCogs;
    const otherExp = mExpenses.reduce((a, e) => a + num(e.amount), 0);

    const csvEsc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const lines = [
      ['Amman Sugars — Brown Sugar Monthly Review Report', fmtMonthLabel(ym), state.settings.businessName],
      [],
      ['Summary Metric', 'Amount'],
      ['Expense on Incoming Stocks (Purchase + Transport)', totalStockExp.toFixed(2)],
      ['Outgoing Stock Sales Revenue', totalSalesRev.toFixed(2)],
      ['Estimated Cost of Stocks Sold (COGS)', totalCogs.toFixed(2)],
      ['Profit / Loss on Stocks Sold', tradingPL.toFixed(2)],
      ['Other Business Expenses', otherExp.toFixed(2)],
      ['Net Profit / Loss (After Expenses)', (tradingPL - otherExp).toFixed(2)],
      [],
      ['OUTGOING SALES (3 SALESPERSONS)'],
      ['Date', 'Salesperson', 'Customer', 'Bag Size', 'Bags', 'Total Kg', 'Price/Bag', 'Total Amount', 'Paid', 'Pending Due', 'Status', 'Notes'],
      ...mSales.map((s) => {
        const st = getPaymentStatus(s.totalAmount, s.paidAmount);
        return [
          s.date,
          state.settings.salespersons[s.salespersonId],
          s.customer,
          s.grade,
          s.bags,
          num(s.bags) * getBagWeightKg(s.grade),
          s.pricePerBag,
          s.totalAmount,
          s.paidAmount,
          st.due.toFixed(2),
          st.label,
          s.notes || ''
        ];
      }),
      [],
      ['INCOMING STOCK PURCHASES'],
      ['Date', 'Supplier', 'Bag Size', 'Bags', 'Total Kg', 'Price/Bag', 'Transport', 'Total Expense', 'Paid', 'Pending Due', 'Payment Mode', 'Notes'],
      ...mStockIns.map((s) => {
        const st = getPaymentStatus(s.totalCost, s.paidAmount);
        return [
          s.date,
          s.supplier,
          s.grade,
          s.bags,
          num(s.bags) * getBagWeightKg(s.grade),
          s.pricePerBag,
          s.transportCost,
          s.totalCost,
          s.paidAmount,
          st.due.toFixed(2),
          s.payMethod,
          s.notes || ''
        ];
      })
    ];

    const csvContent = lines.map((row) => row.map(csvEsc).join(',')).join('\r\n');
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `amman-sugars-report-${ym}.csv`;
    a.click();
    URL.revokeObjectURL(url);
    showToast(`Exported CSV for ${fmtMonthLabel(ym)}`);
  }

  // ---------- Event Wiring ----------
  function initEvents() {
    document.querySelectorAll('.nav-item, .bottom-nav-item').forEach((btn) => {
      btn.addEventListener('click', () => switchView(btn.dataset.view));
    });

    document.getElementById('quickStockInBtn').addEventListener('click', () => openStockInModal());
    document.getElementById('addStockInBtn').addEventListener('click', () => openStockInModal());
    document.getElementById('quickSaleBtn').addEventListener('click', () => {
      const defaultSp = activeWindow !== 'all' ? activeWindow : 'p1';
      openSaleModal(defaultSp);
    });
    document.getElementById('addExpenseBtn').addEventListener('click', () => {
      document.getElementById('expenseForm').reset();
      document.getElementById('exDate').value = todayStr();
      openModal('expenseModal');
    });

    document.getElementById('openSettingsDesktop').addEventListener('click', openSettingsModal);
    document.getElementById('openSettingsMobile').addEventListener('click', openSettingsModal);
    document.getElementById('editNamesBtn').addEventListener('click', () => openRenameModal('p1'));
    document.getElementById('dashEditNamesBtn').addEventListener('click', () => openRenameModal('p1'));

    document.querySelectorAll('[data-close-modal]').forEach((btn) => {
      btn.addEventListener('click', () => closeModal(btn.dataset.closeModal));
    });
    document.querySelectorAll('.modal-backdrop').forEach((backdrop) => {
      backdrop.addEventListener('click', (e) => {
        if (e.target === backdrop) backdrop.hidden = true;
      });
    });

    // Stock In Form live preview & 50% Half button
    ['siGrade', 'siBags', 'siPricePerBag', 'siTransport', 'siPaidAmount'].forEach((id) => {
      document.getElementById(id).addEventListener('input', updateStockInPreview);
      document.getElementById(id).addEventListener('change', updateStockInPreview);
    });
    document.getElementById('siPayMethod').addEventListener('change', (e) => {
      document.getElementById('siPaidNowWrap').hidden = e.target.value !== 'Partial';
      updateStockInPreview();
    });
    document.getElementById('siHalfBtn').addEventListener('click', () => {
      const total =
        num(document.getElementById('siBags').value) * num(document.getElementById('siPricePerBag').value) +
        num(document.getElementById('siTransport').value);
      document.getElementById('siPaidAmount').value = (total / 2).toFixed(2);
      updateStockInPreview();
    });

    document.getElementById('stockInForm').addEventListener('submit', (e) => {
      e.preventDefault();
      const id = document.getElementById('stockInId').value;
      const bags = num(document.getElementById('siBags').value);
      const pricePerBag = num(document.getElementById('siPricePerBag').value);
      const transportCost = num(document.getElementById('siTransport').value);
      const totalCost = bags * pricePerBag + transportCost;
      const payMethod = document.getElementById('siPayMethod').value;
      let paidAmount = totalCost;
      if (payMethod === 'Credit') paidAmount = 0;
      else if (payMethod === 'Partial') paidAmount = Math.min(totalCost, Math.max(0, num(document.getElementById('siPaidAmount').value)));

      const record = {
        id: id || uid('si'),
        date: document.getElementById('siDate').value,
        grade: document.getElementById('siGrade').value,
        supplier: document.getElementById('siSupplier').value.trim(),
        bags,
        pricePerBag,
        transportCost,
        totalCost,
        payMethod,
        paidAmount,
        notes: document.getElementById('siNotes').value.trim(),
        createdAt: new Date().toTimeString().slice(0, 5)
      };

      if (id) {
        const idx = state.stockIns.findIndex((x) => x.id === id);
        if (idx >= 0) state.stockIns[idx] = record;
      } else {
        state.stockIns.push(record);
      }
      saveState();
      closeModal('stockInModal');
      renderCurrentView();
      showToast(id ? 'Incoming stock updated!' : 'Incoming Brown Sugar stock recorded!');
    });

    // Sale Form segmented pills, 50% Half button & live preview
    document.querySelectorAll('.pay-pill').forEach((btn) => {
      btn.addEventListener('click', () => setSalePayType(btn.dataset.payType));
    });
    document.getElementById('soHalfBtn').addEventListener('click', () => {
      const total = num(document.getElementById('soBags').value) * num(document.getElementById('soPricePerBag').value);
      document.getElementById('soPaidAmount').value = (total / 2).toFixed(2);
      updateSalePreview();
    });
    ['soGrade', 'soBags', 'soPricePerBag', 'soPaidAmount'].forEach((id) => {
      document.getElementById(id).addEventListener('input', updateSalePreview);
      document.getElementById(id).addEventListener('change', updateSalePreview);
    });

    document.getElementById('saleForm').addEventListener('submit', (e) => {
      e.preventDefault();
      const id = document.getElementById('saleId').value;
      const grade = document.getElementById('soGrade').value;
      const bags = num(document.getElementById('soBags').value);
      const pricePerBag = num(document.getElementById('soPricePerBag').value);
      const totalAmount = bags * pricePerBag;
      const payType = document.getElementById('soPayType').value;
      const payVia = document.getElementById('soPayMethod').value;

      const stock = getStockSummary();
      const existingSale = id ? state.sales.find((x) => x.id === id) : null;
      const avail =
        (stock.gradeMap.get(grade)?.availableBags || 0) +
        (existingSale && existingSale.grade === grade ? num(existingSale.bags) : 0);
      if (bags > avail) {
        const ok = confirm(
          `Available Brown Sugar (${grade}) is ${fmtBags(avail)}, which is less than ${fmtBags(bags)}. Save this sale anyway?`
        );
        if (!ok) return;
      }

      let paidAmount = totalAmount;
      let payMethod = payVia;
      if (payType === 'credit') {
        paidAmount = 0;
        payMethod = 'Credit';
      } else if (payType === 'partial') {
        paidAmount = Math.min(totalAmount, Math.max(0, num(document.getElementById('soPaidAmount').value)));
        payMethod = `Partial (${payVia})`;
      }

      const record = {
        id: id || uid('so'),
        salespersonId: document.getElementById('soSalesperson').value,
        date: document.getElementById('soDate').value,
        grade,
        customer: document.getElementById('soCustomer').value.trim(),
        bags,
        pricePerBag,
        totalAmount,
        payMethod,
        paidAmount,
        notes: document.getElementById('soNotes').value.trim(),
        createdAt: new Date().toTimeString().slice(0, 5)
      };

      if (id) {
        const idx = state.sales.findIndex((x) => x.id === id);
        if (idx >= 0) state.sales[idx] = record;
      } else {
        state.sales.push(record);
      }
      saveState();
      closeModal('saleModal');
      renderCurrentView();
      showToast(id ? 'Sale updated!' : `Sale saved under ${state.settings.salespersons[record.salespersonId]}!`);
    });

    // Expense Form submit
    document.getElementById('expenseForm').addEventListener('submit', (e) => {
      e.preventDefault();
      state.expenses.push({
        id: uid('ex'),
        date: document.getElementById('exDate').value,
        category: document.getElementById('exCategory').value,
        amount: num(document.getElementById('exAmount').value),
        mode: document.getElementById('exMode').value,
        note: document.getElementById('exNote').value.trim()
      });
      saveState();
      closeModal('expenseModal');
      renderCurrentView();
      showToast('Business expense recorded!');
    });

    // Quick Rename Form submit
    document.getElementById('renameForm').addEventListener('submit', (e) => {
      e.preventDefault();
      state.settings.salespersons = {
        p1: document.getElementById('renP1').value.trim() || 'Person 1',
        p2: document.getElementById('renP2').value.trim() || 'Person 2',
        p3: document.getElementById('renP3').value.trim() || 'Person 3'
      };
      saveState();
      closeModal('renameModal');
      renderCurrentView();
      showToast('Salesperson names updated!');
    });

    // Settings Form submit
    document.getElementById('settingsForm').addEventListener('submit', (e) => {
      e.preventDefault();
      state.settings.businessName = document.getElementById('setBizName').value.trim() || 'Amman Sugars';
      state.settings.currency = document.getElementById('setCurrency').value;
      state.settings.salespersons = {
        p1: document.getElementById('setP1Name').value.trim() || 'Person 1',
        p2: document.getElementById('setP2Name').value.trim() || 'Person 2',
        p3: document.getElementById('setP3Name').value.trim() || 'Person 3'
      };
      saveState();
      closeModal('settingsModal');
      renderCurrentView();
      showToast('Settings saved!');
    });

    // Backup Export / Import / Reset
    document.getElementById('exportJsonBtn').addEventListener('click', () => {
      const blob = new Blob([JSON.stringify(state, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `amman-sugars-backup-${todayStr()}.json`;
      a.click();
      URL.revokeObjectURL(url);
      showToast('Backup downloaded!');
    });

    document.getElementById('importJsonInput').addEventListener('change', (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => {
        try {
          const parsed = JSON.parse(String(reader.result));
          if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.sales)) {
            throw new Error('Invalid backup');
          }
          state = normalizeState(parsed);
          saveState();
          closeModal('settingsModal');
          renderCurrentView();
          showToast('Backup restored. Syncing to cloud…');
        } catch {
          alert('Could not read this backup file. Please select a valid Amman Sugars JSON backup.');
        }
      };
      reader.readAsText(file);
      e.target.value = '';
    });

    document.getElementById('resetAllBtn').addEventListener('click', () => {
      if (!confirm('Delete ALL incoming stock, sales, and expense records? This cannot be undone.')) return;
      state = clone(DEFAULT_STATE);
      saveState();
      closeModal('settingsModal');
      renderCurrentView();
      showToast('All data cleared.');
    });

    // Filters & Tabs
    document.getElementById('stockInSearch').addEventListener('input', renderStockInView);
    document.getElementById('stockInMonthFilter').addEventListener('change', renderStockInView);

    document.querySelectorAll('.window-tab').forEach((tab) => {
      tab.addEventListener('click', () => {
        activeWindow = tab.dataset.window;
        renderSalesWindowsView();
      });
    });

    document.getElementById('salesDateFilter').addEventListener('change', renderSalesWindowsView);
    document.getElementById('salesPayFilter').addEventListener('change', renderSalesWindowsView);
    document.getElementById('clearSalesDateBtn').addEventListener('click', () => {
      document.getElementById('salesDateFilter').value = '';
      document.getElementById('salesPayFilter').value = 'all';
      renderSalesWindowsView();
    });

    document.querySelectorAll('.subtab').forEach((btn) => {
      btn.addEventListener('click', () => {
        activeAccountsTab = btn.dataset.acctTab;
        renderAccountsView();
      });
    });
    document.getElementById('accountsSearch').addEventListener('input', renderAccountsView);
    document.getElementById('receivablesFilter').addEventListener('change', renderAccountsView);

    document.getElementById('reportMonthSelect').addEventListener('change', renderReportView);
    document.getElementById('exportCsvBtn').addEventListener('click', exportMonthlyCsv);
    document.getElementById('printReportBtn').addEventListener('click', () => window.print());

    // Live sync across popped-out salesperson windows
    window.addEventListener('storage', (e) => {
      if (e.key === STORAGE_KEY) {
        state = loadState();
        renderCurrentView();
      }
    });

    // Delegated clicks
    document.addEventListener('click', (e) => {
      const gotoBtn = e.target.closest('[data-goto]');
      if (gotoBtn) {
        if (gotoBtn.dataset.openReceivables) {
          activeAccountsTab = 'receivables';
        }
        switchView(gotoBtn.dataset.goto);
        return;
      }

      const openWin = e.target.closest('[data-open-window]');
      if (openWin) {
        activeWindow = openWin.dataset.openWindow;
        switchView('sales-windows');
        return;
      }

      const renameBtn = e.target.closest('[data-rename-person]');
      if (renameBtn) {
        openRenameModal(renameBtn.dataset.renamePerson);
        return;
      }

      const popoutBtn = e.target.closest('[data-popout-window]');
      if (popoutBtn) {
        const pid = popoutBtn.dataset.popoutWindow;
        const url = new URL(window.location.href);
        url.searchParams.set('person', pid);
        window.open(url.toString(), `amman_sugars_${pid}`, 'width=540,height=820,resizable=yes,scrollbars=yes');
        return;
      }

      const newSaleFor = e.target.closest('[data-new-sale-for]');
      if (newSaleFor) {
        openSaleModal(newSaleFor.dataset.newSaleFor);
        return;
      }

      const editStock = e.target.closest('[data-edit-stock]');
      if (editStock) {
        openStockInModal(editStock.dataset.editStock);
        return;
      }

      const delStock = e.target.closest('[data-del-stock]');
      if (delStock) {
        if (!confirm('Delete this incoming stock entry?')) return;
        state.stockIns = state.stockIns.filter((x) => x.id !== delStock.dataset.delStock);
        saveState();
        renderCurrentView();
        showToast('Incoming stock deleted.');
        return;
      }

      const editSale = e.target.closest('[data-edit-sale]');
      if (editSale) {
        openSaleModal('p1', editSale.dataset.editSale);
        return;
      }

      const delSale = e.target.closest('[data-del-sale]');
      if (delSale) {
        if (!confirm('Delete this sale entry?')) return;
        state.sales = state.sales.filter((x) => x.id !== delSale.dataset.delSale);
        saveState();
        renderCurrentView();
        showToast('Sale deleted.');
        return;
      }

      const collectSale = e.target.closest('[data-collect-sale]');
      if (collectSale) {
        const sale = state.sales.find((x) => x.id === collectSale.dataset.collectSale);
        if (!sale) return;
        const due = num(sale.totalAmount) - num(sale.paidAmount);
        const input = prompt(
          `Collect payment from ${sale.customer} (Already Paid: ${fmtMoney(sale.paidAmount)} | Pending Due: ${fmtMoney(due)}):`,
          String(due)
        );
        if (input === null) return;
        const amt = num(input);
        if (amt <= 0) return;
        sale.paidAmount = Math.min(num(sale.totalAmount), num(sale.paidAmount) + amt);
        if (sale.paidAmount >= sale.totalAmount - 0.01) {
          sale.paidAmount = num(sale.totalAmount);
          sale.payMethod = 'Paid (Settled)';
        }
        saveState();
        renderCurrentView();
        showToast('Payment collected & updated!');
        return;
      }

      const payStock = e.target.closest('[data-pay-stock]');
      if (payStock) {
        const item = state.stockIns.find((x) => x.id === payStock.dataset.payStock);
        if (!item) return;
        const due = num(item.totalCost) - num(item.paidAmount);
        const input = prompt(
          `Pay balance to ${item.supplier} (Already Paid: ${fmtMoney(item.paidAmount)} | Pending Due: ${fmtMoney(due)}):`,
          String(due)
        );
        if (input === null) return;
        const amt = num(input);
        if (amt <= 0) return;
        item.paidAmount = Math.min(num(item.totalCost), num(item.paidAmount) + amt);
        if (item.paidAmount >= item.totalCost - 0.01) {
          item.paidAmount = num(item.totalCost);
          item.payMethod = 'Paid (Settled)';
        }
        saveState();
        renderCurrentView();
        showToast('Supplier payment updated!');
        return;
      }

      const delExp = e.target.closest('[data-del-expense]');
      if (delExp) {
        if (!confirm('Delete this expense entry?')) return;
        state.expenses = state.expenses.filter((x) => x.id !== delExp.dataset.delExpense);
        saveState();
        renderCurrentView();
        showToast('Expense deleted.');
      }
    });
  }

  // ---------- Init ----------
  initEvents();
  document.getElementById('reportMonthSelect').value = currentMonthStr();
  initFirebase();
})();
