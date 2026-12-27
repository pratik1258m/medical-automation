'use strict';

/**
 * Direct Pharmarack API client.
 *
 * Replaces the old flow, which required an OPEN retailers.pharmarack.com tab plus an
 * injected content script that scraped `localStorage.token` and ran fetches inside the
 * page. Here the gateway keeps the bearer token itself and calls Pharmarack directly,
 * so no browser tab, extension or page context is needed for day-to-day operation.
 *
 * The extension is now only a one-time credential courier: on first login it reads the
 * token the user already has in their browser and POSTs it to /api/pharmarack/session.
 * After that the gateway authenticates on its own until Pharmarack expires the token.
 */

const { db, logActivity } = require('./db');
const { GatewayError, nowIstIso } = require('./config');

const PR_API = 'https://pharmretail-api.pharmarack.com';
const PR_SEARCH = 'https://pharmretail-elasticsearch.pharmarack.com/open-search/api/v2/search';

// Pharmarack's web client sends these; some edge/WAF layers reject requests that look
// like they came from a non-browser origin, so we present as the real web app.
const WEB_ORIGIN = 'https://retailers.pharmarack.com';
const WEB_REFERER = 'https://retailers.pharmarack.com/';

// Space out catalogue searches the same way the old content script did, so a large
// low-stock file cannot trip Pharmarack's rate limiting.
const SEARCH_GAP_MS = 650;
const SEARCH_RETRY_GAP_MS = 350;

const REQUEST_TIMEOUT_MS = 20000;

/** Statuses for the stored Pharmarack session. */
const AUTH_STATUS = {
  MISSING: 'NOT_CONNECTED',
  VALID: 'CONNECTED',
  EXPIRED: 'EXPIRED',
  ERROR: 'ERROR',
};

let sessionReady = null;

