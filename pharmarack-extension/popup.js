const urlEl = document.getElementById('gatewayUrl');
const secretEl = document.getElementById('gatewaySecret');
const statusEl = document.getElementById('statusMsg');
const draftEl = document.getElementById('draftArea');
const autoSyncChk = document.getElementById('autoSyncChk');
const autoRunInfoEl = document.getElementById('autoRunInfo');
const prPill = document.getElementById('prPill');
const prDetail = document.getElementById('prDetail');
const captureBtn = document.getElementById('captureBtn');

const PR_PILL_STYLES = {
  CONNECTED: ['background:#dcfce7;color:#15803d', 'Connected'],
  EXPIRED: ['background:#fee2e2;color:#b91c1c', 'Expired'],
  NOT_CONNECTED: ['background:#e2e8f0;color:#475569', 'Not connected'],
  ERROR: ['background:#fee2e2;color:#b91c1c', 'Error'],
};

function sendRuntime(msg) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(msg, (resp) => {
      if (chrome.runtime.lastError) resolve({ ok: false, error: chrome.runtime.lastError.message });
      else resolve(resp || { ok: false, error: 'No response from background worker' });
    });
  });
}

function renderPrStatus(st) {
  if (!st) {
    prPill.textContent = 'Unknown';
    prDetail.textContent = 'Could not reach the gateway.';
    return;
  }
  const [style, label] = PR_PILL_STYLES[st.auth_status] || PR_PILL_STYLES.NOT_CONNECTED;
  prPill.style.cssText = `font-size:10px;font-weight:700;padding:2px 7px;border-radius:99px;${style}`;
  prPill.textContent = label;

  if (st.connected) {
    const sync = st.last_sync_at ? `Last synced ${new Date(st.last_sync_at).toLocaleString()}` : 'Never synced';
    const exp = st.token_expires_at
      ? `Token expires ${new Date(st.token_expires_at).toLocaleDateString()} (${st.token_expires_in_days}d)`
      : 'No expiry detected';
    prDetail.textContent = `Session ${st.token_preview} • ${sync} • ${exp}.`;
    captureBtn.textContent = 'Refresh login session';
  } else if (st.auth_status === 'EXPIRED') {
    prDetail.textContent = st.last_error || 'The saved Pharmarack login expired. Capture again to continue.';
    captureBtn.textContent = 'Capture login again';
  } else {
    prDetail.textContent = 'Not connected yet. Log in at retailers.pharmarack.com, then capture once.';
    captureBtn.textContent = 'Capture login (one time)';
  }
}

async function refreshPrStatus() {
  const resp = await sendRuntime({ action: 'GET_PR_STATUS' });
  if (resp.ok) renderPrStatus(resp.status);
  else {
    prPill.textContent = 'Offline';
    prDetail.textContent = resp.error || 'Gateway unreachable.';
  }
  return resp;
}

let latestDraft = null;
let latestPlan = null;

function setStatus(msg, isErr = false) {
  statusEl.textContent = msg;
  statusEl.style.color = isErr ? '#be123c' : '#0f766e';
}

async function getConfig() {
  const res = await chrome.storage.local.get(['gatewayUrl', 'gatewaySecret', 'autoSyncEnabled', 'lastAutoRunStatus']);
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
    } catch { /* ignore */ }
  }
  return {
    gatewayUrl,
    gatewaySecret,
    autoSyncEnabled: Boolean(res.autoSyncEnabled),
    lastAutoRunStatus: res.lastAutoRunStatus || null,
  };
}

async function apiFetch(path, options = {}) {
  const { gatewayUrl, gatewaySecret } = await getConfig();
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

function needsTabFallback(err) {
  return err && (err.code === 'PR_NOT_CONNECTED' || err.code === 'PR_EXPIRED' || err.status === 401 || err.status === 409);
}

async function runInPharmarackTab(fn, args = []) {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || !tab.id) throw new Error('No active browser tab');
  await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['content.js'] });
  const [{ result }] = await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    func: fn,
    args,
  });
  return result;
}

