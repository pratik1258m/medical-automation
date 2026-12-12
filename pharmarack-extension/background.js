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
  if (!resp.ok) throw new Error(data.error || `HTTP ${resp.status}`);
  return data;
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
    const tab = await findPharmarackTab();
    if (!tab) {
      throw new Error('No open Pharmarack tab found. Open and log into retailers.pharmarack.com in Chrome.');
    }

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

    // Step 1: Sync Profile & Mapped Distributors
    const storeRes = await runInTab(tab.id, () => window.__pharmarackSyncMappedStores());
    const storesSync = await apiFetch('/api/pharmarack/sync-stores', {
      method: 'POST',
      body: JSON.stringify({ stores: storeRes.stores || [], retailer_profile: storeRes.profile || null }),
    });

    // Step 2: Search Live Quotes & Regenerate Lowest-Cost Draft
    const quoteRes = await runInTab(tab.id, (kws) => window.__pharmarackSearchQuotes(kws), [keywords]);
    const offerSync = await apiFetch('/api/pharmarack/sync-offers', {
      method: 'POST',
      body: JSON.stringify({ offers: quoteRes.offers || [], regenerate_draft: true }),
    });

    const finalDraft = offerSync.draft || targetDraft;
    const finalPlan = offerSync.plan || basePlan;
    const finalItems = Array.isArray(finalPlan.items) ? finalPlan.items : [];

    // Step 3: Add Winners to Pharmarack Cart (Option A — never places order)
    const cartRes = await runInTab(tab.id, (its) => window.__pharmarackAddDraftToCart(its), [finalItems]);
    const addedArr = cartRes.added || [];
    const skippedArr = cartRes.skipped || [];
    const errorArr = cartRes.errors || [];

    const notifyRes = await apiFetch(`/api/po-drafts/${encodeURIComponent(finalDraft.draft_id)}/notify-cart-ready`, {
      method: 'POST',
      body: JSON.stringify({
        added_count: addedArr.length,
        skipped_count: skippedArr.length,
        added_items: addedArr,
        skipped_items: skippedArr,
        failed_items: errorArr,
      }),
    });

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
  const tab = await findPharmarackTab();
  if (!tab) return;
  try {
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
