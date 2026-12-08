const urlEl = document.getElementById('gatewayUrl');
const secretEl = document.getElementById('gatewaySecret');
const statusEl = document.getElementById('statusMsg');
const draftEl = document.getElementById('draftArea');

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

async function loadLatestDraft() {
  try {
    const { drafts } = await apiFetch('/api/po-drafts');
    if (!drafts || drafts.length === 0) {
      draftEl.textContent = 'No Draft POs yet. Generate one in the Samarth Admin Panel.';
      return;
    }
    const latest = drafts[0];
    const plan = JSON.parse(latest.plan_json || '{}');
    const dists = plan.distributors || [];
    draftEl.innerHTML = `<div style="font-weight:600;color:#0f172a;">${latest.draft_id} (${latest.status}) • Net Rs.${latest.net_total_inr}</div>`;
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
      box.innerHTML = `<div><strong>${d.distributor_name}</strong> (${d.total_units}u • Rs.${d.estimated_total_inr})</div>`;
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

document.getElementById('syncQuotesBtn').addEventListener('click', async () => {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab || !tab.id) throw new Error('No active browser tab');
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['content.js'] });
    const [{ result }] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => (window.__extractPharmarackVisibleQuotes ? window.__extractPharmarackVisibleQuotes() : { quotes: [] }),
    });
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
    setStatus(`Synced ${saved} quote(s) to Samarth Gateway!`);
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
