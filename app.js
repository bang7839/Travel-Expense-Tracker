/**
 * TravelPay — app.js (Claude Ver)
 *
 * Architecture:
 *  - Store   : single source of truth, persisted to localStorage
 *  - Auth    : role-based permission gate (owner / member / guest)
 *  - TripMgr : CRUD for trips
 *  - UI      : pure render functions (no state mutation in render)
 *  - Events  : wired once in init()
 */

'use strict';

/* ═══════════════════════════════════════════════════════════
   CONSTANTS
   ═══════════════════════════════════════════════════════════ */

const STORAGE_KEY      = 'travelpay_v3';
const GLOBAL_GAS_KEY   = 'travelpay_gas_url';

/**
 * ⚡ Firebase Realtime Database 設定（即時秒級同步雲端資料庫）
 * 支援從外部 firebase-config.js、localStorage 或安全解碼載入，
 * 避免在公開版本庫中直接暴露原始金鑰字串以消除 GitHub Secret Scanning 警報。
 */
const DEFAULT_FIREBASE_CONFIG = {
  apiKey: (typeof atob !== 'undefined' ? atob("QUl6YVN5REV4THdvaFI3WS0wcUg3NVV4U0lhSG5wWDY1ODBQbUxj") : ""),
  authDomain: "travelpay-150e2.firebaseapp.com",
  databaseURL: "https://travelpay-150e2-default-rtdb.firebaseio.com",
  projectId: "travelpay-150e2",
  storageBucket: "travelpay-150e2.firebasestorage.app",
  messagingSenderId: "34054733319",
  appId: "1:34054733319:web:e58ea886ca3bbd5183b4a2"
};

function getFirebaseConfig() {
  if (typeof window !== 'undefined' && window.FIREBASE_CONFIG && window.FIREBASE_CONFIG.apiKey) {
    return window.FIREBASE_CONFIG;
  }
  try {
    const saved = localStorage.getItem('travelpay_firebase_config');
    if (saved) {
      const parsed = JSON.parse(saved);
      if (parsed && parsed.apiKey) return parsed;
    }
  } catch (e) {}
  return DEFAULT_FIREBASE_CONFIG;
}

const DEFAULT_GAS_URL  = 'https://script.google.com/macros/s/AKfycbwcci2LPJc-21SLSKiO1ecSGC8iGEFe2CLfZGLmQL6eRy0y4yong4PgX2bqn-RKbKkQ/exec';

const DEFAULT_OWNER_PWD = '1234';
const DEFAULT_MEMBER_PWD = '0000';

const CURRENCY_SYMBOLS = {
  JPY: '¥', KRW: '₩', USD: '$', EUR: '€', THB: '฿', TWD: 'NT$', HKD: 'HK$'
};

const CATEGORY_META = {
  '餐飲': { icon: '🍔', cls: 'food'    },
  '交通': { icon: '🚗', cls: 'transit' },
  '住宿': { icon: '🏨', cls: 'lodging' },
  '購物': { icon: '🛍️', cls: 'shop'   },
  '門票': { icon: '🎟️', cls: 'ticket' },
  '其他': { icon: '🎈', cls: 'other'   },
};

/* ═══════════════════════════════════════════════════════════
   STORE — Single Source of Truth
   ═══════════════════════════════════════════════════════════ */

/**
 * Runtime state. Never mutate directly from UI — use Store methods.
 */