async function loadLatestDraft() {
  try {
    const { drafts } = await apiFetch('/api/po-drafts');
    if (!drafts || drafts.length === 0) {
      latestDraft = null;
      latestPlan = null;
      draftEl.textContent = 'No Draft POs yet. Upload a Samarth CSV in the Admin Panel first.';
      return;
    }
    latestDraft = drafts[0];
    latestPlan = JSON.parse(latestDraft.plan_json || '{}');
    const dists = latestPlan.distributors || [];
    const items = latestPlan.items || [];
    const readyCount = items.filter((it) => it.is_mapped !== false && it.pharmarack_store_id && it.pharmarack_product_code).length;
    const profitNote = latestPlan.expected_profit_inr ? ` • Profit Rs.${latestPlan.expected_profit_inr}` : '';
    draftEl.innerHTML = `<div style="font-weight:600;color:#0f172a;">${latestDraft.draft_id} (${latestDraft.status}) • Net Rs.${latestDraft.net_total_inr}${profitNote}</div>`
      + `<div style="font-size:11px;color:#475569;margin-top:2px;">Pharmarack ready: ${readyCount}/${items.length} item(s)</div>`;
    for (const d of dists) {
      const box = document.createElement('div');
      box.className = 'dist-box';
      const copyBtn = document.createElement('button');
      copyBtn.className = 'btn-secondary';
      copyBtn.style.cssText = 'padding:3px 7px;font-size:11px;margin-top:4px;';
      copyBtn.textContent = `Copy ${d.items.length} items`;
      copyBtn.onclick = async () => {
        const lines = d.items.map((it) => `${it.medicine_name} x ${it.order_qty} (Sch: ${it.scheme}, Net Rs.${it.effective_unit_cost})`);
        await navigator.clipboard.writeText(lines.join('\n'));
        setStatus(`Copied ${d.distributor_name} items`);
      };
      const tag = d.distributor_id === 'UNMAPPED' ? ' [Blocked: Unmapped]' : '';
      box.innerHTML = `<div><strong>${d.distributor_name}${tag}</strong> (${d.total_units}u • Rs.${d.estimated_total_inr})</div>`;
      box.appendChild(copyBtn);
      draftEl.appendChild(box);
    }
    setStatus('Connected to Samarth Gateway');
  } catch (err) {
    draftEl.textContent = `Not connected: ${err.message}`;
  }
}

document.getElementById('saveCfgBtn').addEventListener('click', async () => {
  const gUrl = urlEl.value.trim() || 'http://localhost:3001';
  let gSec = secretEl.value.trim();
  if (!gSec && /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(gUrl)) {
    try {
      const r = await fetch(`${gUrl.replace(/\/$/, '')}/api/config/extension-secret`);
      if (r.ok) {
        const d = await r.json();
        if (d.gateway_secret) { gSec = d.gateway_secret; secretEl.value = gSec; }
      }
    } catch { /* ignore */ }
  }
  await chrome.storage.local.set({
    gatewayUrl: gUrl,
    gatewaySecret: gSec,
  });
  await loadLatestDraft();
});

function renderAutoRunInfo(st) {
  if (!st || !autoRunInfoEl) return;
  const when = st.at ? new Date(st.at).toLocaleTimeString() : '';
  if (st.ok) {
    autoRunInfoEl.textContent = `Last run (${when}): added ${st.added_count}, skipped ${st.skipped_count}, failed ${st.failed_count}. WA: ${st.whatsapp_sent ? 'sent' : (st.wa_error || 'not sent')}`;
  } else if (st.error) {
    autoRunInfoEl.textContent = `Last run failed (${when}): ${st.error}`;
  }
}

autoSyncChk.addEventListener('change', async () => {
  await chrome.storage.local.set({ autoSyncEnabled: autoSyncChk.checked });
  setStatus(autoSyncChk.checked ? 'Background 1m auto-sync enabled.' : 'Background auto-sync disabled.');
  if (autoSyncChk.checked) {
    chrome.runtime.sendMessage({ action: 'TRIGGER_POLL_NOW' }, (resp) => {
      if (resp && resp.lastAutoRunStatus) renderAutoRunInfo(resp.lastAutoRunStatus);
    });
  }
});

