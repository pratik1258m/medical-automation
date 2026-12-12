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

const MED_MODIFIERS = new Set([
  'h', 'am', 'ct', 'plus', 'forte', 'cold', 'junior', 'jr', 'kids', 'ped',
  'dsr', 'sr', 'xr', 'cr', 'er', 'xl', 'ls', 'cv', 'duo', 'trio', 'gp',
  'm', 'd', 'r', 'l', 'iv', 'im', 'dt', 'md', 'od', 'bd', 'ds', 'xt', 'af', 'lc', 'oz', 'lb', 'az',
]);

const MED_NON_SOLID_FORMS = new Set(['syrup', 'drops', 'injection', 'gel', 'inhaler', 'powder']);

function extractDosageForm(text) {
  const s = ` ${String(text || '').toLowerCase()} `;
  if (/\b(drops?|eye\s*drop|ear\s*drop|nasal\s*drop)\b/.test(s)) return 'drops';
  if (/\b(syp|syrup|susp|suspension|liquid|elixir)\b/.test(s)) return 'syrup';
  if (/\b(inj|injection|vial|ampoule|amp|infusion)\b/.test(s)) return 'injection';
  if (/\b(gel|oint|ointment|cream|lotion|paste)\b/.test(s)) return 'gel';
  if (/\b(inhaler|rotacap|respules?|nasal\s*spray|spray)\b/.test(s)) return 'inhaler';
  if (/\b(powder|sachet|granules)\b/.test(s)) return 'powder';
  if (/\b(tab|tabs|tablet|tablets)\b/.test(s)) return 'tablet';
  if (/\b(cap|caps|capsule|capsules)\b/.test(s)) return 'capsule';
  return '';
}