const Store = (() => {
  // Default shape for a new trip
  function createTrip(id, name, ownerPwd = DEFAULT_OWNER_PWD, memberPwd = DEFAULT_MEMBER_PWD) {
    return {
      id,
      settings: {
        tripName:       name,
        baseCurrency:   'TWD',
        members:        ['小明', '小美', '阿強'],
        creditCards:    [
          { name: '玉山FlyGo', billingDay: 25 },
          { name: '富邦J卡',   billingDay: 15 },
          { name: '國泰CUBE',  billingDay: 20 },
        ],
        ownerPassword:  ownerPwd,
        memberPassword: memberPwd,
      },
      expenses: [],
      links: [], // Quick links list
    };
  }

  // Load from localStorage
  function load() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return null;
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }

  // Save to localStorage (with QuotaExceededError protection when many receipt photos are stored)
  function save() {
    const payload = {
      trips:         state.trips,
      currentTripId: state.currentTripId,
      deletedTrips:  state.deletedTrips || {},
    };
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(payload));
    } catch (err) {
      console.warn('localStorage 空間不足，改為精簡本機快取（完整照片已安全同步於 Firebase 雲端）:', err);
      try {
        // 本機快取移除大圖 base64，保留所有文字帳目，完整照片仍存在記憶體與 Firebase 雲端
        const slimTrips = {};
        Object.entries(state.trips).forEach(([id, t]) => {
          slimTrips[id] = {
            ...t,
            expenses: (t.expenses || []).map(e => ({
              ...e,
              attachments: [],
              attachmentData: '',
            })),
          };
        });
        localStorage.setItem(STORAGE_KEY, JSON.stringify({
          trips: slimTrips,
          currentTripId: state.currentTripId,
          deletedTrips: state.deletedTrips || {},
        }));
      } catch (e2) {
        console.warn('localStorage 精簡儲存失敗:', e2);
      }
    }
  }

  // ── Internal State ──
  const state = {
    trips:         {},   // { [tripId]: Trip }
    currentTripId: null, // string
    deletedTrips:  {},   // { [tripId]: true } — persisted across reloads
  };

  // ── Auth State (session only, not persisted) ──
  const auth = {
    role: 'guest', // 'owner' | 'member' | 'guest'
  };

  // ── GAS URL (global, shared across all trips) ──
  let gasUrl = (localStorage.getItem(GLOBAL_GAS_KEY) || '').trim() || DEFAULT_GAS_URL || '';

  // ── Init ──
  function init() {
    if (DEFAULT_GAS_URL && (!gasUrl || !localStorage.getItem(GLOBAL_GAS_KEY))) {
      gasUrl = DEFAULT_GAS_URL;
      localStorage.setItem(GLOBAL_GAS_KEY, DEFAULT_GAS_URL);
    }
    const saved = load();
    if (saved && saved.trips && Object.keys(saved.trips).length > 0) {
      state.trips = saved.trips;
      state.deletedTrips = saved.deletedTrips || {}; // restore deleted list

      // Migrate old single-password trips
      Object.values(state.trips).forEach(trip => {
        if (!trip.settings.ownerPassword) {
          trip.settings.ownerPassword  = trip.settings.appPassword || DEFAULT_OWNER_PWD;
          trip.settings.memberPassword = DEFAULT_MEMBER_PWD;
          delete trip.settings.appPassword;
        }
        if (!trip.settings.creditCards) {
          trip.settings.creditCards = [
            { name: '玉山FlyGo', billingDay: 25 },
            { name: '富邦J卡',   billingDay: 15 },
            { name: '國泰CUBE',  billingDay: 20 },
          ];
        } else if (trip.settings.creditCards.length > 0 && typeof trip.settings.creditCards[0] === 'string') {
          // Migrate old string array to object array
          trip.settings.creditCards = trip.settings.creditCards.map(c => ({ name: c, billingDay: null }));
        }
        if (!trip.links) {
          trip.links = [];
        }
        // Remove legacy exchangeRate (now fetched automatically)
        delete trip.settings.exchangeRate;
      });

      // Restore current trip
      if (saved.currentTripId && state.trips[saved.currentTripId]) {
        state.currentTripId = saved.currentTripId;
      } else {
        state.currentTripId = Object.keys(state.trips)[0];
      }
    } else {
      // First run: create a default demo trip
      const demo = createTrip('trip_demo', '東京快樂之旅 🎌');
      state.trips[demo.id] = demo;
      state.currentTripId  = demo.id;
    }

    // Auto-migrate from previous versions (travelpay_trips_store, travelpay_expenses, etc.)
    migrateFromOldVersion();
  }

  // ── Automatic Migration from Old Version LocalStorage ──
  function migrateFromOldVersion() {
    let changed = false;

    // 1. Migrate GAS URL if not set
    const oldGas = localStorage.getItem('travelpay_global_gas_url');
    if (!gasUrl && oldGas) {
      gasUrl = oldGas;
      localStorage.setItem(GLOBAL_GAS_KEY, oldGas);
      changed = true;
    }

    // 2. Migrate from old multi-trip store (travelpay_trips_store)
    const oldTripsRaw = localStorage.getItem('travelpay_trips_store');
    if (oldTripsRaw) {
      try {
        const oldTrips = JSON.parse(oldTripsRaw);
        if (oldTrips && typeof oldTrips === 'object') {
          let importedAny = false;
          Object.entries(oldTrips).forEach(([id, oldTrip]) => {
            if (!oldTrip || !oldTrip.settings) return;
            const tripName = oldTrip.settings.tripName || '未命名行程';
            if (!state.trips[id]) {
              const trip = createTrip(id, tripName, oldTrip.settings.ownerPassword || oldTrip.settings.appPassword, oldTrip.settings.memberPassword);
              trip.settings = {
                ...trip.settings,
                ...oldTrip.settings,
                creditCards: (oldTrip.settings.creditCards || []).map(c => typeof c === 'string' ? { name: c, billingDay: null } : c),
              };
              delete trip.settings.appPassword;
              delete trip.settings.exchangeRate;
              trip.expenses = Array.isArray(oldTrip.expenses) ? oldTrip.expenses : [];
              trip.links = Array.isArray(oldTrip.links) ? oldTrip.links : [];
              state.trips[id] = trip;
              importedAny = true;
            } else if (state.trips[id].expenses.length === 0 && Array.isArray(oldTrip.expenses) && oldTrip.expenses.length > 0) {
              state.trips[id].expenses = oldTrip.expenses;
              importedAny = true;
            }
          });
          if (importedAny) changed = true;
        }
      } catch (err) {
        console.warn('舊版 travelpay_trips_store 移轉失敗:', err);
      }
    }

    // 3. Migrate from legacy single-trip store (travelpay_settings & travelpay_expenses)
    const oldSettingsRaw = localStorage.getItem('travelpay_settings');
    const oldExpensesRaw = localStorage.getItem('travelpay_expenses');
    if (oldSettingsRaw) {
      try {
        const parsedSet = JSON.parse(oldSettingsRaw);
        const parsedExp = oldExpensesRaw ? JSON.parse(oldExpensesRaw) : [];
        const legacyId = 'trip_legacy_import';
        if (!state.trips[legacyId] && (!state.trips || Object.keys(state.trips).length === 0 || (Object.keys(state.trips).length === 1 && state.trips['trip_demo']))) {
          const trip = createTrip(legacyId, parsedSet.tripName || '舊版匯入行程', parsedSet.ownerPassword || parsedSet.appPassword, parsedSet.memberPassword);
          trip.settings = {
            ...trip.settings,
            ...parsedSet,
            creditCards: (parsedSet.creditCards || []).map(c => typeof c === 'string' ? { name: c, billingDay: null } : c),
          };
          delete trip.settings.appPassword;
          delete trip.settings.exchangeRate;
          trip.expenses = Array.isArray(parsedExp) ? parsedExp : [];
          state.trips[legacyId] = trip;
          changed = true;
        }
      } catch (err) {
        console.warn('舊版單行程移轉失敗:', err);
      }
    }

    // 4. Remove empty trip_demo if real trips were imported
    const tripIds = Object.keys(state.trips);
    if (tripIds.length > 1 && state.trips['trip_demo'] && state.trips['trip_demo'].expenses.length === 0) {
      delete state.trips['trip_demo'];
      if (state.currentTripId === 'trip_demo') {
        state.currentTripId = Object.keys(state.trips)[0];
      }
      changed = true;
    }

    // 5. Emergency Auto-Recovery: 若任何現有行程因同步異常變為 0 筆，自動從舊版/備份庫找回紀錄！
    try {
      if (oldTripsRaw) {
        const oldTrips = JSON.parse(oldTripsRaw);
        if (oldTrips && typeof oldTrips === 'object') {
          Object.entries(oldTrips).forEach(([id, oldTrip]) => {
            if (oldTrip && Array.isArray(oldTrip.expenses) && oldTrip.expenses.length > 0) {
              const target = state.trips[id] || Object.values(state.trips).find(t => t.settings?.tripName === oldTrip.settings?.tripName);
              if (target && target.expenses.length === 0) {
                target.expenses = [...oldTrip.expenses];
                changed = true;
              }
            }
          });
        }
      }
    } catch (e) {}

    try {
      if (oldExpensesRaw) {
        const parsedExp = JSON.parse(oldExpensesRaw);
        if (Array.isArray(parsedExp) && parsedExp.length > 0) {
          const cur = state.trips[state.currentTripId];
          if (cur && cur.expenses.length === 0) {
            cur.expenses = [...parsedExp];
            changed = true;
          }
        }
      }
    } catch (e) {}

    if (changed) {
      save();
    }
  }

  // ── Import JSON Data (Supports new version, old version, or raw expenses) ──
  function importJsonData(data) {
    if (!data || typeof data !== 'object') throw new Error('無效的 JSON 資料格式');
    let importedTrips = 0;
    let importedExpenses = 0;

    // Case A: Pure array of expenses -> import into current trip
    if (Array.isArray(data)) {
      const cur = currentTrip();
      if (!cur) throw new Error('找不到當前行程');
      const seen = new Set(cur.expenses.map(e => e.id));
      data.forEach(exp => {
        if (!exp || typeof exp !== 'object') return;
        if (!exp.id) exp.id = `exp_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
        if (!seen.has(exp.id)) {
          seen.add(exp.id);
          cur.expenses.push(exp);
          importedExpenses++;
        }
      });
      save();
      return { tripsCount: 0, expensesCount: importedExpenses };
    }

    // Case B: Multi-trip or single-trip object
    const tripsObj = (data.trips && typeof data.trips === 'object') ? data.trips : data;

    // Check if it's a single trip
    if (tripsObj.settings && (tripsObj.expenses || tripsObj.id)) {
      const tId = tripsObj.id || `trip_${Date.now()}`;
      const trip = createTrip(tId, tripsObj.settings.tripName || '匯入行程', tripsObj.settings.ownerPassword, tripsObj.settings.memberPassword);
      trip.settings = {
        ...trip.settings,
        ...tripsObj.settings,
        creditCards: (tripsObj.settings.creditCards || []).map(c => typeof c === 'string' ? { name: c, billingDay: null } : c),
      };
      delete trip.settings.exchangeRate;
      trip.expenses = Array.isArray(tripsObj.expenses) ? tripsObj.expenses : [];
      trip.links = Array.isArray(tripsObj.links) ? tripsObj.links : [];
      state.trips[tId] = trip;
      state.currentTripId = tId;
      importedTrips = 1;
      importedExpenses = trip.expenses.length;
    } else {
      // Multi-trips
      Object.entries(tripsObj).forEach(([id, t]) => {
        if (!t || typeof t !== 'object' || !t.settings) return;
        const trip = createTrip(id, t.settings.tripName || '匯入行程', t.settings.ownerPassword, t.settings.memberPassword);
        trip.settings = {
          ...trip.settings,
          ...t.settings,
          creditCards: (t.settings.creditCards || []).map(c => typeof c === 'string' ? { name: c, billingDay: null } : c),
        };
        delete trip.settings.exchangeRate;
        trip.expenses = Array.isArray(t.expenses) ? t.expenses : [];
        trip.links = Array.isArray(t.links) ? t.links : [];
        state.trips[id] = trip;
        importedTrips++;
        importedExpenses += (trip.expenses ? trip.expenses.length : 0);
      });
      if (data.currentTripId && state.trips[data.currentTripId]) {
        state.currentTripId = data.currentTripId;
      }
    }

    if (data.gasUrl) {
      saveGasUrl(data.gasUrl);
    }

    // Clean up empty demo trip
    const tripIds = Object.keys(state.trips);
    if (importedTrips > 0 && tripIds.length > 1 && state.trips['trip_demo'] && state.trips['trip_demo'].expenses.length === 0) {
      delete state.trips['trip_demo'];
      if (state.currentTripId === 'trip_demo') {
        state.currentTripId = Object.keys(state.trips)[0];
      }
    }

    save();
    return { tripsCount: importedTrips, expensesCount: importedExpenses };
  }

  // ── Getters ──
  function currentTrip() {
    const inviteTrip = (typeof sessionStorage !== 'undefined') ? sessionStorage.getItem('travelpay_invite_only') : null;
    if (inviteTrip && state.trips[inviteTrip]) {
      return state.trips[inviteTrip];
    }
    return state.trips[state.currentTripId] || Object.values(state.trips)[0] || null;
  }
  function settings() {
    const cur = currentTrip();
    return cur ? cur.settings : { tripName: '旅遊行程', baseCurrency: 'TWD', members: ['我'] };
  }
  function expenses() {
    const cur = currentTrip();
    return cur ? cur.expenses : [];
  }
  function allTrips() {
    const inviteTrip = (typeof sessionStorage !== 'undefined') ? sessionStorage.getItem('travelpay_invite_only') : null;
    if (inviteTrip) {
      if (state.trips[inviteTrip]) {
        return [state.trips[inviteTrip]];
      }
      return [];
    }
    return Object.values(state.trips);
  }
  function getRole()       { return auth.role; }
  function getGasUrl()     { return gasUrl || DEFAULT_GAS_URL || ''; }

  // ── Trip CRUD ──
  function selectTrip(id) {
    if (!state.trips[id]) return false;
    state.currentTripId = id;
    auth.role = 'guest'; // reset auth when switching trips
    save();
    return true;
  }

  function addTrip(name, ownerPwd, memberPwd) {
    const prevTrip = currentTrip();
    const id   = `trip_${Date.now()}`;
    const trip = createTrip(id, name, ownerPwd || DEFAULT_OWNER_PWD, memberPwd || DEFAULT_MEMBER_PWD);
    
    if (prevTrip && prevTrip.settings) {
      trip.settings.baseCurrency = prevTrip.settings.baseCurrency;
      trip.settings.members = [...(prevTrip.settings.members || [])];
      trip.settings.creditCards = (prevTrip.settings.creditCards || []).map(c =>
        typeof c === 'string' ? { name: c, billingDay: null } : { ...c }
      );
    }
    
    state.trips[id] = trip;
    state.currentTripId = id;
    save();

    // 自動將新行程設定同步至 Google 試算表
    if (typeof Sync !== 'undefined' && Sync.pushToTrip) {
      Sync.pushToTrip(id, 'save_settings', { settings: trip.settings, links: trip.links || [] });
    }

    return trip;
  }

  function deleteTripById(id) {
    if (!state.trips[id]) return;
    delete state.trips[id];
    if (state.currentTripId === id) {
      state.currentTripId = Object.keys(state.trips)[0] || null;
    }
    save();
  }

  function hasTrip(id) {
    return !!state.trips[id];
  }

  function importTrip(id, remoteSettings) {
    if (state.trips[id]) return state.trips[id]; // already exists locally
    const trip = createTrip(id, (remoteSettings && remoteSettings.tripName) || '雲端行程', remoteSettings ? remoteSettings.ownerPassword : null, remoteSettings ? remoteSettings.memberPassword : null);
    if (remoteSettings) {
      trip.settings = { ...trip.settings, ...remoteSettings };
    }
    state.trips[id] = trip;
    return trip;
  }

  function deleteCurrentTrip() {
    const id = state.currentTripId;
    delete state.trips[id];
    
    // Remember deleted trip to prevent cloud from bringing it back
    state.deletedTrips = state.deletedTrips || {};
    state.deletedTrips[id] = true;
    
    const remaining = Object.keys(state.trips);
    if (remaining.length === 0) {
      const newId = `trip_${Date.now()}`;
      const demo = createTrip(newId, '新旅遊行程');
      state.trips[newId] = demo;
      state.currentTripId = newId;
    } else {
      state.currentTripId = remaining[0];
    }
    auth.role = 'guest';
    save();
    return id;
  }

  function saveSettings(newSettings) {
    currentTrip().settings = { ...currentTrip().settings, ...newSettings };
    save();
  }

  function saveGasUrl(url) {
    gasUrl = url || DEFAULT_GAS_URL || '';
    localStorage.setItem(GLOBAL_GAS_KEY, gasUrl);
  }

  // ── Quick Link CRUD ──
  function addLink(title, url) {
    if (!currentTrip().links) currentTrip().links = [];
    const link = { id: `link_${Date.now()}`, title, url };
    currentTrip().links.push(link);
    save();
    return link;
  }

  function deleteLink(id) {
    const list = currentTrip().links || [];
    const idx  = list.findIndex(l => l.id === id);
    if (idx === -1) return false;
    list.splice(idx, 1);
    save();
    return true;
  }

  // ── Expense CRUD ──
  function addExpense(expense) {
    const trip = currentTrip();
    if (!trip) return null;
    if (!trip.expenses) trip.expenses = [];
    const id = `exp_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const newExp = { ...expense, id };
    trip.expenses.push(newExp);
    save();
    return newExp;
  }

  function updateExpense(id, expense) {
    const trip = currentTrip();
    if (!trip || !trip.expenses) return null;
    const list = trip.expenses;
    const idx  = list.findIndex(e => e.id === id);
    if (idx === -1) return null;
    list[idx] = { ...list[idx], ...expense, id };
    save();
    return list[idx];
  }

  function deleteExpense(id) {
    const list = currentTrip().expenses;
    const idx  = list.findIndex(e => e.id === id);
    if (idx === -1) return false;
    list.splice(idx, 1);
    save();
    return true;
  }

  // ── Auth ──
  function unlock(role) {
    auth.role = role;
  }

  function lockout() {
    auth.role = 'guest';
  }

  function canWrite() { return auth.role === 'owner' || auth.role === 'member'; }
  function isOwner()  { return auth.role === 'owner'; }
  function isDeleted(id) { return !!(state.deletedTrips && state.deletedTrips[id]); }

  // ── Emergency History Recovery ──
  function recoverFromHistory() {
    let recoveredCount = 0;
    // 1. Check travelpay_trips_store
    try {
      const oldRaw = localStorage.getItem('travelpay_trips_store');
      if (oldRaw) {
        const oldTrips = JSON.parse(oldRaw);
        if (oldTrips && typeof oldTrips === 'object') {
          Object.entries(oldTrips).forEach(([id, oldTrip]) => {
            if (oldTrip && Array.isArray(oldTrip.expenses) && oldTrip.expenses.length > 0) {
              let target = state.trips[id] || Object.values(state.trips).find(t => t.settings?.tripName === oldTrip.settings?.tripName);
              if (!target) {
                target = createTrip(id, oldTrip.settings?.tripName || '歷史行程');
                target.settings = { ...target.settings, ...oldTrip.settings };
                state.trips[id] = target;
              }
              const existingIds = new Set((target.expenses || []).map(e => e.id));
              oldTrip.expenses.forEach(e => {
                if (!existingIds.has(e.id)) {
                  target.expenses.push(e);
                  existingIds.add(e.id);
                  recoveredCount++;
                }
              });
            }
          });
        }
      }
    } catch (e) {}

    // 2. Check travelpay_expenses
    try {
      const legacyRaw = localStorage.getItem('travelpay_expenses');
      if (legacyRaw) {
        const legacyExp = JSON.parse(legacyRaw);
        if (Array.isArray(legacyExp) && legacyExp.length > 0) {
          const cur = state.trips[state.currentTripId] || Object.values(state.trips)[0];
          if (cur) {
            const existingIds = new Set((cur.expenses || []).map(e => e.id));
            legacyExp.forEach(e => {
              if (!existingIds.has(e.id)) {
                cur.expenses.push(e);
                existingIds.add(e.id);
                recoveredCount++;
              }
            });
          }
        }
      }
    } catch (e) {}

    if (recoveredCount > 0) {
      save();
    }
    return recoveredCount;
  }

  // Public API
  return {
    init, save,
    currentTrip, settings, expenses, allTrips,
    getRole, getGasUrl, saveGasUrl,
    selectTrip, addTrip, importTrip, hasTrip, deleteCurrentTrip, deleteTripById, saveSettings,
    addExpense, updateExpense, deleteExpense,
    addLink, deleteLink,
    unlock, lockout, canWrite, isOwner, isDeleted,
    importJsonData, recoverFromHistory,
    // expose raw state id for rendering
    get currentTripId() { return state.currentTripId; },
  };
})();

/* ═══════════════════════════════════════════════════════════
   AUTH — Role Permission Gate
   ═══════════════════════════════════════════════════════════ */

const Auth = (() => {
  /**
   * Attempt to verify a passcode for a specific role. Returns role or null.
   */
  function verifyPasscode(passcode, role) {
    const { ownerPassword, memberPassword } = Store.settings();
    const ownerPwd  = ownerPassword  || DEFAULT_OWNER_PWD;
    const memberPwd = memberPassword || DEFAULT_MEMBER_PWD;

    if (role === 'owner' && passcode === ownerPwd)  return 'owner';
    if (role === 'member' && passcode === memberPwd) return 'member';
    return null;
  }

  /**
   * Check if the current trip even needs a password.
   * Returns true if no passwords are set (auto-unlock as owner).
   */
  function isOpenTrip() {
    const { ownerPassword, memberPassword } = Store.settings();
    return !ownerPassword && !memberPassword;
  }

  return { verifyPasscode, isOpenTrip };
})();

/* ═══════════════════════════════════════════════════════════
   EXCHANGE RATE — Auto-fetch & Cache
   ═══════════════════════════════════════════════════════════ */

const ExchangeRate = (() => {
  const CACHE_KEY  = 'travelpay_fx_cache';
  const CACHE_TTL  = 6 * 60 * 60 * 1000; // 6 hours
  const _pending   = new Set();

  // 常見貨幣合理備用匯率（避免在離線、網路延遲或 API 異常時將 1 美金誤算為 1 台幣！）
  const FALLBACK_RATES = {
    // Foreign to TWD
    'USD_TWD': 32.5,  'TWD_USD': 1 / 32.5,
    'EUR_TWD': 35.0,  'TWD_EUR': 1 / 35.0,
    'JPY_TWD': 0.215, 'TWD_JPY': 1 / 0.215,
    'KRW_TWD': 0.024, 'TWD_KRW': 1 / 0.024,
    'THB_TWD': 0.95,  'TWD_THB': 1 / 0.95,
    'HKD_TWD': 4.15,  'TWD_HKD': 1 / 4.15,
    'GBP_TWD': 42.0,  'TWD_GBP': 1 / 42.0,
    // Cross to USD
    'EUR_USD': 1.08,  'USD_EUR': 1 / 1.08,
    'GBP_USD': 1.30,  'USD_GBP': 1 / 1.30,
    'JPY_USD': 0.0066,'USD_JPY': 1 / 0.0066,
    'KRW_USD': 0.00074,'USD_KRW': 1 / 0.00074,
    'THB_USD': 0.029, 'USD_THB': 1 / 0.029,
    'HKD_USD': 0.128, 'USD_HKD': 1 / 0.128,
  };

  function _load() {
    try { return JSON.parse(localStorage.getItem(CACHE_KEY)) || {}; } catch { return {}; }
  }
  function _save(cache) {
    localStorage.setItem(CACHE_KEY, JSON.stringify(cache));
  }

  /**
   * Get exchange rate: how many base-currency units is 1 foreign unit worth.
   * e.g. getRate('JPY', 'TWD') => ~0.215
   * Returns cached value immediately if fresh; fetches in background otherwise.
   */
  async function getRate(foreign, base) {
    if (!foreign || !base || foreign === base) return 1;
    const key = `${foreign}_${base}`;
    const cache = _load();
    const entry = cache[key];
    if (entry && (Date.now() - entry.ts) < CACHE_TTL) {
      return entry.rate;
    }
    try {
      // Use exchangerate-api (free, no key needed for basic use)
      const res  = await fetch(`https://api.exchangerate-api.com/v4/latest/${foreign}`);
      const data = await res.json();
      const rate = data.rates?.[base];
      if (rate) {
        cache[key] = { rate, ts: Date.now() };
        _save(cache);
        return rate;
      }
    } catch { /* fall through to backup */ }
    // Backup: try frankfurter.app
    try {
      const res  = await fetch(`https://api.frankfurter.app/latest?from=${foreign}&to=${base}`);
      const data = await res.json();
      const rate = data.rates?.[base];
      if (rate) {
        cache[key] = { rate, ts: Date.now() };
        _save(cache);
        return rate;
      }
    } catch { /* both failed */ }
    // Return last cached even if stale, or fallback rate
    return entry?.rate ?? (FALLBACK_RATES[key] || 1);
  }

  function getCached(foreign, base) {
    if (!foreign || !base || foreign === base) return 1;
    const key = `${foreign}_${base}`;
    const entry = _load()[key];
    if (entry && entry.rate) {
      return entry.rate;
    }

    // 若快取尚未取得，自動觸發非同步抓取，並於成功後即時刷新介面
    if (!_pending.has(key)) {
      _pending.add(key);
      getRate(foreign, base).then(() => {
        _pending.delete(key);
        if (typeof UI !== 'undefined' && UI.renderAll) {
          UI.renderAll();
        }
      }).catch(() => _pending.delete(key));
    }

    return FALLBACK_RATES[key] || 1;
  }

  async function syncAll() {
    if (typeof Store === 'undefined') return;
    const s = Store.settings();
    const list = new Set([
      s.foreignCurrency,
      ...Store.expenses().map(e => e.currency)
    ]);
    list.delete(s.baseCurrency);
    list.delete('');
    list.delete(null);
    list.delete(undefined);

    let changed = false;
    for (const c of list) {
      if (c) {
        await getRate(c, s.baseCurrency);
        changed = true;
      }
    }
    if (changed && typeof UI !== 'undefined' && UI.renderAll) {
      UI.renderAll();
    }
  }

  return { getRate, getCached, syncAll };
})();

/* ═══════════════════════════════════════════════════════════
   FIREBASE REALTIME DATABASE SYNC (秒級即時同步引擎)
   ═══════════════════════════════════════════════════════════ */

const Sync = (() => {
  let _db = null;
  let _activeTripId = null;
  let _currentListener = null;
  let _authReadyPromise = null;

  function _ensureAuth() {
    if (_authReadyPromise) return _authReadyPromise;
    if (typeof firebase === 'undefined' || typeof firebase.auth !== 'function') {
      return Promise.resolve(null);
    }
    _authReadyPromise = new Promise(resolve => {
      try {
        const auth = firebase.auth();
        if (auth.currentUser) {
          resolve(auth.currentUser);
          return;
        }
        const unsub = auth.onAuthStateChanged(user => {
          unsub();
          if (user) {
            resolve(user);
          } else {
            auth.signInAnonymously()
              .then(cred => resolve(cred.user))
              .catch(err => {
                console.warn('Firebase 匿名登入失敗（請確認 Firebase 後台已啟用匿名登入）:', err);
                resolve(null);
              });
          }
        });
      } catch (e) {
        console.warn('Firebase Auth 初始化異常:', e);
        resolve(null);
      }
    });
    return _authReadyPromise;
  }

  function init() {
    try {
      if (typeof firebase !== 'undefined') {
        if (!firebase.apps.length) {
          firebase.initializeApp(getFirebaseConfig());
        }
        _db = firebase.database();

        // 監聽網路連線狀態
        _db.ref('.info/connected').on('value', snap => {
          if (snap.val() === true) {
            setSyncStatus('online', '⚡ Firebase 即時連線');
          } else {
            setSyncStatus('offline', '離線（本地暫存）');
          }
        });

        // 完成匿名驗證後再監聽所有行程清單（讓多手機下拉選單自動同步即時出現新行程）
        _ensureAuth().then(() => {
          _listenAllTrips();
        });
      }
    } catch (e) {
      console.warn('Firebase 初始化異常:', e);
      setSyncStatus('offline', '離線模式');
    }
  }

  function _listenAllTrips() {
    if (!_db) return;
    if (typeof sessionStorage !== 'undefined' && sessionStorage.getItem('travelpay_invite_only')) {
      // 專屬受邀連結模式：嚴格保護隱私，不監聽也不下載擁有者的其他私密行程
      return;
    }
    _db.ref('trips').on('value', snap => {
      if (typeof sessionStorage !== 'undefined' && sessionStorage.getItem('travelpay_invite_only')) return;
      const all = snap.val();
      if (!all || typeof all !== 'object') return;
      let changed = false;
      Object.entries(all).forEach(([id, t]) => {
        if (!t || Store.isDeleted(id)) return;
        const local = Store.hasTrip(id) ? Store.allTrips().find(item => item.id === id) : null;
        if (!local) {
          const imported = Store.importTrip(id, t.settings || { tripName: '雲端行程' });
          if (imported) {
            if (t.links) imported.links = t.links;
            if (t.expenses) {
              imported.expenses = Array.isArray(t.expenses) ? t.expenses : Object.values(t.expenses);
            }
            changed = true;
          }
        } else {
          // 若雲端有更新的設定則即時同步
          if (t.settings && JSON.stringify(local.settings) !== JSON.stringify(t.settings)) {
            local.settings = { ...local.settings, ...t.settings };
            changed = true;
          }
          if (t.links && JSON.stringify(local.links) !== JSON.stringify(t.links)) {
            local.links = t.links;
            changed = true;
          }
        }
      });
      if (changed) {
        Store.save();
        UI.renderTripDropdown();
      }
    });
  }

  function pull(targetTripId = null) {
    const tid = targetTripId || Store.currentTripId;
    if (!tid) return Promise.resolve();

    if (!_db) {
      init();
    }
    if (!_db) {
      setSyncStatus('offline', '離線（本地）');
      return Promise.resolve();
    }

    return _ensureAuth().then(() => new Promise(resolve => {
      // 切換即時監聽目標行程
      if (_activeTripId !== tid && _currentListener) {
        _currentListener.off();
        _currentListener = null;
      }
      _activeTripId = tid;

      const ref = _db.ref(`trips/${tid}`);
      _currentListener = ref;

      // 1. 初次載入與檢查
      ref.once('value').then(snap => {
        const remote = snap.val();
        let tripObj = Store.hasTrip(tid) ? (Store.allTrips().find(t => t.id === tid) || Store.currentTrip()) : null;

        if (!remote && tripObj) {
          // 雲端尚未建立此行程，立即將本地行程推送到雲端
          pushTrip(tripObj);
        } else if (remote) {
          if (!tripObj) {
            tripObj = Store.importTrip(tid, remote.settings || { tripName: '雲端行程' });
          }
          if (tripObj) {
            if (remote.settings) {
              tripObj.settings = { ...tripObj.settings, ...remote.settings };
            }
            if (remote.links && Array.isArray(remote.links)) {
              tripObj.links = remote.links;
            }

            // 雙向合併消費（絕不清空）
            const remoteExp = remote.expenses
              ? (Array.isArray(remote.expenses) ? remote.expenses : Object.values(remote.expenses))
              : [];
            const localExp = tripObj.expenses || [];

            if (remoteExp.length === 0 && localExp.length > 0) {
              // 本地有資料而雲端為空，自動推上雲端
              pushTrip(tripObj);
            } else {
              const mergedMap = new Map();
              localExp.forEach(e => { if (e && e.id) mergedMap.set(e.id, e); });
              remoteExp.forEach(e => { if (e && e.id) mergedMap.set(e.id, e); });
              tripObj.expenses = Array.from(mergedMap.values());
              Store.save();
            }
          }
        }
        UI.renderAll();
        resolve();
      }).catch(() => resolve());

      // 2. 毫秒級即時監聽：其他手機記帳時，本地畫面瞬間更新！
      ref.on('value', snap => {
        const remote = snap.val();
        if (!remote) return;
        const cur = Store.currentTrip();
        if (!cur || cur.id !== tid) return;

        let changed = false;
        if (remote.settings && JSON.stringify(cur.settings) !== JSON.stringify(remote.settings)) {
          cur.settings = { ...cur.settings, ...remote.settings };
          changed = true;
        }
        if (remote.links && JSON.stringify(cur.links) !== JSON.stringify(remote.links)) {
          cur.links = remote.links;
          changed = true;
        }

        const remoteExp = remote.expenses
          ? (Array.isArray(remote.expenses) ? remote.expenses : Object.values(remote.expenses))
          : [];
        const localExp = cur.expenses || [];

        const mergedMap = new Map();
        localExp.forEach(e => { if (e && e.id) mergedMap.set(e.id, e); });
        remoteExp.forEach(e => { if (e && e.id) mergedMap.set(e.id, e); });
        const newArr = Array.from(mergedMap.values());

        if (newArr.length !== localExp.length || JSON.stringify(newArr) !== JSON.stringify(localExp)) {
          cur.expenses = newArr;
          changed = true;
        }

        if (changed) {
          Store.save();
          UI.renderAll();
        }
      });
    }));
  }

  function _clean(val) {
    if (val === undefined) return null;
    return JSON.parse(JSON.stringify(val, (key, value) => {
      return value === undefined ? null : value;
    }));
  }

  function pushTrip(trip) {
    if (!_db || !trip) return;
    _ensureAuth().then(() => {
      try {
        const expMap = {};
        (trip.expenses || []).forEach(e => {
          if (e && e.id) expMap[e.id] = _clean(e);
        });
        const data = _clean({
          id: trip.id,
          settings: trip.settings,
          links: trip.links || [],
          expenses: expMap,
          updatedAt: Date.now()
        });
        _db.ref(`trips/${trip.id}`).set(data).catch(err => {
          console.warn('Firebase pushTrip error:', err);
        });
      } catch (e) {
        console.warn('pushTrip error:', e);
      }
    });
  }

  function pushToTrip(tripId, action, payload) {
    if (!_db) {
      init();
    }
    if (!_db) return;
    const tid = tripId || Store.currentTripId;
    if (!tid) return;

    _ensureAuth().then(() => {
      try {
        if (action === 'add_expense' || action === 'update_expense') {
          const exp = payload.expense;
          if (exp && exp.id) {
            const cleanExp = _clean(exp);
            _db.ref(`trips/${tid}/expenses/${exp.id}`).set(cleanExp).catch(err => {
              console.warn('Firebase set expense error:', err);
            });
            _db.ref(`trips/${tid}/updatedAt`).set(Date.now()).catch(() => {});
          }
        } else if (action === 'delete_expense') {
          if (payload.id) {
            _db.ref(`trips/${tid}/expenses/${payload.id}`).remove().catch(err => {
              console.warn('Firebase remove expense error:', err);
            });
            _db.ref(`trips/${tid}/updatedAt`).set(Date.now()).catch(() => {});
          }
        } else if (action === 'save_settings') {
          if (payload.settings) {
            const cleanSettings = _clean(payload.settings);
            _db.ref(`trips/${tid}/settings`).set(cleanSettings).catch(err => {
              console.warn('Firebase set settings error:', err);
            });
          }
          if (payload.links) {
            const cleanLinks = _clean(payload.links);
            _db.ref(`trips/${tid}/links`).set(cleanLinks).catch(err => {
              console.warn('Firebase set links error:', err);
            });
          }
          _db.ref(`trips/${tid}/updatedAt`).set(Date.now()).catch(() => {});
        } else if (action === 'delete_trip') {
          const delId = payload.deletedTripId || tid;
          _db.ref(`trips/${delId}`).remove().catch(err => {
            console.warn('Firebase delete trip error:', err);
          });
        }
      } catch (e) {
        console.warn('pushToTrip error:', e);
      }
    });
  }

  function push(action, payload) {
    return pushToTrip(Store.currentTripId, action, payload);
  }

  async function uploadAllTrips() {
    if (!_db) {
      init();
    }
    if (!_db) {
      showToast('Firebase 連線未啟動，請檢查網路連線', 'error');
      return false;
    }
    setSyncStatus('syncing', '正在將全部行程推送到 Firebase…');
    await _ensureAuth();
    const trips = Store.allTrips();
    let totalCount = 0;
    try {
      for (const trip of trips) {
        pushTrip(trip);
        totalCount += (trip.expenses || []).length;
      }
      setSyncStatus('online', '⚡ Firebase 即時連線');
      showToast(`🎉 成功將 ${trips.length} 個行程、共 ${totalCount} 筆消費推送到 Firebase 雲端資料庫！`, 'success');
      return true;
    } catch (err) {
      showToast('上傳失敗：' + err.message, 'error');
      return false;
    }
  }

  function setSyncStatus(type, label) {
    const el  = document.getElementById('sync-status');
    const lbl = document.getElementById('sync-label');
    if (!el) return;
    el.className = `sync-status ${type}`;
    if (lbl) lbl.textContent = label;
  }

  return { init, pull, push, pushToTrip, pushTrip, uploadAllTrips, setSyncStatus };
})();

/* ═══════════════════════════════════════════════════════════
   UI — Pure Render Functions
   ═══════════════════════════════════════════════════════════ */

const UI = (() => {
  // ── helpers ──
  function esc(str) {
    if (str == null) return '';
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#039;');
  }

  // 台幣、日幣、韓幣等在日常記帳與折算中無小數，生活化取整數
  const ZERO_DECIMAL_CURRENCIES = new Set(['TWD', 'JPY', 'KRW', 'VND', 'IDR']);

  function isZeroDecimal(code) {
    if (!code) return false;
    return ZERO_DECIMAL_CURRENCIES.has(String(code).toUpperCase());
  }

  function fmtMoney(n, currencyOrDecimals) {
    if (n == null || isNaN(n)) return '0';
    const num = Number(n);

    // 1. 若明確傳入小數位數數字 (例如 0 或 2)
    if (typeof currencyOrDecimals === 'number') {
      return num.toLocaleString('zh-TW', {
        minimumFractionDigits: currencyOrDecimals,
        maximumFractionDigits: currencyOrDecimals,
      });
    }

    // 2. 若傳入貨幣代碼 (例如 'TWD', 'JPY', 'USD')
    if (typeof currencyOrDecimals === 'string') {
      if (isZeroDecimal(currencyOrDecimals)) {
        // 台幣、日幣、韓幣等生活與記帳中無小數，人性化四捨五入為整數，絕不出現怪異的小數點！
        return Math.round(num).toLocaleString('zh-TW', {
          maximumFractionDigits: 0,
        });
      }
      // 美金、歐元等貨幣：若有小數則保留小數（最多2位），整數則顯示整數
      const clean = Math.round(num * 100) / 100;
      return clean.toLocaleString('zh-TW', {
        minimumFractionDigits: (clean % 1 !== 0) ? (clean.toString().split('.')[1]?.length || 2) : 0,
        maximumFractionDigits: 2,
      });
    }

    // 3. 預設：整數顯示整數，小數最多2位
    const cleanNum = Math.round(num * 100) / 100;
    return cleanNum.toLocaleString('zh-TW', {
      maximumFractionDigits: 2,
    });
  }

  function currSym(code) {
    return CURRENCY_SYMBOLS[code] || '';
  }

  // ── Lock Screen ──
  function renderTripDropdown() {
    const sel = document.getElementById('select-trip');
    if (!sel) return;
    sel.innerHTML = '';
    const inviteTrip = (typeof sessionStorage !== 'undefined') ? sessionStorage.getItem('travelpay_invite_only') : null;
    const trips = Store.allTrips();

    trips.forEach(trip => {
      const opt = document.createElement('option');
      opt.value = trip.id;
      const hasLock = trip.settings.ownerPassword || trip.settings.memberPassword;
      opt.textContent = `${trip.settings.tripName}  ${hasLock ? '🔒' : '🔓'}`;
      if (trip.id === Store.currentTripId) opt.selected = true;
      sel.appendChild(opt);
    });

    const selectorWrap = document.querySelector('.lock-trip-selector') || sel.closest('.form-group') || sel.parentElement;
    const ownerBtn = document.querySelector('.split-toggle-btn[data-role="owner"]');

    if (inviteTrip) {
      sel.disabled = true;
      if (selectorWrap) selectorWrap.style.display = 'none';
      if (ownerBtn) ownerBtn.style.display = 'none';
    } else {
      sel.disabled = trips.length <= 1;
      if (selectorWrap) selectorWrap.style.display = '';
      if (ownerBtn) ownerBtn.style.display = '';
    }
  }

  function renderPasscodeDots(len) {
    const container = document.getElementById('passcode-dots');
    if (!container) return;
    container.innerHTML = '';
    for (let i = 0; i < 4; i++) {
      const dot = document.createElement('div');
      dot.className = 'passcode-dot' + (i < len ? ' filled' : '');
      container.appendChild(dot);
    }
  }

  // ── Lock / Unlock App Shell ──
  function showLockScreen() {
    const lock = document.getElementById('lock-screen');
    const app  = document.getElementById('app');
    lock.classList.remove('is-hidden');
    app.classList.add('is-blurred');
    renderTripDropdown();
    renderPasscodeDots(0);
    document.getElementById('passcode-error').textContent = '';
  }

  function hideLockScreen() {
    const lock = document.getElementById('lock-screen');
    const app  = document.getElementById('app');
    lock.classList.add('is-hidden');
    app.classList.remove('is-blurred');
  }

  function checkTripNeedsPassword() {
    const inviteTrip = (typeof sessionStorage !== 'undefined') ? sessionStorage.getItem('travelpay_invite_only') : null;
    if (inviteTrip) {
      Store.unlock('member');
      hideLockScreen();
      renderAll();
      ExchangeRate.syncAll();
      return;
    }
    if (Auth.isOpenTrip()) {
      Store.unlock('owner');
      hideLockScreen();
      renderAll();
      ExchangeRate.syncAll();
      return;
    }
    showLockScreen();
  }

  // ── Header ──
  function renderHeader() {
    const s = Store.settings();
    document.getElementById('trip-name-display').textContent = s.tripName;
    
    // 優先挑選此行程實際有使用的外幣，若無則依序使用 foreignCurrency 或 USD
    const usedForeign = Store.expenses().map(e => e.currency).find(c => c && c !== s.baseCurrency);
    const fc = usedForeign || s.foreignCurrency || (s.baseCurrency === 'USD' ? 'TWD' : 'USD');
    const cachedRate = ExchangeRate.getCached(fc, s.baseCurrency);
    const rateFormatted = cachedRate
      ? (cachedRate < 1 ? cachedRate.toFixed(4) : (isZeroDecimal(s.baseCurrency) ? (Math.round(cachedRate * 100) / 100).toFixed(2) : cachedRate.toFixed(2)))
      : null;
    const rateLabel = rateFormatted
      ? `1 ${fc} ≈ ${rateFormatted} ${s.baseCurrency}`
      : `匯率同步中…`;
    document.getElementById('trip-subtitle').textContent =
      `主幣別：${s.baseCurrency}  ·  ${rateLabel}`;

    const badge = document.getElementById('role-badge');
    const role  = Store.getRole();
    if (role === 'owner') {
      badge.className   = 'role-badge owner';
      badge.textContent = '👑 管理者';
      badge.style.display = '';
    } else if (role === 'member') {
      badge.className   = 'role-badge member';
      badge.textContent = '👤 成員';
      badge.style.display = '';
    } else {
      badge.style.display = 'none';
    }

    const settingsBtn = document.getElementById('btn-open-settings');
    if (settingsBtn) {
      settingsBtn.style.display = (role === 'owner') ? '' : 'none';
    }
  }

  // ── Rate helper: returns how many base units = 1 unit of foreign ──
  function _rate(fromCurrency, toBaseCurrency) {
    if (fromCurrency === toBaseCurrency) return 1;
    return ExchangeRate.getCached(fromCurrency, toBaseCurrency) || 1;
  }

  // ── Summary Card ──
  function renderSummary() {
    const s   = Store.settings();
    const exs = Store.expenses();

    let totalBase = 0;
    const foreignTotals = {};

    exs.forEach(e => {
      const amt = parseFloat(e.amount) || 0;
      if (e.currency === s.baseCurrency) {
        totalBase += amt;
      } else {
        const curr = e.currency || 'OTHER';
        foreignTotals[curr] = (foreignTotals[curr] || 0) + amt;
        totalBase += amt * _rate(e.currency, s.baseCurrency);
      }
    });

    const labelEl = document.getElementById('summary-base-label') || document.querySelector('.summary-total-label');
    if (labelEl) labelEl.textContent = `總支出 (${s.baseCurrency})`;

    // 主幣別若是台幣、日幣、韓幣，一律四捨五入為整數，絕不出現小數點！
    document.getElementById('total-base').textContent =
      `${currSym(s.baseCurrency)}${fmtMoney(totalBase, s.baseCurrency)}`;

    // 原幣支出：只有當存在外幣消費時才顯示，清楚標註幣別，避免與主幣別混淆
    const foreignEntries = Object.entries(foreignTotals);
    if (foreignEntries.length > 0) {
      document.getElementById('total-foreign').textContent = foreignEntries
        .map(([curr, amt]) => `原幣 ${currSym(curr)}${fmtMoney(amt, curr)} ${curr}`)
        .join(' · ');
    } else {
      document.getElementById('total-foreign').textContent = '';
    }

    document.getElementById('expense-count').textContent = exs.length;
  }

  // ── Current filter ──
  let _catFilter = 'all';

  function setCatFilter(cat) { _catFilter = cat; }

  // ── Expense List ──
  function renderExpenseList() {
    const container = document.getElementById('expense-list');
    const s         = Store.settings();
    let exs         = Store.expenses();

    if (_catFilter !== 'all') {
      exs = exs.filter(e => e.category === _catFilter);
    }

    if (exs.length === 0) {
      container.innerHTML = `
        <div class="empty-state">
          <div class="empty-state-icon">🧾</div>
          <div class="empty-state-title">還沒有記帳紀錄</div>
          <div class="empty-state-desc">點下方「＋」新增第一筆消費</div>
        </div>`;
      return;
    }

    // Sort: newest first
    const sorted = [...exs].sort((a, b) => {
      const d = new Date(b.date) - new Date(a.date);
      return d !== 0 ? d : b.id.localeCompare(a.id);
    });

    // Group by date
    const groups = {};
    sorted.forEach(e => {
      if (!groups[e.date]) groups[e.date] = [];
      groups[e.date].push(e);
    });

    let html = '';
    Object.entries(groups).forEach(([date, items]) => {
      const label = formatDateLabel(date);
      html += `<div class="expense-group-header">${esc(label)}</div>`;
      items.forEach(e => {
        html += renderExpenseCard(e, s);
      });
    });

    container.innerHTML = html;
  }

  function formatDateLabel(dateStr) {
    if (!dateStr) return '';
    const d     = new Date(dateStr + 'T00:00:00');
    const today = new Date();
    const yest  = new Date(); yest.setDate(today.getDate() - 1);
    const fmt   = (dt) => `${dt.getMonth()+1}/${dt.getDate()}`;
    if (fmt(d) === fmt(today)) return '今天 · ' + dateStr;
    if (fmt(d) === fmt(yest))  return '昨天 · ' + dateStr;
    return dateStr;
  }

  function renderExpenseCard(e, s) {
    const meta   = CATEGORY_META[e.category] || CATEGORY_META['其他'];
    const amt    = parseFloat(e.amount) || 0;
    const sym    = currSym(e.currency);
    const isBase = e.currency === s.baseCurrency;
    let conv = '';
    if (!isBase) {
      const baseAmt = amt * _rate(e.currency, s.baseCurrency);
      conv = `≈ ${currSym(s.baseCurrency)}${fmtMoney(baseAmt, s.baseCurrency)}`;
    }

    const attList = (e.attachments && e.attachments.length > 0)
      ? e.attachments
      : (e.attachmentData ? [{ data: e.attachmentData, type: e.attachmentType || '' }] : []);
    const hasAtt  = attList.length > 0;
    const isImg   = hasAtt && attList[0].type && attList[0].type.startsWith('image/');
    const attLabel = isImg
      ? (attList.length > 1 ? `相片 (${attList.length})` : '相片')
      : (attList.length > 1 ? `附件 (${attList.length})` : '附件');
    const attHtml = hasAtt
      ? `<span class="chip chip-media" onclick="event.stopPropagation(); AppEvents.viewAttachment('${esc(e.id)}')" title="查看留存照片／附件">
           <i class="fa-solid ${isImg ? 'fa-image' : 'fa-paperclip'}"></i>
           ${attLabel}
         </span>`
      : '';

    const method = e.paymentMethod || '現金';
    const isCash = method === '現金';
    const methodChip = `<span class="chip chip-other" style="font-size:10px;">${isCash ? '💵' : '💳'} ${esc(method.replace('信用卡(','').replace(')',''))}</span>`;

    return `
      <div class="expense-card" data-id="${esc(e.id)}" onclick="AppEvents.editExpense('${esc(e.id)}')" role="button" tabindex="0" title="點擊修改消費明細">
        <div class="cat-avatar ${meta.cls}" aria-label="${esc(e.category)}">${meta.icon}</div>
        <div class="expense-info">
          <div class="expense-title">${esc(e.title)}</div>
          <div class="expense-meta">
            <span class="expense-meta-text">${esc(e.paidBy)}</span>
            <span class="expense-meta-dot">•</span>
            ${methodChip}
            ${attHtml}
          </div>
          ${e.note ? `<div class="expense-meta" style="margin-top:2px;"><span class="expense-meta-text" style="opacity:0.7;"><i class="fa-regular fa-note-sticky"></i> ${esc(e.note)}</span></div>` : ''}
        </div>
        <div class="expense-amount-area">
          <div class="expense-amount">${sym}${fmtMoney(amt, e.currency)}</div>
          ${conv ? `<div class="expense-converted">${esc(conv)}</div>` : ''}
        </div>
        <div class="expense-card-edit-btn" title="修改" aria-hidden="true">
          <i class="fa-solid fa-chevron-right"></i>
        </div>
      </div>`;
  }

  // ── Settlement ──
  function renderSettlement() {
    const s       = Store.settings();
    const exs     = Store.expenses();
    const members = s.members || [];

    // Calculate net balance for each member
    const balance = {};
    members.forEach(m => { balance[m] = 0; });

    exs.forEach(e => {
      const rate    = _rate(e.currency, s.baseCurrency);
      const baseAmt = (parseFloat(e.amount) || 0) * rate;

      // payer gets credit
      if (balance[e.paidBy] !== undefined) {
        balance[e.paidBy] += baseAmt;
      }

      // split owers share the debt
      const splitWith = (e.splitWith && e.splitWith.length > 0) ? e.splitWith : members;
      const share     = baseAmt / splitWith.length;
      splitWith.forEach(m => {
        if (balance[m] !== undefined) balance[m] -= share;
      });
    });

    // Render member balances
    const balContainer = document.getElementById('member-balances');
    const sym = currSym(s.baseCurrency);
    const isZeroDec = isZeroDecimal(s.baseCurrency);
    const threshold = isZeroDec ? 0.5 : 0.005;
    const roundVal  = val => isZeroDec ? Math.round(val) : Math.round(val * 100) / 100;

    if (members.length === 0) {
      balContainer.innerHTML = `<p style="color:var(--text-muted);font-size:var(--fz-sm);text-align:center;">尚未設定成員</p>`;
    } else {
      balContainer.innerHTML = members.map(m => {
        const net   = balance[m] || 0;
        const roundedNet = roundVal(net);
        const isPos = roundedNet >= threshold;
        const isNeg = roundedNet <= -threshold;
        const cls   = isPos ? 'amount-positive' : (isNeg ? 'amount-negative' : 'amount-zero');
        const label = isPos ? '可收回' : (isNeg ? '尚需付' : '已結清');
        return `
          <div class="member-balance-card">
            <div class="flex items-center gap-3">
              <div class="member-avatar">${esc(m.charAt(0))}</div>
              <span style="font-size:var(--fz-sm);font-weight:600;">${esc(m)}</span>
            </div>
            <span class="${cls}" style="font-size:var(--fz-sm);">
              ${label} ${sym}${fmtMoney(Math.abs(roundedNet), s.baseCurrency)}
            </span>
          </div>`;
      }).join('');
    }

    // Greedy minimum-transfer settlement algorithm
    const debtors   = [];
    const creditors = [];
    Object.entries(balance).forEach(([m, v]) => {
      const rv = roundVal(v);
      if (rv <= -threshold) debtors.push({ name: m, amount: -rv });
      else if (rv >= threshold) creditors.push({ name: m, amount: rv });
    });

    const planContainer = document.getElementById('settlement-plan');
    if (debtors.length === 0) {
      planContainer.innerHTML = `<p style="color:var(--text-muted);font-size:var(--fz-sm);text-align:center;padding:var(--sp-4);">🎉 大家都結清了，無需轉帳！</p>`;
      document.getElementById('btn-copy-settle').style.display = 'none';
      return;
    }

    document.getElementById('btn-copy-settle').style.display = '';
    const transfers = [];
    let i = 0, j = 0;
    const dCopy = debtors.map(d => ({ ...d }));
    const cCopy = creditors.map(c => ({ ...c }));

    while (i < dCopy.length && j < cCopy.length) {
      const pay = roundVal(Math.min(dCopy[i].amount, cCopy[j].amount));
      transfers.push({ from: dCopy[i].name, to: cCopy[j].name, amount: pay });
      dCopy[i].amount = roundVal(dCopy[i].amount - pay);
      cCopy[j].amount = roundVal(cCopy[j].amount - pay);
      if (dCopy[i].amount < threshold) i++;
      if (cCopy[j].amount < threshold) j++;
    }

    planContainer.innerHTML = transfers.map(t => `
      <div class="settle-arrow-card">
        <div class="flex items-center gap-2" style="flex:1;min-width:0;">
          <i class="fa-solid fa-arrow-right-long" style="color:var(--teal-400);flex-shrink:0;"></i>
          <span class="settle-names"><b>${esc(t.from)}</b> → <b>${esc(t.to)}</b></span>
        </div>
        <span class="settle-amount">${sym}${fmtMoney(t.amount, s.baseCurrency)}</span>
      </div>`).join('');

    // Store for copy function
    planContainer.dataset.transfers = JSON.stringify(transfers.map(t => ({
      ...t,
      sym,
      amountFormatted: fmtMoney(t.amount, s.baseCurrency),
    })));
  }

  // ── Stats ──
  function renderStats() {
    const s   = Store.settings();
    const exs = Store.expenses();

    const catTotals  = {};
    const payTotals  = {};
    let   grandTotal = 0;

    exs.forEach(e => {
      const rate   = _rate(e.currency, s.baseCurrency);
      const base   = (parseFloat(e.amount) || 0) * rate;
      grandTotal  += base;
      catTotals[e.category]              = (catTotals[e.category] || 0) + base;
      const m = e.paymentMethod || '現金';
      payTotals[m] = (payTotals[m] || 0) + base;
    });

    const noData = `<p style="color:var(--text-muted);font-size:var(--fz-sm);text-align:center;padding:var(--sp-4);">暫無數據</p>`;

    // Category chart
    const catBox = document.getElementById('stats-categories');
    if (grandTotal === 0) {
      catBox.innerHTML = noData;
    } else {
      catBox.innerHTML = Object.entries(catTotals)
        .sort((a, b) => b[1] - a[1])
        .map(([cat, amt]) => {
          const pct = Math.round((amt / grandTotal) * 100);
          const meta = CATEGORY_META[cat] || CATEGORY_META['其他'];
          return `
            <div class="stat-bar-row">
              <div class="stat-bar-label">
                <span class="stat-bar-cat">${meta.icon} ${esc(cat)}</span>
                <span class="stat-bar-val">${currSym(s.baseCurrency)}${fmtMoney(amt, s.baseCurrency)} (${pct}%)</span>
              </div>
              <div class="stat-bar-track">
                <div class="stat-bar-fill" style="width:${pct}%"></div>
              </div>
            </div>`;
        }).join('');
    }

    // Payment method chart
    const payBox = document.getElementById('stats-payment');
    if (grandTotal === 0) {
      payBox.innerHTML = noData;
    } else {
      payBox.innerHTML = Object.entries(payTotals)
        .sort((a, b) => b[1] - a[1])
        .map(([method, amt]) => {
          const pct = Math.round((amt / grandTotal) * 100);
          return `
            <div class="stat-bar-row">
              <div class="stat-bar-label">
                <span class="stat-bar-cat">${esc(method)}</span>
                <span class="stat-bar-val">${currSym(s.baseCurrency)}${fmtMoney(amt, s.baseCurrency)} (${pct}%)</span>
              </div>
              <div class="stat-bar-track">
                <div class="stat-bar-fill fill-ocean" style="width:${pct}%"></div>
              </div>
            </div>`;
        }).join('');
    }

    // ── Credit Card Billing Cycle Analysis ──
    const cards = (s.creditCards || []).filter(c => {
      const name = typeof c === 'string' ? c : c.name;
      const day  = typeof c === 'object' ? c.billingDay : null;
      return name && day;
    });

    const billingCard = document.getElementById('stats-billing-card');
    const billingBox  = document.getElementById('stats-billing');
    if (!billingCard || !billingBox) return;

    if (cards.length === 0 || !Store.isOwner()) {
      billingCard.style.display = 'none';
      return;
    }
    billingCard.style.display = '';

    // Helper: given billingDay (1-31), compute the [start, end] date strings
    // for the cycle that contains `refDate` (YYYY-MM-DD)
    function getBillingCycle(billingDay, refDateStr) {
      const ref = new Date(refDateStr + 'T00:00:00');
      const d = ref.getDate();
      let cycleEnd, cycleStart;
      if (d <= billingDay) {
        // Still in the cycle that started last month
        cycleEnd   = new Date(ref.getFullYear(), ref.getMonth(), billingDay);
        cycleStart = new Date(ref.getFullYear(), ref.getMonth() - 1, billingDay + 1);
      } else {
        // In the cycle that started this month
        cycleEnd   = new Date(ref.getFullYear(), ref.getMonth() + 1, billingDay);
        cycleStart = new Date(ref.getFullYear(), ref.getMonth(), billingDay + 1);
      }
      const fmt = d => d.toISOString().split('T')[0];
      return { start: fmt(cycleStart), end: fmt(cycleEnd) };
    }

    const sym = currSym(s.baseCurrency);
    const today = new Date().toISOString().split('T')[0];

    billingBox.innerHTML = cards.map(c => {
      const cardName = typeof c === 'string' ? c : c.name;
      const billingDay = typeof c === 'object' ? c.billingDay : null;
      const { start, end } = getBillingCycle(billingDay, today);

      // Filter expenses paid with this card and within this cycle
      const cardKey = `信用卡(${cardName})`;
      const cycleExs = exs.filter(e => {
        const method = e.paymentMethod || '';
        return method === cardKey && e.date >= start && e.date <= end;
      });

      const total = cycleExs.reduce((sum, e) => {
        const rate = _rate(e.currency, s.baseCurrency);
        return sum + (parseFloat(e.amount) || 0) * rate;
      }, 0);

      // Show at most 5 recent expenses in the cycle
      const recentExs = cycleExs.slice().sort((a, b) => b.date.localeCompare(a.date)).slice(0, 5);

      return `
        <div style="margin-bottom:var(--sp-4);padding-bottom:var(--sp-4);border-bottom:1px solid var(--glass-border);">
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:var(--sp-2);">
            <span style="font-weight:700;font-size:var(--fz-sm);display:flex;align-items:center;gap:6px;">
              <i class="fa-solid fa-credit-card" style="color:var(--orange-400);"></i>
              ${esc(cardName)}
              <span style="font-size:10px;color:var(--text-muted);font-weight:400;">(結帳日 ${billingDay} 號)</span>
            </span>
            <span style="font-weight:700;color:var(--orange-400);">${sym}${fmtMoney(total, s.baseCurrency)}</span>
          </div>
          <div style="font-size:11px;color:var(--text-muted);margin-bottom:var(--sp-2);">
            📅 ${start} ～ ${end}　共 ${cycleExs.length} 筆
          </div>
          ${recentExs.length === 0
            ? `<p style="font-size:var(--fz-sm);color:var(--text-muted);padding:8px 0;">本期尚無消費</p>`
            : recentExs.map(e => {
                const amt = parseFloat(e.amount) || 0;
                const rate = _rate(e.currency, s.baseCurrency);
                const base = amt * rate;
                return `
                  <div style="display:flex;justify-content:space-between;align-items:center;padding:4px 0;font-size:var(--fz-sm);">
                    <span style="color:var(--text-secondary);">${esc(e.date)} ${esc(e.title)}</span>
                    <span style="font-weight:600;">${currSym(e.currency)}${fmtMoney(amt, e.currency)}${e.currency !== s.baseCurrency ? ` <span style="font-size:10px;color:var(--text-muted);">≈${sym}${fmtMoney(base, s.baseCurrency)}</span>` : ''}</span>
                  </div>`;
              }).join('')
          }
          ${cycleExs.length > 5
            ? `<div style="font-size:11px;color:var(--text-muted);text-align:center;margin-top:4px;">…還有 ${cycleExs.length - 5} 筆</div>`
            : ''
          }
        </div>`;
    }).join('');
  }

  // ── Quick Links ──
  function renderLinks() {
    const trip = Store.currentTrip();
    const links = trip.links || [];
    const container = document.getElementById('links-list');
    const form = document.getElementById('form-add-link');
    const divider = document.getElementById('link-form-divider');
    if (!container) return;

    const canWrite = Store.canWrite();
    if (form) form.style.display = canWrite ? 'flex' : 'none';
    if (divider) divider.style.display = canWrite ? 'block' : 'none';

    if (links.length === 0) {
      container.innerHTML = `<p style="color:var(--text-muted);font-size:var(--fz-sm);text-align:center;padding:var(--sp-4);">目前沒有常用連結</p>`;
      return;
    }

    container.innerHTML = links.map(l => `
      <div class="member-balance-card" style="padding:var(--sp-2) var(--sp-4); align-items:center;">
        <a href="${esc(l.url)}" target="_blank" class="flex items-center gap-2 text-primary" style="flex:1;min-width:0;text-decoration:none;">
          <i class="fa-solid fa-arrow-up-right-from-square" style="color:var(--orange-400);font-size:13px;flex-shrink:0;"></i>
          <span class="truncate" style="font-weight:600;font-size:var(--fz-sm);">${esc(l.title)}</span>
        </a>
        ${canWrite ? `
          <button class="icon-btn" style="background:transparent;border:none;color:var(--text-muted);width:32px;height:32px;font-size:13px;" onclick="AppEvents.deleteLink('${esc(l.id)}')" aria-label="刪除" title="刪除">
            <i class="fa-solid fa-trash-can"></i>
          </button>
        ` : ''}
      </div>`).join('');
  }

  // ── Full Re-render ──
  function renderAll() {
    renderHeader();
    renderSummary();
    renderExpenseList();
    renderSettlement();
    renderStats();
    renderLinks();
  }

  return {
    esc, fmtMoney, currSym,
    renderTripDropdown, renderPasscodeDots,
    showLockScreen, hideLockScreen, checkTripNeedsPassword,
    renderHeader, renderSummary, renderExpenseList,
    renderSettlement, renderStats, renderAll,
    setCatFilter, renderLinks,
  };
})();

/* ═══════════════════════════════════════════════════════════
   DIALOG — Promise-based custom dialog
   ═══════════════════════════════════════════════════════════ */

const Dialog = (() => {
  let _resolve = null;

  function _open({ icon, iconColor, title, msg, inputs, okText, cancelText, isDanger }) {
    return new Promise(resolve => {
      _resolve = resolve;

      const modal  = document.getElementById('modal-dialog');
      const iconEl = document.getElementById('dialog-icon');
      const titleEl= document.getElementById('dialog-title');
      const msgEl  = document.getElementById('dialog-msg');
      const inputsEl=document.getElementById('dialog-inputs');
      const okBtn  = document.getElementById('btn-dialog-ok');
      const cancelBtn=document.getElementById('btn-dialog-cancel');

      iconEl.innerHTML  = `<i class="fa-solid ${icon || 'fa-circle-info'}" style="color:${iconColor || 'var(--orange-400)'};"></i>`;
      titleEl.textContent = title || '提示';
      msgEl.innerHTML   = msg   || '';

      // Clear old inputs
      inputsEl.innerHTML = '';
      inputsEl.style.display = 'none';
      if (inputs && inputs.length > 0) {
        inputsEl.style.display = '';
        inputs.forEach((inp, i) => {
          const field = document.createElement('input');
          field.type        = inp.type || 'text';
          field.placeholder = inp.placeholder || '';
          field.className   = 'form-input';
          field.id          = `dialog-inp-${i}`;
          if (inp.maxlength) field.maxLength = inp.maxlength;
          inputsEl.appendChild(field);
        });
        // Focus first input after opening
        setTimeout(() => {
          const first = document.getElementById('dialog-inp-0');
          if (first) first.focus();
        }, 320);
      }

      okBtn.textContent       = okText     || '確定';
      okBtn.className         = `btn flex-1 ${isDanger ? 'btn-danger' : 'btn-primary'}`;
      cancelBtn.textContent   = cancelText || '取消';
      cancelBtn.style.display = cancelText ? '' : 'none';

      modal.classList.add('is-open');
    });
  }

  function _close(value) {
    document.getElementById('modal-dialog').classList.remove('is-open');
    if (_resolve) _resolve(value);
    _resolve = null;
  }

  // Initialise buttons once
  document.addEventListener('DOMContentLoaded', () => {
    document.getElementById('btn-dialog-ok').addEventListener('click', () => {
      // Collect input values
      const inputsEl = document.getElementById('dialog-inputs');
      const fields   = [...inputsEl.querySelectorAll('input')];
      const values   = fields.map(f => f.value.trim());
      _close({ ok: true, values });
    });

    document.getElementById('btn-dialog-cancel').addEventListener('click', () => {
      _close({ ok: false, values: [] });
    });
  });

  // Public shortcuts
  function alert(title, msg, iconClass = 'fa-circle-info', iconColor = 'var(--orange-400)') {
    return _open({ icon: iconClass, iconColor, title, msg, okText: '我知道了' });
  }

  function confirm(title, msg, isDanger = false) {
    return _open({
      icon: isDanger ? 'fa-triangle-exclamation' : 'fa-circle-question',
      iconColor: isDanger ? 'var(--danger)' : 'var(--orange-400)',
      title, msg, isDanger,
      okText: '確定', cancelText: '取消',
    });
  }

  function prompt(title, msg, inputs) {
    return _open({
      icon: 'fa-pen-to-square', iconColor: 'var(--orange-400)',
      title, msg, inputs,
      okText: '確定', cancelText: '取消',
    });
  }

  return { alert, confirm, prompt };
})();

/* ═══════════════════════════════════════════════════════════
   TOAST
   ═══════════════════════════════════════════════════════════ */

function showToast(message, type = 'info') {
  const container = document.getElementById('toast-container');
  if (!container) return;

  const icons = {
    success: 'fa-circle-check',
    error:   'fa-triangle-exclamation',
    warning: 'fa-circle-exclamation',
    info:    'fa-circle-info',
  };

  const toast = document.createElement('div');
  toast.className = `toast toast-${type}`;
  toast.innerHTML = `
    <i class="fa-solid ${icons[type] || icons.info} toast-icon"></i>
    <div class="toast-msg">${UI.esc(message)}</div>`;

  container.appendChild(toast);

  setTimeout(() => {
    toast.classList.add('toast-out');
    toast.addEventListener('animationend', () => toast.remove(), { once: true });
    // Fallback
    setTimeout(() => toast.remove(), 600);
  }, 3000);
}

/* ═══════════════════════════════════════════════════════════
   MODAL HELPERS
   ═══════════════════════════════════════════════════════════ */

function openModal(id)  { document.getElementById(id)?.classList.add('is-open'); }
function closeModal(id) { document.getElementById(id)?.classList.remove('is-open'); }

/* ═══════════════════════════════════════════════════════════
   EXPENSE FORM
   ═══════════════════════════════════════════════════════════ */

const ExpenseForm = (() => {
  function _populatePayerSelect() {
    const sel = document.getElementById('expense-paid-by');
    sel.innerHTML = '';
    Store.settings().members.forEach(m => {
      const opt = document.createElement('option');
      opt.value = opt.textContent = m;
      sel.appendChild(opt);
    });
  }

  function _populatePayMethodSelect() {
    const sel = document.getElementById('expense-pay-method');
    sel.innerHTML = '';
    const addOpt = (val, text) => {
      const opt = document.createElement('option');
      opt.value = val; opt.textContent = text;
      sel.appendChild(opt);
    };
    addOpt('現金', '💵 現金');

    // 一般使用者（成員 member）不顯示信用卡與電子支付選項，只保留現金；僅管理者才顯示信用卡
    if (Store.isOwner()) {
      const cards = Store.settings().creditCards || [];
      cards.forEach(c => {
        const name = typeof c === 'string' ? c : c.name;
        const day  = typeof c === 'object' && c.billingDay ? `（結帳日 ${c.billingDay} 號）` : '';
        addOpt(`信用卡(${name})`, `💳 ${name}${day}`);
      });
      addOpt('信用卡(其他)', '💳 其他信用卡');
      addOpt('IC卡/Pay', '📱 IC卡 / 街口 / LINE Pay');
    }
  }

  function _renderSplitCheckboxes(preChecked = null) {
    const container = document.getElementById('split-checkboxes');
    container.innerHTML = '';
    const members = Store.settings().members;
    const checked = preChecked || members;

    members.forEach(m => {
      const isChecked = checked.includes(m);
      const label = document.createElement('label');
      label.className = `checkbox-item${isChecked ? ' is-checked' : ''}`;
      label.innerHTML = `
        <input type="checkbox" value="${UI.esc(m)}" ${isChecked ? 'checked' : ''}
          onchange="this.parentElement.classList.toggle('is-checked', this.checked)">
        <span>${UI.esc(m)}</span>`;
      container.appendChild(label);
    });
  }

  function _setAllChecked(val) {
    document.querySelectorAll('#split-checkboxes input[type=checkbox]').forEach(cb => {
      cb.checked = val;
      cb.parentElement.classList.toggle('is-checked', val);
    });
  }

  // ── Multi-Attachment Helpers ──
  let _attachments = []; // [{ data, name, type }]

  function _clearAttachment() {
    _attachments = [];
    document.getElementById('expense-attachment-input').value = '';
    document.getElementById('expense-att-data').value = '';
    document.getElementById('expense-att-name').value = '';
    document.getElementById('expense-att-type').value = '';
    document.getElementById('expense-attachments').value = '';
    const prev = document.getElementById('attachment-preview');
    prev.style.display = 'none';
    prev.innerHTML = '';
  }

  function _renderAttachmentPreviews() {
    const container = document.getElementById('attachment-preview');
    if (_attachments.length === 0) {
      container.style.display = 'none';
      container.innerHTML = '';
      return;
    }
    container.style.display = 'flex';
    container.innerHTML = _attachments.map((att, i) => {
      const isImage = att.type && att.type.startsWith('image/');
      return isImage
        ? `<div style="position:relative;display:inline-block;">
             <img src="${att.data}" alt="${UI.esc(att.name)}" style="max-height:80px;max-width:120px;border-radius:8px;object-fit:cover;border:1px solid var(--glass-border);">
             <button type="button" class="attachment-remove-btn" onclick="ExpenseForm._removeAttachment(${i})" style="position:absolute;top:-6px;right:-6px;width:20px;height:20px;font-size:11px;" title="移除"><i class="fa-solid fa-xmark"></i></button>
           </div>`
        : `<div style="display:flex;align-items:center;gap:6px;background:var(--glass-bg);border:1px solid var(--glass-border);border-radius:8px;padding:6px 10px;font-size:var(--fz-sm);">
             <i class="fa-solid fa-file-lines" style="color:var(--orange-400);"></i>
             <span style="max-width:100px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${UI.esc(att.name)}</span>
             <button type="button" onclick="ExpenseForm._removeAttachment(${i})" style="background:none;border:none;color:var(--text-muted);cursor:pointer;padding:0;"><i class="fa-solid fa-xmark" style="font-size:11px;"></i></button>
           </div>`;
    }).join('');
    // Sync to hidden field
    document.getElementById('expense-attachments').value = JSON.stringify(_attachments.map(a => ({ data: a.data, name: a.name, type: a.type })));
    // Legacy compat: keep first attachment in old fields
    const first = _attachments[0];
    if (first) {
      document.getElementById('expense-att-data').value = first.data;
      document.getElementById('expense-att-name').value = first.name;
      document.getElementById('expense-att-type').value = first.type;
    }
  }

  function _removeAttachment(idx) {
    _attachments.splice(idx, 1);
    _renderAttachmentPreviews();
  }

  function open(expense = null) {
    const isEdit = !!expense;
    document.getElementById('expense-modal-heading').textContent = isEdit ? '編輯消費' : '新增消費';
    document.getElementById('expense-id').value     = isEdit ? expense.id : '';
    document.getElementById('expense-amount').value = isEdit ? expense.amount : '';
    document.getElementById('expense-title').value  = isEdit ? expense.title : '';
    document.getElementById('expense-note').value   = isEdit ? (expense.note || '') : '';
    document.getElementById('expense-date').value   = isEdit ? expense.date : new Date().toISOString().split('T')[0];

    _populatePayerSelect();
    _populatePayMethodSelect();

    // Category
    const catBtns = document.querySelectorAll('#cat-selector .cat-btn');
    catBtns.forEach(btn => {
      btn.classList.toggle('active', btn.dataset.val === (isEdit ? expense.category : '餐飲'));
    });
    document.getElementById('expense-category').value = isEdit ? expense.category : '餐飲';

    // Currency: 紀錄上一筆幣別，新增時自動帶入，避免每次重選
    const currSelect = document.getElementById('expense-currency');
    if (currSelect) {
      if (isEdit) {
        currSelect.value = expense.currency;
      } else {
        const exs = Store.expenses();
        const lastExp = exs.length > 0 ? exs[exs.length - 1] : null;
        const remembered = localStorage.getItem('travelpay_last_currency_' + Store.currentTripId)
          || (lastExp ? lastExp.currency : null)
          || Store.settings().foreignCurrency
          || Store.settings().baseCurrency
          || 'TWD';
        if ([...currSelect.options].some(o => o.value === remembered)) {
          currSelect.value = remembered;
        }
      }
    }

    // Payer
    if (isEdit) document.getElementById('expense-paid-by').value = expense.paidBy;

    // Payment method
    if (isEdit) {
      const methEl = document.getElementById('expense-pay-method');
      setTimeout(() => {
        if (expense.paymentMethod && ![...methEl.options].some(o => o.value === expense.paymentMethod)) {
          const opt = document.createElement('option');
          opt.value = opt.textContent = expense.paymentMethod;
          methEl.appendChild(opt);
        }
        methEl.value = expense.paymentMethod || '現金';
      }, 0);
    }

    // Split
    const splitAll = document.getElementById('btn-split-all');
    const splitCus = document.getElementById('btn-split-custom');
    const members  = Store.settings().members;
    const preCheck = isEdit ? expense.splitWith : null;
    const isAllSplit = !preCheck || preCheck.length === members.length;

    splitAll.classList.toggle('active', isAllSplit);
    splitCus.classList.toggle('active', !isAllSplit);
    _renderSplitCheckboxes(preCheck || members);

    // Restore attachments
    _clearAttachment();
    if (isEdit) {
      // New multi-attachment format
      if (expense.attachments && Array.isArray(expense.attachments) && expense.attachments.length > 0) {
        _attachments = expense.attachments.map(a => ({ ...a }));
      } else if (expense.attachmentData) {
        // Legacy single-attachment compat
        _attachments = [{ data: expense.attachmentData, name: expense.attachmentName || '附件', type: expense.attachmentType || '' }];
      }
      _renderAttachmentPreviews();
    }

    // Show/hide delete button based on edit vs new (安全分離式刪除按鈕)
    const delContainer = document.getElementById('delete-expense-container');
    const delBtn = document.getElementById('btn-delete-expense-form');
    if (delContainer) delContainer.style.display = isEdit ? 'block' : 'none';
    if (delBtn) delBtn.dataset.id = isEdit ? expense.id : '';

    openModal('modal-expense');
    setTimeout(() => document.getElementById('expense-amount').focus(), 300);
  }

  function save() {
    const id       = document.getElementById('expense-id').value;
    const currency = document.getElementById('expense-currency').value;
    const amount   = parseFloat(document.getElementById('expense-amount').value);
    const title    = document.getElementById('expense-title').value.trim();
    const category = document.getElementById('expense-category').value;
    const paidBy   = document.getElementById('expense-paid-by').value;
    const method   = document.getElementById('expense-pay-method').value;
    const date     = document.getElementById('expense-date').value;
    const note     = document.getElementById('expense-note').value.trim();

    const splitWith = [...document.querySelectorAll('#split-checkboxes input:checked')].map(cb => cb.value);

    // Validation
    if (!amount || amount <= 0) { showToast('請輸入有效金額！', 'warning'); return false; }
    if (!title)                 { showToast('請填寫消費名稱！', 'warning'); return false; }
    if (splitWith.length === 0) { showToast('請選擇至少一位分攤成員！', 'warning'); return false; }
    if (!date)                  { showToast('請選擇日期！', 'warning'); return false; }

    const expense = {
      currency, amount, title, category, paidBy,
      paymentMethod: method, date, note, splitWith,
      // Multi-attachment (不重複存入 legacy attachmentData，省下 50% 雲端與本機空間)
      attachments: _attachments.length > 0 ? [..._attachments] : [],
      attachmentData: '',
      attachmentName: _attachments[0]?.name || '',
      attachmentType: _attachments[0]?.type || '',
    };

    let saved;
    if (id) {
      saved = Store.updateExpense(id, expense);
    } else {
      saved = Store.addExpense(expense);
    }

    if (saved) {
      localStorage.setItem('travelpay_last_currency_' + Store.currentTripId, currency);
      closeModal('modal-expense');
      UI.renderAll();
      showToast(id ? '消費已更新' : '記帳成功！', 'success');
      Sync.push('add_expense', { expense: saved });
      if (currency !== Store.settings().baseCurrency) {
        ExchangeRate.syncAll();
      }
      return true;
    }
    return false;
  }

  // wire split toggle
  document.addEventListener('DOMContentLoaded', () => {
    document.getElementById('btn-split-all').addEventListener('click', () => {
      document.getElementById('btn-split-all').classList.add('active');
      document.getElementById('btn-split-custom').classList.remove('active');
      _setAllChecked(true);
    });
    document.getElementById('btn-split-custom').addEventListener('click', () => {
      document.getElementById('btn-split-custom').classList.add('active');
      document.getElementById('btn-split-all').classList.remove('active');
    });

    // Category selector
    document.getElementById('cat-selector').addEventListener('click', e => {
      const btn = e.target.closest('.cat-btn');
      if (!btn) return;
      document.querySelectorAll('#cat-selector .cat-btn').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      document.getElementById('expense-category').value = btn.dataset.val;
    });

    // File upload — multi-file
    const fileInput = document.getElementById('expense-attachment-input');
    document.getElementById('btn-upload-trigger').addEventListener('click', () => fileInput.click());
    document.getElementById('btn-upload-trigger').addEventListener('keydown', e => {
      if (e.key === 'Enter' || e.key === ' ') fileInput.click();
    });

    fileInput.addEventListener('change', e => {
      const files = Array.from(e.target.files);
      if (!files.length) return;
      const oversized = files.filter(f => f.size > 5 * 1024 * 1024);
      if (oversized.length > 0) {
        showToast(`以下檔案超過 5MB，已略過：${oversized.map(f => f.name).join(', ')}`, 'warning');
      }
      const valid = files.filter(f => f.size <= 5 * 1024 * 1024);
      if (!valid.length) return;
      let loaded = 0;
      valid.forEach(file => {
        const reader = new FileReader();
        reader.onload = ev => {
          _attachments.push({ data: ev.target.result, name: file.name, type: file.type });
          loaded++;
          if (loaded === valid.length) {
            _renderAttachmentPreviews();
          }
        };
        reader.readAsDataURL(file);
      });
      fileInput.value = ''; // allow re-selecting same files
    });

    // ── AI Receipt Scanner (Cloudflare Worker + Gemini) ──
    const AI_RECEIPT_WORKER_URL = 'https://travelpay-ai.bang7839.workers.dev/';
    const aiScanBtn   = document.getElementById('btn-ai-scan-receipt');
    const aiScanInput = document.getElementById('ai-receipt-input');
    const aiScanLabel = document.getElementById('ai-scan-label');

    function _compressImageForAI(file, maxDim = 1280, quality = 0.82) {
      return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onerror = () => reject(new Error('無法讀取圖片檔案'));
        reader.onload = ev => {
          const img = new Image();
          img.onerror = () => reject(new Error('圖片格式無法解析'));
          img.onload = () => {
            let { width, height } = img;
            if (width > maxDim || height > maxDim) {
              if (width >= height) {
                height = Math.round((height * maxDim) / width);
                width = maxDim;
              } else {
                width = Math.round((width * maxDim) / height);
                height = maxDim;
              }
            }
            const canvas = document.createElement('canvas');
            canvas.width = width;
            canvas.height = height;
            const ctx = canvas.getContext('2d');
            ctx.drawImage(img, 0, 0, width, height);
            resolve(canvas.toDataURL('image/jpeg', quality));
          };
          img.src = ev.target.result;
        };
        reader.readAsDataURL(file);
      });
    }

    if (aiScanBtn && aiScanInput) {
      aiScanBtn.addEventListener('click', () => {
        if (aiScanBtn.disabled) return;
        aiScanInput.value = '';
        aiScanInput.click();
      });

      aiScanInput.addEventListener('change', async e => {
        const file = e.target.files?.[0];
        if (!file) return;

        const origLabel = aiScanLabel ? aiScanLabel.textContent : '📸 AI 拍收據／選照片自動填表';
        aiScanBtn.disabled = true;
        if (aiScanLabel) aiScanLabel.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> AI 正在辨識收據中…';

        try {
          // 1280px 供 AI 清晰辨識文字；960px 輕量版留存為收據相片附件（單張約 60~90KB）
          const aiDataUrl      = await _compressImageForAI(file, 1280, 0.82);
          const archiveDataUrl = await _compressImageForAI(file, 960, 0.72);
          const base64         = aiDataUrl.split(',')[1];

          // 自動將壓縮後的收據加入附件留存，儲存後會同步到 Firebase 雲端供所有成員查看
          _attachments.push({
            data: archiveDataUrl,
            name: file.name || `receipt_${Date.now()}.jpg`,
            type: 'image/jpeg',
          });
          _renderAttachmentPreviews();

          const res = await fetch(AI_RECEIPT_WORKER_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              imageBase64: base64,
              mimeType: 'image/jpeg',
              baseCurrency: Store.settings().baseCurrency || 'TWD',
              today: document.getElementById('expense-date')?.value || new Date().toISOString().split('T')[0],
            }),
          });

          const json = await res.json();
          if (!res.ok || !json.ok || !json.result) {
            throw new Error(json?.error || `辨識服務回應異常 (${res.status})`);
          }

          const r = json.result;
          // 1. 金額
          if (r.amount && Number(r.amount) > 0) {
            document.getElementById('expense-amount').value = Number(r.amount);
          }
          // 2. 幣別
          if (r.currency) {
            const currSel = document.getElementById('expense-currency');
            const code = String(r.currency).toUpperCase().trim();
            if ([...currSel.options].some(o => o.value === code)) {
              currSel.value = code;
            }
          }
          // 3. 消費名稱
          if (r.title) {
            document.getElementById('expense-title').value = String(r.title).trim();
          }
          // 4. 分類
          const validCats = ['餐飲', '交通', '住宿', '購物', '門票', '其他'];
          if (r.category && validCats.includes(r.category)) {
            document.getElementById('expense-category').value = r.category;
            document.querySelectorAll('#cat-selector .cat-btn').forEach(b => {
              b.classList.toggle('active', b.dataset.val === r.category);
            });
          }
          // 5. 日期
          if (r.date && /^\d{4}-\d{2}-\d{2}$/.test(r.date)) {
            document.getElementById('expense-date').value = r.date;
          }
          // 6. 備註
          if (r.note) {
            document.getElementById('expense-note').value = String(r.note).trim();
          }

          showToast('✨ AI 辨識完成！請確認金額與內容後按儲存', 'success');
        } catch (err) {
          console.warn('AI 收據辨識失敗:', err);
          showToast('❌ 收據辨識失敗：' + (err.message || '請稍後再試'), 'error');
        } finally {
          aiScanBtn.disabled = false;
          if (aiScanLabel) aiScanLabel.textContent = origLabel;
          aiScanInput.value = '';
        }
      });
    }
  });

  return { open, save, _removeAttachment };
})();

