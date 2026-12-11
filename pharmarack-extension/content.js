(() => {
  if (window.__samarthPharmarackHooked) return;
  window.__samarthPharmarackHooked = true;

  const PR_API = 'https://pharmretail-api.pharmarack.com';
  const PR_SEARCH = 'https://pharmretail-elasticsearch.pharmarack.com/open-search/api/v2/search';

  function getAuthHeaders() {
    const token = localStorage.getItem('token') || '';
    if (!token) throw new Error('Not logged into Pharmarack Web (token missing). Please log in at retailers.pharmarack.com first.');
    return {
      authorization: `Bearer ${token}`,
      devicetype: 'web',
      accept: 'application/json, text/plain, */*',
      'content-type': 'application/json',
    };
  }

  function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
  }

  window.__pharmarackSyncMappedStores = async () => {
    const headers = getAuthHeaders();
    const [storeResp, prioResp, infoResp, basicResp] = await Promise.all([
      fetch(`${PR_API}/user/api/v2/store-list`, { method: 'GET', headers }),
      fetch(`${PR_API}/order/api/v1/GetSetDistributorPriorities`, { method: 'GET', headers }).catch(() => null),
      fetch(`${PR_API}/user/api/v3/retailer-info`, { method: 'GET', headers }).catch(() => null),
      fetch(`${PR_API}/user/api/v3/retailer-basic-info`, { method: 'GET', headers }).catch(() => null),
    ]);

    const storeJson = await storeResp.json().catch(() => ({}));
    if (!storeResp.ok) throw new Error(storeJson.Message || `Pharmarack store-list HTTP ${storeResp.status}`);
    const rawStores = (storeJson.data && Array.isArray(storeJson.data.Stores))
      ? storeJson.data.Stores
      : (Array.isArray(storeJson.Stores) ? storeJson.Stores : []);

    const prioMap = new Map();
    if (prioResp && prioResp.ok) {
      const prioJson = await prioResp.json().catch(() => ({}));
      const prioList = (prioJson.data && Array.isArray(prioJson.data)) ? prioJson.data : (Array.isArray(prioJson.Stores) ? prioJson.Stores : []);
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
    const r = { ...d2, ...d1 };
    const storeName = String(r.StoreName || r.RetailerName || r.Name || '').trim();
    if (storeName) {
      const dl = [r.DLNo1, r.DLNo2, r.DrugLicenseNo, r.DLNo].filter(Boolean).join(',');
      const addr = [r.Address1 || r.Address, r.Area, r.City, r.State, r.Pincode].filter(Boolean).join(', ');
      const ownerName = [r.Firstname, r.Lastname].filter(Boolean).join(' ').trim() || storeName;
      profile = {
        store_name: storeName,
        owner_name: ownerName,
        owner_whatsapp: String(r.MobileNumber || r.Phone || '').trim(),
        pharmarack_login_phone: String(r.Username || r.MobileNumber || '').trim(),
        drug_license_no: dl,
        gstin: String(r.GSTIN || r.GSTNo || '').trim(),
        address: addr,
      };
    }

    return { ok: true, total: stores.length, stores, profile };
  };

  window.__pharmarackSearchQuotes = async (keywords = []) => {
    const headers = getAuthHeaders();
    const offers = [];
    const seen = new Set();
    const uniqueTerms = Array.from(new Set((keywords || []).map((k) => String(k || '').trim()).filter(Boolean)));

    for (let i = 0; i < uniqueTerms.length; i += 1) {
      const kw = uniqueTerms[i];
      if (i > 0) await sleep(750);
      const resp = await fetch(PR_SEARCH, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          SearchKeyword: kw,
          StoreId: [],
          NonMappedStoreId: [],
          Count: 50,
          SkipCount: 0,
          isMappedSearch: null,
          IsStock: 2,
          IsScheme: 2,
          IsSort: 1,
          SearchMode: 0,
          CartSource: 'MOVP',
        }),
      });
      const json = await resp.json().catch(() => ({}));
      if (!resp.ok) throw new Error(json.Message || `Search failed for "${kw}" (HTTP ${resp.status})`);
      const rows = Array.isArray(json.data) ? json.data : [];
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
          Scheme: String(r.Scheme || '').trim(),
          DiscountPercentScheme: Number(r.DiscountPercentScheme || 0),
          StoreProductGST: Number(r.StoreProductGST || 0),
          Stock: availQty,
          in_stock: inStock ? 1 : 0,
          _priority: Number(r._priority || r.StorePriority || 0),
        });
      }
    }
    return { ok: true, searched: uniqueTerms.length, offers };
  };

  // Option A ONLY: Adds lowest-cost MAPPED items to Pharmarack Cart. Never places or submits an order.
  window.__pharmarackAddDraftToCart = async (items = []) => {
    const headers = getAuthHeaders();
    const cartResp = await fetch(`${PR_API}/cart/api/v1/GetUserCartDetails`, { method: 'GET', headers });
    const cartData = await cartResp.json().catch(() => ({}));
    const existingKeys = new Set();
    if (cartResp.ok && Array.isArray(cartData.IList)) {
      for (const distGroup of cartData.IList) {
        for (const li of (distGroup.lineItems || [])) {
          existingKeys.add(`${String(li.StoreId)}|${String(li.ProductCode)}`);
        }
      }
    }

    const added = [];
    const skipped = [];
    const errors = [];

    for (let i = 0; i < items.length; i += 1) {
      const it = items[i];
      if (it.is_mapped === false || !it.pharmarack_store_id || !it.pharmarack_product_code) {
        skipped.push({ medicine_name: it.medicine_name, reason: 'Not mapped or missing Pharmarack StoreId/ProductCode' });
        continue;
      }
      const key = `${String(it.pharmarack_store_id)}|${String(it.pharmarack_product_code)}`;
      if (existingKeys.has(key)) {
        skipped.push({ medicine_name: it.medicine_name, reason: 'Already in Pharmarack cart' });
        continue;
      }
      if (i > 0) await sleep(500);
      const payload = {
        StoreId: Number(it.pharmarack_store_id) || it.pharmarack_store_id,
        Quantity: Number(it.order_qty || 1),
        ProductCode: String(it.pharmarack_product_code),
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
      });
      const addJson = await addResp.json().catch(() => ({}));
      if (addResp.ok && Number(addJson.code ?? addJson.StatusCode ?? 200) === 200) {
        added.push({ medicine_name: it.medicine_name, distributor: it.selected_distributor_name, qty: it.order_qty });
      } else {
        errors.push({ medicine_name: it.medicine_name, error: addJson.Message || addJson.message || `HTTP ${addResp.status}` });
      }
    }

    return { ok: errors.length === 0, added, skipped, errors };
  };

  function parseOfferFromTextBlock(text, fallbackMed) {
    const clean = String(text || '').replace(/\s+/g, ' ').trim();
    if (!clean) return null;
    const ptrMatch = clean.match(/(?:PTR|Rate|Price)[:\s₹Rs.]*(\d+(?:\.\d{1,2})?)/i) || clean.match(/₹\s*(\d+(?:\.\d{1,2})?)/);
    if (!ptrMatch) return null;
    const ptr = Number(ptrMatch[1]);
    if (!Number.isFinite(ptr) || ptr <= 0) return null;

    const mrpMatch = clean.match(/MRP[:\s₹Rs.]*(\d+(?:\.\d{1,2})?)/i);
    const tdMatch = clean.match(/TD[:\s]*(\d+(?:\.\d+)?)\s*%/i);
    const cdMatch = clean.match(/CD[:\s]*(\d+(?:\.\d+)?)\s*%/i);
    const schemeMatch = clean.match(/(?:Scheme|Free|Sch)[:\s]*(\d+\s*\+\s*\d+(?:\.\d+)?%?|\d+(?:\.\d+)?\s*%)/i);
    const qtyMatch = clean.match(/(?:Stock|Avail(?:able)?\s*Qty)[:\s]*(\d+)/i);
    const oos = /out\s*of\s*stock|not\s*available|unavailable|\bOOS\b/i.test(clean);

    return {
      medicine_name: fallbackMed,
      ptr_rate: ptr,
      mrp: mrpMatch ? Number(mrpMatch[1]) : 0,
      td_pct: tdMatch ? Number(tdMatch[1]) : 0,
      cd_pct: cdMatch ? Number(cdMatch[1]) : 0,
      scheme: schemeMatch ? schemeMatch[1].replace(/\s+/g, '') : '',
      in_stock: oos ? 0 : 1,
      available_qty: oos ? 0 : (qtyMatch ? Number(qtyMatch[1]) : -1),
      raw_snippet: clean.slice(0, 120),
    };
  }

  function isInNonMappedSection(el) {
    let cur = el;
    for (let depth = 0; cur && depth < 6; depth += 1) {
      const cls = String(cur.className || '').toLowerCase();
      if (cls.includes('non-mapped') || cls.includes('nonmapped') || cls.includes('unmapped')) return true;
      const prev = cur.previousElementSibling;
      if (prev && /non[\s-]*mapped\s+distributors?/i.test(prev.textContent || '')) return true;
      cur = cur.parentElement;
    }
    return false;
  }

  window.__extractPharmarackVisibleQuotes = () => {
    const searchInput = document.querySelector('input[type="search"], input[placeholder*="Search" i], input[placeholder*="Product" i]');
    const heading = document.querySelector('h1, h2, [class*="product-name" i], [class*="medicine" i]');
    const activeMed = (searchInput && searchInput.value ? searchInput.value : (heading ? heading.textContent : '')).trim();

    const rows = Array.from(document.querySelectorAll('table tr, [class*="distributor" i], [class*="stockist" i], [class*="vendor" i], [class*="card" i]'));
    const quotes = [];
    const seen = new Set();

    for (const el of rows) {
      if (isInNonMappedSection(el)) continue;
      const txt = (el.innerText || '').trim();
      if (txt.length < 10 || txt.length > 500) continue;
      if (/non[\s-]*mapped/i.test(txt)) continue;
      const distEl = el.querySelector('[class*="name" i], [class*="title" i], td:first-child, strong, h3, h4');
      const distName = distEl ? distEl.textContent.trim().split('\n')[0] : txt.split('\n')[0].trim();
      if (!distName || distName.length < 3 || distName.length > 70) continue;

      const medEl = el.querySelector('[class*="product" i], [class*="medicine" i], [class*="item" i]');
      const medName = (medEl ? medEl.textContent.trim().split('\n')[0] : activeMed) || '';
      if (!medName || medName.toLowerCase() === distName.toLowerCase()) continue;

      const parsed = parseOfferFromTextBlock(txt, medName);
      if (!parsed) continue;
      const key = `${distName.toLowerCase()}|${medName.toLowerCase()}`;
      if (seen.has(key)) continue;
      seen.add(key);

      quotes.push({
        distributor_name: distName,
        is_mapped: 1,
        ...parsed,
        notes: 'Synced from Pharmarack Web',
      });
    }
    return { activeMed, quotes };
  };
})();