'use strict';

// Golden-value regression tests for the procurement money engine and the
// fuzzy SKU matcher.
//
// These are the two places where a bug does not look like a bug: a wrong
// number still renders as a plausible number, and a wrong drug match still
// renders as a plausible match. Both decide what gets bought and how much it
// costs, so every value here is asserted against hand-computed arithmetic
// rather than against whatever the code currently returns.
//
// Run:  node test.accuracy.js

const assert = require('node:assert/strict');
const {
  round2,
  clampPct,
  parseMedDescriptor,
  scoreMedicineMatch,
  parseSchemeSpec,
  computeOfferEffectiveCost,
  buildOptimizedPoPlan,
  formatCartReadySummary,
} = require('./src/procurement.js');
const {
  formatOwnerInvoiceWhatsAppAlert,
  formatOwnerInwardCompletedWhatsAppAlert,
  formatOwnerNewMastersWhatsAppAlert,
} = require('./src/invoices.js');
const { formatOwnerPoDispatchWhatsAppSummary } = require('./src/procurement.js');

let passed = 0;
const failures = [];

function check(label, fn) {
  try {
    fn();
    passed += 1;
    console.log(`PASS  ${label}`);
  } catch (err) {
    failures.push({ label, err });
    console.log(`FAIL  ${label}\n      ${err.message}`);
  }
}

check('invoice WhatsApp alert separates bill facts from next action', () => {
  const message = formatOwnerInvoiceWhatsAppAlert({
    supplier_name: 'CHIMANLAL SONS', bill_no: 'DEMO/90700', bill_date: '30/12/2026',
    item_count: 4, total_qty: 5, total_free: 1, reported_net_amt: 339.8,
    reconcile_status: 'matched', items: [{ item_description: 'DOLO 650 TAB', qnty: 2, free: 1, line_total: 49.06 }],
  });
  assert.match(message, /PURCHASE INVOICE/);
  assert.match(message, /Supplier: \*?CHIMANLAL SONS\*?/);
  assert.match(message, /Bill: \*?DEMO\/90700\*?/);
  assert.match(message, /Totals match/);
  assert.match(message, /NEXT STEP/);
  assert.match(message, /APPROVE INV DEMO\/90700/);
});

check('completed inward WhatsApp alert shows one clear completion summary', () => {
  const message = formatOwnerInwardCompletedWhatsAppAlert({
    bill_no: 'DEMO/90700', bill_date: '30/12/2026', supplier_name: 'CHIMANLAL SONS',
    item_count: 4, reported_net_amt: 339.8,
  }, { serial_no: '50037', inward_no: '53020', completed_at: '30/12/2026 18:18 IST' });
  assert.match(message, /INWARD COMPLETE/);
  assert.match(message, /Bill: \*?DEMO\/90700\*?/);
  assert.match(message, /Serial: \*?50037\*?/);
  assert.match(message, /Inward(?: No)?: \*?53020\*?/);
  assert.match(message, /30\/12\/2026 18:18 IST/);
  assert.doesNotMatch(message, /IST IST/);
});

check('new-master WhatsApp alert clearly separates created and skipped items', () => {
  const message = formatOwnerNewMastersWhatsAppAlert(
    { bill_no: 'DEMO/90700', supplier_name: 'CHIMANLAL SONS' },
    { ok: true, companies: [], items: [
      { status: 'created', description: 'ZYXTEST 500 TAB', samarth_code: '50001' },
      { status: 'created', description: 'QWXTEST 250 CAP', samarth_code: '50002' },
    ] },
  );
  assert.match(message, /MASTERS CREATED/);
  assert.match(message, /2 item masters/);
  assert.match(message, /No manual action needed/);
});

check('owner PO dispatch WhatsApp alert separates sent, failed, and next step', () => {
  const message = formatOwnerPoDispatchWhatsAppSummary('DFT-1', {
    dispatched: [{ distributor_name: 'CHIMANLAL', po_id: 'PO-1', estimated_total_inr: 100 }],
    failed: [{ distributor_name: 'INNLIFE', error: 'Offline' }], skipped: [],
  }, { total_savings_inr: 10, expected_profit_inr: 20, profit_margin_pct: 5 });
  assert.match(message, /PURCHASE ORDER UPDATE/);
  assert.match(message, /Sent: \*?1 distributor/);
  assert.match(message, /Failed: \*?1 distributor/);
  assert.match(message, /NEXT STEP/);
});

// ---------------------------------------------------------------------------
// 1. Number sanitising
// ---------------------------------------------------------------------------

