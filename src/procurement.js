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
const pharmarack = require('./pharmarack');

function round2(n) {
  // Goes through toNum so formatted spreadsheet values ("₹34.50", "1,200")
  // resolve instead of collapsing to 0 or Infinity.
  const num = toNum(n, 0);
  if (!Number.isFinite(num)) return 0;
  return Math.round(num * 100) / 100;
}

/**
 * Read a number out of spreadsheet data.
 *
 * Exports routinely contain "1,000", "₹224", "10%" or a blank cell. A bare
 * Number() turns all of those into NaN, which then either silently dropped the
 * row from the PO or priced it at Rs.0 and let it win as "lowest cost".
 * Returns `fallback` (null by default) when the value is not readable.
 */
function toNum(v, fallback = null) {
  if (v === null || v === undefined) return fallback;
  if (typeof v === 'number') return Number.isFinite(v) ? v : fallback;
  const s = String(v).replace(/[₹,\s_]/g, '').replace(/%$/, '').trim();
  if (!s || s === '-' || s.toLowerCase() === 'na' || s.toLowerCase() === 'n/a') return fallback;
  const n = Number(s);
  return Number.isFinite(n) ? n : fallback;
}

function clampPct(v, max = 95) {
  const num = toNum(v, 0);
  return Math.min(max, Math.max(0, num));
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
  'synchrobreathe',
]);

const MED_NON_SOLID_FORMS = new Set(['syrup', 'drops', 'injection', 'gel', 'inhaler', 'powder', 'respules']);

function extractDosageForm(text) {
  const s = ` ${String(text || '').toLowerCase().replace(/\./g, ' ')} `;
  if (/\brespules?\b/.test(s)) return 'respules';
  if (/\b(rotacap|rotacaps|ciphaler)\b/.test(s)) return 'rotacap';
  if (/\b(drops?|eye\s*drop|ear\s*drop|nasal\s*drop)\b/.test(s)) return 'drops';
  if (/\b(syp|syrup|sy|susp|suspension|liquid|elixir|solution|soln)\b/.test(s)) return 'syrup';
  if (/\b(inj|injection|vial|ampoule|amp|infusion)\b/.test(s)) return 'injection';
  if (/\b(gel|oint|ointment|cream|lotion|paste)\b/.test(s)) return 'gel';
  if (/\b(inhaler|inh|synch(?:robreat(?:he?)?)?|synchobreath|nasal\s*spray|spray|\d+\s*mdi?)\b/.test(s)) return 'inhaler';
  if (/\b(powder|sachet|granules)\b/.test(s)) return 'powder';
  if (/\b(tab|tabs|tablet|tablets|\d+\s*(?:tab|tabs|tablet|tablets|t))\b/.test(s)) return 'tablet';
  if (/\b(cap|caps|capsule|capsules|\d+\s*(?:cap|caps|capsule|capsules|c))\b/.test(s)) return 'capsule';
  return '';
}

