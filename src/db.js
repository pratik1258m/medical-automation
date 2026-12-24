'use strict';

const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { DATA_DIR, N8N_BASE_URL, nowIstIso, normalizePhone } = require('./config');

const db = new DatabaseSync(path.join(DATA_DIR, 'pharmacy.sqlite'));

db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA busy_timeout = 5000;

  CREATE TABLE IF NOT EXISTS business_profile (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    store_name TEXT NOT NULL,
    owner_name TEXT NOT NULL,
    owner_whatsapp TEXT NOT NULL,
    drug_license_no TEXT NOT NULL,
    gstin TEXT NOT NULL,
    address TEXT NOT NULL,
    samarth_version TEXT NOT NULL,
    samarth_export_dir TEXT NOT NULL,
    default_refill_cycle_days INTEGER NOT NULL DEFAULT 30,
    refill_reminder_lead_days INTEGER NOT NULL DEFAULT 2,
    ai_provider TEXT NOT NULL DEFAULT 'groq',
    groq_api_key TEXT NOT NULL DEFAULT '',
    groq_model TEXT NOT NULL DEFAULT 'openai/gpt-oss-120b',
    groq_vision_model TEXT NOT NULL DEFAULT 'qwen/qwen3.8-27b',
    gemini_api_key TEXT NOT NULL DEFAULT '',
    openai_api_key TEXT NOT NULL DEFAULT '',
    n8n_base_url TEXT NOT NULL DEFAULT '',
    workflow1_enabled INTEGER NOT NULL DEFAULT 1,
    refill_enabled INTEGER NOT NULL DEFAULT 1,
    workflow2_enabled INTEGER NOT NULL DEFAULT 1,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS customer_orders (
    order_id TEXT PRIMARY KEY,
    order_timestamp TEXT NOT NULL,
    customer_name TEXT NOT NULL,
    customer_phone TEXT NOT NULL,
    whatsapp_chat_id TEXT NOT NULL,
    source_type TEXT NOT NULL,
    prescription_media_url TEXT NOT NULL DEFAULT '',
    raw_message_text TEXT NOT NULL DEFAULT '',
    medicines_json TEXT NOT NULL,
    medicines_summary TEXT NOT NULL,
    is_chronic INTEGER NOT NULL DEFAULT 0,
    refill_cycle_days INTEGER NOT NULL DEFAULT 30,
    next_refill_date TEXT NOT NULL DEFAULT '',
    reminder_sent INTEGER NOT NULL DEFAULT 0,
    reminder_sent_at TEXT NOT NULL DEFAULT '',
    requires_pharmacist_review INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'Pending',
    ai_model_used TEXT NOT NULL DEFAULT ''
  );

  CREATE TABLE IF NOT EXISTS distributor_master (
    distributor_id TEXT PRIMARY KEY,
    distributor_name TEXT NOT NULL UNIQUE,
    whatsapp_number TEXT NOT NULL,
    email TEXT NOT NULL,
    gstin TEXT NOT NULL DEFAULT '',
    payment_terms TEXT NOT NULL DEFAULT 'Net 30 Days',
    lead_time_days INTEGER NOT NULL DEFAULT 1,
    active INTEGER NOT NULL DEFAULT 1
  );

  CREATE TABLE IF NOT EXISTS distributor_orders_log (
    po_id TEXT PRIMARY KEY,
    batch_run_id TEXT NOT NULL,
    created_at TEXT NOT NULL,
    approved_at TEXT NOT NULL DEFAULT '',
    dispatched_at TEXT NOT NULL DEFAULT '',
    distributor_id TEXT NOT NULL,
    distributor_name TEXT NOT NULL,
    distributor_whatsapp TEXT NOT NULL,
    distributor_email TEXT NOT NULL,
    items_json TEXT NOT NULL,
    total_items INTEGER NOT NULL,
    total_units INTEGER NOT NULL,
    estimated_total_inr REAL NOT NULL,
    dispatch_channel TEXT NOT NULL,
    po_csv_url TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'Pending_Approval',
    approved_by TEXT NOT NULL DEFAULT ''
  );

  CREATE TABLE IF NOT EXISTS pending_approvals (
    approval_id TEXT PRIMARY KEY,
    batch_run_id TEXT NOT NULL,
    created_at TEXT NOT NULL,
    resume_url TEXT NOT NULL,
    approval_token TEXT NOT NULL,
    summary_text TEXT NOT NULL,
    grouped_json TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'Pending',
    decided_at TEXT NOT NULL DEFAULT '',
    decided_by TEXT NOT NULL DEFAULT ''
  );

  CREATE TABLE IF NOT EXISTS distributor_offers (
    offer_id TEXT PRIMARY KEY,
    distributor_id TEXT NOT NULL DEFAULT '',
    distributor_name TEXT NOT NULL,
    item_code TEXT NOT NULL DEFAULT '',
    medicine_name TEXT NOT NULL,
    pack_size TEXT NOT NULL DEFAULT '',
    mrp REAL NOT NULL DEFAULT 0,
    ptr_rate REAL NOT NULL DEFAULT 0,
    td_pct REAL NOT NULL DEFAULT 0,
    cd_pct REAL NOT NULL DEFAULT 0,
    scheme_buy INTEGER NOT NULL DEFAULT 0,
    scheme_free INTEGER NOT NULL DEFAULT 0,
    scheme_pct REAL NOT NULL DEFAULT 0,
    in_stock INTEGER NOT NULL DEFAULT 1,
    available_qty INTEGER NOT NULL DEFAULT -1,
    notes TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS po_drafts (
    draft_id TEXT PRIMARY KEY,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    source TEXT NOT NULL DEFAULT 'Samarth CSV',
    status TEXT NOT NULL DEFAULT 'Draft',
    total_items_scanned INTEGER NOT NULL DEFAULT 0,
    low_stock_items_count INTEGER NOT NULL DEFAULT 0,
    skipped_above_threshold_count INTEGER NOT NULL DEFAULT 0,
    total_units INTEGER NOT NULL DEFAULT 0,
    gross_total_inr REAL NOT NULL DEFAULT 0,
    net_total_inr REAL NOT NULL DEFAULT 0,
    total_savings_inr REAL NOT NULL DEFAULT 0,
    plan_json TEXT NOT NULL,
    notes TEXT NOT NULL DEFAULT ''
  );

  CREATE TABLE IF NOT EXISTS activity_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    created_at TEXT NOT NULL,
    source TEXT NOT NULL,
    level TEXT NOT NULL,
    message TEXT NOT NULL,
    meta_json TEXT NOT NULL DEFAULT '{}'
  );

  CREATE TABLE IF NOT EXISTS medicine_mappings (
    mapping_id TEXT PRIMARY KEY,
    samarth_key TEXT NOT NULL UNIQUE,
    samarth_name TEXT NOT NULL,
    pharmarack_product_code TEXT NOT NULL DEFAULT '',
    pharmarack_product_name TEXT NOT NULL DEFAULT '',
    pack_size TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS samarth_item_cache (
    item_key TEXT PRIMARY KEY,
    description TEXT NOT NULL,
    packing TEXT NOT NULL DEFAULT '',
    samarth_code TEXT NOT NULL DEFAULT '',
    samarth_desc TEXT NOT NULL DEFAULT '',
    verified_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS purchase_invoices (
    invoice_id TEXT PRIMARY KEY,
    supplier_gstin TEXT NOT NULL DEFAULT '',
    bill_no TEXT NOT NULL,
    bill_date TEXT NOT NULL DEFAULT '',
    supplier_name TEXT NOT NULL DEFAULT '',
    distributor_id TEXT NOT NULL DEFAULT '',
    source TEXT NOT NULL DEFAULT 'upload',
    email_uid INTEGER NOT NULL DEFAULT 0,
    email_from TEXT NOT NULL DEFAULT '',
    email_subject TEXT NOT NULL DEFAULT '',
    filename TEXT NOT NULL DEFAULT '',
    raw_csv_path TEXT NOT NULL DEFAULT '',
    exported_csv_path TEXT NOT NULL DEFAULT '',
    item_count INTEGER NOT NULL DEFAULT 0,
    total_qty REAL NOT NULL DEFAULT 0,
    total_free REAL NOT NULL DEFAULT 0,
    reported_net_amt REAL NOT NULL DEFAULT 0,
    computed_net_amt REAL NOT NULL DEFAULT 0,
    reconcile_diff REAL NOT NULL DEFAULT 0,
    reconcile_status TEXT NOT NULL DEFAULT 'matched',
    matched_po_draft_id TEXT NOT NULL DEFAULT '',
    po_match_summary TEXT NOT NULL DEFAULT '',
    warnings_json TEXT NOT NULL DEFAULT '[]',
    items_json TEXT NOT NULL DEFAULT '[]',
    raw_headers_json TEXT NOT NULL DEFAULT '[]',
    raw_rows_json TEXT NOT NULL DEFAULT '[]',
    status TEXT NOT NULL DEFAULT 'Pending',
    wa_notified INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    approved_at TEXT NOT NULL DEFAULT '',
    approved_by TEXT NOT NULL DEFAULT ''
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_purchase_invoices_dedup
    ON purchase_invoices(supplier_gstin, bill_no, bill_date);
`);

function ensureProfileColumns() {
  const cols = new Set(db.prepare('PRAGMA table_info(business_profile)').all().map((c) => c.name));
  if (!cols.has('groq_api_key')) db.exec("ALTER TABLE business_profile ADD COLUMN groq_api_key TEXT NOT NULL DEFAULT ''");
  if (!cols.has('groq_model')) db.exec("ALTER TABLE business_profile ADD COLUMN groq_model TEXT NOT NULL DEFAULT 'openai/gpt-oss-120b'");
  if (!cols.has('groq_vision_model')) db.exec("ALTER TABLE business_profile ADD COLUMN groq_vision_model TEXT NOT NULL DEFAULT 'qwen/qwen3.8-27b'");
  if (!cols.has('wa_watchdog_enabled')) db.exec('ALTER TABLE business_profile ADD COLUMN wa_watchdog_enabled INTEGER NOT NULL DEFAULT 1');
  if (!cols.has('wa_cooldown_ms')) db.exec('ALTER TABLE business_profile ADD COLUMN wa_cooldown_ms INTEGER NOT NULL DEFAULT 4000');
  if (!cols.has('wa_per_recipient_cooldown_sec')) db.exec('ALTER TABLE business_profile ADD COLUMN wa_per_recipient_cooldown_sec INTEGER NOT NULL DEFAULT 15');
  if (!cols.has('wa_hourly_limit')) db.exec('ALTER TABLE business_profile ADD COLUMN wa_hourly_limit INTEGER NOT NULL DEFAULT 40');
  if (!cols.has('wa_daily_limit')) db.exec('ALTER TABLE business_profile ADD COLUMN wa_daily_limit INTEGER NOT NULL DEFAULT 250');
  if (!cols.has('wa_inbound_spam_limit')) db.exec('ALTER TABLE business_profile ADD COLUMN wa_inbound_spam_limit INTEGER NOT NULL DEFAULT 6');
  if (!cols.has('auto_notify_status')) db.exec('ALTER TABLE business_profile ADD COLUMN auto_notify_status INTEGER NOT NULL DEFAULT 0');
  const offerCols = new Set(db.prepare('PRAGMA table_info(distributor_offers)').all().map((c) => c.name));
  if (!offerCols.has('available_qty')) db.exec('ALTER TABLE distributor_offers ADD COLUMN available_qty INTEGER NOT NULL DEFAULT -1');
  if (!offerCols.has('is_mapped')) db.exec('ALTER TABLE distributor_offers ADD COLUMN is_mapped INTEGER NOT NULL DEFAULT 1');
  if (!offerCols.has('pharmarack_store_id')) db.exec("ALTER TABLE distributor_offers ADD COLUMN pharmarack_store_id TEXT NOT NULL DEFAULT ''");
  if (!offerCols.has('pharmarack_product_code')) db.exec("ALTER TABLE distributor_offers ADD COLUMN pharmarack_product_code TEXT NOT NULL DEFAULT ''");
  if (!offerCols.has('gst_pct')) db.exec('ALTER TABLE distributor_offers ADD COLUMN gst_pct REAL NOT NULL DEFAULT 0');
  if (!offerCols.has('hidden_ptr')) db.exec('ALTER TABLE distributor_offers ADD COLUMN hidden_ptr REAL NOT NULL DEFAULT 0');
  if (!offerCols.has('priority_id')) db.exec('ALTER TABLE distributor_offers ADD COLUMN priority_id INTEGER NOT NULL DEFAULT 0');
  if (!offerCols.has('net_rate')) db.exec('ALTER TABLE distributor_offers ADD COLUMN net_rate REAL NOT NULL DEFAULT 0');
  if (!offerCols.has('scheme_text')) db.exec("ALTER TABLE distributor_offers ADD COLUMN scheme_text TEXT NOT NULL DEFAULT ''");
  const distCols = new Set(db.prepare('PRAGMA table_info(distributor_master)').all().map((c) => c.name));
  if (!distCols.has('pharmarack_store_id')) db.exec("ALTER TABLE distributor_master ADD COLUMN pharmarack_store_id TEXT NOT NULL DEFAULT ''");
  if (!distCols.has('party_code')) db.exec("ALTER TABLE distributor_master ADD COLUMN party_code TEXT NOT NULL DEFAULT ''");
  if (!distCols.has('samarth_supplier_code')) db.exec("ALTER TABLE distributor_master ADD COLUMN samarth_supplier_code TEXT NOT NULL DEFAULT ''");
  if (!distCols.has('priority')) db.exec('ALTER TABLE distributor_master ADD COLUMN priority INTEGER NOT NULL DEFAULT 999');
  if (!distCols.has('default_cd_pct')) db.exec('ALTER TABLE distributor_master ADD COLUMN default_cd_pct REAL NOT NULL DEFAULT 0');
  if (!distCols.has('min_order_inr')) db.exec('ALTER TABLE distributor_master ADD COLUMN min_order_inr REAL NOT NULL DEFAULT 0');
  if (!distCols.has('scheme_rule')) db.exec("ALTER TABLE distributor_master ADD COLUMN scheme_rule TEXT NOT NULL DEFAULT 'standard'");
  if (!distCols.has('min_scheme_qty')) db.exec('ALTER TABLE distributor_master ADD COLUMN min_scheme_qty INTEGER NOT NULL DEFAULT 0');
  if (!cols.has('last_watched_export_key')) db.exec("ALTER TABLE business_profile ADD COLUMN last_watched_export_key TEXT NOT NULL DEFAULT ''");
  if (!cols.has('auto_dispatch_po')) db.exec('ALTER TABLE business_profile ADD COLUMN auto_dispatch_po INTEGER NOT NULL DEFAULT 0');
  if (!cols.has('auto_unlock_schemes')) db.exec('ALTER TABLE business_profile ADD COLUMN auto_unlock_schemes INTEGER NOT NULL DEFAULT 1');
  if (!cols.has('only_mapped_distributors')) db.exec('ALTER TABLE business_profile ADD COLUMN only_mapped_distributors INTEGER NOT NULL DEFAULT 1');
  if (!cols.has('restrict_to_configured_distributors')) db.exec('ALTER TABLE business_profile ADD COLUMN restrict_to_configured_distributors INTEGER NOT NULL DEFAULT 0');
  if (!cols.has('pharmarack_login_phone')) db.exec("ALTER TABLE business_profile ADD COLUMN pharmarack_login_phone TEXT NOT NULL DEFAULT ''");
  if (!cols.has('samarth_import_dir')) db.exec("ALTER TABLE business_profile ADD COLUMN samarth_import_dir TEXT NOT NULL DEFAULT ''");
  if (!cols.has('gmail_email')) db.exec("ALTER TABLE business_profile ADD COLUMN gmail_email TEXT NOT NULL DEFAULT ''");
  if (!cols.has('gmail_app_password')) db.exec("ALTER TABLE business_profile ADD COLUMN gmail_app_password TEXT NOT NULL DEFAULT ''");
  if (!cols.has('gmail_imap_host')) db.exec("ALTER TABLE business_profile ADD COLUMN gmail_imap_host TEXT NOT NULL DEFAULT 'imap.gmail.com'");
  if (!cols.has('gmail_imap_port')) db.exec('ALTER TABLE business_profile ADD COLUMN gmail_imap_port INTEGER NOT NULL DEFAULT 993');
  if (!cols.has('gmail_sync_enabled')) db.exec('ALTER TABLE business_profile ADD COLUMN gmail_sync_enabled INTEGER NOT NULL DEFAULT 0');
  if (!cols.has('gmail_last_uid')) db.exec('ALTER TABLE business_profile ADD COLUMN gmail_last_uid INTEGER NOT NULL DEFAULT 0');
  if (!cols.has('gmail_last_sync_at')) db.exec("ALTER TABLE business_profile ADD COLUMN gmail_last_sync_at TEXT NOT NULL DEFAULT ''");
  const invCols = new Set(db.prepare('PRAGMA table_info(purchase_invoices)').all().map((c) => c.name));
  if (!invCols.has('imported_at')) db.exec("ALTER TABLE purchase_invoices ADD COLUMN imported_at TEXT NOT NULL DEFAULT ''");
}

function purgeDemoRecords() {
  try {
    const orders = db.prepare("DELETE FROM customer_orders WHERE order_id = 'ORD-SEED-1001' OR ai_model_used = 'seed-demo'").run();
    const distributors = db.prepare("DELETE FROM distributor_master WHERE distributor_id IN ('DIST-001', 'DIST-002', 'DIST-003') AND email LIKE '%@%.example'").run();
    const removed = Number(orders.changes || 0) + Number(distributors.changes || 0);
    if (removed > 0) {
      logActivity('Gateway', 'info', `Removed ${removed} legacy demo record(s) so they never appear in the live database`);
    }
  } catch (err) {
    console.error('Legacy demo cleanup skipped:', err.message);
  }
}

function logActivity(source, level, message, meta = {}) {
  try {
    db.prepare('INSERT INTO activity_logs (created_at, source, level, message, meta_json) VALUES (?, ?, ?, ?, ?)')
      .run(nowIstIso(), source, level, message, JSON.stringify(meta));
  } catch (err) {
    console.error('Activity log write failed:', err.message);
  }
}

const ACTIVITY_LOG_HARD_CAP = 5000;

/**
 * Keep the activity log readable.
 *
 * WhatsApp re-emits its QR challenge roughly every 20 seconds, which filled the
 * table with over a thousand identical rows and made the log useless. Two rules:
 * collapse any message that has repeated more than 20 times down to its 5 most
 * recent entries, and never let the table grow past a hard cap.
 */
function pruneActivityLogs() {
  try {
    // The collapse is a single scan and is cheap at any realistic size, so it runs
    // every start — that is what clears the QR spam already sitting in the table.
    db.exec(`
      DELETE FROM activity_logs WHERE id IN (
        SELECT id FROM (
          SELECT id,
                 ROW_NUMBER() OVER (PARTITION BY source, level, message ORDER BY id DESC) AS rn,
                 COUNT(*) OVER (PARTITION BY source, level, message) AS cnt
          FROM activity_logs
        )
        WHERE cnt > 20 AND rn > 5
      )
    `);
    const after = Number(db.prepare('SELECT COUNT(*) AS n FROM activity_logs').get().n || 0);
    if (after > ACTIVITY_LOG_HARD_CAP) {
      db.prepare('DELETE FROM activity_logs WHERE id NOT IN (SELECT id FROM activity_logs ORDER BY id DESC LIMIT ?)')
        .run(ACTIVITY_LOG_HARD_CAP);
    }
  } catch (err) {
    console.error('Activity log prune failed:', err.message);
  }
}

function initDefaults() {
  ensureProfileColumns();
  purgeDemoRecords();
  pruneActivityLogs();

  const existingProfile = db.prepare('SELECT * FROM business_profile WHERE id = 1').get();
  if (!existingProfile) {
    db.prepare(`
      INSERT INTO business_profile (
        id, store_name, owner_name, owner_whatsapp, drug_license_no, gstin, address,
        samarth_version, samarth_export_dir, default_refill_cycle_days, refill_reminder_lead_days,
        ai_provider, groq_api_key, groq_model, groq_vision_model, gemini_api_key, openai_api_key, n8n_base_url,
        workflow1_enabled, refill_enabled, workflow2_enabled, auto_dispatch_po, auto_unlock_schemes, updated_at
      ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, 1, ?, ?, ?)
    `).run(
      String(process.env.STORE_NAME || '').trim(),
      String(process.env.OWNER_NAME || '').trim(),
      normalizePhone(process.env.OWNER_WHATSAPP || ''),
      String(process.env.DRUG_LICENSE_NO || '').trim(),
      String(process.env.GSTIN || '').trim(),
      String(process.env.STORE_ADDRESS || '').trim(),
      String(process.env.SAMARTH_VERSION || '').trim(),
      String(process.env.SAMARTH_EXPORT_DIR || '').trim(),
      30,
      2,
      process.env.AI_PROVIDER || 'groq',
      String(process.env.GROQ_API_KEY || '').trim(),
      process.env.GROQ_TEXT_MODEL || 'openai/gpt-oss-120b',
      process.env.GROQ_VISION_MODEL || 'qwen/qwen3.8-27b',
      String(process.env.GEMINI_API_KEY || '').trim(),
      String(process.env.OPENAI_API_KEY || '').trim(),
      N8N_BASE_URL,
      process.env.AUTO_DISPATCH_PO === 'true' ? 1 : 0,
      process.env.AUTO_UNLOCK_SCHEMES === 'false' ? 0 : 1,
      nowIstIso()
    );
    logActivity('Gateway', 'info', 'Created blank business profile. Complete it in Admin Panel > Settings.');
  } else {
    if (process.env.GROQ_API_KEY && !existingProfile.groq_api_key) {
      db.prepare('UPDATE business_profile SET ai_provider = ?, groq_api_key = ?, groq_model = ?, groq_vision_model = ?, updated_at = ? WHERE id = 1')
        .run(
          process.env.AI_PROVIDER || 'groq',
          process.env.GROQ_API_KEY,
          process.env.GROQ_TEXT_MODEL || 'openai/gpt-oss-120b',
          process.env.GROQ_VISION_MODEL || 'qwen/qwen3.8-27b',
          nowIstIso()
        );
    }
    if (process.env.GMAIL_EMAIL && !existingProfile.gmail_email) {
      db.prepare('UPDATE business_profile SET gmail_email = ?, updated_at = ? WHERE id = 1')
        .run(String(process.env.GMAIL_EMAIL).trim(), nowIstIso());
    }
    if (process.env.GMAIL_APP_PASSWORD && !existingProfile.gmail_app_password) {
      db.prepare('UPDATE business_profile SET gmail_app_password = ?, updated_at = ? WHERE id = 1')
        .run(String(process.env.GMAIL_APP_PASSWORD).replace(/\s+/g, '').trim(), nowIstIso());
    }
    if (process.env.SAMARTH_IMPORT_DIR && !existingProfile.samarth_import_dir) {
      db.prepare('UPDATE business_profile SET samarth_import_dir = ?, updated_at = ? WHERE id = 1')
        .run(String(process.env.SAMARTH_IMPORT_DIR).trim(), nowIstIso());
    }
  }
}

function getProfile(includeSecrets = false) {
  const row = db.prepare('SELECT * FROM business_profile WHERE id = 1').get();
  if (!row) return null;
  const result = {
    ...row,
    workflow1_enabled: false,
    refill_enabled: false,
    workflow2_enabled: Boolean(row.workflow2_enabled),
    auto_dispatch_po: Boolean(row.auto_dispatch_po),
    auto_unlock_schemes: Boolean(row.auto_unlock_schemes),
    only_mapped_distributors: row.only_mapped_distributors !== 0,
    restrict_to_configured_distributors: Boolean(row.restrict_to_configured_distributors),
    pharmarack_login_phone: String(row.pharmarack_login_phone || ''),
    wa_watchdog_enabled: row.wa_watchdog_enabled !== 0,
    auto_notify_status: false,
    gmail_sync_enabled: Boolean(row.gmail_sync_enabled),
    samarth_import_dir: String(row.samarth_import_dir || ''),
    gmail_email: String(row.gmail_email || ''),
    gmail_imap_host: String(row.gmail_imap_host || 'imap.gmail.com'),
    gmail_imap_port: Number(row.gmail_imap_port || 993),
    gmail_last_uid: Number(row.gmail_last_uid || 0),
    gmail_last_sync_at: String(row.gmail_last_sync_at || ''),
    has_gmail_password: Boolean(row.gmail_app_password),
    has_groq_key: Boolean(row.groq_api_key),
    has_gemini_key: Boolean(row.gemini_api_key),
    has_openai_key: Boolean(row.openai_api_key),
    needs_setup: !String(row.store_name || '').trim()
      || !String(row.owner_whatsapp || '').trim()
      || !String(row.drug_license_no || '').trim(),
  };
  if (!includeSecrets) {
    result.groq_api_key = row.groq_api_key ? `••••${row.groq_api_key.slice(-4)}` : '';
    result.gemini_api_key = row.gemini_api_key ? `••••${row.gemini_api_key.slice(-4)}` : '';
    result.openai_api_key = row.openai_api_key ? `••••${row.openai_api_key.slice(-4)}` : '';
    result.gmail_app_password = row.gmail_app_password ? `••••${row.gmail_app_password.slice(-4)}` : '';
  }
  return result;
}

initDefaults();

module.exports = {
  db,
  logActivity,
  getProfile,
};
