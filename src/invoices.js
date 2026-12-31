'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const { ImapFlow } = require('imapflow');
const { simpleParser } = require('mailparser');
const {
  PORT,
  ROOT_DIR,
  INVOICE_EXPORT_DIR,
  LATEST_EXPORT_PATH,
  GatewayError,
  nowIstIso,
  normalizePhone,
  toChatId,
} = require('./config');
const { db, logActivity, getProfile } = require('./db');
const pharmarack = require('./pharmarack');
const {
  round2,
  toNum,
  normalizeMedKey,
  csvEscape,
  scoreMedicineMatch,
  parseSpreadsheetInput,
} = require('./procurement');

const EBILL_CANONICAL_COLUMNS = [
  'billno', 'billdate', 'srno', 'itemcode', 'itemdescription', 'packing', 'manf', 'companyname',
  'batchno', 'expdt', 'rate', 'mrp', 'itemvalue', 'qnty', 'free', 'scheme', 'cd', 'disc',
  'cnno', 'cnamount', 'add', 'netamt', 'upc', 'duedate', 'ptr', 'sgstper', 'sgstamt',
  'cgstper', 'cgstamt', 'igstper', 'igstamt', 'cessper', 'cessamt', 'hsncode', 'gstin', 'ewbno', 'pts',
];

const INVOICE_HEADER_ALIASES = {
  billno: 'billno', bill_no: 'billno', bill_number: 'billno', invno: 'billno', inv_no: 'billno', invoice_no: 'billno', invoiceno: 'billno', invoice_number: 'billno',
  billdate: 'billdate', bill_date: 'billdate', invdate: 'billdate', inv_date: 'billdate', invoice_date: 'billdate', date: 'billdate',
  srno: 'srno', sr_no: 'srno', sno: 'srno', sl_no: 'srno',
  itemcode: 'itemcode', item_code: 'itemcode', prodcode: 'itemcode', prod_code: 'itemcode', product_code: 'itemcode', prcode: 'itemcode', code: 'itemcode', sku: 'itemcode',
  itemdescription: 'itemdescription', item_description: 'itemdescription', item_name: 'itemdescription', itemname: 'itemdescription', product_name: 'itemdescription', productdesc: 'itemdescription', pitemname: 'itemdescription', medicine_name: 'itemdescription', medicine: 'itemdescription', description: 'itemdescription',
  packing: 'packing', pack: 'packing', pack_size: 'packing', packsize: 'packing', ppack: 'packing',
  manf: 'manf', mfg: 'manf', mfr: 'manf', manufacturer: 'manf', mfgrnick: 'manf',
  companyname: 'companyname', company_name: 'companyname', company: 'companyname',
  batchno: 'batchno', batch_no: 'batchno', batch: 'batchno', batch_number: 'batchno',
  expdt: 'expdt', exp_dt: 'expdt', expdate: 'expdt', exp_date: 'expdt', expiry: 'expdt', expiry_date: 'expdt', exp: 'expdt',
  rate: 'rate', ptr_rate: 'rate', pur_rate: 'rate', purchase_rate: 'rate', gross_price: 'rate', rlp: 'rate',
  mrp: 'mrp',
  itemvalue: 'itemvalue', item_value: 'itemvalue', taxable: 'itemvalue', taxable_amt: 'itemvalue', taxable_value: 'itemvalue', amount: 'itemvalue', gross_amt: 'itemvalue', gross_amount: 'itemvalue', grsamt: 'itemvalue',
  qnty: 'qnty', qty: 'qnty', order_qty: 'qnty', quantity: 'qnty', billed_qty: 'qnty',
  free: 'free', free_qty: 'free', freeqty: 'free',
  scheme: 'scheme', offer: 'scheme', schper: 'scheme', scheme_amount: 'scheme_amount', schqtyadjinamt: 'scheme_amount',
  cd: 'cd', cd_per: 'cd', cd_pct: 'cd', cdper: 'cd', cash_disc: 'cd', discount_: 'cd',
  disc: 'disc', disc_amt: 'disc', discount: 'disc', discamt: 'disc', discount_amount: 'disc',
  cnno: 'cnno', cn_no: 'cnno',
  cnamount: 'cnamount', cn_amount: 'cnamount', cnote: 'cnamount',
  add: 'add', add_amt: 'add',
  netamt: 'netamt', net_amt: 'netamt', net_amount: 'netamt', bill_amount: 'netamt', grand_total: 'netamt', total_amount: 'netamt', line_net_amount: 'netamt', invamt: 'netamt',
  upc: 'upc', ean_code: 'upc', barcode: 'upc',
  duedate: 'duedate', due_date: 'duedate',
  ptr: 'ptr',
  sgstper: 'sgstper', sgst_per: 'sgstper', sgst_pct: 'sgstper', sgst_: 'sgstper',
  sgstamt: 'sgstamt', sgst_amt: 'sgstamt', sgst_amount: 'sgstamt',
  cgstper: 'cgstper', cgst_per: 'cgstper', cgst_pct: 'cgstper', cgst_: 'cgstper',
  cgstamt: 'cgstamt', cgst_amt: 'cgstamt', cgst_amount: 'cgstamt',
  igstper: 'igstper', igst_per: 'igstper', igst_pct: 'igstper', igst_: 'igstper',
  igstamt: 'igstamt', igst_amt: 'igstamt', igst_amount: 'igstamt',
  cessper: 'cessper', cess_per: 'cessper', gccessper: 'cessper',
  cessamt: 'cessamt', cess_amt: 'cessamt', gccessamt: 'cessamt',
  hsncode: 'hsncode', hsn_code: 'hsncode', hsn: 'hsncode',
  gstin: 'gstin', supplier_gstin: 'gstin', party_gstin: 'gstin', dist_gstin: 'gstin', gst_no: 'gstin', distributor_gstn: 'gstin', distributor_gstin: 'gstin', vgstin: 'gstin',
  ewbno: 'ewbno', ewb_no: 'ewbno', ewbn: 'ewbno',
  pts: 'pts',
  supplier_name: 'supplier_name', distributor_name: 'supplier_name', party_name: 'supplier_name', stockist: 'supplier_name', vendor: 'supplier_name',
};

const MONTH_MAP = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
  jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
};

/** Parse Indian pharmacy dates cleanly without US MM/DD locale flipping. */
function parseInvoiceDate(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;

  // Handle C G Marketing / Excel timestamp strings like "02/18/2028 12:00:00 AM"
  const mTime = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})\s+\d{1,2}:\d{2}:\d{2}(?:\s*[AP]M)?$/i);
  if (mTime) {
    let p1 = Number(mTime[1]);
    let p2 = Number(mTime[2]);
    const year = Number(mTime[3]);
    const [month, day] = p2 > 12 ? [p1, p2] : (p1 > 12 ? [p2, p1] : [p1, p2]);
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      return new Date(Date.UTC(year, month - 1, day));
    }
  }

  let m = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})$/);
  if (m) {
    const day = Number(m[1]);
    const month = Number(m[2]);
    let year = Number(m[3]);
    if (year < 100) year += 2000;
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      return new Date(Date.UTC(year, month - 1, day));
    }
  }

  m = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/);
  if (m) {
    const year = Number(m[1]);
    const month = Number(m[2]);
    const day = Number(m[3]);
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      return new Date(Date.UTC(year, month - 1, day));
    }
  }

  m = s.match(/^(\d{1,2})[-/.](\d{2,4})$/);
  if (m) {
    const month = Number(m[1]);
    let year = Number(m[2]);
    if (year < 100) year += 2000;
    if (month >= 1 && month <= 12) {
      // Month-year expiries are valid through the end of that month.
      return new Date(Date.UTC(year, month, 0));
    }
  }

  m = s.match(/^([a-z]{3})[-/\s](\d{2,4})$/i);
  if (m && MONTH_MAP[m[1].toLowerCase()]) {
    const month = MONTH_MAP[m[1].toLowerCase()];
    let year = Number(m[2]);
    if (year < 100) year += 2000;
    return new Date(Date.UTC(year, month, 0));
  }

  return null;
}

function checkExpiryStatus(expdt, nowMs = Date.now()) {
  const raw = String(expdt || '').trim();
  if (!raw) return { valid: false, expired: false, expiringSoon: false, daysRemaining: null, isoDate: '' };
  const parsed = parseInvoiceDate(raw);
  if (!parsed) return { valid: false, expired: false, expiringSoon: false, daysRemaining: null, isoDate: '' };
  const daysRemaining = Math.floor((parsed.getTime() - nowMs) / 86400000);
  return {
    valid: true,
    expired: daysRemaining < 0,
    expiringSoon: daysRemaining >= 0 && daysRemaining <= 90,
    daysRemaining,
    isoDate: parsed.toISOString().slice(0, 10),
  };
}

/** Verify parsed spreadsheet looks like an actual purchase e-Bill, not a quote sheet or random CSV. */
function hasInvoiceSignature(parsed) {
  const headers = new Set((parsed?.headers || []).map((h) => String(h || '').toLowerCase()));
  const hasItem = headers.has('itemdescription');
  const hasBill = headers.has('billno');
  const hasBatchOrExp = headers.has('batchno') || headers.has('expdt');
  const hasQtyOrRate = headers.has('qnty') || headers.has('rate') || headers.has('ptr');
  return hasItem && (hasBill || hasBatchOrExp) && hasQtyOrRate;
}