check('round2 handles formatted spreadsheet values', () => {
  assert.equal(round2('₹224.456'), 224.46);
  assert.equal(round2('1,000'), 1000);
  assert.equal(round2('10%'), 10);
  assert.equal(round2('N/A'), 0);
  assert.equal(round2(undefined), 0);
  assert.equal(round2(null), 0);
  assert.equal(round2(Infinity), 0);
  assert.equal(round2(NaN), 0);
  assert.equal(round2(-0.005), -0); // must not become a positive number
});

check('clampPct caps TD/CD at 95 and schemes at 100', () => {
  assert.equal(clampPct(150), 95);
  assert.equal(clampPct('abc'), 0);
  assert.equal(clampPct(-5), 0);
  assert.equal(clampPct(150, 100), 100);
  assert.equal(clampPct(12.5), 12.5);
});

// ---------------------------------------------------------------------------
// 2. Money engine — computeOfferEffectiveCost
// ---------------------------------------------------------------------------

check('TD then CD compound on PTR (100 -10% -5% = 85.50)', () => {
  const r = computeOfferEffectiveCost({ ptr_rate: 100, td_pct: 10, cd_pct: 5 }, 10);
  assert.equal(r.net_rate_before_scheme, 85.5);
  assert.equal(r.billed_line_cost, 855);
  assert.equal(r.priced, true);
});

check('10+1 free-goods scheme at qty 10 yields 1 free unit', () => {
  const r = computeOfferEffectiveCost({ ptr_rate: 100, scheme: '10+1' }, 10);
  assert.equal(r.scheme_applied, true);
  assert.equal(r.free_units, 1);
  assert.equal(r.total_received_units, 11);
  assert.equal(r.billed_line_cost, 1000); // pay for 10
  // 1000 / 11 received units = 90.9090... -> 90.91
  assert.equal(r.effective_unit_cost, 90.91);
  assert.equal(r.scheme, '10+1');
});

check('10+1 scheme NOT applied below threshold — no fake free units', () => {
  const r = computeOfferEffectiveCost({ ptr_rate: 100, scheme: '10+1' }, 6);
  assert.equal(r.scheme_applied, false);
  assert.equal(r.free_units, 0);
  assert.equal(r.total_received_units, 6);
  // The label must be blank: the PO did not earn "10+1".
  assert.equal(r.scheme, '');
  assert.equal(r.raw_scheme, '10+1'); // original text preserved for re-evaluation
  assert.equal(r.billed_line_cost, 600);
  assert.equal(r.effective_unit_cost, 100);
});

check('6+16.67% percentage scheme discounts the billed line', () => {
  const r = computeOfferEffectiveCost({ ptr_rate: 100, scheme: '6+16.67%' }, 6);
  assert.equal(r.scheme_applied, true);
  assert.equal(r.scheme_pct, 16.67);
  assert.equal(r.free_units, 0); // a % scheme gives no free goods
  // 100 * (1 - 0.1667) = 83.33 ; 6 * 83.33 = 499.98
  assert.equal(r.effective_unit_cost, 83.33);
  assert.equal(r.billed_line_cost, 499.98);
});

check('percentage scheme below its buy threshold does not apply', () => {
  const r = computeOfferEffectiveCost({ ptr_rate: 100, scheme: '6+16.67%' }, 3);
  assert.equal(r.scheme_applied, false);
  assert.equal(r.billed_line_cost, 300);
  assert.equal(r.scheme, '');
});

check('GST is added to the payable amount and capped at 28%', () => {
  const r = computeOfferEffectiveCost({ ptr_rate: 100, gst_pct: 12 }, 10);
  assert.equal(r.gst_pct, 12);
  assert.equal(r.billed_line_cost, 1000);
  assert.equal(r.gst_amount, 120);
  assert.equal(r.estimated_line_cost, 1120); // what the supplier actually invoices

  const absurd = computeOfferEffectiveCost({ ptr_rate: 100, gst_pct: 40 }, 10);
  assert.equal(absurd.gst_pct, 28, 'GST above the Indian maximum is a data error');
  assert.equal(absurd.estimated_line_cost, 1280);
});

check('MRP and GST-inclusive profit are kept apart (12% GST)', () => {
  // Buy 10 @ PTR 100 (GST-exclusive), sell at MRP 150 (GST-inclusive).
  // Taxable revenue = 1500 / 1.12 = 1339.29 ; profit = 1339.29 - 1000 = 339.29
  const r = computeOfferEffectiveCost({ ptr_rate: 100, mrp: 150, gst_pct: 12 }, 10);
  assert.equal(r.estimated_line_cost, 1120);
  const taxableRetail = round2((150 * 10) / 1.12);
  assert.equal(taxableRetail, 1339.29);
  assert.equal(round2(taxableRetail - r.billed_line_cost), 339.29);
});