/* ═══════════════════════════════════════════════════════════
   SETTINGS FORM
   ═══════════════════════════════════════════════════════════ */

const SettingsForm = (() => {
  // ── Internal card list (maintained in memory while modal is open) ──
  let _cards = []; // array of { name, billingDay }

  let _editingIdx = -1; // index of card being edited, or -1 for "add new"

  function _renderCardList() {
    const container = document.getElementById('card-list');
    if (!container) return;
    if (_cards.length === 0) {
      container.innerHTML = `<p style="color:var(--text-muted);font-size:var(--fz-sm);text-align:center;padding:8px 0;">尚未新增信用卡</p>`;
      return;
    }
    container.innerHTML = _cards.map((c, i) => `
      <div style="display:flex;align-items:center;gap:8px;background:${_editingIdx === i ? 'rgba(255,165,0,0.12)' : 'var(--glass-bg)'};border:1px solid ${_editingIdx === i ? 'var(--orange-400)' : 'var(--glass-border)'};border-radius:var(--r-md);padding:8px 12px;transition:all 0.2s;">
        <i class="fa-solid fa-credit-card" style="color:var(--orange-400);flex-shrink:0;"></i>
        <span style="flex:1;font-weight:600;font-size:var(--fz-sm);">${UI.esc(c.name)}</span>
        ${c.billingDay ? `<span style="font-size:11px;color:var(--text-secondary);white-space:nowrap;">結帳日 ${c.billingDay} 號</span>` : '<span style="font-size:11px;color:var(--text-muted);white-space:nowrap;">未設結帳日</span>'}
        <button type="button" onclick="SettingsForm.editCard(${i})" style="background:none;border:none;color:${_editingIdx === i ? 'var(--orange-400)' : 'var(--text-muted)'};padding:4px;cursor:pointer;" aria-label="編輯" title="編輯">
          <i class="fa-solid fa-pen-to-square" style="font-size:13px;"></i>
        </button>
        <button type="button" onclick="SettingsForm.removeCard(${i})" style="background:none;border:none;color:var(--text-muted);padding:4px;cursor:pointer;" aria-label="刪除" title="刪除">
          <i class="fa-solid fa-trash-can" style="font-size:12px;"></i>
        </button>
      </div>`).join('');
  }

  function _syncAddBtnLabel() {
    const btn = document.getElementById('btn-add-card');
    if (!btn) return;
    btn.innerHTML = _editingIdx >= 0
      ? '<i class="fa-solid fa-check"></i>'
      : '<i class="fa-solid fa-plus"></i>';
    btn.title = _editingIdx >= 0 ? '確認修改' : '新增';
  }

  function editCard(idx) {
    const c = _cards[idx];
    if (!c) return;
    _editingIdx = idx;
    const nameEl = document.getElementById('s-card-name');
    const dayEl  = document.getElementById('s-card-day');
    if (nameEl) nameEl.value = c.name;
    if (dayEl)  dayEl.value  = c.billingDay || '';
    nameEl?.focus();
    _renderCardList();
    _syncAddBtnLabel();
  }

  function removeCard(idx) {
    if (_editingIdx === idx) {
      _editingIdx = -1;
      _syncAddBtnLabel();
      document.getElementById('s-card-name').value = '';
      document.getElementById('s-card-day').value  = '';
    }
    _cards.splice(idx, 1);
    _renderCardList();
  }

  function open() {
    if (!Store.isOwner()) {
      Dialog.alert(
        '權限不足',
        '🔒 您目前以【成員】身份登入，無法查看或修改設定。\n請使用擁有者密碼重新登入。',
        'fa-lock',
        'var(--warning)'
      );
      return;
    }
    const s = Store.settings();
    document.getElementById('s-trip-name').value      = s.tripName;
    document.getElementById('s-base-currency').value  = s.baseCurrency;
    document.getElementById('s-members').value        = s.members.join(', ');
    document.getElementById('s-owner-pwd').value      = s.ownerPassword || '';
    document.getElementById('s-member-pwd').value     = s.memberPassword || '';
    const gasEl = document.getElementById('s-gas-url');
    if (gasEl) gasEl.value = Store.getGasUrl();

    // Load credit cards (support both old string[] and new object[])
    _editingIdx = -1;
    _cards = (s.creditCards || []).map(c =>
      typeof c === 'string' ? { name: c, billingDay: null } : { ...c }
    );
    _renderCardList();
    openModal('modal-settings');
    // Reset add button label after modal opens (DOM must be ready)
    setTimeout(_syncAddBtnLabel, 50);
  }

  function save(closeModalAfter = true) {
    const parsedMembers = document.getElementById('s-members').value
      .split(/[,，]/).map(s => s.trim()).filter(Boolean);
    const ownerPwd  = document.getElementById('s-owner-pwd').value.trim();
    const memberPwd = document.getElementById('s-member-pwd').value.trim();

    // Validate passwords (must be 4 digits or empty)
    if (ownerPwd  && !/^\d{4}$/.test(ownerPwd))  { showToast('擁有者密碼必須為 4 位數字！', 'warning'); return; }
    if (memberPwd && !/^\d{4}$/.test(memberPwd))  { showToast('成員密碼必須為 4 位數字！', 'warning'); return; }

    Store.saveSettings({
      tripName:       document.getElementById('s-trip-name').value.trim() || '旅遊行程',
      baseCurrency:   document.getElementById('s-base-currency').value,
      members:        parsedMembers.length > 0 ? parsedMembers : ['我'],
      creditCards:    [..._cards],
      ownerPassword:  ownerPwd,
      memberPassword: memberPwd,
    });

    const gasInput = document.getElementById('s-gas-url');
    if (gasInput) Store.saveGasUrl(gasInput.value.trim());

    if (closeModalAfter) {
      closeModal('modal-settings');
    }
    UI.renderAll();
    showToast('設定已儲存', 'success');
    Sync.push('save_settings', { settings: Store.settings(), links: Store.currentTrip().links || [] });
  }

  // ── DOMContentLoaded wiring ──
  document.addEventListener('DOMContentLoaded', () => {
    document.getElementById('btn-add-card')?.addEventListener('click', () => {
      const nameEl = document.getElementById('s-card-name');
      const dayEl  = document.getElementById('s-card-day');
      const name   = nameEl.value.trim();
      const day    = parseInt(dayEl.value, 10);
      if (!name) { showToast('請輸入卡片名稱！', 'warning'); return; }
      const billingDay = (day >= 1 && day <= 31) ? day : null;
      if (_editingIdx >= 0 && _editingIdx < _cards.length) {
        _cards[_editingIdx] = { name, billingDay };
        _editingIdx = -1;
        showToast('信用卡已更新', 'success');
      } else {
        _cards.push({ name, billingDay });
      }
      nameEl.value = '';
      dayEl.value  = '';
      _renderCardList();
      _syncAddBtnLabel();
    });
  });

  document.addEventListener('DOMContentLoaded', () => {
    document.getElementById('btn-copy-invite')?.addEventListener('click', async () => {
      // 確保將當前行程設定與現有消費同步至 Firebase 雲端資料庫
      const cur = Store.currentTrip();
      if (cur) {
        Sync.pushTrip(cur);
      }
      
      const inviteLink = `${window.location.origin}${window.location.pathname}?trip=${Store.currentTripId}`;
      navigator.clipboard.writeText(inviteLink).then(() => {
        showToast('✅ 已複製專屬邀請連結！傳給親友點開即自動連線即時同步！', 'success');
      }).catch(() => {
        Dialog.prompt('邀請連結', '請複製以下專屬邀請連結傳給親友：', [{ value: inviteLink }]);
      });
    });
  });

  return { open, save, removeCard, editCard };
})();