function sanitizeFilenamePart(value) {
  return String(value || '').replace(/[^a-zA-Z0-9_-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 60) || 'INV';
}

let cachedSamarthCatalog = { mtimeMs: 0, items: [] };

async function loadSamarthCatalog() {
  if (!fs.existsSync(LATEST_EXPORT_PATH)) return [];
  try {
    const st = fs.statSync(LATEST_EXPORT_PATH);
    if (cachedSamarthCatalog.mtimeMs === st.mtimeMs && cachedSamarthCatalog.items.length > 0) {
      return cachedSamarthCatalog.items;
    }
    const csvText = fs.readFileSync(LATEST_EXPORT_PATH, 'utf8');
    const parsed = await parseSpreadsheetInput({ csv_text: csvText, filename: 'latest_samarth_export.csv' });
    const items = (parsed.rows || [])
      .filter((r) => String(r.medicine_name || '').trim())
      .map((r) => ({
        item_code: String(r.item_code || '').trim(),
        medicine_name: String(r.medicine_name || '').trim(),
        pack_size: String(r.pack_size || '').trim(),
        key: normalizeMedKey(r.medicine_name),
      }));
    cachedSamarthCatalog = { mtimeMs: st.mtimeMs, items };
    return items;
  } catch {
    return [];
  }
}

function matchDistributorForInvoice({ gstin = '', supplierNameHint = '', emailFrom = '', filename = '' } = {}) {
  const cleanGstin = String(gstin || '').trim().toUpperCase();
  const dists = db.prepare('SELECT * FROM distributor_master ORDER BY priority ASC, distributor_name ASC').all();

  if (cleanGstin) {
    const byGstin = dists.find((d) => String(d.gstin || '').trim().toUpperCase() === cleanGstin);
    if (byGstin) return byGstin;
  }

  const cleanEmail = String(emailFrom || '').trim().toLowerCase();
  const emailAddrMatch = cleanEmail.match(/<([^>]+)>/);
  const senderAddr = (emailAddrMatch ? emailAddrMatch[1] : cleanEmail).trim();
  if (senderAddr) {
    const byEmail = dists.find((d) => String(d.email || '').trim().toLowerCase() === senderAddr);
    if (byEmail) return byEmail;
    const domain = senderAddr.split('@')[1] || '';
    const domainRoot = domain.split('.')[0] || '';
    if (domainRoot && domainRoot.length >= 4 && !['gmail', 'yahoo', 'outlook', 'hotmail'].includes(domainRoot)) {
      const byDomain = dists.find((d) => {
        const key = normalizeMedKey(d.distributor_name);
        return key.includes(domainRoot) || key.replace(/\s+/g, '').includes(domainRoot) || domainRoot.includes(key.split(' ')[0]);
      });
      if (byDomain) return byDomain;
    }
  }

  const hint = normalizeMedKey(`${supplierNameHint} ${filename}`);
  if (hint) {
    const byName = dists.find((d) => {
      const firstWord = normalizeMedKey(d.distributor_name).split(' ')[0];
      return firstWord && firstWord.length >= 4 && hint.includes(firstWord);
    });
    if (byName) return byName;
  }
  return null;
}

function inferSupplierNameFromBill({ billNo = '', gstin = '', emailFrom = '', filename = '', matchedDist = null, rowSupplierName = '' }) {
  if (matchedDist?.distributor_name) return matchedDist.distributor_name;
  if (rowSupplierName && String(rowSupplierName).trim()) return String(rowSupplierName).trim();
  const fromClean = String(emailFrom || '').replace(/<[^>]+>/g, '').replace(/["']/g, '').trim();
  if (fromClean && !/@/.test(fromClean)) return fromClean;
  if (gstin) return `Supplier GSTIN ${gstin}`;
  if (billNo) return `Bill ${billNo}`;
  return filename ? path.basename(filename, path.extname(filename)) : 'Unknown Supplier';
}

function buildSamarthPurchaseCsvFromRows(rawHeaders = [], rawRows = [], normalizedItems = []) {
  const cleanRawHeaders = Array.isArray(rawHeaders) && rawHeaders.length > 0
    ? rawHeaders.map((h) => String(h || '').trim().toLowerCase()).filter(Boolean)
    : [];

  // Preserve full exact distributor e-Bill columns when already present (Samarth 37/38-col OR C G Mktg CSV).
  const hasCoreEbillCols = cleanRawHeaders.includes('billno') && cleanRawHeaders.includes('itemdescription') && cleanRawHeaders.includes('batchno');
  const hasCgMktgCols = cleanRawHeaders.includes('invoice number') && cleanRawHeaders.includes('product name') && cleanRawHeaders.includes('batch no');
  const preserveRaw = hasCoreEbillCols || hasCgMktgCols;
  const cols = preserveRaw
    ? cleanRawHeaders
    : EBILL_CANONICAL_COLUMNS;

  const lines = [cols.join(',')];
  const sourceRows = (preserveRaw && Array.isArray(rawRows) && rawRows.length === normalizedItems.length)
    ? rawRows
    : normalizedItems.map((it) => ({
      billno: it.bill_no,
      billdate: it.bill_date,
      srno: it.sr_no,
      itemcode: it.item_code,
      itemdescription: it.item_description,
      packing: it.packing,
      manf: it.manf,
      companyname: it.company_name || it.manf || '',
      batchno: it.batch_no,
      expdt: it.exp_dt,
      rate: it.rate,
      mrp: it.mrp,
      itemvalue: it.item_value,
      qnty: it.qnty,
      free: it.free,
      scheme: it.scheme || '0',
      cd: it.cd,
      disc: it.disc,
      cnno: it.cn_no || '0',
      cnamount: it.cn_amount,
      add: it.add_amt,
      netamt: it.reported_row_net_amt,
      upc: it.upc,
      duedate: it.due_date || it.bill_date || '',
      ptr: it.ptr,
      sgstper: it.sgst_per,
      sgstamt: it.sgst_amt,
      cgstper: it.cgst_per,
      cgstamt: it.cgst_amt,
      igstper: it.igst_per,
      igstamt: it.igst_amt,
      cessper: it.cess_per,
      cessamt: it.cess_amt,
      hsncode: it.hsn_code,
      gstin: it.gstin,
      ewbno: it.ewb_no,
      pts: it.pts,
    }));

  for (const r of sourceRows) {
    lines.push(cols.map((c) => csvEscape(r[c] ?? '')).join(','));
  }
  return lines.join('\r\n');
}

function formatInvoiceRowForApi(row) {
  if (!row) return null;
  let items = [];
  let warnings = [];
  try { items = JSON.parse(row.items_json || '[]'); } catch { items = []; }
  try { warnings = JSON.parse(row.warnings_json || '[]'); } catch { warnings = []; }
  return {
    invoice_id: row.invoice_id,
    supplier_gstin: row.supplier_gstin,
    bill_no: row.bill_no,
    bill_date: row.bill_date,
    supplier_name: row.supplier_name,
    distributor_id: row.distributor_id,
    source: row.source,
    email_uid: row.email_uid,
    email_from: row.email_from,
    email_subject: row.email_subject,
    filename: row.filename,
    exported_csv_path: row.exported_csv_path,
    csv_download_url: `http://localhost:${PORT}/api/invoices/${encodeURIComponent(row.invoice_id)}/csv`,
    item_count: Number(row.item_count || 0),
    total_qty: Number(row.total_qty || 0),
    total_free: Number(row.total_free || 0),
    reported_net_amt: round2(row.reported_net_amt),
    computed_net_amt: round2(row.computed_net_amt),
    reconcile_diff: round2(row.reconcile_diff),
    reconcile_status: row.reconcile_status,
    matched_po_draft_id: row.matched_po_draft_id,
    po_match_summary: row.po_match_summary,
    warnings,
    items,
    status: row.status,
    wa_notified: Boolean(row.wa_notified),
    created_at: row.created_at,
    approved_at: row.approved_at,
    approved_by: row.approved_by,
    imported_at: row.imported_at || '',
  };
}

function formatOwnerInvoiceWhatsAppAlert(inv) {
  const lines = [
    '*📥 PURCHASE INVOICE RECEIVED*',
    `Supplier: *${inv.supplier_name}*`,
    `Bill: *${inv.bill_no}* · ${inv.bill_date || 'Today'}`,
    `Items: *${inv.item_count}* · Qty: ${inv.total_qty}${inv.total_free > 0 ? ` (+${inv.total_free} free)` : ''}`,
    `Bill Total: *₹${round2(inv.reported_net_amt || inv.computed_net_amt)}* · ${inv.reconcile_status === 'matched' ? 'Totals match ✓' : `⚠️ Diff ₹${inv.reconcile_diff}`}`,
  ];
  if (inv.po_match_summary) lines.push(`Stock check: ${inv.po_match_summary}`);
  lines.push('');
  for (const it of (inv.items || []).slice(0, 6)) {
    const qtyTag = it.free > 0 ? `${it.qnty} (+${it.free} free)` : `${it.qnty}`;
    lines.push(`• ${it.item_description} — Qty ${qtyTag} · Batch ${it.batch_no || 'MISSING'} · Exp ${it.exp_dt || 'MISSING'} · ₹${round2(it.line_total)}`);
  }
  if ((inv.items || []).length > 6) {
    lines.push(`• +${(inv.items || []).length - 6} more`);
  }
  if ((inv.warnings || []).length > 0) {
    lines.push('', `⚠️ ${inv.warnings.slice(0, 3).join(' · ')}`);
  }
  lines.push('', '➡️ *NEXT STEP*', `Reply *APPROVE INV ${inv.bill_no}* — 1-click Samarth import, or *SKIP INV ${inv.bill_no}*`);
  return lines.join('\n');
}

async function notifyOwnerOfInvoice(openwa, inv) {
  if (!openwa || !openwa.isLive()) return { sent: false, reason: 'WhatsApp offline' };
  const profile = getProfile(true) || {};
  const ownerWa = normalizePhone(profile.owner_whatsapp || '');
  if (!ownerWa) return { sent: false, reason: 'Owner WhatsApp not configured' };

  const text = formatOwnerInvoiceWhatsAppAlert(inv);
  await openwa.sendText(toChatId(ownerWa), text);
  db.prepare('UPDATE purchase_invoices SET wa_notified = 1 WHERE invoice_id = ?').run(inv.invoice_id);
  return { sent: true };
}

function formatOwnerInwardCompletedWhatsAppAlert(inv, result) {
  const completedAt = String(result.completed_at || nowIstIso()).trim();
  const timeText = /IST$/i.test(completedAt) ? completedAt : `${completedAt} IST`;
  return [
    '*✅ INWARD COMPLETE*',
    `Bill: *${inv.bill_no || 'N/A'}* · ${inv.bill_date || 'N/A'}`,
    `Supplier: ${inv.supplier_name || 'N/A'}`,
    `Serial: *${result.serial_no || 'N/A'}* · Inward No: *${result.inward_no || 'N/A'}*`,
    `Items: ${Number(inv.item_count || 0)} · Bill Total: *₹${round2(inv.reported_net_amt || inv.computed_net_amt || 0)}*`,
    `Time: ${timeText}`,
  ].join('\n');
}

function formatOwnerNewMastersWhatsAppAlert(plan, out) {
  const coList = (out.companies || []).filter((c) => c.status === 'created');
  const itList = (out.items || []).filter((i) => i.status === 'created');
  const skippedList = (out.items || []).filter((i) => i.status === 'skipped_no_company');
  if (!coList.length && !itList.length && !skippedList.length) return '';
  const lines = [
    skippedList.length
      ? '*⚠️ SAMARTH MASTERS — ACTION NEEDED*'
      : '*🗂 SAMARTH MASTERS CREATED*',
    `Bill: *${plan.bill_no}* · ${plan.supplier_name || ''}`,
  ];
  if (itList.length || coList.length) {
    lines.push(`Auto-created: *${coList.length} compan${coList.length === 1 ? 'y' : 'ies'}, ${itList.length} item master${itList.length === 1 ? '' : 's'}*`);
  }
  if (coList.length) {
    lines.push('', `*New Companies:*`);
    for (const c of coList.slice(0, 10)) lines.push(`• ${c.name} (${c.code})`);
  }
  if (itList.length) {
    lines.push('', `*New Items:*`);
    for (const i of itList.slice(0, 15)) {
      const codePart = i.samarth_code ? ` — Code *${i.samarth_code}*` : '';
      const compPart = i.company_code ? ` (${i.company_code})` : '';
      lines.push(`• ${i.description}${codePart}${compPart}`);
    }
  }
  if (skippedList.length) {
    lines.push('', `*⚠️ Add manually in Samarth (${skippedList.length}):*`);
    for (const i of skippedList.slice(0, 15)) lines.push(`• ${i.description} — company name missing`);
  } else {
    lines.push('', 'No manual action needed.');
  }
  return lines.join('\n');
}

async function notifyOwnerOfInwardCompleted(openwa, inv, result) {
  if (!result?.update_inward_done_clicked || !result.serial_no || !result.inward_no) {
    return { sent: false, reason: 'Samarth Done popup was not acknowledged with serial and inward numbers' };
  }
  const event = 'samarth-inward-completed';
  const existing = db.prepare("SELECT id FROM activity_logs WHERE source = 'SamarthUI' AND json_extract(meta_json, '$.event') = ? AND json_extract(meta_json, '$.invoice_id') = ? LIMIT 1")
    .get(event, inv.invoice_id);
  if (existing) return { sent: false, deduplicated: true };
  if (!openwa || !openwa.isLive()) return { sent: false, reason: 'WhatsApp offline' };
  const profile = getProfile(true) || {};
  const ownerWa = normalizePhone(profile.owner_whatsapp || '');
  if (!ownerWa) return { sent: false, reason: 'Owner WhatsApp not configured' };
  try {
    const completedAt = nowIstIso();
    const text = formatOwnerInwardCompletedWhatsAppAlert(inv, { ...result, completed_at: completedAt });
    await openwa.sendText(toChatId(ownerWa), text);
    logActivity('SamarthUI', 'success', `WhatsApp inward-completion alert sent for ${inv.bill_no}`, {
      event, invoice_id: inv.invoice_id, bill_no: inv.bill_no,
      serial_no: String(result.serial_no), inward_no: String(result.inward_no),
    });
    return { sent: true };
  } catch (err) {
    logActivity('SamarthUI', 'warn', `WhatsApp inward-completion alert failed for ${inv.bill_no}: ${err?.message || 'send failed'}`, {
      event, invoice_id: inv.invoice_id, bill_no: inv.bill_no,
      serial_no: String(result.serial_no), inward_no: String(result.inward_no),
    });
    return { sent: false, reason: err?.message || 'WhatsApp send failed' };
  }
}

function summarizeSamarthFailureDetails(result = {}, explicitReason = '') {
  const details = [];
  const primary = String(
    explicitReason
    || result.update_inward_confirmation_error
    || result.update_inward_blocked_reason
    || result.map_error
    || result.error
    || result.masters?.error
    || ''
  ).trim();
  if (primary) details.push(primary);
  const warnings = Array.isArray(result.masters?.warnings) ? result.masters.warnings : [];
  for (const w of warnings.slice(0, 3)) {
    const s = String(w || '').trim();
    if (s && !details.includes(s)) details.push(s);
  }
  const unmappedRows = Array.isArray(result.manual_debug?.unmapped_rows) ? result.manual_debug.unmapped_rows : [];
  if (unmappedRows.length) {
    const names = unmappedRows
      .map((r) => (Array.isArray(r) ? r[0] : (r?.supp_desc || r?.description || r)))
      .map((x) => String(x || '').trim())
      .filter(Boolean)
      .slice(0, 5);
    if (names.length) details.push(`Unmapped: ${names.join(', ')}`);
  }
  return details;
}

function formatOwnerInwardFailedWhatsAppAlert(inv, result = {}, explicitReason = '') {
  const mapText = formatSamarthMapStatus(result.map_status_after || result.map_status_before);
  const unmappedCount = result.unmapped_remaining;
  const importedToSamarth = Boolean(result.import_clicked || result.map_screen_opened || result.already_imported);
  const title = importedToSamarth
    ? '*⚠️ SAMARTH MAPPING INCOMPLETE*'
    : '*❌ SAMARTH IMPORT FAILED*';
  const lines = [
    title,
    `Bill: *${inv.bill_no || 'N/A'}* · ${inv.bill_date || 'N/A'}`,
    `Supplier: ${inv.distributor_name || inv.supplier_name || 'N/A'}`,
    `Items: ${Number(inv.item_count || 0)} · Bill Total: *₹${round2(inv.reported_net_amt || inv.computed_net_amt || 0)}*`,
  ];
  if (mapText) {
    lines.push(`Status: *${mapText}*`);
  } else if (Number.isFinite(Number(unmappedCount)) && Number(unmappedCount) > 0) {
    lines.push(`Un-Mapped remaining: *${unmappedCount}*`);
  }
  const details = summarizeSamarthFailureDetails(result, explicitReason);
  if (details.length) {
    lines.push('', `*Reason:*`);
    for (const d of details.slice(0, 4)) lines.push(`• ${d}`);
  } else {
    lines.push('', '*Reason:* Mapping or Update Inward did not complete in Samarth.');
  }
  lines.push('', '➡️ Check Samarth Map Items or retry mapping from the portal.');
  return lines.join('\n');
}

async function notifyOwnerOfInwardFailed(openwa, inv, result = {}, explicitReason = '') {
  if (!openwa || !openwa.isLive()) return { sent: false, reason: 'WhatsApp offline' };
  const profile = getProfile(true) || {};
  const ownerWa = normalizePhone(profile.owner_whatsapp || '');
  if (!ownerWa) return { sent: false, reason: 'Owner WhatsApp not configured' };
  try {
    const text = formatOwnerInwardFailedWhatsAppAlert(inv, result, explicitReason);
    await openwa.sendText(toChatId(ownerWa), text);
    logActivity('SamarthUI', 'info', `WhatsApp failure alert sent for ${inv.bill_no}`, {
      event: 'samarth-inward-failed',
      invoice_id: inv.invoice_id,
      bill_no: inv.bill_no,
      reason: String(explicitReason || result.update_inward_blocked_reason || result.error || 'incomplete').slice(0, 240),
    });
    return { sent: true };
  } catch (err) {
    logActivity('SamarthUI', 'warn', `WhatsApp failure alert failed for ${inv.bill_no}: ${err?.message || 'send failed'}`, {
      event: 'samarth-inward-failed',
      invoice_id: inv.invoice_id,
      bill_no: inv.bill_no,
    });
    return { sent: false, reason: err?.message || 'WhatsApp send failed' };
  }
}

/**
 * Parse, validate, reconcile, and persist one or more purchase invoices from an uploaded/emailed spreadsheet.
 */
async function ingestInvoiceSpreadsheet({
  csv_text = '',
  file_base64 = '',
  filename = '',
  source = 'upload',
  emailUid = 0,
  emailFrom = '',
  emailSubject = '',
  strictSignature = false,
  openwa = null,
  notifyOwner = false,
} = {}) {
  const parsed = await parseSpreadsheetInput({
    csv_text,
    file_base64,
    filename,
    aliasMap: INVOICE_HEADER_ALIASES,
    includeRaw: true,
  });

  if (!parsed.rows || parsed.rows.length === 0) {
    throw new GatewayError('Invoice file contains no line items.', 400, 'EMPTY_INVOICE');
  }
  if (strictSignature && !hasInvoiceSignature(parsed)) {
    return { skipped_non_invoice: true, invoices: [], duplicates: [] };
  }
  if (!parsed.headers.includes('itemdescription')) {
    throw new GatewayError(
      'Missing item description column (expected itemdescription / item_name / medicine_name).',
      400,
      'INVALID_INVOICE_HEADERS'
    );
  }

  const rawRows = Array.isArray(parsed.rawRows) && parsed.rawRows.length === parsed.rows.length
    ? parsed.rawRows
    : parsed.rows;

  // Group lines into separate invoices by (gstin || supplier, billno, billdate).
  const groups = new Map();
  for (let idx = 0; idx < parsed.rows.length; idx++) {
    const r = parsed.rows[idx];
    const rawR = rawRows[idx] || {};
    const itemDesc = String(r.itemdescription || '').trim();
    const qnty = toNum(r.qnty, 0);
    const rate = toNum(r.rate, toNum(r.ptr, 0));
    const itemValue = toNum(r.itemvalue, 0);
    if (!itemDesc || (qnty <= 0 && itemValue <= 0)) continue;

    const billNo = String(r.billno || '').trim() || `UPLOAD-${path.basename(filename || 'BILL', path.extname(filename || '')).slice(0, 24)}`;
    const billDate = String(r.billdate || '').trim();
    const gstin = String(r.gstin || '').trim().toUpperCase();
    const dedupParty = gstin || normalizeMedKey(r.supplier_name || emailFrom || filename || 'UNKNOWN').toUpperCase();
    const key = `${dedupParty}::${billNo}::${billDate}`;

    if (!groups.has(key)) {
      groups.set(key, {
        billNo,
        billDate,
        gstin,
        dedupParty,
        supplierNameHint: String(r.supplier_name || '').trim(),
        rows: [],
        rawRows: [],
      });
    }
    groups.get(key).rows.push(r);
    groups.get(key).rawRows.push(rawR);
  }

  if (groups.size === 0) {
    throw new GatewayError('No valid medicine line items found in the invoice.', 400, 'NO_INVOICE_ITEMS');
  }

  const samarthCatalog = await loadSamarthCatalog();
  const mappingRows = db.prepare('SELECT * FROM medicine_mappings').all();
  const mappingByKey = new Map(mappingRows.map((m) => [normalizeMedKey(m.pharmarack_product_name || m.samarth_name), m]));
  const recentDrafts = db.prepare("SELECT draft_id, created_at, plan_json FROM po_drafts WHERE status != 'Cancelled' ORDER BY created_at DESC LIMIT 8").all();

  const created = [];
  const duplicates = [];

  for (const grp of groups.values()) {
    const existing = db.prepare(
      'SELECT * FROM purchase_invoices WHERE supplier_gstin = ? AND bill_no = ? AND bill_date = ?'
    ).get(grp.gstin || grp.dedupParty, grp.billNo, grp.billDate);

    if (existing) {
      if (source === 'gmail' && Number(emailUid || 0) > 0 && Number(existing.email_uid || 0) !== Number(emailUid)) {
        db.prepare('UPDATE purchase_invoices SET email_uid = ? WHERE invoice_id = ?')
          .run(Number(emailUid), existing.invoice_id);
        existing.email_uid = Number(emailUid);
      }
      duplicates.push(formatInvoiceRowForApi(existing));
      continue;
    }

    const matchedDist = matchDistributorForInvoice({
      gstin: grp.gstin,
      supplierNameHint: grp.supplierNameHint,
      emailFrom,
      filename,
    });
    const supplierName = inferSupplierNameFromBill({
      billNo: grp.billNo,
      gstin: grp.gstin,
      emailFrom,
      filename,
      matchedDist,
      rowSupplierName: grp.supplierNameHint,
    });

    const warnings = [];
    const items = [];
    let totalQty = 0;
    let totalFree = 0;
    let computedNetAmt = 0;
    let missingBatchCount = 0;
    let missingExpCount = 0;
    let expiredCount = 0;
    let expiringSoonCount = 0;
    let matchedSamarthCount = 0;

    for (let i = 0; i < grp.rows.length; i++) {
      const r = grp.rows[i];
      const rawR = grp.rawRows[i] || {};
      const itemDesc = String(r.itemdescription || '').trim();
      const packing = String(r.packing || '').trim();
      const manfVal = String(r.manf || '').trim();
      const companyVal = String(r.companyname || rawR.manufacturer || '').trim();
      const batchNo = String(r.batchno || '').trim();
      const expDt = String(r.expdt || '').trim();
      const qnty = round2(toNum(r.qnty, 0));
      const free = round2(toNum(r.free, 0));
      const rate = round2(toNum(r.rate, toNum(r.ptr, 0)));
      const ptr = round2(toNum(r.ptr, rate));
      const mrp = round2(toNum(r.mrp, 0));
      const itemValue = round2(toNum(r.itemvalue, round2(rate * qnty)));
      const cd = round2(toNum(r.cd, 0));
      let disc = round2(toNum(r.disc, 0));
      const cnAmount = round2(toNum(r.cnamount, 0));
      const addAmt = round2(toNum(r.add, 0));
      const sgstPer = round2(toNum(r.sgstper, 0));
      const cgstPer = round2(toNum(r.cgstper, 0));
      const igstPer = round2(toNum(r.igstper, 0));
      const cessPer = round2(toNum(r.cessper, 0));
      const sgstAmt = round2(toNum(r.sgstamt, 0));
      const cgstAmt = round2(toNum(r.cgstamt, 0));
      const igstAmt = round2(toNum(r.igstamt, 0));
      const cessAmt = round2(toNum(r.cessamt, 0));
      const rowNetAmt = round2(toNum(r.netamt, 0));

      const schemeAmtCol = round2(toNum(r.scheme_amount, 0));
      const schemeNum = schemeAmtCol > 0 ? schemeAmtCol : round2(toNum(r.scheme, 0));
      const grossBase = itemValue > 0 ? itemValue : rate * qnty;
      const rawGstAmt = round2(sgstAmt + cgstAmt + igstAmt + cessAmt);
      // Avoid double-counting IGST% when Chimanlal leaves igstamt blank alongside CGST+SGST.
      const effectiveGstPct = (sgstPer + cgstPer > 0 && igstAmt === 0)
        ? round2(sgstPer + cgstPer + cessPer)
        : round2(sgstPer + cgstPer + igstPer + cessPer);
      // Medica CSVs give CDPer (%) without a rupee DiscAmt column.
      if (disc === 0 && cd > 0 && grossBase > 0 && rawGstAmt > 0 && effectiveGstPct > 0) {
        const cdDisc = round2((grossBase * cd) / 100);
        const errNoDisc = Math.abs((grossBase * effectiveGstPct) / 100 - rawGstAmt);
        const errWithDisc = Math.abs(((grossBase - cdDisc) * effectiveGstPct) / 100 - rawGstAmt);
        if (errWithDisc < errNoDisc && errWithDisc <= 0.6) disc = cdDisc;
      }
      let taxable = round2(Math.max(0, grossBase - disc));
      // Some distributors (Innlife, C G Mktg) put rupee scheme discounts in `scheme` / `scheme amount`.
      if (schemeNum > 0) {
        const taxableWithScheme = round2(Math.max(0, taxable - schemeNum));
        if (schemeAmtCol > 0) {
          taxable = taxableWithScheme;
        } else if (rawGstAmt > 0 && effectiveGstPct > 0) {
          const errWithout = Math.abs((taxable * effectiveGstPct) / 100 - rawGstAmt);
          const errWith = Math.abs((taxableWithScheme * effectiveGstPct) / 100 - rawGstAmt);
          if (errWith < errWithout && errWith <= 0.6) taxable = taxableWithScheme;
        }
      }
      let gstAmt = rawGstAmt;
      if (gstAmt === 0 && effectiveGstPct > 0) {
        gstAmt = round2((taxable * effectiveGstPct) / 100);
      }
      const lineTotal = round2(taxable + gstAmt + addAmt - cnAmount);

      if (!batchNo) missingBatchCount += 1;
      const expCheck = checkExpiryStatus(expDt);
      if (!expCheck.valid) missingExpCount += 1;
      else if (expCheck.expired) expiredCount += 1;
      else if (expCheck.expiringSoon) expiringSoonCount += 1;

      // Samarth SKU reconciliation
      let samarthMatch = null;
      const mappedEntry = mappingByKey.get(normalizeMedKey(itemDesc));
      if (mappedEntry) {
        samarthMatch = { medicine_name: mappedEntry.samarth_name, item_code: '', score: 1 };
      } else if (samarthCatalog.length > 0) {
        let bestScore = 0;
        let bestRow = null;
        for (const cat of samarthCatalog) {
          const sc = scoreMedicineMatch(
            { medicine_name: itemDesc, pack_size: packing },
            { medicine_name: cat.medicine_name, pack_size: cat.pack_size, item_code: cat.item_code }
          );
          if (sc > bestScore) {
            bestScore = sc;
            bestRow = cat;
          }
        }
        if (bestRow && bestScore >= 0.72) {
          samarthMatch = { medicine_name: bestRow.medicine_name, item_code: bestRow.item_code, score: round2(bestScore) };
        }
      }
      if (samarthMatch) matchedSamarthCount += 1;

      totalQty = round2(totalQty + qnty);
      totalFree = round2(totalFree + free);
      computedNetAmt = round2(computedNetAmt + lineTotal);

      items.push({
        bill_no: grp.billNo,
        bill_date: grp.billDate,
        sr_no: String(r.srno || i + 1),
        item_code: String(r.itemcode || '').trim(),
        item_description: itemDesc,
        packing,
        manf: manfVal,
        company_name: companyVal,
        batch_no: batchNo,
        exp_dt: expDt,
        exp_iso: expCheck.isoDate,
        exp_days_left: expCheck.daysRemaining,
        exp_status: !expCheck.valid ? 'missing' : expCheck.expired ? 'expired' : expCheck.expiringSoon ? 'near_expiry' : 'ok',
        rate,
        ptr,
        mrp,
        item_value: itemValue,
        qnty,
        free,
        scheme: String(r.scheme || '').trim(),
        cd,
        disc,
        cn_no: String(r.cnno || '').trim(),
        cn_amount: cnAmount,
        add_amt: addAmt,
        reported_row_net_amt: rowNetAmt,
        sgst_per: sgstPer,
        sgst_amt: sgstAmt,
        cgst_per: cgstPer,
        cgst_amt: cgstAmt,
        igst_per: igstPer,
        igst_amt: igstAmt,
        cess_per: cessPer,
        cess_amt: cessAmt,
        hsn_code: String(r.hsncode || '').trim(),
        gstin: grp.gstin,
        ewb_no: String(r.ewbno || '').trim(),
        pts: round2(toNum(r.pts, 0)),
        upc: String(r.upc || '').trim(),
        due_date: String(r.duedate || '').trim(),
        taxable_amt: taxable,
        gst_amt: gstAmt,
        line_total: lineTotal,
        samarth_medicine_name: samarthMatch ? samarthMatch.medicine_name : '',
        samarth_item_code: samarthMatch ? samarthMatch.item_code : '',
        samarth_match_score: samarthMatch ? samarthMatch.score : 0,
      });
    }

    // Reconcile reported bill total (handles standard e-Bill CSVs where netamt repeats grand total on every row).
    const rowNets = items.map((x) => x.reported_row_net_amt).filter((n) => n > 0);
    let reportedNetAmt = 0;
    if (rowNets.length > 0) {
      const uniqueNets = Array.from(new Set(rowNets.map((n) => round2(n))));
      const sumNets = round2(rowNets.reduce((a, b) => a + b, 0));
      const maxNet = Math.max(...rowNets);
      if (uniqueNets.length === 1 || Math.abs(maxNet - computedNetAmt) <= Math.abs(sumNets - computedNetAmt)) {
        reportedNetAmt = maxNet;
      } else {
        reportedNetAmt = sumNets;
      }
    }
    const reconcileDiff = reportedNetAmt > 0 ? round2(reportedNetAmt - computedNetAmt) : 0;
    const reconcileStatus = reportedNetAmt > 0 && Math.abs(reconcileDiff) > 1.5 ? 'mismatch' : 'matched';

    if (missingBatchCount > 0) warnings.push(`${missingBatchCount} item(s) missing batch no.`);
    if (missingExpCount > 0) warnings.push(`${missingExpCount} item(s) missing/invalid expiry`);
    if (expiredCount > 0) warnings.push(`${expiredCount} EXPIRED item(s)!`);
    if (expiringSoonCount > 0) warnings.push(`${expiringSoonCount} item(s) expiring within 90 days`);
    if (reconcileStatus === 'mismatch') {
      warnings.push(`Bill total ₹${reportedNetAmt} vs calculated ₹${computedNetAmt} (diff ₹${reconcileDiff})`);
    }

    // PO draft reconciliation check
    let matchedPoDraftId = '';
    let poMatchSummary = '';
    let bestPoScore = 0;
    let rateOvercharges = 0;
    for (const d of recentDrafts) {
      let plan = {};
      try { plan = JSON.parse(d.plan_json || '{}'); } catch { continue; }
      const poItems = Array.isArray(plan.items) ? plan.items : [];
      let matchedHere = 0;
      let localOvercharges = 0;
      for (const invItem of items) {
        const hit = poItems.find((pi) => {
          const sc = scoreMedicineMatch(
            { medicine_name: invItem.item_description, pack_size: invItem.packing },
            { medicine_name: pi.medicine_name, pack_size: pi.pack_size }
          );
          return (matchedDist && pi.selected_distributor_name === matchedDist.distributor_name && sc >= 0.72) || sc >= 0.8;
        });
        if (hit) {
          matchedHere += 1;
          const quotedPtr = Number(hit.ptr_rate || hit.effective_unit_cost || 0);
          if (quotedPtr > 0 && invItem.ptr > quotedPtr * 1.02) {
            localOvercharges += 1;
          }
        }
      }
      if (matchedHere > bestPoScore) {
        bestPoScore = matchedHere;
        matchedPoDraftId = d.draft_id;
        rateOvercharges = localOvercharges;
      }
    }
    if (matchedPoDraftId) {
      poMatchSummary = `Matched ${bestPoScore}/${items.length} item(s) in ${matchedPoDraftId}${rateOvercharges > 0 ? ` • ${rateOvercharges} rate higher than quote` : ' • rates within quote'}`;
      if (rateOvercharges > 0) warnings.push(`${rateOvercharges} item(s) billed higher than quoted PTR`);
    } else if (samarthCatalog.length > 0) {
      poMatchSummary = `${matchedSamarthCount}/${items.length} item(s) matched to Samarth stock`;
    }

    const invoiceId = `INV-${nowIstIso().slice(0, 10).replace(/-/g, '')}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
    const rawCsvContent = buildSamarthPurchaseCsvFromRows(parsed.rawHeaders, grp.rawRows, items);
    const rawArchiveName = `${invoiceId}_${sanitizeFilenamePart(grp.billNo)}.csv`;
    const rawCsvPath = path.join(INVOICE_EXPORT_DIR, rawArchiveName);
    fs.writeFileSync(rawCsvPath, rawCsvContent, 'utf8');

    const dedupGstin = grp.gstin || grp.dedupParty;
    db.prepare(`
      INSERT INTO purchase_invoices (
        invoice_id, supplier_gstin, bill_no, bill_date, supplier_name, distributor_id,
        source, email_uid, email_from, email_subject, filename, raw_csv_path, exported_csv_path,
        item_count, total_qty, total_free, reported_net_amt, computed_net_amt, reconcile_diff,
        reconcile_status, matched_po_draft_id, po_match_summary, warnings_json, items_json,
        raw_headers_json, raw_rows_json, status, wa_notified, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Pending', 0, ?)
    `).run(
      invoiceId,
      dedupGstin,
      grp.billNo,
      grp.billDate,
      supplierName,
      matchedDist?.distributor_id || '',
      source,
      Number(emailUid || 0),
      String(emailFrom || ''),
      String(emailSubject || ''),
      String(filename || rawArchiveName),
      rawCsvPath,
      items.length,
      totalQty,
      totalFree,
      reportedNetAmt,
      computedNetAmt,
      reconcileDiff,
      reconcileStatus,
      matchedPoDraftId,
      poMatchSummary,
      JSON.stringify(warnings),
      JSON.stringify(items),
      JSON.stringify(parsed.rawHeaders || []),
      JSON.stringify(grp.rawRows || []),
      nowIstIso()
    );

    const savedRow = db.prepare('SELECT * FROM purchase_invoices WHERE invoice_id = ?').get(invoiceId);
    const formatted = formatInvoiceRowForApi(savedRow);
    logActivity(
      'PurchaseInvoices',
      warnings.length ? 'warn' : 'success',
      `Ingested invoice ${grp.billNo} from ${supplierName} (${items.length} items, Rs.${reportedNetAmt || computedNetAmt}) via ${source}`
    );

    if (notifyOwner && openwa && openwa.isLive()) {
      try {
        await notifyOwnerOfInvoice(openwa, formatted);
        formatted.wa_notified = true;
      } catch (waErr) {
        logActivity('PurchaseInvoices', 'warn', `WhatsApp invoice alert failed for ${grp.billNo}: ${waErr.message}`);
      }
    }
    created.push(formatted);
  }

  return {
    ok: true,
    skipped_non_invoice: false,
    created_count: created.length,
    duplicate_count: duplicates.length,
    invoices: created,
    duplicates,
  };
}

function getInvoiceCsvText(invoiceId) {
  const row = db.prepare('SELECT * FROM purchase_invoices WHERE invoice_id = ?').get(invoiceId);
  if (!row) throw new GatewayError('Invoice not found', 404, 'INVOICE_NOT_FOUND');
  const filename = `Samarth_Purchase_${sanitizeFilenamePart(row.bill_no)}_${sanitizeFilenamePart(row.supplier_name)}.csv`;
  const rawHeaders = JSON.parse(row.raw_headers_json || '[]');
  const rawRows = JSON.parse(row.raw_rows_json || '[]');
  const items = JSON.parse(row.items_json || '[]');
  // Reuse the raw distributor file only when it already has Samarth's exact native format;
  // converted Medica/other CSVs must always be regenerated so VB6-required defaults (duedate, cnno) are never blank.
  const hdrsLower = new Set(rawHeaders.map((h) => String(h || '').trim().toLowerCase()));
  const isNativeSamarth = hdrsLower.has('billno') && hdrsLower.has('itemdescription') && hdrsLower.has('duedate');
  if (isNativeSamarth && row.raw_csv_path && fs.existsSync(row.raw_csv_path)) {
    return {
      row,
      filename,
      csv: fs.readFileSync(row.raw_csv_path, 'utf8'),
    };
  }
  return {
    row,
    filename,
    csv: buildSamarthPurchaseCsvFromRows(rawHeaders, rawRows, items),
  };
}

/** 1-Click Approve & Export invoice CSV into Samarth Purchase Import folder + archive. */
function resolveDistributorForInvoice(row) {
  if (!row) return null;
  if (row.distributor_id) {
    const byId = db.prepare('SELECT distributor_id, distributor_name, gstin, samarth_supplier_code FROM distributor_master WHERE distributor_id = ?').get(row.distributor_id);
    if (byId) return byId;
  }
  const rawGstin = String(row.supplier_gstin || '').trim().toUpperCase();
  if (/^[0-9A-Z]{15}$/.test(rawGstin)) {
    const byGstin = db.prepare('SELECT distributor_id, distributor_name, gstin, samarth_supplier_code FROM distributor_master WHERE UPPER(TRIM(gstin)) = ?').get(rawGstin);
    if (byGstin) return byGstin;
  }
  const nameKey = normalizeMedKey(row.supplier_name || '');
  if (nameKey && nameKey.length >= 4) {
    const all = db.prepare('SELECT distributor_id, distributor_name, gstin, samarth_supplier_code FROM distributor_master WHERE active = 1').all();
    const match = all.find((d) => {
      const dk = normalizeMedKey(d.distributor_name || '');
      return dk && (dk === nameKey || dk.includes(nameKey) || nameKey.includes(dk));
    });
    if (match) return match;
  }
  return null;
}

function getSamarthAgentConfig() {
  return {
    url: String(process.env.SAMARTH_AGENT_URL || '').trim().replace(/\/+$/, ''),
    secret: String(process.env.SAMARTH_AGENT_SECRET || process.env.GATEWAY_API_SECRET || '').trim(),
  };
}

async function callSamarthAgent(agentPath, { method = 'POST', body = null, timeoutMs = 60000 } = {}) {
  const cfg = getSamarthAgentConfig();
  if (!cfg.url) return { ok: false, error: 'SAMARTH_AGENT_URL not configured.' };
  try {
    const resp = await fetch(`${cfg.url}${agentPath}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(cfg.secret ? { 'x-gateway-secret': cfg.secret } : {}),
      },
      body: body && method !== 'GET' ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const txt = await resp.text();
    try {
      return JSON.parse(txt);
    } catch {
      return { ok: false, error: txt || `Agent HTTP ${resp.status}` };
    }
  } catch (err) {
    const isTimeout = /timeout|abort/i.test(String(err?.message || ''));
    return {
      ok: false,
      error: isTimeout
        ? `Samarth automation timed out after ${Math.round(timeoutMs / 1000)}s on the client PC (large bill or Samarth dialog waiting).`
        : `Client PC Samarth agent unreachable (${err.message}). Check the SamarthVpsTunnel SSH tunnel and SamarthClientAgent service on the client PC.`,
    };
  }
}

const SAMARTH_MAPPING_FIELDS = [
  'map_screen_opened',
  'map_find_clicked',
  'auto_mapped',
  'manual_mapped',
  'unmapped_remaining',
  'map_status_before',
  'map_status_after',
  'map_error',
  'update_inward_clicked',
  'update_inward_confirmed',
  'update_inward_confirmation_error',
  'update_inward_blocked_reason',
];

/** Agent/network failures (unreachable, fetch failed, timeout) deserve error-level logging with the tunnel hint. */
function isSamarthAgentConnError(errText) {
  return /unreachable|fetch failed|aborted due to timeout|econnrefused|etimedout/i.test(String(errText || ''));
}

function formatSamarthMapStatus(status) {
  if (status === undefined || status === null || status === '') return '';
  if (typeof status === 'string') return status.trim();
  if (typeof status === 'object') {
    const unmapped = status.unmapped !== undefined ? status.unmapped : status.unmapped_remaining;
    const parts = [];
    if (status.mapped !== undefined && status.mapped !== null) parts.push(`Mapped=${status.mapped}`);
    if (unmapped !== undefined && unmapped !== null) parts.push(`Un-Mapped=${unmapped}`);
    return parts.join(', ');
  }
  return String(status);
}

/**
 * Turn the mapping fields returned by samarth_automator.py (via the client agent)
 * into one greppable activity-log line plus structured meta for the row.
 * Returns null when the run reported no mapping fields at all (older Python).
 */
function summarizeSamarthMapping(billNo, ui = {}) {
  const present = SAMARTH_MAPPING_FIELDS.some((k) => ui[k] !== undefined && ui[k] !== null);
  if (!present) return null;

  const mapOpen = Boolean(ui.map_screen_opened);
  const unmapped = typeof ui.unmapped_remaining === 'number' ? ui.unmapped_remaining : null;
  const parts = [`mapOpen=${mapOpen}`];
  const reasons = [];

  if (ui.map_find_clicked !== undefined && ui.map_find_clicked !== null) {
    parts.push(ui.map_find_clicked ? 'Find clicked' : 'Find not clicked');
  }
  if (typeof ui.auto_mapped === 'boolean') {
    parts.push(ui.auto_mapped ? 'AUTO Map ran' : 'AUTO Map not run');
  } else if (typeof ui.auto_mapped === 'number') {
    parts.push(`AUTO Map ran (${ui.auto_mapped} row(s))`);
  }
  if (typeof ui.manual_mapped === 'number' && ui.manual_mapped > 0) {
    parts.push(`manual-mapped ${ui.manual_mapped} row(s)`);
  }
  if (unmapped !== null) parts.push(`unmapped_remaining=${unmapped}`);
  const after = formatSamarthMapStatus(ui.map_status_after);
  if (after) parts.push(`(${after})`);
  if (typeof ui.update_inward_clicked === 'boolean') {
    parts.push(ui.update_inward_clicked ? 'Update Inward clicked' : 'Update Inward not clicked');
  }
  if (ui.update_inward_confirmed) parts.push('Update Inward confirmation accepted');
  if (ui.update_inward_confirmation_error) parts.push(`Update Inward confirmation issue: ${ui.update_inward_confirmation_error}`);
  if (ui.update_inward_blocked_reason) parts.push(`Update Inward blocked: ${ui.update_inward_blocked_reason}`);
  if (ui.map_error) parts.push(`map_error=${ui.map_error}`);

  if (!mapOpen) reasons.push('Map Items screen did not open — AUTO Map skipped');
  // Find is not required when the "Map ?" Yes prompt already opened the bill in Map Items.
  if (unmapped !== null && unmapped > 0) reasons.push(`${unmapped} unmapped row(s) ${mapOpen ? 'remaining' : 'may remain'}`);
  if (ui.map_error) reasons.push(String(ui.map_error));

  const incomplete = !mapOpen || (unmapped !== null && unmapped > 0) || Boolean(ui.map_error);
  return {
    parts,
    level: reasons.length ? 'warn' : 'success',
    message: `Samarth mapping for ${billNo}: ${parts.join(', ')}${reasons.length ? ` — ${reasons.join('; ')}` : ''}`,
    reason: reasons.join('; '),
    incomplete,
    meta: {
      bill_no: String(billNo || ''),
      map_screen_opened: mapOpen,
      map_find_clicked: ui.map_find_clicked ?? null,
      auto_mapped: ui.auto_mapped ?? null,
      manual_mapped: ui.manual_mapped ?? null,
      unmapped_remaining: unmapped,
      map_status_before: formatSamarthMapStatus(ui.map_status_before) || null,
      map_status_after: after || null,
      map_error: ui.map_error ? String(ui.map_error) : null,
      update_inward_requested: Boolean(ui.update_inward_requested),
      update_inward_clicked: ui.update_inward_clicked ?? null,
      update_inward_confirmed: ui.update_inward_confirmed ?? null,
      update_inward_confirmation_error: ui.update_inward_confirmation_error ? String(ui.update_inward_confirmation_error) : null,
      update_inward_blocked_reason: ui.update_inward_blocked_reason ? String(ui.update_inward_blocked_reason) : null,
      mapping_incomplete: incomplete,
    },
  };
}

/**
 * Write the mapping result into activity_logs (message + structured meta_json).
 * When the bill is already inside Samarth but mapping is incomplete, also write
 * an explicit warning row so a partial map never looks like a clean success.
 */
function logSamarthMappingResult(billNo, ui = {}, { invoiceId = '', imported = false } = {}) {
  const summary = summarizeSamarthMapping(billNo, ui);
  if (!summary) return null;
  logActivity('SamarthUI', summary.level, summary.message, summary.meta);
  if (imported && summary.incomplete) {
    logActivity(
      'SamarthUI',
      'warn',
      `Bill ${billNo} is in Samarth but item mapping is incomplete: ${summary.reason}. Re-run mapping from the admin panel or finish Find → AUTO Map → Update Inward by hand.`,
      { invoice_id: invoiceId, ...summary.meta }
    );
  }
  return summary;
}

const MASTER_ALERT_EXTRA_PHONES = ['917208726959'];

async function notifyOwnerOfNewMasters(openwa, plan, out) {
  if (!out || !out.ok) return { sent: false };
  const coList = (out.companies || []).filter((c) => c.status === 'created');
  const itList = (out.items || []).filter((i) => i.status === 'created');
  const skippedList = (out.items || []).filter((i) => i.status === 'skipped_no_company');
  if (skippedList.length) {
    const names = skippedList.map((i) => i.description).join(', ');
    logActivity(
      'SamarthUI',
      'warn',
      `Bill ${plan.bill_no}: Could not add ${skippedList.length} item(s) because the company name is missing or unclear (${names}). Please add them manually in Samarth.`,
      { bill_no: plan.bill_no, skipped_items: skippedList.map((i) => i.description) },
    );
  }
  if (!coList.length && !itList.length && !skippedList.length) return { sent: false };
  if (!openwa || !openwa.isLive()) return { sent: false, reason: 'WhatsApp offline' };
  const profile = getProfile(true);
  const recipients = Array.from(new Set([
    normalizePhone(profile.owner_whatsapp || ''),
    ...MASTER_ALERT_EXTRA_PHONES.map((p) => normalizePhone(p)),
  ].filter(Boolean)));
  if (!recipients.length) return { sent: false, reason: 'No recipients' };

  const body = formatOwnerNewMastersWhatsAppAlert(plan, out);
  let sentCount = 0;
  for (const phone of recipients) {
    try {
      await openwa.sendText(toChatId(phone), body);
      sentCount += 1;
    } catch (err) {
      logActivity('OpenWA', 'warn', `Failed to send new master alert to ${phone} for ${plan.bill_no}: ${err.message}`);
    }
  }
  return { sent: sentCount > 0, sent_count: sentCount };
}

function samarthCacheKey(desc, packing) {
  return `${String(desc || '').trim().toUpperCase()}||${String(packing || '').trim().toUpperCase()}`;
}

function saveSamarthItemCache(itemsResult = [], planItems = []) {
  const byDesc = new Map((planItems || []).map((it) => [String(it.description || '').trim().toUpperCase(), it]));
  const upsert = db.prepare(`
    INSERT INTO samarth_item_cache (item_key, description, packing, samarth_code, samarth_desc, verified_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(item_key) DO UPDATE SET
      samarth_code = COALESCE(NULLIF(excluded.samarth_code, ''), samarth_item_cache.samarth_code),
      samarth_desc = COALESCE(NULLIF(excluded.samarth_desc, ''), samarth_item_cache.samarth_desc),
      verified_at = excluded.verified_at
  `);
  const now = nowIstIso();
  for (const r of itemsResult || []) {
    if (r.status !== 'exists' && r.status !== 'created') continue;
    const desc = String(r.description || '').trim().toUpperCase();
    const pItem = byDesc.get(desc);
    const packing = String(pItem?.packing || '').trim().toUpperCase();
    if (!desc) continue;
    upsert.run(samarthCacheKey(desc, packing), desc, packing, String(r.samarth_code || ''), String(r.samarth_desc || desc), now);
  }
}

async function ensureSamarthMastersForInvoice(invoiceId, { commit = true, openwa = null, forceRecheck = false } = {}) {
  const fullPlan = buildSamarthMasterPlan(invoiceId);
  let plan = fullPlan;
  let cachedCount = 0;
  if (!forceRecheck) {
    const cachedRows = new Map(
      db.prepare('SELECT item_key, samarth_code, samarth_desc FROM samarth_item_cache').all().map((r) => [r.item_key, r])
    );
    const uncached = [];
    for (const it of fullPlan.items || []) {
      const hit = cachedRows.get(samarthCacheKey(it.description, it.packing));
      if (hit) cachedCount += 1;
      else uncached.push(it);
    }
    if (!uncached.length) {
      logActivity('SamarthUI', 'success', `Masters check for ${fullPlan.bill_no}: all ${cachedCount} item(s) already verified in cache (0 created)`);
      return { ok: true, action: 'ensure-masters', cached: cachedCount, companies_created: 0, items_created: 0, companies: [], items: [], warnings: [], popups: [] };
    }
    const neededCos = new Set(uncached.map((u) => String(u.company_name || '').trim().toUpperCase()));
    plan = {
      ...fullPlan,
      companies: (fullPlan.companies || []).filter((c) => neededCos.has(String(c.name || '').trim().toUpperCase())),
      items: uncached,
    };
  }
  await enrichSamarthMasterPlanWithPharmarack(plan);
  const agent = getSamarthAgentConfig();
  if (agent.url) {
    const out = await callSamarthAgent('/samarth/ensure-masters', { body: { plan, commit }, timeoutMs: 600000 });
    if (out.ok) {
      saveSamarthItemCache(out.items, plan.items);
      logActivity('SamarthUI', 'success', `Masters check for ${plan.bill_no}: created ${out.companies_created || 0} company, ${out.items_created || 0} item master(s)${cachedCount ? ` (${cachedCount} cached)` : ''}`);
      if (commit) await notifyOwnerOfNewMasters(openwa, plan, out);
    }
    return out;
  }
  if (process.platform !== 'win32') {
    return { ok: false, error: 'Samarth desktop UI automation requires Windows or SAMARTH_AGENT_URL.' };
  }
  const pyPath = path.join(ROOT_DIR, 'scripts', 'samarth_automator.py');
  const pyBin = ['C:\\Python312\\python.exe', 'C:\\Program Files\\Python312\\python.exe', 'python'].find((c) => c === 'python' || fs.existsSync(c));
  if (!pyBin || !fs.existsSync(pyPath)) {
    return { ok: false, error: 'Python samarth_automator.py not found on this PC.' };
  }
  const tmpPlan = path.join(INVOICE_EXPORT_DIR, `.samarth-plan-${process.pid}-${Date.now()}.json`);
  fs.writeFileSync(tmpPlan, JSON.stringify(plan), 'utf8');
  try {
    const pyArgs = [pyPath, 'ensure-masters', '--plan-file', tmpPlan];
    if (commit) pyArgs.push('--commit');
    const out = await new Promise((resolve) => {
      execFile(pyBin, pyArgs, { timeout: 300000, windowsHide: true }, (err, stdout, stderr) => {
        try {
          resolve(JSON.parse(String(stdout || '').trim()));
        } catch {
          resolve({ ok: false, error: err?.killed ? 'Timed out checking/creating Samarth masters.' : (String(stderr || '').trim() || err?.message || 'No output') });
        }
      });
    });
    if (out.ok) {
      saveSamarthItemCache(out.items, plan.items);
      logActivity('SamarthUI', 'success', `Masters check for ${plan.bill_no}: created ${out.companies_created || 0} company, ${out.items_created || 0} item master(s)`);
      if (commit) await notifyOwnerOfNewMasters(openwa, plan, out);
    }
    return out;
  } finally {
    try { fs.unlinkSync(tmpPlan); } catch { /* ignore */ }
  }
}

async function runSamarthAutomatorForInvoice(invoiceId, { commit = false, csvPathOverride = '', openwa = null } = {}) {
  const row = db.prepare('SELECT * FROM purchase_invoices WHERE invoice_id = ?').get(invoiceId);
  if (!row) throw new GatewayError('Invoice not found', 404, 'NOT_FOUND');
  const agent = getSamarthAgentConfig();
  if (process.platform !== 'win32' && !agent.url) {
    return { triggered: false, ok: false, error: 'Samarth desktop UI automation requires Windows or SAMARTH_AGENT_URL.' };
  }
  // Exported files written by approveAndExportInvoice() are always normalized to Samarth 37-column CSV format.
  const samarthFormat = 'Samarth';
  const matchedDist = resolveDistributorForInvoice(row);
  if (matchedDist && !row.distributor_id) {
    try {
      db.prepare('UPDATE purchase_invoices SET distributor_id = ? WHERE invoice_id = ?').run(matchedDist.distributor_id, invoiceId);
    } catch { /* non-fatal backfill */ }
  }
  const samarthSupplierCode = String(matchedDist?.samarth_supplier_code || '').trim();
  const resolvedDistId = row.distributor_id || matchedDist?.distributor_id || '';
  let mastersResult = null;
  const masterPlan = commit ? buildSamarthMasterPlan(invoiceId) : null;
  if (masterPlan) await enrichSamarthMasterPlanWithPharmarack(masterPlan);
  if (commit && !agent.url) {
    try {
      mastersResult = await ensureSamarthMastersForInvoice(invoiceId, { commit: true, openwa });
    } catch (err) {
      mastersResult = { ok: false, error: err?.message || 'Could not auto-create Samarth masters' };
    }
    if (mastersResult && mastersResult.ok === false) {
      logActivity(
        'SamarthUI',
        isSamarthAgentConnError(mastersResult.error) ? 'error' : 'warn',
        `Stopped Samarth import for ${row.bill_no} during master check: ${mastersResult.error || 'unknown error'}`
      );
      const errOut = {
        triggered: true,
        ok: false,
        format: samarthFormat,
        error: mastersResult.error || 'Master check failed before import.',
        masters: mastersResult,
        popups: mastersResult.popups || [],
      };
      errOut.whatsapp_failure_notification = await notifyOwnerOfInwardFailed(openwa, {
        ...row,
        distributor_name: matchedDist?.name || row.supplier_name,
      }, errOut, errOut.error);
      return errOut;
    }
  }

  let samarthUi;
  if (agent.url) {
    const { filename, csv } = getInvoiceCsvText(invoiceId);
    samarthUi = await callSamarthAgent(commit ? '/samarth/import-file' : '/samarth/export-and-check', {
      body: {
        filename,
        csv_text: csv,
        format: samarthFormat,
        supplier_code: samarthSupplierCode,
        supplier_name: String(row.supplier_name || ''),
        commit,
        post_update_inward: Boolean(commit),
        reconciled: row.reconcile_status === 'matched',
        ...(masterPlan ? { plan: masterPlan } : {}),
      },
      timeoutMs: masterPlan ? 600000 : 65000,
    });
    if (samarthUi && !('triggered' in samarthUi)) samarthUi.triggered = true;
    if (commit && samarthUi?.masters) {
      mastersResult = samarthUi.masters;
      if (mastersResult.ok) {
        saveSamarthItemCache(mastersResult.items, masterPlan?.items || []);
        logActivity('SamarthUI', 'success', `Masters check for ${row.bill_no}: created ${mastersResult.companies_created || 0} company, ${mastersResult.items_created || 0} item master(s) (unmapped-only)`);
        await notifyOwnerOfNewMasters(openwa, masterPlan, mastersResult);
      } else {
        logActivity('SamarthUI', 'warn', `Masters check for ${row.bill_no} did not run: ${mastersResult.error || 'unknown error'}`);
      }
    } else if (commit && masterPlan) {
      logActivity('SamarthUI', 'warn', `Masters check for ${row.bill_no} returned no result (unmapped-only step skipped).`);
    }
  } else {
    const csvPath = csvPathOverride || (row.exported_csv_path && fs.existsSync(row.exported_csv_path) ? row.exported_csv_path : '');
    if (!csvPath || !fs.existsSync(csvPath)) {
      return { triggered: false, ok: false, error: 'Export CSV to Samarth folder first.' };
    }
    const pyPath = path.join(ROOT_DIR, 'scripts', 'samarth_automator.py');
    const pyBin = ['C:\\Python312\\python.exe', 'C:\\Program Files\\Python312\\python.exe', 'python'].find((c) => c === 'python' || fs.existsSync(c));
    if (!pyBin || !fs.existsSync(pyPath)) {
      return { triggered: false, ok: false, error: 'Python samarth_automator.py not found on this PC.' };
    }
    const pyArgs = [pyPath, commit ? 'import-file' : 'check-file', '--csv', csvPath, '--format', samarthFormat];
    if (samarthSupplierCode) pyArgs.push('--supplier-code', samarthSupplierCode);
    else if (row.supplier_name) pyArgs.push('--supplier-name', String(row.supplier_name));
    if (commit) pyArgs.push('--commit');

    samarthUi = await new Promise((resolve) => {
      execFile(
        pyBin,
        pyArgs,
        { timeout: 60000, windowsHide: true },
        (err, stdout, stderr) => {
          try {
            const parsed = JSON.parse(String(stdout || '').trim());
            resolve({ triggered: true, format: samarthFormat, ...parsed });
          } catch {
            const detail = err?.killed
              ? 'Timed out after 60s waiting for GST Retail Chemist (PC may be low on RAM or a dialog is blocking Samarth).'
              : (String(stderr || '').trim() || err?.message || String(stdout || '').trim() || 'No output from samarth_automator.py');
            resolve({ triggered: true, ok: false, format: samarthFormat, error: detail });
          }
        }
      );
    });
  }

  if (samarthUi.ok) {
    if (samarthUi.supplier_code && resolvedDistId) {
      try {
        db.prepare("UPDATE distributor_master SET samarth_supplier_code = ? WHERE distributor_id = ? AND (samarth_supplier_code = '' OR samarth_supplier_code IS NULL)")
          .run(String(samarthUi.supplier_code).trim(), resolvedDistId);
      } catch { /* non-fatal cache */ }
    }
    const popupTexts = (Array.isArray(samarthUi.popups) ? samarthUi.popups : [])
      .map((p) => (Array.isArray(p.texts) ? p.texts : []).join(' '))
      .join(' ')
      .toLowerCase();
    const alreadyImportedPopup = /\balready\b.*\b(import|exist|present|loaded)\b|\bduplicate\b/i.test(popupTexts);
    const hasErrorPopup = /\b(error|not found|invalid|fail|cannot|cant|modal)\b/i.test(popupTexts) && !alreadyImportedPopup;
    if ((commit && samarthUi.import_clicked && !hasErrorPopup) || alreadyImportedPopup) {
      const importedAt = nowIstIso();
      db.prepare("UPDATE purchase_invoices SET status = 'Imported', imported_at = ? WHERE invoice_id = ?")
        .run(importedAt, invoiceId);
      samarthUi.marked_imported = true;
      samarthUi.already_imported = Boolean(alreadyImportedPopup);
      samarthUi.imported_at = importedAt;
    }
    const actionLabel = commit
      ? (alreadyImportedPopup ? 'Already imported in Samarth' : (samarthUi.import_clicked ? 'Clicked Import Purchase' : 'Checked file (Import Purchase not clicked)'))
      : 'Opened Import Purchase Data';
    // Mapping status is only meaningful once Import Purchase was clicked (or the
    // Map Items screen actually opened) — a check-only run never attempts it.
    const mappingSummary = (samarthUi.import_clicked || samarthUi.map_screen_opened)
      ? summarizeSamarthMapping(row.bill_no, samarthUi)
      : null;
    const mappingSuffix = mappingSummary && mappingSummary.parts.length > 1
      ? `, mapping: ${mappingSummary.parts.slice(1).join(', ')}`
      : '';
    logActivity('SamarthUI', hasErrorPopup ? 'warn' : 'success', `${actionLabel} in GST Retail Chemist for ${row.bill_no} (${samarthFormat}, supplier=${samarthUi.supplier_code || 'manual'}, ready=${samarthUi.import_enabled}, mapOpen=${Boolean(samarthUi.map_screen_opened)}${mappingSuffix})`);
    if (mappingSummary) {
      logSamarthMappingResult(row.bill_no, samarthUi, { invoiceId, imported: Boolean(samarthUi.import_clicked) });
      samarthUi.mapping_incomplete = Boolean(samarthUi.import_clicked && mappingSummary.incomplete);
    }
  } else {
    logActivity(
      'SamarthUI',
      isSamarthAgentConnError(samarthUi.error) ? 'error' : 'warn',
      `Could not run GST Retail Chemist for ${row.bill_no}: ${samarthUi.error || 'unknown error'}`
    );
  }
  if (mastersResult) samarthUi.masters = mastersResult;
  const ownerInvContext = {
    ...row,
    distributor_name: matchedDist?.name || row.supplier_name,
  };
  if (commit && samarthUi.update_inward_done_clicked) {
    samarthUi.whatsapp_completion_notification = await notifyOwnerOfInwardCompleted(openwa, ownerInvContext, samarthUi);
  } else if (commit) {
    samarthUi.whatsapp_failure_notification = await notifyOwnerOfInwardFailed(openwa, ownerInvContext, samarthUi);
  }
  return samarthUi;
}

async function approveAndExportInvoice(invoiceId, { by = 'Admin Panel', force = false, openwa = null } = {}) {
  const { row, filename, csv } = getInvoiceCsvText(invoiceId);
  if (row.status === 'Exported' && !force) {
    return {
      ok: true,
      already_exported: true,
      invoice: formatInvoiceRowForApi(row),
      exported_csv_path: row.exported_csv_path,
      written_to_samarth_dir: Boolean(row.exported_csv_path && row.exported_csv_path !== row.raw_csv_path),
    };
  }

  const profile = getProfile(true) || {};
  const archivePath = path.join(INVOICE_EXPORT_DIR, filename);
  fs.writeFileSync(archivePath, csv, 'utf8');

  let finalExportPath = archivePath;
  let writtenToSamarthDir = false;
  let folderNote = '';

  const samarthImportDir = String(profile.samarth_import_dir || '').trim();
  const agentCfg = getSamarthAgentConfig();
  if (samarthImportDir && !agentCfg.url) {
    const resolvedDir = path.resolve(samarthImportDir);
    if (fs.existsSync(resolvedDir) && fs.statSync(resolvedDir).isDirectory()) {
      const targetPath = path.join(resolvedDir, filename);
      const tmpPath = `${targetPath}.tmp-${process.pid}-${Date.now()}`;
      fs.writeFileSync(tmpPath, csv, 'utf8');
      fs.renameSync(tmpPath, targetPath);
      finalExportPath = targetPath;
      writtenToSamarthDir = true;
    } else {
      folderNote = `Samarth Import folder does not exist yet: ${resolvedDir}`;
      logActivity('PurchaseInvoices', 'warn', folderNote);
    }
  }

  const approvedAt = nowIstIso();
  db.prepare(`
    UPDATE purchase_invoices
    SET status = 'Exported', exported_csv_path = ?, approved_at = ?, approved_by = ?
    WHERE invoice_id = ?
  `).run(finalExportPath, approvedAt, String(by || 'Admin Panel'), invoiceId);

  let updated = formatInvoiceRowForApi(
    db.prepare('SELECT * FROM purchase_invoices WHERE invoice_id = ?').get(invoiceId)
  );
  logActivity(
    'PurchaseInvoices',
    'success',
    `1-Click Approved & Exported Bill ${row.bill_no} (${row.supplier_name}) by ${by} -> ${finalExportPath}`
  );

  // If approved from WhatsApp or WhatsApp is connected, send CSV file or confirmation to owner when triggered via WA.
  if (openwa && openwa.isLive() && String(by).toLowerCase().includes('whatsapp')) {
    const ownerWa = normalizePhone(profile.owner_whatsapp || '');
    if (ownerWa) {
      const caption = (writtenToSamarthDir || agentCfg.url)
        ? `Ready for Samarth Import! Saved *${filename}* to \`${samarthImportDir}\` and attached here.`
        : `Ready for Samarth Import! Open the attached *${filename}* in Samarth Purchase Import.`;
      await openwa.sendFile(toChatId(ownerWa), archivePath, filename, caption).catch(() => {});
    }
  }

  // Automatically create missing masters, import into GST Retail Chemist, and open Map Items (Find → AUTO Map).
  let samarthUi = { triggered: false };
  if ((process.platform === 'win32' && writtenToSamarthDir) || agentCfg.url) {
    samarthUi = await runSamarthAutomatorForInvoice(invoiceId, { commit: true, csvPathOverride: finalExportPath, openwa });
    if (agentCfg.url && samarthUi.exported_csv_path) {
      finalExportPath = samarthUi.exported_csv_path;
      writtenToSamarthDir = true;
      db.prepare('UPDATE purchase_invoices SET exported_csv_path = ? WHERE invoice_id = ?').run(finalExportPath, invoiceId);
      updated = formatInvoiceRowForApi(db.prepare('SELECT * FROM purchase_invoices WHERE invoice_id = ?').get(invoiceId));
    }
  }

  return {
    ok: true,
    already_exported: false,
    invoice: updated,
    exported_csv_path: finalExportPath,
    written_to_samarth_dir: writtenToSamarthDir,
    folder_note: folderNote,
    samarth_ui: samarthUi,
  };
}

function buildImapClient(profile) {
  const email = String(profile.gmail_email || '').trim();
  const pass = String(profile.gmail_app_password || '').replace(/\s+/g, '').trim();
  const host = String(profile.gmail_imap_host || 'imap.gmail.com').trim() || 'imap.gmail.com';
  const port = Number(profile.gmail_imap_port || 993);
  if (!email || !pass) {
    throw new GatewayError('Configure Gmail address and Gmail App Password in Settings first.', 400, 'GMAIL_NOT_CONFIGURED');
  }
  return new ImapFlow({
    host,
    port,
    secure: port === 993,
    auth: { user: email, pass },
    logger: false,
    connectionTimeout: 30000,
    greetingTimeout: 30000,
    socketTimeout: 60000,
  });
}

async function testGmailConnection() {
  const profile = getProfile(true) || {};
  const client = buildImapClient(profile);
  try {
    await client.connect();
    const status = await client.status('INBOX', { messages: true, unseen: true, uidNext: true });
    await client.logout();
    return {
      ok: true,
      email: profile.gmail_email,
      messages: Number(status.messages || 0),
      unseen: Number(status.unseen || 0),
      uid_next: Number(status.uidNext || 0),
    };
  } catch (err) {
    try { client.close(); } catch { /* ignore */ }
    throw new GatewayError(`Gmail IMAP login failed: ${err.message}`, 400, 'GMAIL_AUTH_FAILED');
  }
}

let gmailSyncRunning = false;

async function syncGmailInvoices({ force = false, lookbackDays = 7, openwa = null, notifyOwner = true } = {}) {
  if (gmailSyncRunning) {
    return { ok: true, skipped_busy: true, created_count: 0, duplicate_count: 0, invoices: [] };
  }
  const profile = getProfile(true) || {};
  if (!String(profile.gmail_email || '').trim() || !String(profile.gmail_app_password || '').trim()) {
    throw new GatewayError('Configure Gmail address and Gmail App Password in Settings first.', 400, 'GMAIL_NOT_CONFIGURED');
  }

  gmailSyncRunning = true;
  const client = buildImapClient(profile);
  try {
    await client.connect();
    const mailboxes = await client.list().catch(() => []);
    const createdAll = [];
    const duplicatesAll = [];
    const activeGmailUids = new Set();
    let inboxScannedCleanly = false;
    let spamScannedCleanly = !mailboxes.some((b) => b.specialUse === '\\Junk' || b.path === '[Gmail]/Spam');
    let messagesScanned = 0;
    let attachmentsChecked = 0;
    let highestUid = Number(profile.gmail_last_uid || 0);
    const spamBox = mailboxes.find((b) => b.specialUse === '\\Junk' || b.path === '[Gmail]/Spam');
    const scanFolders = [{ path: 'INBOX', useCursor: true }];
    if (spamBox) scanFolders.push({ path: spamBox.path, useCursor: false, days: Math.max(1, Number(lookbackDays || 7)) });

    for (const folder of scanFolders) {
      const lock = await client.getMailboxLock(folder.path);
      try {
        const allFolderUids = await client.search({ all: true }, { uid: true });
        for (const u of allFolderUids) activeGmailUids.add(Number(u));
        if (folder.path === 'INBOX') inboxScannedCleanly = true;
        else spamScannedCleanly = true;

        const searchCriteria = folder.useCursor
          ? ((!force && highestUid > 0)
            ? { uid: `${highestUid + 1}:*` }
            : { since: new Date(Date.now() - Math.max(1, Number(lookbackDays || 7)) * 86400 * 1000) })
          : { since: new Date(Date.now() - folder.days * 86400 * 1000) };

        const uids = await client.search(searchCriteria, { uid: true });
        const filteredUids = (folder.useCursor && !force && highestUid > 0)
          ? uids.filter((u) => Number(u) > highestUid)
          : uids;

        // Cap rescans to the most recent 60 messages per folder so old mailboxes don't stall.
        const targetUids = filteredUids.slice(-60);
        if (targetUids.length === 0) continue;

        for await (const msg of client.fetch(targetUids, { uid: true, source: true }, { uid: true })) {
          messagesScanned += 1;
          const uid = Number(msg.uid || 0);
          if (!msg.source) {
            if (folder.useCursor && uid > highestUid) highestUid = uid;
            continue;
          }

          const mail = await simpleParser(msg.source);
          const attachments = Array.isArray(mail.attachments) ? mail.attachments : [];
          const invoiceFiles = attachments.filter((att) => /\.(csv|xlsx|xlsm|tsv|txt)$/i.test(String(att.filename || '')));
          if (invoiceFiles.length === 0) {
            if (folder.useCursor && uid > highestUid) highestUid = uid;
            continue;
          }

          let uidHadError = false;
          const emailFrom = mail.from?.text || '';
          const emailSubject = mail.subject || '';
          for (const att of invoiceFiles) {
            attachmentsChecked += 1;
            try {
              const res = await ingestInvoiceSpreadsheet({
                file_base64: Buffer.from(att.content).toString('base64'),
                filename: att.filename || `gmail_${uid}.csv`,
                source: 'gmail',
                emailUid: uid,
                emailFrom,
                emailSubject,
                strictSignature: true,
                openwa,
                notifyOwner,
              });
              if (res.invoices?.length) createdAll.push(...res.invoices);
              if (res.duplicates?.length) duplicatesAll.push(...res.duplicates);
            } catch (attErr) {
              uidHadError = true;
              logActivity('GmailSync', 'warn', `Skipped attachment ${att.filename} (UID ${uid}): ${attErr.message}`);
            }
          }
          // Advance INBOX UID cursor only when the email's attachments processed cleanly so transient errors retry automatically.
          if (folder.useCursor && !uidHadError && uid > highestUid) highestUid = uid;
        }
      } finally {
        lock.release();
      }
    }

    await client.logout();
    let prunedCount = 0;
    if (inboxScannedCleanly && spamScannedCleanly) {
      const gmailRows = db.prepare("SELECT invoice_id, email_uid FROM purchase_invoices WHERE source = 'gmail' AND email_uid > 0").all();
      const delStmt = db.prepare('DELETE FROM purchase_invoices WHERE invoice_id = ?');
      for (const gr of gmailRows) {
        if (!activeGmailUids.has(Number(gr.email_uid))) {
          delStmt.run(gr.invoice_id);
          prunedCount += 1;
        }
      }
      if (prunedCount > 0) {
        logActivity('GmailSync', 'info', `Removed ${prunedCount} invoice(s) cleared from Gmail Inbox/Spam`);
      }
    }

    const syncAt = nowIstIso();
    db.prepare('UPDATE business_profile SET gmail_last_uid = ?, gmail_last_sync_at = ?, updated_at = ? WHERE id = 1')
      .run(highestUid, syncAt, syncAt);

    if (createdAll.length > 0) {
      logActivity('GmailSync', 'success', `Synced ${createdAll.length} new invoice(s) from Gmail (${messagesScanned} emails checked)`);
    }
    return {
      ok: true,
      messages_scanned: messagesScanned,
      attachments_checked: attachmentsChecked,
      created_count: createdAll.length,
      duplicate_count: duplicatesAll.length,
      pruned_count: prunedCount,
      last_uid: highestUid,
      last_sync_at: syncAt,
      invoices: createdAll,
      duplicates: duplicatesAll,
    };
  } catch (err) {
    try { client.close(); } catch { /* ignore */ }
    logActivity('GmailSync', 'error', `Gmail sync failed: ${err.message}`);
    throw err instanceof GatewayError ? err : new GatewayError(`Gmail sync failed: ${err.message}`, 500, 'GMAIL_SYNC_FAILED');
  } finally {
    gmailSyncRunning = false;
  }
}

/** Handle owner WhatsApp commands related to Purchase Invoices (INV, APPROVE INV, SKIP INV). */
async function handleOwnerInvoiceCommand(openwa, { text = '', replyTarget = '' } = {}) {
  const raw = String(text || '').trim();
  const upper = raw.toUpperCase();

  const isListInv = /^(INV|INVOICES)$/i.test(upper);
  const approveMatch = raw.match(/^(?:APPROVE|IMPORT|EXPORT)\s+INV(?:OICE)?(?:\s+(.+))?$/i);
  const skipMatch = raw.match(/^(?:SKIP|REJECT|IGNORE)\s+INV(?:OICE)?(?:\s+(.+))?$/i);

  if (!isListInv && !approveMatch && !skipMatch) {
    return { handled: false };
  }

  const reply = async (msg) => {
    if (replyTarget && openwa && openwa.isLive()) {
      await openwa.sendText(replyTarget, msg).catch(() => {});
    }
    return msg;
  };

  if (isListInv) {
    const pending = db.prepare("SELECT * FROM purchase_invoices WHERE status = 'Pending' ORDER BY created_at DESC LIMIT 5").all();
    if (!pending.length) {
      const msg = 'No pending purchase invoices right now.';
      await reply(msg);
      return { handled: true, action: 'list_invoices', message: msg };
    }
    const lines = [`*${pending.length} Pending Purchase Invoice(s):*`];
    for (const r of pending) {
      lines.push(`• *${r.bill_no}* — ${r.supplier_name} (${r.item_count} items, ₹${round2(r.reported_net_amt || r.computed_net_amt)})`);
    }
    lines.push('\nReply *APPROVE INV <billno>* (or *APPROVE INV*) to export CSV for Samarth.');
    const msg = lines.join('\n');
    await reply(msg);
    return { handled: true, action: 'list_invoices', count: pending.length, message: msg };
  }

  const selector = String((approveMatch && approveMatch[1]) || (skipMatch && skipMatch[1]) || '').trim();
  let targetRow = null;
  if (selector) {
    targetRow = db.prepare(
      "SELECT * FROM purchase_invoices WHERE status = 'Pending' AND (UPPER(bill_no) = UPPER(?) OR UPPER(invoice_id) = UPPER(?)) ORDER BY created_at DESC LIMIT 1"
    ).get(selector, selector);
    if (!targetRow) {
      targetRow = db.prepare(
        "SELECT * FROM purchase_invoices WHERE status = 'Pending' AND UPPER(bill_no) LIKE UPPER(?) ORDER BY created_at DESC LIMIT 1"
      ).get(`%${selector}%`);
    }
  } else {
    targetRow = db.prepare("SELECT * FROM purchase_invoices WHERE status = 'Pending' ORDER BY created_at DESC LIMIT 1").get();
  }

  if (!targetRow) {
    const msg = selector
      ? `No pending purchase invoice found matching "${selector}".`
      : 'No pending purchase invoices found right now.';
    await reply(msg);
    return { handled: true, action: 'invoice_not_found', message: msg };
  }

  if (skipMatch) {
    db.prepare("UPDATE purchase_invoices SET status = 'Skipped', approved_at = ?, approved_by = 'Owner WhatsApp' WHERE invoice_id = ?")
      .run(nowIstIso(), targetRow.invoice_id);
    logActivity('PurchaseInvoices', 'info', `Owner skipped invoice ${targetRow.bill_no} (${targetRow.supplier_name}) via WhatsApp`);
    const msg = `Skipped purchase invoice *${targetRow.bill_no}* (${targetRow.supplier_name}).`;
    await reply(msg);
    return { handled: true, action: 'invoice_skipped', invoice_id: targetRow.invoice_id, message: msg };
  }

  const res = await approveAndExportInvoice(targetRow.invoice_id, { by: 'Owner WhatsApp', openwa });
  const msg = res.written_to_samarth_dir
    ? `Exported *${targetRow.bill_no}* (${targetRow.supplier_name}) to Samarth Import folder: \`${res.exported_csv_path}\``
    : `Approved *${targetRow.bill_no}* (${targetRow.supplier_name}). Samarth Import CSV sent/ready.`;
  await reply(msg);
  return { handled: true, action: 'invoice_exported', invoice_id: targetRow.invoice_id, result: res, message: msg };
}

function inferSamarthItemType(description = '', packing = '') {
  const txt = `${description} ${packing}`.toUpperCase();
  if (/\b(SOAP|TOOTHPASTE|PASTE|SHAMPOO|LOTION|FACE\s*WASH|HAIR\s*OIL|CONDITIONER|PERFUME|DEO|BRUSH|SANITARY|DIAPER|WIPES|BABY|COSMETIC|SUNSCREEN|CREAM\s*SPF)\b/.test(txt)) {
    return 'G - General';
  }
  return 'M - Medical';
}

function generateUniqueCompanyCode(name = '', usedCodes = new Set()) {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const letters = String(name || '').toUpperCase().replace(/[^A-Z]/g, '');
  const prefix = (letters.slice(0, 2) || 'CO').padEnd(2, 'X');
  for (let attempt = 0; attempt < 50; attempt++) {
    const bytes = crypto.randomBytes(2);
    let suffix = '';
    for (let i = 0; i < 2; i++) suffix += alphabet[bytes[i] % alphabet.length];
    // 4-char code fits Samarth's Company Master Code column limit without triggering ADO 80040e21.
    const code = `${prefix}${suffix}`;
    if (!usedCodes.has(code)) {
      usedCodes.add(code);
      return code;
    }
  }
  const fallback = `${prefix}${crypto.randomBytes(1).toString('hex').toUpperCase()}`;
  usedCodes.add(fallback);
  return fallback;
}

/** Build a Samarth-ready Company Master + Item Master plan for an ingested purchase invoice. */
function buildSamarthMasterPlan(invoiceId) {
  const row = db.prepare('SELECT * FROM purchase_invoices WHERE invoice_id = ?').get(invoiceId);
  if (!row) throw new GatewayError('Invoice not found', 404, 'INVOICE_NOT_FOUND');

  const rawHeaders = String(row.raw_headers_json || '').toLowerCase();
  const samarthFormat = (rawHeaders.includes('invoice number') && rawHeaders.includes('product name'))
    ? 'CGMktg'
    : 'Samarth';
  const items = JSON.parse(row.items_json || '[]');
  const cacheByKey = new Map();
  try {
    for (const cr of db.prepare('SELECT item_key, samarth_code, samarth_desc FROM samarth_item_cache').all()) {
      cacheByKey.set(cr.item_key, cr);
    }
  } catch { /* table optional in older dbs */ }
  const usedCodes = new Set();
  const companyMap = new Map();

  const itemPlans = items.map((it) => {
    const companyName = String(it.company_name || it.manf || row.supplier_name || 'GENERAL').trim().toUpperCase();
    const companyKey = companyName.replace(/\s+/g, ' ');
    if (!companyMap.has(companyKey)) {
      companyMap.set(companyKey, {
        code: generateUniqueCompanyCode(companyName, usedCodes),
        name: companyName,
        manufacturer: String(it.manf || '').trim().toUpperCase(),
      });
    }
    const comp = companyMap.get(companyKey);
    const itemType = inferSamarthItemType(it.item_description, it.packing);
    const igst = Number(it.sgst_per || 0) + Number(it.cgst_per || 0) > 0 && Number(it.igst_amt || 0) === 0
      ? round2(Number(it.sgst_per || 0) + Number(it.cgst_per || 0))
      : round2(Number(it.igst_per || 0) || (Number(it.sgst_per || 0) + Number(it.cgst_per || 0)));

    const descUpper = String(it.item_description || '').trim().toUpperCase();
    const packUpper = String(it.packing || '').trim().toUpperCase();
    const cacheHit = cacheByKey.get(samarthCacheKey(descUpper, packUpper));

    return {
      sr_no: it.sr_no,
      supplier_item_code: String(it.item_code || '').trim(),
      description: descUpper,
      packing: packUpper,
      item_type: itemType,
      category: itemType === 'G - General' ? 'GENERAL' : 'ETHICAL',
      manufacturer: String(it.manf || comp.manufacturer || comp.name.slice(0, 6)).trim().toUpperCase(),
      company_code: comp.code,
      company_name: comp.name,
      hsn_code: String(it.hsn_code || '').trim(),
      mrp: round2(it.mrp),
      bill_rate: round2(it.rate || it.ptr),
      sgst_per: round2(it.sgst_per),
      cgst_per: round2(it.cgst_per),
      igst_per: igst,
      samarth_item_code: it.samarth_item_code || '',
      samarth_medicine_name: it.samarth_medicine_name || '',
      samarth_match_score: Number(it.samarth_match_score || 0),
      cached_samarth_code: String(cacheHit?.samarth_code || '').trim(),
      cached_samarth_desc: String(cacheHit?.samarth_desc || '').trim(),
      needs_master_hint: !it.samarth_item_code && !it.samarth_medicine_name && !cacheHit?.samarth_code,
    };
  });
  itemPlans.sort((a, b) => Number(b.needs_master_hint) - Number(a.needs_master_hint));

  return {
    ok: true,
    invoice_id: row.invoice_id,
    bill_no: row.bill_no,
    supplier_name: row.supplier_name,
    samarth_format: samarthFormat,
    exported_csv_path: row.exported_csv_path || row.raw_csv_path,
    companies: Array.from(companyMap.values()),
    items: itemPlans,
  };
}

async function enrichSamarthMasterPlanWithPharmarack(plan) {
  if (!plan || !Array.isArray(plan.items) || !plan.items.length) return plan;
  let prRes;
  try {
    prRes = await pharmarack.lookupMedicineMetadata(plan.items);
  } catch {
    return plan;
  }
  if (!prRes?.ok || !prRes.matches) return plan;

  const usedCodes = new Set();
  const companyMap = new Map();
  let enrichedCount = 0;

  for (const it of plan.items) {
    const key = samarthCacheKey(it.description, it.packing);
    const hit = prRes.matches[key];
    if (hit) {
      it.pharmarack_company = hit.company_name || '';
      it.pharmarack_mrp = round2(hit.mrp || 0);
      it.pharmarack_packing = hit.packing || '';
      if (hit.generic_group) {
        it.generic_group = hit.generic_group;
      }
      it.metadata_source = 'pharmarack';
      // Prefer authoritative Pharmarack company name over CSV abbreviations / supplier fallbacks.
      if (hit.company_name) {
        it.company_name = hit.company_name;
        it.manufacturer = hit.manufacturer || hit.company_name.slice(0, 12);
      }
      // Fill MRP from Pharmarack whenever missing/0 on the invoice CSV.
      if (Number(it.mrp || 0) <= 0 && Number(hit.mrp || 0) > 0) {
        it.mrp = round2(hit.mrp);
      }
      enrichedCount += 1;
    }
    const companyName = String(it.company_name || 'GENERAL').trim().toUpperCase();
    const companyKey = companyName.replace(/\s+/g, ' ');
    if (!companyMap.has(companyKey)) {
      companyMap.set(companyKey, {
        code: generateUniqueCompanyCode(companyName, usedCodes),
        name: companyName,
        manufacturer: String(it.manufacturer || '').trim().toUpperCase(),
      });
    }
    it.company_code = companyMap.get(companyKey).code;
  }

  plan.companies = Array.from(companyMap.values());
  plan.pharmarack_enriched_count = enrichedCount;
  if (enrichedCount > 0) {
    logActivity('Pharmarack', 'info', `Enriched ${enrichedCount}/${plan.items.length} item(s) with Pharmarack company/MRP for ${plan.bill_no}`);
  }
  return plan;
}

module.exports = {
  EBILL_CANONICAL_COLUMNS,
  INVOICE_HEADER_ALIASES,
  parseInvoiceDate,
  checkExpiryStatus,
  hasInvoiceSignature,
  inferSamarthItemType,
  generateUniqueCompanyCode,
  buildSamarthMasterPlan,
  enrichSamarthMasterPlanWithPharmarack,
  formatInvoiceRowForApi,
  formatOwnerInvoiceWhatsAppAlert,
  formatOwnerInwardCompletedWhatsAppAlert,
  formatOwnerInwardFailedWhatsAppAlert,
  formatOwnerNewMastersWhatsAppAlert,
  notifyOwnerOfInwardCompleted,
  notifyOwnerOfInwardFailed,
  ingestInvoiceSpreadsheet,
  getInvoiceCsvText,
  approveAndExportInvoice,
  resolveDistributorForInvoice,
  callSamarthAgent,
  isSamarthAgentConnError,
  summarizeSamarthMapping,
  logSamarthMappingResult,
  ensureSamarthMastersForInvoice,
  runSamarthAutomatorForInvoice,
  testGmailConnection,
  syncGmailInvoices,
  handleOwnerInvoiceCommand,
};