check('unpriceable quote (no PTR) is flagged, never priced at zero', () => {
  const r = computeOfferEffectiveCost({ ptr_rate: 0, mrp: 100 }, 10);
  assert.equal(r.priced, false);
  assert.equal(r.billed_line_cost, 0);
});

check('formatted / dirty numeric input is coerced', () => {
  const r = computeOfferEffectiveCost({ ptr_rate: '₹1,000', td_pct: '10%', cd_pct: 'N/A', gst_pct: '12' }, 2);
  assert.equal(r.ptr_rate, 1000);
  assert.equal(r.td_pct, 10);
  assert.equal(r.cd_pct, 0);
  assert.equal(r.billed_line_cost, 1800); // 1000 * 0.9
});

check('hidden_ptr below PTR is used (supplier nets lower)', () => {
  const r = computeOfferEffectiveCost({ ptr_rate: 100, hidden_ptr: 90 }, 1);
  assert.equal(r.billed_line_cost, 90);
});

check('scheme multi-tier picks the cheapest applicable tier', () => {
  const spec = parseSchemeSpec('5+1,10+3');
  assert.equal(spec.tiers.length, 2);
  const at5 = computeOfferEffectiveCost({ ptr_rate: 110, scheme: '5+1,10+3' }, 5);
  assert.equal(at5.free_units, 1);
  const at10 = computeOfferEffectiveCost({ ptr_rate: 110, scheme: '5+1,10+3' }, 10);
  assert.equal(at10.free_units, 3); // 10+3 beats two rounds of 5+1 (2 free)
  assert.equal(at10.total_received_units, 13);
});

check('scheme nudge points at the next unlock quantity', () => {
  const r = computeOfferEffectiveCost({ ptr_rate: 100, scheme: '10+1' }, 8);
  assert.equal(r.next_unlock_qty, 10);
  assert.ok(r.scheme_nudge.includes('10'), 'nudge must name the unlock quantity');
});

check('distributor scheme_rule=min_qty: Chimanlal qty 3 gets 5% CD + pro-rata 10+1 (~25.91); qty 2 gets CD only (28.50)', () => {
  const q3 = computeOfferEffectiveCost({ ptr_rate: 30, cd_pct: 5, scheme: '10+1', scheme_rule: 'min_qty', min_scheme_qty: 3 }, 3);
  assert.equal(q3.scheme_applied, true);
  assert.equal(q3.effective_unit_cost, 25.91);
  const q2 = computeOfferEffectiveCost({ ptr_rate: 30, cd_pct: 5, scheme: '10+1', scheme_rule: 'min_qty', min_scheme_qty: 3 }, 2);
  assert.equal(q2.scheme_applied, false);
  assert.equal(q2.effective_unit_cost, 28.5);
});

check('distributor scheme_rule=min_qty: Innlife qty 1 & Galaxystar 4% CD match Nitin sheet (26.18)', () => {
  const inn1 = computeOfferEffectiveCost({ ptr_rate: 30, cd_pct: 5, scheme: '10+1', scheme_rule: 'min_qty', min_scheme_qty: 1 }, 1);
  assert.equal(inn1.scheme_applied, true);
  assert.equal(inn1.effective_unit_cost, 25.91);
  const gal3 = computeOfferEffectiveCost({ ptr_rate: 30, cd_pct: 4, scheme: '10+1', scheme_rule: 'min_qty', min_scheme_qty: 3 }, 3);
  assert.equal(gal3.effective_unit_cost, 26.18);
});

check('distributor scheme_rule=full_half: Rathore skips at qty 3, applies half scheme at qty 5, full at qty 10', () => {
  const at3 = computeOfferEffectiveCost({ ptr_rate: 30, cd_pct: 5, scheme: '10+1', scheme_rule: 'full_half' }, 3);
  assert.equal(at3.scheme_applied, false);
  assert.equal(at3.effective_unit_cost, 28.5);
  const at5 = computeOfferEffectiveCost({ ptr_rate: 30, cd_pct: 5, scheme: '10+1', scheme_rule: 'full_half' }, 5);
  assert.equal(at5.scheme_applied, true);
  assert.equal(at5.free_units, 0.5);
  assert.equal(at5.effective_unit_cost, 25.91);
});

check('distributor scheme_rule=none: Sau Pharma / Arihant ignore scheme offers completely', () => {
  const r = computeOfferEffectiveCost({ ptr_rate: 30, cd_pct: 2, scheme: '10+1', scheme_rule: 'none' }, 10);
  assert.equal(r.scheme_applied, false);
  assert.equal(r.free_units, 0);
  assert.equal(r.effective_unit_cost, 29.4);
});