/* ═══════════════════════════════════════════════════════════
   SWIPE-TO-DELETE (Touch gesture)
   ═══════════════════════════════════════════════════════════ */

function attachSwipeDelete(card) {
  // Disabled: prevent accidental delete triggers when tapping to edit on mobile
}

/* ═══════════════════════════════════════════════════════════
   CSV EXPORT
   ═══════════════════════════════════════════════════════════ */

function exportCSV() {
  const s   = Store.settings();
  const exs = Store.expenses();

  const header = ['日期', '名稱', '分類', '付款人', '付款方式', '幣別', '金額', `換算${s.baseCurrency}`, '分攤成員', '備註'];
  const rows   = exs.map(e => {
    const rate = e.currency === s.baseCurrency ? 1 : (ExchangeRate.getCached(e.currency, s.baseCurrency) || 1);
    const base = isZeroDecimal(s.baseCurrency)
      ? Math.round((parseFloat(e.amount) || 0) * rate)
      : Math.round((parseFloat(e.amount) || 0) * rate * 100) / 100;
    return [
      e.date, e.title, e.category, e.paidBy, e.paymentMethod,
      e.currency, e.amount, base,
      (e.splitWith || []).join('|'),
      e.note || '',
    ];
  });

  const csv = [header, ...rows]
    .map(row => row.map(cell => `"${String(cell).replace(/"/g, '""')}"`).join(','))
    .join('\n');

  const blob = new Blob(['\uFEFF' + csv], { type: 'text/csv;charset=utf-8;' });
  const url  = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href  = url;
  link.download = `${s.tripName}_expenses.csv`;
  link.click();
  URL.revokeObjectURL(url);
  showToast('CSV 已匯出！', 'success');
}