function ensureSessionTable() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS pharmarack_session (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      token TEXT NOT NULL DEFAULT '',
      retailer_phone TEXT NOT NULL DEFAULT '',
      auth_status TEXT NOT NULL DEFAULT '${AUTH_STATUS.MISSING}',
      token_expires_at TEXT,
      captured_at TEXT,
      last_sync_at TEXT,
      last_error TEXT NOT NULL DEFAULT '',
      updated_at TEXT
    )
  `);
  const row = db.prepare('SELECT id FROM pharmarack_session WHERE id = 1').get();
  if (!row) {
    db.prepare(
      `INSERT INTO pharmarack_session (id, auth_status, updated_at) VALUES (1, ?, ?)`,
    ).run(AUTH_STATUS.MISSING, nowIstIso());
  }
}

function ensureSession() {
  if (!sessionReady) {
    ensureSessionTable();
    sessionReady = true;
    const cur = db.prepare('SELECT token FROM pharmarack_session WHERE id = 1').get();
    const envTok = String(process.env.PHARMARACK_TOKEN || '').trim();
    if ((!cur || !cur.token) && envTok) {
      saveSession(envTok, String(process.env.PHARMARACK_LOGIN_PHONE || '').trim());
    }
  }
}

function getSession() {
  ensureSession();
  return db.prepare('SELECT * FROM pharmarack_session WHERE id = 1').get();
}

function maskToken(token) {
  const t = String(token || '');
  if (t.length < 12) return t ? '••••' : '';
  return `${t.slice(0, 6)}…${t.slice(-4)}`;
}

/**
 * Pharmarack tokens are JWTs in practice. We deliberately do NOT verify the signature
 * (we are not the issuer) — we only read `exp` so the panel can warn ahead of expiry.
 */
function readTokenExpiry(token) {
  try {
    const parts = String(token || '').split('.');
    if (parts.length < 2) return null;
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    if (!Number.isFinite(payload.exp)) return null;
    return new Date(payload.exp * 1000).toISOString();
  } catch {
    return null;
  }
}

/**
 * Persist a captured token.
 * @param {string} token bearer token read from the Pharmarack web session
 * @param {string} [retailerPhone] login mobile, if known
 */
function saveSession(token, retailerPhone = '') {
  ensureSession();
  const clean = String(token || '').trim();
  if (!clean) throw new GatewayError('Empty Pharmarack token', 400, 'PR_NO_TOKEN');

  const expiresAt = readTokenExpiry(clean);
  const now = nowIstIso();
  db.prepare(`
    UPDATE pharmarack_session SET
      token = ?,
      retailer_phone = ?,
      auth_status = ?,
      token_expires_at = ?,
      captured_at = ?,
      last_error = '',
      updated_at = ?
    WHERE id = 1
  `).run(clean, String(retailerPhone || '').trim(), AUTH_STATUS.VALID, expiresAt, now, now);

  logActivity('Pharmarack', 'success', `Pharmarack session saved (${maskToken(clean)})${expiresAt ? `, expires ${expiresAt}` : ''}`);
  return getStatus();
}

function clearSession(reason = '') {
  ensureSession();
  const now = nowIstIso();
  db.prepare(`
    UPDATE pharmarack_session SET
      token = '',
      retailer_phone = '',
      auth_status = ?,
      token_expires_at = NULL,
      captured_at = NULL,
      last_sync_at = NULL,
      last_error = ?,
      updated_at = ?
    WHERE id = 1
  `).run(AUTH_STATUS.MISSING, '', now);
  logActivity('Pharmarack', 'warn', `Pharmarack session cleared${reason ? `: ${reason}` : ''}`);
  return getStatus();
}

function markExpired(error) {
  ensureSession();
  db.prepare(`
    UPDATE pharmarack_session SET auth_status = ?, last_error = ?, updated_at = ? WHERE id = 1
  `).run(AUTH_STATUS.EXPIRED, String(error || 'Session expired').slice(0, 300), nowIstIso());
  logActivity('Pharmarack', 'error', `Pharmarack session expired — re-login required (${error})`);
}

function markSynced() {
  ensureSession();
  db.prepare(`
    UPDATE pharmarack_session SET auth_status = ?, last_sync_at = ?, last_error = '', updated_at = ? WHERE id = 1
  `).run(AUTH_STATUS.VALID, nowIstIso(), nowIstIso());
}

function markError(error) {
  ensureSession();
  db.prepare(`
    UPDATE pharmarack_session SET last_error = ?, updated_at = ? WHERE id = 1
  `).run(String(error || '').slice(0, 300), nowIstIso());
}

function getToken() {
  const s = getSession();
  return s && s.token ? s.token : '';
}

function authHeaders() {
  const token = getToken();
  if (!token) {
    throw new GatewayError(
      'Pharmarack is not connected. Open Pharmarack once in Chrome and press "Capture login" in Suppliers.',
      409,
      'PR_NOT_CONNECTED',
    );
  }
  return {
    authorization: `Bearer ${token}`,
    devicetype: 'web',
    accept: 'application/json, text/plain, */*',
    'content-type': 'application/json',
    origin: WEB_ORIGIN,
    referer: WEB_REFERER,
    'user-agent':
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isAuthFailure(status, body) {
  if (status === 401 || status === 403) return true;
  const msg = String((body && (body.Message || body.message || body.error)) || '').toLowerCase();
  return /unauthor|invalid token|token expired|authentication|session expired|login again/.test(msg);
}

/**
 * Single authenticated request with timeout, 401 handling and JSON parsing.
 * On an auth failure the stored session is flipped to EXPIRED so the panel can prompt
 * a one-time re-login instead of silently returning empty data.
 */
async function request(url, { method = 'GET', body } = {}) {
  const headers = authHeaders();
  let resp;
  try {
    resp = await fetch(url, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (err) {
    const msg = err && err.name === 'TimeoutError'
      ? 'Pharmarack request timed out'
      : `Pharmarack unreachable: ${err.message}`;
    markError(msg);
    throw new GatewayError(msg, 502, 'PR_UNREACHABLE');
  }

  const text = await resp.text();
  let json = {};
  if (text) {
    try { json = JSON.parse(text); } catch { json = { raw: text.slice(0, 500) }; }
  }

  if (isAuthFailure(resp.status, json)) {
    const reason = json.Message || json.message || `HTTP ${resp.status}`;
    markExpired(reason);
    throw new GatewayError(
      `Pharmarack login expired (${reason}). Open Pharmarack in Chrome and capture the session again.`,
      401,
      'PR_EXPIRED',
    );
  }

  if (!resp.ok) {
    const reason = json.Message || json.message || json.error || `HTTP ${resp.status}`;
    markError(reason);
    throw new GatewayError(`Pharmarack request failed: ${reason}`, 502, 'PR_HTTP_ERROR');
  }

  return json;
}

/** Public connection status for the admin panel and extension. */
function getStatus() {
  ensureSession();
  const s = getSession();
  const hasToken = Boolean(s.token);
  const expiresAt = s.token_expires_at || null;
  let expiresInDays = null;
  if (expiresAt) {
    const ms = new Date(expiresAt).getTime() - Date.now();
    expiresInDays = Math.round(ms / 86400000);
  }

  let authStatus = s.auth_status;
  if (hasToken && authStatus === AUTH_STATUS.VALID && expiresAt && new Date(expiresAt) < new Date()) {
    authStatus = AUTH_STATUS.EXPIRED;
  }

  return {
    connected: hasToken && authStatus === AUTH_STATUS.VALID,
    auth_status: authStatus,
    token_preview: maskToken(s.token),
    retailer_phone: s.retailer_phone || '',
    token_expires_at: expiresAt,
    token_expires_in_days: expiresInDays,
    captured_at: s.captured_at || null,
    last_sync_at: s.last_sync_at || null,
    last_error: s.last_error || '',
    api_base: PR_API,
  };
}

/** Throws PR_NOT_CONNECTED / PR_EXPIRED when the session cannot be used. */
function assertUsable() {
  const st = getStatus();
  if (!st.connected) {
    if (st.auth_status === AUTH_STATUS.EXPIRED) {
      throw new GatewayError(
        'Pharmarack login expired. Open Pharmarack in Chrome and capture the session again.',
        401,
        'PR_EXPIRED',
      );
    }
    throw new GatewayError(
      'Pharmarack is not connected yet. Open retailers.pharmarack.com once in Chrome, log in, and press "Capture login".',
      409,
      'PR_NOT_CONNECTED',
    );
  }
}

// ---------------------------------------------------------------------------
// Pharmarack operations (ported from the old content script, now tab-free)
// ---------------------------------------------------------------------------

/** Pull store list, distributor priorities and retailer profile in one call. */
async function syncMappedStores() {
  assertUsable();
  const headers = authHeaders();

  const [storeResp, prioResp, infoResp, basicResp] = await Promise.all([
    fetch(`${PR_API}/user/api/v2/store-list`, { method: 'GET', headers, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) }).catch(() => null),
    fetch(`${PR_API}/order/api/v1/GetSetDistributorPriorities`, { method: 'GET', headers, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) }).catch(() => null),
    fetch(`${PR_API}/user/api/v3/retailer-info`, { method: 'GET', headers, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) }).catch(() => null),
    fetch(`${PR_API}/user/api/v3/retailer-basic-info`, { method: 'GET', headers, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) }).catch(() => null),
  ]);

  if (!storeResp) {
    const msg = 'Pharmarack unreachable while fetching store list';
    markError(msg);
    throw new GatewayError(msg, 502, 'PR_UNREACHABLE');
  }

  const storeJson = await storeResp.json().catch(() => ({}));
  if (isAuthFailure(storeResp.status, storeJson)) {
    const reason = storeJson.Message || `HTTP ${storeResp.status}`;
    markExpired(reason);
    throw new GatewayError(`Pharmarack login expired (${reason}).`, 401, 'PR_EXPIRED');
  }
  if (!storeResp.ok) {
    const reason = storeJson.Message || `HTTP ${storeResp.status}`;
    markError(reason);
    throw new GatewayError(`Pharmarack store-list failed: ${reason}`, 502, 'PR_HTTP_ERROR');
  }

  const rawStores = (storeJson.data && Array.isArray(storeJson.data.Stores))
    ? storeJson.data.Stores
    : (Array.isArray(storeJson.Stores) ? storeJson.Stores : []);

  const prioMap = new Map();
  if (prioResp && prioResp.ok) {
    const prioJson = await prioResp.json().catch(() => ({}));
    const prioList = (prioJson.data && Array.isArray(prioJson.data))
      ? prioJson.data
      : (Array.isArray(prioJson.Stores) ? prioJson.Stores : []);
    for (const p of prioList) {
      const sid = String(p.StoreId ?? p.storeId ?? '').trim();
      const pr = Number(p.Priority ?? p.StorePriority ?? p.priority ?? 0);
      if (sid && pr > 0) prioMap.set(sid, pr);
    }
  }

  const stores = rawStores.map((s) => {
    const sid = String(s.StoreId ?? '').trim();
    const livePrio = prioMap.get(sid) || Number(s.Priority ?? s.StorePriority ?? 0) || 999;
    return { ...s, Priority: livePrio };
  });

  let profile = null;
  const infoJson = infoResp && infoResp.ok ? await infoResp.json().catch(() => ({})) : {};
  const basicJson = basicResp && basicResp.ok ? await basicResp.json().catch(() => ({})) : {};
  const d1 = infoJson.data || infoJson || {};
  const d2 = basicJson.data || basicJson || {};
  const retail0 = (Array.isArray(d2.DisplayRetailers) && d2.DisplayRetailers[0])
    || (Array.isArray(d1.DisplayRetailers) && d1.DisplayRetailers[0])
    || {};
  const ud = d2.userdetail || d1.userdetail || {};
  const r = { ...d2, ...ud, ...retail0, ...d1 };
  const ownerName = [r.Firstname, r.Lastname].filter(Boolean).join(' ').trim();
  const storeName = String(r.RetailerName || r.StoreName || r.Name || ownerName || '').trim();
  if (storeName) {
    const dl = [r.LicenseNumber, r.SecondDLNumber, r.ThirdDLNumber, r.DLNo1, r.DLNo2, r.DrugLicenseNo, r.DLNo]
      .filter(Boolean).join(',');
    const addr = [r.Address1 || r.Address, r.Address2, r.Area, r.City || r.RegionName, r.State || r.StateName, r.Pincode]
      .filter(Boolean).join(', ');
    profile = {
      store_name: storeName,
      owner_name: ownerName || storeName,
      owner_whatsapp: String(r.MobileNumber || r.Phone || '').trim(),
      pharmarack_login_phone: String(r.Username || r.MobileNumber || '').trim(),
      drug_license_no: dl,
      gstin: String(r.GSTINNumber || r.GSTIN || r.GSTNo || '').trim(),
      address: addr,
    };
  }

  return { ok: true, total: stores.length, stores, profile };
}

function simplifySearchKeyword(kw) {
  return String(kw || '')
    .replace(/[.]/g, ' ')
    .replace(/\b\d+\s*[*x×]\s*\d+(?:\s*(?:tab|tabs|cap|caps|s))?\b/gi, ' ')
    .replace(/\b(tablet|tablets|tab|tabs|capsule|capsules|cap|caps|syrup|syp|sy|suspension|susp|drops?|injection|inj|ointment|oint|cream|gel|pack|strip|inhaler|inh|synch|synchrobreathe|solution|soln|respules?)\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function shortSearchPrefix(kw) {
  const tokens = simplifySearchKeyword(kw).split(/\s+/).filter(Boolean);
  if (tokens.length <= 2) return '';
  return tokens.slice(0, 2).join(' ');
}

/**
 * Search live distributor quotes for a list of medicine names.
 * Passes mapped StoreIds + Count=100 (matching Pharmarack UI) so mapped distributors
 * are not crowded out by unmapped results, and falls back to de-formulated keywords
 * when the exact name returns nothing.
 */
async function searchQuotes(keywords = [], opts = {}) {
  assertUsable();
  const headers = authHeaders();
  const offers = [];
  const seen = new Set();
  const uniqueTerms = Array.from(new Set(
    (keywords || []).map((k) => String(k || '').trim()).filter(Boolean),
  ));
  const storeIds = Array.from(new Set(
    (Array.isArray(opts.mappedStoreIds) ? opts.mappedStoreIds : [])
      .map((id) => Number(id))
      .filter((n) => Number.isFinite(n) && n > 0),
  ));
  const resultCount = Math.min(200, Math.max(20, Number(opts.count || 100)));

  const runQuery = async (term, overrideStoreIds = storeIds) => {
    const useMappedIds = Array.isArray(overrideStoreIds) ? overrideStoreIds : [];
    const resp = await fetch(PR_SEARCH, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        SearchKeyword: term,
        StoreId: useMappedIds,
        NonMappedStoreId: [],
        Count: resultCount,
        SkipCount: 0,
        isMappedSearch: useMappedIds.length > 0 ? 1 : null,
        IsStock: 2,
        IsScheme: 2,
        IsSort: 1,
        SearchMode: 0,
        CartSource: 'MOVP',
      }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const json = await resp.json().catch(() => ({}));
    if (isAuthFailure(resp.status, json)) {
      const reason = json.Message || `HTTP ${resp.status}`;
      markExpired(reason);
      throw new GatewayError(`Pharmarack login expired (${reason}).`, 401, 'PR_EXPIRED');
    }
    if (!resp.ok) {
      const reason = json.Message || `HTTP ${resp.status}`;
      markError(reason);
      throw new GatewayError(`Pharmarack search failed for "${term}": ${reason}`, 502, 'PR_HTTP_ERROR');
    }
    return Array.isArray(json.data) ? json.data : [];
  };

  for (let i = 0; i < uniqueTerms.length; i += 1) {
    const kw = uniqueTerms[i];
    if (i > 0) await sleep(SEARCH_GAP_MS);
    let rows = await runQuery(kw);
    if (rows.length === 0) {
      const simplified = simplifySearchKeyword(kw);
      if (simplified && simplified.toLowerCase() !== kw.toLowerCase()) {
        await sleep(SEARCH_RETRY_GAP_MS);
        rows = await runQuery(simplified);
      }
      if (rows.length === 0) {
        const prefix = shortSearchPrefix(kw);
        if (prefix && prefix.toLowerCase() !== simplified.toLowerCase()) {
          await sleep(SEARCH_RETRY_GAP_MS);
          rows = await runQuery(prefix);
        }
      }
    }
    for (const r of rows) {
      const storeId = String(r.StoreId ?? '').trim();
      const storeName = String(r.StoreName || '').trim();
      const prodName = String(r.ProductName || r.ProductFullName || kw).trim();
      if (!storeName || !prodName) continue;
      const key = `${storeId || storeName.toLowerCase()}|${prodName.toLowerCase()}`;
      if (seen.has(key)) continue;
      seen.add(key);

      const stockNum = Number(r.Stock);
      const availQty = Number.isFinite(stockNum) ? Math.floor(stockNum) : -1;
      const inStock = Number(r.StockFlag ?? 1) !== 0 && availQty !== 0;

      offers.push({
        StoreId: storeId,
        StoreName: storeName,
        IsMapped: Number(r.IsMapped ?? 0) === 1 ? 1 : 0,
        ProductCode: String(r.ProductCode || r.DisplayProductCode || '').trim(),
        ProductName: prodName,
        Packing: String(r.Packing || '').trim(),
        MRP: Number(r.MRP || 0),
        PTR: Number(r.PTR || 0),
        HiddenPTR: Number(r.HiddenPTR || r.PTR || 0),
        NetRate: Number(r.NetRate || 0),
        td_pct: Number(r.TradeDiscount ?? r.TD ?? r.td_pct ?? 0),
        cd_pct: Number(r.CashDiscount ?? r.CD ?? r.cd_pct ?? 0),
        Scheme: String(r.Scheme || '').trim(),
        DiscountPercentScheme: Number(r.DiscountPercentScheme || 0),
        StoreProductGST: Number(r.StoreProductGST || 0),
        MdmProductName: String(r.MdmProductName || r.MDMProductName || '').trim(),
        Company: String(r.Company || '').trim(),
        CompanyName: String(r.CompanyName || '').trim(),
        CompanyCode: String(r.CompanyCode || '').trim(),
        ManufactureName: String(r.ManufactureName || '').trim(),
        BrandName: String(r.BrandName || '').trim(),
        SubGroupName: String(r.SubGroupName || '').trim(),
        SuperGroupName: String(r.SuperGroupName || '').trim(),
        Stock: availQty,
        in_stock: inStock ? 1 : 0,
        _priority: Number(r._priority || r.StorePriority || 0),
      });
    }
  }

  return { ok: true, searched: uniqueTerms.length, offers };
}

function formatPrDdmmyy(dateObj) {
  const ist = new Date(dateObj.getTime() + (5.5 * 3600 * 1000));
  const dd = String(ist.getUTCDate()).padStart(2, '0');
  const mm = String(ist.getUTCMonth() + 1).padStart(2, '0');
  const yy = String(ist.getUTCFullYear()).slice(-2);
  return `${dd}/${mm}/${yy}`;
}

/**
 * Look up how the retailer has actually ordered an ambiguous medicine in past
 * Pharmarack orders (DisplayOrders + GetOrderDetailsForRetailerManager).
 * Read-only helper used to disambiguate Samarth shorthands safely.
 */
async function findHistoricalProductMatches(medicineName, opts = {}) {
  assertUsable();
  const headers = authHeaders();
  const simplified = simplifySearchKeyword(medicineName);
  const alphaTokens = simplified
    .split(/\s+/)
    .filter((t) => /[a-z]/i.test(t) && t.length >= 2);
  const searchCandidates = [];
  if (alphaTokens.length >= 2) searchCandidates.push(`${alphaTokens[0]} ${alphaTokens[1]}`);
  if (alphaTokens.length >= 1) searchCandidates.push(alphaTokens[0]);
  if (searchCandidates.length === 0 && simplified) searchCandidates.push(simplified);

  const uniqueTerms = Array.from(new Set(searchCandidates)).filter((t) => t.length >= 2);
  if (uniqueTerms.length === 0) return { ok: true, query: '', orders_scanned: 0, candidates: [] };

  const lookbackDays = Math.max(30, Number(opts.lookbackDays || 180));
  const maxOrderDetails = Math.min(8, Math.max(1, Number(opts.maxOrderDetails || 5)));
  const now = new Date();
  const fromdate = formatPrDdmmyy(new Date(now.getTime() - (lookbackDays * 86400000)));
  const todate = formatPrDdmmyy(now);

  let orders = [];
  let usedQuery = uniqueTerms[0];
  for (const term of uniqueTerms) {
    usedQuery = term;
    const resp = await fetch(`${PR_API}/order/api/v2/DisplayOrders`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        searchtext: term,
        fromdate,
        todate,
        Operation: 'view',
        status: '1,2,3',
        pageNo: 1,
        pageSize: 15,
        isMapped: true,
      }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    }).catch(() => null);
    if (!resp) continue;
    const json = await resp.json().catch(() => ({}));
    if (isAuthFailure(resp.status, json)) {
      const reason = json.Message || `HTTP ${resp.status}`;
      markExpired(reason);
      throw new GatewayError(`Pharmarack login expired (${reason}).`, 401, 'PR_EXPIRED');
    }
    if (resp.ok && Array.isArray(json.data) && json.data.length > 0) {
      orders = json.data;
      break;
    }
  }

  if (orders.length === 0) {
    return { ok: true, query: usedQuery, orders_scanned: 0, candidates: [] };
  }

  const primaryWord = (alphaTokens[0] || uniqueTerms[0].split(/\s+/)[0] || '').toLowerCase();
  const matchingOrders = orders.filter((o) => {
    const listed = [...(o.productList || []), ...(o.mdmProductList || [])].join(' ').toLowerCase();
    return !primaryWord || listed.includes(primaryWord);
  }).slice(0, maxOrderDetails);

  const candidates = [];
  const detailResults = await Promise.all(matchingOrders.map(async (ord) => {
    const resp = await fetch(
      `${PR_API}/order/api/v1/GetOrderDetailsForRetailerManager?OrderId=${encodeURIComponent(ord.OrderId)}&page=1&pageSize=100`,
      { method: 'GET', headers, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) },
    ).catch(() => null);
    if (!resp) return { ord, data: null };
    const json = await resp.json().catch(() => ({}));
    if (isAuthFailure(resp.status, json)) {
      const reason = json.Message || `HTTP ${resp.status}`;
      markExpired(reason);
      throw new GatewayError(`Pharmarack login expired (${reason}).`, 401, 'PR_EXPIRED');
    }
    return { ord, data: json.data || null };
  }));

  for (const { ord, data } of detailResults) {
    if (!data) continue;
    const pushItem = (it, sourceKind) => {
      const masterName = String(it.MasterProductName || it.mdmProductName || '').trim();
      const rawStoreName = String(it.StoreProductName || it.ProductFullName || it.ProductName || '')
        .replace(/\(\d+\)\s*$/, '')
        .trim();
      const haystack = `${masterName} ${rawStoreName}`.toLowerCase();
      if (primaryWord && !haystack.includes(primaryWord)) return;
      candidates.push({
        source: sourceKind,
        order_id: String(ord.OrderId || it.OrderId || ''),
        order_date: String(ord.OrderDate || it.OrderDate || '').slice(0, 10),
        store_id: String(it.StoreId || it.storeid || ord.storeId || '').trim(),
        store_name: String(it.StoreName || ord.StoreName || '').trim(),
        product_code: String(it.ProductCode || it.DisplayProductCode || '').trim(),
        store_product_name: rawStoreName,
        master_product_name: masterName,
        pack_size: String(it.Packing || '').trim(),
        ptr_rate: Number(it.PTR || 0),
        mrp: Number(it.MRP || 0),
      });
    };
    for (const b of (Array.isArray(data.bouncedItems) ? data.bouncedItems : [])) pushItem(b, 'bounced');
    for (const inv of (Array.isArray(data.invoicedItems) ? data.invoicedItems : [])) pushItem(inv, 'invoiced');
  }

  return {
    ok: true,
    query: usedQuery,
    orders_scanned: matchingOrders.length,
    candidates,
  };
}

function normalizeCartProductKey(name) {
  return String(name || '')
    .toLowerCase()
    .replace(/\b\d+\s*[*x×]\s*\d+(?:\s*(?:tab|tabs|tablet|tablets|cap|caps|capsule|capsules|s))?\b/gi, ' ')
    .replace(/\b(?:tab|tabs|tablet|tablets|cap|caps|capsule|capsules|syp|syrup|sy|susp|suspension|solution|soln|inj|injection|drops?|gel|cream|oint|ointment|inhaler|inh|respules?|mg|mcg|ug|gm|g|ml|iu|mdi?|strip|pack)\b/gi, ' ')
    .replace(/\b\d+\s*s\b/gi, ' ')
    .replace(/[^a-z0-9.]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Read current live Pharmarack cart lines across all distributors.
 */
async function getCartItems() {
  assertUsable();
  const headers = authHeaders();
  const cartResp = await fetch(`${PR_API}/cart/api/v1/GetUserCartDetails`, {
    method: 'GET',
    headers,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  }).catch(() => null);

  if (!cartResp) {
    const msg = 'Pharmarack unreachable while reading cart';
    markError(msg);
    throw new GatewayError(msg, 502, 'PR_UNREACHABLE');
  }

  const cartData = await cartResp.json().catch(() => ({}));
  if (isAuthFailure(cartResp.status, cartData)) {
    const reason = cartData.Message || `HTTP ${cartResp.status}`;
    markExpired(reason);
    throw new GatewayError(`Pharmarack login expired (${reason}).`, 401, 'PR_EXPIRED');
  }
  if (!cartResp.ok) {
    const reason = cartData.Message || cartData.message || `HTTP ${cartResp.status}`;
    markError(reason);
    throw new GatewayError(`Pharmarack cart fetch failed: ${reason}`, 502, 'PR_HTTP_ERROR');
  }

  const items = [];
  if (Array.isArray(cartData.IList)) {
    for (const distGroup of cartData.IList) {
      const storeNameFallback = String(distGroup.StoreName || '').trim();
      const storeIdFallback = String(distGroup.StoreId ?? '').trim();
      for (const li of (distGroup.lineItems || [])) {
        if (Number(li.IsDeleted || 0) === 1) continue;
        const prodName = String(li.ProductName || '').trim();
        const storeProdName = String(li.StoreProductName || '').trim();
        items.push({
          store_id: String(li.StoreId ?? storeIdFallback).trim(),
          store_name: String(li.StoreName || storeNameFallback).trim(),
          product_code: String(li.ProductCode || '').trim(),
          product_name: prodName,
          store_product_name: storeProdName,
          pack_size: String(li.Packing || '').trim(),
          quantity: Number(li.Quantity || 0),
          norm_keys: Array.from(new Set([normalizeCartProductKey(prodName), normalizeCartProductKey(storeProdName)].filter(Boolean))),
        });
      }
    }
  }
  return { ok: true, items, cartTotal: cartData.cartTotal || null };
}

/**
 * Option A — add winning lines to the Pharmarack cart.
 * Adds to cart ONLY. Never calls any order-placement endpoint.
 * Deduplicates both same-store AND cross-store overlapping products already in cart.
 */
async function addToCart(items = [], opts = {}) {
  assertUsable();
  const headers = authHeaders();
  const cartState = await getCartItems();

  const existingSameStoreMap = new Map();
  const existingGlobalItems = [];
  for (const ci of cartState.items) {
    existingSameStoreMap.set(`${ci.store_id}|${ci.product_code}`, ci.quantity);
    existingGlobalItems.push(ci);
  }

  const matchSameProduct = (item, existingCartItem) => {
    if (typeof opts.isSameProductFn === 'function') {
      return Boolean(opts.isSameProductFn(item, existingCartItem));
    }
    const candKeys = [
      normalizeCartProductKey(item.selected_product_name || ''),
      normalizeCartProductKey(item.medicine_name || ''),
    ].filter(Boolean);
    return candKeys.some((ck) => existingCartItem.norm_keys.includes(ck));
  };

  const added = [];
  const skipped = [];
  const errors = [];

  for (let i = 0; i < items.length; i += 1) {
    const it = items[i];
    if (it.is_mapped === false || !it.pharmarack_store_id || !it.pharmarack_product_code) {
      skipped.push({ medicine_name: it.medicine_name, reason: 'Not mapped or missing Pharmarack StoreId/ProductCode' });
      continue;
    }
    const storeIdStr = String(it.pharmarack_store_id);
    const prodCodeStr = String(it.pharmarack_product_code);
    const key = `${storeIdStr}|${prodCodeStr}`;
    if (existingSameStoreMap.has(key)) {
      const prevQty = existingSameStoreMap.get(key);
      const plannedQty = Number(it.order_qty || 1);
      const reason = prevQty === plannedQty
        ? `Already in Pharmarack cart (qty ${prevQty})`
        : `Already in Pharmarack cart with qty ${prevQty} (planned ${plannedQty} — adjust in cart)`;
      skipped.push({ medicine_name: it.medicine_name, reason });
      continue;
    }

    const crossStoreHit = existingGlobalItems.find((ci) => matchSameProduct(it, ci));
    if (crossStoreHit) {
      skipped.push({
        medicine_name: it.medicine_name,
        reason: `Already in Pharmarack cart under ${crossStoreHit.store_name || `Store ${crossStoreHit.store_id}`} (qty ${crossStoreHit.quantity}) — duplicate skipped`,
      });
      continue;
    }
    if (i > 0) await sleep(500);

    const payload = {
      StoreId: Number(it.pharmarack_store_id) || it.pharmarack_store_id,
      Quantity: Number(it.order_qty || 1),
      ProductCode: prodCodeStr,
      PTR: Number(it.ptr_rate || 0),
      HiddenPTR: Number(it.hidden_ptr || it.ptr_rate || 0),
      GSTPercentage: Number(it.gst_pct || 0),
      CartSource: 'MOVP',
      IsDODProductCheck: 1,
      IsDODPreferenceSet: 0,
      IsDODProductSelected: 0,
      isSponsored: false,
      priorityId: Number(it.priority_id || 0) || undefined,
      IsMapped: 1,
    };

    const addResp = await fetch(`${PR_API}/cart/api/v1/AddUserProductCartDetail`, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    }).catch(() => null);

    if (!addResp) {
      errors.push({ medicine_name: it.medicine_name, error: 'Pharmarack unreachable' });
      continue;
    }

    const addJson = await addResp.json().catch(() => ({}));
    if (isAuthFailure(addResp.status, addJson)) {
      const reason = addJson.Message || `HTTP ${addResp.status}`;
      markExpired(reason);
      throw new GatewayError(`Pharmarack login expired (${reason}).`, 401, 'PR_EXPIRED');
    }

    const codeVal = addJson.code ?? addJson.StatusCode ?? addJson.status;
    const isAddOk = addResp.ok && (
      Number(codeVal) === 200
      || addJson.isSuccess === true
      || addJson.success === true
      || (codeVal === undefined && !addJson.error && !addJson.ErrorMessage)
    );

    if (isAddOk) {
      existingSameStoreMap.set(key, Number(it.order_qty || 1));
      existingGlobalItems.push({
        store_id: storeIdStr,
        store_name: String(it.selected_distributor_name || ''),
        product_code: prodCodeStr,
        product_name: String(it.selected_product_name || it.medicine_name || ''),
        store_product_name: String(it.medicine_name || ''),
        pack_size: String(it.offer_pack_size || it.pack_size || ''),
        quantity: Number(it.order_qty || 1),
        norm_keys: Array.from(new Set([
          normalizeCartProductKey(it.selected_product_name || ''),
          normalizeCartProductKey(it.medicine_name || ''),
        ].filter(Boolean))),
      });
      added.push({
        line_id: it.line_id || '',
        medicine_name: it.medicine_name,
        distributor: it.selected_distributor_name,
        store_id: storeIdStr,
        product_code: prodCodeStr,
        qty: Number(it.order_qty || 1),
      });
    } else {
      errors.push({
        medicine_name: it.medicine_name,
        error: addJson.Message || addJson.message || addJson.ErrorMessage || `HTTP ${addResp.status}`,
      });
    }
  }

  return { ok: errors.length === 0, added, skipped, errors };
}

/**
 * Look up authoritative company name, manufacturer, packing, and MRP from Pharmarack
 * for a list of medicine descriptions (used when creating Samarth Item/Company Masters).
 * Never throws when Pharmarack is disconnected or a single item fails.
 */
async function lookupMedicineMetadata(items = []) {
  const status = getStatus();
  if (!status.connected) return { ok: false, reason: status.auth_status || 'NOT_CONNECTED', matches: {} };
  const list = (Array.isArray(items) ? items : [])
    .map((it) => ({
      description: String(it?.description || it?.item_description || it || '').trim(),
      packing: String(it?.packing || '').trim(),
    }))
    .filter((it) => it.description);
  if (!list.length) return { ok: true, matches: {} };

  const normWords = (s) => String(s || '')
    .toUpperCase()
    .replace(/[^A-Z0-9.\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w && !['TAB', 'TABS', 'TABLET', 'TABLETS', 'CAP', 'CAPS', 'CAPSULE', 'SYP', 'SYRUP', 'MG', 'ML', 'GM', 'G'].includes(w));
  const extractNums = (s) => Array.from(new Set((String(s || '').match(/\d+(?:\.\d+)?/g) || []).map((n) => String(Number(n))))).sort();

  const matches = {};
  const uniqueItems = [];
  const seenKeys = new Set();
  for (const it of list) {
    const key = `${it.description.toUpperCase()}||${it.packing.toUpperCase()}`;
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    uniqueItems.push({ ...it, key });
  }

  const processOne = async (it) => {
    const kw = simplifySearchKeyword(it.description) || it.description;
    let res;
    try {
      res = await searchQuotes([kw], { count: 25 });
    } catch {
      return;
    }
    const targetWords = normWords(it.description);
    const targetLead = targetWords[0] || '';
    const targetNums = extractNums(it.description);
    const targetPackNums = extractNums(it.packing);

    let best = null;
    let bestScore = -1;
    for (const o of res.offers || []) {
      const oName = String(o.ProductName || '').trim();
      const oWords = normWords(oName);
      if (!oWords.length) continue;
      if (targetLead && oWords[0] !== targetLead && !oWords[0].startsWith(targetLead) && !targetLead.startsWith(oWords[0])) {
        continue;
      }
      const oNums = extractNums(oName);
      const oPackNums = extractNums(o.Packing || '');
      let score = 0;
      if (targetWords[0] && oWords[0] === targetWords[0]) score += 40;
      else score += 20;
      // Reward matching strengths/numbers and penalize conflicting strengths
      const sharedNums = targetNums.filter((n) => oNums.includes(n) || oPackNums.includes(n)).length;
      if (targetNums.length > 0 && sharedNums === 0) continue;
      score += sharedNums * 20;
      if (targetPackNums.length > 0 && oPackNums.some((n) => targetPackNums.includes(n))) score += 15;
      // Reward exact secondary words (e.g. DT, DSR, LC, ADVANCE)
      const sharedWords = targetWords.slice(1).filter((w) => oWords.includes(w)).length;
      score += sharedWords * 15;
      const realCo = String(o.CompanyName || o.ManufactureName || o.Company || '').trim();
      if (realCo) score += 10;
      if (Number(o.MRP || 0) > 0) score += 5;
      if (score > bestScore) {
        bestScore = score;
        best = o;
      }
    }
    if (!best || bestScore < 35) return;
    const companyName = String(best.CompanyName || best.ManufactureName || best.Company || '').trim().toUpperCase();
    const manufacturer = String(best.ManufactureName || best.Company || companyName).trim().toUpperCase();
    matches[it.key] = {
      product_name: String(best.ProductName || '').trim(),
      packing: String(best.Packing || '').trim().toUpperCase(),
      mrp: Number(best.MRP || 0),
      ptr: Number(best.PTR || 0),
      company_name: companyName,
      manufacturer,
      company_code: String(best.CompanyCode || '').trim(),
      generic_group: String(best.SubGroupName || '').trim().toUpperCase(),
      gst_per: Number(best.StoreProductGST || 0),
      score: bestScore,
    };
  };

  // Run up to 3 Pharmarack lookups concurrently for faster enrichment on larger bills.
  const CONCURRENCY = 3;
  for (let i = 0; i < uniqueItems.length; i += CONCURRENCY) {
    await Promise.all(uniqueItems.slice(i, i + CONCURRENCY).map(processOne));
  }
  return { ok: true, matches };
}

ensureSession();

module.exports = {
  AUTH_STATUS,
  PR_API,
  getStatus,
  getSession,
  saveSession,
  clearSession,
  assertUsable,
  markSynced,
  markError,
  syncMappedStores,
  searchQuotes,
  lookupMedicineMetadata,
  simplifySearchKeyword,
  findHistoricalProductMatches,
  getCartItems,
  addToCart,
};