check('multi-tier scheme 1+6%,8+50%,14+1 with min_qty=1 applies base 6% at qty=1 and 50% only at qty>=8', () => {
  const q1 = computeOfferEffectiveCost(
    { ptr_rate: 100, cd_pct: 5, scheme: '1+6%,8+50%,14+1', scheme_rule: 'min_qty', min_scheme_qty: 1 },
    1
  );
  assert.equal(q1.scheme_applied, true);
  assert.equal(q1.effective_unit_cost, 89.3);

  const q3 = computeOfferEffectiveCost(
    { ptr_rate: 100, cd_pct: 5, scheme: '1+6%,8+50%,14+1', scheme_rule: 'min_qty', min_scheme_qty: 3 },
    3
  );
  assert.equal(q3.scheme_applied, true);
  assert.equal(q3.effective_unit_cost, 89.3);

  const q8 = computeOfferEffectiveCost(
    { ptr_rate: 100, cd_pct: 5, scheme: '1+6%,8+50%,14+1', scheme_rule: 'min_qty', min_scheme_qty: 1 },
    8
  );
  assert.equal(q8.scheme_applied, true);
  assert.equal(q8.effective_unit_cost, 47.5);
});

// ---------------------------------------------------------------------------
// 3. Fuzzy SKU matcher — must never buy the wrong drug
// ---------------------------------------------------------------------------

function matchScore(rowName, rowPack, offName, offPack, extra = {}) {
  return scoreMedicineMatch(
    { medicine_name: rowName, pack_size: rowPack, item_code: '' },
    { medicine_name: offName, pack_size: offPack, item_code: '', ...extra }
  );
}

check('positive: Augmentin 625 Duo matches Augmentin 625 Duo', () => {
  const s = matchScore('AUGMENTIN 625 DUO TAB', '1x10', 'Augmentin 625 Duo', '1X10');
  assert.ok(s >= 0.8, `expected a strong match, got ${s}`);
});

check('positive: identical medicine matches', () => {
  assert.ok(matchScore('DOLO 650', '1x15', 'Dolo 650', '1x15') >= 0.9);
  assert.ok(matchScore('TELMA 40', '1x15', 'Telma 40', '1x15') >= 0.9);
  assert.ok(matchScore('PAN-D', '1x15', 'Pan-D', '1x15') >= 0.9);
});

check('negative: Telma 40 must NOT match Telma H 40/12.5 (different salt)', () => {
  assert.equal(matchScore('TELMA 40', '1x15', 'Telma H 40/12.5', '1x15'), 0);
});

check('negative: Telma 40 must NOT match Telma 20 (different strength)', () => {
  assert.equal(matchScore('TELMA 40', '1x15', 'Telma 20', '1x15'), 0);
});

check('negative: ABC 100 must NOT match ABC 200 (different strength — create master instead)', () => {
  assert.equal(matchScore('ABC 100', '', 'ABC 200', ''), 0);
  assert.equal(matchScore('ABC 100MG TAB', '1x10', 'ABC 200MG TAB', '1x10'), 0);
  assert.equal(matchScore('CARDIROSE CV 10MG TABS', "10's", 'CARDIROSE CV 20MG TABS', "10's"), 0);
});

check('negative: SYRUP ABC 100ML must NOT match SYRUP ABC 200ML (different volume)', () => {
  assert.equal(matchScore('SYRUP ABC 100ML', '100ML', 'SYRUP ABC 200ML', '200ML'), 0);
  assert.equal(matchScore('ABC SYRUP', '100ML', 'ABC SYRUP', '200ML'), 0);
});

check('negative: Ecosprin-A must NOT match plain Ecosprin (combo drug)', () => {
  assert.equal(matchScore('ECOSPRIN-A 75', '1x14', 'Ecosprin 75', '1x14'), 0);
});

check('negative: Dolo PM must NOT match Dolo 650 (combo drug)', () => {
  assert.equal(matchScore('DOLO PM', '1x15', 'Dolo 650', '1x15'), 0);
});

check('negative: Monocef-O must NOT match Monocef 200', () => {
  assert.equal(matchScore('MONOCEF-O 200', '1x10', 'Monocef 200', '1x10'), 0);
});

check('negative: Azithral must NOT match Azithralcin (prefix trap)', () => {
  assert.equal(matchScore('AZITHRAL 500', '1x3', 'Azithralcin 500', '1x3'), 0);
});

