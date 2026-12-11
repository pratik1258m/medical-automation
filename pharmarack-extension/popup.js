const urlEl = document.getElementById('gatewayUrl');
const secretEl = document.getElementById('gatewaySecret');
const statusEl = document.getElementById('statusMsg');
const draftEl = document.getElementById('draftArea');

let latestDraft = null;
let latestPlan = null;

function setStatus(msg, isErr = false) {
  statusEl.textContent = msg;
  statusEl.style.color = isErr ? '#be123c' : '#0f766e';
}

async function getConfig() {
  const res = await chrome.storage.local.get(['gatewayUrl', 'gatewaySecret']);
  return {
    gatewayUrl: (res.gatewayUrl || 'http://localhost:3001').replace(/\/$/, ''),
    gatewaySecret: res.gatewaySecret || '',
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
  if (!resp.ok) throw new Error(data.error || `HTTP ${resp.status}`);
  return data;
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
    const profitNote = latestPlan.expected_profit_inr ? ` • Profit Rs.${latestPlan.expected_profit_inr}` : '';
    draftEl.innerHTML = `<div style="font-weight:600;color:#0f172a;">${latestDraft.draft_id} (${latestDraft.status}) • Net Rs.${latestDraft.net_total_inr}${profitNote}</div>`;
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
  await chrome.storage.local.set({
    gatewayUrl: urlEl.value.trim() || 'http://localhost:3001',
    gatewaySecret: secretEl.value.trim(),
  });
  await loadLatestDraft();
});

document.getElementById('refreshDraftBtn').addEventListener('click', loadLatestDraft);

document.getElementById('syncMappedBtn').addEventListener('click', async () => {
  try {
    setStatus('Fetching store profile & mapped distributors from Pharmarack...');
    const res = await runInPharmarackTab(() => window.__pharmarackSyncMappedStores());
    const syncRes = await apiFetch('/api/pharmarack/sync-stores', {
      method: 'POST',
      body: JSON.stringify({ stores: res.stores || [], retailer_profile: res.profile || null }),
    });
    const profMsg = syncRes.profile_synced ? 'profile + ' : '';
    setStatus(`Synced ${profMsg}${syncRes.mapped_synced} mapped distributors (${syncRes.skipped_non_mapped} non-mapped blocked)!`);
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
    const searchRes = await runInPharmarackTab((kws) => window.__pharmarackSearchQuotes(kws), [keywords]);
    const syncRes = await apiFetch('/api/pharmarack/sync-offers', {
      method: 'POST',
      body: JSON.stringify({ offers: searchRes.offers || [], regenerate_draft: true }),
    });
    await loadLatestDraft();
    setStatus(`Synced ${syncRes.synced_mapped} mapped quotes (${syncRes.synced_non_mapped} non-mapped blocked) & updated Draft!`);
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
    const cartRes = await runInPharmarackTab((its) => window.__pharmarackAddDraftToCart(its), [items]);
    await apiFetch(`/api/po-drafts/${encodeURIComponent(latestDraft.draft_id)}/notify-cart-ready`, {
      method: 'POST',
      body: JSON.stringify({
        added_count: (cartRes.added || []).length,
        skipped_count: (cartRes.skipped || []).length,
      }),
    });
    await loadLatestDraft();
    const errNote = (cartRes.errors || []).length ? ` (${cartRes.errors.length} error)` : '';
    setStatus(`Added ${(cartRes.added || []).length} item(s) to Pharmarack Cart, ${(cartRes.skipped || []).length} skipped${errNote}. No order placed.`);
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
  if (cfg.gatewaySecret) await loadLatestDraft();
})();