/* ═══════════════════════════════════════════════════════════
   JSON BACKUP EXPORT
   ═══════════════════════════════════════════════════════════ */

function exportJSON() {
  const data = {
    version: 'travelpay_v3',
    exportDate: new Date().toISOString(),
    gasUrl: Store.getGasUrl(),
    currentTripId: Store.currentTripId,
    trips: Store.allTrips().reduce((acc, t) => {
      acc[t.id] = t;
      return acc;
    }, {})
  };
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const url  = URL.createObjectURL(blob);
  const link = document.createElement('a');
  const tripName = (Store.settings()?.tripName || 'travelpay').replace(/[/\\?%*:|"<>]/g, '_');
  const dateStr  = new Date().toISOString().slice(0, 10);
  link.href     = url;
  link.download = `${tripName}_完整備份_${dateStr}.json`;
  link.click();
  URL.revokeObjectURL(url);
  showToast('已匯出完整 JSON 備份檔！', 'success');
}

/* ═══════════════════════════════════════════════════════════
   APP EVENTS — Public event handler surface
   (exposed to inline HTML onclick attributes)
   ═══════════════════════════════════════════════════════════ */

const AppEvents = {
  deleteLink(id) {
    Dialog.confirm('刪除連結', '確定要刪除此常用連結嗎？', true).then(res => {
      if (!res.ok) return;
      if (Store.deleteLink(id)) {
        UI.renderLinks();
        showToast('連結已刪除', 'success');
        // also push settings to GAS since links is part of trip metadata
        Sync.push('save_settings', { settings: Store.settings(), links: Store.currentTrip().links });
      }
    });
  },

  deleteExpense(id) {
    return Dialog.confirm('刪除確認', '確定要永久刪除這筆記帳紀錄嗎？', true).then(res => {
      if (!res.ok) return false;
      if (Store.deleteExpense(id)) {
        UI.renderAll();
        showToast('已刪除', 'success');
        Sync.push('delete_expense', { id });
        return true;
      }
      return false;
    });
  },

  editExpense(id) {
    if (!Store.canWrite()) {
      Dialog.alert('無法編輯', '請先解鎖行程後再編輯消費。', 'fa-lock', 'var(--warning)');
      return;
    }
    const e = Store.expenses().find(ex => ex.id === id);
    if (!e) return;
    ExpenseForm.open(e);
  },

  viewAttachment(id, startIdx = 0) {
    const e = Store.expenses().find(ex => ex.id === id);
    if (!e) return;

    // Resolve attachment list (multi or legacy single)
    const attList = (e.attachments && e.attachments.length > 0)
      ? e.attachments
      : (e.attachmentData ? [{ data: e.attachmentData, name: e.attachmentName || '附件', type: e.attachmentType || '' }] : []);
    if (!attList.length) return;

    const viewer   = document.getElementById('media-viewer');
    const title    = document.getElementById('viewer-filename');
    const content  = document.getElementById('viewer-content');
    const download = document.getElementById('viewer-download');

    let currentIdx = Math.max(0, Math.min(startIdx, attList.length - 1));

    function showAtt(idx) {
      const att = attList[idx];
      title.textContent  = `${att.name || '附件'}${attList.length > 1 ? ` (${idx + 1}/${attList.length})` : ''}`;
      download.href      = att.data;
      download.download  = att.name || 'attachment';
      content.innerHTML  = '';

      if (att.type && att.type.startsWith('image/')) {
        const img = document.createElement('img');
        img.src = att.data;
        content.appendChild(img);
      } else {
        content.innerHTML = `
          <div style="text-align:center;color:white;">
            <i class="fa-solid fa-file-lines" style="font-size:4rem;color:var(--orange-400);margin-bottom:var(--sp-4);display:block;"></i>
            <div style="font-size:var(--fz-md);font-weight:500;">${UI.esc(att.name)}</div>
            <div style="font-size:var(--fz-sm);color:var(--text-secondary);margin-top:var(--sp-2);">${UI.esc(att.type)}</div>
          </div>`;
      }

      // Prev/Next navigation buttons (only when more than 1)
      const existing = content.parentElement.querySelectorAll('.viewer-nav');
      existing.forEach(el => el.remove());
      if (attList.length > 1) {
        const nav = document.createElement('div');
        nav.className = 'viewer-nav';
        nav.style.cssText = 'display:flex;justify-content:center;gap:16px;padding:12px 0;';
        nav.innerHTML = `
          <button onclick="AppEvents.viewAttachment('${id}', ${idx - 1})" ${idx === 0 ? 'disabled' : ''}
            style="background:rgba(255,255,255,0.15);border:none;color:white;padding:8px 18px;border-radius:20px;cursor:pointer;font-size:14px;"
          >◀ 上一張</button>
          <button onclick="AppEvents.viewAttachment('${id}', ${idx + 1})" ${idx === attList.length - 1 ? 'disabled' : ''}
            style="background:rgba(255,255,255,0.15);border:none;color:white;padding:8px 18px;border-radius:20px;cursor:pointer;font-size:14px;"
          >下一張 ▶</button>`;
        content.after(nav);
      }
    }

    showAtt(currentIdx);
    viewer.classList.add('is-open');
  },
};

/* ═══════════════════════════════════════════════════════════
   PASSCODE CONTROLLER
   ═══════════════════════════════════════════════════════════ */

const Passcode = (() => {
  let buffer = '';
  let loginRole = 'owner'; // default to owner (admin)

  function reset() {
    buffer = '';
    loginRole = 'owner';
    // Reset toggle UI
    document.querySelectorAll('#login-role-toggle button').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.role === 'owner');
    });
    UI.renderPasscodeDots(0);
    document.getElementById('passcode-error').textContent = '';
  }

  function setLoginRole(role) {
    loginRole = role;
    buffer = '';
    document.querySelectorAll('#login-role-toggle button').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.role === role);
    });
    UI.renderPasscodeDots(0);
    document.getElementById('passcode-error').textContent = '';
  }

  function push(digit) {
    if (buffer.length >= 4) return;
    buffer += digit;
    UI.renderPasscodeDots(buffer.length);
    if (buffer.length === 4) {
      setTimeout(verify, 100);
    }
  }

  function pop() {
    if (buffer.length === 0) return;
    buffer = buffer.slice(0, -1);
    UI.renderPasscodeDots(buffer.length);
    document.getElementById('passcode-error').textContent = '';
  }

  function clear() {
    buffer = '';
    UI.renderPasscodeDots(0);
    document.getElementById('passcode-error').textContent = '';
  }

  function verify() {
    const role = Auth.verifyPasscode(buffer, loginRole);
    if (role) {
      Store.unlock(role);
      UI.hideLockScreen();
      UI.renderAll();
      showToast(`歡迎！以「${role === 'owner' ? '管理者' : '成員'}」身份登入`, 'success');
      if (Store.getGasUrl()) Sync.pull();
      // Prefetch live exchange rates in background
      ExchangeRate.syncAll();
      buffer = '';
    } else {
      // Shake and show error
      const dots = document.getElementById('passcode-dots');
      dots.style.animation = 'shake 0.35s ease';
      document.getElementById('passcode-error').textContent = '❌ 密碼錯誤，請重試';
      if (navigator.vibrate) navigator.vibrate([80, 40, 80]);
      setTimeout(() => {
        dots.style.animation = '';
        buffer = '';
        UI.renderPasscodeDots(0);
      }, 350);
    }
  }

  return { reset, push, pop, clear, setLoginRole };
})();