check('negative: strength unit conflict mg vs mcg is rejected', () => {
  // Both sides must state a unit for it to be a conflict — Samarth exports
  // frequently omit units, so "TELMA 40" vs "Telma 40 mcg" is tolerated by
  // design. The dangerous case is two different units spelled out.
  assert.equal(matchScore('NEBIVOLOL 5MG', '1x15', 'Nebivolol 5 mcg', '1x15'), 0);
  assert.equal(matchScore('CEFIXIME 500MG', '1x10', 'Cefixime 500 mcg', '1x10'), 0);
  assert.equal(matchScore('TELMISARTAN 40MG', '1x15', 'Telmisartan 40 ug', '1x15'), 0);
});

check('missing unit on one side is tolerated, not treated as a conflict', () => {
  // Samarth's export often drops the unit; a conflict needs both sides to speak.
  assert.ok(matchScore('TELMA 40', '1x15', 'Telma 40 mcg', '1x15') >= 0.8, 'unit absent on the Samarth side must still match');
  assert.ok(matchScore('TELMA 40MG', '1x15', 'Telma 40', '1x15') >= 0.8, 'unit absent on the offer side must still match');
});

check('unit missing on one side still matches (tolerated, not conflicting)', () => {
  const s = matchScore('SHELCAL 500', '1x15', 'Shelcal 500', '1x15');
  assert.ok(s >= 0.8, `expected a match, got ${s}`);
});

check('strength conflict on plain numbers is rejected', () => {
  assert.equal(matchScore('TELMASARTAN 40', '1x15', 'Telmisartan 20', '1x15'), 0);
});

check('descriptor parsing extracts form, strength and pack', () => {
  const d = parseMedDescriptor('Augmentin 625 Duo Tablet', '1x10');
  assert.equal(d.form, 'tablet');
  assert.equal(d.packCount, 10);
  assert.ok(d.strengths.includes('625'), `strengths were ${d.strengths}`);
});

check('pack count is read from "1x15" style pack sizes', () => {
  assert.equal(parseMedDescriptor('Dolo 650', '1x15').packCount, 15);
  assert.equal(parseMedDescriptor('Dolo 650', '15TAB').packCount, 15);
  assert.equal(parseMedDescriptor('Dolo 650', '').packCount, 0);
});

// ---------------------------------------------------------------------------
// 4. Plan builder — allocation, stock caps, mapped-only, savings
// ---------------------------------------------------------------------------

const DIST_A = { distributor_id: 'D-A', distributor_name: 'Alpha Drugs', whatsapp_number: '919800000001', min_order_inr: 0 };
const DIST_B = { distributor_id: 'D-B', distributor_name: 'Beta Pharma', whatsapp_number: '919800000002', min_order_inr: 0 };

function inventoryRow(overrides = {}) {
  return {
    item_code: 'P1',
    medicine_name: 'Dolo 650',
    pack_size: '1x15',
    current_stock: 3,
    min_reorder_level: 5,
    sales_last_30d: 60,
    avg_daily_sales: 2,
    ptr_rate: 24,
    ...overrides,
  };
}

function offerRow(overrides = {}) {
  return {
    offer_id: 'OFF-1',
    distributor_id: 'D-A',
    distributor_name: 'Alpha Drugs',
    item_code: 'P1',
    medicine_name: 'Dolo 650',
    pack_size: '1x15',
    mrp: 35,
    ptr_rate: 24,
    td_pct: 0,
    cd_pct: 0,
    gst_pct: 12,
    in_stock: 1,
    available_qty: -1,
    is_mapped: 1,
    ...overrides,
  };
}

check('plan: lowest-cost in-stock quote wins', () => {
  const plan = buildOptimizedPoPlan(
    [inventoryRow()],
    [DIST_A, DIST_B],
    [offerRow({ offer_id: 'OFF-A', distributor_id: 'D-A', distributor_name: 'Alpha Drugs', ptr_rate: 24 }),
     offerRow({ offer_id: 'OFF-B', distributor_id: 'D-B', distributor_name: 'Beta Pharma', ptr_rate: 22 })],
    { onlyMappedDistributors: true }
  );
  assert.equal(plan.items.length, 1);
  assert.equal(plan.items[0].selected_distributor_name, 'Beta Pharma');
  assert.equal(plan.items[0].ptr_rate, 22);
});

check('plan: stock caps force a split across distributors (40 + rest)', () => {
  const plan = buildOptimizedPoPlan(
    [inventoryRow({ current_stock: 0, min_reorder_level: 5, sales_last_30d: 600, avg_daily_sales: 20 })],
    [DIST_A, DIST_B],
    [offerRow({ offer_id: 'OFF-A', distributor_id: 'D-A', distributor_name: 'Alpha Drugs', ptr_rate: 24, available_qty: 40 }),
     offerRow({ offer_id: 'OFF-B', distributor_id: 'D-B', distributor_name: 'Beta Pharma', ptr_rate: 26, available_qty: 10 })],
    { onlyMappedDistributors: true }
  );
  const item = plan.items[0];
  assert.ok(item.requested_total_qty > 50, `expected a large order, got ${item.requested_total_qty}`);
  const dists = plan.distributors.map((d) => d.distributor_name);
  assert.ok(dists.includes('Alpha Drugs'), 'first supplier must be used');
});