function extractPackCount(packText, nameText = '') {
  const combined = `${packText || ''} ${nameText || ''}`;
  const multMatch = combined.match(/\b\d+\s*[*x×]\s*(\d+)/i);
  if (multMatch) return Number(multMatch[1]);
  const sMatch = combined.match(/\b(\d+)\s*'?\s*s\b/i);
  if (sMatch) return Number(sMatch[1]);
  return 0;
}

function parseMedDescriptor(name, packSize = '') {
  const raw = String(name || '').toLowerCase();
  const form = extractDosageForm(raw) || extractDosageForm(packSize);
  const packCount = extractPackCount(packSize, raw);
  const cleaned = raw
    .replace(/\b\d+\s*[*x×]\s*\d+(?:\s*(?:tab|tabs|tablet|cap|caps|capsule|s))?\b/gi, ' ')
    .replace(/\b\d+\s*'\s*s\b/gi, ' ')
    .replace(/\b\d+\s*s(?=\b|\s|$)/gi, ' ')
    .replace(/(\d+(?:\.\d+)?)\s*(?:mg|mcg|gm|g|ml|iu|l)\b/gi, '$1 ')
    .replace(/[^a-z0-9.]+/g, ' ')
    .trim();

  const stopWords = new Set([
    'tab', 'tabs', 'tablet', 'tablets', 'cap', 'caps', 'capsule', 'capsules',
    'syp', 'syrup', 'susp', 'suspension', 'inj', 'injection', 'drop', 'drops',
    'gel', 'oint', 'ointment', 'cream', 'lotion', 'powder', 'sachet', 'strip',
    'pack', 'bottle', 'vial', 'amp', 'mg', 'mcg', 'gm', 'g', 'ml', 'iu', 'ip', 'bp', 'usp',
  ]);

  const rawTokens = cleaned.split(/\s+/).filter(Boolean);
  const strengths = [];
  const words = [];
  for (const tok of rawTokens) {
    if (stopWords.has(tok)) continue;
    if (/^\d+(?:\.\d+)?$/.test(tok)) {
      strengths.push(String(Number(tok)));
    } else if (/^[a-z]+$/.test(tok)) {
      words.push(tok);
    } else {
      const splitParts = tok.match(/[a-z]+|\d+(?:\.\d+)?/g) || [];
      for (const p of splitParts) {
        if (stopWords.has(p)) continue;
        if (/^\d+(?:\.\d+)?$/.test(p)) strengths.push(String(Number(p)));
        else words.push(p);
      }
    }
  }
  const uniqStrengths = Array.from(new Set(strengths)).sort();
  const uniqWords = Array.from(new Set(words));
  const modifiers = uniqWords.filter((w) => MED_MODIFIERS.has(w)).sort();
  const coreWords = uniqWords.filter((w) => !MED_MODIFIERS.has(w));
  return { form, packCount, strengths: uniqStrengths, words: uniqWords, coreWords, modifiers };
}

function scoreMedicineMatch(samarthRow, offer) {
  const rowCode = String(samarthRow.item_code || '').trim().toLowerCase();
  const offCode = String(offer.item_code || '').trim().toLowerCase();
  const offPrCode = String(offer.pharmarack_product_code || '').trim().toLowerCase();
  if (rowCode && (rowCode === offCode || rowCode === offPrCode)) return 1.0;

  const rowKey = normalizeMedKey(samarthRow.medicine_name);
  const offKey = normalizeMedKey(offer.medicine_name);
  if (!rowKey || !offKey) return 0;
  if (rowKey === offKey) return 0.98;

  const a = parseMedDescriptor(samarthRow.medicine_name, samarthRow.pack_size);
  const b = parseMedDescriptor(offer.medicine_name, offer.pack_size);
  if (a.words.length === 0 || b.words.length === 0) return 0;

  // Dosage form safety guard
  if (a.form && b.form && a.form !== b.form) return 0;
  if (!a.form && b.form && MED_NON_SOLID_FORMS.has(b.form)) return 0;

  // Symmetric combo-modifier guard (e.g. "Telma 40" must not match "Telma 40 H" or "Telma AM")
  if (a.modifiers.join('|') !== b.modifiers.join('|')) return 0;

  // Strength number guard (e.g. "Dolo 650" must not match "Dolo 500")
  if (a.strengths.length > 0) {
    if (a.strengths.join('|') !== b.strengths.join('|')) return 0;
  } else if (b.strengths.length > 0) {
    return 0;
  }

  // Core brand/drug word coverage
  const checkCores = a.coreWords.length > 0 ? a.coreWords : a.words;
  const targetWords = b.coreWords.length > 0 ? b.coreWords : b.words;
  let matchedCores = 0;
  for (const cw of checkCores) {
    const hit = targetWords.some((tw) => tw === cw || (cw.length >= 4 && tw.length >= 4 && (tw.startsWith(cw) || cw.startsWith(tw))));
    if (hit) matchedCores += 1;
  }
  if (matchedCores < checkCores.length) return 0;

  const extraWords = targetWords.filter((tw) => !checkCores.some((cw) => tw === cw || (cw.length >= 4 && tw.length >= 4 && (tw.startsWith(cw) || cw.startsWith(tw)))));
  let score = 0.85 - Math.min(0.25, extraWords.length * 0.12);
  if (a.packCount > 0 && b.packCount > 0) {
    score += (a.packCount === b.packCount ? 0.08 : -0.05);
  }
  if (a.form && b.form && a.form === b.form) score += 0.03;
  return score >= 0.72 ? round2(score) : 0;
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

function detectDelimiter(lines) {
  const candidates = [',', '\t', ';', '|'];
  const sample = (lines || []).slice(0, 15);
  let bestDelim = ',';
  let bestScore = -1;
  for (const delim of candidates) {
    let totalCols = 0;
    let multiColLines = 0;
    for (const line of sample) {
      const cols = parseCsvLine(line, delim);
      if (cols.length >= 2) {
        multiColLines += 1;
        totalCols += cols.length;
      }
    }
    const score = multiColLines * 100 + totalCols;
    if (multiColLines > 0 && score > bestScore) {
      bestScore = score;
      bestDelim = delim;
    }
  }
  return bestDelim;
}

function parseCsvLine(line, delimiter = ',') {
  const out = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') { cur += '"'; i += 1; }
      else inQuotes = !inQuotes;
    } else if (ch === delimiter && !inQuotes) {
      out.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  out.push(cur.trim());
  return out;
}

function decodeHtmlEntities(str) {
  return String(str || '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function parseHtmlTableMatrix(htmlText) {
  const matrix = [];
  const rowMatches = String(htmlText || '').match(/<tr\b[^>]*>[\s\S]*?<\/tr>/gi) || [];
  for (const tr of rowMatches) {
    const cellMatches = tr.match(/<t[hd]\b[^>]*>[\s\S]*?<\/t[hd]>/gi) || [];
    const cols = cellMatches.map((cell) => decodeHtmlEntities(cell));
    if (cols.some((c) => c !== '')) matrix.push(cols);
  }
  return matrix;
}

function findHeaderRowIndex(matrix, aliasMap = SAMARTH_HEADER_ALIASES) {
  if (!Array.isArray(matrix) || matrix.length <= 1) return 0;
  const knownCanon = new Set(Object.values(aliasMap));
  let bestIdx = 0;
  let bestScore = -1;
  const limit = Math.min(matrix.length, 15);
  for (let i = 0; i < limit; i++) {
    const row = Array.isArray(matrix[i]) ? matrix[i] : [];
    const matched = new Set();
    for (const cell of row) {
      const tok = normalizeHeaderToken(cell);
      if (!tok) continue;
      const canon = aliasMap[tok];
      if (canon && knownCanon.has(canon)) matched.add(canon);
    }
    const score = matched.size + (matched.has('medicine_name') ? 2 : 0) + (matched.has('current_stock') ? 1 : 0) + (matched.has('ptr_rate') ? 1 : 0);
    if (matched.size >= 2 && score > bestScore) {
      bestScore = score;
      bestIdx = i;
    }
  }
  return bestIdx;
}

function parseCsvRecords(csvText) {
  const lines = String(csvText || '').split(/\r?\n/).filter((l) => l.trim());
  if (lines.length === 0) return { headers: [], rows: [] };
  const delimiter = detectDelimiter(lines);
  const matrix = lines.map((l) => parseCsvLine(l, delimiter));
  const headerIdx = findHeaderRowIndex(matrix);
  const headers = matrix[headerIdx].map((h) => h.toLowerCase().trim());
  const rows = [];
  for (let i = headerIdx + 1; i < matrix.length; i++) {
    const cols = matrix[i];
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
  const isOle2BinaryXls = buf && buf.length >= 4 && buf[0] === 0xd0 && buf[1] === 0xcf && buf[2] === 0x11 && buf[3] === 0xe0;
  if (isOle2BinaryXls) {
    throw new GatewayError(
      'Legacy binary .xls format detected. Please export or save the file as .xlsx, .csv, or .tsv from Samarth/Excel.',
      400,
      'UNSUPPORTED_BINARY_XLS'
    );
  }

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

    const headerIdx = findHeaderRowIndex(rawMatrix);
    const rawHeaders = rawMatrix[headerIdx].map((h) => SAMARTH_HEADER_ALIASES[normalizeHeaderToken(h)] || normalizeHeaderToken(h));
    const rows = [];
    for (let i = headerIdx + 1; i < rawMatrix.length; i++) {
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
  if (/<table[\s>]/i.test(text) && /<tr[\s>]/i.test(text)) {
    const htmlMatrix = parseHtmlTableMatrix(text);
    if (htmlMatrix.length > 0) {
      const headerIdx = findHeaderRowIndex(htmlMatrix);
      const rawHeaders = htmlMatrix[headerIdx].map((h) => SAMARTH_HEADER_ALIASES[normalizeHeaderToken(h)] || normalizeHeaderToken(h));
      const rows = [];
      for (let i = headerIdx + 1; i < htmlMatrix.length; i++) {
        const cols = htmlMatrix[i];
        if (cols.every((c) => !c)) continue;
        const obj = {};
        rawHeaders.forEach((h, idx) => {
          if (h) obj[h] = cols[idx] !== undefined ? cols[idx] : '';
        });
        rows.push(obj);
      }
      return { headers: rawHeaders.filter(Boolean), rows, csvText: rowsToCsvText(rows) };
    }
  }
  const parsed = parseCsvRecords(text);
  const mappedRows = parsed.rows.map((r) => mapCanonicalRow(r));
  const mappedHeaders = Array.from(new Set(parsed.headers.map((h) => SAMARTH_HEADER_ALIASES[normalizeHeaderToken(h)] || normalizeHeaderToken(h))));
  return { headers: mappedHeaders, rows: mappedRows, csvText: mappedRows.length ? rowsToCsvText(mappedRows) : text };
}

function parseSingleSchemeTier(tierText) {
  const t = String(tierText || '').trim();
  if (!t || /^(none|no|na|nil|-)$/i.test(t)) return null;
  const minPlusPct = t.match(/^(\d+)\s*\+\s*(\d+(?:\.\d+)?)\s*%$/);
  if (minPlusPct) {
    const buy = Math.max(0, Number(minPlusPct[1]));
    const pct = clampPct(minPlusPct[2]);
    return buy > 0 || pct > 0 ? { scheme_buy: buy, scheme_free: 0, scheme_pct: pct, scheme_label: buy > 0 ? `${buy}+${pct}%` : `${pct}%` } : null;
  }
  const pctMatch = t.match(/(\d+(?:\.\d+)?)\s*%/);
  if (pctMatch) {
    const pct = clampPct(pctMatch[1]);
    return pct > 0 ? { scheme_buy: 0, scheme_free: 0, scheme_pct: pct, scheme_label: `${pct}%` } : null;
  }
  const plusMatch = t.match(/(\d+)\s*\+\s*(\d+)/);
  if (plusMatch) {
    const buy = Math.max(0, Number(plusMatch[1]));
    const free = Math.max(0, Number(plusMatch[2]));
    return buy > 0 && free > 0 ? { scheme_buy: buy, scheme_free: free, scheme_pct: 0, scheme_label: `${buy}+${free}` } : null;
  }
  return null;
}

function parseSchemeTiers(rawScheme, explicitBuy = 0, explicitFree = 0, explicitPct = 0) {
  const buy = Math.max(0, Math.floor(Number(explicitBuy) || 0));
  const free = Math.max(0, Math.floor(Number(explicitFree) || 0));
  const pct = clampPct(explicitPct);
  const text = String(rawScheme || '').trim();
  const parsedTiers = text
    ? text.split(/[,;/|]+/).map(parseSingleSchemeTier).filter(Boolean)
    : [];

  // Prefer parsed text tiers when present (so multi-tier "5+1,10+3" isn't shadowed by
  // cached single-tier columns or informational DiscountPercentScheme).
  if (parsedTiers.length > 0) {
    return parsedTiers.sort((a, b) => a.scheme_buy - b.scheme_buy);
  }
  if (buy > 0 && free > 0) {
    return [{ scheme_buy: buy, scheme_free: free, scheme_pct: 0, scheme_label: `${buy}+${free}` }];
  }
  if (buy > 0 && pct > 0) {
    return [{ scheme_buy: buy, scheme_free: 0, scheme_pct: pct, scheme_label: `${buy}+${pct}%` }];
  }
  if (pct > 0) {
    return [{ scheme_buy: 0, scheme_free: 0, scheme_pct: pct, scheme_label: `${pct}%` }];
  }
  return [];
}

function parseSchemeSpec(rawScheme, explicitBuy = 0, explicitFree = 0, explicitPct = 0) {
  const tiers = parseSchemeTiers(rawScheme, explicitBuy, explicitFree, explicitPct);
  if (tiers.length === 0) {
    return { scheme_buy: 0, scheme_free: 0, scheme_pct: 0, scheme_label: 'None', tiers: [] };
  }
  const primary = tiers[0];
  const fullLabel = tiers.length > 1 ? tiers.map((t) => t.scheme_label).join(',') : primary.scheme_label;
  return { ...primary, scheme_label: fullLabel, tiers };
}

function evalTierAtQty(tier, qty, netRateBeforeScheme) {
  let freeUnits = 0;
  let effectiveUnitCost = netRateBeforeScheme;
  let billedLineOverride = null;
  let applied = false;

  if (tier.scheme_buy > 0 && tier.scheme_free > 0 && qty >= tier.scheme_buy) {
    freeUnits = Math.floor(qty / tier.scheme_buy) * tier.scheme_free;
    effectiveUnitCost = (qty * netRateBeforeScheme) / (qty + freeUnits);
    applied = true;
  } else if (tier.scheme_pct > 0 && (tier.scheme_buy <= 0 || qty >= tier.scheme_buy)) {
    effectiveUnitCost = netRateBeforeScheme * (1 - tier.scheme_pct / 100);
    billedLineOverride = round2(qty * effectiveUnitCost);
    applied = true;
  }

  return { tier, freeUnits, effectiveUnitCost, billedLineOverride, applied };
}

function computeOfferEffectiveCost(offer, orderQty) {
  const qty = Math.max(1, Math.floor(Number(orderQty) || 1));
  const rawPtr = Math.max(0, Number(offer.ptr_rate) || 0);
  const hiddenPtr = Math.max(0, Number(offer.hidden_ptr) || 0);
  const netRateFallback = Math.max(0, Number(offer.net_rate) || 0);
  const basePtr = (hiddenPtr > 0 && (rawPtr === 0 || hiddenPtr < rawPtr))
    ? hiddenPtr
    : (rawPtr > 0 ? rawPtr : netRateFallback);
  const mrp = Math.max(0, Number(offer.mrp) || 0);
  const tdPct = clampPct(offer.td_pct);
  const cdPct = clampPct(offer.cd_pct);
  const scheme = parseSchemeSpec(offer.scheme, offer.scheme_buy, offer.scheme_free, offer.scheme_pct);
  const tiers = scheme.tiers || [];

  const afterTd = basePtr * (1 - tdPct / 100);
  const netRateBeforeScheme = afterTd * (1 - cdPct / 100);

  let best = { tier: scheme, freeUnits: 0, effectiveUnitCost: netRateBeforeScheme, billedLineOverride: null, applied: false };
  for (const t of tiers) {
    const candidate = evalTierAtQty(t, qty, netRateBeforeScheme);
    if (candidate.applied && (!best.applied || candidate.effectiveUnitCost < best.effectiveUnitCost)) {
      best = candidate;
    }
  }

  let schemeNudge = '';
  let nextUnlockQty = 0;
  let nextUnlockScheme = '';
  const higherTiers = tiers
    .filter((t) => t.scheme_buy > qty && (t.scheme_free > 0 || t.scheme_pct > 0))
    .sort((a, b) => a.scheme_buy - b.scheme_buy);
  for (const ht of higherTiers) {
    const gap = ht.scheme_buy - qty;
    if (gap <= Math.max(3, Math.ceil(ht.scheme_buy * 0.3))) {
      const atMin = evalTierAtQty(ht, ht.scheme_buy, netRateBeforeScheme);
      if (atMin.effectiveUnitCost < best.effectiveUnitCost) {
        const tag = ht.scheme_free > 0 ? 'free scheme' : 'discount';
        schemeNudge = `Order ${ht.scheme_buy} (+${gap}) to unlock ${ht.scheme_label} ${tag} (Rs.${round2(atMin.effectiveUnitCost)}/unit)`;
        nextUnlockQty = ht.scheme_buy;
        nextUnlockScheme = ht.scheme_label;
        break;
      }
    }
  }

  const activeTier = best.applied ? best.tier : scheme;
  const billedTotal = best.billedLineOverride !== null ? best.billedLineOverride : round2(qty * netRateBeforeScheme);
  const grossTotal = round2(qty * (rawPtr || basePtr));

  return {
    ptr_rate: round2(rawPtr || basePtr),
    hidden_ptr: round2(hiddenPtr),
    mrp: round2(mrp),
    td_pct: round2(tdPct),
    cd_pct: round2(cdPct),
    scheme_buy: activeTier.scheme_buy || 0,
    scheme_free: activeTier.scheme_free || 0,
    scheme_pct: round2(activeTier.scheme_pct || 0),
    scheme: best.applied ? activeTier.scheme_label : scheme.scheme_label,
    raw_scheme: String(offer.scheme || scheme.scheme_label || ''),
    scheme_applied: best.applied,
    scheme_nudge: schemeNudge,
    next_unlock_qty: nextUnlockQty,
    next_unlock_scheme: nextUnlockScheme,
    free_units: best.freeUnits,
    total_received_units: qty + best.freeUnits,
    net_rate_before_scheme: round2(netRateBeforeScheme),
    effective_unit_cost: round2(best.effectiveUnitCost),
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
        min_order_inr: matched ? round2(matched.min_order_inr || 0) : 0,
        below_min_order: false,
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
    g.below_min_order = g.min_order_inr > 0 && g.estimated_total_inr < g.min_order_inr;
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
    const normalizedOff = off.scheme ? off : (off.scheme_text ? { ...off, scheme: off.scheme_text } : off);
    const codeKey = String(normalizedOff.item_code || '').trim().toLowerCase();
    const prCodeKey = String(normalizedOff.pharmarack_product_code || '').trim().toLowerCase();
    const medKey = normalizeMedKey(normalizedOff.medicine_name);
    if (codeKey) {
      if (!offersByCode.has(codeKey)) offersByCode.set(codeKey, []);
      offersByCode.get(codeKey).push(normalizedOff);
    }
    if (prCodeKey && prCodeKey !== codeKey) {
      if (!offersByCode.has(prCodeKey)) offersByCode.set(prCodeKey, []);
      offersByCode.get(prCodeKey).push(normalizedOff);
    }
    if (medKey) {
      if (!offersByMed.has(medKey)) offersByMed.set(medKey, []);
      offersByMed.get(medKey).push(normalizedOff);
    }
  }
  const activeOfferList = (offers || [])
    .filter((off) => !inactiveNames.has(String(off.distributor_name || '').trim().toLowerCase()))
    .map((off) => (off.scheme ? off : (off.scheme_text ? { ...off, scheme: off.scheme_text } : off)));

  const mappingByMedKey = new Map();
  for (const m of (opts.medicineMappings || [])) {
    const sk = normalizeMedKey(m.samarth_key || m.samarth_name);
    if (sk) mappingByMedKey.set(sk, m);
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

    const addCandidate = (off, matchScore = 1.0) => {
      const distName = String(off.distributor_name || '').trim();
      if (!distName || inactiveNames.has(distName.toLowerCase())) return;
      const key = distName.toLowerCase();
      const prev = candidateMap.get(key);
      if (!prev || matchScore > prev._matchScore) {
        candidateMap.set(key, { ...off, _matchScore: matchScore });
      }
    };

    if (codeKey && offersByCode.has(codeKey)) offersByCode.get(codeKey).forEach((o) => addCandidate(o, 1.0));
    if (medKey && offersByMed.has(medKey)) offersByMed.get(medKey).forEach((o) => addCandidate(o, 0.98));

    const manualMapping = medKey ? mappingByMedKey.get(medKey) : null;
    if (manualMapping) {
      const mCode = String(manualMapping.pharmarack_product_code || '').trim().toLowerCase();
      const mMed = normalizeMedKey(manualMapping.pharmarack_product_name);
      if (mCode && offersByCode.has(mCode)) offersByCode.get(mCode).forEach((o) => addCandidate(o, 0.99));
      if (mMed && offersByMed.has(mMed)) offersByMed.get(mMed).forEach((o) => addCandidate(o, 0.97));
    }

    if (activeOfferList.length > 0) {
      for (const off of activeOfferList) {
        const key = String(off.distributor_name || '').trim().toLowerCase();
        const existing = candidateMap.get(key);
        if (existing && existing._matchScore >= 0.98) continue;
        const sc = scoreMedicineMatch(row, off);
        if (sc > 0) addCandidate(off, sc);
      }
    }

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
        medicine_name: String(cand.medicine_name || ''),
        pack_size: String(cand.pack_size || ''),
        net_rate: Number(cand.net_rate || 0),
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
    if (opts.autoUnlockSchemes && topCand && topCand.next_unlock_qty > orderQty) {
      const targetUnlockQty = topCand.next_unlock_qty;
      const gap = targetUnlockQty - orderQty;
      const canSupply = topCand.available_qty < 0 || topCand.available_qty >= targetUnlockQty;
      if (canSupply && gap <= Math.max(3, Math.ceil(targetUnlockQty * 0.3))) {
        const bumped = computeOfferEffectiveCost({ ...topCand, scheme: topCand.raw_scheme || topCand.scheme }, targetUnlockQty);
        if (bumped.effective_unit_cost < topCand.effective_unit_cost) {
          unlockedSchemeNote = `Auto-bumped ${orderQty}->${targetUnlockQty} to unlock ${topCand.next_unlock_scheme || bumped.scheme}`;
          orderQty = targetUnlockQty;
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
      const allocCalc = computeOfferEffectiveCost({ ...cand, scheme: cand.raw_scheme || cand.scheme }, allocQty);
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

      const rowPackCount = extractPackCount(packSize, medicineName);
      const candPackCount = extractPackCount(cand.pack_size, cand.medicine_name);
      let packWarning = '';
      if (rowPackCount > 0 && candPackCount > 0 && rowPackCount !== candPackCount && cand.distributor_name !== 'Unassigned Distributor') {
        packWarning = `Pack mismatch: Samarth ${packSize || rowPackCount} vs ${cand.distributor_name} ${cand.pack_size || candPackCount}`;
        warnings.push(`${medicineName}: ${packWarning}`);
      }

      lineItems.push({
        line_id: `LINE-${crypto.randomBytes(3).toString('hex').toUpperCase()}`,
        item_code: itemCode,
        medicine_name: medicineName,
        pack_size: packSize,
        offer_pack_size: cand.pack_size || '',
        pack_warning: packWarning,
        net_rate: Number(cand.net_rate || 0),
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
        raw_scheme: allocCalc.raw_scheme || allocCalc.scheme,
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

  const plan = groupPlanByDistributor(lineItems, lookup, {
    generated_at_ist: nowIstIso(),
    total_items_scanned: (inventoryRows || []).length,
    low_stock_items_count: lineItems.length,
    skipped_above_threshold_count: skippedAboveThreshold,
    warnings,
  });
  for (const d of plan.distributors) {
    if (d.below_min_order) {
      plan.warnings.push(`${d.distributor_name}: Order Rs.${d.estimated_total_inr} is below minimum order value Rs.${d.min_order_inr}.`);
    }
  }
  return plan;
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
      ...computeOfferEffectiveCost({ ...q, scheme: q.raw_scheme || q.scheme }, nextQty),
    }));

    const picked = recalculatedQuotes.find((q) => q.distributor_name.toLowerCase() === requestedDist.toLowerCase()) || {
      distributor_id: item.selected_distributor_id,
      distributor_name: requestedDist,
      ...computeOfferEffectiveCost({ ...item, scheme: item.raw_scheme || item.scheme }, nextQty),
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

function formatCartReadySummary(plan, {
  addedCount,
  skippedCount = 0,
  storeName = 'Samarth Pharmacy',
  addedItems = null,
  skippedItems = null,
  failedItems = null,
} = {}) {
  const formatInr = (val) => Number(val || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const mappedDists = (plan.distributors || []).filter((d) => d.distributor_name !== 'Unassigned Distributor' && d.distributor_id !== 'UNMAPPED');

  let displayDists = mappedDists;
  let totalBill = Number(plan.net_total_inr || 0);
  let totalSavings = Number(plan.total_savings_inr || 0);

  if (Array.isArray(addedItems)) {
    const addedLineIds = new Set(addedItems.map((x) => x && x.line_id).filter(Boolean));
    const addedKeys = new Set(addedItems.map((x) => `${String(x?.distributor || '').toLowerCase()}|${String(x?.medicine_name || '').toLowerCase()}`));
    displayDists = [];
    totalBill = 0;
    totalSavings = 0;
    for (const d of mappedDists) {
      const matchedItems = (d.items || []).filter((it) => (
        (it.line_id && addedLineIds.has(it.line_id))
        || addedKeys.has(`${String(d.distributor_name || '').toLowerCase()}|${String(it.medicine_name || '').toLowerCase()}`)
      ));
      if (matchedItems.length === 0) continue;
      const distBill = round2(matchedItems.reduce((sum, it) => sum + Number(it.estimated_line_cost || 0), 0));
      const distSav = round2(matchedItems.reduce((sum, it) => sum + Number(it.savings_inr || 0), 0));
      totalBill = round2(totalBill + distBill);
      totalSavings = round2(totalSavings + distSav);
      displayDists.push({ ...d, estimated_total_inr: distBill, total_savings_inr: distSav, items: matchedItems });
    }
  }

  const distBlocks = [];
  displayDists.forEach((d, i) => {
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

  const failedList = Array.isArray(failedItems) ? failedItems : [];
  const skippedList = Array.isArray(skippedItems) ? skippedItems : [];
  const notes = [];
  if (skippedList.length > 0) {
    notes.push(`*Skipped (${skippedList.length}):* ${skippedList.slice(0, 5).map((s) => `${s.medicine_name} (${s.reason})`).join('; ')}${skippedList.length > 5 ? ` +${skippedList.length - 5} more` : ''}`);
  }
  if (failedList.length > 0) {
    notes.push(`*Failed (${failedList.length}):* ${failedList.slice(0, 5).map((f) => `${f.medicine_name} (${f.error})`).join('; ')}${failedList.length > 5 ? ` +${failedList.length - 5} more` : ''}`);
  }

  return [
    `*Pharmarack Cart Ready — ${storeName}*`,
    `Added *${addedCount} item(s)*${skippedCount ? ` (${skippedCount} skipped)` : ''}${failedList.length ? ` (${failedList.length} failed)` : ''} from your lowest-cost mapped distributors:`,
    '',
    ...(distBlocks.length ? distBlocks : ['No mapped distributor items added.']),
    ...(notes.length ? ['', ...notes] : []),
    '',
    `*Total Approx. Bill:* ₹${formatInr(totalBill)}`,
    totalSavings > 0 ? `*Total Savings:* ₹${formatInr(totalSavings)}` : null,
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
  const medicineMappings = db.prepare('SELECT * FROM medicine_mappings').all();
  const profile = getProfile(true) || {};
  const plan = buildOptimizedPoPlan(rows, distributors, offers, {
    autoUnlockSchemes: Boolean(profile.auto_unlock_schemes),
    onlyMappedDistributors: profile.only_mapped_distributors !== false,
    inactiveDistributors,
    medicineMappings,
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
      mrp, ptr_rate, td_pct, cd_pct, scheme_buy, scheme_free, scheme_pct, scheme_text, in_stock, available_qty,
      is_mapped, pharmarack_store_id, pharmarack_product_code, gst_pct, hidden_ptr, priority_id, net_rate,
      notes, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
      scheme_text = excluded.scheme_text,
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
    scheme.scheme_label === 'None' ? '' : scheme.scheme_label,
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
    .filter((f) => /\.(csv|xlsx|xlsm|xls|tsv|txt)$/i.test(f))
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