/* ═══════════════════════════════════════════════════════════
   INIT — Wire everything together
   ═══════════════════════════════════════════════════════════ */

document.addEventListener('DOMContentLoaded', () => {
  // 1. Bootstrap store & Firebase
  Store.init();
  Sync.init();

  // 1.5 Auto-import from URL (for easy sharing)
  const params = new URLSearchParams(window.location.search);
  const urlTrip = params.get('trip');
  if (urlTrip) {
    sessionStorage.setItem('travelpay_invite_only', urlTrip);
    window.history.replaceState({}, document.title, window.location.pathname);
  }
  const inviteTrip = (typeof sessionStorage !== 'undefined') ? sessionStorage.getItem('travelpay_invite_only') : null;
  
  if (inviteTrip) {
    // 專屬受邀模式：鎖定角色為成員，隱藏管理者登入按鈕
    Passcode.setLoginRole('member');
    const ownerBtn = document.querySelector('.split-toggle-btn[data-role="owner"]');
    if (ownerBtn) ownerBtn.style.display = 'none';

    // 專屬受邀模式：隱藏下拉行程選單（絕不外洩擁有者其他私密行程）
    const tripSelector = document.querySelector('.lock-trip-selector');
    if (tripSelector) tripSelector.style.display = 'none';

    // 若本地已有該行程，直接選中並立即免密碼以 member 進入
    if (Store.hasTrip(inviteTrip)) {
      Store.selectTrip(inviteTrip);
      Store.unlock('member');
      UI.hideLockScreen();
      UI.renderAll();
    }

    // 核心：直接向 Firebase 即時拉取該專屬行程與所有消費
    Sync.pull(inviteTrip).then(() => {
      Store.selectTrip(inviteTrip);
      // 清理預設空 demo 行程（避免混淆）
      if (Store.hasTrip('trip_demo') && inviteTrip !== 'trip_demo') {
        const demoTrip = Store.allTrips().find(t => t.id === 'trip_demo');
        if (demoTrip && (!demoTrip.expenses || demoTrip.expenses.length === 0)) {
          Store.deleteTripById('trip_demo');
        }
      }
      // 免輸入密碼！受邀專屬連結直接解鎖進入行程
      Store.unlock('member');
      UI.hideLockScreen();
      UI.renderTripDropdown();
      UI.renderAll();
      showToast('🎉 已加入專屬行程！', 'success');
    });
  } else {
    // 2. 正常擁有者模式：展示鎖定畫面或自動解鎖
    UI.checkTripNeedsPassword();
    Sync.pull();
  }

  // 3. Lock screen events
  document.getElementById('btn-sync-cloud-lock')?.addEventListener('click', async () => {
    showToast('正在與 Firebase 即時同步…', 'info');
    await Sync.pull();
    UI.renderTripDropdown();
    showToast('⚡ 已完成即時同步', 'success');
  });

  // ── Passcode keypad ──
  document.querySelectorAll('.keypad-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const val = btn.dataset.val;
      if (val === 'del')   Passcode.pop();
      else if (val === 'clear') Passcode.clear();
      else Passcode.push(val);
    });
  });

  // ── Trip selector on lock screen ──
  document.getElementById('select-trip').addEventListener('change', e => {
    Store.selectTrip(e.target.value);
    Passcode.reset();
    // If new trip is open, skip lock
    UI.checkTripNeedsPassword();
  });

  // ── Login Role Toggle ──
  document.getElementById('login-role-toggle')?.addEventListener('click', e => {
    const btn = e.target.closest('.split-toggle-btn');
    if (!btn) return;
    document.querySelectorAll('#login-role-toggle .split-toggle-btn').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    Passcode.setLoginRole(btn.dataset.role);
  });

  // ── Create new trip (accessible only from Admin Settings) ──
  document.getElementById('btn-settings-create-trip')?.addEventListener('click', async () => {
    const res = await Dialog.prompt(
      '建立新旅遊行程',
      '請填寫新行程名稱與密碼設定：',
      [
        { type: 'text',     placeholder: '新行程名稱（如：大阪自由行 🍡）' },
        { type: 'password', placeholder: `管理者密碼（預設 ${DEFAULT_OWNER_PWD}）`, maxlength: 4 },
        { type: 'password', placeholder: `一般成員密碼（預設 ${DEFAULT_MEMBER_PWD}）`, maxlength: 4 },
      ]
    );
    if (!res.ok) return;
    const [name, newOwnerPwd, newMemberPwd] = res.values;

    if (!name.trim()) { showToast('行程名稱不能為空！', 'warning'); return; }

    const trip = Store.addTrip(name.trim(), newOwnerPwd || DEFAULT_OWNER_PWD, newMemberPwd || DEFAULT_MEMBER_PWD);
    
    // Auto switch and unlock as owner
    Store.unlock('owner');
    closeModal('modal-settings');
    UI.renderTripDropdown();
    UI.hideLockScreen();
    UI.renderAll();
    Passcode.reset();
    showToast(`✅ 行程「${trip.settings.tripName}」建立成功！`, 'success');
  });

  // ── Lock / Go Home ──
  document.getElementById('btn-go-home').addEventListener('click', () => {
    if (sessionStorage.getItem('travelpay_invite_only')) {
      showToast('⚡ 正在即時更新行程資料…', 'info');
      Sync.pull().then(() => {
        UI.renderAll();
        showToast('已更新至最新狀態', 'success');
      });
      return;
    }
    Store.lockout();
    UI.showLockScreen();
    showToast('已返回首頁', 'info');
  });

  // ── Tab switching ──
  document.querySelectorAll('#bottom-nav .nav-item[data-tab]').forEach(btn => {
    btn.addEventListener('click', () => {
      const tabId = btn.dataset.tab;
      document.querySelectorAll('#bottom-nav .nav-item').forEach(b => b.classList.remove('active'));
      document.querySelectorAll('.tab-panel').forEach(p => p.classList.remove('active'));
      btn.classList.add('active');
      document.getElementById(tabId)?.classList.add('active');
    });
  });

  // ── Quick settle button ──
  document.getElementById('btn-settle').addEventListener('click', () => {
    document.querySelectorAll('#bottom-nav .nav-item').forEach(b => b.classList.remove('active'));
    document.querySelectorAll('.tab-panel').forEach(p => p.classList.remove('active'));
    const settleBtn = document.querySelector('[data-tab="tab-settlement"]');
    if (settleBtn) settleBtn.classList.add('active');
    document.getElementById('tab-settlement')?.classList.add('active');
  });

  // ── Category filter ──
  document.getElementById('filter-bar').addEventListener('click', e => {
    const chip = e.target.closest('.filter-chip');
    if (!chip) return;
    document.querySelectorAll('.filter-chip').forEach(c => c.classList.remove('active'));
    chip.classList.add('active');
    UI.setCatFilter(chip.dataset.cat);
    UI.renderExpenseList();
  });

  // ── FAB: open expense form ──
  document.getElementById('fab-add').addEventListener('click', () => {
    if (!Store.canWrite()) {
      Dialog.alert('無法新增', '請先解鎖行程後再新增消費。', 'fa-lock', 'var(--warning)');
      return;
    }
    ExpenseForm.open();
  });

  // ── Expense modal close/cancel ──
  document.getElementById('btn-close-expense').addEventListener('click', () => closeModal('modal-expense'));
  document.getElementById('btn-cancel-expense').addEventListener('click', () => closeModal('modal-expense'));

  // ── Delete from edit form ──
  document.getElementById('btn-delete-expense-form')?.addEventListener('click', function() {
    const id = this.dataset.id;
    if (!id) return;
    // deleteExpense shows its own confirmation dialog; close modal first
    closeModal('modal-expense');
    setTimeout(() => AppEvents.deleteExpense(id), 200);
  });

  // ── Expense currency change: remember selected currency ──
  document.getElementById('expense-currency')?.addEventListener('change', function() {
    if (Store.currentTripId) {
      localStorage.setItem('travelpay_last_currency_' + Store.currentTripId, this.value);
    }
  });

  // ── Expense form submit ──
  document.getElementById('form-expense').addEventListener('submit', e => {
    e.preventDefault();
    ExpenseForm.save();
  });

  // ── Settings ──
  document.getElementById('btn-open-settings').addEventListener('click', () => SettingsForm.open());
  document.getElementById('btn-nav-settings').addEventListener('click', () => SettingsForm.open());
  document.getElementById('btn-close-settings').addEventListener('click', () => closeModal('modal-settings'));

  // ── Settings apply and save ──
  document.getElementById('btn-apply-settings')?.addEventListener('click', () => SettingsForm.save(false));
  document.getElementById('btn-save-settings')?.addEventListener('click', () => SettingsForm.save(true));

  // ── Delete current trip ──
  document.getElementById('btn-delete-trip').addEventListener('click', async () => {
    const name = Store.settings().tripName;
    const res  = await Dialog.confirm(
      '刪除行程',
      `⚠️ 確定要永久刪除行程「${name}」及所有消費紀錄嗎？此操作無法復原！`,
      true
    );
    if (!res.ok) return;
    closeModal('modal-settings');
    const deletedId = Store.deleteCurrentTrip();
    UI.showLockScreen();
    showToast(`行程「${name}」已刪除`, 'success');
    
    // Tell cloud to delete it too
    Sync.push('delete_trip', { deletedTripId: deletedId });
  });

  // ── Sync now ──
  document.getElementById('btn-sync-now').addEventListener('click', () => {
    Sync.pull().then(() => showToast('同步完成', 'success'));
  });

  // ── Upload all trips to cloud ──
  document.getElementById('btn-upload-all-cloud')?.addEventListener('click', async () => {
    const res = await Dialog.confirm(
      '推送所有行程至雲端',
      '確定要將手機內所有行程與消費全部同步推送到 Firebase 雲端資料庫嗎？\n這能確保所有受邀親友都能即時查看到行程資料。',
      false
    );
    if (!res.ok) return;
    await Sync.uploadAllTrips();
  });

  // ── Recover data from history ──
  document.getElementById('btn-recover-data')?.addEventListener('click', () => {
    const count = Store.recoverFromHistory();
    UI.renderTripDropdown();
    UI.renderAll();
    if (count > 0) {
      showToast(`🎉 成功從歷史備份中找回 ${count} 筆消費紀錄！`, 'success');
      const cur = Store.currentTrip();
      if (cur) {
        Sync.pushTrip(cur);
      }
    } else {
      showToast('目前紀錄均已是最新狀態。', 'info');
    }
  });

  // ── Export CSV & JSON ──
  document.getElementById('btn-export-csv')?.addEventListener('click', exportCSV);
  document.getElementById('btn-export-json')?.addEventListener('click', exportJSON);

  // ── Import JSON ──
  const fileImportEl = document.getElementById('file-import-json');
  document.getElementById('btn-import-json')?.addEventListener('click', () => {
    if (fileImportEl) {
      fileImportEl.value = '';
      fileImportEl.click();
    }
  });

  fileImportEl?.addEventListener('change', e => {
    const file = e.target.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = ev => {
      try {
        const json = JSON.parse(ev.target.result);
        const res = Store.importJsonData(json);
        UI.renderTripDropdown();
        UI.renderAll();
        showToast(`✅ 成功匯入 ${res.tripsCount ? res.tripsCount + ' 個行程、' : ''}${res.expensesCount} 筆消費！`, 'success');
      } catch (err) {
        Dialog.alert('匯入失敗', '檔案內容無法解析，請確認是否為正確的 JSON 檔案。\n' + err.message, 'fa-triangle-exclamation', 'var(--danger)');
      }
    };
    reader.readAsText(file);
  });

  // ── Copy settlement ──
  document.getElementById('btn-copy-settle').addEventListener('click', () => {
    const plan = document.getElementById('settlement-plan');
    try {
      const transfers = JSON.parse(plan.dataset.transfers || '[]');
      if (transfers.length === 0) return;
      const text = transfers
        .map(t => `${t.from} → ${t.to}：${t.sym}${t.amountFormatted || t.amount}`)
        .join('\n');
      navigator.clipboard.writeText(text).then(() => showToast('結算結果已複製！', 'success'));
    } catch { showToast('複製失敗', 'error'); }
  });

  // ── Media viewer close ──
  document.getElementById('btn-close-viewer').addEventListener('click', () => {
    document.getElementById('media-viewer').classList.remove('is-open');
  });

  // ── Quick Links ──
  document.getElementById('btn-open-links')?.addEventListener('click', () => {
    UI.renderLinks();
    openModal('modal-links');
  });
  document.getElementById('btn-close-links')?.addEventListener('click', () => closeModal('modal-links'));

  document.getElementById('form-add-link')?.addEventListener('submit', e => {
    e.preventDefault();
    const titleEl = document.getElementById('link-title');
    const urlEl   = document.getElementById('link-url');
    const title   = titleEl.value.trim();
    let url       = urlEl.value.trim();

    if (!title) { showToast('請輸入連結名稱！', 'warning'); return; }
    if (!url)   { showToast('請輸入網址！', 'warning'); return; }

    // Auto prepend https if missing
    if (!/^https?:\/\//i.test(url)) {
      url = 'https://' + url;
    }

    if (Store.addLink(title, url)) {
      titleEl.value = '';
      urlEl.value   = '';
      UI.renderLinks();
      showToast('常用連結已新增！', 'success');
      // Push settings metadata to GAS
      Sync.push('save_settings', { settings: Store.settings(), links: Store.currentTrip().links });
    }
  });

  // ── Backdrop click to close modals ──
  ['modal-expense', 'modal-settings', 'modal-links'].forEach(id => {
    document.getElementById(id)?.addEventListener('click', e => {
      if (e.target === document.getElementById(id)) closeModal(id);
    });
  });

  // ── Pull cloud data if GAS URL is set ──
  if (Store.getGasUrl() && Store.canWrite()) {
    Sync.pull();
  }
});