document.getElementById('runAllBtn').addEventListener('click', async () => {
  try {
    setStatus('Running Option A pipeline (Sync Stores -> Search Rates -> Fill Cart -> WhatsApp)...');
    const resp = await new Promise((resolve) => {
      chrome.runtime.sendMessage({ action: 'RUN_OPTION_A', draftId: latestDraft ? latestDraft.draft_id : '' }, (r) => {
        if (chrome.runtime.lastError) resolve({ ok: false, error: chrome.runtime.lastError.message });
        else resolve(r || { ok: false, error: 'No response from background worker' });
      });
    });
    if (!resp.ok) {
      setStatus(resp.error || 'Auto-run failed', true);
      return;
    }
    await loadLatestDraft();
    renderAutoRunInfo(resp);
    const waNote = resp.whatsapp_sent ? ' WhatsApp summary sent.' : ` WhatsApp NOT sent (${resp.wa_error || 'offline'}).`;
    const hasWarn = resp.failed_count > 0 || !resp.whatsapp_sent || (resp.added_count === 0 && resp.skipped_count === 0);
    setStatus(`Auto-run complete: ${resp.added_count} added, ${resp.skipped_count} skipped, ${resp.failed_count} failed.${waNote}`, hasWarn);
  } catch (err) {
    setStatus(err.message, true);
  }
});

captureBtn.addEventListener('click', async () => {
  captureBtn.disabled = true;
  try {
    setStatus('Reading your Pharmarack login session…');
    const resp = await sendRuntime({ action: 'CAPTURE_FROM_TAB' });
    if (!resp.ok) {
      setStatus(resp.error || 'Capture failed', true);
      return;
    }
    renderPrStatus(resp.status);
    setStatus('Pharmarack connected. The gateway will now sync on its own — no tab needed.');
    await loadLatestDraft();
  } catch (err) {
    setStatus(err.message, true);
  } finally {
    captureBtn.disabled = false;
  }
});

document.getElementById('refreshDraftBtn').addEventListener('click', loadLatestDraft);

document.getElementById('syncMappedBtn').addEventListener('click', async () => {
  try {
    setStatus('Syncing store profile & mapped distributors from Pharmarack...');
    let syncRes;
    try {
      const live = await apiFetch('/api/pharmarack/sync-live', {
        method: 'POST',
        body: JSON.stringify({ with_stores: true, with_quotes: false, regenerate_draft: false }),
      });
      syncRes = live.stores || {};
      await refreshPrStatus();
    } catch (err) {
      if (!needsTabFallback(err)) throw err;
      const res = await runInPharmarackTab(() => window.__pharmarackSyncMappedStores());
      syncRes = await apiFetch('/api/pharmarack/sync-stores', {
        method: 'POST',
        body: JSON.stringify({ stores: res.stores || [], retailer_profile: res.profile || null }),
      });
    }
    const profMsg = syncRes.profile_synced ? 'profile + ' : '';
    setStatus(`Synced ${profMsg}${syncRes.mapped_synced || 0} mapped distributors (${syncRes.skipped_non_mapped || 0} non-mapped blocked)!`);
  } catch (err) {
    setStatus(err.message, true);
  }
});

document.getElementById('syncLowStockBtn').addEventListener('click', async () => {
  try {
    await loadLatestDraft();
    const items = (latestPlan && Array.isArray(latestPlan.items)) ? latestPlan.items : [];
    const keywords = Array.from(new Set(items.map((it) => it.medicine_name).filter(Boolean)));
    if (keywords.length === 0) {
      setStatus('No low-stock items found. Upload a Samarth CSV in Admin Panel first.', true);
      return;
    }
    setStatus(`Searching Pharmarack for ${keywords.length} low-stock medicine(s)...`);
    let syncRes;
    try {
      const live = await apiFetch('/api/pharmarack/sync-live', {
        method: 'POST',
        body: JSON.stringify({ keywords, with_stores: false, with_quotes: true, regenerate_draft: true }),
      });
      const o = live.offers || {};
      const d = live.draft || {};
      syncRes = {
        synced_mapped: o.mapped || 0,
        synced_non_mapped: o.non_mapped || 0,
        matched_items: d.matched_items || 0,
        unassigned_items: d.unassigned_items || 0,
        draft: d.draft || null,
      };
      await refreshPrStatus();
    } catch (err) {
      if (!needsTabFallback(err)) throw err;
      const searchRes = await runInPharmarackTab((kws) => window.__pharmarackSearchQuotes(kws), [keywords]);
      syncRes = await apiFetch('/api/pharmarack/sync-offers', {
        method: 'POST',
        body: JSON.stringify({ offers: searchRes.offers || [], regenerate_draft: true }),
      });
    }
    await loadLatestDraft();
    const matchInfo = syncRes.draft
      ? ` Matched ${syncRes.matched_items || 0} item(s)${syncRes.unassigned_items ? ` (${syncRes.unassigned_items} unassigned)` : ''}.`
      : '';
    setStatus(`Synced ${syncRes.synced_mapped} mapped quotes (${syncRes.synced_non_mapped} non-mapped blocked).${matchInfo}`);
  } catch (err) {
    setStatus(err.message, true);
  }
});