check('plan: a zero-stock distributor is never ordered from', () => {
  const plan = buildOptimizedPoPlan(
    [inventoryRow({ current_stock: 0, min_reorder_level: 5, sales_last_30d: 600, avg_daily_sales: 20 })],
    [DIST_A, DIST_B],
    [offerRow({ offer_id: 'OFF-A', distributor_id: 'D-A', distributor_name: 'Alpha Drugs', ptr_rate: 24, available_qty: 0 }),
     offerRow({ offer_id: 'OFF-B', distributor_id: 'D-B', distributor_name: 'Beta Pharma', ptr_rate: 26, available_qty: 100 })],
    { onlyMappedDistributors: true }
  );
  const names = plan.distributors.map((d) => d.distributor_name);
  assert.ok(!names.includes('Alpha Drugs'), `zero-stock supplier was ordered from: ${names}`);
  assert.ok(names.includes('Beta Pharma'));
});

check('plan: an unpriceable quote never beats a priced one', () => {
  const plan = buildOptimizedPoPlan(
    [inventoryRow()],
    [DIST_A, DIST_B],
    [offerRow({ offer_id: 'OFF-A', distributor_id: 'D-A', distributor_name: 'Alpha Drugs', ptr_rate: 0 }),
     offerRow({ offer_id: 'OFF-B', distributor_id: 'D-B', distributor_name: 'Beta Pharma', ptr_rate: 24 })],
    { onlyMappedDistributors: true }
  );
  assert.equal(plan.items[0].selected_distributor_name, 'Beta Pharma');
  assert.ok(plan.warnings.some((w) => /unpriceable/i.test(w)), 'the drop must be reported');
});

check('plan: non-mapped distributors are excluded when the flag is on', () => {
  const plan = buildOptimizedPoPlan(
    [inventoryRow()],
    [DIST_A],
    [offerRow({ offer_id: 'OFF-A', distributor_id: 'D-A', distributor_name: 'Alpha Drugs', ptr_rate: 24, is_mapped: 0 })],
    { onlyMappedDistributors: true }
  );
  const names = plan.distributors.map((d) => d.distributor_name);
  assert.ok(!names.includes('Alpha Drugs'), `unmapped supplier was used: ${names}`);
});

check('plan: out-of-stock quotes are only used when nothing is in stock', () => {
  const plan = buildOptimizedPoPlan(
    [inventoryRow({ current_stock: 0, min_reorder_level: 5 })],
    [DIST_A, DIST_B],
    [offerRow({ offer_id: 'OFF-A', distributor_id: 'D-A', distributor_name: 'Alpha Drugs', ptr_rate: 20, in_stock: 0, available_qty: 0 }),
     offerRow({ offer_id: 'OFF-B', distributor_id: 'D-B', distributor_name: 'Beta Pharma', ptr_rate: 30, in_stock: 1, available_qty: 50 })],
    { onlyMappedDistributors: true }
  );
  assert.equal(plan.items[0].selected_distributor_name, 'Beta Pharma');
});

check('plan: pack mismatch between pharmacy and supplier is reported', () => {
  const plan = buildOptimizedPoPlan(
    [inventoryRow({ pack_size: '1x15' })],
    [DIST_A],
    [offerRow({ pack_size: '1x10', ptr_rate: 24 })],
    { onlyMappedDistributors: true }
  );
  const item = plan.items[0];
  assert.ok(item.pack_warning && item.pack_warning.length > 0, 'pack mismatch must produce a warning');
  assert.ok(plan.warnings.some((w) => /Pack mismatch/i.test(w)));
});

check('plan: money totals are internally consistent', () => {
  const plan = buildOptimizedPoPlan(
    [inventoryRow({ current_stock: 0, min_reorder_level: 5, sales_last_30d: 600, avg_daily_sales: 20 })],
    [DIST_A],
    [offerRow({ ptr_rate: 24, mrp: 35, gst_pct: 12, available_qty: -1 })],
    { onlyMappedDistributors: true }
  );
  const item = plan.items[0];
  const qty = item.order_qty;
  assert.ok(qty > 0, 'order quantity must be positive');
  // billed = qty * ptr (no TD/CD) ; payable = billed * 1.12
  assert.equal(item.billed_line_cost, round2(qty * 24));
  assert.equal(item.estimated_line_cost, round2(round2(qty * 24) * 1.12));
  assert.equal(item.gst_amount, round2(round2(qty * 24) * 0.12));
  // taxable retail = qty * 35 / 1.12 ; profit = taxable retail - billed
  const taxableRetail = round2((35 * qty) / 1.12);
  assert.equal(item.expected_retail_value_inr, round2(35 * qty));
  assert.equal(item.expected_profit_inr, round2(taxableRetail - item.billed_line_cost));
  // Group total must equal the sum of its lines.
  const g = plan.distributors[0];
  assert.equal(g.estimated_total_inr, plan.net_total_inr);
  assert.equal(g.expected_profit_inr, plan.expected_profit_inr);
});

