const ALARM_NAME = 'samarth-auto-sync';
let pipelineInFlight = false;

async function getConfig() {
  const res = await chrome.storage.local.get([
    'gatewayUrl',
    'gatewaySecret',
    'autoSyncEnabled',
    'lastAutoProcessedDraftId',
    'lastAutoProcessedFinalId',
    'lastAutoRunStatus',
  ]);
  const gatewayUrl = (res.gatewayUrl || 'http://localhost:3001').replace(/\/$/, '');
  let gatewaySecret = res.gatewaySecret || '';
  if (!gatewaySecret && /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(gatewayUrl)) {
    try {
      const secResp = await fetch(`${gatewayUrl}/api/config/extension-secret`);
      if (secResp.ok) {
        const secData = await secResp.json();
        if (secData.gateway_secret) {
          gatewaySecret = secData.gateway_secret;
          await chrome.storage.local.set({ gatewayUrl, gatewaySecret });
        }
      }
    } catch { /* gateway offline */ }
  }
  return {
    gatewayUrl,
    gatewaySecret,
    autoSyncEnabled: Boolean(res.autoSyncEnabled),
    lastAutoProcessedDraftId: res.lastAutoProcessedDraftId || '',
    lastAutoProcessedFinalId: res.lastAutoProcessedFinalId || '',
    lastAutoRunStatus: res.lastAutoRunStatus || null,
  };
}

async function apiFetch(path, options = {}) {
  const { gatewayUrl, gatewaySecret } = await getConfig();
  if (!gatewaySecret) throw new Error('Gateway API secret is missing. Save it in the extension popup.');
  const resp = await fetch(`${gatewayUrl}${path}`, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      'x-samarth-secret': gatewaySecret,
      ...(options.headers || {}),
    },
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    const err = new Error(data.error || `HTTP ${resp.status}`);
    err.code = data.code || '';
    err.status = resp.status;
    throw err;
  }
  return data;
}

/** True when the gateway has no usable Pharmarack session and we must use a tab. */
function needsTabFallback(err) {
  return err && (err.code === 'PR_NOT_CONNECTED' || err.code === 'PR_EXPIRED' || err.status === 401 || err.status === 409);
}

/** Hand a captured Pharmarack bearer token to the gateway for permanent storage. */
async function captureSession(token, retailerPhone = '') {
  const clean = String(token || '').trim();
  if (clean.length < 20) return { ok: false, error: 'That does not look like a Pharmarack session token.' };
  const status = await apiFetch('/api/pharmarack/session', {
    method: 'POST',
    body: JSON.stringify({ token: clean, retailer_phone: retailerPhone }),
  });
  await setBadge('PR', '#047857');
  return { ok: true, status };
}

/**
 * Manual capture path for the popup: read the token straight out of an open
 * Pharmarack tab. Used when the auto-capture content script has not run yet.
 */
async function captureFromTab() {
  const tab = await findPharmarackTab();
  if (!tab) {
    throw new Error('No Pharmarack tab open. Go to retailers.pharmarack.com, log in, then press Capture again.');
  }
  await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['session_capture.js'] });
  const [{ result }] = await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    func: () => {
      try { return String(window.localStorage.getItem('token') || '').trim(); } catch { return ''; }
    },
  });
  if (!result) {
    throw new Error('No Pharmarack session found in that tab. Log in at retailers.pharmarack.com first.');
  }
  return captureSession(result);
}

async function findPharmarackTab() {
  const tabs = await chrome.tabs.query({ url: ['https://*.pharmarack.com/*'] });
  if (!tabs || tabs.length === 0) return null;
  const activeTab = tabs.find((t) => t.active) || tabs[0];
  return activeTab && activeTab.id ? activeTab : null;
}

async function runInTab(tabId, fn, args = []) {
  await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] });
  const [{ result }] = await chrome.scripting.executeScript({
    target: { tabId },
    func: fn,
    args,
  });
  return result;
}

async function setBadge(text, color) {
  try {
    await chrome.action.setBadgeText({ text });
    if (color) await chrome.action.setBadgeBackgroundColor({ color });
  } catch { /* ignore */ }
}

async function saveAutoStatus(patch) {
  const next = { at: new Date().toISOString(), ...patch };
  await chrome.storage.local.set({ lastAutoRunStatus: next });
  return next;
}

