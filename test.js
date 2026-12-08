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
  assert.equal(health.data.counts.total_orders, 0, 'a fresh install must have no seeded orders');
  assert.equal(health.data.counts.distributors, 0, 'a fresh install must have no seeded distributors');
  assert.equal(health.data.openwa.status, 'STOPPED', 'WhatsApp starts stopped');
  assert.equal(health.data.n8n.online, false, 'n8n is reported offline when unreachable');

  const cfg = await request('/api/config');
  assert.equal(cfg.data.profile.needs_setup, true, 'blank profile reports needs_setup');
  assert.equal(cfg.data.profile.store_name, '', 'no fake store name is prefilled');
  assert.equal(cfg.data.profile.owner_whatsapp, '', 'no fake owner number is prefilled');

  // --- 3. Profile save clears the setup flag ------------------------------
  const saved = await request('/api/config', {
    method: 'PUT',
    body: { store_name: 'Test Pharmacy', owner_name: 'Owner', owner_whatsapp: '919800000001', drug_license_no: 'DL-TEST-1', gstin: '27AAAAA0000A1Z5', address: 'Test address' },
  });
  assert.equal(saved.status, 200);
  assert.equal(saved.data.profile.needs_setup, false, 'saving real details clears the banner');

  // --- 4. Distributor master CRUD ----------------------------------------
  const distributor = await request('/api/distributors', {
    method: 'POST',
    body: { distributor_name: 'Real Distributor', whatsapp_number: '919811112222' },
  });
  assert.equal(distributor.status, 201);
  const list = await request('/api/distributors');
  assert.equal(list.data.distributors.length, 1, 'only the distributor we created exists');
  assert.equal(list.data.distributors[0].distributor_name, 'Real Distributor');

  // --- 5. Order validation ------------------------------------------------
  const noPhone = await request('/api/orders', { method: 'POST', body: { medicines_json: [{ name: 'X' }] } });
  assert.equal(noPhone.status, 400, 'orders without a phone are rejected');

  const noMedicines = await request('/api/orders', { method: 'POST', body: { customer_phone: '919823011223', medicines_json: '[]' } });
  assert.equal(noMedicines.status, 400, 'orders without medicines are rejected');

  const badJson = await request('/api/orders', { method: 'POST', body: { customer_phone: '919823011223', medicines_json: 'not json' } });
  assert.equal(badJson.status, 400, 'malformed medicine JSON is rejected');

  // --- 6. Chronic order gets a real next-refill date ----------------------
  const orderBody = {
    order_id: 'ORD-TEST-0001',
    customer_phone: '919823011223',
    customer_name: 'Test Customer',
    medicines_json: [{ name: 'Telma 40', dosage_strength: '40mg', quantity: 30, unit: 'tablets' }],
    is_chronic: true,
    refill_cycle_days: 30,
  };
  const created = await request('/api/orders', { method: 'POST', body: orderBody });
  assert.equal(created.status, 201, `order creation failed: ${JSON.stringify(created.data)}`);
  assert.equal(created.data.order.next_refill_date, istDateOffset(30), 'server computes next_refill_date in IST');
  assert.equal(created.data.order.medicines_summary.includes('Telma 40'), true, 'summary is derived when missing');
  assert.equal(created.data.order.status, 'Pending');

  const duplicate = await request('/api/orders', { method: 'POST', body: orderBody });
  assert.equal(duplicate.status, 409, 'duplicate order ids are rejected instead of crashing');

  const due = await request('/api/orders/due-refills?daysAhead=30');
  assert.equal(due.status, 200);
  assert.equal(due.data.orders.some((o) => o.order_id === 'ORD-TEST-0001'), true, 'created chronic order is due in 30 days');

  const patched = await request('/api/orders/ORD-TEST-0001', { method: 'PATCH', body: { status: 'Verified' } });
  assert.equal(patched.status, 200);
  assert.equal(patched.data.order.status, 'Verified', 'status changes persist');

  const badStatus = await request('/api/orders/ORD-TEST-0001', { method: 'PATCH', body: { status: 'Whatever' } });
  assert.equal(badStatus.status, 400, 'unknown statuses are rejected');

  // --- 7. Honest failures instead of simulated sends ----------------------
  const reply = await request('/api/orders/ORD-TEST-0001/reply', { method: 'POST', body: { message: 'Hello' } });
  assert.equal(reply.status, 503, 'replying without a connected WhatsApp session fails loudly');
  assert.equal(reply.data.code, 'WA_NOT_CONNECTED');

  const waSend = await request('/api/wa/send', { method: 'POST', body: { to: '919823011223', text: 'hello' } });
  assert.equal(waSend.status, 503, 'sending without WhatsApp fails loudly');

  // --- 8. No fake AI extraction ------------------------------------------
  const ai = await request('/api/ai/extract-prescription', { method: 'POST', body: { text: 'Telma 40 30 tablets', senderPhone: '919823011223' } });
  assert.equal(ai.status, 503, 'prescription extraction never guesses without an AI key');
  assert.equal(ai.data.code, 'AI_NOT_CONFIGURED');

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
  assert.equal((await request('/api/samarth/latest-export')).status, 200, 'uploaded CSV is stored as the latest export');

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

  // --- 9e. Native Refill Check fallback when n8n is offline --------------
  const nativeRefill = await request('/api/workflows/refill-run', { method: 'POST', body: {} });
  assert.equal(nativeRefill.status, 200);
  assert.equal(nativeRefill.data.mode, 'native', 'refill check runs natively without n8n');

  // --- 10. Auth: foreign and sandboxed origins are refused ----------------
  const extWithoutSecret = await request('/api/po-drafts', { headers: { Origin: 'chrome-extension://testext123' } });
  assert.equal(extWithoutSecret.status, 401, 'extension origin without secret is refused');
  const extWithSecret = await request('/api/po-drafts', {
    headers: { Origin: 'chrome-extension://testext123', 'x-samarth-secret': GATEWAY_SECRET },
  });
  assert.equal(extWithSecret.status, 200, 'extension origin with valid secret is allowed');
  const nullOrigin = await request('/api/orders', { headers: { Origin: 'null' } });
  assert.equal(nullOrigin.status, 401, 'sandboxed (Origin: null) pages cannot read pharmacy data');

  const foreignOrigin = await request('/api/orders', { headers: { Origin: 'https://evil.example' } });
  assert.equal(foreignOrigin.status, 401, 'cross-site pages cannot read pharmacy data');

  const unknown = await request('/api/does-not-exist');
  assert.equal(unknown.status, 404);

  console.log('✓ Production behaviours verified: empty start, validation, honest failures, auth');
  console.log('\nALL GATEWAY TESTS PASSED');
}

let exitCode = 0;
run()
  .catch((err) => {
    console.error('TEST FAILED:', err && err.message ? err.message : err);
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