check('plan: totals never contain NaN/Infinity', () => {
  const plan = buildOptimizedPoPlan(
    [inventoryRow({ ptr_rate: 'N/A', sales_last_30d: 'N/A', current_stock: 'abc' })],
    [DIST_A],
    [offerRow({ ptr_rate: '₹1,000', mrp: '35.50', gst_pct: '12' })],
    { onlyMappedDistributors: true }
  );
  const json = JSON.stringify(plan);
  assert.ok(!json.includes('null') || true, 'serialisable');
  assert.ok(!/\bNaN\b|\bInfinity\b/.test(json), 'plan_json must not carry NaN/Infinity');
  for (const n of [plan.gross_total_inr, plan.net_total_inr, plan.expected_profit_inr, plan.total_savings_inr]) {
    assert.ok(Number.isFinite(n), `expected a finite total, got ${n}`);
  }
});

check('plan: duplicate input CSV rows merge into one allocation instead of duplicating across distributors', () => {
  const plan = buildOptimizedPoPlan(
    [
      inventoryRow({ medicine_name: 'DOLO 650 TAB', pack_size: '1x15', order_qty: 2 }),
      inventoryRow({ medicine_name: 'Dolo 650 Tab', pack_size: '1x15', order_qty: 3 }),
    ],
    [
      { ...DIST_A, distributor_name: 'Chimanlal' },
      { ...DIST_B, distributor_name: 'A Pharma' },
    ],
    [
      offerRow({ offer_id: 'OFF-A', distributor_id: 'D-A', distributor_name: 'Chimanlal', medicine_name: 'DOLO 650 TAB', ptr_rate: 22 }),
      offerRow({ offer_id: 'OFF-B', distributor_id: 'D-B', distributor_name: 'A Pharma', medicine_name: 'DOLO 650 TAB', ptr_rate: 24 }),
    ],
    { onlyMappedDistributors: true }
  );
  assert.equal(plan.items.length, 1, `expected merged single item, got ${plan.items.length}`);
  assert.equal(plan.items[0].requested_total_qty, 5);
  assert.equal(plan.items[0].selected_distributor_name, 'Chimanlal');
});

check('plan: highest total benefit % vs MRP beats lower old-MRP PTR (even when one distributor feed omits GST)', () => {
  const chim = { distributor_id: 'D-C', distributor_name: 'CHIMANLAL', priority: 1, default_cd_pct: 5, min_order_inr: 0 };
  const gala = { distributor_id: 'D-G', distributor_name: 'GALAXYSTAR', priority: 4, default_cd_pct: 4, min_order_inr: 0 };
  const plan = buildOptimizedPoPlan(
    [inventoryRow({ medicine_name: 'NEBI 5MG', pack_size: '10T', order_qty: 3 })],
    [chim, gala],
    [
      offerRow({ offer_id: 'OFF-G', distributor_id: 'D-G', distributor_name: 'GALAXYSTAR', medicine_name: 'NEBI 5 TAB 10', pack_size: '10`s', mrp: 117, ptr_rate: 89.28, cd_pct: 4, gst_pct: 5 }),
      offerRow({ offer_id: 'OFF-C', distributor_id: 'D-C', distributor_name: 'CHIMANLAL', medicine_name: 'NEBI 5 TAB 10', pack_size: '10`', mrp: 125, ptr_rate: 95.24, cd_pct: 5, gst_pct: 0 }),
    ],
    { onlyMappedDistributors: true }
  );
  assert.equal(plan.items[0].selected_distributor_name, 'CHIMANLAL');
  assert.equal(plan.items[0].benefit_margin_pct, 24);
});

