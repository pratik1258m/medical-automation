(() => {
  if (window.__samarthPharmarackHooked) return;
  window.__samarthPharmarackHooked = true;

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
    const schemeMatch = clean.match(/(?:Scheme|Free|Sch)[:\s]*(\d+\s*\+\s*\d+|\d+(?:\.\d+)?\s*%)/i);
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