document.getElementById('pushCartBtn').addEventListener('click', async () => {
  try {
    if (!latestDraft || !latestPlan || !Array.isArray(latestPlan.items)) {
      await loadLatestDraft();
    }
    const items = (latestPlan && Array.isArray(latestPlan.items)) ? latestPlan.items : [];
    if (items.length === 0) {
      setStatus('No Draft PO items available to add to Pharmarack Cart.', true);
      return;
    }
    setStatus('Adding mapped lowest-cost items to Pharmarack Cart (Option A)...');
    let cartRes;
    try {
      cartRes = await apiFetch('/api/pharmarack/cart', {
        method: 'POST',
        body: JSON.stringify({ items }),
      });
      await refreshPrStatus();
    } catch (err) {
      if (!needsTabFallback(err)) throw err;
      cartRes = await runInPharmarackTab((its) => window.__pharmarackAddDraftToCart(its), [items]);
    }
    const addedArr = cartRes.added || [];
    const skippedArr = cartRes.skipped || [];
    const errorArr = cartRes.errors || [];
    const notifyRes = await apiFetch(`/api/po-drafts/${encodeURIComponent(latestDraft.draft_id)}/notify-cart-ready`, {
      method: 'POST',
      body: JSON.stringify({
        added_count: addedArr.length,
        skipped_count: skippedArr.length,
        added_items: addedArr,
        skipped_items: skippedArr,
        failed_items: errorArr,
      }),
    });
    await loadLatestDraft();
    const errNote = errorArr.length ? ` (${errorArr.length} failed)` : '';
    const waNote = notifyRes.whatsapp_sent
      ? ' WhatsApp summary sent.'
      : ` WhatsApp NOT sent (${notifyRes.wa_error || 'offline'}).`;
    const hasWarn = errorArr.length > 0 || !notifyRes.whatsapp_sent || (addedArr.length === 0 && skippedArr.length === 0);
    setStatus(`Added ${addedArr.length} item(s) to Pharmarack Cart, ${skippedArr.length} skipped${errNote}.${waNote} No order placed.`, hasWarn);
  } catch (err) {
    setStatus(err.message, true);
  }
});

document.getElementById('syncQuotesBtn').addEventListener('click', async () => {
  try {
    const result = await runInPharmarackTab(() => (window.__extractPharmarackVisibleQuotes ? window.__extractPharmarackVisibleQuotes() : { quotes: [] }));
    const quotes = (result && result.quotes) || [];
    if (quotes.length === 0) {
      setStatus('No distributor quotes detected on this page. Search a medicine on Pharmarack Web first.', true);
      return;
    }
    let saved = 0;
    for (const q of quotes) {
      await apiFetch('/api/offers', { method: 'POST', body: JSON.stringify(q) });
      saved += 1;
    }
    setStatus(`Synced ${saved} visible quote(s) to Samarth Gateway!`);
  } catch (err) {
    setStatus(err.message, true);
  }
});

(async () => {
  const cfg = await getConfig();
  urlEl.value = cfg.gatewayUrl;
  secretEl.value = cfg.gatewaySecret;
  autoSyncChk.checked = Boolean(cfg.autoSyncEnabled);
  renderAutoRunInfo(cfg.lastAutoRunStatus);
  await refreshPrStatus();
  if (cfg.gatewaySecret) await loadLatestDraft();
})();