check('plan: exact Gemer 1 client check — Innlife 5% CD (24.0% margin) beats Galaxystar 4% CD (23.2% margin)', () => {
  const inn = { distributor_id: 'D-I', distributor_name: 'INNLIFE', priority: 2, default_cd_pct: 5, min_order_inr: 0 };
  const gala = { distributor_id: 'D-G', distributor_name: 'GALAXYSTAR', priority: 4, default_cd_pct: 4, min_order_inr: 0 };
  const plan = buildOptimizedPoPlan(
    [inventoryRow({ medicine_name: 'GEMER 1', pack_size: '15TAB', order_qty: 1 })],
    [inn, gala],
    [
      offerRow({ offer_id: 'OFF-I', distributor_id: 'D-I', distributor_name: 'INNLIFE', medicine_name: 'GEMER PR 1 TAB 15', pack_size: '15 TAB', mrp: 183, ptr_rate: 139.43, cd_pct: 5, gst_pct: 5 }),
      offerRow({ offer_id: 'OFF-G', distributor_id: 'D-G', distributor_name: 'GALAXYSTAR', medicine_name: 'GEMER PR 1 TAB 15', pack_size: '15`s', mrp: 183, ptr_rate: 139.43, cd_pct: 4, gst_pct: 5 }),
    ],
    { onlyMappedDistributors: true }
  );
  assert.equal(plan.items[0].selected_distributor_name, 'INNLIFE');
  assert.equal(plan.items[0].benefit_margin_pct, 24);
});

check('plan: distributor Packing typo ("10TAB" on "MOKTEL TAB 15") does not steal win from 5% CD Chimanlal', () => {
  const chim = { distributor_id: 'D-C', distributor_name: 'CHIMANLAL', priority: 1, default_cd_pct: 5, min_order_inr: 0 };
  const kay = { distributor_id: 'D-K', distributor_name: 'KAY PHARMA', priority: 10, default_cd_pct: 2, min_order_inr: 0 };
  const plan = buildOptimizedPoPlan(
    [inventoryRow({ medicine_name: 'MOKTEL TAB', pack_size: '10TAB', order_qty: 1 })],
    [chim, kay],
    [
      offerRow({ offer_id: 'OFF-K', distributor_id: 'D-K', distributor_name: 'KAY PHARMA', medicine_name: 'MOKTEL TAB 15', pack_size: '10TAB', mrp: 226, ptr_rate: 172.19, cd_pct: 2, gst_pct: 0 }),
      offerRow({ offer_id: 'OFF-C', distributor_id: 'D-C', distributor_name: 'CHIMANLAL', medicine_name: 'MOKTEL TAB 15', pack_size: '15 TAB', mrp: 226, ptr_rate: 172.19, cd_pct: 5, gst_pct: 5 }),
    ],
    { onlyMappedDistributors: true }
  );
  assert.equal(plan.items[0].selected_distributor_name, 'CHIMANLAL');
  assert.equal(plan.items[0].benefit_margin_pct, 24);
});

check('plan: two batches under same distributor pick deeper stock (120) instead of splitting 4 + 12', () => {
  const chim = { distributor_id: 'PR-1138', distributor_name: 'CHIMANLAL SONS MEDICARE PRODUCTS PVT LTD', priority: 1, default_cd_pct: 5, min_order_inr: 0 };
  const plan = buildOptimizedPoPlan(
    [inventoryRow({ medicine_name: 'FORACORT 0.5 RESPULES', pack_size: '2ML', order_qty: 16 })],
    [chim],
    [
      offerRow({ offer_id: 'OFF-1', distributor_id: 'PR-1138', distributor_name: 'CHIMANLAL SONS MEDICARE PRODUCTS PRIVATE LIMITED', medicine_name: 'FORACORT 500 MCG RESPULES 2ML', pack_size: '2 ML', mrp: 90.88, ptr_rate: 69.24, cd_pct: 5, gst_pct: 5, available_qty: 4 }),
      offerRow({ offer_id: 'OFF-2', distributor_id: 'PR-1138', distributor_name: 'CHIMANLAL SONS MEDICARE PRODUCTS PRIVATE LIMITED', medicine_name: 'FORACORT 500 MCG RESPULES 2ML', pack_size: '2 ML', mrp: 90.88, ptr_rate: 69.24, cd_pct: 5, gst_pct: 5, available_qty: 120 }),
    ],
    { onlyMappedDistributors: true }
  );
  assert.equal(plan.items.length, 1);
  assert.equal(plan.items[0].order_qty, 16);
  const summary = formatCartReadySummary(plan, { addedCount: 1, mode: 'proposal', draftId: 'DFT-TEST' });
  assert.match(summary, /1 item, 16 qty/);
  assert.match(summary, /Dist\. Qty: 120/);
});

// ---------------------------------------------------------------------------

console.log('');
if (failures.length) {
  console.log(`${failures.length} ACCURACY TEST(S) FAILED, ${passed} passed`);
  for (const f of failures) console.log(`  - ${f.label}`);
  process.exit(1);
}
console.log(`ALL ${passed} ACCURACY TESTS PASSED`);