async function runOptionAPipeline({ draftId = '', autoTriggered = false } = {}) {
  if (pipelineInFlight) {
    return { ok: false, error: 'Pharmarack sync is already running.' };
  }
  pipelineInFlight = true;
  await setBadge('...', '#0369a1');
  try {
    const draftsResp = await apiFetch('/api/po-drafts');
    const drafts = draftsResp.drafts || [];
    const targetDraft = draftId
      ? drafts.find((d) => d.draft_id === draftId)
      : drafts[0];
    if (!targetDraft) {
      throw new Error('No Draft PO found. Upload a Samarth CSV first.');
    }

    const basePlan = JSON.parse(targetDraft.plan_json || '{}');
    const mappingsResp = await apiFetch('/api/mappings').catch(() => ({ mappings: [] }));
    const mapByKey = new Map((mappingsResp.mappings || []).map((m) => [m.samarth_key, m.pharmarack_product_name || m.samarth_name]));
    const keywords = Array.from(new Set((basePlan.items || []).map((it) => {
      const norm = String(it.medicine_name || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
      return mapByKey.get(norm) || it.medicine_name;
    }).filter(Boolean)));
    if (keywords.length === 0) {
      throw new Error(`Draft ${targetDraft.draft_id} has no low-stock items.`);
    }

    // Prefer running the full Option A pipeline directly on the gateway (no tab needed).
    // Only fall back to an open Pharmarack tab if the gateway session is missing/expired.
    let storesSync = null;
    let offerSync = null;
    let cartRes = null;
    let notifyRes = null;
    let finalDraft = targetDraft;
    let usedTabFallback = false;

    try {
      const directRes = await apiFetch('/api/pharmarack/run-option-a', {
        method: 'POST',
        body: JSON.stringify({ draft_id: targetDraft.draft_id }),
      });
      finalDraft = directRes.draft || targetDraft;
      await chrome.storage.local.set({
        lastAutoProcessedDraftId: targetDraft.draft_id,
        lastAutoProcessedFinalId: finalDraft.draft_id,
      });
      const okAll = directRes.failed_count === 0 && directRes.whatsapp_sent;
      await setBadge(okAll ? 'OK' : '!', okAll ? '#047857' : '#d97706');
      const summary = { ...directRes, autoTriggered };
      await saveAutoStatus(summary);
      return summary;
    } catch (err) {
      if (!needsTabFallback(err)) throw err;
      usedTabFallback = true;
      const tab = await findPharmarackTab();
      if (!tab) {
        throw new Error(
          `${err.message} Open retailers.pharmarack.com in Chrome once and press "Capture login" in the popup.`,
        );
      }
      const storeRes = await runInTab(tab.id, () => window.__pharmarackSyncMappedStores());
      storesSync = await apiFetch('/api/pharmarack/sync-stores', {
        method: 'POST',
        body: JSON.stringify({ stores: storeRes.stores || [], retailer_profile: storeRes.profile || null }),
      });
      const quoteRes = await runInTab(tab.id, (kws) => window.__pharmarackSearchQuotes(kws), [keywords]);
      offerSync = await apiFetch('/api/pharmarack/sync-offers', {
        method: 'POST',
        body: JSON.stringify({ offers: quoteRes.offers || [], regenerate_draft: true }),
      });
      finalDraft = offerSync.draft || targetDraft;
      const finalPlan = offerSync.plan || basePlan;
      const finalItems = Array.isArray(finalPlan.items) ? finalPlan.items : [];
      cartRes = await runInTab(tab.id, (its) => window.__pharmarackAddDraftToCart(its), [finalItems]);
      notifyRes = await apiFetch(`/api/po-drafts/${encodeURIComponent(finalDraft.draft_id)}/notify-cart-ready`, {
        method: 'POST',
        body: JSON.stringify({
          added_count: (cartRes.added || []).length,
          skipped_count: (cartRes.skipped || []).length,
          added_items: cartRes.added || [],
          skipped_items: cartRes.skipped || [],
          failed_items: cartRes.errors || [],
        }),
      });
    }

    const addedArr = cartRes.added || [];
    const skippedArr = cartRes.skipped || [];
    const errorArr = cartRes.errors || [];

    await chrome.storage.local.set({
      lastAutoProcessedDraftId: targetDraft.draft_id,
      lastAutoProcessedFinalId: finalDraft.draft_id,
    });

    const okAll = errorArr.length === 0 && notifyRes.whatsapp_sent;
    await setBadge(okAll ? 'OK' : '!', okAll ? '#047857' : '#d97706');

    const summary = {
      ok: true,
      autoTriggered,
      draft_id: finalDraft.draft_id,
      via_tab: usedTabFallback,
      mapped_stores: storesSync.mapped_synced || 0,
      matched_items: offerSync.matched_items || 0,
      unassigned_items: offerSync.unassigned_items || 0,
      added_count: addedArr.length,
      skipped_count: skippedArr.length,
      failed_count: errorArr.length,
      whatsapp_sent: Boolean(notifyRes.whatsapp_sent),
      wa_error: notifyRes.wa_error || '',
      added: addedArr,
      skipped: skippedArr,
      errors: errorArr,
    };
    await saveAutoStatus(summary);
    return summary;
  } catch (err) {
    await setBadge('!', '#be123c');
    const errRes = { ok: false, autoTriggered, error: err.message };
    await saveAutoStatus(errRes);
    return errRes;
  } finally {
    pipelineInFlight = false;
  }
}

async function checkForPendingDraftAndRun() {
  const cfg = await getConfig();
  if (!cfg.autoSyncEnabled || !cfg.gatewaySecret) return;
  try {
    const prStatus = await apiFetch('/api/pharmarack/status').catch(() => null);
    if ((!prStatus || !prStatus.connected) && !(await findPharmarackTab())) return;
    const { drafts } = await apiFetch('/api/po-drafts');
    const newest = (drafts || [])[0];
    if (!newest || newest.status !== 'Draft') return;
    if (newest.draft_id === cfg.lastAutoProcessedDraftId || newest.draft_id === cfg.lastAutoProcessedFinalId) return;
    await runOptionAPipeline({ draftId: newest.draft_id, autoTriggered: true });
  } catch { /* gateway unreachable or waiting */ }
}

function ensureAlarm() {
  chrome.alarms.create(ALARM_NAME, { periodInMinutes: 1 });
}

chrome.runtime.onInstalled.addListener(ensureAlarm);
chrome.runtime.onStartup.addListener(ensureAlarm);
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === ALARM_NAME) {
    checkForPendingDraftAndRun().catch(() => {});
  }
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || !msg.action) return false;
  if (msg.action === 'RUN_OPTION_A') {
    runOptionAPipeline({ draftId: msg.draftId || '', autoTriggered: false })
      .then((r) => sendResponse(r))
      .catch((e) => sendResponse({ ok: false, error: e.message }));
    return true;
  }
  if (msg.action === 'CAPTURE_SESSION') {
    captureSession(String(msg.token || ''), String(msg.retailer_phone || ''))
      .then((r) => sendResponse(r))
      .catch((e) => sendResponse({ ok: false, error: e.message }));
    return true;
  }
  if (msg.action === 'CAPTURE_FROM_TAB') {
    captureFromTab()
      .then((r) => sendResponse(r))
      .catch((e) => sendResponse({ ok: false, error: e.message }));
    return true;
  }
  if (msg.action === 'GET_PR_STATUS') {
    apiFetch('/api/pharmarack/status')
      .then((r) => sendResponse({ ok: true, status: r }))
      .catch((e) => sendResponse({ ok: false, error: e.message, code: e.code || '' }));
    return true;
  }
  if (msg.action === 'GET_AUTO_STATUS') {
    getConfig()
      .then((cfg) => sendResponse({ ok: true, autoSyncEnabled: cfg.autoSyncEnabled, lastAutoRunStatus: cfg.lastAutoRunStatus }))
      .catch((e) => sendResponse({ ok: false, error: e.message }));
    return true;
  }
  if (msg.action === 'TRIGGER_POLL_NOW') {
    checkForPendingDraftAndRun()
      .then(() => getConfig())
      .then((cfg) => sendResponse({ ok: true, lastAutoRunStatus: cfg.lastAutoRunStatus }))
      .catch((e) => sendResponse({ ok: false, error: e.message }));
    return true;
  }
  return false;
});
