'use strict';

// Self-contained smoke test for the pharmacy gateway.
// It boots a real server process against a throwaway data directory, then
// checks the production behaviours that matter: no demo data, validation,
// auth enforcement, honest failure when WhatsApp/AI/n8n are unavailable.
//
// Run:  npm test

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const PORT = 3100 + Math.floor(Math.random() * 800);
const BASE = `http://127.0.0.1:${PORT}`;
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'samarth-gateway-test-'));
const GATEWAY_SECRET = 'test-secret-' + 'a'.repeat(32);
process.env.SAMARTH_DATA_DIR = DATA_DIR;
process.env.GATEWAY_API_SECRET = GATEWAY_SECRET;
process.env.PHARMARACK_TOKEN = '';

const child = spawn(process.execPath, [path.join(__dirname, 'server.js')], {
  env: {
    ...process.env,
    OPENWA_PORT: String(PORT),
    GATEWAY_HOST: '127.0.0.1',
    GATEWAY_API_SECRET: GATEWAY_SECRET,
    SAMARTH_DATA_DIR: DATA_DIR,
    N8N_BASE_URL: 'http://127.0.0.1:9',
    OPENWA_AUTO_START: 'false',
    OPENWA_SESSION_ID: `test-${Date.now()}`,
    STORE_NAME: '',
    OWNER_NAME: '',
    OWNER_WHATSAPP: '',
    DRUG_LICENSE_NO: '',
    GSTIN: '',
    STORE_ADDRESS: '',
    SAMARTH_VERSION: '',
    SAMARTH_EXPORT_DIR: '',
    PHARMARACK_TOKEN: '',
    GROQ_API_KEY: '',
    GEMINI_API_KEY: '',
    OPENAI_API_KEY: '',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});

let serverLog = '';
child.stdout.on('data', (chunk) => { serverLog += chunk.toString(); });
child.stderr.on('data', (chunk) => { serverLog += chunk.toString(); });

function istDateOffset(days) {
  return new Date(Date.now() + 330 * 60 * 1000 + days * 86400 * 1000).toISOString().slice(0, 10);
}

async function request(route, { method = 'GET', body, headers = {} } = {}) {
  const res = await fetch(`${BASE}${route}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data = text;
  try { data = JSON.parse(text); } catch { /* keep raw text (CSV/HTML) */ }
  return { status: res.status, data };
}

async function waitForServer(timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`Server exited early:\n${serverLog}`);
    try {
      const res = await fetch(`${BASE}/api/health`);
      if (res.ok) return;
    } catch { /* not listening yet */ }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Server did not become ready:\n${serverLog}`);
}

async function run() {
  await waitForServer();
  console.log('✓ Gateway booted on an isolated data directory');

  // --- 1. Admin panel + routes -------------------------------------------
  const home = await request('/');
  assert.equal(home.status, 200, 'admin panel must be served');
  assert.ok(String(home.data).includes('Samarth Pharmacy'), 'panel HTML check');

  // --- 2. Empty production start: zero demo records -----------------------
  const health = await request('/api/health');
  assert.equal(health.status, 200);
  assert.equal(health.data.counts.distributors, 0, 'a fresh install must have no seeded distributors');
  assert.equal(health.data.counts.sent_pos, 0, 'a fresh install must have no sent POs');
  assert.equal(health.data.openwa.status, 'STOPPED', 'WhatsApp starts stopped');
  assert.equal(health.data.n8n.online, false, 'n8n is reported offline when unreachable');

  const cfg = await request('/api/config');
  assert.equal(cfg.data.profile.needs_setup, true, 'blank profile reports needs_setup');
  assert.equal(cfg.data.profile.store_name, '', 'no fake store name is prefilled');
  assert.equal(cfg.data.profile.owner_whatsapp, '', 'no fake owner number is prefilled');
  assert.equal(cfg.data.profile.auto_dispatch_po, false, 'save-only mode (auto-dispatch off) is enabled by default');
  assert.equal(cfg.data.profile.auto_unlock_schemes, true, 'auto-unlock nearby schemes is enabled by default');
  assert.equal(cfg.data.profile.only_mapped_distributors, true, 'only mapped distributors are allowed by default');

  // --- 3. Profile save clears the setup flag ------------------------------
  const saved = await request('/api/config', {
    method: 'PUT',
    body: { store_name: 'Test Pharmacy', owner_name: 'Owner', owner_whatsapp: '919800000001', drug_license_no: 'DL-TEST-1', gstin: '27AAAAA0000A1Z5', address: 'Test address' },
  });
  assert.equal(saved.status, 200);
  assert.equal(saved.data.profile.needs_setup, false, 'saving real details clears the banner');
  assert.equal(saved.data.profile.auto_dispatch_po, false, 'partial profile save preserves auto_dispatch_po');

  // --- 4. Distributor master CRUD ----------------------------------------
  const distributor = await request('/api/distributors', {
    method: 'POST',
    body: { distributor_name: 'Real Distributor', whatsapp_number: '919811112222' },
  });
  assert.equal(distributor.status, 201);
  const list = await request('/api/distributors');
  assert.equal(list.data.distributors.length, 1, 'only the distributor we created exists');
  assert.equal(list.data.distributors[0].distributor_name, 'Real Distributor');

  // --- 5. Customer online medicine booking is removed ---------------------
  assert.equal((await request('/api/orders')).status, 404, 'customer orders endpoint is removed');
  assert.equal((await request('/api/orders', { method: 'POST', body: {} })).status, 404, 'customer order creation is removed');
  assert.equal((await request('/api/workflows/refill-run', { method: 'POST', body: {} })).status, 404, 'customer refill workflow is removed');
  assert.equal((await request('/api/ai/extract-prescription', { method: 'POST', body: {} })).status, 404, 'customer Rx extraction is removed');
  assert.equal((await request('/orders')).status, 404, 'customer orders UI route is removed');

  // --- 6. Honest failures instead of simulated WhatsApp sends -------------
  const waSend = await request('/api/wa/send', { method: 'POST', body: { to: '919823011223', text: 'hello' } });
  assert.equal(waSend.status, 503, 'sending without WhatsApp fails loudly');
  assert.equal(waSend.data.code, 'WA_NOT_CONNECTED');

  // --- 9. Inventory / PO upload validation -------------------------------
  const exportMissing = await request('/api/samarth/latest-export');
  assert.equal(exportMissing.status, 404, 'no inventory export exists before an upload');

  const emptyUpload = await request('/api/workflows/po-upload', { method: 'POST', body: {} });
  assert.equal(emptyUpload.status, 400, 'empty CSV upload is rejected');

  const badUpload = await request('/api/workflows/po-upload', {
    method: 'POST',
    body: { filename: 'wrong.csv', csv_text: 'foo,bar\n1,2' },
  });
  assert.equal(badUpload.status, 400, 'CSV without Samarth columns is rejected');
  assert.ok(/medicine_name/.test(badUpload.data.error), 'error names the missing column');

  const goodUpload = await request('/api/workflows/po-upload', {
    method: 'POST',
    body: {
      filename: 'samarth.csv',
      csv_text: 'item_code,medicine_name,pack_size,current_stock,min_reorder_level,sales_last_30d,avg_daily_sales,ptr_rate,distributor_name\nP1,Dolo 650,1x15,3,5,60,2,20,Real Distributor\n',
    },
  });
  assert.equal(goodUpload.status, 200, 'a valid CSV passes validation and generates a draft PO locally');
  assert.equal(goodUpload.data.auto_dispatch.triggered, false, 'save-only default does not auto-dispatch POs on upload');
  assert.equal(goodUpload.data.auto_dispatch.reason, 'AUTO_DISPATCH_DISABLED');
  assert.equal((await request('/api/samarth/latest-export')).status, 200, 'uploaded CSV is stored as the latest export');

  // Verify explicit auto_dispatch_po=true still triggers auto-dispatch & fails honestly when WA is offline
  await request('/api/config', { method: 'PUT', body: { auto_dispatch_po: true } });
  const autoUpload = await request('/api/workflows/po-upload', {
    method: 'POST',
    body: {
      filename: 'samarth_auto.csv',
      csv_text: 'Samarth Pharmacy Export\nGenerated Today\nitem_code,medicine_name,pack_size,current_stock,min_reorder_level,sales_last_30d,avg_daily_sales,ptr_rate,distributor_name\nP1,Dolo 650,1x15,3,5,60,2,20,Real Distributor\n',
    },
  });
  assert.equal(autoUpload.status, 200, 'banner rows before Samarth CSV header are auto-skipped');
  assert.equal(autoUpload.data.auto_dispatch.triggered, true, 'auto-dispatch runs when auto_dispatch_po is enabled');
  assert.equal(autoUpload.data.auto_dispatch.reason, 'WA_NOT_CONNECTED', 'auto-dispatch reports honestly when WhatsApp is offline');
  await request('/api/config', { method: 'PUT', body: { auto_dispatch_po: false } });

  // --- 9b. Multi-distributor CD/TD/Scheme comparison & Draft PO ----------
  await request('/api/distributors', {
    method: 'POST',
    body: { distributor_name: 'Scheme Winner Dist', whatsapp_number: '919822223333' },
  });
  await request('/api/distributors', {
    method: 'POST',
    body: { distributor_name: 'OOS Cheap Dist', whatsapp_number: '919833334444' },
  });

  const offersImport = await request('/api/offers/import-csv', {
    method: 'POST',
    body: {
      csv_text: [
        'distributor_name,item_code,medicine_name,pack_size,mrp,ptr_rate,td_pct,cd_pct,scheme,in_stock',
        'Real Distributor,P1,Dolo 650,1x15,34.5,24.0,0,0,None,1',
        'Scheme Winner Dist,P1,Dolo 650,1x15,34.5,25.0,10,2,10+1,1',
        'OOS Cheap Dist,P1,Dolo 650,1x15,34.5,18.0,10,5,10+2,0',
      ].join('\n'),
    },
  });
  assert.equal(offersImport.status, 200);
  assert.equal(offersImport.data.imported, 3);

  const draftGen = await request('/api/po-drafts/generate', {
    method: 'POST',
    body: {
      filename: 'compare.csv',
      csv_text: 'item_code,medicine_name,pack_size,current_stock,min_reorder_level,sales_last_30d,avg_daily_sales,ptr_rate,distributor_name\nP1,Dolo 650,1x15,3,5,60,2,24,Real Distributor\n',
    },
  });
  assert.equal(draftGen.status, 201);
  const winningItem = draftGen.data.plan.items[0];
  assert.equal(winningItem.selected_distributor_name, 'Scheme Winner Dist', 'selects in-stock distributor with best effective rate after TD/CD/scheme');
  assert.ok(winningItem.effective_unit_cost < 24, 'effective unit cost reflects TD/CD and 10+1 scheme');
  assert.ok(winningItem.free_units >= 1, '10+1 free units are awarded for order_qty >= 10');
  assert.ok(winningItem.expected_profit_inr > 0, 'computes expected retail profit from MRP vs effective cost');
  assert.ok(draftGen.data.plan.expected_profit_inr > 0, 'aggregates expected profit on plan');
  assert.ok(draftGen.data.plan.profit_margin_pct > 0, 'computes profit margin percentage');

  // --- 9b-2. Batch dispatch fails loudly when WhatsApp is offline ---------
  const batchDispatchOffline = await request(`/api/po-drafts/${draftGen.data.draft.draft_id}/dispatch-whatsapp`, {
    method: 'POST',
    body: {},
  });
  assert.equal(batchDispatchOffline.status, 503, 'batch auto-order fails loudly when WhatsApp is not connected');
  assert.equal(batchDispatchOffline.data.code, 'WA_NOT_CONNECTED');

  // --- 9b-3. Deterministic /api/ai/prepare-po works without AI key --------
  const prepPo = await request('/api/ai/prepare-po', {
    method: 'POST',
    body: {
      inventory: [{ item_code: 'P1', medicine_name: 'Dolo 650', current_stock: 3, min_reorder_level: 5, sales_last_30d: 60, avg_daily_sales: 2, ptr_rate: 24, distributor_name: 'Real Distributor' }],
    },
  });
  assert.equal(prepPo.status, 200);
  assert.equal(prepPo.data.plan.items[0].selected_distributor_name, 'Scheme Winner Dist', 'prepare-po selects lowest-cost distributor');

  // --- 9b-4. Auto-unlock nearby scheme option maximizes profit ------------
  await request('/api/config', { method: 'PUT', body: { auto_unlock_schemes: true } });
  const unlockDraft = await request('/api/po-drafts/generate', {
    method: 'POST',
    body: {
      filename: 'unlock.csv',
      csv_text: 'item_code,medicine_name,pack_size,current_stock,min_reorder_level,sales_last_30d,avg_daily_sales,mrp,ptr_rate,distributor_name\nP1,Dolo 650,1x15,2,5,12,0.4,34.5,24,Real Distributor\n',
    },
  });
  assert.equal(unlockDraft.status, 201);
  assert.equal(unlockDraft.data.plan.items[0].order_qty, 10, 'auto-unlocks 10+1 scheme when velocity qty (8) is within 30% of 10');
  assert.equal(unlockDraft.data.plan.items[0].free_units, 1, 'awards 1 free strip after scheme unlock');

  // Also test auto-unlocking min-qty percentage scheme (e.g. 6+16.67%)
  await request('/api/offers', {
    method: 'POST',
    body: { distributor_name: 'Scheme Winner Dist', item_code: 'P-PCT', medicine_name: 'Pan-D Pct', ptr_rate: 100, scheme: '6+16.67%', in_stock: 1 },
  });
  const pctUnlockDraft = await request('/api/po-drafts/generate', {
    method: 'POST',
    body: {
      filename: 'unlock_pct.csv',
      csv_text: 'item_code,medicine_name,pack_size,current_stock,min_reorder_level,sales_last_30d,avg_daily_sales,mrp,ptr_rate\nP-PCT,Pan-D Pct,1x15,1,3,6,0.2,140,100\n',
    },
  });
  assert.equal(pctUnlockDraft.status, 201);
  assert.equal(pctUnlockDraft.data.plan.items[0].order_qty, 6, 'auto-unlocks 6+16.67% scheme when qty (5) is within 30% of 6');
  assert.equal(pctUnlockDraft.data.plan.items[0].scheme_applied, true);
  await request('/api/config', { method: 'PUT', body: { auto_unlock_schemes: false } });

  const draftSaved = await request(`/api/po-drafts/${draftGen.data.draft.draft_id}`, {
    method: 'PATCH',
    body: { status: 'Saved', line_updates: [{ line_id: winningItem.line_id, order_qty: 20 }] },
  });
  assert.equal(draftSaved.status, 200);
  assert.equal(draftSaved.data.draft.status, 'Saved');
  assert.equal(draftSaved.data.plan.items[0].free_units, 2, 'recalculates 10+1 free units when qty updates to 20');

  const pharmarackCsv = await request(`/api/po-drafts/${draftGen.data.draft.draft_id}/pharmarack-csv`);
  assert.equal(pharmarackCsv.status, 200);
  assert.ok(String(pharmarackCsv.data).includes('Scheme Winner Dist'), 'Pharmarack CSV exports winning distributor');
  assert.ok(String(pharmarackCsv.data).includes('Effective_Unit_Cost'), 'Pharmarack CSV includes effective cost column');

  // --- 9b-5. Non-mapped distributors are NEVER selected even if cheaper ---
  const nonMappedUpsert1 = await request('/api/offers', {
    method: 'POST',
    body: { distributor_name: 'Non Mapped Ultra Cheap', item_code: 'P1', medicine_name: 'Dolo 650', ptr_rate: 5.0, in_stock: 1 },
  });
  assert.equal(nonMappedUpsert1.status, 201);
  const nonMappedUpsert2 = await request('/api/offers', {
    method: 'POST',
    body: { distributor_name: 'Non Mapped Ultra Cheap', item_code: 'P1', medicine_name: 'Dolo 650', ptr_rate: 4.5, in_stock: 1 },
  });
  assert.equal(nonMappedUpsert2.data.offer.offer_id, nonMappedUpsert1.data.offer.offer_id, 'POST /api/offers upserts deterministically without duplicates');

  const mappedOnlyDraft = await request('/api/po-drafts/generate', {
    method: 'POST',
    body: {
      filename: 'mapped_only.csv',
      csv_text: 'item_code,medicine_name,pack_size,current_stock,min_reorder_level,sales_last_30d,avg_daily_sales,ptr_rate,distributor_name\nP1,Dolo 650,1x15,3,5,60,2,24,Real Distributor\n',
    },
  });
  assert.equal(mappedOnlyDraft.status, 201);
  assert.equal(mappedOnlyDraft.data.plan.items[0].selected_distributor_name, 'Scheme Winner Dist', 'never selects non-mapped distributor even when cheaper');
  await request(`/api/offers/${encodeURIComponent(nonMappedUpsert1.data.offer.offer_id)}`, { method: 'DELETE' });

  // --- 9b-6. Pharmarack store sync, 6+16.67% scheme, live offers & Option A cart notify ---
  const prStores = await request('/api/pharmarack/sync-stores', {
    method: 'POST',
    body: {
      retailer_profile: { store_name: 'Dynamic Pharmarack Store', owner_whatsapp: '9326553051', pharmarack_login_phone: '9967669194' },
      stores: [
        { StoreId: 18290, StoreName: 'Chimanlal Sons Medicare', PartyCode: '18290', Priority: 1, Ismapped: 1 },
        { StoreId: 61841, StoreName: 'Innlife Distributors', PartyCode: '61841', Priority: 2, IsMapped: 1 },
        { StoreId: 61841, StoreName: 'Innlife Distributors', PartyCode: 'ALT2', Priority: 2, IsMapped: 1 },
        { StoreId: 99999, StoreName: '7 Star NonMapped', PartyCode: '99999', Priority: 99, IsMapped: 0 },
      ],
    },
  });
  assert.equal(prStores.status, 200);
  assert.equal(prStores.data.profile_synced, true, 'syncs retailer profile dynamically from Pharmarack API');
  assert.equal(prStores.data.mapped_synced, 2, 'syncs only mapped Pharmarack stores and deduplicates StoreId');
  assert.equal(prStores.data.skipped_non_mapped, 1, 'blocks non-mapped Pharmarack store');

  const prOffers = await request('/api/pharmarack/sync-offers', {
    method: 'POST',
    body: {
      regenerate_draft: true,
      offers: [
        { StoreId: 18290, StoreName: 'Chimanlal Sons Medicare', IsMapped: 1, ProductCode: 'DOLO650', ProductName: 'Dolo 650', Packing: '1*15TAB', MRP: 34.5, PTR: 24.59, HiddenPTR: 24.59, StoreProductGST: 12, Scheme: '5+1,10+2', Stock: 14048, _priority: 1 },
        { StoreId: 61841, StoreName: 'Innlife Distributors', IsMapped: 1, ProductCode: 'DOLO650-IN', ProductName: 'Dolo 650', Packing: '1*15TAB', MRP: 34.5, PTR: 23.00, HiddenPTR: 23.00, StoreProductGST: 12, Scheme: '6+16.67%', Stock: 8202, _priority: 2 },
        { StoreId: 99999, StoreName: '7 Star NonMapped', IsMapped: 0, ProductCode: 'DOLO650-NM', ProductName: 'Dolo 650', Packing: '1*15TAB', MRP: 34.5, PTR: 10.00, StoreProductGST: 12, Scheme: '10+5', Stock: 500, _priority: 99 },
      ],
    },
  });
  assert.equal(prOffers.status, 200);
  assert.equal(prOffers.data.synced_mapped, 2);
  assert.equal(prOffers.data.synced_non_mapped, 1);
  const prWinner = prOffers.data.plan.items.find((i) => i.medicine_name === 'Dolo 650');
  assert.ok(prWinner, 'regenerated draft includes Dolo 650');
  assert.equal(prWinner.selected_distributor_name, 'Innlife Distributors', 'picks cheapest mapped Pharmarack distributor');
  assert.equal(prWinner.pharmarack_store_id, '61841');
  assert.equal(prWinner.pharmarack_product_code, 'DOLO650-IN');

  // Verify 6+16.67% scheme is treated as 16.67% min-qty discount (0 free units, not 16 free units!)
  const innlifeQuote = prWinner.quotes.find((q) => q.distributor_name === 'Innlife Distributors');
  assert.equal(innlifeQuote.free_units, 0, '6+16.67% must not award 16 free units');
  assert.equal(innlifeQuote.scheme_pct, 16.67, '6+16.67% parses as 16.67% discount');

  // Verify distributor-level Cash Discount (default_cd_pct) & Priority tie-breaker
  await request('/api/distributors', {
    method: 'POST',
    body: { distributor_id: 'PR-18290', distributor_name: 'Chimanlal Sons Medicare', priority: 1, default_cd_pct: 20 },
  });
  const cdTiePlan = await request('/api/ai/prepare-po', {
    method: 'POST',
    body: { inventory: [{ item_code: 'DOLO650', medicine_name: 'Dolo 650', pack_size: '1*15TAB', current_stock: 1, min_reorder_level: 5, avg_daily_sales: 1, ptr_rate: 25 }] },
  });
  assert.equal(cdTiePlan.data.plan.items[0].selected_distributor_name, 'Chimanlal Sons Medicare', 'distributor default_cd_pct + priority shifts lowest-cost winner');

  const cartReady = await request(`/api/po-drafts/${prOffers.data.draft.draft_id}/notify-cart-ready`, {
    method: 'POST',
    body: { added_count: 1, skipped_count: 0 },
  });
  assert.equal(cartReady.status, 200);
  assert.equal(cartReady.data.draft.status, 'Pharmarack_Cart_Ready');
  assert.equal(cartReady.data.whatsapp_sent, false);
  assert.ok(cartReady.data.wa_error.includes('not connected'), 'reports wa_error clearly when WhatsApp is offline');
  assert.ok(cartReady.data.summary_text.includes('No order has been placed automatically'), 'Option A summary confirms no order was placed');
  assert.ok(cartReady.data.summary_text.includes('\n\n') && cartReady.data.summary_text.includes('₹'), 'Option A summary keeps readable spacing and INR formatting');

  // --- 9b-7. Multi-tier scheme, DiscountPercentScheme precedence, HiddenPTR & Fuzzy Match ---
  const fuzzyOffers = await request('/api/pharmarack/sync-offers', {
    method: 'POST',
    body: {
      offers: [
        { StoreId: 18290, StoreName: 'Chimanlal Sons Medicare', IsMapped: 1, ProductCode: 'PR-AUG-625', ProductName: "AUGMENTIN 625 DUO TAB 10'S", Packing: '1*10TAB', MRP: 223.0, PTR: 170.0, HiddenPTR: 150.0, Scheme: '5+1,10+3', DiscountPercentScheme: 16.67, Stock: 500 },
        { StoreId: 18290, StoreName: 'Chimanlal Sons Medicare', IsMapped: 1, ProductCode: 'PR-TELMA-H', ProductName: 'TELMA H 40/12.5 TAB 15S', Packing: '1*15TAB', MRP: 280, PTR: 190, Scheme: '', Stock: 500 },
        { StoreId: 18290, StoreName: 'Chimanlal Sons Medicare', IsMapped: 1, ProductCode: 'PR-TELMA-20', ProductName: 'TELMA 20MG TAB 15S', Packing: '1*15TAB', MRP: 150, PTR: 95, Scheme: '', Stock: 500 },
      ],
    },
  });
  assert.equal(fuzzyOffers.status, 200);
  const fuzzyPlan = await request('/api/ai/prepare-po', {
    method: 'POST',
    body: {
      inventory: [
        { item_code: 'SM-FUZ-1', medicine_name: 'Augmentin 625 Duo', pack_size: '1x10', current_stock: 0, min_reorder_level: 5, avg_daily_sales: 0.5, ptr_rate: 170 },
        { item_code: 'SM-FUZ-2', medicine_name: 'Telma 40', pack_size: '1x15', current_stock: 2, min_reorder_level: 5, avg_daily_sales: 0.5, ptr_rate: 165 },
      ],
    },
  });
  assert.equal(fuzzyPlan.status, 200);
  const fuzAug = fuzzyPlan.data.plan.items.find((i) => i.medicine_name === 'Augmentin 625 Duo');
  const fuzTelma = fuzzyPlan.data.plan.items.find((i) => i.medicine_name === 'Telma 40');
  assert.equal(fuzAug.pharmarack_product_code, 'PR-AUG-625', 'fuzzy matcher links Samarth "Augmentin 625 Duo" to Pharmarack "AUGMENTIN 625 DUO TAB 10\'S"');
  assert.equal(fuzAug.scheme, '10+3', 'multi-tier scheme evaluates 10+3 over 5+1 & ignores informational DiscountPercentScheme');
  assert.equal(fuzAug.free_units, 3, '10+3 awards 3 free strips when qty=10 (or >=10)');
  assert.ok(fuzAug.effective_unit_cost < 100, 'HiddenPTR (150) + CD (20%) + 10+3 lowers effective unit cost');
  assert.equal(fuzTelma.selected_distributor_name, 'Unassigned Distributor', 'fuzzy matcher must NOT match "Telma 40" to "Telma H 40/12.5" or "Telma 20"');

  // Verify notify-cart-ready does not mark Cart Ready if 0 items succeeded & failures occurred
  const failedDraftRes = await request('/api/po-drafts/generate', {
    method: 'POST',
    body: {
      filename: 'failed_cart_test.csv',
      csv_text: 'item_code,medicine_name,pack_size,current_stock,min_reorder_level,sales_last_30d,avg_daily_sales,ptr_rate\nP1,Dolo 650,1x15,1,5,30,1,24\n',
    },
  });
  const failedCartNotify = await request(`/api/po-drafts/${failedDraftRes.data.draft.draft_id}/notify-cart-ready`, {
    method: 'POST',
    body: { added_count: 0, skipped_count: 0, added_items: [], failed_items: [{ medicine_name: 'Dolo 650', error: 'HTTP 500' }] },
  });
  assert.equal(failedCartNotify.status, 200);
  assert.equal(failedCartNotify.data.draft.status, 'Draft', 'draft must not become Pharmarack_Cart_Ready when 0 items were added and failures occurred');
  assert.ok(failedCartNotify.data.summary_text.includes('Failed (1)'), 'summary reports failed items honestly');

  // --- 9b-8. Manual SKU mappings, Pack mismatch warning, MOQ & TSV/HTML-XLS ---
  const mapAdd = await request('/api/mappings', {
    method: 'POST',
    body: { samarth_name: 'Crocin Adv', pharmarack_product_code: 'PR-CROCIN', pharmarack_product_name: 'CROCIN ADVANCE TAB 15S', pack_size: '1x15' },
  });
  assert.equal(mapAdd.status, 201);
  assert.equal((await request('/api/mappings')).data.mappings.length, 1);

  await request('/api/pharmarack/sync-offers', {
    method: 'POST',
    body: {
      offers: [
        { StoreId: 18290, StoreName: 'Chimanlal Sons Medicare', IsMapped: 1, ProductCode: 'PR-CROCIN', ProductName: 'CROCIN ADVANCE TAB 15S', Packing: '1*15TAB', MRP: 24, PTR: 18, Stock: 200 },
      ],
    },
  });
  await request('/api/distributors', {
    method: 'POST',
    body: { distributor_id: 'PR-18290', distributor_name: 'Chimanlal Sons Medicare', priority: 1, default_cd_pct: 20, min_order_inr: 5000 },
  });

  const tsvUpload = await request('/api/workflows/po-upload', {
    method: 'POST',
    body: {
      filename: 'samarth.tsv',
      csv_text: 'Samarth Report\nProduct Name\tPack\tClosing Stock\tMin Level\tAvg Sale\nCrocin Adv\t1x10\t1\t5\t0.5\n',
    },
  });
  assert.equal(tsvUpload.status, 200, 'TSV upload with banner row succeeds');
  const mappedLine = tsvUpload.data.plan.items[0];
  assert.equal(mappedLine.pharmarack_product_code, 'PR-CROCIN', 'manual SKU mapping resolves custom Samarth alias');
  assert.ok(mappedLine.pack_warning.includes('Pack mismatch'), 'flags Samarth 1x10 vs offer 1*15TAB pack mismatch');
  const distGroup = tsvUpload.data.plan.distributors.find((d) => d.distributor_name === 'Chimanlal Sons Medicare');
  assert.equal(distGroup.below_min_order, true, 'flags distributor order below min_order_inr');
  assert.ok(tsvUpload.data.plan.warnings.some((w) => w.includes('minimum order value')), 'adds MOQ warning to plan');

  const htmlXls = '<table><tr><th colspan="4">Samarth Stock</th></tr><tr><th>Product Name</th><th>Closing Stock</th><th>Min Level</th><th>Avg Sale</th></tr><tr><td>Crocin Adv</td><td>1</td><td>5</td><td>0.5</td></tr></table>';
  const htmlXlsUpload = await request('/api/workflows/po-upload', {
    method: 'POST',
    body: { filename: 'samarth_export.xls', file_base64: Buffer.from(htmlXls, 'utf8').toString('base64') },
  });
  assert.equal(htmlXlsUpload.status, 200, 'HTML-table .xls export parses cleanly');

  const binXls = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
  const binXlsUpload = await request('/api/workflows/po-upload', {
    method: 'POST',
    body: { filename: 'legacy.xls', file_base64: binXls.toString('base64') },
  });
  assert.equal(binXlsUpload.status, 400);
  assert.equal(binXlsUpload.data.code, 'UNSUPPORTED_BINARY_XLS', 'binary .xls gives clear actionable error');

  await request(`/api/mappings/${encodeURIComponent(mapAdd.data.mapping.mapping_id)}`, { method: 'DELETE' });
  await request('/api/distributors', {
    method: 'POST',
    body: { distributor_id: 'PR-18290', distributor_name: 'Chimanlal Sons Medicare', priority: 1, default_cd_pct: 20, min_order_inr: 0 },
  });

  // --- 9c. Automatic folder watcher scan ---------------------------------
  const watchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'samarth-watch-'));
  fs.writeFileSync(
    path.join(watchDir, 'daily_stock.csv'),
    'item_code,medicine_name,pack_size,current_stock,min_reorder_level,sales_last_30d,avg_daily_sales,ptr_rate,distributor_name\nP1,Dolo 650,1x15,2,5,60,2,24,Real Distributor\n',
    'utf8'
  );
  await request('/api/config', { method: 'PUT', body: { samarth_export_dir: watchDir } });
  const scanRes = await request('/api/samarth/scan-folder', { method: 'POST', body: {} });
  assert.equal(scanRes.status, 200);
  assert.equal(scanRes.data.processed, true, 'folder scan automatically creates a draft from new Samarth CSV');
  try { fs.rmSync(watchDir, { recursive: true, force: true }); } catch { /* best effort */ }

  // --- 9d. Partial-qty available_qty split + Excel (.xlsx) + aliases -----
  await request('/api/offers/import-file', {
    method: 'POST',
    body: {
      csv_text: [
        'distributor_name,item_code,medicine_name,pack_size,mrp,ptr_rate,td_pct,cd_pct,scheme,in_stock,available_qty',
        'Scheme Winner Dist,P2,Telma 40,1x15,224,160,10,2,10+1,1,40',
        'Real Distributor,P2,Telma 40,1x15,224,165,5,1,None,1,-1',
      ].join('\n'),
    },
  });

  const ExcelJS = require('exceljs');
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('SamarthStock');
  ws.addRow(['Product Name', 'Closing Stock', 'Min Level', 'Sales 30D', 'Avg Sale', 'PTR', 'Supplier']);
  ws.addRow(['Telma 40', 10, 30, 60, 2, 165, 'Real Distributor']); // target = max(60, 42) = 60, order_qty = 50 -> split 40 + 10
  const xlsxBuf = Buffer.from(await wb.xlsx.writeBuffer());

  const xlsxUpload = await request('/api/workflows/po-upload', {
    method: 'POST',
    body: { filename: 'samarth_real.xlsx', file_base64: xlsxBuf.toString('base64') },
  });
  assert.equal(xlsxUpload.status, 200, 'XLSX upload with real Samarth header aliases succeeds');
  const splitItems = xlsxUpload.data.plan.items.filter((i) => i.medicine_name === 'Telma 40');
  assert.equal(splitItems.length, 2, 'splits 50-unit order across 2 distributors when top distributor has 40 available');
  assert.equal(splitItems[0].order_qty, 40);
  assert.equal(splitItems[0].selected_distributor_name, 'Scheme Winner Dist');
  assert.equal(splitItems[1].order_qty, 10);
  assert.equal(splitItems[1].selected_distributor_name, 'Real Distributor');

  const xlsxExportRes = await fetch(`${BASE}/api/po-drafts/${xlsxUpload.data.draft.draft_id}/export-xlsx`);
  assert.equal(xlsxExportRes.status, 200);
  const exportedBytes = Buffer.from(await xlsxExportRes.arrayBuffer());
  assert.equal(exportedBytes.slice(0, 2).toString('utf8'), 'PK', 'export-xlsx returns a valid .xlsx workbook');

  // --- 10. Auth: foreign and sandboxed origins are refused ----------------
  const extWithoutSecret = await request('/api/po-drafts', { headers: { Origin: 'chrome-extension://testext123' } });
  assert.equal(extWithoutSecret.status, 401, 'extension origin without secret is refused');
  const extWithSecret = await request('/api/po-drafts', {
    headers: { Origin: 'chrome-extension://testext123', 'x-samarth-secret': GATEWAY_SECRET },
  });
  assert.equal(extWithSecret.status, 200, 'extension origin with valid secret is allowed');
  const nullOrigin = await request('/api/distributors', { headers: { Origin: 'null' } });
  assert.equal(nullOrigin.status, 401, 'sandboxed (Origin: null) pages cannot read pharmacy data');

  const foreignOrigin = await request('/api/distributors', { headers: { Origin: 'https://evil.example' } });
  assert.equal(foreignOrigin.status, 401, 'cross-site pages cannot read pharmacy data');

  const unknown = await request('/api/does-not-exist');
  assert.equal(unknown.status, 404);

  // --- 10b. Unauthenticated access is loopback-only ------------------------
  // Regression test for a LAN trust hole: 192.168.5.0/24 used to be treated as
  // local, which handed any host on that subnet full read/write access to
  // supplier data and the ability to dispatch WhatsApp POs. n8n is exempted by
  // carrying the secret, never by its source address.
  const { isTrustedLocalRequest } = require('./src/router.js');
  const P = 3001;
  assert.equal(isTrustedLocalRequest({ remoteAddress: '127.0.0.1', origin: '', port: P }), true, 'loopback with no Origin is trusted');
  assert.equal(isTrustedLocalRequest({ remoteAddress: '::1', origin: '', port: P }), true, 'IPv6 loopback is trusted');
  assert.equal(isTrustedLocalRequest({ remoteAddress: '::ffff:127.0.0.1', origin: '', port: P }), true, 'IPv4-mapped loopback is trusted');
  assert.equal(isTrustedLocalRequest({ remoteAddress: '192.168.5.2', origin: '', port: P }), false, 'Docker/Colima VM address is NOT trusted without the secret');
  assert.equal(isTrustedLocalRequest({ remoteAddress: '::ffff:192.168.5.2', origin: '', port: P }), false, 'IPv4-mapped VM address is NOT trusted');
  assert.equal(isTrustedLocalRequest({ remoteAddress: '10.46.250.237', origin: '', port: P }), false, 'LAN client with no Origin is NOT trusted');
  assert.equal(isTrustedLocalRequest({ remoteAddress: '192.168.1.50', origin: '', port: P }), false, 'arbitrary LAN client is NOT trusted');
  assert.equal(isTrustedLocalRequest({ remoteAddress: '', origin: '', port: P }), false, 'unknown source is NOT trusted');
  assert.equal(isTrustedLocalRequest({ remoteAddress: '127.0.0.1', origin: `http://localhost:${P}`, port: P }), true, 'local panel origin is trusted');
  assert.equal(isTrustedLocalRequest({ remoteAddress: '127.0.0.1', origin: 'https://evil.example', port: P }), false, 'foreign Origin on loopback is refused (DNS-rebinding style)');
  assert.equal(isTrustedLocalRequest({ remoteAddress: '127.0.0.1', origin: 'null', port: P }), false, 'sandboxed Origin on loopback is refused');

  // --- 11. Persistent LocalAuth session detection --------------------------
  const waBeforeSaved = await request('/api/wa/status');
  const sid = waBeforeSaved.data.sessionId;
  const fakeSessionDir = path.join(DATA_DIR, 'wa-sessions', `session-${sid}`, 'Default');
  fs.mkdirSync(fakeSessionDir, { recursive: true });
  fs.writeFileSync(path.join(fakeSessionDir, 'Cookies'), 'persisted', 'utf8');
  const waWithSaved = await request('/api/wa/status');
  assert.equal(waWithSaved.status, 200);
  assert.equal(waWithSaved.data.hasSavedSession, true, 'detects persisted LocalAuth WhatsApp profile directory');
  fs.rmSync(path.join(DATA_DIR, 'wa-sessions', `session-${sid}`), { recursive: true, force: true });
  const waWithoutSaved = await request('/api/wa/status');
  assert.equal(waWithoutSaved.data.hasSavedSession, false);

  // --- 12. Tab-free Pharmarack session lifecycle & Option-A endpoint ------
  const prInitial = await request('/api/pharmarack/status');
  assert.equal(prInitial.status, 200);
  assert.equal(prInitial.data.connected, false);
  assert.equal(prInitial.data.auth_status, 'NOT_CONNECTED');

  const prRunNoSession = await request('/api/pharmarack/run-option-a', { method: 'POST', body: {} });
  assert.equal(prRunNoSession.status, 409, 'Option A server endpoint refuses honestly when no Pharmarack session is stored');
  assert.equal(prRunNoSession.data.code, 'PR_NOT_CONNECTED');

  const futureExp = Math.floor(Date.now() / 1000) + 86400 * 30;
  const fakeJwt = `eyJhbGciOiJIUzI1NiJ9.${Buffer.from(JSON.stringify({ exp: futureExp })).toString('base64url')}.sig`;
  const prSave = await request('/api/pharmarack/session', { method: 'POST', body: { token: fakeJwt, retailer_phone: '919967669194' } });
  assert.equal(prSave.status, 200);
  assert.equal(prSave.data.connected, true);
  assert.equal(prSave.data.auth_status, 'CONNECTED');
  assert.ok(prSave.data.token_expires_in_days >= 29);

  const prClear = await request('/api/pharmarack/session', { method: 'DELETE' });
  assert.equal(prClear.status, 200);
  assert.equal(prClear.data.connected, false);
  assert.equal(prClear.data.auth_status, 'NOT_CONNECTED');

  // --- 13. Real Samarth Order Export CSV (custname/itemname/packname/ordqnty) & clinical safety ---
  await request('/api/pharmarack/sync-offers', {
    method: 'POST',
    body: {
      offers: [
        { StoreId: 18290, StoreName: 'Chimanlal Sons Medicare', IsMapped: 1, ProductCode: '5225', ProductName: 'UNRELATED SYRUP 100ML', Packing: '100ML', PTR: 15.0, Stock: 50 },
        { StoreId: 18290, StoreName: 'Chimanlal Sons Medicare', IsMapped: 1, ProductCode: 'PR-BRIL-90', ProductName: 'BRILINTA 90 TAB 14', Packing: '14 TAB', PTR: 464.19, Stock: 95 },
        { StoreId: 18290, StoreName: 'Chimanlal Sons Medicare', IsMapped: 1, ProductCode: 'PR-FORA-05', ProductName: 'FORACORT 500 MCG RESPULES 2ML', Packing: '2ml', PTR: 50.36, Stock: 500 },
        { StoreId: 18290, StoreName: 'Chimanlal Sons Medicare', IsMapped: 1, ProductCode: 'PR-FORA-ROT', ProductName: 'FORACORT 200.ROTACAP', Packing: '60 TAB', PTR: 281.27, Stock: 70 },
        { StoreId: 18290, StoreName: 'Chimanlal Sons Medicare', IsMapped: 1, ProductCode: 'PR-OZX-5', ProductName: 'OZX CREAM 5 GM', Packing: '5 GM', PTR: 105.71, Stock: 10 },
        { StoreId: 61841, StoreName: 'Innlife Distributors', IsMapped: 1, ProductCode: 'PR-OZX-10', ProductName: 'OZX CREAM 10 GM', Packing: '10 GM', PTR: 176.46, Stock: 20 },
        { StoreId: 18290, StoreName: 'Chimanlal Sons Medicare', IsMapped: 1, ProductCode: 'PR-OLM-10', ProductName: 'OLMESAR 10 TAB 15', Packing: '15 TAB', PTR: 135.12, Stock: 40 },
        { StoreId: 18290, StoreName: 'Chimanlal Sons Medicare', IsMapped: 1, ProductCode: 'PR-TEL-PROMO', ProductName: 'TELMA 40 %', Packing: '10 TAB', PTR: 0.01, Stock: 100 },
        { StoreId: 61841, StoreName: 'Innlife Distributors', IsMapped: 1, ProductCode: 'PR-TEL-15', ProductName: 'TELMA 40 TAB 15', Packing: '15 TAB', PTR: 82.56, Stock: 80 },
        { StoreId: 61841, StoreName: 'Innlife Distributors', IsMapped: 1, ProductCode: 'PR-CONOS-SF', ProductName: 'CONOS SF 7 MG SYP 100 ML', Packing: '100 ML', PTR: 102.17, Stock: 19 },
        { StoreId: 61841, StoreName: 'Innlife Distributors', IsMapped: 1, ProductCode: 'PR-PAPULEX', ProductName: 'PAPULEX GEL 100 ML', Packing: '100ml', PTR: 447.46, Stock: 70 },
        { StoreId: 18290, StoreName: 'Chimanlal Sons Medicare', IsMapped: 1, ProductCode: 'PR-ARACH-BOX', ProductName: 'ARACHITOL NANO 60K IU SYP 5 ML', Packing: '4X5ML', PTR: 362.45, Stock: 20 },
        { StoreId: 61841, StoreName: 'Innlife Distributors', IsMapped: 1, ProductCode: 'PR-ARACH-5ML', ProductName: 'ARACHITOL NANO 60K IU SYP 5 ML', Packing: '5ML', PTR: 90.61, Stock: 100 },
        { StoreId: 18290, StoreName: 'Chimanlal Sons Medicare', IsMapped: 1, ProductCode: 'PR-LIP-10', ProductName: 'LIPICURE-AS 10/75 CAP 10', Packing: '10S', PTR: 32.86, Stock: 20 },
        { StoreId: 61841, StoreName: 'Innlife Distributors', IsMapped: 1, ProductCode: 'PR-LIP-40', ProductName: 'LIPICURE-AS 40/75 CAP 10', Packing: '10S', PTR: 117.79, Stock: 30 },
      ],
    },
  });
  const samarthOrderUpload = await request('/api/workflows/po-upload', {
    method: 'POST',
    body: {
      filename: 'Order4846-test.CSV',
      csv_text: [
        'custname,ordno,orddt,customeritemcode,itemname,packname,ordqnty',
        'LAXMI MEDICAL & GENERAL STORES,   4846,13/12/2026,  5225,BRILINTA 90 MG           ,14T                      ,      2',
        'LAXMI MEDICAL & GENERAL STORES,   4846,13/12/2026, 15382,FORACORT 0.5 RESPULES    ,2ML                      ,     16',
        'LAXMI MEDICAL & GENERAL STORES,   4846,13/12/2026, 56100,FORACORT 200 SYNCH. INH. ,120MD                    ,      1',
        'LAXMI MEDICAL & GENERAL STORES,   4846,13/12/2026, 54562,OZX CREAM                ,10GM                     ,      1',
        'LAXMI MEDICAL & GENERAL STORES,   4846,13/12/2026, 29526,OLMESAR 10 TAB           ,15T                      ,      5',
        'LAXMI MEDICAL & GENERAL STORES,   4846,13/12/2026, 99901,TELMA 40                 ,15T                      ,      3',
        'LAXMI MEDICAL & GENERAL STORES,   4846,13/12/2026, 52134,CONOS SF SY.             ,100ML                    ,      1',
        'LAXMI MEDICAL & GENERAL STORES,   4846,13/12/2026, 31154,PAPULEX CLEANSING GEL    ,100ML                    ,      1',
        'LAXMI MEDICAL & GENERAL STORES,   4846,13/12/2026, 47655,ARACHITOL NANO SOLUTION  ,5ML                      ,      1',
        'LAXMI MEDICAL & GENERAL STORES,   4846,13/12/2026, 22404,LIPICURE AS 75MG         ,10T                      ,      2',
      ].join('\n'),
    },
  });
  assert.equal(samarthOrderUpload.status, 200, 'real Samarth order CSV uploads cleanly without current_stock/min_reorder_level');
  const ordItems = samarthOrderUpload.data.plan.items;
  const bril = ordItems.find((i) => i.medicine_name === 'BRILINTA 90 MG');
  const foraResp = ordItems.find((i) => i.medicine_name === 'FORACORT 0.5 RESPULES');
  const foraInh = ordItems.find((i) => i.medicine_name === 'FORACORT 200 SYNCH. INH.');
  const ozx = ordItems.find((i) => i.medicine_name === 'OZX CREAM');
  const olmesar = ordItems.find((i) => i.medicine_name === 'OLMESAR 10 TAB');
  const telmaOrd = ordItems.find((i) => i.medicine_name === 'TELMA 40');
  const conosSf = ordItems.find((i) => i.medicine_name === 'CONOS SF SY.');
  const papulex = ordItems.find((i) => i.medicine_name === 'PAPULEX CLEANSING GEL');
  const arachitol = ordItems.find((i) => i.medicine_name === 'ARACHITOL NANO SOLUTION');
  const lipicure = ordItems.find((i) => i.medicine_name === 'LIPICURE AS 75MG');
  assert.equal(bril.pharmarack_product_code, 'PR-BRIL-90', 'never matches unrelated SKU by colliding customeritemcode');
  assert.equal(bril.order_qty, 2, 'preserves exact ordqnty from Samarth order CSV');
  assert.equal(foraResp.pharmarack_product_code, 'PR-FORA-05', 'matches 0.5mg to 500 MCG respules');
  assert.equal(foraResp.order_qty, 16);
  assert.equal(foraInh.selected_distributor_name, 'Unassigned Distributor', 'inhaler must never buy rotacap');
  assert.equal(ozx.pharmarack_product_code, 'PR-OZX-10', 'exact 10GM pack beats cheaper 5GM pack');
  assert.equal(olmesar.pharmarack_product_code, 'PR-OLM-10', 'preserves numeric strength before TAB in OLMESAR 10 TAB');
  assert.equal(telmaOrd.pharmarack_product_code, 'PR-TEL-15', 'ignores Rs.0.01 promo dummy TELMA 40 % even when CSV omits PTR');
  assert.equal(conosSf.pharmarack_product_code, 'PR-CONOS-SF', 'matches single-strength CONOS SF 7 MG SYP unambiguously');
  assert.equal(papulex.pharmarack_product_code, 'PR-PAPULEX', 'matches PAPULEX CLEANSING GEL to PAPULEX GEL 100 ML');
  assert.equal(arachitol.pharmarack_product_code, 'PR-ARACH-5ML', 'matches ARACHITOL NANO SOLUTION 5ML (single 5ML over 4X5ML box)');
  assert.equal(lipicure.selected_distributor_name, 'Unassigned Distributor', 'never guesses 10/75 vs 40/75 on ambiguous LIPICURE AS 75MG');

  // --- 14. Owner WhatsApp command handler (proposal / STATUS / ADD 1 / CANCEL) ---
  const propNotify = await request(`/api/po-drafts/${samarthOrderUpload.data.draft.draft_id}/notify-cart-ready`, {
    method: 'POST',
    body: { mode: 'proposal' },
  });
  assert.equal(propNotify.status, 200);
  assert.equal(propNotify.data.draft.status, 'Draft', 'proposal summary keeps draft status as Draft');
  assert.ok(propNotify.data.summary_text.includes('Order Options Ready'), 'proposal header identifies option selection');
  assert.ok(propNotify.data.summary_text.includes('*ADD*'), 'proposal lists ADD reply option');

  const waStatusCmd = await request('/api/wa/owner-command', { method: 'POST', body: { text: 'STATUS' } });
  assert.equal(waStatusCmd.status, 200);
  assert.equal(waStatusCmd.data.action, 'status');
  assert.ok(waStatusCmd.data.summary_text.includes('ADD 1,2'), 'STATUS returns multi-distributor selector guidance');

  const waBadAdd = await request('/api/wa/owner-command', { method: 'POST', body: { text: 'ADD 99' } });
  assert.equal(waBadAdd.status, 200);
  assert.equal(waBadAdd.data.action, 'invalid_selection');

  const waAddOfflinePr = await request('/api/wa/owner-command', { method: 'POST', body: { text: 'ADD 1' } });
  assert.equal(waAddOfflinePr.status, 200);
  assert.equal(waAddOfflinePr.data.action, 'error', 'honestly reports missing Pharmarack session on ADD 1');

  const waCancelCmd = await request('/api/wa/owner-command', { method: 'POST', body: { text: 'CANCEL' } });
  assert.equal(waCancelCmd.status, 200);
  assert.equal(waCancelCmd.data.action, 'cancelled');
  assert.equal(waCancelCmd.data.draft_id, samarthOrderUpload.data.draft.draft_id);

  const draftsAfterCancel = await request('/api/po-drafts');
  const cancelledRow = draftsAfterCancel.data.drafts.find((d) => d.draft_id === samarthOrderUpload.data.draft.draft_id);
  assert.equal(cancelledRow.status, 'Cancelled', 'CANCEL marks newest draft Cancelled');

  // --- 15. Exact-pack single-variant rescue + Order History SKU auto-learning ---
  // Mapped LIPICURE-AS 10/75 MG CAPSULE 10 matches Samarth LIPICURE AS 75MG (10T -> CAP 10)
  // and beats Chimanlal / Innlife when Galaxystar offers lower rate under CAP 10 wording.
  const mapLipi = await request('/api/mappings', {
    method: 'POST',
    body: {
      samarth_name: 'LIPICURE AS 75MG',
      pharmarack_product_code: 'PR-LIP-10',
      pharmarack_product_name: 'LIPICURE-AS 10/75 MG CAPSULE 10',
      pack_size: '10T',
    },
  });
  assert.equal(mapLipi.status, 201);

  const mappedUpload = await request('/api/workflows/po-upload', {
    method: 'POST',
    body: {
      filename: 'Order4846-mapped.CSV',
      csv_text: [
        'custname,ordno,orddt,customeritemcode,itemname,packname,ordqnty',
        'LAXMI MEDICAL & GENERAL STORES,   4847,14/12/2026, 22404,LIPICURE AS 75MG         ,10T                      ,      2',
      ].join('\n'),
    },
  });
  assert.equal(mappedUpload.status, 200);
  const mappedLipi = mappedUpload.data.plan.items.find((i) => i.medicine_name === 'LIPICURE AS 75MG');
  assert.equal(mappedLipi.pharmarack_product_code, 'PR-LIP-10', 'confirmed CAPSULE 10 mapping matches CAP 10 offer even across 10T vs CAP');
  assert.equal(mappedLipi.ptr_rate, 32.86);

  // Re-test dry_run preview never sends WhatsApp
  const dryNotify = await request(`/api/po-drafts/${samarthOrderUpload.data.draft.draft_id}/notify-cart-ready`, {
    method: 'POST',
    body: { mode: 'proposal', dry_run: true },
  });
  assert.equal(dryNotify.status, 200);
  assert.equal(dryNotify.data.whatsapp_sent, false, 'dry_run must never send WhatsApp message');

  // In-process check in throwaway DATA_DIR for exact-pack rescue and order-history consensus learning
  const procurementMod = require('./src/procurement');
  const pharmarackMod = require('./src/pharmarack');
  const rescuedPlan = procurementMod.buildOptimizedPoPlan(
    [
      { item_code: 'I1', medicine_name: 'ISOLAZINE TAB', pack_size: '15T', order_qty: 2 },
      { item_code: 'V1', medicine_name: 'VITCOFOL INJ', pack_size: '10ML', order_qty: 1 },
      { item_code: 'P1', medicine_name: 'PREGALIN M 75MG', pack_size: '15CAP', order_qty: 1 },
      { item_code: 'F1', medicine_name: 'FORACORT 200 SYNCH. INH.', pack_size: '120MD', order_qty: 1 },
      { item_code: 'T1', medicine_name: 'TELMA 40', pack_size: '10T', order_qty: 1 },
    ],
    [
      { distributor_id: 'PR-1', distributor_name: 'Old Pack Dist', active: 1, pharmarack_store_id: '1' },
      { distributor_id: 'PR-2', distributor_name: 'Standard Pack Dist', active: 1, pharmarack_store_id: '2' },
    ],
    [
      { distributor_id: 'PR-1', distributor_name: 'Old Pack Dist', is_mapped: 1, medicine_name: 'ISOLAZINE TAB', pack_size: '1X10T', ptr_rate: 62.14, in_stock: 0, available_qty: 0 },
      { distributor_id: 'PR-1', distributor_name: 'Old Pack Dist', is_mapped: 1, medicine_name: 'ISOLAZINE (15) TAB', pack_size: '15 TAB', ptr_rate: 185, in_stock: 1, available_qty: 10 },
      { distributor_id: 'PR-2', distributor_name: 'Standard Pack Dist', is_mapped: 1, medicine_name: 'ISOLAZINE 57.5 TAB 15', pack_size: '15TAB', ptr_rate: 181.1, in_stock: 1, available_qty: 10 },
      { distributor_id: 'PR-1', distributor_name: 'Old Pack Dist', is_mapped: 1, medicine_name: 'VITCOFOL INJECTION', pack_size: '1ml', ptr_rate: 7.54, in_stock: 1, available_qty: 10 },
      { distributor_id: 'PR-2', distributor_name: 'Standard Pack Dist', is_mapped: 1, medicine_name: 'VITCOFOL 200 MG/15 MG/0.5 MCG INJECTION 10 ML', pack_size: '10 ML', ptr_rate: 82.97, in_stock: 1, available_qty: 10 },
      { distributor_id: 'PR-1', distributor_name: 'Old Pack Dist', is_mapped: 1, medicine_name: 'PREGALIN M 75', pack_size: '10 S', ptr_rate: 66.66, in_stock: 1, available_qty: 10 },
      { distributor_id: 'PR-2', distributor_name: 'Standard Pack Dist', is_mapped: 1, medicine_name: 'PREGALIN M 75 MG/750MCG CAPSULE 15', pack_size: '15 CAP', ptr_rate: 248.57, in_stock: 1, available_qty: 10 },
      { distributor_id: 'PR-1', distributor_name: 'Old Pack Dist', is_mapped: 1, medicine_name: 'FORACORT 200 MCG INHALER 120MDI', pack_size: '120MD', ptr_rate: 290.87, in_stock: 1, available_qty: 10 },
      { distributor_id: 'PR-2', distributor_name: 'Standard Pack Dist', is_mapped: 1, medicine_name: 'FORACORT SYNCHROBREATHE 200 MCG INHALER 120MDI', pack_size: '120MD', ptr_rate: 358.68, in_stock: 1, available_qty: 10 },
      { distributor_id: 'PR-1', distributor_name: 'Old Pack Dist', is_mapped: 1, medicine_name: 'TELMA 20 TAB 10', pack_size: '10T', ptr_rate: 50, in_stock: 1, available_qty: 10 },
    ],
    { onlyMappedDistributors: true },
  );
  const resIso = rescuedPlan.items.find((i) => i.medicine_name === 'ISOLAZINE TAB');
  const resVit = rescuedPlan.items.find((i) => i.medicine_name === 'VITCOFOL INJ');
  const resPre = rescuedPlan.items.find((i) => i.medicine_name === 'PREGALIN M 75MG');
  const resFora = rescuedPlan.items.find((i) => i.medicine_name === 'FORACORT 200 SYNCH. INH.');
  const resTel = rescuedPlan.items.find((i) => i.medicine_name === 'TELMA 40');
  assert.equal(resIso.effective_unit_cost, 181.1, 'in-stock exact-pack ISOLAZINE 57.5 TAB 15 beats OOS 1X10T and paren (15) TAB');
  assert.equal(resVit.effective_unit_cost, 82.97, 'exact-pack single-variant rescues VITCOFOL 10ML vial over 1ml ampoule');
  assert.equal(resPre.effective_unit_cost, 248.57, 'exact-pack single-variant rescues PREGALIN M 75/750 15CAP over 10S');
  assert.equal(resFora.effective_unit_cost, 358.68, 'preserves synchrobreathe device instead of buying plain inhaler');
  assert.equal(resTel.selected_distributor_name, 'Unassigned Distributor', 'never buys Telma 20 for Telma 40');

  const origHistFn = pharmarackMod.findHistoricalProductMatches;
  const origSearchFn = pharmarackMod.searchQuotes;
  pharmarackMod.findHistoricalProductMatches = async (name) => {
    if (!/ATROVAS/i.test(name)) return { ok: true, candidates: [] };
    return {
      ok: true,
      orders_scanned: 2,
      candidates: [
        { source: 'bounced', store_id: '2', store_name: 'Standard Pack Dist', product_code: 'AT-1075', store_product_name: 'ATROVAS AS 75', master_product_name: 'ATROVAS-AS 10/75 MG CAPSULE 10', pack_size: '10 CAP', ptr_rate: 36.11 },
        { source: 'invoiced', store_id: '2', store_name: 'Standard Pack Dist', product_code: 'AT-1075', store_product_name: 'ATROVAS AS 75', master_product_name: '', pack_size: '1X10CAP', ptr_rate: 36.11 },
      ],
    };
  };
  pharmarackMod.searchQuotes = async () => ({
    ok: true,
    searched: 1,
    offers: [
      { StoreId: '2', StoreName: 'Standard Pack Dist', IsMapped: 1, ProductCode: 'AT-1075', ProductName: 'ATROVAS-AS 10/75 CAP 10', Packing: '10S', PTR: 32.86, Stock: 15, in_stock: 1 },
    ],
  });
  try {
    const histOutcome = await procurementMod.resolveUnassignedFromOrderHistory(
      { items: [{ medicine_name: 'ATROVAS AS 75MG', pack_size: '10T', selected_distributor_name: 'Unassigned Distributor' }] },
      { mappedStoreIds: [2] },
    );
    assert.equal(histOutcome.resolvedCount, 1, 'auto-learns consensus variant from Pharmarack order history');
    assert.equal(histOutcome.learned[0].pharmarack, 'ATROVAS-AS 10/75 CAP 10');
  } finally {
    pharmarackMod.findHistoricalProductMatches = origHistFn;
    pharmarackMod.searchQuotes = origSearchFn;
  }

  // Verify restrict_to_configured_distributors preserves whitelist active=0 & owner priority/CD%/scheme_rule
  const dbMod = require('./src/db');
  dbMod.db.prepare('UPDATE business_profile SET restrict_to_configured_distributors = 1 WHERE id = 1').run();
  await request('/api/distributors', {
    method: 'POST',
    body: { distributor_id: 'PR-1138', distributor_name: 'Chimanlal Sons', priority: 1, default_cd_pct: 5, scheme_rule: 'min_qty', min_scheme_qty: 3, active: 1 },
  });
  await request('/api/distributors', {
    method: 'POST',
    body: { distributor_id: 'PR-9999', distributor_name: 'Blocked Extra Dist', priority: 99, default_cd_pct: 0, active: 0 },
  });
  procurementMod.applyPharmarackStores([
    { StoreId: 1138, StoreName: 'Chimanlal Sons', IsMapped: 1, Priority: 15 },
    { StoreId: 9999, StoreName: 'Blocked Extra Dist', IsMapped: 1, Priority: 2 },
    { StoreId: 8888, StoreName: 'Unrequested New Dist', IsMapped: 1, Priority: 1 },
  ]);
  const chRow = dbMod.db.prepare('SELECT active, priority, default_cd_pct, scheme_rule, min_scheme_qty FROM distributor_master WHERE distributor_id = ?').get('PR-1138');
  const blkRow = dbMod.db.prepare('SELECT active FROM distributor_master WHERE distributor_id = ?').get('PR-9999');
  const newRow = dbMod.db.prepare('SELECT active FROM distributor_master WHERE distributor_id = ?').get('PR-8888');
  assert.equal(chRow.active, 1);
  assert.equal(chRow.priority, 1, 'preserves owner priority instead of Pharmarack priority 15');
  assert.equal(chRow.default_cd_pct, 5);
  assert.equal(chRow.scheme_rule, 'min_qty');
  assert.equal(chRow.min_scheme_qty, 3);
  assert.equal(blkRow.active, 0, 'does not re-activate excluded distributor');
  assert.equal(newRow.active, 0, 'new unrequested mapped store stays inactive when restricted');

  assert.equal(
    procurementMod.areSameMedicineForCart(
      { medicine_name: 'NEBI 5MG', selected_product_name: 'NEBI 5MG TAB' },
      { product_name: 'NEBI*5 TAB' }
    ),
    true,
    'matches NEBI 5MG across distributor naming variants'
  );
  assert.equal(
    procurementMod.areSameMedicineForCart(
      { medicine_name: 'TELMA 40 TAB', selected_product_name: 'TELMA 40MG' },
      { product_name: 'TELMA 20MG TAB' }
    ),
    false,
    'does not treat different strength TELMA 40 vs 20 as cart duplicate'
  );
  assert.equal(
    procurementMod.areSameMedicineForCart(
      { medicine_name: 'FORACORT 200 SYNCH', selected_product_name: 'FORACORT 200 SYNCHROBREATHE' },
      { product_name: 'FORACORT 0.5 RESPULES' }
    ),
    false,
    'does not treat different inhaler vs respules form/strength as cart duplicate'
  );

  const origFetch = globalThis.fetch;
  try {
    pharmarackMod.saveSession('test-jwt-header.test-jwt-payload.sig', '919326553051');
    globalThis.fetch = async (url) => {
      if (String(url).includes('GetUserCartDetails')) {
        const body = {
          statusCode: 200,
          IList: [
            {
              StoreId: 101,
              StoreName: 'CHIMANLAL',
              lineItems: [
                {
                  StoreId: 101,
                  StoreName: 'CHIMANLAL',
                  ProductCode: 'P-NEBI',
                  ProductName: 'NEBI 5MG TAB',
                  StoreProductName: 'NEBI 5MG TAB',
                  Packing: '1x10',
                  Quantity: 3,
                  IsDeleted: 0,
                },
              ],
            },
          ],
        };
        return {
          ok: true,
          status: 200,
          json: async () => body,
          text: async () => JSON.stringify(body),
        };
      }
      throw new Error(`Unexpected Pharmarack fetch in duplicate-cart test: ${url}`);
    };
    const cartState = await pharmarackMod.getCartItems();
    assert.equal(cartState.items.length, 1, 'getCartItems parses live cart entries');
    const addRes = await pharmarackMod.addToCart(
      [
        {
          pharmarack_store_id: 202,
          selected_distributor_name: 'A PHARMA',
          pharmarack_product_code: 'AP-NEBI',
          selected_product_name: 'NEBI*5 TAB',
          medicine_name: 'NEBI 5MG',
          order_qty: 3,
          is_mapped: true,
        },
      ],
      { isSameProductFn: procurementMod.areSameMedicineForCart }
    );
    assert.equal(addRes.added.length, 0, 'duplicate item must not be added to A Pharma cart');
    assert.equal(addRes.skipped.length, 1, 'duplicate item must be recorded in skipped');
    assert.match(addRes.skipped[0].reason, /CHIMANLAL/i, 'skip reason must name conflicting cart store');
  } finally {
    globalThis.fetch = origFetch;
    pharmarackMod.clearSession('test cleanup');
  }

  // --- 10. Purchase Invoice extraction, batch/expiry checks, 1-click export & WA approval ---
  const samarthImportTempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'samarth-import-'));
  try {
    const cfgInv = await request('/api/config', {
      method: 'PUT',
      body: {
        samarth_import_dir: samarthImportTempDir,
        gmail_email: 'store@example.com',
        gmail_app_password: 'abcd efgh ijkl mnop',
        gmail_sync_enabled: true,
      },
    });
    assert.equal(cfgInv.status, 200);
    assert.equal(cfgInv.data.profile.samarth_import_dir, samarthImportTempDir);
    assert.equal(cfgInv.data.profile.has_gmail_password, true);
    assert.ok(String(cfgInv.data.profile.gmail_app_password).startsWith('••••'), 'App password must stay masked in GET/PUT config');

    const sampleBillCsv = [
      'billno,billdate,srno,itemcode,itemdescription,packing,manf,companyname,batchno,expdt,rate,mrp,itemvalue,qnty,free,scheme,cd,disc,cnno,cnamount,add,netamt,upc,duedate,ptr,sgstper,sgstamt,cgstper,cgstamt,igstper,igstamt,cessper,cessamt,hsncode,gstin,ewbno,pts',
      'IDB26516456,19/12/2026,1,3610,GLYCOMET GP 2 TAB,15 TAB,USV,USV LIMITED*,60003222,01-08-2028,144,189,288.00,2.00,0.00,0,5,14.4,0,0,0,1137.00,,19/12/2026,144,2.50,6.84,2.50,6.84,0.00,0.00,0.00,0.00,30049099,27AADCN5894P1ZJ,,0',
      'IDB26516456,19/12/2026,2,5195,COL PERIOGARD TOOTHPASTE,90 GM,COLGATE,COLGATE PALMOLIVE (I) LTD,B21,01-05-2028,161.9,204,809.50,5.00,0.00,0,0,0,0,0,0,1137.00,,19/12/2026,161.9,2.50,20.24,2.50,20.24,0.00,0.00,0.00,0.00,33061020,27AADCN5894P1ZJ,,0',
    ].join('\n');

    const upInv = await request('/api/invoices/upload', {
      method: 'POST',
      body: { filename: 'IDB26516456_59124.csv', csv_text: sampleBillCsv },
    });
    assert.equal(upInv.status, 201);
    assert.equal(upInv.data.created_count, 1);
    const inv = upInv.data.invoices[0];
    assert.equal(inv.bill_no, 'IDB26516456');
    assert.equal(inv.supplier_gstin, '27AADCN5894P1ZJ');
    assert.equal(inv.item_count, 2);
    assert.equal(inv.total_qty, 7);
    assert.equal(inv.reported_net_amt, 1137);
    assert.equal(inv.computed_net_amt, 1137.26);
    assert.equal(inv.reconcile_status, 'matched');
    assert.equal(inv.items[0].batch_no, '60003222');
    assert.equal(inv.items[0].exp_iso, '2028-08-01', 'DD-MM-YYYY expiry 01-08-2028 must parse as August 2028');
    assert.equal(inv.items[1].exp_iso, '2028-05-01', 'DD-MM-YYYY expiry 01-05-2028 must parse as May 2028');

    const listInv = await request('/api/invoices');
    assert.equal(listInv.status, 200);
    assert.ok(listInv.data.invoices.some((x) => x.invoice_id === inv.invoice_id));

    const dlInvCsv = await request(`/api/invoices/${encodeURIComponent(inv.invoice_id)}/csv`);
    assert.equal(dlInvCsv.status, 200);
    assert.ok(String(dlInvCsv.data).includes('IDB26516456'));

    // Duplicate upload of same billno + gstin + date must be deduplicated cleanly
    const dupInv = await request('/api/invoices/upload', {
      method: 'POST',
      body: { filename: 'IDB26516456_59124.csv', csv_text: sampleBillCsv },
    });
    assert.equal(dupInv.status, 201);
    assert.equal(dupInv.data.created_count, 0);
    assert.equal(dupInv.data.duplicate_count, 1);

    // 1-Click approve & export writes exact e-Bill CSV to Samarth import folder
    const appInv = await request(`/api/invoices/${encodeURIComponent(inv.invoice_id)}/approve`, {
      method: 'POST',
      body: { by: 'TestSuite' },
    });
    assert.equal(appInv.status, 200);
    assert.equal(appInv.data.written_to_samarth_dir, true);
    assert.equal(appInv.data.invoice.status, 'Exported');
    assert.ok(fs.existsSync(appInv.data.exported_csv_path), 'Exported CSV must exist in samarth_import_dir');
    const exportedText = fs.readFileSync(appInv.data.exported_csv_path, 'utf8');
    assert.ok(exportedText.startsWith('billno,billdate,srno,itemcode,itemdescription,'), 'Preserves exact Samarth e-Bill CSV header');
    assert.ok(exportedText.includes('60003222,01-08-2028'), 'Preserves batch and expiry in exported CSV');

    // Second approve without force is safe and idempotent
    const appInvAgain = await request(`/api/invoices/${encodeURIComponent(inv.invoice_id)}/approve`, {
      method: 'POST',
      body: {},
    });
    assert.equal(appInvAgain.status, 200);
    assert.equal(appInvAgain.data.already_exported, true);

    // WhatsApp owner command APPROVE INV <billno> works on pending invoice
    const bill2Csv = sampleBillCsv.replace(/IDB26516456/g, 'IDB99999999');
    const upInv2 = await request('/api/invoices/upload', {
      method: 'POST',
      body: { filename: 'bill2.csv', csv_text: bill2Csv },
    });
    assert.equal(upInv2.data.created_count, 1);
    const waListCmd = await request('/api/wa/owner-command', {
      method: 'POST',
      headers: { 'x-samarth-secret': GATEWAY_SECRET },
      body: { text: 'INV' },
    });
    assert.equal(waListCmd.status, 200);
    assert.equal(waListCmd.data.handled, true);
    assert.match(waListCmd.data.message, /IDB99999999/);

    const waApproveCmd = await request('/api/wa/owner-command', {
      method: 'POST',
      headers: { 'x-samarth-secret': GATEWAY_SECRET },
      body: { text: 'APPROVE INV IDB99999999' },
    });
    assert.equal(waApproveCmd.status, 200);
    assert.equal(waApproveCmd.data.handled, true);
    assert.equal(waApproveCmd.data.action, 'invoice_exported');
    assert.equal(waApproveCmd.data.result.written_to_samarth_dir, true);

    // Non-invoice signature check skips random rate sheets cleanly
    const { hasInvoiceSignature } = require('./src/invoices');
    assert.equal(hasInvoiceSignature({ headers: ['medicine_name', 'ptr_rate', 'distributor_name'] }), false);
    assert.equal(hasInvoiceSignature({ headers: ['billno', 'itemdescription', 'batchno', 'qnty'] }), true);

    await request(`/api/invoices/${encodeURIComponent(inv.invoice_id)}`, { method: 'DELETE' });
    await request(`/api/invoices/${encodeURIComponent(upInv2.data.invoices[0].invoice_id)}`, { method: 'DELETE' });
  } finally {
    try { fs.rmSync(samarthImportTempDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }

  console.log('✓ Production behaviours verified: empty start, validation, honest failures, auth');
  console.log('\nALL GATEWAY TESTS PASSED');
}

let exitCode = 0;
run()
  .catch((err) => {
    console.error('TEST FAILED:', err && err.stack ? err.stack : (err && err.message ? err.message : err));
    if (serverLog) console.error('\n--- server log ---\n' + serverLog);
    exitCode = 1;
  })
  .finally(async () => {
    child.kill('SIGTERM');
    await new Promise((resolve) => {
      if (child.exitCode !== null) return resolve();
      const timer = setTimeout(resolve, 5000);
      child.on('exit', () => { clearTimeout(timer); resolve(); });
    });
    try { fs.rmSync(DATA_DIR, { recursive: true, force: true }); } catch { /* best effort */ }
    process.exit(exitCode);
  });
