'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const ExcelJS = require('exceljs');
const {
  PORT,
  PO_EXPORT_DIR,
  LATEST_EXPORT_PATH,
  GatewayError,
  nowIstIso,
  istDateOffset,
  normalizePhone,
} = require('./config');
const { db, logActivity, getProfile } = require('./db');

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function clampPct(v) {
  const num = Number(v);
  if (!Number.isFinite(num)) return 0;
  return Math.min(95, Math.max(0, num));
}

function normalizeMedKey(name) {
  return String(name || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function csvEscape(value) {
  const str = String(value ?? '');
  if (/[",\r\n]/.test(str)) return `"${str.replace(/"/g, '""')}"`;
  return str;
}

function normalizeHeaderToken(raw) {
  return String(raw || '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
}

const SAMARTH_HEADER_ALIASES = {
  item_code: 'item_code', code: 'item_code', sku: 'item_code', prod_code: 'item_code', product_code: 'item_code',
  medicine_name: 'medicine_name', item_name: 'medicine_name', product_name: 'medicine_name', medicine: 'medicine_name', product: 'medicine_name', description: 'medicine_name', item: 'medicine_name',
  pack_size: 'pack_size', pack: 'pack_size', packing: 'pack_size', unit_pack: 'pack_size',
  current_stock: 'current_stock', stock: 'current_stock', closing_stock: 'current_stock', cl_stock: 'current_stock', qty_in_hand: 'current_stock', avail_stock: 'current_stock', balance_qty: 'current_stock',
  min_reorder_level: 'min_reorder_level', min_stock: 'min_reorder_level', reorder_level: 'min_reorder_level', min_level: 'min_reorder_level', rol: 'min_reorder_level', min_qty: 'min_reorder_level',
  sales_last_30d: 'sales_last_30d', sales_30d: 'sales_last_30d', monthly_sales: 'sales_last_30d', sale_qty: 'sales_last_30d', total_sale: 'sales_last_30d',
  avg_daily_sales: 'avg_daily_sales', daily_sales: 'avg_daily_sales', avg_sale: 'avg_daily_sales',
  mrp: 'mrp', ptr_rate: 'ptr_rate', ptr: 'ptr_rate', rate: 'ptr_rate', base_rate: 'ptr_rate', pur_rate: 'ptr_rate', purchase_rate: 'ptr_rate',
  distributor_name: 'distributor_name', distributor: 'distributor_name', supplier: 'distributor_name', supplier_name: 'distributor_name', party_name: 'distributor_name', stockist: 'distributor_name',
  td_pct: 'td_pct', td: 'td_pct', trade_disc: 'td_pct', trade_discount: 'td_pct',
  cd_pct: 'cd_pct', cd: 'cd_pct', cash_disc: 'cd_pct', cash_discount: 'cd_pct',
  scheme: 'scheme', free_scheme: 'scheme', offer: 'scheme',
  scheme_buy: 'scheme_buy', scheme_free: 'scheme_free', scheme_pct: 'scheme_pct',
  in_stock: 'in_stock', available: 'in_stock',
  available_qty: 'available_qty', avail_qty: 'available_qty', stock_qty: 'available_qty',
  notes: 'notes', remark: 'notes', remarks: 'notes',
};

function mapCanonicalRow(rawRow, aliasMap = SAMARTH_HEADER_ALIASES) {
  const out = {};
  for (const [k, v] of Object.entries(rawRow || {})) {
    const token = normalizeHeaderToken(k);
    const canonical = aliasMap[token] || token;
    if (out[canonical] === undefined || out[canonical] === '') {
      out[canonical] = v;
    }
  }
  return out;
}

function rowsToCsvText(rows) {
  if (!Array.isArray(rows) || rows.length === 0) return '';
  const keys = Array.from(new Set(rows.flatMap((r) => Object.keys(r))));
  const lines = [keys.map(csvEscape).join(',')];
  for (const r of rows) {
    lines.push(keys.map((k) => csvEscape(r[k] ?? '')).join(','));
  }
  return lines.join('\n');
}

function cellValueToString(val) {
  if (val === null || val === undefined) return '';
  if (typeof val === 'object') {
    if (val.result !== undefined) return String(val.result);
    if (Array.isArray(val.richText)) return val.richText.map((x) => x.text || '').join('');
    if (val.text !== undefined) return String(val.text);
  }
  return String(val).trim();
}

function parseCsvLine(line) {
  const out = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') { cur += '"'; i += 1; }
      else inQuotes = !inQuotes;
    } else if (ch === ',' && !inQuotes) {
      out.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  out.push(cur.trim());
  return out;
}

function parseCsvRecords(csvText) {
  const lines = String(csvText || '').split(/\r?\n/).filter((l) => l.trim());
  if (lines.length === 0) return { headers: [], rows: [] };
  const headers = parseCsvLine(lines[0]).map((h) => h.toLowerCase().trim());
  const rows = [];
  for (let i = 1; i < lines.length; i++) {
    const cols = parseCsvLine(lines[i]);
    if (cols.every((c) => !String(c || '').trim())) continue;
    const row = {};
    headers.forEach((h, idx) => { row[h] = cols[idx] !== undefined ? String(cols[idx]).trim() : ''; });
    rows.push(row);
  }
  return { headers, rows };
}

async function parseSpreadsheetInput({ csv_text = '', file_base64 = '', filename = '' } = {}) {
  const isXlsxName = /\.(xlsx|xlsm)$/i.test(String(filename || ''));
  let buf = null;
  if (file_base64) {
    const cleanB64 = String(file_base64).replace(/^data:[^;]+;base64,/, '');
    buf = Buffer.from(cleanB64, 'base64');
  }
  const isZipMagic = buf && buf.length >= 2 && buf[0] === 0x50 && buf[1] === 0x4b;

  if (buf && (isXlsxName || isZipMagic)) {
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(buf);
    const sheet = wb.worksheets.find((ws) => ws && ws.rowCount > 0);
    if (!sheet) return { headers: [], rows: [], csvText: '' };

    const rawMatrix = [];
    sheet.eachRow({ includeEmpty: false }, (row) => {
      const vals = [];
      for (let c = 1; c <= row.cellCount; c++) {
        vals.push(cellValueToString(row.getCell(c).value));
      }
      if (vals.some((v) => v !== '')) rawMatrix.push(vals);
    });
    if (rawMatrix.length === 0) return { headers: [], rows: [], csvText: '' };

    const rawHeaders = rawMatrix[0].map((h) => SAMARTH_HEADER_ALIASES[normalizeHeaderToken(h)] || normalizeHeaderToken(h));
    const rows = [];
    for (let i = 1; i < rawMatrix.length; i++) {
      const cols = rawMatrix[i];
      if (cols.every((c) => !c)) continue;
      const obj = {};
      rawHeaders.forEach((h, idx) => {
        if (h) obj[h] = cols[idx] !== undefined ? cols[idx] : '';
      });
      rows.push(obj);
    }
    return { headers: rawHeaders.filter(Boolean), rows, csvText: rowsToCsvText(rows) };
  }

  const text = buf ? buf.toString('utf8') : String(csv_text || '');
  const parsed = parseCsvRecords(text);
  const mappedRows = parsed.rows.map((r) => mapCanonicalRow(r));
  const mappedHeaders = Array.from(new Set(parsed.headers.map((h) => SAMARTH_HEADER_ALIASES[normalizeHeaderToken(h)] || normalizeHeaderToken(h))));
  return { headers: mappedHeaders, rows: mappedRows, csvText: mappedRows.length ? rowsToCsvText(mappedRows) : text };
}

function parseSchemeSpec(rawScheme, explicitBuy = 0, explicitFree = 0, explicitPct = 0) {
  let buy = Math.max(0, Math.floor(Number(explicitBuy) || 0));
  let free = Math.max(0, Math.floor(Number(explicitFree) || 0));
  let pct = clampPct(explicitPct);
  const text = String(rawScheme || '').trim();
  if (text && buy === 0 && free === 0 && pct === 0) {
    const firstTier = text.split(',')[0].trim();
    const minPlusPct = firstTier.match(/^(\d+)\s*\+\s*(\d+(?:\.\d+)?)\s*%$/);
    if (minPlusPct) {
      buy = Math.max(0, Number(minPlusPct[1]));
      pct = clampPct(minPlusPct[2]);
    } else {
      const pctMatch = firstTier.match(/(\d+(?:\.\d+)?)\s*%/);
      if (pctMatch) {
        pct = clampPct(pctMatch[1]);
      } else {
        const plusMatch = firstTier.match(/(\d+)\s*\+\s*(\d+)/);
        if (plusMatch) {
          buy = Math.max(0, Number(plusMatch[1]));
          free = Math.max(0, Number(plusMatch[2]));
        }
      }
    }
  }
  const label = buy > 0 && free > 0
    ? `${buy}+${free}`
    : (buy > 0 && pct > 0 ? `${buy}+${pct}%` : (pct > 0 ? `${pct}%` : 'None'));
  return { scheme_buy: buy, scheme_free: free, scheme_pct: pct, scheme_label: label };
}

function computeOfferEffectiveCost(offer, orderQty) {
  const qty = Math.max(1, Math.floor(Number(orderQty) || 1));
  const ptr = Math.max(0, Number(offer.ptr_rate) || 0);
  const mrp = Math.max(0, Number(offer.mrp) || 0);
  const tdPct = clampPct(offer.td_pct);
  const cdPct = clampPct(offer.cd_pct);
  const scheme = parseSchemeSpec(offer.scheme, offer.scheme_buy, offer.scheme_free, offer.scheme_pct);

  const afterTd = ptr * (1 - tdPct / 100);
  const netRateBeforeScheme = afterTd * (1 - cdPct / 100);

  let freeUnits = 0;
  let effectiveUnitCost = netRateBeforeScheme;
  let schemeApplied = false;
  let schemeNudge = '';
  let billedLineOverride = null;

  if (scheme.scheme_buy > 0 && scheme.scheme_free > 0) {
    if (qty >= scheme.scheme_buy) {
      freeUnits = Math.floor(qty / scheme.scheme_buy) * scheme.scheme_free;
      effectiveUnitCost = (qty * netRateBeforeScheme) / (qty + freeUnits);
      schemeApplied = true;
    } else {
      const gap = scheme.scheme_buy - qty;
      if (gap <= Math.max(3, Math.ceil(scheme.scheme_buy * 0.3))) {
        const potentialUnit = (scheme.scheme_buy * netRateBeforeScheme) / (scheme.scheme_buy + scheme.scheme_free);
        schemeNudge = `Order ${scheme.scheme_buy} (+${gap}) to unlock ${scheme.scheme_label} free scheme (Rs.${round2(potentialUnit)}/unit)`;
      }
    }
  } else if (scheme.scheme_pct > 0) {
    if (scheme.scheme_buy <= 0 || qty >= scheme.scheme_buy) {
      effectiveUnitCost = netRateBeforeScheme * (1 - scheme.scheme_pct / 100);
      billedLineOverride = round2(qty * effectiveUnitCost);
      schemeApplied = true;
    } else {
      const gap = scheme.scheme_buy - qty;
      if (gap <= Math.max(3, Math.ceil(scheme.scheme_buy * 0.3))) {
        const potentialUnit = netRateBeforeScheme * (1 - scheme.scheme_pct / 100);
        schemeNudge = `Order ${scheme.scheme_buy} (+${gap}) to unlock ${scheme.scheme_label} discount (Rs.${round2(potentialUnit)}/unit)`;
      }
    }
  }

  const billedTotal = billedLineOverride !== null ? billedLineOverride : round2(qty * netRateBeforeScheme);
  const grossTotal = round2(qty * ptr);

  return {
    ptr_rate: round2(ptr),
    mrp: round2(mrp),
    td_pct: round2(tdPct),
    cd_pct: round2(cdPct),
    scheme_buy: scheme.scheme_buy,
    scheme_free: scheme.scheme_free,
    scheme_pct: round2(scheme.scheme_pct),
    scheme: scheme.scheme_label,
    scheme_applied: schemeApplied,
    scheme_nudge: schemeNudge,
    free_units: freeUnits,
    total_received_units: qty + freeUnits,
    net_rate_before_scheme: round2(netRateBeforeScheme),
    effective_unit_cost: round2(effectiveUnitCost),
    gross_line_cost: grossTotal,
    billed_line_cost: billedTotal,
    estimated_line_cost: billedTotal,
  };
}

function buildDistributorLookup(distributors) {
  const byName = new Map();
  const byId = new Map();
  for (const d of (distributors || [])) {
    if (d.distributor_id) byId.set(String(d.distributor_id).trim(), d);
    if (d.distributor_name) byName.set(String(d.distributor_name).trim().toLowerCase(), d);
  }
  return { byName, byId };
}

function matchDistributorRecord(lookup, distributorName, distributorId = '') {
  if (distributorId && lookup.byId.has(String(distributorId).trim())) {
    return lookup.byId.get(String(distributorId).trim());
  }
  const key = String(distributorName || '').trim().toLowerCase();
  if (key && lookup.byName.has(key)) return lookup.byName.get(key);
  return null;
}

function groupPlanByDistributor(lineItems, lookup, meta) {
  const groups = new Map();
  let grossTotal = 0;
  let netTotal = 0;
  let mrpTotal = 0;
  let expectedProfitTotal = 0;
  let totalSavings = 0;
  let totalUnits = 0;

  for (const item of lineItems) {
    const distName = String(item.selected_distributor_name || item.distributor_name || 'Unassigned Distributor').trim();
    const matched = matchDistributorRecord(lookup, distName, item.selected_distributor_id);
    const distId = matched ? matched.distributor_id : (item.selected_distributor_id || 'UNMAPPED');
    const groupKey = distName.toLowerCase();

    if (!groups.has(groupKey)) {
      groups.set(groupKey, {
        distributor_id: distId,
        distributor_name: matched ? matched.distributor_name : distName,
        whatsapp_number: matched ? matched.whatsapp_number : '',
        email: matched ? matched.email : '',
        payment_terms: matched ? matched.payment_terms : '',
        total_units: 0,
        total_free_units: 0,
        gross_total_inr: 0,
        estimated_total_inr: 0,
        mrp_total_inr: 0,
        expected_profit_inr: 0,
        profit_margin_pct: 0,
        total_savings_inr: 0,
        items: [],
      });
    }
    const g = groups.get(groupKey);
    const lineMrpVal = Number(item.expected_retail_value_inr || (item.mrp > 0 ? round2(item.mrp * (item.total_received_units || item.order_qty || 0)) : 0));
    const lineProfit = Number(item.expected_profit_inr || (lineMrpVal > 0 ? round2(Math.max(0, lineMrpVal - Number(item.estimated_line_cost || 0))) : 0));
    g.total_units += Number(item.order_qty || 0);
    g.total_free_units += Number(item.free_units || 0);
    g.gross_total_inr = round2(g.gross_total_inr + Number(item.gross_line_cost || 0));
    g.estimated_total_inr = round2(g.estimated_total_inr + Number(item.estimated_line_cost || 0));
    g.mrp_total_inr = round2(g.mrp_total_inr + lineMrpVal);
    g.expected_profit_inr = round2(g.expected_profit_inr + lineProfit);
    g.profit_margin_pct = g.mrp_total_inr > 0 ? round2((g.expected_profit_inr / g.mrp_total_inr) * 100) : 0;
    g.total_savings_inr = round2(g.total_savings_inr + Number(item.savings_inr || 0));
    g.items.push(item);

    totalUnits += Number(item.order_qty || 0);
    grossTotal = round2(grossTotal + Number(item.gross_line_cost || 0));
    netTotal = round2(netTotal + Number(item.estimated_line_cost || 0));
    mrpTotal = round2(mrpTotal + lineMrpVal);
    expectedProfitTotal = round2(expectedProfitTotal + lineProfit);
    totalSavings = round2(totalSavings + Number(item.savings_inr || 0));
  }

  return {
    generated_at_ist: meta.generated_at_ist || nowIstIso(),
    total_items_scanned: Number(meta.total_items_scanned || 0),
    low_stock_items_count: Number(meta.low_stock_items_count || lineItems.length),
    skipped_above_threshold_count: Number(meta.skipped_above_threshold_count || 0),
    total_units: totalUnits,
    gross_total_inr: grossTotal,
    net_total_inr: netTotal,
    mrp_total_inr: mrpTotal,
    expected_profit_inr: expectedProfitTotal,
    profit_margin_pct: mrpTotal > 0 ? round2((expectedProfitTotal / mrpTotal) * 100) : 0,
    total_savings_inr: totalSavings,
    warnings: Array.isArray(meta.warnings) ? meta.warnings : [],
    items: lineItems,
    distributors: Array.from(groups.values()).sort((a, b) => b.estimated_total_inr - a.estimated_total_inr),
  };
}

function buildOptimizedPoPlan(inventoryRows, distributors, offers, opts = {}) {
  const activeDistributors = (distributors || []).filter((d) => d.active !== 0);
  const lookup = buildDistributorLookup(activeDistributors);
  const inactiveNames = new Set(
    (opts.inactiveDistributors || []).map((d) => String(d.distributor_name || '').trim().toLowerCase()).filter(Boolean)
  );
  const offersByCode = new Map();
  const offersByMed = new Map();
  for (const off of (offers || [])) {
    const distKey = String(off.distributor_name || '').trim().toLowerCase();
    if (distKey && inactiveNames.has(distKey)) continue;
    const codeKey = String(off.item_code || '').trim().toLowerCase();
    const medKey = normalizeMedKey(off.medicine_name);
    if (codeKey) {
      if (!offersByCode.has(codeKey)) offersByCode.set(codeKey, []);
      offersByCode.get(codeKey).push(off);
    }
    if (medKey) {
      if (!offersByMed.has(medKey)) offersByMed.set(medKey, []);
      offersByMed.get(medKey).push(off);
    }
  }

  const warnings = [];
  const lineItems = [];
  let skippedAboveThreshold = 0;

  for (const row of (inventoryRows || [])) {
    const medicineName = String(row.medicine_name || '').trim();
    if (!medicineName) continue;
    const itemCode = String(row.item_code || '').trim();
    const packSize = String(row.pack_size || '').trim();
    const currentStock = Number(row.current_stock ?? 0);
    const minReorder = Number(row.min_reorder_level ?? 0);
    if (currentStock > minReorder) {
      skippedAboveThreshold += 1;
      continue;
    }

    const salesLast30d = Number(row.sales_last_30d || 0);
    const rawDaily = Number(row.avg_daily_sales || 0);
    const avgDaily = rawDaily > 0 ? rawDaily : (salesLast30d > 0 ? round2(salesLast30d / 30) : 0);
    const targetStock = Math.max(minReorder * 2, Math.ceil(avgDaily * 21));
    let orderQty = Math.max(1, targetStock - currentStock);

    const codeKey = itemCode.toLowerCase();
    const medKey = normalizeMedKey(medicineName);
    const candidateMap = new Map();

    const addCandidate = (off) => {
      const distName = String(off.distributor_name || '').trim();
      if (!distName || inactiveNames.has(distName.toLowerCase())) return;
      const key = distName.toLowerCase();
      if (!candidateMap.has(key)) candidateMap.set(key, off);
    };

    if (codeKey && offersByCode.has(codeKey)) offersByCode.get(codeKey).forEach(addCandidate);
    if (medKey && offersByMed.has(medKey)) offersByMed.get(medKey).forEach(addCandidate);

    if (String(row.distributor_name || '').trim()) {
      addCandidate({
        offer_id: `CSV-${itemCode || medKey}`,
        distributor_name: String(row.distributor_name).trim(),
        item_code: itemCode,
        medicine_name: medicineName,
        pack_size: packSize,
        mrp: Number(row.mrp || 0),
        ptr_rate: Number(row.ptr_rate || 0),
        td_pct: Number(row.td_pct || 0),
        cd_pct: Number(row.cd_pct || 0),
        scheme: row.scheme || '',
        scheme_buy: Number(row.scheme_buy || 0),
        scheme_free: Number(row.scheme_free || 0),
        scheme_pct: Number(row.scheme_pct || 0),
        in_stock: row.in_stock === undefined ? 1 : (String(row.in_stock) === '0' || String(row.in_stock).toLowerCase() === 'false' ? 0 : 1),
      });
    }

    const rawCandidates = Array.from(candidateMap.values());
    if (rawCandidates.length === 0) {
      rawCandidates.push({
        offer_id: `UNMAPPED-${itemCode || medKey}`,
        distributor_name: 'Unassigned Distributor',
        item_code: itemCode,
        medicine_name: medicineName,
        pack_size: packSize,
        mrp: Number(row.mrp || 0),
        ptr_rate: Number(row.ptr_rate || 0),
        td_pct: 0,
        cd_pct: 0,
        scheme_buy: 0,
        scheme_free: 0,
        scheme_pct: 0,
        in_stock: 1,
      });
      warnings.push(`${medicineName}: No distributor quote found — assigned to Unassigned Distributor for manual selection.`);
    }

    const evaluatedQuotes = rawCandidates.map((cand) => {
      const distInfo = matchDistributorRecord(lookup, cand.distributor_name, cand.distributor_id);
      const effectiveCd = Math.max(Number(cand.cd_pct || 0), Number(distInfo?.default_cd_pct || 0));
      const calc = computeOfferEffectiveCost({ ...cand, cd_pct: effectiveCd }, orderQty);
      const rawAvail = cand.available_qty !== undefined && cand.available_qty !== '' && cand.available_qty !== null
        ? Number(cand.available_qty)
        : -1;
      const availQty = Number.isFinite(rawAvail) ? Math.floor(rawAvail) : -1;
      const inStock = Number(cand.in_stock ?? 1) !== 0 && availQty !== 0;
      const isMapped = Boolean(distInfo) && Number(cand.is_mapped ?? 1) !== 0;
      return {
        offer_id: cand.offer_id || '',
        distributor_id: distInfo ? distInfo.distributor_id : (cand.distributor_id || 'UNMAPPED'),
        distributor_name: distInfo ? distInfo.distributor_name : String(cand.distributor_name).trim(),
        pharmarack_store_id: String(cand.pharmarack_store_id || distInfo?.pharmarack_store_id || ''),
        pharmarack_product_code: String(cand.pharmarack_product_code || ''),
        gst_pct: Number(cand.gst_pct || 0),
        hidden_ptr: Number(cand.hidden_ptr || 0),
        priority_id: Number(cand.priority_id || distInfo?.priority || 999),
        lead_time_days: distInfo ? Number(distInfo.lead_time_days || 1) : 1,
        is_mapped: isMapped,
        in_stock: inStock,
        available_qty: availQty,
        ...calc,
        mrp: round2(calc.mrp || row.mrp || 0),
      };
    });

    const onlyMapped = opts.onlyMappedDistributors !== false;
    const eligibleQuotes = onlyMapped
      ? evaluatedQuotes.filter((q) => q.is_mapped)
      : evaluatedQuotes;

    if (onlyMapped && eligibleQuotes.length === 0) {
      const hadNonMapped = evaluatedQuotes.some((q) => q.distributor_name !== 'Unassigned Distributor');
      if (hadNonMapped) {
        warnings.push(`${medicineName}: Skipped non-mapped distributor quote(s); only mapped distributors are allowed.`);
      }
      eligibleQuotes.push({
        offer_id: `UNMAPPED-${itemCode || medKey}`,
        distributor_id: 'UNMAPPED',
        distributor_name: 'Unassigned Distributor',
        lead_time_days: 1,
        is_mapped: false,
        in_stock: true,
        available_qty: -1,
        ...computeOfferEffectiveCost({ ptr_rate: Number(row.ptr_rate || 0), mrp: Number(row.mrp || 0) }, orderQty),
      });
    }

    const inStockQuotes = eligibleQuotes.filter((q) => q.in_stock);
    const pool = inStockQuotes.length > 0 ? inStockQuotes : eligibleQuotes;
    if (inStockQuotes.length === 0 && pool.length > 0 && pool[0].distributor_name !== 'Unassigned Distributor') {
      warnings.push(`${medicineName}: All mapped distributors reported out-of-stock; kept lowest mapped rate as fallback.`);
    }

    pool.sort((a, b) => {
      if (a.effective_unit_cost !== b.effective_unit_cost) return a.effective_unit_cost - b.effective_unit_cost;
      const discA = a.td_pct + a.cd_pct;
      const discB = b.td_pct + b.cd_pct;
      if (discA !== discB) return discB - discA;
      const prioA = a.priority_id > 0 ? a.priority_id : 999;
      const prioB = b.priority_id > 0 ? b.priority_id : 999;
      if (prioA !== prioB) return prioA - prioB;
      return a.lead_time_days - b.lead_time_days;
    });

    const sortedDisplayQuotes = evaluatedQuotes.slice().sort((a, b) => {
      if (a.in_stock !== b.in_stock) return a.in_stock ? -1 : 1;
      return a.effective_unit_cost - b.effective_unit_cost;
    });

    let unlockedSchemeNote = '';
    const topCand = pool[0];
    if (opts.autoUnlockSchemes && topCand && topCand.scheme_buy > orderQty && topCand.scheme_free > 0) {
      const gap = topCand.scheme_buy - orderQty;
      const canSupply = topCand.available_qty < 0 || topCand.available_qty >= topCand.scheme_buy;
      if (canSupply && gap <= Math.max(3, Math.ceil(topCand.scheme_buy * 0.3))) {
        const bumped = computeOfferEffectiveCost(topCand, topCand.scheme_buy);
        if (bumped.effective_unit_cost < topCand.effective_unit_cost) {
          unlockedSchemeNote = `Auto-bumped ${orderQty}->${topCand.scheme_buy} to unlock ${topCand.scheme}`;
          orderQty = topCand.scheme_buy;
        }
      }
    }

    const worstInPool = pool[pool.length - 1];
    let remainingToAllocate = orderQty;
    const allocations = [];

    for (let idx = 0; idx < pool.length && remainingToAllocate > 0; idx++) {
      const cand = pool[idx];
      const cap = cand.available_qty >= 0 ? cand.available_qty : remainingToAllocate;
      if (cap <= 0 && pool.length > 1 && idx < pool.length - 1) continue;
      const allocQty = cand.available_qty >= 0 ? Math.min(remainingToAllocate, Math.max(1, cap)) : remainingToAllocate;
      const allocCalc = computeOfferEffectiveCost(cand, allocQty);
      allocations.push({ cand, allocQty, allocCalc });
      remainingToAllocate -= allocQty;
      if (cand.available_qty < 0) break;
    }

    if (remainingToAllocate > 0) {
      warnings.push(`${medicineName}: Short by ${remainingToAllocate} unit(s) across all in-stock distributors.`);
    }

    allocations.forEach(({ cand, allocQty, allocCalc }, splitIdx) => {
      if (cand.distributor_id === 'UNMAPPED' && cand.distributor_name !== 'Unassigned Distributor') {
        warnings.push(`${cand.distributor_name} (${medicineName}) is not in Distributor Master yet.`);
      }
      const baselineUnitCost = pool.length > 1
        ? Math.max(worstInPool.effective_unit_cost, allocCalc.ptr_rate)
        : Math.max(allocCalc.ptr_rate, allocCalc.effective_unit_cost);
      const savingsInr = round2(Math.max(0, (baselineUnitCost - allocCalc.effective_unit_cost) * allocCalc.total_received_units));
      const itemMrp = round2(allocCalc.mrp || row.mrp || 0);
      const retailVal = itemMrp > 0 ? round2(itemMrp * allocCalc.total_received_units) : 0;
      const expectedProfit = retailVal > 0 ? round2(Math.max(0, retailVal - allocCalc.estimated_line_cost)) : 0;
      const profitMarginPct = retailVal > 0 ? round2((expectedProfit / retailVal) * 100) : 0;
      const splitTag = allocations.length > 1
        ? `Split ${splitIdx + 1}/${allocations.length}${cand.available_qty >= 0 ? ` (max ${cand.available_qty} avail)` : ' (fallback)'}`
        : '';
      const altNote = pool.length > 1
        ? `Beat ${pool.length - 1} other quote(s); next best ${pool[1].distributor_name} @ Rs.${pool[1].effective_unit_cost}/u`
        : 'Single available quote';

      lineItems.push({
        line_id: `LINE-${crypto.randomBytes(3).toString('hex').toUpperCase()}`,
        item_code: itemCode,
        medicine_name: medicineName,
        pack_size: packSize,
        current_stock: currentStock,
        min_reorder_level: minReorder,
        sales_last_30d: salesLast30d,
        avg_daily_sales: avgDaily,
        order_qty: allocQty,
        requested_total_qty: orderQty,
        split_note: splitTag,
        selected_distributor_id: cand.distributor_id,
        selected_distributor_name: cand.distributor_name,
        pharmarack_store_id: cand.pharmarack_store_id || '',
        pharmarack_product_code: cand.pharmarack_product_code || '',
        gst_pct: Number(cand.gst_pct || 0),
        hidden_ptr: Number(cand.hidden_ptr || 0),
        priority_id: Number(cand.priority_id || 0),
        is_mapped: cand.is_mapped !== false,
        ptr_rate: allocCalc.ptr_rate,
        mrp: itemMrp,
        td_pct: allocCalc.td_pct,
        cd_pct: allocCalc.cd_pct,
        scheme: allocCalc.scheme,
        scheme_buy: allocCalc.scheme_buy,
        scheme_free: allocCalc.scheme_free,
        scheme_pct: allocCalc.scheme_pct,
        scheme_applied: allocCalc.scheme_applied,
        scheme_nudge: allocCalc.scheme_nudge,
        free_units: allocCalc.free_units,
        total_received_units: allocCalc.total_received_units,
        effective_unit_cost: allocCalc.effective_unit_cost,
        gross_line_cost: allocCalc.gross_line_cost,
        estimated_line_cost: allocCalc.estimated_line_cost,
        expected_retail_value_inr: retailVal,
        expected_profit_inr: expectedProfit,
        profit_margin_pct: profitMarginPct,
        savings_inr: savingsInr,
        rationale: `${splitTag ? `${splitTag} — ` : ''}${altNote}${allocCalc.scheme_applied ? ` (${allocCalc.scheme} scheme applied)` : ''}${unlockedSchemeNote ? ` • ${unlockedSchemeNote}` : ''}`,
        quotes: sortedDisplayQuotes,
      });
    });
  }

  return groupPlanByDistributor(lineItems, lookup, {
    generated_at_ist: nowIstIso(),
    total_items_scanned: (inventoryRows || []).length,
    low_stock_items_count: lineItems.length,
    skipped_above_threshold_count: skippedAboveThreshold,
    warnings,
  });
}

function recalculateDraftPlan(plan, distributors, lineUpdates = []) {
  const lookup = buildDistributorLookup(distributors);
  const updateMap = new Map();
  for (const u of (lineUpdates || [])) {
    if (u && u.line_id) updateMap.set(u.line_id, u);
  }

  const existingItems = Array.isArray(plan.items) ? plan.items : [];
  const nextItems = existingItems.map((item) => {
    const patch = updateMap.get(item.line_id);
    const nextQty = patch && patch.order_qty !== undefined ? Math.max(1, Math.floor(Number(patch.order_qty) || 1)) : item.order_qty;
    const requestedDist = patch && patch.selected_distributor_name ? String(patch.selected_distributor_name).trim() : item.selected_distributor_name;

    const quotes = Array.isArray(item.quotes) ? item.quotes : [];
    const recalculatedQuotes = quotes.map((q) => ({
      ...q,
      ...computeOfferEffectiveCost(q, nextQty),
    }));

    const picked = recalculatedQuotes.find((q) => q.distributor_name.toLowerCase() === requestedDist.toLowerCase()) || {
      distributor_id: item.selected_distributor_id,
      distributor_name: requestedDist,
      ...computeOfferEffectiveCost(item, nextQty),
    };

    const inStockQuotes = recalculatedQuotes.filter((q) => q.in_stock);
    const pool = inStockQuotes.length > 0 ? inStockQuotes : recalculatedQuotes;
    const maxEff = pool.length > 0 ? Math.max(...pool.map((q) => q.effective_unit_cost), picked.ptr_rate) : picked.ptr_rate;
    const savingsInr = round2(Math.max(0, (maxEff - picked.effective_unit_cost) * picked.total_received_units));
    const itemMrp = round2(picked.mrp || item.mrp || 0);
    const retailVal = itemMrp > 0 ? round2(itemMrp * picked.total_received_units) : 0;
    const expectedProfit = retailVal > 0 ? round2(Math.max(0, retailVal - picked.estimated_line_cost)) : 0;
    const profitMarginPct = retailVal > 0 ? round2((expectedProfit / retailVal) * 100) : 0;

    return {
      ...item,
      order_qty: nextQty,
      selected_distributor_id: picked.distributor_id || item.selected_distributor_id,
      selected_distributor_name: picked.distributor_name || requestedDist,
      pharmarack_store_id: picked.pharmarack_store_id || item.pharmarack_store_id || '',
      pharmarack_product_code: picked.pharmarack_product_code || item.pharmarack_product_code || '',
      gst_pct: Number(picked.gst_pct ?? item.gst_pct ?? 0),
      hidden_ptr: Number(picked.hidden_ptr ?? item.hidden_ptr ?? 0),
      priority_id: Number(picked.priority_id ?? item.priority_id ?? 0),
      is_mapped: picked.is_mapped !== undefined ? picked.is_mapped : item.is_mapped,
      ptr_rate: picked.ptr_rate,
      mrp: itemMrp,
      td_pct: picked.td_pct,
      cd_pct: picked.cd_pct,
      scheme: picked.scheme,
      scheme_buy: picked.scheme_buy,
      scheme_free: picked.scheme_free,
      scheme_pct: picked.scheme_pct,
      scheme_applied: picked.scheme_applied,
      scheme_nudge: picked.scheme_nudge,
      free_units: picked.free_units,
      total_received_units: picked.total_received_units,
      effective_unit_cost: picked.effective_unit_cost,
      gross_line_cost: picked.gross_line_cost,
      estimated_line_cost: picked.estimated_line_cost,
      expected_retail_value_inr: retailVal,
      expected_profit_inr: expectedProfit,
      profit_margin_pct: profitMarginPct,
      savings_inr: savingsInr,
      quotes: recalculatedQuotes,
    };
  });

  return groupPlanByDistributor(nextItems, lookup, {
    generated_at_ist: plan.generated_at_ist || nowIstIso(),
    total_items_scanned: plan.total_items_scanned,
    low_stock_items_count: nextItems.length,
    skipped_above_threshold_count: plan.skipped_above_threshold_count,
    warnings: plan.warnings || [],
  });
}

function buildPharmarackCsv(plan, distributorFilter = '') {
  const filterKey = String(distributorFilter || '').trim().toLowerCase();
  const headers = [
    'Distributor_Name', 'Item_Code', 'Medicine_Name', 'Pack_Size', 'Order_Qty',
    'Free_Units', 'Total_Units', 'MRP', 'PTR_Rate', 'TD_Pct', 'CD_Pct',
    'Scheme', 'Effective_Unit_Cost', 'Estimated_Net_Total_INR', 'Savings_INR', 'Source_Portal'
  ];
  const lines = [headers.join(',')];
  const dists = Array.isArray(plan.distributors) ? plan.distributors : [];
  for (const dist of dists) {
    if (filterKey && dist.distributor_name.toLowerCase() !== filterKey && String(dist.distributor_id || '').toLowerCase() !== filterKey) {
      continue;
    }
    for (const it of (dist.items || [])) {
      lines.push([
        csvEscape(dist.distributor_name),
        csvEscape(it.item_code || ''),
        csvEscape(it.medicine_name),
        csvEscape(it.pack_size || ''),
        it.order_qty,
        it.free_units || 0,
        it.total_received_units || it.order_qty,
        it.mrp || 0,
        it.ptr_rate || 0,
        it.td_pct || 0,
        it.cd_pct || 0,
        csvEscape(it.scheme || 'None'),
        it.effective_unit_cost || it.ptr_rate || 0,
        it.estimated_line_cost || 0,
        it.savings_inr || 0,
        'Pharmarack_Draft'
      ].join(','));
    }
  }
  return lines.join('\n');
}

async function buildDraftXlsxBuffer(plan, draftId) {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'Samarth Pharmacy Automation';
  wb.created = new Date();

  const summarySheet = wb.addWorksheet('PO_Summary');
  summarySheet.columns = [
    { header: 'Draft ID', key: 'draft_id', width: 20 },
    { header: 'Distributor', key: 'distributor_name', width: 32 },
    { header: 'Items', key: 'items_count', width: 10 },
    { header: 'Order Qty', key: 'total_units', width: 12 },
    { header: 'Free Scheme Qty', key: 'total_free_units', width: 16 },
    { header: 'Gross PTR (INR)', key: 'gross_total_inr', width: 16 },
    { header: 'Net Payable (INR)', key: 'estimated_total_inr', width: 18 },
    { header: 'Savings (INR)', key: 'total_savings_inr', width: 16 },
    { header: 'WhatsApp', key: 'whatsapp_number', width: 16 },
  ];
  summarySheet.getRow(1).font = { bold: true };
  for (const dist of (plan.distributors || [])) {
    summarySheet.addRow({
      draft_id: draftId,
      distributor_name: dist.distributor_name,
      items_count: (dist.items || []).length,
      total_units: dist.total_units || 0,
      total_free_units: dist.total_free_units || 0,
      gross_total_inr: dist.gross_total_inr || 0,
      estimated_total_inr: dist.estimated_total_inr || 0,
      total_savings_inr: dist.total_savings_inr || 0,
      whatsapp_number: dist.whatsapp_number || '',
    });
  }

  const allSheet = wb.addWorksheet('Pharmarack_All_Items');
  const itemCols = [
    { header: 'Distributor_Name', key: 'distributor_name', width: 28 },
    { header: 'Item_Code', key: 'item_code', width: 14 },
    { header: 'Medicine_Name', key: 'medicine_name', width: 28 },
    { header: 'Pack_Size', key: 'pack_size', width: 12 },
    { header: 'Order_Qty', key: 'order_qty', width: 12 },
    { header: 'Free_Units', key: 'free_units', width: 12 },
    { header: 'Total_Units', key: 'total_units', width: 12 },
    { header: 'MRP', key: 'mrp', width: 10 },
    { header: 'PTR_Rate', key: 'ptr_rate', width: 12 },
    { header: 'TD_Pct', key: 'td_pct', width: 10 },
    { header: 'CD_Pct', key: 'cd_pct', width: 10 },
    { header: 'Scheme', key: 'scheme', width: 12 },
    { header: 'Effective_Unit_Cost', key: 'effective_unit_cost', width: 18 },
    { header: 'Net_Total_INR', key: 'estimated_line_cost', width: 16 },
    { header: 'Savings_INR', key: 'savings_inr', width: 14 },
    { header: 'Split_Note', key: 'split_note', width: 24 },
  ];
  allSheet.columns = itemCols;
  allSheet.getRow(1).font = { bold: true };

  for (const dist of (plan.distributors || [])) {
    const safeTitle = String(dist.distributor_name || 'Distributor').replace(/[\\/?*[\]:]/g, '').slice(0, 28) || 'Dist';
    const distSheet = wb.addWorksheet(safeTitle);
    distSheet.columns = itemCols;
    distSheet.getRow(1).font = { bold: true };
    for (const it of (dist.items || [])) {
      const rowData = {
        distributor_name: dist.distributor_name,
        item_code: it.item_code || '',
        medicine_name: it.medicine_name,
        pack_size: it.pack_size || '',
        order_qty: it.order_qty,
        free_units: it.free_units || 0,
        total_units: it.total_received_units || it.order_qty,
        mrp: it.mrp || 0,
        ptr_rate: it.ptr_rate || 0,
        td_pct: it.td_pct || 0,
        cd_pct: it.cd_pct || 0,
        scheme: it.scheme || 'None',
        effective_unit_cost: it.effective_unit_cost || it.ptr_rate || 0,
        estimated_line_cost: it.estimated_line_cost || 0,
        savings_inr: it.savings_inr || 0,
        split_note: it.split_note || '',
      };
      allSheet.addRow(rowData);
      distSheet.addRow(rowData);
    }
  }

  return wb.xlsx.writeBuffer();
}

function formatCartReadySummary(plan, { addedCount, skippedCount = 0, storeName = 'Samarth Pharmacy' } = {}) {
  const formatInr = (val) => Number(val || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const mappedDists = (plan.distributors || []).filter((d) => d.distributor_name !== 'Unassigned Distributor' && d.distributor_id !== 'UNMAPPED');
  const distBlocks = [];
  mappedDists.forEach((d, i) => {
    if (i > 0) distBlocks.push('');
    distBlocks.push(`*${i + 1}. ${d.distributor_name}* — Approx. Bill: *₹${formatInr(d.estimated_total_inr)}*`);
    for (const it of (d.items || []).slice(0, 8)) {
      const itemFree = it.free_units ? ` (+${it.free_units} free)` : '';
      const schTag = !it.free_units && it.scheme && it.scheme !== 'None' ? ` | ${it.scheme}` : '';
      const savedTag = it.savings_inr > 0 ? ` | Saved ₹${formatInr(it.savings_inr)}` : '';
      distBlocks.push(`• ${it.medicine_name}: *${it.order_qty} qty*${itemFree} | Rate ₹${formatInr(it.effective_unit_cost)}${schTag}${savedTag}`);
    }
    if ((d.items || []).length > 8) {
      distBlocks.push(`• ...and ${(d.items || []).length - 8} more item(s)`);
    }
  });

  return [
    `*Pharmarack Cart Ready — ${storeName}*`,
    `Added *${addedCount} item(s)*${skippedCount ? ` (${skippedCount} skipped)` : ''} from your lowest-cost mapped distributors:`,
    '',
    ...(distBlocks.length ? distBlocks : ['No mapped distributor items added.']),
    '',
    `*Total Approx. Bill:* ₹${formatInr(plan.net_total_inr)}`,
    Number(plan.total_savings_inr || 0) > 0 ? `*Total Savings:* ₹${formatInr(plan.total_savings_inr)}` : null,
    '',
    '*No order has been placed automatically.*',
    'Review and confirm your order in Pharmarack Cart:',
    'https://retailers.pharmarack.com/cart',
  ].filter((line) => line !== null && line !== undefined).join('\n');
}

function savePoDraft(plan, source = 'Samarth CSV', notes = '') {
  const draftId = `DFT-${istDateOffset(0).replace(/-/g, '')}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
  const now = nowIstIso();
  db.prepare(`
    INSERT INTO po_drafts (
      draft_id, created_at, updated_at, source, status,
      total_items_scanned, low_stock_items_count, skipped_above_threshold_count,
      total_units, gross_total_inr, net_total_inr, total_savings_inr, plan_json, notes
    ) VALUES (?, ?, ?, ?, 'Draft', ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    draftId,
    now,
    now,
    String(source || 'Samarth CSV'),
    Number(plan.total_items_scanned || 0),
    Number(plan.low_stock_items_count || 0),
    Number(plan.skipped_above_threshold_count || 0),
    Number(plan.total_units || 0),
    Number(plan.gross_total_inr || 0),
    Number(plan.net_total_inr || 0),
    Number(plan.total_savings_inr || 0),
    JSON.stringify(plan),
    String(notes || '')
  );
  return db.prepare('SELECT * FROM po_drafts WHERE draft_id = ?').get(draftId);
}

function validateAndGenerateDraftFromParsed({ headers, rows, csvText }, sourceLabel = 'Samarth Export') {
  if (!headers || headers.length === 0) {
    throw new GatewayError('Upload a Samarth inventory CSV/XLSX export. The file is empty.', 400, 'EMPTY_CSV');
  }
  const requiredColumns = ['medicine_name', 'current_stock', 'min_reorder_level'];
  const missingColumns = requiredColumns.filter((c) => !headers.includes(c));
  if (missingColumns.length > 0) {
    throw new GatewayError(`Spreadsheet is missing required column(s): ${missingColumns.join(', ')}`, 400, 'MISSING_COLUMNS');
  }
  if (!rows || rows.length === 0) {
    throw new GatewayError('Spreadsheet contains a header but no inventory rows', 400, 'NO_ROWS');
  }
  fs.writeFileSync(LATEST_EXPORT_PATH, csvText || rowsToCsvText(rows), 'utf8');
  const distributors = db.prepare('SELECT * FROM distributor_master WHERE active = 1').all();
  const inactiveDistributors = db.prepare('SELECT distributor_name FROM distributor_master WHERE active = 0').all();
  const offers = db.prepare('SELECT * FROM distributor_offers').all();
  const profile = getProfile(true) || {};
  const plan = buildOptimizedPoPlan(rows, distributors, offers, {
    autoUnlockSchemes: Boolean(profile.auto_unlock_schemes),
    onlyMappedDistributors: profile.only_mapped_distributors !== false,
    inactiveDistributors,
  });
  const draft = savePoDraft(plan, sourceLabel);
  return { draft, plan, rows };
}

function validateAndGenerateDraftFromCsv(csvText, sourceLabel = 'Samarth CSV') {
  const parsed = parseCsvRecords(csvText);
  const mappedRows = parsed.rows.map((r) => mapCanonicalRow(r));
  const mappedHeaders = Array.from(new Set(parsed.headers.map((h) => SAMARTH_HEADER_ALIASES[normalizeHeaderToken(h)] || normalizeHeaderToken(h))));
  return validateAndGenerateDraftFromParsed({ headers: mappedHeaders, rows: mappedRows, csvText: mappedRows.length ? rowsToCsvText(mappedRows) : csvText }, sourceLabel);
}

function upsertOfferRecord(b, distMap = null) {
  const distributorName = String(b.distributor_name || b.StoreName || '').trim();
  const medicineName = String(b.medicine_name || b.ProductName || '').trim();
  if (!distributorName || !medicineName) {
    throw new GatewayError('distributor_name and medicine_name are required', 400, 'MISSING_OFFER_FIELDS');
  }
  const scheme = parseSchemeSpec(b.scheme ?? b.Scheme, b.scheme_buy, b.scheme_free, b.scheme_pct ?? b.DiscountPercentScheme);
  let distId = String(b.distributor_id || '').trim();
  if (!distId) {
    if (distMap && distMap.has(distributorName.toLowerCase())) {
      distId = distMap.get(distributorName.toLowerCase());
    } else {
      const distRow = db.prepare('SELECT distributor_id FROM distributor_master WHERE LOWER(distributor_name) = LOWER(?)').get(distributorName);
      distId = distRow ? distRow.distributor_id : '';
    }
  }
  const keyHash = crypto.createHash('sha1').update(`${distributorName.toLowerCase()}|${normalizeMedKey(medicineName)}`).digest('hex').slice(0, 10).toUpperCase();
  const offerId = b.offer_id || `OFF-${keyHash}`;
  const rawAvail = b.available_qty !== undefined && b.available_qty !== '' && b.available_qty !== null
    ? Number(b.available_qty)
    : (b.Stock !== undefined && b.Stock !== '' && b.Stock !== null ? Number(b.Stock) : -1);
  const availQty = Number.isFinite(rawAvail) ? Math.floor(rawAvail) : -1;
  const inStock = (b.in_stock === false || b.in_stock === 0 || b.in_stock === '0' || availQty === 0) ? 0 : 1;
  const rawMapped = b.is_mapped !== undefined ? b.is_mapped : b.IsMapped;
  const isMapped = (rawMapped === false || rawMapped === 0 || rawMapped === '0') ? 0 : 1;

  db.prepare(`
    INSERT INTO distributor_offers (
      offer_id, distributor_id, distributor_name, item_code, medicine_name, pack_size,
      mrp, ptr_rate, td_pct, cd_pct, scheme_buy, scheme_free, scheme_pct, in_stock, available_qty,
      is_mapped, pharmarack_store_id, pharmarack_product_code, gst_pct, hidden_ptr, priority_id, net_rate,
      notes, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(offer_id) DO UPDATE SET
      distributor_id = excluded.distributor_id,
      distributor_name = excluded.distributor_name,
      item_code = excluded.item_code,
      medicine_name = excluded.medicine_name,
      pack_size = excluded.pack_size,
      mrp = excluded.mrp,
      ptr_rate = excluded.ptr_rate,
      td_pct = excluded.td_pct,
      cd_pct = excluded.cd_pct,
      scheme_buy = excluded.scheme_buy,
      scheme_free = excluded.scheme_free,
      scheme_pct = excluded.scheme_pct,
      in_stock = excluded.in_stock,
      available_qty = excluded.available_qty,
      is_mapped = excluded.is_mapped,
      pharmarack_store_id = excluded.pharmarack_store_id,
      pharmarack_product_code = excluded.pharmarack_product_code,
      gst_pct = excluded.gst_pct,
      hidden_ptr = excluded.hidden_ptr,
      priority_id = excluded.priority_id,
      net_rate = excluded.net_rate,
      notes = excluded.notes,
      updated_at = excluded.updated_at
  `).run(
    offerId,
    distId,
    distributorName,
    String(b.item_code || b.ProductCode || '').trim(),
    medicineName,
    String(b.pack_size || b.Packing || '').trim(),
    round2(b.mrp ?? b.MRP ?? 0),
    round2(b.ptr_rate ?? b.PTR ?? 0),
    clampPct(b.td_pct),
    clampPct(b.cd_pct),
    scheme.scheme_buy,
    scheme.scheme_free,
    scheme.scheme_pct,
    inStock,
    availQty,
    isMapped,
    String(b.pharmarack_store_id || b.StoreId || '').trim(),
    String(b.pharmarack_product_code || b.ProductCode || '').trim(),
    round2(b.gst_pct ?? b.StoreProductGST ?? 0),
    round2(b.hidden_ptr ?? b.HiddenPTR ?? 0),
    Number(b.priority_id ?? b._priority ?? 0),
    round2(b.net_rate ?? b.NetRate ?? 0),
    String(b.notes || ''),
    nowIstIso()
  );
  return offerId;
}

function importOffersFromParsed({ headers, rows }, fallbackDistributor = '') {
  if (!headers || headers.length === 0 || !rows || rows.length === 0) {
    throw new GatewayError('Offer sheet is empty or has no data rows', 400, 'EMPTY_OFFERS');
  }
  const required = ['medicine_name', 'ptr_rate'];
  const missing = required.filter((c) => !headers.includes(c));
  if (!fallbackDistributor && !headers.includes('distributor_name')) {
    missing.unshift('distributor_name');
  }
  if (missing.length > 0) {
    throw new GatewayError(`Offer sheet is missing column(s): ${missing.join(', ')}`, 400, 'MISSING_COLUMNS');
  }
  const distRows = db.prepare('SELECT distributor_id, distributor_name FROM distributor_master').all();
  const distMap = new Map(distRows.map((d) => [d.distributor_name.toLowerCase(), d.distributor_id]));
  let imported = 0;
  for (const rawRow of rows) {
    const row = mapCanonicalRow(rawRow);
    const distName = String(row.distributor_name || fallbackDistributor || '').trim();
    const medName = String(row.medicine_name || '').trim();
    const ptr = Number(row.ptr_rate || 0);
    if (!distName || !medName || !Number.isFinite(ptr) || ptr <= 0) continue;
    upsertOfferRecord({
      distributor_name: distName,
      item_code: row.item_code || '',
      medicine_name: medName,
      pack_size: row.pack_size || '',
      mrp: row.mrp || 0,
      ptr_rate: ptr,
      td_pct: row.td_pct || 0,
      cd_pct: row.cd_pct || 0,
      scheme: row.scheme || '',
      scheme_buy: row.scheme_buy,
      scheme_free: row.scheme_free,
      scheme_pct: row.scheme_pct,
      in_stock: !(String(row.in_stock) === '0' || String(row.in_stock).toLowerCase() === 'false'),
      available_qty: row.available_qty,
      notes: row.notes || 'Rate sheet upload',
    }, distMap);
    imported += 1;
  }
  if (imported === 0) {
    throw new GatewayError('No valid medicine rates were found in the uploaded sheet.', 400, 'NO_VALID_OFFERS');
  }
  return { imported };
}

async function dispatchDraftToDistributors(openwa, draftId, { distributorName = '', triggeredBy = 'Admin Panel', autoMode = false } = {}) {
  const row = db.prepare('SELECT * FROM po_drafts WHERE draft_id = ?').get(draftId);
  if (!row) throw new GatewayError('Draft PO not found', 404, 'DRAFT_NOT_FOUND');

  const profile = getProfile(true) || {};
  const plan = JSON.parse(row.plan_json || '{}');
  const distFilter = String(distributorName || '').trim().toLowerCase();
  const candidates = (plan.distributors || []).filter((d) => !distFilter || d.distributor_name.toLowerCase() === distFilter);
  if (candidates.length === 0) {
    throw new GatewayError('No distributor orders found inside this draft.', 400, 'NO_DISTRIBUTOR_GROUPS');
  }

  const skipped = [];
  const eligible = [];
  for (const d of candidates) {
    if (d.distributor_name === 'Unassigned Distributor' || d.distributor_id === 'UNMAPPED') {
      skipped.push({ distributor_name: d.distributor_name, reason: 'No distributor quote mapped' });
      continue;
    }
    if (!d.whatsapp_number) {
      skipped.push({ distributor_name: d.distributor_name, reason: 'WhatsApp number missing in Distributor Master' });
      continue;
    }
    eligible.push(d);
  }

  if (eligible.length === 0) {
    if (autoMode) {
      return { ok: false, status: row.status, dispatched: [], skipped, reason: skipped[0]?.reason || 'No sendable distributors' };
    }
    throw new GatewayError(skipped[0]?.reason || 'No distributor in this draft has a WhatsApp number configured.', 400, 'MISSING_DISTRIBUTOR_WHATSAPP');
  }

  if (!openwa || !openwa.isLive()) {
    if (autoMode) {
      logActivity('DraftPO-Auto', 'warn', `Draft ${draftId} ready for lowest-cost PO, waiting for WhatsApp connection to auto-dispatch`);
      return { ok: false, dispatched: [], skipped, reason: 'WA_NOT_CONNECTED' };
    }
    throw new GatewayError(
      'WhatsApp is not connected. Scan the QR code on the WhatsApp page and retry once the session shows CONNECTED.',
      503,
      'WA_NOT_CONNECTED'
    );
  }

  const storeName = profile.store_name || 'Samarth Pharmacy';
  const dispatched = [];

  for (const dist of eligible) {
    const poId = `PO-${istDateOffset(0).replace(/-/g, '')}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
    const csvFilename = `${poId}.csv`;
    const csvContent = buildPharmarackCsv(plan, dist.distributor_name);
    fs.writeFileSync(path.join(PO_EXPORT_DIR, csvFilename), csvContent, 'utf8');
    const poCsvUrl = `http://localhost:${PORT}/api/po-sheets/${csvFilename}`;
    const lines = [
      `*PURCHASE ORDER (${poId})*`,
      `From: *${storeName}*${profile.drug_license_no ? ` (DL: ${profile.drug_license_no})` : ''}`,
      `To: ${dist.distributor_name}`,
      '',
      ...(dist.items || []).map((it, idx) => `${idx + 1}. ${it.medicine_name} (${it.pack_size || '-'}) x *${it.order_qty}*${it.free_units ? ` (+${it.free_units} free)` : ''} | PTR Rs.${it.ptr_rate} | TD ${it.td_pct}% CD ${it.cd_pct}% | Sch: ${it.scheme}`),
      '',
      `Total Units: *${dist.total_units}*${dist.total_free_units ? ` (+${dist.total_free_units} free)` : ''}`,
      `Est. Net Payable: *Rs.${dist.estimated_total_inr}*`,
      'Please reply *CONFIRMED* / *DISPATCHED* with delivery ETA.',
    ];
    await openwa.sendText(dist.whatsapp_number, lines.join('\n'));
    db.prepare(`
      INSERT INTO distributor_orders_log (
        po_id, batch_run_id, created_at, approved_at, dispatched_at,
        distributor_id, distributor_name, distributor_whatsapp, distributor_email,
        items_json, total_items, total_units, estimated_total_inr,
        dispatch_channel, po_csv_url, status, approved_by
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'OpenWA', ?, 'Sent', ?)
    `).run(
      poId,
      draftId,
      nowIstIso(),
      nowIstIso(),
      nowIstIso(),
      dist.distributor_id || 'UNMAPPED',
      dist.distributor_name,
      normalizePhone(dist.whatsapp_number),
      dist.email || '',
      JSON.stringify(dist.items || []),
      (dist.items || []).length,
      Number(dist.total_units || 0),
      Number(dist.estimated_total_inr || 0),
      poCsvUrl,
      triggeredBy
    );
    dispatched.push({ po_id: poId, distributor_name: dist.distributor_name, estimated_total_inr: dist.estimated_total_inr });
  }

  const nextDraftStatus = skipped.length > 0 ? 'Partial_Dispatch' : 'Dispatched';
  db.prepare('UPDATE po_drafts SET status = ?, updated_at = ? WHERE draft_id = ?').run(nextDraftStatus, nowIstIso(), draftId);
  logActivity('DraftPO-Dispatch', 'success', `${triggeredBy}: Dispatched ${dispatched.length} lowest-cost PO(s) from ${draftId} (saved Rs.${plan.total_savings_inr}, est. profit Rs.${plan.expected_profit_inr || 0})`);

  if (profile.owner_whatsapp && dispatched.length > 0) {
    const ownerSummary = [
      `*Auto-PO Dispatched (${draftId})*`,
      `Orders sent to ${dispatched.length} lowest-cost distributor(s):`,
      ...dispatched.map((d) => `• ${d.distributor_name} (${d.po_id}) — Rs.${d.estimated_total_inr}`),
      `Savings (CD/TD/Schemes): *Rs.${plan.total_savings_inr || 0}*`,
      plan.expected_profit_inr > 0 ? `Est. Retail Profit: *Rs.${plan.expected_profit_inr}* (${plan.profit_margin_pct}%)` : '',
      skipped.length > 0 ? `Skipped: ${skipped.map((s) => `${s.distributor_name} (${s.reason})`).join('; ')}` : '',
    ].filter(Boolean).join('\n');
    await openwa.sendText(profile.owner_whatsapp, ownerSummary).catch(() => {});
  }

  return { ok: true, status: nextDraftStatus, dispatched, skipped };
}

async function maybeAutoDispatchDraft(openwa, draft, plan, triggerSource = 'Auto-Procurement') {
  const profile = getProfile(true) || {};
  if (!profile.auto_dispatch_po) {
    return { triggered: false, reason: 'AUTO_DISPATCH_DISABLED', dispatched: [], skipped: [] };
  }
  if (!plan || !Array.isArray(plan.distributors) || plan.distributors.length === 0) {
    return { triggered: false, reason: 'NO_LOW_STOCK_ITEMS', dispatched: [], skipped: [] };
  }
  try {
    const res = await dispatchDraftToDistributors(openwa, draft.draft_id, { triggeredBy: triggerSource, autoMode: true });
    return { triggered: true, ...res };
  } catch (err) {
    logActivity('DraftPO-Auto', 'warn', `Auto-dispatch failed for ${draft.draft_id}: ${err.message}`);
    return { triggered: true, ok: false, dispatched: [], skipped: [], reason: err.message };
  }
}

async function scanSamarthExportFolder({ force = false, openwa = null } = {}) {
  const profile = getProfile(true);
  const exportDir = String(profile?.samarth_export_dir || '').trim();
  if (!exportDir) return { scanned: false, reason: 'SAMARTH_EXPORT_DIR is not configured' };
  const resolved = path.resolve(exportDir);
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
    return { scanned: false, reason: `Folder does not exist: ${resolved}` };
  }
  const files = fs.readdirSync(resolved)
    .filter((f) => /\.(csv|xlsx|xlsm)$/i.test(f))
    .map((f) => {
      const full = path.join(resolved, f);
      const st = fs.statSync(full);
      return { name: f, full, mtimeMs: st.mtimeMs, size: st.size };
    })
    .filter((f) => f.size > 0)
    .sort((a, b) => b.mtimeMs - a.mtimeMs);

  if (files.length === 0) {
    return { scanned: true, processed: false, reason: 'No CSV or XLSX files found in export folder' };
  }
  const latest = files[0];
  const fileKey = `${latest.full}::${Math.floor(latest.mtimeMs)}`;
  if (!force && profile.last_watched_export_key === fileKey) {
    return { scanned: true, processed: false, file: latest.name, reason: 'Already processed latest file' };
  }
  const buf = fs.readFileSync(latest.full);
  const parsed = await parseSpreadsheetInput({ file_base64: buf.toString('base64'), filename: latest.name });
  const { draft, plan } = validateAndGenerateDraftFromParsed(parsed, `Auto-Watch: ${latest.name}`);
  db.prepare('UPDATE business_profile SET last_watched_export_key = ?, updated_at = ? WHERE id = 1')
    .run(fileKey, nowIstIso());
  logActivity('SamarthFolderWatch', 'success', `Auto-generated Draft ${draft.draft_id} from ${latest.name} (${plan.low_stock_items_count} low-stock items, saved Rs.${plan.total_savings_inr})`);
  const autoDispatch = await maybeAutoDispatchDraft(openwa, draft, plan, `Auto-Watch: ${latest.name}`);
  return { scanned: true, processed: true, file: latest.name, draft, plan, auto_dispatch: autoDispatch };
}

module.exports = {
  round2,
  clampPct,
  normalizeMedKey,
  csvEscape,
  SAMARTH_HEADER_ALIASES,
  parseSpreadsheetInput,
  parseCsvRecords,
  parseSchemeSpec,
  computeOfferEffectiveCost,
  buildOptimizedPoPlan,
  recalculateDraftPlan,
  buildPharmarackCsv,
  buildDraftXlsxBuffer,
  formatCartReadySummary,
  savePoDraft,
  validateAndGenerateDraftFromParsed,
  validateAndGenerateDraftFromCsv,
  upsertOfferRecord,
  importOffersFromParsed,
  dispatchDraftToDistributors,
  maybeAutoDispatchDraft,
  scanSamarthExportFolder,
};