function extractPackCount(packText, nameText = '') {
  const packOnly = String(packText || '');
  const boxVolPack = packOnly.match(/\b(\d+)\s*[*x×]\s*(\d+(?:\.\d+)?)\s*(?:ml|gm)\b/i);
  if (boxVolPack) return Number(boxVolPack[1]) * Number(boxVolPack[2]);
  const multPack = packOnly.match(/\b\d+\s*[*x×]\s*(\d+)/i);
  if (multPack) return Number(multPack[1]);
  // Pharmarack's master ProductName ("MOKTEL TAB 15", "TONACT-EZ ... TABLET 15")
  // reflects the true strip size even when a distributor's Packing column has a typo ("10TAB").
  const nameExplicitCount = String(nameText || '').match(/\b(?:tab|tabs|tablet|tablets|cap|caps|capsule|capsules)\s+(\d+)\b/i);
  const packVol = packOnly.match(/\b(\d+(?:\.\d+)?)\s*(?:ml|gm|mdi?)\b/i);
  if (nameExplicitCount && !packVol) return Number(nameExplicitCount[1]);
  const packBeforeForm = packOnly.match(/\b(\d+)\s*(?:tab|tabs|tablet|tablets|cap|caps|capsule|capsules|t|c)\b/i);
  if (packBeforeForm) return Number(packBeforeForm[1]);
  const packS = packOnly.match(/\b(\d+)\s*'?\s*s\b/i);
  if (packS) return Number(packS[1]);
  if (packVol) return Number(packVol[1]);

  const combined = `${packOnly} ${nameText || ''}`;
  const boxVolComb = combined.match(/\b(\d+)\s*[*x×]\s*(\d+(?:\.\d+)?)\s*(?:ml|gm)\b/i);
  if (boxVolComb) return Number(boxVolComb[1]) * Number(boxVolComb[2]);
  const multMatch = combined.match(/\b\d+\s*[*x×]\s*(\d+)/i);
  if (multMatch) return Number(multMatch[1]);
  const formBeforeMatch = combined.match(/\b(?:tab|tabs|tablet|tablets|cap|caps|capsule|capsules)\s+(\d+)\b/i);
  if (formBeforeMatch) return Number(formBeforeMatch[1]);
  const parenPackMatch = combined.match(/\(\s*(\d+)\s*\)\s*(?:tab|tabs|tablet|tablets|cap|caps|capsule|capsules|s|pcs|mdi?)\b/i);
  if (parenPackMatch) return Number(parenPackMatch[1]);
  const sMatch = combined.match(/\b(\d+)\s*'?\s*s\b/i);
  if (sMatch) return Number(sMatch[1]);
  const volMatch = combined.match(/\b(\d+(?:\.\d+)?)\s*(?:ml|gm|mdi?)\b/i);
  if (volMatch) return Number(volMatch[1]);
  return 0;
}

/** Dose units that must match exactly when both sides carry one. */
const STRENGTH_UNITS = new Set(['mg', 'mcg', 'ug', 'g', 'gm', 'ml', 'iu', 'meq', 'l']);

function parseMedDescriptor(name, packSize = '') {
  const raw = String(name || '').toLowerCase().replace(/(\d)\.(\d)/g, '$1DOT$2').replace(/\./g, ' ').replace(/(\d)DOT(\d)/g, '$1.$2');
  const form = extractDosageForm(raw) || extractDosageForm(packSize);
  const packCount = extractPackCount(packSize, raw);
  const volumeTokens = Array.from(
    `${raw} ${String(packSize || '').toLowerCase()}`.matchAll(/\b(\d+(?:\.\d+)?)\s*(ml|gm|l)\b/gi),
    (m) => `${Number(m[1])}${String(m[2]).toLowerCase()}`
  );
  const volumes = Array.from(new Set(volumeTokens)).sort();
  const cleaned = raw
    .replace(/\b(?:synch(?:robreat(?:he?)?)?|synchobreath)\b/gi, 'synchrobreathe')
    .replace(/\(\s*\d+\s*\)\s*(?=(?:tab|tabs|tablet|tablets|cap|caps|capsule|capsules|s|pcs|mdi?)\b)/gi, ' ')
    .replace(/\b\d+\s*[*x×]\s*\d+(?:\s*(?:tab|tabs|tablet|tablets|cap|caps|capsule|capsules|s))?\b/gi, ' ')
    .replace(/\b(?:tab|tabs|tablet|tablets|cap|caps|capsule|capsules)\s+\d+(?:\s*'\s*s|s)?(?=\b|\s|$)/gi, ' ')
    .replace(/\b\d+(?:\.\d+)?\s*(?:ml|gm|mdi?)\b/gi, ' ')
    .replace(/\b(\d+(?:\.\d+)?)\s*k(?=\s*(?:iu)?\b)/gi, (_, n) => String(Number(n) * 1000))
    .replace(/\b\d+\s*'\s*s\b/gi, ' ')
    .replace(/\b\d+\s*s(?=\b|\s|$)/gi, ' ')
    .replace(/[^a-z0-9.]+/g, ' ')
    .trim();

  const stopWords = new Set([
    'tab', 'tabs', 'tablet', 'tablets', 'cap', 'caps', 'capsule', 'capsules',
    'syp', 'syrup', 'sy', 'susp', 'suspension', 'solution', 'soln', 'inj', 'injection', 'drop', 'drops',
    'inhaler', 'inh', 'respule', 'respules', 'rotacap', 'rotacaps',
    'gel', 'cleansing', 'oint', 'ointment', 'cream', 'lotion', 'powder', 'sachet', 'strip',
    'pack', 'bottle', 'vial', 'amp', 'ip', 'bp', 'usp',
    'mg', 'mcg', 'ug', 'microgram', 'gm', 'g', 'ml', 'iu', 'meq', 'l',
  ]);

  // Dose units are captured straight from the raw name: "500mcg" and "500mg"
  // produce the same numeric strength, so the unit has to be tracked separately
  // or the two would look identical to the matcher.
  const units = [];
  for (const m of raw.matchAll(/(\d+(?:\.\d+)?)\s*(mcg|ug|microgram|mg|gm|g|ml|iu|meq|l)\b/gi)) {
    const u = String(m[2]).toLowerCase();
    if (STRENGTH_UNITS.has(u)) units.push(u === 'microgram' ? 'mcg' : u);
  }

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
  const uniqStrengths = Array.from(new Set(strengths)).sort(compareNumeric);
  const uniqUnits = Array.from(new Set(units)).sort();
  const uniqWords = Array.from(new Set(words));
  const modifiers = uniqWords.filter((w) => MED_MODIFIERS.has(w)).sort();
  const coreWords = uniqWords.filter((w) => !MED_MODIFIERS.has(w));
  return { form, packCount, strengths: uniqStrengths, units: uniqUnits, volumes, words: uniqWords, coreWords, modifiers };
}

/** Sort strengths numerically — lexicographic order put "10" before "5". */
function compareNumeric(a, b) {
  const na = Number(a);
  const nb = Number(b);
  if (Number.isFinite(na) && Number.isFinite(nb)) return na - nb;
  return String(a).localeCompare(String(b));
}

/**
 * Prefix relation between two brand tokens.
 * Requires near-identity (>= 90% length overlap). The original 4-character rule
 * let "Azithral" match "Azithralcin" and any other short prefix match outright,
 * which is exactly how a neighbouring brand gets bought by mistake.
 */
function wordsRelated(a, b) {
  if (a === b) return true;
  if (a.length < 5 || b.length < 5) return false;
  const shorter = Math.min(a.length, b.length);
  const longer = Math.max(a.length, b.length);
  if (shorter / longer < 0.9) return false;
  return a.startsWith(b) || b.startsWith(a);
}

/**
 * Score a Samarth row against a distributor offer.
 *
 * Safety rule: this decides which drug gets purchased, so a false negative
 * (item left unassigned, fixed later with a manual SKU mapping) is always
 * preferred over a false positive (buying the wrong salt or strength).
 */
function scoreMedicineMatch(samarthRow, offer) {
  const rowCode = String(samarthRow.item_code || '').trim().toLowerCase();
  const offCode = String(offer.item_code || '').trim().toLowerCase();
  const offPrCode = String(offer.pharmarack_product_code || '').trim().toLowerCase();

  const a = parseMedDescriptor(samarthRow.medicine_name, samarthRow.pack_size);
  const b = parseMedDescriptor(offer.medicine_name, offer.pack_size);

  const codesMatch = Boolean(rowCode) && (rowCode === offCode || rowCode === offPrCode);
  if (codesMatch) {
    // A shared item code is a strong signal, but codes collide across catalogues
    // (both sides using "SM-101" for different products). Only trust it outright
    // when the descriptors do not contradict each other.
    if (descriptorsCompatible(a, b)) return 1.0;
    return 0;
  }

  const rowKey = normalizeMedKey(samarthRow.medicine_name);
  const offKey = normalizeMedKey(offer.medicine_name);
  if (!rowKey || !offKey) return 0;
  if (rowKey === offKey && descriptorsCompatible(a, b)) return 0.98;

  if (a.words.length === 0 || b.words.length === 0) return 0;
  if (!descriptorsCompatible(a, b)) return 0;

  // Core brand/drug word coverage
  const checkCores = a.coreWords.length > 0 ? a.coreWords : a.words;
  const targetWords = b.coreWords.length > 0 ? b.coreWords : b.words;
  for (const cw of checkCores) {
    if (!targetWords.some((tw) => wordsRelated(cw, tw))) return 0;
  }

  // THE critical guard: the offer must not name a core word Samarth does not.
  // "Ecosprin 75" must never buy "Ecosprin-A 75" (aspirin + clopidogrel),
  // "Dolo 650" must never buy "Dolo PM 650" (paracetamol + doxylamine), and
  // "Monocef 500" must never buy "Monocef-O 500" (cefixime + ofloxacin).
  const extraWords = targetWords.filter((tw) => !checkCores.some((cw) => wordsRelated(cw, tw)));
  if (extraWords.length > 0) return 0;

  let score = 0.85;
  if (a.packCount > 0 && b.packCount > 0) {
    score += (a.packCount === b.packCount ? 0.08 : -0.05);
  }
  if (a.form && b.form && a.form === b.form) score += 0.03;
  return score >= 0.72 ? round2(score) : 0;
}

function isOralSolidForm(form) {
  return form === 'tablet' || form === 'capsule';
}

function strengthsSubset(subDesc, superDesc) {
  const reqS = subDesc?.strengths || [];
  const candS = superDesc?.strengths || [];
  if (reqS.length === 0) return true;
  if (candS.length < reqS.length) return false;
  const hasMcgOnlyOneSide = ((subDesc.units || []).includes('mcg') || (subDesc.units || []).includes('ug'))
    !== ((superDesc.units || []).includes('mcg') || (superDesc.units || []).includes('ug'));
  return reqS.every((sa) => {
    const na = Number(sa);
    return candS.some((sb) => {
      const nb = Number(sb);
      if (na === nb) return true;
      return hasMcgOnlyOneSide && (Math.abs(na * 1000 - nb) < 0.01 || Math.abs(nb * 1000 - na) < 0.01);
    });
  });
}

function sameBrandTokens(descA, descB) {
  const wordsA = descA.coreWords.length > 0 ? descA.coreWords : descA.words;
  const wordsB = descB.coreWords.length > 0 ? descB.coreWords : descB.words;
  if (wordsA.length === 0 || wordsB.length === 0) return false;
  return wordsA.every((wa) => wordsB.some((wb) => wordsRelated(wa, wb)))
    && wordsB.every((wb) => wordsA.some((wa) => wordsRelated(wa, wb)));
}

/** True when two parsed descriptors cannot be describing different products. */
function descriptorsCompatible(a, b) {
  // Dosage form safety guard
  if (a.form && b.form && a.form !== b.form) return false;
  if (!a.form && b.form && MED_NON_SOLID_FORMS.has(b.form)) return false;

  // Symmetric combo-modifier guard (e.g. "Telma 40" must not match "Telma 40 H")
  if (a.modifiers.join('|') !== b.modifiers.join('|')) return false;

  // Volume guard: "SYRUP ABC 100ML" must never match "SYRUP ABC 200ML" (or 20GM vs 50GM).
  const aVols = (a.volumes || []).slice().sort().join('|');
  const bVols = (b.volumes || []).slice().sort().join('|');
  if (aVols && bVols && aVols !== bVols) return false;

  // Unit guard: "500mcg" must never match "500mg" even though the number is equal.
  // Only a demonstrated conflict rejects — a missing unit on one side is treated as
  // unknown rather than as a mismatch, or common names like "Telma 40" would stop
  // matching "TELMA 40 TAB".
  const aUnits = (a.units || []).slice().sort().join('|');
  const bUnits = (b.units || []).slice().sort().join('|');
  if (aUnits && bUnits && aUnits !== bUnits) return false;

  // Strength guard (handles mg <-> mcg metric equivalence when one side writes mcg).
  if (a.strengths.length !== b.strengths.length) return false;
  const hasMcgOnlyOneSide = ((a.units || []).includes('mcg') || (a.units || []).includes('ug'))
    !== ((b.units || []).includes('mcg') || (b.units || []).includes('ug'));
  for (let i = 0; i < a.strengths.length; i++) {
    const na = Number(a.strengths[i]);
    const nb = Number(b.strengths[i]);
    if (na === nb) continue;
    if (hasMcgOnlyOneSide && (Math.abs(na * 1000 - nb) < 0.01 || Math.abs(nb * 1000 - na) < 0.01)) continue;
    return false;
  }
  return true;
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
  item_code: 'item_code', code: 'item_code', sku: 'item_code', prod_code: 'item_code', product_code: 'item_code', customeritemcode: 'item_code', customer_item_code: 'item_code',
  medicine_name: 'medicine_name', item_name: 'medicine_name', itemname: 'medicine_name', product_name: 'medicine_name', medicine: 'medicine_name', product: 'medicine_name', description: 'medicine_name', item: 'medicine_name',
  pack_size: 'pack_size', pack: 'pack_size', packing: 'pack_size', unit_pack: 'pack_size', packname: 'pack_size',
  order_qty: 'order_qty', ordqnty: 'order_qty', ordqty: 'order_qty', ord_qty: 'order_qty', order_quantity: 'order_qty', qty: 'order_qty',
  custname: 'customer_name', customer_name: 'customer_name', ordno: 'order_no', orddt: 'order_date',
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

function parseCsvRecords(csvText, aliasMap = SAMARTH_HEADER_ALIASES) {
  const lines = String(csvText || '').split(/\r?\n/).filter((l) => l.trim());
  if (lines.length === 0) return { headers: [], rows: [] };
  const delimiter = detectDelimiter(lines);
  const matrix = lines.map((l) => parseCsvLine(l, delimiter));
  const headerIdx = findHeaderRowIndex(matrix, aliasMap);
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

/**
 * Decode a text buffer from whatever encoding the export used.
 * Excel on Windows frequently writes CP1252 or UTF-16; decoding those as UTF-8
 * produced mojibake medicine names (and UTF-16 produced binary garbage that
 * failed header detection with a misleading "missing column" error).
 */
function decodeTextBuffer(buf) {
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return buf.toString('utf16le');
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    if (buf.length % 2 === 0) {
      const swapped = Buffer.from(buf);
      swapped.swap16();
      return swapped.toString('utf16le');
    }
    return buf.toString('utf8');
  }
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return buf.toString('utf8', 3);
  }
  const utf8 = buf.toString('utf8');
  if (utf8.includes('\uFFFD')) return buf.toString('latin1');
  return utf8;
}

async function parseSpreadsheetInput({ csv_text = '', file_base64 = '', filename = '', aliasMap = SAMARTH_HEADER_ALIASES, includeRaw = false } = {}) {
  const isXlsxName = /\.(xlsx|xlsm)$/i.test(String(filename || ''));
  let buf = null;
  if (file_base64) {
    // `[^,]*` not `[^;]+`: data URIs may carry parameters such as
    // `data:text/csv;charset=utf-8;base64,...`, and the old pattern stopped at the
    // first semicolon, leaving `;base64,` in place so the whole string got
    // base64-decoded as garbage.
    const cleanB64 = String(file_base64).replace(/^data:[^,]*;base64,/i, '');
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
    // Prefer a sheet that actually looks like an inventory export. The first
    // sheet with any data is often a cover/notes page, which used to be mistaken
    // for the data sheet and produced nonsense rows.
    const nonEmpty = wb.worksheets.filter((ws) => ws && ws.rowCount > 0);
    if (nonEmpty.length === 0) return { headers: [], rows: [], csvText: '' };

    const readMatrix = (sheet) => {
      const m = [];
      sheet.eachRow({ includeEmpty: false }, (row) => {
        const vals = [];
        for (let c = 1; c <= row.cellCount; c++) {
          vals.push(cellValueToString(row.getCell(c).value));
        }
        if (vals.some((v) => v !== '')) m.push(vals);
      });
      return m;
    };

    const candidates = nonEmpty.map((sheet) => {
      const matrix = readMatrix(sheet);
      const headerIdx = matrix.length > 0 ? findHeaderRowIndex(matrix, aliasMap) : 0;
      const rawColHeaders = matrix.length > 0 ? matrix[headerIdx].map((h) => String(h || '').trim()) : [];
      const headerTokens = matrix.length > 0
        ? matrix[headerIdx].map((h) => aliasMap[normalizeHeaderToken(h)] || normalizeHeaderToken(h))
        : [];
      const score = aliasMap === SAMARTH_HEADER_ALIASES
        ? ['medicine_name', 'current_stock', 'min_reorder_level'].reduce((n, req) => n + (headerTokens.includes(req) ? 1 : 0), 0)
        : headerTokens.filter((t) => Boolean(aliasMap[t] || Object.values(aliasMap).includes(t))).length;
      return { sheet, matrix, headerIdx, rawColHeaders, headerTokens, score };
    });
    candidates.sort((a, b) => b.score - a.score);
    const chosen = candidates[0];
    const { matrix: rawMatrix, headerIdx, rawColHeaders, headerTokens: rawHeaders } = chosen;
    if (rawMatrix.length === 0) return { headers: [], rows: [], csvText: '' };

    const rows = [];
    const rawRows = [];
    for (let i = headerIdx + 1; i < rawMatrix.length; i++) {
      const cols = rawMatrix[i];
      if (cols.every((c) => !c)) continue;
      const obj = {};
      const rawObj = {};
      rawHeaders.forEach((h, idx) => {
        // First non-empty value wins, matching the CSV path — otherwise the same
        // file produced different data depending on whether it was .csv or .xlsx.
        if (h && (obj[h] === undefined || obj[h] === '')) obj[h] = cols[idx] !== undefined ? cols[idx] : '';
      });
      rawColHeaders.forEach((h, idx) => {
        const key = String(h || '').trim().toLowerCase();
        if (key && (rawObj[key] === undefined || rawObj[key] === '')) rawObj[key] = cols[idx] !== undefined ? cols[idx] : '';
      });
      rows.push(obj);
      if (includeRaw) rawRows.push(rawObj);
    }
    const out = { headers: rawHeaders.filter(Boolean), rows, csvText: rowsToCsvText(rows) };
    if (includeRaw) {
      out.rawHeaders = rawColHeaders.map((h) => String(h || '').trim().toLowerCase()).filter(Boolean);
      out.rawRows = rawRows;
    }
    return out;
  }

  const text = buf ? decodeTextBuffer(buf) : String(csv_text || '');
  if (/<table[\s>]/i.test(text) && /<tr[\s>]/i.test(text)) {
    const htmlMatrix = parseHtmlTableMatrix(text);
    if (htmlMatrix.length > 0) {
      const headerIdx = findHeaderRowIndex(htmlMatrix, aliasMap);
      const rawColHeaders = htmlMatrix[headerIdx].map((h) => String(h || '').trim());
      const rawHeaders = htmlMatrix[headerIdx].map((h) => aliasMap[normalizeHeaderToken(h)] || normalizeHeaderToken(h));
      const rows = [];
      const rawRows = [];
      for (let i = headerIdx + 1; i < htmlMatrix.length; i++) {
        const cols = htmlMatrix[i];
        if (cols.every((c) => !c)) continue;
        const obj = {};
        const rawObj = {};
        rawHeaders.forEach((h, idx) => {
          if (h && (obj[h] === undefined || obj[h] === '')) obj[h] = cols[idx] !== undefined ? cols[idx] : '';
        });
        rawColHeaders.forEach((h, idx) => {
          const key = String(h || '').trim().toLowerCase();
          if (key && (rawObj[key] === undefined || rawObj[key] === '')) rawObj[key] = cols[idx] !== undefined ? cols[idx] : '';
        });
        rows.push(obj);
        if (includeRaw) rawRows.push(rawObj);
      }
      const out = { headers: rawHeaders.filter(Boolean), rows, csvText: rowsToCsvText(rows) };
      if (includeRaw) {
        out.rawHeaders = rawColHeaders.map((h) => String(h || '').trim().toLowerCase()).filter(Boolean);
        out.rawRows = rawRows;
      }
      return out;
    }
  }
  const parsed = parseCsvRecords(text, aliasMap);
  const mappedRows = parsed.rows.map((r) => mapCanonicalRow(r, aliasMap));
  const mappedHeaders = Array.from(new Set(parsed.headers.map((h) => aliasMap[normalizeHeaderToken(h)] || normalizeHeaderToken(h))));
  const out = { headers: mappedHeaders, rows: mappedRows, csvText: mappedRows.length ? rowsToCsvText(mappedRows) : text };
  if (includeRaw) {
    out.rawHeaders = parsed.headers;
    out.rawRows = parsed.rows;
  }
  return out;
}

function parseSingleSchemeTier(tierText) {
  const t = String(tierText || '').trim();
  if (!t || /^(none|no|na|nil|-)$/i.test(t)) return null;
  const minPlusPct = t.match(/^(\d+)\s*\+\s*(\d+(?:\.\d+)?)\s*%$/);
  if (minPlusPct) {
    const buy = Math.max(0, Number(minPlusPct[1]));
    // A scheme can legitimately be 100% (full free-goods offer), so the TD/CD
    // cap of 95 does not apply here.
    const pct = clampPct(minPlusPct[2], 100);
    return buy > 0 || pct > 0 ? { scheme_buy: buy, scheme_free: 0, scheme_pct: pct, scheme_label: buy > 0 ? `${buy}+${pct}%` : `${pct}%` } : null;
  }
  const pctMatch = t.match(/(\d+(?:\.\d+)?)\s*%/);
  if (pctMatch) {
    const pct = clampPct(pctMatch[1], 100);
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
  const buy = Math.max(0, Math.floor(toNum(explicitBuy, 0)));
  const free = Math.max(0, Math.floor(toNum(explicitFree, 0)));
  const pct = clampPct(explicitPct, 100);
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

function evalTierAtQty(tier, qty, netRateBeforeScheme, schemeRule = 'standard', minSchemeQty = 0) {
  let freeUnits = 0;
  let effectiveUnitCost = netRateBeforeScheme;
  let billedLineOverride = null;
  let applied = false;

  if (schemeRule === 'none') {
    return { tier, freeUnits: 0, effectiveUnitCost: netRateBeforeScheme, billedLineOverride: null, applied: false };
  }

  if (schemeRule === 'min_qty') {
    const threshold = Math.max(1, Math.floor(toNum(minSchemeQty, 1) || 1));
    if (qty >= threshold) {
      if (tier.scheme_buy > 0 && tier.scheme_free > 0) {
        if (qty >= tier.scheme_buy && qty % tier.scheme_buy === 0) {
          freeUnits = (qty / tier.scheme_buy) * tier.scheme_free;
          effectiveUnitCost = (qty * netRateBeforeScheme) / (qty + freeUnits);
        } else {
          const factor = tier.scheme_buy / (tier.scheme_buy + tier.scheme_free);
          effectiveUnitCost = netRateBeforeScheme * factor;
          billedLineOverride = round2(qty * effectiveUnitCost);
        }
        applied = true;
      } else if (tier.scheme_pct > 0) {
        effectiveUnitCost = netRateBeforeScheme * (1 - tier.scheme_pct / 100);
        billedLineOverride = round2(qty * effectiveUnitCost);
        applied = true;
      }
    }
    return { tier, freeUnits, effectiveUnitCost, billedLineOverride, applied };
  }

  if (schemeRule === 'full_half') {
    if (tier.scheme_buy > 0 && tier.scheme_free > 0) {
      if (qty >= tier.scheme_buy) {
        freeUnits = Math.floor(qty / tier.scheme_buy) * tier.scheme_free;
        effectiveUnitCost = (qty * netRateBeforeScheme) / (qty + freeUnits);
        applied = true;
      } else if (tier.scheme_buy >= 2) {
        const halfBuy = Math.ceil(tier.scheme_buy / 2);
        if (qty >= halfBuy) {
          const halfFree = round2(tier.scheme_free / 2);
          freeUnits = halfFree;
          effectiveUnitCost = (qty * netRateBeforeScheme) / (qty + halfFree);
          applied = true;
        }
      }
    } else if (tier.scheme_pct > 0) {
      const halfBuy = tier.scheme_buy >= 2 ? Math.ceil(tier.scheme_buy / 2) : Math.max(0, tier.scheme_buy);
      if (halfBuy <= 0 || qty >= halfBuy) {
        effectiveUnitCost = netRateBeforeScheme * (1 - tier.scheme_pct / 100);
        billedLineOverride = round2(qty * effectiveUnitCost);
        applied = true;
      }
    }
    return { tier, freeUnits, effectiveUnitCost, billedLineOverride, applied };
  }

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
  const qty = Math.max(1, Math.floor(toNum(orderQty, 1) || 1));
  const rawPtr = Math.max(0, toNum(offer.ptr_rate, 0));
  const hiddenPtr = Math.max(0, toNum(offer.hidden_ptr, 0));
  const netRateFallback = Math.max(0, toNum(offer.net_rate, 0));
  const basePtr = (hiddenPtr > 0 && (rawPtr === 0 || hiddenPtr < rawPtr))
    ? hiddenPtr
    : (rawPtr > 0 ? rawPtr : netRateFallback);
  const mrp = Math.max(0, toNum(offer.mrp, 0));
  // Indian GST slabs stop at 28%. Anything larger is a data-entry error and
  // would silently multiply the payable by a absurd factor.
  const gstPct = Math.min(28, Math.max(0, toNum(offer.gst_pct, 0)));
  const tdPct = clampPct(offer.td_pct);
  const cdPct = clampPct(offer.cd_pct);
  const schemeRule = String(offer.scheme_rule || 'standard').trim().toLowerCase() || 'standard';
  const minSchemeQty = Math.max(0, Math.floor(toNum(offer.min_scheme_qty, 0) || 0));
  const scheme = schemeRule === 'none'
    ? { scheme_buy: 0, scheme_free: 0, scheme_pct: 0, scheme_label: 'None', tiers: [] }
    : parseSchemeSpec(offer.scheme, offer.scheme_buy, offer.scheme_free, offer.scheme_pct);
  const tiers = scheme.tiers || [];

  // A quote with no readable PTR is not "free" — it is unpriceable. Returning a
  // Rs.0 cost here used to make it win every lowest-cost comparison.
  const priced = basePtr > 0;

  const afterTd = basePtr * (1 - tdPct / 100);
  const netRateBeforeScheme = afterTd * (1 - cdPct / 100);

  let best = { tier: scheme, freeUnits: 0, effectiveUnitCost: netRateBeforeScheme, billedLineOverride: null, applied: false };
  for (let ti = 0; ti < tiers.length; ti++) {
    const t = tiers[ti];
    // Under min_qty ("gives scheme from qty 1/2/3"), only apply pro-rata below
    // buy threshold on the base entry slab (ti === 0) so higher bulk slabs like
    // "8+50%" in "1+6%,8+50%,14+1" do not fire before qty reaches 8.
    const effRule = (schemeRule === 'min_qty' && t.scheme_buy > qty && ti > 0) ? 'standard' : schemeRule;
    const candidate = evalTierAtQty(t, qty, netRateBeforeScheme, effRule, minSchemeQty);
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
      const atMin = evalTierAtQty(ht, ht.scheme_buy, netRateBeforeScheme, schemeRule, minSchemeQty);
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

  // PTR is GST-exclusive while MRP is GST-inclusive, so the invoice you actually
  // pay is billed + GST. Profit is therefore taxable sales minus taxable
  // purchases: MRP/(1+gst) − billed.
  const gstAmount = round2((billedTotal * gstPct) / 100);
  const payableTotal = round2(billedTotal + gstAmount);

  return {
    priced,
    ptr_rate: round2(rawPtr || basePtr),
    hidden_ptr: round2(hiddenPtr),
    mrp: round2(mrp),
    gst_pct: round2(gstPct),
    gst_amount: gstAmount,
    td_pct: round2(tdPct),
    cd_pct: round2(cdPct),
    scheme_buy: activeTier.scheme_buy || 0,
    scheme_free: activeTier.scheme_free || 0,
    scheme_pct: round2(activeTier.scheme_pct || 0),
    // Only an actually-earned scheme may be advertised. Printing the full label
    // when the qty never reached the threshold put "10+1" on POs that paid for
    // 10 and received 0 free.
    scheme: best.applied ? activeTier.scheme_label : '',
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
    estimated_line_cost: payableTotal,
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
  let taxableRetailTotal = 0;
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
    const lineMrpVal = toNum(item.expected_retail_value_inr, item.mrp > 0 ? round2(item.mrp * (toNum(item.total_received_units, toNum(item.order_qty, 0)) ?? 0)) : 0) ?? 0;
    const gstPct = toNum(item.gst_pct, 0) ?? 0;
    const taxableLineRetail = lineMrpVal > 0 ? round2(lineMrpVal / (1 + gstPct / 100)) : 0;
    // `??` not `||`: a genuine zero profit is a fact, not a missing value.
    const lineProfit = item.expected_profit_inr !== undefined && item.expected_profit_inr !== null
      ? toNum(item.expected_profit_inr, 0) ?? 0
      : (taxableLineRetail > 0 ? round2(taxableLineRetail - (toNum(item.billed_line_cost, toNum(item.estimated_line_cost, 0)) ?? 0)) : 0);
    g.total_units += toNum(item.order_qty, 0) ?? 0;
    g.total_free_units += toNum(item.free_units, 0) ?? 0;
    g.gross_total_inr = round2(g.gross_total_inr + (toNum(item.gross_line_cost, 0) ?? 0));
    g.estimated_total_inr = round2(g.estimated_total_inr + (toNum(item.estimated_line_cost, 0) ?? 0));
    g.below_min_order = g.min_order_inr > 0 && g.estimated_total_inr < g.min_order_inr;
    g.mrp_total_inr = round2(g.mrp_total_inr + lineMrpVal);
    g.taxable_retail_inr = round2((g.taxable_retail_inr || 0) + taxableLineRetail);
    g.expected_profit_inr = round2(g.expected_profit_inr + lineProfit);
    g.profit_margin_pct = g.taxable_retail_inr > 0 ? round2((g.expected_profit_inr / g.taxable_retail_inr) * 100) : 0;
    g.total_savings_inr = round2(g.total_savings_inr + (toNum(item.savings_inr, 0) ?? 0));
    g.items.push(item);

    totalUnits += toNum(item.order_qty, 0) ?? 0;
    grossTotal = round2(grossTotal + (toNum(item.gross_line_cost, 0) ?? 0));
    netTotal = round2(netTotal + (toNum(item.estimated_line_cost, 0) ?? 0));
    mrpTotal = round2(mrpTotal + lineMrpVal);
    taxableRetailTotal = round2(taxableRetailTotal + taxableLineRetail);
    expectedProfitTotal = round2(expectedProfitTotal + lineProfit);
    totalSavings = round2(totalSavings + (toNum(item.savings_inr, 0) ?? 0));
  }

  return {
    generated_at_ist: meta.generated_at_ist || nowIstIso(),
    total_items_scanned: toNum(meta.total_items_scanned, 0) ?? 0,
    low_stock_items_count: meta.low_stock_items_count ?? lineItems.length,
    skipped_above_threshold_count: toNum(meta.skipped_above_threshold_count, 0) ?? 0,
    total_units: totalUnits,
    gross_total_inr: grossTotal,
    net_total_inr: netTotal,
    mrp_total_inr: mrpTotal,
    taxable_retail_inr: taxableRetailTotal,
    expected_profit_inr: expectedProfitTotal,
    profit_margin_pct: taxableRetailTotal > 0 ? round2((expectedProfitTotal / taxableRetailTotal) * 100) : 0,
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

  // Deduplicate repeated medicine rows in a single order export so one item never
  // generates overlapping distributor lines.
  const mergedInputRows = [];
  const rowIndexBySig = new Map();
  for (const rawRow of (inventoryRows || [])) {
    const medName = String(rawRow.medicine_name || '').trim();
    const mKey = normalizeMedKey(medName);
    const ordRaw = rawRow.order_qty;
    const ordNum = ordRaw !== null && ordRaw !== undefined && String(ordRaw).trim() !== '' ? toNum(ordRaw, null) : null;
    if (mKey && ordNum !== null && ordNum > 0) {
      const pCount = extractPackCount(rawRow.pack_size || '', medName);
      const sig = `${mKey}|${pCount}`;
      if (rowIndexBySig.has(sig)) {
        const idx = rowIndexBySig.get(sig);
        mergedInputRows[idx] = {
          ...mergedInputRows[idx],
          order_qty: (toNum(mergedInputRows[idx].order_qty, 0) ?? 0) + ordNum,
        };
        continue;
      }
      rowIndexBySig.set(sig, mergedInputRows.length);
    }
    mergedInputRows.push(rawRow);
  }

  for (const row of mergedInputRows) {
    const medicineName = String(row.medicine_name || '').trim();
    if (!medicineName) continue;
    const itemCode = String(row.item_code || '').trim();
    const packSize = String(row.pack_size || '').trim();
    // Blank means zero (a low-stock row with no figure is treated as empty), but a
    // present-and-unreadable value ("N/A", "₹224") is a broken export and must not
    // silently become NaN, which used to drop the medicine from the PO with no warning.
    const rawStock = row.current_stock;
    const stockMissing = rawStock === null || rawStock === undefined || String(rawStock).trim() === '';
    const explicitOrderRaw = row.order_qty;
    const hasExplicitOrderQty = explicitOrderRaw !== null && explicitOrderRaw !== undefined && String(explicitOrderRaw).trim() !== '';
    const explicitOrderQty = hasExplicitOrderQty ? toNum(explicitOrderRaw, null) : null;
    if (hasExplicitOrderQty && explicitOrderQty === null) {
      warnings.push(`${medicineName}: Order quantity "${explicitOrderRaw}" is not a number — skipped.`);
      continue;
    }

    const currentStock = stockMissing ? 0 : toNum(rawStock, null);
    const minReorder = toNum(row.min_reorder_level, 0) ?? 0;
    if (!hasExplicitOrderQty && currentStock === null) {
      warnings.push(`${medicineName}: Stock value "${rawStock}" is not a number — skipped. Fix the export and re-run.`);
      continue;
    }
    if (hasExplicitOrderQty) {
      if (explicitOrderQty <= 0) {
        skippedAboveThreshold += 1;
        continue;
      }
    } else if (currentStock > minReorder) {
      skippedAboveThreshold += 1;
      continue;
    }

    const salesLast30d = toNum(row.sales_last_30d, 0) ?? 0;
    const rawDaily = toNum(row.avg_daily_sales, 0) ?? 0;
    const avgDaily = rawDaily > 0 ? rawDaily : (salesLast30d > 0 ? round2(salesLast30d / 30) : 0);
    const targetStock = Math.max(minReorder * 2, Math.ceil(avgDaily * 21));
    let orderQty = hasExplicitOrderQty
      ? Math.max(1, Math.ceil(explicitOrderQty))
      : Math.max(1, Math.ceil(targetStock - (currentStock ?? 0)));

    const codeKey = itemCode.toLowerCase();
    const medKey = normalizeMedKey(medicineName);
    const candidateMap = new Map();

    const rowPackCount = extractPackCount(packSize, medicineName);
    const isPackExact = (off) => {
      const cPack = extractPackCount(off.pack_size || off.Packing || '', off.medicine_name || off.ProductName || '');
      return !(rowPackCount > 0 && cPack > 0 && rowPackCount !== cPack);
    };

    const candInStock = (c) => toNum(c.in_stock, 1) !== 0 && (c.available_qty === undefined || c.available_qty === null || c.available_qty === '' || toNum(c.available_qty, -1) !== 0);

    const addCandidate = (off, matchScore = 1.0) => {
      const distName = String(off.distributor_name || '').trim();
      if (!distName || inactiveNames.has(distName.toLowerCase())) return;
      const distHit = matchDistributorRecord(lookup, distName, off.distributor_id);
      const key = distHit ? String(distHit.distributor_id) : distName.toLowerCase();
      const prev = candidateMap.get(key);
      const nextStock = candInStock(off);
      const prevStock = prev ? candInStock(prev) : false;
      const nextExact = isPackExact(off);
      const prevExact = prev ? Boolean(prev._packExact) : false;
      const nextPtr = toNum(off.net_rate, toNum(off.ptr_rate, 0)) ?? 0;
      const prevPtr = prev ? (toNum(prev.net_rate, toNum(prev.ptr_rate, 0)) ?? 0) : 0;
      const nextAvail = off.available_qty !== undefined && off.available_qty !== null && off.available_qty !== '' ? toNum(off.available_qty, -1) : -1;
      const prevAvail = prev && prev.available_qty !== undefined && prev.available_qty !== null && prev.available_qty !== '' ? toNum(prev.available_qty, -1) : -1;
      const betterStockDepth = nextAvail < 0 ? prevAvail >= 0 : (prevAvail >= 0 && nextAvail > prevAvail);
      const cheaperTie = prev && nextStock === prevStock && nextExact === prevExact && matchScore === prev._matchScore && ((nextPtr > 0 && (prevPtr <= 0 || nextPtr < prevPtr)) || (nextPtr === prevPtr && betterStockDepth));
      const upgradeStock = prev && nextStock && !prevStock;
      const sameStockBetter = prev && nextStock === prevStock && ((nextExact && !prevExact) || (nextExact === prevExact && matchScore > prev._matchScore));
      if (!prev || upgradeStock || sameStockBetter || cheaperTie) {
        candidateMap.set(key, { ...off, _matchScore: matchScore, _packExact: nextExact });
      }
    };

    // Only match by Samarth item_code for manual/CSV rate sheets unless the Pharmarack
    // offer's medicine name also matches — Samarth internal customeritemcode can collide
    // with unrelated Pharmarack distributor ProductCodes (e.g. "5225").
    if (codeKey && offersByCode.has(codeKey)) {
      offersByCode.get(codeKey).forEach((o) => {
        if (!String(o.pharmarack_store_id || '').trim() || scoreMedicineMatch(row, o) > 0) {
          addCandidate(o, 1.0);
        }
      });
    }
    if (medKey && offersByMed.has(medKey)) offersByMed.get(medKey).forEach((o) => addCandidate(o, 0.98));

    const isPromoPlaceholder = (off) => {
      const mName = String(off.medicine_name || '').trim();
      if (/\s%$/.test(mName)) return true;
      const p = toNum(off.ptr_rate, 0) ?? 0;
      const hp = toNum(off.hidden_ptr, 0) ?? 0;
      const effPtr = hp > 0 ? Math.min(p || hp, hp) : p;
      return (effPtr > 0 && effPtr <= 0.1) || (effPtr > 0 && effPtr < 0.5 && refPtrForFilter >= 5);
    };

    const manualMapping = medKey ? mappingByMedKey.get(medKey) : null;
    if (manualMapping) {
      const mCode = String(manualMapping.pharmarack_product_code || '').trim().toLowerCase();
      const mMed = normalizeMedKey(manualMapping.pharmarack_product_name);
      if (mCode && offersByCode.has(mCode)) offersByCode.get(mCode).forEach((o) => addCandidate(o, 0.99));
      if (mMed && offersByMed.has(mMed)) offersByMed.get(mMed).forEach((o) => addCandidate(o, 0.97));
      // Pharmarack distributor catalogues vary formatting ("10/75 MG CAPSULE 10" vs
      // "10/75 CAP 10"), so match confirmed mappings by full descriptor + strength signature too.
      const mapDesc = parseMedDescriptor(manualMapping.pharmarack_product_name, manualMapping.pack_size);
      if (mapDesc.words.length > 0 && mapDesc.strengths.length > 0) {
        for (const off of activeOfferList) {
          if (isPromoPlaceholder(off)) continue;
          const offDesc = parseMedDescriptor(off.medicine_name, off.pack_size);
          if (!sameBrandTokens(mapDesc, offDesc)) continue;
          if (mapDesc.modifiers.join('|') !== offDesc.modifiers.join('|')) continue;
          if (mapDesc.form && offDesc.form && mapDesc.form !== offDesc.form
            && !(isOralSolidForm(mapDesc.form) && isOralSolidForm(offDesc.form))) continue;
          if (mapDesc.strengths.join('/') !== offDesc.strengths.join('/')) continue;
          addCandidate(off, 0.97);
        }
      }
    }

    if (activeOfferList.length > 0) {
      for (const off of activeOfferList) {
        if (isPromoPlaceholder(off)) continue;
        const sc = scoreMedicineMatch(row, off);
        if (sc > 0) addCandidate(off, sc);
      }

      // Safe single-variant fallback: when Samarth omits strength or secondary combo strength
      // (e.g. "CONOS SF SY.", "ISOLAZINE TAB", "VITCOFOL INJ 10ML", "PREGALIN M 75MG 15CAP")
      // AND zero mapped exact-pack candidates matched strictly, accept mapped offers of that
      // exact brand/modifiers/compatible-form only if they narrow to ONE unique strength signature.
      const mappedCands = Array.from(candidateMap.values()).filter((c) => (
        opts.onlyMappedDistributors === false
        || (Boolean(matchDistributorRecord(lookup, c.distributor_name, c.distributor_id)) && toNum(c.is_mapped, 1) !== 0)
      ));
      const hasMappedCand = mappedCands.length > 0;
      const inStockExactCands = rowPackCount > 0 ? mappedCands.filter((c) => candInStock(c) && c._packExact !== false) : [];
      const hasExactPackMappedCand = inStockExactCands.length > 0;
      const aDesc = parseMedDescriptor(medicineName, packSize);
      const onlyZeroStrengthExactMatch = aDesc.strengths.length === 0
        && hasExactPackMappedCand
        && !inStockExactCands.some((c) => parseMedDescriptor(c.medicine_name, c.pack_size).strengths.length > 0);
      if (!hasMappedCand || (rowPackCount > 0 && !hasExactPackMappedCand) || onlyZeroStrengthExactMatch) {
        if (aDesc.words.length > 0 && (aDesc.form || hasMappedCand)) {
          const allMatched = [];
          for (const off of activeOfferList) {
            if (isPromoPlaceholder(off)) continue;
            if (opts.onlyMappedDistributors !== false) {
              const distHit = matchDistributorRecord(lookup, off.distributor_name, off.distributor_id);
              if (!distHit || toNum(off.is_mapped, 1) === 0) continue;
            }
            const bDesc = parseMedDescriptor(off.medicine_name, off.pack_size);
            const formsOk = (!aDesc.form && !MED_NON_SOLID_FORMS.has(bDesc.form))
              || (aDesc.form && bDesc.form === aDesc.form)
              || (hasMappedCand && (!aDesc.form || isOralSolidForm(aDesc.form)) && (!bDesc.form || isOralSolidForm(bDesc.form)));
            if (!formsOk) continue;
            if (aDesc.modifiers.join('|') !== bDesc.modifiers.join('|')) continue;
            if (!sameBrandTokens(aDesc, bDesc)) continue;
            if (!strengthsSubset(aDesc, bDesc)) continue;
            allMatched.push({ off, bDesc, packExact: isPackExact(off), inStock: candInStock(off) });
          }
          const exactPackMatched = rowPackCount > 0 ? allMatched.filter((x) => x.packExact && x.inStock) : [];
          const scopedMatches = exactPackMatched.length > 0 ? exactPackMatched : (!hasMappedCand ? allMatched : []);
          const nonEmptySigs = new Set(scopedMatches.map((x) => x.bDesc.strengths.join('/')).filter(Boolean));
          if (scopedMatches.length > 0 && nonEmptySigs.size <= 1) {
            scopedMatches.forEach(({ off }) => addCandidate(off, 0.84));
          }
        }
      }
    }

    if (String(row.distributor_name || '').trim()) {
      addCandidate({
        offer_id: `CSV-${itemCode || medKey}`,
        distributor_name: String(row.distributor_name).trim(),
        item_code: itemCode,
        medicine_name: medicineName,
        pack_size: packSize,
        mrp: toNum(row.mrp, 0) ?? 0,
        ptr_rate: toNum(row.ptr_rate, 0) ?? 0,
        td_pct: toNum(row.td_pct, 0) ?? 0,
        cd_pct: toNum(row.cd_pct, 0) ?? 0,
        gst_pct: toNum(row.gst_pct, 0) ?? 0,
        scheme: row.scheme || '',
        scheme_buy: toNum(row.scheme_buy, 0) ?? 0,
        scheme_free: toNum(row.scheme_free, 0) ?? 0,
        scheme_pct: toNum(row.scheme_pct, 0) ?? 0,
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
        mrp: toNum(row.mrp, 0) ?? 0,
        ptr_rate: toNum(row.ptr_rate, 0) ?? 0,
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
      const effectiveCd = Math.max(toNum(cand.cd_pct, 0) ?? 0, toNum(distInfo?.default_cd_pct, 0) ?? 0);
      const schemeRule = String(distInfo?.scheme_rule || cand.scheme_rule || 'standard').trim() || 'standard';
      const minSchemeQty = Math.max(0, Math.floor(toNum(distInfo?.min_scheme_qty ?? cand.min_scheme_qty, 0) || 0));
      const calc = computeOfferEffectiveCost({
        ...cand,
        cd_pct: effectiveCd,
        scheme_rule: schemeRule,
        min_scheme_qty: minSchemeQty,
      }, orderQty);
      const rawAvail = cand.available_qty !== undefined && cand.available_qty !== '' && cand.available_qty !== null
        ? toNum(cand.available_qty, NaN)
        : -1;
      const availQty = Number.isFinite(rawAvail) ? Math.floor(rawAvail) : -1;
      const inStock = toNum(cand.in_stock, 1) !== 0 && availQty !== 0;
      const isMapped = Boolean(distInfo) && toNum(cand.is_mapped, 1) !== 0;
      const distPrio = toNum(distInfo?.priority, 999) ?? 999;
      const resolvedPrio = (distPrio > 0 && distPrio < 999) ? distPrio : (toNum(cand.priority_id, distPrio) ?? 999);
      return {
        offer_id: cand.offer_id || '',
        distributor_id: distInfo ? distInfo.distributor_id : (cand.distributor_id || 'UNMAPPED'),
        distributor_name: distInfo ? distInfo.distributor_name : String(cand.distributor_name || '').trim(),
        medicine_name: String(cand.medicine_name || ''),
        pack_size: String(cand.pack_size || ''),
        net_rate: toNum(cand.net_rate, 0) ?? 0,
        pharmarack_store_id: String(cand.pharmarack_store_id || distInfo?.pharmarack_store_id || ''),
        pharmarack_product_code: String(cand.pharmarack_product_code || ''),
        gst_pct: toNum(cand.gst_pct, 0) ?? 0,
        hidden_ptr: toNum(cand.hidden_ptr, 0) ?? 0,
        priority_id: resolvedPrio,
        lead_time_days: distInfo ? (toNum(distInfo.lead_time_days, 1) ?? 1) : 1,
        scheme_rule: schemeRule,
        min_scheme_qty: minSchemeQty,
        is_mapped: isMapped,
        in_stock: inStock,
        available_qty: availQty,
        pack_exact: cand._packExact !== undefined ? Boolean(cand._packExact) : isPackExact(cand),
        ...calc,
        mrp: round2(calc.mrp || toNum(row.mrp, 0) || 0),
      };
    });

    const onlyMapped = opts.onlyMappedDistributors !== false;
    let eligibleQuotes = (onlyMapped ? evaluatedQuotes.filter((q) => q.is_mapped) : evaluatedQuotes).slice();

    // A quote with no readable PTR is unpriceable. It must never beat a priced
    // quote by presenting itself as Rs.0 — only keep it when there is no
    // alternative, so the item still reaches the owner instead of vanishing.
    const priceable = eligibleQuotes.filter((q) => q.priced !== false);
    if (priceable.length > 0 && priceable.length < eligibleQuotes.length) {
      const dropped = eligibleQuotes.filter((q) => q.priced === false).map((q) => q.distributor_name);
      warnings.push(`${medicineName}: Ignored unpriceable quote(s) from ${dropped.join(', ')} — no valid PTR.`);
      eligibleQuotes = priceable;
    }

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
        ...computeOfferEffectiveCost({ ptr_rate: toNum(row.ptr_rate, 0) ?? 0, mrp: toNum(row.mrp, 0) ?? 0, gst_pct: toNum(row.gst_pct, 0) ?? 0 }, orderQty),
      });
    }

    // Infer one consistent product GST% across quotes for this medicine so
    // distributors with missing/stale StoreProductGST (e.g. 0%) are compared
    // apples-to-apples against distributors that report GST (e.g. 5% or 18%).
    const gstCounts = new Map();
    for (const q of eligibleQuotes) {
      const g = Number(q.gst_pct || 0);
      if (q.priced && g > 0 && g <= 28) gstCounts.set(g, (gstCounts.get(g) || 0) + 1);
    }
    let productGstPct = 0;
    let bestGstCount = 0;
    for (const [g, cnt] of gstCounts.entries()) {
      if (cnt > bestGstCount || (cnt === bestGstCount && g > productGstPct)) {
        bestGstCount = cnt;
        productGstPct = g;
      }
    }

    for (const q of evaluatedQuotes) {
      const compareGst = productGstPct > 0 ? productGstPct : Number(q.gst_pct || 0);
      q.compare_gst_pct = compareGst;
      if (q.priced && q.mrp > 0) {
        const landedWithGst = q.effective_unit_cost * (1 + compareGst / 100);
        q.benefit_margin_pct = round2(((q.mrp - landedWithGst) / q.mrp) * 100);
      } else {
        q.benefit_margin_pct = null;
      }
    }

    const inStockQuotes = eligibleQuotes.filter((q) => q.in_stock);
    const rawPool = inStockQuotes.length > 0 ? inStockQuotes : eligibleQuotes;
    const exactPackPool = rawPool.filter((q) => q.pack_exact !== false);
    const pool = exactPackPool.length > 0 ? exactPackPool : rawPool;
    if (inStockQuotes.length === 0 && pool.length > 0 && pool[0].distributor_name !== 'Unassigned Distributor') {
      warnings.push(`${medicineName}: All mapped distributors reported out-of-stock; kept lowest mapped rate as fallback.`);
    }
    if (pool.length > 0 && pool[0].priced === false) {
      warnings.push(`${medicineName}: No valid PTR anywhere — order will be placed, but cost and profit cannot be calculated.`);
    }

    const compareQuotesByBenefit = (a, b) => {
      if (a.priced !== b.priced) return a.priced ? -1 : 1;
      const ptrA = Number(a.ptr_rate || 0);
      const ptrB = Number(b.ptr_rate || 0);
      const samePtr = ptrA > 0 && ptrB > 0
        && Math.abs(ptrA - ptrB) <= Math.max(0.05, Math.min(ptrA, ptrB) * 0.002);

      if (!samePtr && a.benefit_margin_pct !== null && b.benefit_margin_pct !== null) {
        // Ignore sub-0.15% MRP integer rounding noise (e.g. Rs.232 vs Rs.231.60).
        if (Math.abs(b.benefit_margin_pct - a.benefit_margin_pct) >= 0.15) {
          return b.benefit_margin_pct - a.benefit_margin_pct;
        }
      } else if (Math.abs(a.effective_unit_cost - b.effective_unit_cost) >= 0.01) {
        return a.effective_unit_cost - b.effective_unit_cost;
      }

      const discA = a.td_pct + a.cd_pct;
      const discB = b.td_pct + b.cd_pct;
      if (discA !== discB) return discB - discA;
      const prioA = a.priority_id > 0 ? a.priority_id : 999;
      const prioB = b.priority_id > 0 ? b.priority_id : 999;
      if (prioA !== prioB) return prioA - prioB;
      if (Math.abs(a.effective_unit_cost - b.effective_unit_cost) >= 0.01) {
        return a.effective_unit_cost - b.effective_unit_cost;
      }
      if ((b.mrp || 0) !== (a.mrp || 0)) return (b.mrp || 0) - (a.mrp || 0);
      return a.lead_time_days - b.lead_time_days;
    };

    pool.sort(compareQuotesByBenefit);

    const sortedDisplayQuotes = evaluatedQuotes.slice().sort((a, b) => {
      if (a.in_stock !== b.in_stock) return a.in_stock ? -1 : 1;
      return compareQuotesByBenefit(a, b);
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

    let remainingToAllocate = orderQty;
    const allocations = [];
    // When every quote reported out of stock we still order from the cheapest one
    // (existing behaviour), but availability must not be enforced in that case.
    const ignoreAvailability = inStockQuotes.length === 0;

    for (let idx = 0; idx < pool.length && remainingToAllocate > 0; idx++) {
      const cand = pool[idx];
      // Never order from a party that reported zero stock. The old code forced at
      // least one unit and could strand the rest of the order.
      if (!ignoreAvailability && cand.available_qty === 0) continue;
      const unlimited = ignoreAvailability || cand.available_qty < 0;
      const allocQty = unlimited ? remainingToAllocate : Math.min(remainingToAllocate, cand.available_qty);
      if (allocQty <= 0) continue;
      const allocCalc = computeOfferEffectiveCost({ ...cand, scheme: cand.raw_scheme || cand.scheme }, allocQty);
      allocations.push({ cand, allocQty, allocCalc });
      remainingToAllocate -= allocQty;
      if (unlimited) break;
    }

    if (remainingToAllocate > 0) {
      warnings.push(`${medicineName}: Short by ${remainingToAllocate} unit(s) across all in-stock distributors.`);
    }
    if (allocations.length === 0) {
      warnings.push(`${medicineName}: No supplier could fulfil this line — nothing was ordered.`);
      continue;
    }

    allocations.forEach(({ cand, allocQty, allocCalc }, splitIdx) => {
      if (cand.distributor_id === 'UNMAPPED' && cand.distributor_name !== 'Unassigned Distributor') {
        warnings.push(`${cand.distributor_name} (${medicineName}) is not in Distributor Master yet.`);
      }
      // Compare against the next real alternative at the SAME quantity so the
      // saving is apples-to-apples. The old code used the most expensive quote in
      // the pool, which inflated every saving.
      const otherCand = pool.find((q) => q !== cand);
      const baselineUnitCost = otherCand
        ? computeOfferEffectiveCost({ ...otherCand, scheme: otherCand.raw_scheme || otherCand.scheme }, allocQty).effective_unit_cost
        : allocCalc.ptr_rate;
      const savingsInr = round2(Math.max(0, (baselineUnitCost - allocCalc.effective_unit_cost) * allocCalc.total_received_units));
      const itemMrp = round2(allocCalc.mrp || toNum(row.mrp, 0) || 0);
      const gstPct = allocCalc.gst_pct || 0;
      const retailVal = itemMrp > 0 ? round2(itemMrp * allocCalc.total_received_units) : 0;
      // MRP includes GST, PTR does not. Grossing the retail value down to its
      // taxable part keeps profit honest; losses stay visible instead of being
      // clamped to zero, because a negative margin is a data error worth seeing.
      const taxableRetail = retailVal > 0 ? round2(retailVal / (1 + gstPct / 100)) : 0;
      const expectedProfit = taxableRetail > 0 ? round2(taxableRetail - allocCalc.billed_line_cost) : 0;
      const profitMarginPct = taxableRetail > 0 ? round2((expectedProfit / taxableRetail) * 100) : 0;
      const splitTag = allocations.length > 1
        ? `Split ${splitIdx + 1}/${allocations.length}${cand.available_qty >= 0 ? ` (max ${cand.available_qty} avail)` : ' (fallback)'}`
        : '';
      const itemGstPct = cand.compare_gst_pct !== undefined ? cand.compare_gst_pct : gstPct;
      const itemBenefitMarginPct = itemMrp > 0
        ? round2(((itemMrp - allocCalc.effective_unit_cost * (1 + itemGstPct / 100)) / itemMrp) * 100)
        : null;
      const altNote = pool.length > 1
        ? `Beat ${pool.length - 1} other quote(s)${itemBenefitMarginPct !== null ? ` (${itemBenefitMarginPct}% margin on MRP)` : ''}; next best ${pool[1].distributor_name} @ Rs.${pool[1].effective_unit_cost}/u`
        : `Single available quote${itemBenefitMarginPct !== null ? ` (${itemBenefitMarginPct}% margin on MRP)` : ''}`;

      const rowPackCount = extractPackCount(packSize, medicineName);
      const candPackCount = extractPackCount(cand.pack_size, cand.medicine_name);
      let packWarning = '';
      if (rowPackCount > 0 && candPackCount > 0 && rowPackCount !== candPackCount && cand.distributor_name !== 'Unassigned Distributor') {
        packWarning = `Pack mismatch: Samarth ${packSize || rowPackCount} vs ${cand.distributor_name} ${cand.pack_size || candPackCount} — quantities are NOT converted, verify the unit before ordering.`;
        warnings.push(`${medicineName}: ${packWarning}`);
      }

      lineItems.push({
        line_id: `LINE-${crypto.randomBytes(3).toString('hex').toUpperCase()}`,
        item_code: itemCode,
        medicine_name: medicineName,
        pack_size: packSize,
        offer_pack_size: cand.pack_size || '',
        pack_warning: packWarning,
        net_rate: toNum(cand.net_rate, 0) ?? 0,
        current_stock: currentStock,
        min_reorder_level: minReorder,
        sales_last_30d: salesLast30d,
        avg_daily_sales: avgDaily,
        order_qty: allocQty,
        distributor_stock: cand.available_qty,
        requested_total_qty: orderQty,
        split_note: splitTag,
        selected_distributor_id: cand.distributor_id,
        selected_distributor_name: cand.distributor_name,
        selected_product_name: String(cand.medicine_name || ''),
        pharmarack_store_id: cand.pharmarack_store_id || '',
        pharmarack_product_code: cand.pharmarack_product_code || '',
        gst_pct: gstPct,
        gst_amount: allocCalc.gst_amount,
        hidden_ptr: toNum(cand.hidden_ptr, 0) ?? 0,
        priority_id: toNum(cand.priority_id, 0) ?? 0,
        is_mapped: cand.is_mapped !== false,
        priced: allocCalc.priced !== false,
        ptr_rate: allocCalc.ptr_rate,
        mrp: itemMrp,
        compare_gst_pct: itemGstPct,
        benefit_margin_pct: itemBenefitMarginPct,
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
        billed_line_cost: allocCalc.billed_line_cost,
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
  const recalcWarnings = [];

  const existingItems = Array.isArray(plan.items) ? plan.items : [];
  const nextItems = existingItems.map((item) => {
    const patch = updateMap.get(item.line_id);
    let nextQty = item.order_qty;
    if (patch && patch.order_qty !== undefined) {
      const parsed = toNum(patch.order_qty, NaN);
      if (!Number.isFinite(parsed) || parsed < 1) {
        // A bad quantity used to be silently coerced to 1, quietly ordering the
        // wrong amount. Keep the existing quantity and say so.
        recalcWarnings.push(`${item.medicine_name}: ignored invalid order_qty "${patch.order_qty}".`);
      } else {
        nextQty = Math.max(1, Math.floor(parsed));
      }
    }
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

    if (picked.is_mapped === false && picked.distributor_name !== 'Unassigned Distributor') {
      recalcWarnings.push(`${item.medicine_name}: moved to ${picked.distributor_name}, which is not a mapped distributor.`);
    }
    const pickedAvail = toNum(picked.available_qty, -1);
    if (pickedAvail >= 0 && nextQty > pickedAvail) {
      recalcWarnings.push(`${item.medicine_name}: ${picked.distributor_name} has only ${pickedAvail} unit(s) available but ${nextQty} were requested.`);
    }

    const inStockQuotes = recalculatedQuotes.filter((q) => q.in_stock);
    const pool = inStockQuotes.length > 0 ? inStockQuotes : recalculatedQuotes;
    const other = pool.find((q) => q.distributor_name !== picked.distributor_name);
    const baselineUnitCost = other
      ? other.effective_unit_cost
      : picked.ptr_rate;
    const savingsInr = round2(Math.max(0, (baselineUnitCost - picked.effective_unit_cost) * (picked.total_received_units || nextQty)));
    const itemMrp = round2(picked.mrp || item.mrp || 0);
    const gstPct = toNum(picked.gst_pct ?? item.gst_pct, 0) ?? 0;
    const retailVal = itemMrp > 0 ? round2(itemMrp * (picked.total_received_units || nextQty)) : 0;
    const taxableRetail = retailVal > 0 ? round2(retailVal / (1 + gstPct / 100)) : 0;
    const billedCost = toNum(picked.billed_line_cost, toNum(picked.estimated_line_cost, 0)) ?? 0;
    const expectedProfit = taxableRetail > 0 ? round2(taxableRetail - billedCost) : 0;
    const profitMarginPct = taxableRetail > 0 ? round2((expectedProfit / taxableRetail) * 100) : 0;

    return {
      ...item,
      order_qty: nextQty,
      selected_distributor_id: picked.distributor_id || item.selected_distributor_id,
      selected_distributor_name: picked.distributor_name || requestedDist,
      pharmarack_store_id: picked.pharmarack_store_id || item.pharmarack_store_id || '',
      pharmarack_product_code: picked.pharmarack_product_code || item.pharmarack_product_code || '',
      gst_pct: toNum(picked.gst_pct ?? item.gst_pct, 0) ?? 0,
      gst_amount: toNum(picked.gst_amount, 0) ?? 0,
      hidden_ptr: toNum(picked.hidden_ptr ?? item.hidden_ptr, 0) ?? 0,
      priority_id: toNum(picked.priority_id ?? item.priority_id, 0) ?? 0,
      is_mapped: picked.is_mapped !== undefined ? picked.is_mapped : item.is_mapped,
      ptr_rate: picked.ptr_rate,
      mrp: itemMrp,
      td_pct: picked.td_pct,
      cd_pct: picked.cd_pct,
      scheme: picked.scheme,
      raw_scheme: picked.raw_scheme || item.raw_scheme || '',
      scheme_buy: picked.scheme_buy,
      scheme_free: picked.scheme_free,
      scheme_pct: picked.scheme_pct,
      scheme_applied: picked.scheme_applied,
      scheme_nudge: picked.scheme_nudge,
      free_units: picked.free_units,
      total_received_units: picked.total_received_units,
      effective_unit_cost: picked.effective_unit_cost,
      gross_line_cost: picked.gross_line_cost,
      billed_line_cost: billedCost,
      estimated_line_cost: picked.estimated_line_cost,
      expected_retail_value_inr: retailVal,
      expected_profit_inr: expectedProfit,
      profit_margin_pct: profitMarginPct,
      savings_inr: savingsInr,
      quotes: recalculatedQuotes,
    };
  });

  const grouped = groupPlanByDistributor(nextItems, lookup, {
    generated_at_ist: plan.generated_at_ist || nowIstIso(),
    total_items_scanned: plan.total_items_scanned,
    low_stock_items_count: nextItems.length,
    skipped_above_threshold_count: plan.skipped_above_threshold_count,
    warnings: Array.from(new Set([...(plan.warnings || []), ...recalcWarnings])),
  });
  return grouped;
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

function formatOwnerPoDispatchWhatsAppSummary(draftId, {
  dispatched = [], failed = [], skipped = [],
} = {}, plan = {}) {
  const formatInr = (val) => Number(val || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const lines = [
    '*🚚 PURCHASE ORDER UPDATE*',
    `Draft: *${draftId}*`,
    `Sent: *${dispatched.length} distributor(s)*`,
  ];
  for (const d of dispatched.filter((x) => !x.already_sent).slice(0, 8)) {
    lines.push(`• ${d.distributor_name} (${d.po_id}) — ₹${formatInr(d.estimated_total_inr)}`);
  }
  if (failed.length) {
    lines.push('', `*⚠️ Failed: ${failed.length} distributor(s)*`);
    for (const f of failed.slice(0, 5)) lines.push(`• ${f.distributor_name} — ${f.error}`);
  }
  if (skipped.length) {
    lines.push('', `*Skipped: ${skipped.length} distributor(s)*`);
    for (const s of skipped.slice(0, 5)) lines.push(`• ${s.distributor_name} — ${s.reason}`);
  }
  lines.push('', `Savings: *₹${formatInr(plan.total_savings_inr || 0)}*`);
  if (Number(plan.expected_profit_inr || 0) > 0) {
    lines.push(`Est. Retail Profit: *₹${formatInr(plan.expected_profit_inr)}* (${plan.profit_margin_pct}%)`);
  }
  lines.push('', '➡️ *NEXT STEP*', 'Distributors will confirm dispatch with ETA.');
  return lines.join('\n');
}

function formatCartReadySummary(plan, {
  addedCount,
  skippedCount = 0,
  storeName = 'Samarth Pharmacy',
  addedItems = null,
  skippedItems = null,
  failedItems = null,
  mode = 'added',
  draftId = '',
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

  const getDistStock = (it) => {
    if (it.distributor_stock !== undefined && it.distributor_stock !== null && Number(it.distributor_stock) >= 0) {
      return Number(it.distributor_stock);
    }
    const q = (it.quotes || []).find((cand) => (
      (it.pharmarack_product_code && cand.pharmarack_product_code === it.pharmarack_product_code)
      || String(cand.distributor_name || '').toLowerCase() === String(it.selected_distributor_name || '').toLowerCase()
    ));
    return q && Number(q.available_qty) >= 0 ? Number(q.available_qty) : null;
  };

  const distBlocks = [];
  displayDists.forEach((d, i) => {
    if (i > 0) distBlocks.push('');
    const dItems = d.items || [];
    const distOrderQty = dItems.reduce((sum, it) => sum + Number(it.order_qty || 0), 0);
    const distFreeQty = dItems.reduce((sum, it) => sum + Number(it.free_units || 0), 0);
    const freeSummary = distFreeQty > 0 ? ` +${distFreeQty} free` : '';
    distBlocks.push(`*${i + 1}. ${d.distributor_name}* (${dItems.length} item${dItems.length === 1 ? '' : 's'}, ${distOrderQty} qty${freeSummary}) — Approx. Bill: *₹${formatInr(d.estimated_total_inr)}*`);
    for (const it of dItems.slice(0, 8)) {
      const itemFree = it.free_units ? ` (+${it.free_units} free)` : '';
      const distStock = getDistStock(it);
      const stockTag = distStock !== null ? ` (Dist. Qty: ${distStock})` : '';
      const schTag = !it.free_units && it.scheme && it.scheme !== 'None' ? ` | ${it.scheme}` : '';
      const marginTag = Number.isFinite(Number(it.benefit_margin_pct)) ? ` | Margin *${Number(it.benefit_margin_pct).toFixed(1)}%*` : '';
      const savedTag = it.savings_inr > 0 ? ` | Saved ₹${formatInr(it.savings_inr)}` : '';
      distBlocks.push(`• ${it.medicine_name}: *${it.order_qty} qty*${itemFree}${stockTag} | Rate ₹${formatInr(it.effective_unit_cost)}${schTag}${marginTag}${savedTag}`);
    }
    if (dItems.length > 8) {
      distBlocks.push(`• ...and ${dItems.length - 8} more item(s)`);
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

  const isProposal = mode === 'proposal';
  const headerLine = isProposal
    ? `*Order Options Ready — ${storeName}*${draftId ? ` (${draftId})` : ''}`
    : `*Pharmarack Cart Ready — ${storeName}*`;
  const subLine = isProposal
    ? `Found *${addedCount} item(s)*${skippedCount ? ` (${skippedCount} unmapped/skipped)` : ''} across *${displayDists.length}* mapped distributor(s):`
    : `Added *${addedCount} item(s)*${skippedCount ? ` (${skippedCount} skipped)` : ''}${failedList.length ? ` (${failedList.length} failed)` : ''} from your lowest-cost mapped distributors:`;
  const footerLines = isProposal
    ? [
        '*No item has been added to Pharmarack Cart yet.*',
        'Reply here with an option:',
        `• *ADD* — Add all ${addedCount} item(s) to Pharmarack Cart`,
        displayDists.length > 1 ? '• *ADD 1,2* — Add only selected distributor no(s).' : null,
        '• *CANCEL* — Skip this draft',
      ]
    : [
        '*No order has been placed automatically.*',
        'Review and confirm your order in Pharmarack Cart:',
        'https://retailers.pharmarack.com/cart',
      ];

  return [
    headerLine,
    subLine,
    '',
    ...(distBlocks.length ? distBlocks : ['No mapped distributor items available.']),
    ...(notes.length ? ['', ...notes] : []),
    '',
    `*Total Approx. Bill:* ₹${formatInr(totalBill)}`,
    totalSavings > 0 ? `*Total Savings:* ₹${formatInr(totalSavings)}` : null,
    '',
    ...footerLines,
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
  const hasOrderMode = headers.includes('medicine_name') && headers.includes('order_qty');
  const hasStockMode = headers.includes('medicine_name') && headers.includes('current_stock') && headers.includes('min_reorder_level');
  if (!hasOrderMode && !hasStockMode) {
    const requiredColumns = ['medicine_name', 'current_stock', 'min_reorder_level'];
    const missingColumns = requiredColumns.filter((c) => !headers.includes(c));
    throw new GatewayError(`Spreadsheet is missing required column(s): ${missingColumns.join(', ')}`, 400, 'MISSING_COLUMNS');
  }
  if (!rows || rows.length === 0) {
    throw new GatewayError('Spreadsheet contains a header but no inventory rows', 400, 'NO_ROWS');
  }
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
  // Written only after the draft is safely stored — previously a failure mid-plan
  // had already overwritten the "latest export" other flows read from.
  fs.writeFileSync(LATEST_EXPORT_PATH, csvText || rowsToCsvText(rows), 'utf8');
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
  const rawItemCode = String(b.item_code || b.ProductCode || '').trim();
  const rawPack = String(b.pack_size || b.Packing || '').trim();
  // Identity must include the pack (and code) — distributor + name alone made
  // "Dolo 650 1x10" and "Dolo 650 1x15" the same offer, so the second row
  // silently overwrote the first on every import.
  const keyHash = crypto.createHash('sha1')
    .update(`${distributorName.toLowerCase()}|${normalizeMedKey(medicineName)}|${rawItemCode.toLowerCase()}|${rawPack.toLowerCase()}`)
    .digest('hex').slice(0, 10).toUpperCase();
  const offerId = b.offer_id || `OFF-${keyHash}`;
  const rawAvail = b.available_qty !== undefined && b.available_qty !== '' && b.available_qty !== null
    ? toNum(b.available_qty, NaN)
    : (b.Stock !== undefined && b.Stock !== '' && b.Stock !== null ? toNum(b.Stock, NaN) : -1);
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
    toNum(b.priority_id ?? b._priority, 0) ?? 0,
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
  // A distributor rate sheet carries their stock; an inventory export carries the
  // pharmacy's own. Only the former may cap how much we think they can supply.
  const looksLikeInventory = (headers || []).some((h) => ['min_reorder_level', 'sales_last_30d', 'avg_daily_sales'].includes(String(h)));
  let imported = 0;
  let skipped = 0;
  for (const rawRow of rows) {
    const row = mapCanonicalRow(rawRow);
    const distName = String(row.distributor_name || fallbackDistributor || '').trim();
    const medName = String(row.medicine_name || '').trim();
    const ptr = toNum(row.ptr_rate, 0) ?? 0;
    if (!distName || !medName || ptr <= 0) {
      skipped += 1;
      continue;
    }
    upsertOfferRecord({
      distributor_name: distName,
      item_code: row.item_code || '',
      medicine_name: medName,
      pack_size: row.pack_size || '',
      mrp: toNum(row.mrp, 0) ?? 0,
      ptr_rate: ptr,
      td_pct: toNum(row.td_pct, 0) ?? 0,
      cd_pct: toNum(row.cd_pct, 0) ?? 0,
      gst_pct: toNum(row.gst_pct, 0) ?? 0,
      scheme: row.scheme || '',
      scheme_buy: row.scheme_buy,
      scheme_free: row.scheme_free,
      scheme_pct: row.scheme_pct,
      in_stock: !(String(row.in_stock) === '0' || String(row.in_stock).toLowerCase() === 'false'),
      // Rate sheets carry a "Stock" column, which the Samarth alias table maps to
      // current_stock. Leaving it there meant every imported offer looked
      // unlimited and could drain an order that the supplier only had 5 units of.
      available_qty: row.available_qty ?? (looksLikeInventory ? undefined : row.current_stock),
      notes: row.notes || 'Rate sheet upload',
    }, distMap);
    imported += 1;
  }
  if (imported === 0) {
    throw new GatewayError('No valid medicine rates were found in the uploaded sheet.', 400, 'NO_VALID_OFFERS');
  }
  return { imported, skipped };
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
  const failed = [];

  for (const dist of eligible) {
    // Deterministic PO id per (draft, distributor) so a retry after a partial
    // failure reuses the same id instead of minting a duplicate order.
    const poId = `PO-${istDateOffset(0).replace(/-/g, '')}-${crypto.createHash('sha1')
      .update(`${draftId}|${dist.distributor_name}`)
      .digest('hex').slice(0, 8).toUpperCase()}`;
    const csvFilename = `${poId}.csv`;

    const alreadySent = db.prepare("SELECT status FROM distributor_orders_log WHERE po_id = ? AND status = 'Sent'").get(poId);
    if (alreadySent) {
      skipped.push({ distributor_name: dist.distributor_name, reason: 'Already dispatched for this draft' });
      dispatched.push({ po_id: poId, distributor_name: dist.distributor_name, estimated_total_inr: dist.estimated_total_inr, already_sent: true });
      continue;
    }

    const csvContent = buildPharmarackCsv(plan, dist.distributor_name);
    fs.writeFileSync(path.join(PO_EXPORT_DIR, csvFilename), csvContent, 'utf8');
    const poCsvUrl = `http://localhost:${PORT}/api/po-sheets/${csvFilename}`;
    const itemLines = (dist.items || []).map((it, idx) => {
      const sch = it.scheme ? ` | Sch: ${it.scheme}` : '';
      const free = it.free_units ? ` (+${it.free_units} free)` : '';
      return `${idx + 1}. ${it.medicine_name} (${it.pack_size || '-'}) x *${it.order_qty}*${free} | PTR Rs.${it.ptr_rate} | TD ${it.td_pct}% CD ${it.cd_pct}%${sch}`;
    });
    const lines = [
      `*PURCHASE ORDER (${poId})*`,
      `From: *${storeName}*${profile.drug_license_no ? ` (DL: ${profile.drug_license_no})` : ''}`,
      `To: ${dist.distributor_name}`,
      '',
      ...itemLines,
      '',
      `Total Units: *${dist.total_units}*${dist.total_free_units ? ` (+${dist.total_free_units} free)` : ''}`,
      `Est. Net Payable: *Rs.${dist.estimated_total_inr}*`,
      'Please reply *CONFIRMED* / *DISPATCHED* with delivery ETA.',
    ];

    // Record the attempt BEFORE sending. A crash or a rate-limit mid-batch then
    // leaves a trace instead of a PO that went out with no log row at all.
    const logRow = db.prepare(`
      INSERT INTO distributor_orders_log (
        po_id, batch_run_id, created_at, approved_at, dispatched_at,
        distributor_id, distributor_name, distributor_whatsapp, distributor_email,
        items_json, total_items, total_units, estimated_total_inr,
        dispatch_channel, po_csv_url, status, approved_by
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'OpenWA', ?, ?, ?)
      ON CONFLICT(po_id) DO UPDATE SET
        status = excluded.status,
        dispatched_at = excluded.dispatched_at,
        items_json = excluded.items_json,
        total_units = excluded.total_units,
        estimated_total_inr = excluded.estimated_total_inr
    `);

    try {
      await openwa.sendText(dist.whatsapp_number, lines.join('\n'));
      logRow.run(
        poId, draftId, nowIstIso(), nowIstIso(), nowIstIso(),
        dist.distributor_id || 'UNMAPPED', dist.distributor_name,
        normalizePhone(dist.whatsapp_number), dist.email || '',
        JSON.stringify(dist.items || []), (dist.items || []).length,
        toNum(dist.total_units, 0) ?? 0, toNum(dist.estimated_total_inr, 0) ?? 0,
        poCsvUrl, 'Sent', triggeredBy
      );
      dispatched.push({ po_id: poId, distributor_name: dist.distributor_name, estimated_total_inr: dist.estimated_total_inr });
    } catch (err) {
      // One bad number or a tripped rate-limit must not abandon the rest of the
      // batch — the owner still needs to know exactly who did and did not get a PO.
      try {
        logRow.run(
          poId, draftId, nowIstIso(), nowIstIso(), null,
          dist.distributor_id || 'UNMAPPED', dist.distributor_name,
          normalizePhone(dist.whatsapp_number), dist.email || '',
          JSON.stringify(dist.items || []), (dist.items || []).length,
          toNum(dist.total_units, 0) ?? 0, toNum(dist.estimated_total_inr, 0) ?? 0,
          poCsvUrl, 'Failed', triggeredBy
        );
      } catch (logErr) {
        logActivity('DraftPO-Dispatch', 'error', `Could not record failed send for ${dist.distributor_name}: ${logErr.message}`);
      }
      failed.push({ distributor_name: dist.distributor_name, error: err.message });
      logActivity('DraftPO-Dispatch', 'warn', `PO ${poId} to ${dist.distributor_name} failed: ${err.message}`);
    }
  }

  let nextDraftStatus = row.status;
  if (dispatched.length > 0) {
    nextDraftStatus = (skipped.length > 0 || failed.length > 0) ? 'Partial_Dispatch' : 'Dispatched';
    db.prepare('UPDATE po_drafts SET status = ?, updated_at = ? WHERE draft_id = ?').run(nextDraftStatus, nowIstIso(), draftId);
    logActivity('DraftPO-Dispatch', 'success', `${triggeredBy}: Dispatched ${dispatched.length} lowest-cost PO(s) from ${draftId} (saved Rs.${plan.total_savings_inr}, est. profit Rs.${plan.expected_profit_inr || 0})`);
  }

  if (profile.owner_whatsapp && (dispatched.length > 0 || failed.length > 0)) {
    const ownerSummary = formatOwnerPoDispatchWhatsAppSummary(draftId, { dispatched, failed, skipped }, plan);
    try {
      await openwa.sendText(profile.owner_whatsapp, ownerSummary);
    } catch (err) {
      // Never swallow silently — the owner summary is the only record of a
      // partial dispatch reaching them.
      logActivity('DraftPO-Dispatch', 'warn', `Owner summary for ${draftId} could not be sent: ${err.message}`);
    }
  }

  if (dispatched.length === 0 && failed.length > 0) {
    if (autoMode) {
      return { ok: false, status: row.status, dispatched, skipped, failed, reason: failed[0].error };
    }
    throw new GatewayError(
      `PO could not be sent to ${failed[0].distributor_name}: ${failed[0].error}`,
      502,
      'DISPATCH_FAILED'
    );
  }

  return { ok: failed.length === 0, status: nextDraftStatus, dispatched, skipped, failed };
}

function applyPharmarackStores(stores, retailerProfile) {
  const curProfile = getProfile(true) || {};
  const preserveWhitelist = Boolean(curProfile.restrict_to_configured_distributors);
  const upsertDist = db.prepare(`
    INSERT INTO distributor_master (
      distributor_id, distributor_name, whatsapp_number, email, gstin, payment_terms,
      lead_time_days, active, pharmarack_store_id, party_code, priority
    ) VALUES (?, ?, ?, '', '', 'Pharmarack Mapped', 1, ?, ?, ?, ?)
    ON CONFLICT(distributor_id) DO UPDATE SET
      distributor_name = excluded.distributor_name,
      whatsapp_number = CASE WHEN excluded.whatsapp_number != '' THEN excluded.whatsapp_number ELSE distributor_master.whatsapp_number END,
      active = CASE WHEN ? = 1 THEN distributor_master.active ELSE 1 END,
      pharmarack_store_id = excluded.pharmarack_store_id,
      party_code = excluded.party_code,
      priority = CASE WHEN ? = 1 THEN distributor_master.priority ELSE excluded.priority END
  `);
  const mappedMap = new Map();
  let skippedNonMapped = 0;
  for (const s of (stores || [])) {
    const rawMapped = s.IsMapped ?? s.Ismapped ?? s.is_mapped ?? 0;
    const isMapped = rawMapped === true || Number(rawMapped) === 1;
    const name = String(s.StoreName || s.distributor_name || '').trim();
    const storeId = String(s.StoreId ?? s.pharmarack_store_id ?? '').trim();
    if (!name || !storeId) continue;
    if (!isMapped) {
      skippedNonMapped += 1;
      continue;
    }
    const distId = `PR-${storeId}`;
    const phone = normalizePhone(s.MobileNumber || s.whatsapp_number || '');
    const partyCode = String(s.PartyCode || '').trim();
    const priority = Number(s.Priority || 999);
    const prev = mappedMap.get(distId);
    if (prev) {
      if (partyCode && !prev.partyCodes.includes(partyCode)) prev.partyCodes.push(partyCode);
      if (priority < prev.priority) prev.priority = priority;
      if (!prev.phone && phone) prev.phone = phone;
    } else {
      mappedMap.set(distId, { distId, name, storeId, phone, partyCodes: partyCode ? [partyCode] : [], priority });
    }
  }
  const mappedIds = Array.from(mappedMap.keys());
  const defaultActiveForNew = preserveWhitelist ? 0 : 1;
  const lockFlag = preserveWhitelist ? 1 : 0;
  for (const item of mappedMap.values()) {
    const mergedPartyCode = item.partyCodes.join(' / ');
    const existingByName = db.prepare('SELECT distributor_id FROM distributor_master WHERE LOWER(distributor_name) = LOWER(?)').get(item.name);
    if (existingByName && existingByName.distributor_id !== item.distId) {
      db.prepare(`
        UPDATE distributor_master SET
          pharmarack_store_id = ?, party_code = ?,
          priority = CASE WHEN ? = 1 THEN priority ELSE ? END,
          whatsapp_number = CASE WHEN ? != '' THEN ? ELSE whatsapp_number END,
          active = CASE WHEN ? = 1 THEN active ELSE 1 END
        WHERE distributor_id = ?
      `).run(item.storeId, mergedPartyCode, lockFlag, item.priority, item.phone, item.phone, lockFlag, existingByName.distributor_id);
    } else {
      upsertDist.run(item.distId, item.name, item.phone, defaultActiveForNew, item.storeId, mergedPartyCode, item.priority, lockFlag, lockFlag);
    }
  }
  if (mappedIds.length > 0) {
    const existingPr = db.prepare("SELECT distributor_id FROM distributor_master WHERE distributor_id LIKE 'PR-%'").all();
    const mappedSet = new Set(mappedIds);
    for (const r of existingPr) {
      if (!mappedSet.has(r.distributor_id)) {
        db.prepare('UPDATE distributor_master SET active = 0 WHERE distributor_id = ?').run(r.distributor_id);
      }
    }
  }
  let profileSynced = false;
  const rp = retailerProfile && typeof retailerProfile === 'object' ? retailerProfile : null;
  if (rp && String(rp.store_name || '').trim()) {
    const cur = getProfile(true) || {};
    db.prepare(`
      UPDATE business_profile SET
        store_name = ?, owner_name = ?, owner_whatsapp = ?, pharmarack_login_phone = ?,
        drug_license_no = ?, gstin = ?, address = ?,
        only_mapped_distributors = 1, auto_dispatch_po = 0, updated_at = ?
      WHERE id = 1
    `).run(
      String(rp.store_name || cur.store_name).trim(),
      String(rp.owner_name || cur.owner_name).trim(),
      normalizePhone(cur.owner_whatsapp || rp.owner_whatsapp || ''),
      normalizePhone(rp.pharmarack_login_phone || cur.pharmarack_login_phone || ''),
      String(rp.drug_license_no || cur.drug_license_no || '').trim(),
      String(rp.gstin || cur.gstin || '').trim(),
      String(rp.address || cur.address || '').trim(),
      nowIstIso()
    );
    profileSynced = true;
  }
  logActivity('Pharmarack_Sync', 'success', `Synced ${profileSynced ? 'store profile + ' : ''}${mappedIds.length} mapped Pharmarack distributor(s) (blocked ${skippedNonMapped} non-mapped)`);
  return { profile_synced: profileSynced, mapped_synced: mappedIds.length, skipped_non_mapped: skippedNonMapped };
}

function applyPharmarackOffers(offers) {
  const distRows = db.prepare('SELECT distributor_id, distributor_name FROM distributor_master WHERE active = 1').all();
  const distMap = new Map(distRows.map((d) => [d.distributor_name.toLowerCase(), d.distributor_id]));
  let mappedCount = 0;
  let nonMappedCount = 0;
  for (const off of (offers || [])) {
    const isMapped = Number(off.is_mapped ?? off.IsMapped ?? 0) !== 0;
    if (isMapped) mappedCount += 1;
    else nonMappedCount += 1;
    upsertOfferRecord({
      ...off,
      is_mapped: isMapped ? 1 : 0,
      notes: off.notes || (isMapped ? 'Pharmarack Live (Mapped)' : 'Pharmarack Live (Non-Mapped)'),
    }, distMap);
  }
  logActivity('Pharmarack_Sync', 'success', `Synced ${mappedCount} mapped + ${nonMappedCount} non-mapped quote(s) from Pharmarack`);
  return { mapped: mappedCount, non_mapped: nonMappedCount };
}

async function regenerateDraftFromLatestExport(trigger, updateDraftId = '') {
  if (!fs.existsSync(LATEST_EXPORT_PATH)) return null;
  const parsed = await parseSpreadsheetInput({
    csv_text: fs.readFileSync(LATEST_EXPORT_PATH, 'utf8'),
    filename: 'latest_samarth_export.csv',
  });
  let resDraft;
  if (updateDraftId) {
    const distributors = db.prepare('SELECT * FROM distributor_master WHERE active = 1').all();
    const inactiveDistributors = db.prepare('SELECT distributor_name FROM distributor_master WHERE active = 0').all();
    const offers = db.prepare('SELECT * FROM distributor_offers').all();
    const medicineMappings = db.prepare('SELECT * FROM medicine_mappings').all();
    const profile = getProfile(true) || {};
    const plan = buildOptimizedPoPlan(parsed.rows, distributors, offers, {
      autoUnlockSchemes: Boolean(profile.auto_unlock_schemes),
      onlyMappedDistributors: profile.only_mapped_distributors !== false,
      inactiveDistributors,
      medicineMappings,
    });
    db.prepare(`
      UPDATE po_drafts SET
        updated_at = ?, total_units = ?, gross_total_inr = ?, net_total_inr = ?, total_savings_inr = ?, plan_json = ?
      WHERE draft_id = ?
    `).run(
      nowIstIso(),
      Number(plan.total_units || 0),
      Number(plan.gross_total_inr || 0),
      Number(plan.net_total_inr || 0),
      Number(plan.total_savings_inr || 0),
      JSON.stringify(plan),
      updateDraftId
    );
    resDraft = { draft: db.prepare('SELECT * FROM po_drafts WHERE draft_id = ?').get(updateDraftId), plan };
  } else {
    resDraft = validateAndGenerateDraftFromParsed(parsed, trigger);
  }
  const planItems = Array.isArray(resDraft.plan?.items) ? resDraft.plan.items : [];
  const unassignedItems = planItems.filter(
    (it) => it.selected_distributor_name === 'Unassigned Distributor' || it.selected_distributor_id === 'UNMAPPED',
  ).length;
  return {
    draft: resDraft.draft,
    plan: resDraft.plan,
    matched_items: planItems.length - unassignedItems,
    unassigned_items: unassignedItems,
  };
}

function collectDraftKeywords(draftRow = null) {
  const draft = draftRow || db.prepare('SELECT plan_json FROM po_drafts ORDER BY created_at DESC LIMIT 1').get();
  if (!draft) return [];
  let plan = {};
  try { plan = JSON.parse(draft.plan_json || '{}'); } catch { return []; }
  const items = Array.isArray(plan.items) ? plan.items : [];
  if (items.length === 0) return [];
  const mappings = db.prepare('SELECT samarth_key, pharmarack_product_name FROM medicine_mappings').all();
  const mapByKey = new Map(mappings.map((m) => [m.samarth_key, m.pharmarack_product_name]));
  return Array.from(new Set(items.map((it) => {
    const key = normalizeMedKey(it.medicine_name || '');
    return mapByKey.get(key) || String(it.medicine_name || '').trim();
  }).filter(Boolean)));
}

async function notifyCartReadyForDraft(openwa, draftId, b = {}) {
  const row = db.prepare('SELECT * FROM po_drafts WHERE draft_id = ?').get(draftId);
  if (!row) throw new GatewayError('Draft PO not found', 404, 'DRAFT_NOT_FOUND');
  const plan = JSON.parse(row.plan_json || '{}');
  const mappedDists = (plan.distributors || []).filter((d) => d.distributor_name !== 'Unassigned Distributor' && d.distributor_id !== 'UNMAPPED');
  const totalMappedItems = mappedDists.reduce((acc, d) => acc + (d.items || []).length, 0);
  const addedItems = Array.isArray(b.added_items) ? b.added_items : null;
  const skippedItems = Array.isArray(b.skipped_items) ? b.skipped_items : null;
  const failedItems = Array.isArray(b.failed_items) ? b.failed_items : null;
  const addedCount = b.added_count !== undefined
    ? Number(b.added_count)
    : (addedItems ? addedItems.length : totalMappedItems);
  const skippedCount = b.skipped_count !== undefined
    ? Number(b.skipped_count)
    : (skippedItems ? skippedItems.length : 0);
  const failedCount = failedItems ? failedItems.length : 0;

  const mode = b.mode === 'proposal' ? 'proposal' : 'added';
  const cartHasItems = addedCount > 0 || (skippedCount > 0 && failedCount === 0);
  if (mode === 'added' && !b.dry_run && cartHasItems) {
    db.prepare("UPDATE po_drafts SET status = 'Pharmarack_Cart_Ready', updated_at = ? WHERE draft_id = ?").run(nowIstIso(), draftId);
  }

  const profile = getProfile(true) || {};
  const summaryLines = formatCartReadySummary(plan, {
    addedCount,
    skippedCount,
    storeName: profile.store_name || 'Samarth Pharmacy',
    addedItems,
    skippedItems,
    failedItems,
    mode,
    draftId,
  });

  const targetPhone = normalizePhone(b.to || profile.owner_whatsapp || '');
  let whatsappSent = false;
  let waError = '';
  if (b.dry_run) {
    waError = 'Dry run preview — WhatsApp notification skipped.';
  } else if (!targetPhone) {
    waError = 'Owner WhatsApp number is not configured in Settings.';
  } else if (!openwa || !openwa.isLive()) {
    waError = 'WhatsApp is not connected. Scan the QR code on the WhatsApp page first.';
  } else {
    try {
      await openwa.sendText(targetPhone, summaryLines);
      whatsappSent = true;
    } catch (err) {
      waError = err.message;
      logActivity('PharmarackCart', 'warn', `Cart ready WhatsApp notify failed: ${err.message}`);
    }
  }
  if (!b.dry_run) {
    logActivity('PharmarackCart', whatsappSent ? 'success' : 'warn', `Option A Cart Ready for ${draftId}: ${addedCount} added, ${skippedCount} skipped, ${failedCount} failed; WA=${whatsappSent ? `sent to ${targetPhone}` : (waError || 'not sent')}`);
  }
  return {
    ok: true,
    draft: db.prepare('SELECT * FROM po_drafts WHERE draft_id = ?').get(draftId),
    whatsapp_sent: whatsappSent,
    target_phone: targetPhone,
    wa_error: waError,
    summary_text: summaryLines,
  };
}

let optionAPipelineRunning = false;

function getMappedStoreIdsFromDb() {
  const rows = db.prepare("SELECT pharmarack_store_id FROM distributor_master WHERE active = 1 AND COALESCE(pharmarack_store_id, '') != ''").all();
  return Array.from(new Set(
    rows.map((r) => Number(r.pharmarack_store_id)).filter((n) => Number.isFinite(n) && n > 0),
  ));
}

function upsertMedicineMapping({ samarthName, pharmarackProductCode = '', pharmarackProductName = '', packSize = '' }) {
  const cleanSamarth = String(samarthName || '').trim();
  const cleanCode = String(pharmarackProductCode || '').trim();
  const cleanPrName = String(pharmarackProductName || '').trim();
  if (!cleanSamarth || (!cleanCode && !cleanPrName)) return null;
  const samarthKey = normalizeMedKey(cleanSamarth);
  const mapId = `MAP-${crypto.createHash('sha1').update(samarthKey).digest('hex').slice(0, 8).toUpperCase()}`;
  db.prepare(`
    INSERT INTO medicine_mappings (mapping_id, samarth_key, samarth_name, pharmarack_product_code, pharmarack_product_name, pack_size, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(samarth_key) DO UPDATE SET
      samarth_name = excluded.samarth_name,
      pharmarack_product_code = excluded.pharmarack_product_code,
      pharmarack_product_name = excluded.pharmarack_product_name,
      pack_size = excluded.pack_size,
      updated_at = excluded.updated_at
  `).run(mapId, samarthKey, cleanSamarth, cleanCode, cleanPrName, String(packSize || '').trim(), nowIstIso());
  return db.prepare('SELECT * FROM medicine_mappings WHERE mapping_id = ?').get(mapId);
}

/**
 * Automatically disambiguate unassigned Samarth items by checking what exact SKU
 * the retailer actually bought in past Pharmarack orders (e.g. "LIPICURE AS 75MG" ->
 * "LIPICURE-AS 10/75 CAP 10"). Learns confirmed consensus into medicine_mappings so
 * subsequent orders resolve in 0ms locally with zero skips.
 */
async function resolveUnassignedFromOrderHistory(plan, { mappedStoreIds = [] } = {}) {
  const items = Array.isArray(plan?.items) ? plan.items : [];
  const unassigned = items.filter((it) => it.selected_distributor_name === 'Unassigned Distributor' || it.selected_distributor_id === 'UNMAPPED');
  if (unassigned.length === 0 || typeof pharmarack.findHistoricalProductMatches !== 'function') {
    return { resolvedCount: 0, learned: [] };
  }

  const learned = [];
  const collectedOffers = [];
  const seenMedKeys = new Set();

  for (const it of unassigned) {
    const medName = String(it.medicine_name || '').trim();
    const medKey = normalizeMedKey(medName);
    if (!medKey || seenMedKeys.has(medKey)) continue;
    seenMedKeys.add(medKey);

    let hist;
    try {
      hist = await pharmarack.findHistoricalProductMatches(medName);
    } catch (err) {
      if (err && err.code === 'PR_EXPIRED') throw err;
      continue;
    }
    const candidates = Array.isArray(hist?.candidates) ? hist.candidates : [];
    if (candidates.length === 0) continue;

    const aDesc = parseMedDescriptor(medName, it.pack_size);
    const compatible = [];
    for (const c of candidates) {
      const refName = c.master_product_name || c.store_product_name;
      if (!refName) continue;
      const bDesc = parseMedDescriptor(refName, c.pack_size);
      if (!sameBrandTokens(aDesc, bDesc)) continue;
      if (aDesc.modifiers.join('|') !== bDesc.modifiers.join('|')) continue;
      if (aDesc.form && bDesc.form && aDesc.form !== bDesc.form
        && !(isOralSolidForm(aDesc.form) && isOralSolidForm(bDesc.form))) continue;
      if (!strengthsSubset(aDesc, bDesc)) continue;
      const sig = bDesc.strengths.join('/');
      if (!sig && bDesc.strengths.length === 0 && c.master_product_name === '') continue;
      compatible.push({ ...c, _bDesc: bDesc, _sig: sig });
    }
    if (compatible.length === 0) continue;

    // Prefer bouncedItems that carry Pharmarack's canonical MasterProductName so
    // underspecified invoiced aliases ("LIPICURE AS 75") never dilute "10/75" vs "40/75".
    const withMaster = compatible.filter((c) => Boolean(c.master_product_name));
    const votingPool = withMaster.length > 0 ? withMaster : compatible;

    // Group compatible historical purchases by strength signature; trust only strong consensus.
    const counts = new Map();
    for (const c of votingPool) {
      const key = `${c._sig}|${c._bDesc.modifiers.join('|')}`;
      if (!counts.has(key)) counts.set(key, { count: 0, sample: c });
      counts.get(key).count += 1;
      if (!counts.get(key).sample.master_product_name && c.master_product_name) {
        counts.get(key).sample = c;
      }
    }
    const ranked = Array.from(counts.values()).sort((x, y) => y.count - x.count);
    const totalWeight = ranked.reduce((acc, r) => acc + r.count, 0);
    const winner = ranked[0];
    if (!winner || totalWeight <= 0 || (winner.count / totalWeight) < 0.7) continue;

    const sample = winner.sample;
    let resolvedName = sample.master_product_name || sample.store_product_name;
    let resolvedCode = sample.product_code || '';

    // Recover canonical mapped ProductName from ElasticSearch so ALL mapped distributors compete cleanly.
    const lookupTerms = [];
    if (sample.master_product_name) {
      lookupTerms.push({ term: sample.master_product_name, stores: mappedStoreIds });
    }
    if (!sample.master_product_name && sample.store_product_name) {
      lookupTerms.push({
        term: sample.store_product_name,
        stores: sample.store_id ? [Number(sample.store_id)] : mappedStoreIds,
      });
    }

    for (const q of lookupTerms) {
      try {
        const res = await pharmarack.searchQuotes([q.term], { mappedStoreIds: q.stores });
        const offers = Array.isArray(res?.offers) ? res.offers : [];
        if (offers.length === 0) continue;
        collectedOffers.push(...offers);
        const exactByCode = offers.find((o) => (
          resolvedCode && String(o.ProductCode || '').trim() === resolvedCode
          && (!q.stores.length || q.stores.includes(Number(o.StoreId)))
        ));
        const exactByPtr = !exactByCode && sample.ptr_rate > 0
          ? offers.find((o) => (
            Math.abs(Number(o.PTR || 0) - sample.ptr_rate) <= Math.max(0.5, sample.ptr_rate * 0.03)
            && strengthsSubset(aDesc, parseMedDescriptor(o.ProductName, o.Packing))
          ))
          : null;
        const bestMatch = exactByCode || exactByPtr || offers.find((o) => (
          Number(o.IsMapped ?? 1) !== 0
          && parseMedDescriptor(o.ProductName, o.Packing).strengths.join('/') === sample._sig
          && sameBrandTokens(aDesc, parseMedDescriptor(o.ProductName, o.Packing))
        ));
        if (bestMatch && bestMatch.ProductName) {
          resolvedName = String(bestMatch.ProductName).trim();
          if (bestMatch.ProductCode) resolvedCode = String(bestMatch.ProductCode).trim();
          // If narrowed to single store earlier, also pull offers from all mapped stores under resolvedName
          if (q.stores.length === 1 && mappedStoreIds.length > 1) {
            const allStoreRes = await pharmarack.searchQuotes([resolvedName], { mappedStoreIds });
            if (Array.isArray(allStoreRes?.offers)) collectedOffers.push(...allStoreRes.offers);
          }
          break;
        }
      } catch (err) {
        if (err && err.code === 'PR_EXPIRED') throw err;
      }
    }

    if (resolvedName) {
      const saved = upsertMedicineMapping({
        samarthName: medName,
        pharmarackProductCode: resolvedCode,
        pharmarackProductName: resolvedName,
        packSize: it.pack_size || sample.pack_size || '',
      });
      if (saved) {
        learned.push({ samarth: medName, pharmarack: resolvedName, orders_matched: compatible.length });
        logActivity('MedicineMapping', 'success', `Auto-learned from Pharmarack Order History: "${medName}" -> "${resolvedName}"`);
      }
    }
  }

  if (collectedOffers.length > 0) applyPharmarackOffers(collectedOffers);
  return { resolvedCount: learned.length, learned };
}

function areSameMedicineForCart(planItem, cartItem) {
  const planCode = String(planItem?.pharmarack_product_code || '').trim();
  const cartCode = String(cartItem?.product_code || '').trim();
  const planStore = String(planItem?.pharmarack_store_id || '').trim();
  const cartStore = String(cartItem?.store_id || '').trim();
  if (planCode && cartCode && planCode === cartCode && (!planStore || !cartStore || planStore === cartStore)) {
    return true;
  }
  const primaryPlanName = String(planItem?.selected_product_name || planItem?.medicine_name || '').trim();
  const planNames = Array.from(new Set([primaryPlanName, String(planItem?.medicine_name || '').trim()].filter(Boolean)));
  const cartNames = [cartItem?.product_name, cartItem?.store_product_name].map((s) => String(s || '').trim()).filter(Boolean);
  for (const pn of planNames) {
    const pk = normalizeMedKey(pn);
    const a = parseMedDescriptor(pn, planItem?.offer_pack_size || planItem?.pack_size || '');
    for (const cn of cartNames) {
      if (pk && pk === normalizeMedKey(cn)) return true;
      const b = parseMedDescriptor(cn, cartItem?.pack_size || '');
      if (!sameBrandTokens(a, b)) continue;
      if (a.modifiers.join('|') !== b.modifiers.join('|')) continue;
      const formsCompatible = !a.form || !b.form || a.form === b.form || (isOralSolidForm(a.form) && isOralSolidForm(b.form));
      if (!formsCompatible) continue;
      if (a.strengths.length === 0 || b.strengths.length === 0) {
        if (a.strengths.length === b.strengths.length) return true;
        continue;
      }
      if (a.strengths.join('/') === b.strengths.join('/') || strengthsSubset(a, b) || strengthsSubset(b, a)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Full server-side Option A flow (zero open Pharmarack tab needed):
 * sync mapped stores -> fetch live quotes -> regenerate draft -> add winners to cart -> notify owner.
 * Never places or submits a final order.
 */
async function runOptionAPipeline({
  openwa = null,
  draftId = '',
  withStores = true,
  withQuotes = true,
  updateDraftInPlace = false,
  addToCart = true,
  selectedDistributors = null,
  trigger = 'Pharmarack Direct',
} = {}) {
  // ponytail: single-process mutex prevents overlapping watcher/UI runs from double-adding cart items
  if (optionAPipelineRunning) {
    throw new GatewayError('Pharmarack Option A sync is already running', 409, 'PR_BUSY');
  }
  optionAPipelineRunning = true;
  try {
    const targetDraft = draftId
      ? db.prepare('SELECT * FROM po_drafts WHERE draft_id = ?').get(draftId)
      : db.prepare('SELECT * FROM po_drafts ORDER BY created_at DESC LIMIT 1').get();
    if (!targetDraft) {
      throw new GatewayError('No Draft PO found. Upload a Samarth CSV first.', 400, 'NO_DRAFT');
    }

    const basePlan = JSON.parse(targetDraft.plan_json || '{}');
    const keywords = collectDraftKeywords(targetDraft);
    if (keywords.length === 0) {
      throw new GatewayError(`Draft ${targetDraft.draft_id} has no low-stock items.`, 400, 'NO_LOW_STOCK_ITEMS');
    }

    let storesResult = null;
    if (withStores) {
      const storeData = await pharmarack.syncMappedStores();
      storesResult = applyPharmarackStores(storeData.stores, storeData.profile);
    }

    const mappedStoreIds = getMappedStoreIdsFromDb();
    let offersResult = null;
    let draftResult = null;
    if (withQuotes) {
      const search = await pharmarack.searchQuotes(keywords, { mappedStoreIds });
      offersResult = applyPharmarackOffers(search.offers);
      draftResult = await regenerateDraftFromLatestExport(trigger, updateDraftInPlace ? targetDraft.draft_id : '');
      if (draftResult && draftResult.unassigned_items > 0) {
        const histRes = await resolveUnassignedFromOrderHistory(draftResult.plan, { mappedStoreIds });
        if (histRes.resolvedCount > 0) {
          draftResult = await regenerateDraftFromLatestExport(
            trigger,
            updateDraftInPlace ? targetDraft.draft_id : (draftResult.draft?.draft_id || ''),
          );
        }
      }
    }

    const finalDraft = draftResult?.draft || targetDraft;
    const finalPlan = draftResult?.plan || basePlan;
    const allItems = Array.isArray(finalPlan.items) ? finalPlan.items : [];
    const selectedSet = Array.isArray(selectedDistributors) && selectedDistributors.length > 0
      ? new Set(selectedDistributors.map((d) => String(d || '').trim().toLowerCase()))
      : null;
    const itemsToPush = selectedSet
      ? allItems.filter((it) => selectedSet.has(String(it.selected_distributor_name || '').trim().toLowerCase()))
      : allItems;

    // Cross-distributor duplicate filter: if a product is already sitting in ANY
    // distributor's Pharmarack cart (e.g. already added under Chimanlal), do not
    // propose or add it again under a second distributor.
    const liveCart = typeof pharmarack.getCartItems === 'function'
      ? await pharmarack.getCartItems().catch(() => null)
      : null;
    const cartExistingItems = Array.isArray(liveCart?.items) ? liveCart.items : [];
    const alreadyInCartSkipped = [];
    const filteredToPush = [];
    for (const it of itemsToPush) {
      const hit = cartExistingItems.find((ci) => areSameMedicineForCart(it, ci));
      if (hit) {
        alreadyInCartSkipped.push({
          medicine_name: it.medicine_name,
          reason: `Already in ${hit.store_name || 'Pharmarack'} cart (qty ${hit.quantity}) — duplicate skipped`,
        });
      } else {
        filteredToPush.push(it);
      }
    }

    if (!addToCart) {
      pharmarack.markSynced();
      const mapped = filteredToPush.filter((i) => i.selected_distributor_name !== 'Unassigned Distributor' && i.is_mapped !== false);
      const unmapped = filteredToPush.filter((i) => i.selected_distributor_name === 'Unassigned Distributor' || i.is_mapped === false);
      const allSkipped = [
        ...alreadyInCartSkipped,
        ...unmapped.map((i) => ({ medicine_name: i.medicine_name, reason: 'Needs 1-time SKU mapping' })),
      ];
      const notifyRes = await notifyCartReadyForDraft(openwa, finalDraft.draft_id, {
        mode: 'proposal',
        added_count: mapped.length,
        skipped_count: allSkipped.length,
        added_items: mapped.map((i) => ({ line_id: i.line_id, distributor: i.selected_distributor_name, medicine_name: i.medicine_name })),
        skipped_items: allSkipped,
      });
      return {
        ok: true,
        mode: 'proposal',
        via_tab: false,
        draft_id: finalDraft.draft_id,
        draft: notifyRes.draft || finalDraft,
        plan: finalPlan,
        mapped_stores: storesResult ? storesResult.mapped_synced : 0,
        matched_items: mapped.length,
        unassigned_items: unmapped.length,
        offers_synced: offersResult ? (offersResult.mapped + offersResult.non_mapped) : 0,
        added_count: 0,
        skipped_count: allSkipped.length,
        failed_count: 0,
        whatsapp_sent: Boolean(notifyRes.whatsapp_sent),
        wa_error: notifyRes.wa_error || '',
        added: [],
        skipped: allSkipped,
        errors: [],
      };
    }

    const cartRes = await pharmarack.addToCart(filteredToPush, { isSameProductFn: areSameMedicineForCart });
    pharmarack.markSynced();

    const combinedSkipped = [...alreadyInCartSkipped, ...cartRes.skipped];
    const notifyRes = await notifyCartReadyForDraft(openwa, finalDraft.draft_id, {
      mode: 'added',
      added_count: cartRes.added.length,
      skipped_count: combinedSkipped.length,
      added_items: cartRes.added,
      skipped_items: combinedSkipped,
      failed_items: cartRes.errors,
    });

    return {
      ok: true,
      mode: 'added',
      via_tab: false,
      draft_id: finalDraft.draft_id,
      draft: notifyRes.draft || finalDraft,
      plan: finalPlan,
      mapped_stores: storesResult ? storesResult.mapped_synced : 0,
      matched_items: draftResult ? draftResult.matched_items : allItems.filter((i) => i.selected_distributor_name !== 'Unassigned Distributor').length,
      unassigned_items: draftResult ? draftResult.unassigned_items : 0,
      offers_synced: offersResult ? (offersResult.mapped + offersResult.non_mapped) : 0,
      added_count: cartRes.added.length,
      skipped_count: combinedSkipped.length,
      failed_count: cartRes.errors.length,
      whatsapp_sent: Boolean(notifyRes.whatsapp_sent),
      wa_error: notifyRes.wa_error || '',
      added: cartRes.added,
      skipped: combinedSkipped,
      errors: cartRes.errors,
    };
  } finally {
    optionAPipelineRunning = false;
  }
}

async function handleOwnerWhatsAppCommand(openwa, { text = '', senderPhone = '', replyTarget = '' } = {}) {
  const raw = String(text || '').trim();
  if (!raw) return { handled: false, reason: 'EMPTY' };

  const profile = getProfile(true) || {};
  const target = replyTarget || normalizePhone(senderPhone || profile.owner_whatsapp || '');
  const reply = async (msg) => {
    if (target && openwa && openwa.isLive()) {
      await openwa.sendText(target, msg).catch(() => {});
    }
    return msg;
  };

  const upper = raw.toUpperCase();
  const isStatus = /^(STATUS|DRAFT|LATEST|PLAN|HELP|\?)$/i.test(upper);
  const isCancel = /^(CANCEL|SKIP|NO|STOP|0|ABORT)$/i.test(upper);
  const addMatch = upper.match(/^(?:ADD|CART|YES|CONFIRM|OK)(?:\s+(.+))?$/i);
  if (!isStatus && !isCancel && !addMatch) {
    return { handled: false, reason: 'UNRECOGNIZED' };
  }

  const draftQuery = isCancel
    ? "SELECT * FROM po_drafts WHERE status IN ('Draft', 'Saved') ORDER BY created_at DESC LIMIT 1"
    : "SELECT * FROM po_drafts WHERE status IN ('Draft', 'Saved', 'Pharmarack_Cart_Ready') ORDER BY created_at DESC LIMIT 1";
  const draft = db.prepare(draftQuery).get();
  if (!draft) {
    const msg = 'No pending Order Draft found right now. Export or upload a Samarth file first.';
    await reply(msg);
    return { handled: true, action: 'no_draft', message: msg };
  }

  if (isCancel) {
    db.prepare("UPDATE po_drafts SET status = 'Cancelled', updated_at = ? WHERE draft_id = ?").run(nowIstIso(), draft.draft_id);
    logActivity('WhatsAppOwner', 'info', `Owner cancelled draft ${draft.draft_id} via WhatsApp`);
    const msg = `Cancelled draft *${draft.draft_id}*. No items were added to Pharmarack Cart.`;
    await reply(msg);
    return { handled: true, action: 'cancelled', draft_id: draft.draft_id, message: msg };
  }

  const plan = JSON.parse(draft.plan_json || '{}');
  const mappedDists = (plan.distributors || []).filter((d) => d.distributor_name !== 'Unassigned Distributor' && d.distributor_id !== 'UNMAPPED');

  if (isStatus) {
    const allItems = Array.isArray(plan.items) ? plan.items : [];
    const mapped = allItems.filter((i) => i.selected_distributor_name !== 'Unassigned Distributor' && i.is_mapped !== false);
    const unmapped = allItems.filter((i) => i.selected_distributor_name === 'Unassigned Distributor' || i.is_mapped === false);
    const res = await notifyCartReadyForDraft(openwa, draft.draft_id, {
      mode: 'proposal',
      to: target,
      added_count: mapped.length,
      skipped_count: unmapped.length,
      added_items: mapped.map((i) => ({ line_id: i.line_id, distributor: i.selected_distributor_name, medicine_name: i.medicine_name })),
      skipped_items: unmapped.map((i) => ({ medicine_name: i.medicine_name, reason: 'Needs 1-time SKU mapping' })),
    });
    return { handled: true, action: 'status', draft_id: draft.draft_id, whatsapp_sent: res.whatsapp_sent, summary_text: res.summary_text };
  }

  const selectorRaw = String((addMatch && addMatch[1]) || '').trim();
  let selectedDistributors = null;
  if (selectorRaw && !/^(ALL|EVERY|FULL)$/i.test(selectorRaw)) {
    const tokens = selectorRaw.split(/[\s,;]+/).filter(Boolean);
    const chosen = new Set();
    for (const tok of tokens) {
      if (/^\d+$/.test(tok)) {
        const idx = Number(tok) - 1;
        if (idx >= 0 && idx < mappedDists.length) chosen.add(mappedDists[idx].distributor_name);
      } else {
        const low = tok.toLowerCase();
        for (const d of mappedDists) {
          if (d.distributor_name.toLowerCase().includes(low)) chosen.add(d.distributor_name);
        }
      }
    }
    if (chosen.size === 0) {
      const msg = `Could not match "${selectorRaw}" to distributor #1-${mappedDists.length} in *${draft.draft_id}*. Reply *ADD* for all, or e.g. *ADD 1,2*.`;
      await reply(msg);
      return { handled: true, action: 'invalid_selection', draft_id: draft.draft_id, message: msg };
    }
    selectedDistributors = Array.from(chosen);
  }

  const items = Array.isArray(plan.items) ? plan.items : [];
  const hasPrIds = items.some((i) => i.pharmarack_store_id && i.pharmarack_product_code);
  try {
    const res = await runOptionAPipeline({
      openwa,
      draftId: draft.draft_id,
      withStores: !hasPrIds,
      withQuotes: !hasPrIds,
      addToCart: true,
      selectedDistributors,
      trigger: 'WhatsApp Owner Reply',
    });
    logActivity('WhatsAppOwner', 'success', `Owner triggered Cart Add for ${draft.draft_id} (${selectedDistributors ? selectedDistributors.join(', ') : 'ALL'}): ${res.added_count} added`);
    return { handled: true, action: 'added_to_cart', ...res };
  } catch (err) {
    logActivity('WhatsAppOwner', 'warn', `Owner WhatsApp Cart Add failed for ${draft.draft_id}: ${err.message}`);
    await reply(`Could not add *${draft.draft_id}* to Pharmarack Cart: ${err.message}`);
    return { handled: true, action: 'error', draft_id: draft.draft_id, error: err.message };
  }
}

async function maybeAutoDispatchDraft(openwa, draft, plan, triggerSource = 'Auto-Procurement') {
  const profile = getProfile(true) || {};
  if (!plan || !Array.isArray(plan.items) || plan.items.length === 0) {
    return { triggered: false, reason: 'NO_LOW_STOCK_ITEMS', dispatched: [], skipped: [] };
  }
  if (profile.auto_dispatch_po) {
    if (!Array.isArray(plan.distributors) || plan.distributors.length === 0) {
      return { triggered: false, reason: 'NO_LOW_STOCK_ITEMS', dispatched: [], skipped: [] };
    }
    try {
      const res = await dispatchDraftToDistributors(openwa, draft.draft_id, { triggeredBy: triggerSource, autoMode: true });
      return { triggered: true, mode: 'whatsapp', ...res };
    } catch (err) {
      logActivity('DraftPO-Auto', 'warn', `Auto-dispatch failed for ${draft.draft_id}: ${err.message}`);
      return { triggered: true, mode: 'whatsapp', ok: false, dispatched: [], skipped: [], reason: err.message };
    }
  }
  if (!profile.workflow2_enabled || !pharmarack.getStatus().connected) {
    return { triggered: false, reason: 'AUTO_DISPATCH_DISABLED', dispatched: [], skipped: [] };
  }
  const askViaWhatsApp = Boolean(openwa && openwa.isLive() && profile.owner_whatsapp);
  try {
    const res = await runOptionAPipeline({
      openwa,
      draftId: draft.draft_id,
      withStores: true,
      withQuotes: true,
      updateDraftInPlace: true,
      addToCart: !askViaWhatsApp,
      trigger: triggerSource,
    });
    logActivity('PharmarackCart-Auto', 'success', `${triggerSource}: Option A ${askViaWhatsApp ? 'Options Sent' : 'Cart Ready'} (matched=${res.matched_items}, added=${res.added_count}, WA=${res.whatsapp_sent})`);
    return { triggered: true, mode: 'pharmarack_option_a', ...res, dispatched: [], skipped: res.skipped };
  } catch (err) {
    logActivity('PharmarackCart-Auto', 'warn', `Auto Option A failed for ${draft.draft_id}: ${err.message}`);
    return { triggered: true, mode: 'pharmarack_option_a', ok: false, dispatched: [], skipped: [], reason: err.message };
  }
}

let folderScanRunning = false;

async function scanSamarthExportFolder({ force = false, openwa = null } = {}) {
  // The 30-second watcher, the evening schedule and a manual "Scan now" can all
  // fire at once. Without a guard two scans pass the dedupe check together and
  // produce duplicate drafts — and, with auto-dispatch on, duplicate POs.
  if (folderScanRunning) {
    return { scanned: false, processed: false, reason: 'A folder scan is already running' };
  }
  folderScanRunning = true;
  try {
    return await runFolderScan({ force, openwa });
  } finally {
    folderScanRunning = false;
  }
}

async function runFolderScan({ force, openwa }) {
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
      try {
        const st = fs.statSync(full);
        return { name: f, full, mtimeMs: st.mtimeMs, size: st.size };
      } catch {
        return null;
      }
    })
    .filter((f) => f && f.size > 0)
    .sort((a, b) => b.mtimeMs - a.mtimeMs);

  if (files.length === 0) {
    return { scanned: true, processed: false, reason: 'No CSV or XLSX files found in export folder' };
  }
  const latest = files[0];
  const fileKey = `${latest.full}::${Math.floor(latest.mtimeMs)}`;
  if (!force && profile.last_watched_export_key === fileKey) {
    return { scanned: true, processed: false, file: latest.name, reason: 'Already processed latest file' };
  }

  let buf;
  try {
    const before = fs.statSync(latest.full);
    buf = fs.readFileSync(latest.full);
    // Excel may still be writing. A file that changed size while we read it is
    // not ready — come back on the next tick rather than parse a truncated CSV.
    if (buf.length !== before.size || before.size !== latest.size) {
      return { scanned: true, processed: false, file: latest.name, reason: 'File is still being written, will retry' };
    }
  } catch (err) {
    return { scanned: true, processed: false, file: latest.name, reason: `Could not read file: ${err.message}` };
  }

  try {
    const parsed = await parseSpreadsheetInput({ file_base64: buf.toString('base64'), filename: latest.name });
    const { draft, plan } = validateAndGenerateDraftFromParsed(parsed, `Auto-Watch: ${latest.name}`);
    db.prepare('UPDATE business_profile SET last_watched_export_key = ?, updated_at = ? WHERE id = 1')
      .run(fileKey, nowIstIso());
    logActivity('SamarthFolderWatch', 'success', `Auto-generated Draft ${draft.draft_id} from ${latest.name} (${plan.low_stock_items_count} low-stock items, saved Rs.${plan.total_savings_inr})`);
    const autoDispatch = await maybeAutoDispatchDraft(openwa, draft, plan, `Auto-Watch: ${latest.name}`);
    return { scanned: true, processed: true, file: latest.name, draft, plan, auto_dispatch: autoDispatch };
  } catch (err) {
    // A legacy .xls or a corrupt file used to throw before the key was written,
    // so the watcher re-read the same broken file every 30 seconds and never
    // looked at anything else again. Record it as seen (re-saving changes the
    // mtime and it will be retried) and keep the watcher alive.
    try {
      db.prepare('UPDATE business_profile SET last_watched_export_key = ?, updated_at = ? WHERE id = 1')
        .run(fileKey, nowIstIso());
    } catch { /* profile update is best-effort here */ }
    logActivity('SamarthFolderWatch', 'error', `Skipped ${latest.name}: ${err.message}`);
    return { scanned: true, processed: false, file: latest.name, reason: `Could not process ${latest.name}: ${err.message}` };
  }
}

module.exports = {
  round2,
  toNum,
  clampPct,
  normalizeMedKey,
  csvEscape,
  parseMedDescriptor,
  scoreMedicineMatch,
  SAMARTH_HEADER_ALIASES,
  parseSpreadsheetInput,
  parseCsvRecords,
  parseSchemeSpec,
  computeOfferEffectiveCost,
  buildOptimizedPoPlan,
  recalculateDraftPlan,
  buildPharmarackCsv,
  buildDraftXlsxBuffer,
  formatOwnerPoDispatchWhatsAppSummary,
  formatCartReadySummary,
  savePoDraft,
  validateAndGenerateDraftFromParsed,
  validateAndGenerateDraftFromCsv,
  upsertOfferRecord,
  importOffersFromParsed,
  dispatchDraftToDistributors,
  maybeAutoDispatchDraft,
  scanSamarthExportFolder,
  applyPharmarackStores,
  applyPharmarackOffers,
  regenerateDraftFromLatestExport,
  collectDraftKeywords,
  notifyCartReadyForDraft,
  runOptionAPipeline,
  getMappedStoreIdsFromDb,
  upsertMedicineMapping,
  resolveUnassignedFromOrderHistory,
  areSameMedicineForCart,
  handleOwnerWhatsAppCommand,
};
