'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const ExcelJS = require('exceljs');

const ROOT_DIR = __dirname;
const DATA_DIR = path.resolve(process.env.SAMARTH_DATA_DIR || path.join(ROOT_DIR, 'data'));
const MEDIA_DIR = path.join(DATA_DIR, 'media');
const PO_EXPORT_DIR = path.join(DATA_DIR, 'po_sheets');
const WA_SESSION_DIR = path.join(DATA_DIR, 'wa-sessions');
const LATEST_EXPORT_PATH = path.join(DATA_DIR, 'latest_samarth_export.csv');

for (const dir of [DATA_DIR, MEDIA_DIR, PO_EXPORT_DIR, WA_SESSION_DIR]) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
}

function loadDotEnv(filePath) {
  if (!fs.existsSync(filePath)) return;
  const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIdx = line.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = line.slice(0, eqIdx).trim();
    const val = line.slice(eqIdx + 1).trim().replace(/^["']|["']$/g, '');
    if (process.env[key] === undefined) process.env[key] = val;
  }
}

loadDotEnv(path.join(ROOT_DIR, '.env'));

const PORT = Number(process.env.OPENWA_PORT || 3001);
const HOST = process.env.GATEWAY_HOST || '0.0.0.0';
const N8N_BASE_URL = (process.env.N8N_BASE_URL || `http://localhost:${process.env.N8N_PORT || 5679}`).replace(/\/$/, '');
const SESSION_ID = process.env.OPENWA_SESSION_ID || 'samarth-pharmacy-wa';
const WEAK_GATEWAY_SECRETS = new Set(['samarth-local-dev-secret', 'changeme', 'change-me', 'secret', 'password', 'test', 'dev', 'admin']);

// The gateway secret is the only credential protecting pharmacy data from other
// processes/hosts. Refuse to boot with a missing or guessable value.
function resolveGatewaySecret() {
  const secret = String(process.env.GATEWAY_API_SECRET || '').trim();
  if (secret.length >= 24 && !WEAK_GATEWAY_SECRETS.has(secret.toLowerCase())) return secret;
  console.error('');
  console.error('FATAL: GATEWAY_API_SECRET is missing, shorter than 24 characters, or a known default.');
  console.error('Generate a strong shared secret and set it in .env (never commit it):');
  console.error('    openssl rand -hex 32');
  console.error('n8n sends the same value in the x-samarth-secret header, so both sides must match.');
  console.error('');
  process.exit(1);
}

const GATEWAY_SECRET = resolveGatewaySecret();

class GatewayError extends Error {
  constructor(message, status = 500, code = 'GATEWAY_ERROR') {
    super(message);
    this.name = 'GatewayError';
    this.status = status;
    this.code = code;
  }
}

// --- IST Date Helpers ---
function nowIstIso() {
  const now = new Date();
  const ist = new Date(now.getTime() + 330 * 60 * 1000);
  return ist.toISOString().replace('Z', '+05:30');
}

function istDateOffset(days = 0) {
  const now = new Date();
  const ist = new Date(now.getTime() + (330 * 60 * 1000) + days * 86400 * 1000);
  return ist.toISOString().slice(0, 10);
}

function normalizePhone(input) {
  const digits = String(input || '').replace(/@(?:c\.us|s\.whatsapp\.net|lid)$/i, '').replace(/\D/g, '');
  if (!digits) return '';
  if (digits.length === 10) return '91' + digits;
  return digits;
}

function toChatId(phoneOrJid) {
  const raw = String(phoneOrJid || '').trim();
  if (raw.includes('@')) return raw;
  const norm = normalizePhone(raw);
  return norm ? `${norm}@c.us` : '';
}

function safeFileName(name) {
  const base = path.basename(String(name || ''));
  return /^[a-zA-Z0-9._-]+$/.test(base) ? base : null;
}

function stripInvisibleChars(str) {
  return String(str || '').replace(/[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g, '').replace(/\s+/g, ' ').trim();
}

// --- SQLite Initialization (node:sqlite) ---
const db = new DatabaseSync(path.join(DATA_DIR, 'pharmacy.sqlite'));
db.exec(`
  PRAGMA journal_mode = WAL;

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
  if (!cols.has('auto_notify_status')) db.exec('ALTER TABLE business_profile ADD COLUMN auto_notify_status INTEGER NOT NULL DEFAULT 1');

  const orderCols = new Set(db.prepare('PRAGMA table_info(customer_orders)').all().map((c) => c.name));
  if (!orderCols.has('media_hash')) db.exec("ALTER TABLE customer_orders ADD COLUMN media_hash TEXT NOT NULL DEFAULT ''");
  db.exec('CREATE INDEX IF NOT EXISTS idx_orders_media_hash ON customer_orders(media_hash, customer_phone, order_timestamp)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_orders_pending_phone ON customer_orders(customer_phone, status, order_timestamp)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_orders_due_refill ON customer_orders(next_refill_date, reminder_sent, is_chronic)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_offers_medicine ON distributor_offers(medicine_name, item_code)');
  const offerCols = new Set(db.prepare('PRAGMA table_info(distributor_offers)').all().map((c) => c.name));
  if (!offerCols.has('available_qty')) db.exec('ALTER TABLE distributor_offers ADD COLUMN available_qty INTEGER NOT NULL DEFAULT -1');
  if (!offerCols.has('is_mapped')) db.exec('ALTER TABLE distributor_offers ADD COLUMN is_mapped INTEGER NOT NULL DEFAULT 1');
  if (!offerCols.has('pharmarack_store_id')) db.exec("ALTER TABLE distributor_offers ADD COLUMN pharmarack_store_id TEXT NOT NULL DEFAULT ''");
  if (!offerCols.has('pharmarack_product_code')) db.exec("ALTER TABLE distributor_offers ADD COLUMN pharmarack_product_code TEXT NOT NULL DEFAULT ''");
  if (!offerCols.has('gst_pct')) db.exec('ALTER TABLE distributor_offers ADD COLUMN gst_pct REAL NOT NULL DEFAULT 0');
  if (!offerCols.has('hidden_ptr')) db.exec('ALTER TABLE distributor_offers ADD COLUMN hidden_ptr REAL NOT NULL DEFAULT 0');
  if (!offerCols.has('priority_id')) db.exec('ALTER TABLE distributor_offers ADD COLUMN priority_id INTEGER NOT NULL DEFAULT 0');
  if (!offerCols.has('net_rate')) db.exec('ALTER TABLE distributor_offers ADD COLUMN net_rate REAL NOT NULL DEFAULT 0');
  const distCols = new Set(db.prepare('PRAGMA table_info(distributor_master)').all().map((c) => c.name));
  if (!distCols.has('pharmarack_store_id')) db.exec("ALTER TABLE distributor_master ADD COLUMN pharmarack_store_id TEXT NOT NULL DEFAULT ''");
  if (!distCols.has('party_code')) db.exec("ALTER TABLE distributor_master ADD COLUMN party_code TEXT NOT NULL DEFAULT ''");
  if (!distCols.has('priority')) db.exec('ALTER TABLE distributor_master ADD COLUMN priority INTEGER NOT NULL DEFAULT 999');
  if (!distCols.has('default_cd_pct')) db.exec('ALTER TABLE distributor_master ADD COLUMN default_cd_pct REAL NOT NULL DEFAULT 0');
  if (!cols.has('last_watched_export_key')) db.exec("ALTER TABLE business_profile ADD COLUMN last_watched_export_key TEXT NOT NULL DEFAULT ''");
  if (!cols.has('auto_dispatch_po')) db.exec('ALTER TABLE business_profile ADD COLUMN auto_dispatch_po INTEGER NOT NULL DEFAULT 1');
  if (!cols.has('auto_unlock_schemes')) db.exec('ALTER TABLE business_profile ADD COLUMN auto_unlock_schemes INTEGER NOT NULL DEFAULT 0');
  if (!cols.has('only_mapped_distributors')) db.exec('ALTER TABLE business_profile ADD COLUMN only_mapped_distributors INTEGER NOT NULL DEFAULT 1');
  if (!cols.has('pharmarack_login_phone')) db.exec("ALTER TABLE business_profile ADD COLUMN pharmarack_login_phone TEXT NOT NULL DEFAULT ''");
}

// Deletes rows written by the retired demo seeders. Safe to run on every boot:
// it only matches the exact demo identifiers, never real pharmacy data.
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

// Creates the single-row business profile on first run. Never inserts fake
// customers, distributors or inventory: a new install starts empty and the
// pharmacist completes real business details in Admin Panel > Settings.
function initDefaults() {
  ensureProfileColumns();
  purgeDemoRecords();

  const existingProfile = db.prepare('SELECT * FROM business_profile WHERE id = 1').get();
  if (!existingProfile) {
    db.prepare(`
      INSERT INTO business_profile (
        id, store_name, owner_name, owner_whatsapp, drug_license_no, gstin, address,
        samarth_version, samarth_export_dir, default_refill_cycle_days, refill_reminder_lead_days,
        ai_provider, groq_api_key, groq_model, groq_vision_model, gemini_api_key, openai_api_key, n8n_base_url,
        workflow1_enabled, refill_enabled, workflow2_enabled, updated_at
      ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, 1, ?)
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
      nowIstIso()
    );
    logActivity('Gateway', 'info', 'Created blank business profile. Complete it in Admin Panel > Settings.');
  } else if (process.env.GROQ_API_KEY && !existingProfile.groq_api_key) {
    db.prepare('UPDATE business_profile SET ai_provider = ?, groq_api_key = ?, groq_model = ?, groq_vision_model = ?, updated_at = ? WHERE id = 1')
      .run(
        process.env.AI_PROVIDER || 'groq',
        process.env.GROQ_API_KEY,
        process.env.GROQ_TEXT_MODEL || 'openai/gpt-oss-120b',
        process.env.GROQ_VISION_MODEL || 'qwen/qwen3.8-27b',
        nowIstIso()
      );
  }
}

initDefaults();

function logActivity(source, level, message, meta = {}) {
  try {
    db.prepare('INSERT INTO activity_logs (created_at, source, level, message, meta_json) VALUES (?, ?, ?, ?, ?)')
      .run(nowIstIso(), source, level, message, JSON.stringify(meta));
  } catch (err) {
    console.error('Activity log write failed:', err.message);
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
    auto_dispatch_po: row.auto_dispatch_po !== 0,
    auto_unlock_schemes: Boolean(row.auto_unlock_schemes),
    only_mapped_distributors: row.only_mapped_distributors !== 0,
    pharmarack_login_phone: String(row.pharmarack_login_phone || ''),
    wa_watchdog_enabled: row.wa_watchdog_enabled !== 0,
    auto_notify_status: false,
    has_groq_key: Boolean(row.groq_api_key),
    has_gemini_key: Boolean(row.gemini_api_key),
    has_openai_key: Boolean(row.openai_api_key),
    // The panel shows an onboarding banner until the pharmacy's real details exist.
    needs_setup: !String(row.store_name || '').trim()
      || !String(row.owner_whatsapp || '').trim()
      || !String(row.drug_license_no || '').trim(),
  };
  if (!includeSecrets) {
    result.groq_api_key = row.groq_api_key ? `••••${row.groq_api_key.slice(-4)}` : '';
    result.gemini_api_key = row.gemini_api_key ? `••••${row.gemini_api_key.slice(-4)}` : '';
    result.openai_api_key = row.openai_api_key ? `••••${row.openai_api_key.slice(-4)}` : '';
  }
  return result;
}

// --- QR SVG Builder using installed qrcode-terminal vendor module (zero extra deps) ---
function qrStringToSvg(qrText) {
  if (!qrText) return null;
  if (qrText.startsWith('data:image/')) return null;
  try {
    const QRCode = require('qrcode-terminal/vendor/QRCode');
    const QRErrorCorrectLevel = require('qrcode-terminal/vendor/QRCode/QRErrorCorrectLevel');
    const qr = new QRCode(-1, QRErrorCorrectLevel.L);
    qr.addData(qrText);
    qr.make();
    const count = qr.getModuleCount();
    const pad = 2;
    const size = count + pad * 2;
    let rects = '';
    for (let r = 0; r < count; r++) {
      for (let c = 0; c < count; c++) {
        if (qr.isDark(r, c)) {
          rects += `<rect x="${c + pad}" y="${r + pad}" width="1" height="1" fill="#0f172a"/>`;
        }
      }
    }
    return `<svg xmlns="http://www.w3.org/2000/svg" width="200" height="200" viewBox="0 0 ${size} ${size}" shape-rendering="crispEdges" style="width:100%;height:100%;display:block;"><rect width="${size}" height="${size}" fill="#ffffff"/>${rects}</svg>`;
  } catch {
    return null;
  }
}

// --- OpenWA Manager (@open-wa/wa-automate) with Watchdog & Anti-Ban Cooldown ---
function findChromeExecutable() {
  const candidates = [
    process.env.PUPPETEER_EXECUTABLE_PATH,
    process.env.CHROME_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    process.env.PROGRAMFILES && path.join(process.env.PROGRAMFILES, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    process.env['PROGRAMFILES(X86)'] && path.join(process.env['PROGRAMFILES(X86)'], 'Google', 'Chrome', 'Application', 'chrome.exe'),
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter(Boolean);
  return candidates.find((p) => {
    try {
      return fs.statSync(p).isFile();
    } catch {
      return false;
    }
  });
}

class OpenWAManager {
  constructor() {
    this.client = null;
    this.rawClient = null;
    this.pendingBrowser = null;
    this.startPromise = null;
    this.startGeneration = 0;
    this.startupWatchTimer = null;
    this.desiredActive = false;
    this.watchdogTimer = null;
    this.recovering = false;
    this.consecutiveHeartbeatFailures = 0;
    this.sendChain = Promise.resolve();
    this.queueDepth = 0;
    this.lastGlobalSendAt = 0;
    this.recipientLastSent = new Map();
    this.recentContentHashes = new Map();
    this.sentTimestamps = [];
    this.inboundHistory = new Map();
    this.state = {
      status: 'STOPPED',
      sessionId: SESSION_ID,
      qrRaw: null,
      qrSvg: null,
      qrDataUrl: null,
      qrUpdatedAt: null,
      hostNumber: null,
      lastError: null,
      messagesIn: 0,
      messagesOut: 0,
      watchdog: {
        health: 'IDLE',
        lastHeartbeatAt: null,
        reconnectAttempts: 0,
        maxReconnectAttempts: 5,
        consecutiveSendErrors: 0,
        circuitOpen: false,
        circuitOpenReason: '',
        cooldownUntil: null,
        sentLastHour: 0,
        sentLast24h: 0,
        queueDepth: 0,
        suppressedDuplicates: 0,
        suppressedSpam: 0,
        rateLimitedCount: 0,
      },
    };
  }

  getSessionDir() {
    return path.join(WA_SESSION_DIR, `session-${SESSION_ID}`);
  }

  hasPersistedSession() {
    const dir = this.getSessionDir();
    try {
      if (fs.existsSync(dir) && fs.readdirSync(dir).length > 0) return true;
    } catch { /* ignore */ }
    return fs.existsSync(path.join(WA_SESSION_DIR, `${SESSION_ID}.data.json`));
  }

  cleanStaleChromeLocks() {
    const dir = this.getSessionDir();
    const lockPath = path.join(dir, 'SingletonLock');
    try {
      const target = fs.readlinkSync(lockPath);
      const pidMatch = /-(\d+)$/.exec(target);
      if (pidMatch) {
        const oldPid = Number(pidMatch[1]);
        if (oldPid && oldPid !== process.pid) {
          try {
            process.kill(oldPid, 'SIGTERM');
          } catch { /* already dead */ }
        }
      }
    } catch { /* no SingletonLock symlink */ }
    for (const lockName of ['SingletonLock', 'SingletonCookie', 'SingletonSocket', 'DevToolsActivePort']) {
      const target = path.join(dir, lockName);
      try {
        if (fs.lstatSync(target)) fs.unlinkSync(target);
      } catch { /* absent or cannot remove */ }
    }
  }

  clearSessionStorage() {
    let cleared = false;
    const dir = this.getSessionDir();
    if (fs.existsSync(dir)) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
        cleared = true;
      } catch { /* best effort cleanup */ }
    }
    for (const suffix of ['.data.json', '.data.json.lock', '.data.json.tmp']) {
      const f = path.join(WA_SESSION_DIR, `${SESSION_ID}${suffix}`);
      if (fs.existsSync(f)) {
        try {
          fs.unlinkSync(f);
          if (suffix === '.data.json') cleared = true;
        } catch { /* best effort cleanup */ }
      }
    }
    return cleared;
  }

  async resetSessionForFreshQr() {
    const prevRaw = this.rawClient;
    if (prevRaw && typeof prevRaw.logout === 'function') {
      await prevRaw.logout().catch(() => {});
    }
    await this.stop(true);
    this.state.hostNumber = null;
    this.state.qrRaw = null;
    this.state.qrSvg = null;
    this.state.qrDataUrl = null;
    this.state.qrUpdatedAt = null;
    this.state.lastError = null;
    if (this.clearSessionStorage()) {
      logActivity('OpenWA', 'info', 'Logged out and cleared saved WhatsApp session for fresh QR code');
    }
    this.start().catch(() => { /* tracked in openwa.state */ });
    return this.getPublicState();
  }

  getPublicState() {
    this.refreshMetrics();
    return {
      ...this.state,
      hasSavedSession: this.hasPersistedSession(),
    };
  }

  getSafetyConfig() {
    const p = getProfile(true) || {};
    return {
      watchdogEnabled: p.wa_watchdog_enabled !== 0,
      cooldownMs: Math.max(500, Number(p.wa_cooldown_ms ?? 4000)),
      perRecipientCooldownMs: Math.max(1000, Number(p.wa_per_recipient_cooldown_sec ?? 15) * 1000),
      hourlyLimit: Math.max(5, Number(p.wa_hourly_limit ?? 40)),
      dailyLimit: Math.max(10, Number(p.wa_daily_limit ?? 250)),
      inboundSpamLimit: Math.max(2, Number(p.wa_inbound_spam_limit ?? 6)),
    };
  }

  refreshMetrics() {
    const now = Date.now();
    this.sentTimestamps = this.sentTimestamps.filter((ts) => now - ts < 86400_000);
    this.state.watchdog.sentLast24h = this.sentTimestamps.length;
    this.state.watchdog.sentLastHour = this.sentTimestamps.filter((ts) => now - ts < 3600_000).length;
    this.state.watchdog.queueDepth = this.queueDepth;
    if (this.state.watchdog.cooldownUntil && Date.parse(this.state.watchdog.cooldownUntil) <= now) {
      this.state.watchdog.cooldownUntil = null;
    }
    return this.state.watchdog;
  }

  tripCircuit(reason) {
    this.state.watchdog.circuitOpen = true;
    this.state.watchdog.circuitOpenReason = reason;
    this.state.watchdog.health = 'CIRCUIT_OPEN';
    logActivity('Watchdog', 'error', `Anti-ban circuit breaker tripped: ${reason}`);
  }

  resetCircuit() {
    this.state.watchdog.circuitOpen = false;
    this.state.watchdog.circuitOpenReason = '';
    this.state.watchdog.consecutiveSendErrors = 0;
    this.state.watchdog.reconnectAttempts = 0;
    this.state.watchdog.health = this.client ? 'HEALTHY' : 'IDLE';
    logActivity('Watchdog', 'info', 'Anti-ban circuit breaker reset by admin');
    return this.refreshMetrics();
  }

  startWatchdog() {
    if (this.watchdogTimer) clearInterval(this.watchdogTimer);
    this.watchdogTimer = setInterval(() => {
      this.runWatchdogTick().catch((err) => logActivity('Watchdog', 'warn', `Watchdog tick error: ${err.message}`));
    }, 25_000);
    if (typeof this.watchdogTimer.unref === 'function') this.watchdogTimer.unref();
  }

  stopWatchdog() {
    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
    if (!this.state.watchdog.circuitOpen) {
      this.state.watchdog.health = 'IDLE';
    }
  }

  async runWatchdogTick() {
    const cfg = this.getSafetyConfig();
    this.refreshMetrics();
    if (!cfg.watchdogEnabled || !this.desiredActive || this.recovering || this.state.watchdog.circuitOpen) return;
    if (this.state.status === 'STARTING' || this.state.status === 'QR_READY') return;

    if (!this.client) {
      await this.attemptRecovery('Client handle missing while session active');
      return;
    }

    try {
      const hostNum = await Promise.race([
        this.client.getHostNumber(),
        new Promise((_, reject) => setTimeout(() => reject(new Error('Heartbeat timeout')), 10_000)),
      ]);
      if (hostNum) this.state.hostNumber = hostNum;
      this.state.watchdog.lastHeartbeatAt = nowIstIso();
      this.state.watchdog.health = 'HEALTHY';
      this.state.watchdog.reconnectAttempts = 0;
      this.consecutiveHeartbeatFailures = 0;
    } catch (err) {
      this.consecutiveHeartbeatFailures += 1;
      if (this.consecutiveHeartbeatFailures >= 2) {
        this.consecutiveHeartbeatFailures = 0;
        await this.attemptRecovery(`Watchdog heartbeat failed: ${err.message}`);
      } else {
        logActivity('Watchdog', 'warn', `Transient heartbeat check missed (#1): ${err.message}`);
      }
    }
  }

  async attemptRecovery(reason) {
    if (this.recovering || !this.desiredActive) return;
    this.recovering = true;
    try {
      this.state.watchdog.reconnectAttempts += 1;
      const attempt = this.state.watchdog.reconnectAttempts;
      if (attempt > this.state.watchdog.maxReconnectAttempts) {
        this.tripCircuit(`Max reconnect attempts exceeded (${reason})`);
        this.desiredActive = false;
        return;
      }
      this.state.watchdog.health = 'RECOVERING';
      const backoffMs = Math.min(60_000, 4000 * Math.pow(2, attempt - 1));
      logActivity('Watchdog', 'warn', `Recovering OpenWA (#${attempt}) in ${Math.round(backoffMs / 1000)}s: ${reason}`);
      await this.stop(false);
      await new Promise((r) => setTimeout(r, backoffMs));
      if (this.desiredActive && !this.state.watchdog.circuitOpen) {
        await this.start();
      }
    } finally {
      this.recovering = false;
    }
  }

  checkInboundSpam(senderPhone) {
    const cfg = this.getSafetyConfig();
    const now = Date.now();
    const list = (this.inboundHistory.get(senderPhone) || []).filter((ts) => now - ts < 30_000);
    list.push(now);
    this.inboundHistory.set(senderPhone, list);
    if (list.length > cfg.inboundSpamLimit) {
      this.state.watchdog.suppressedSpam += 1;
      logActivity('Watchdog', 'warn', `Inbound spam cooldown applied to ${senderPhone} (${list.length} msgs/30s)`);
      return false;
    }
    return true;
  }

  clearStartupWatch() {
    if (this.startupWatchTimer) {
      clearTimeout(this.startupWatchTimer);
      this.startupWatchTimer = null;
    }
  }

  async killPendingBrowser() {
    const browser = this.pendingBrowser || this.rawClient?.pupBrowser || null;
    this.pendingBrowser = null;
    if (!browser) return;
    let pid = null;
    try {
      if (typeof browser.processId === 'function') pid = browser.processId();
    } catch {
      // ignore
    }
    try {
      await Promise.race([
        browser.close(),
        new Promise((resolve) => setTimeout(resolve, 3000)),
      ]);
    } catch {
      // ignore close errors during teardown
    }
    if (pid) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // process already exited
      }
    }
  }

  captureQr(qrPayload, expectedGen = this.startGeneration) {
    if (expectedGen !== this.startGeneration || !this.desiredActive) return;
    if (!qrPayload || typeof qrPayload !== 'string') return;
    if (qrPayload === 'QR_CODE_SUCCESS' || qrPayload === 'MULTI_DEVICE_DETECTED') return;
    this.clearStartupWatch();
    const isSameQr = this.state.status === 'QR_READY'
      && (this.state.qrDataUrl === qrPayload || this.state.qrRaw === qrPayload);
    if (isSameQr) return;
    this.state.status = 'QR_READY';
    this.state.lastError = null;
    this.state.qrUpdatedAt = nowIstIso();
    if (qrPayload.startsWith('data:image/')) {
      this.state.qrDataUrl = qrPayload;
      this.state.qrSvg = null;
      this.state.qrRaw = null;
    } else {
      this.state.qrRaw = qrPayload;
      this.state.qrSvg = qrStringToSvg(qrPayload);
      this.state.qrDataUrl = null;
      if (!this.state.qrSvg) {
        logActivity('OpenWA', 'warn', `Failed to render QR SVG (len=${qrPayload.length})`);
      }
    }
    logActivity('OpenWA', 'info', 'WhatsApp QR code ready for scanning');
  }

  async start() {
    this.desiredActive = true;
    if (this.client) return this.state;
    if (this.startPromise && (this.state.status === 'STARTING' || this.state.status === 'QR_READY')) {
      return this.startPromise;
    }

    const myGen = ++this.startGeneration;
    this.clearStartupWatch();
    this.state.status = 'STARTING';
    this.state.lastError = null;
    this.state.qrRaw = null;
    this.state.qrSvg = null;
    this.state.qrDataUrl = null;
    this.state.qrUpdatedAt = null;
    this.startWatchdog();
    logActivity('OpenWA', 'info', `Starting persistent WhatsApp session "${SESSION_ID}" (${this.hasPersistedSession() ? 'restoring saved profile' : 'waiting for QR scan'})`);

    const startupTimeoutMs = Math.max(45_000, Number(process.env.OPENWA_STARTUP_TIMEOUT_MS || 90_000));
    this.startupWatchTimer = setTimeout(() => {
      if (this.startGeneration !== myGen || this.state.status !== 'STARTING') return;
      this.startGeneration += 1;
      this.startPromise = null;
      this.state.status = 'ERROR';
      this.state.lastError = 'Timed out waiting for WhatsApp Web startup. Click Start / Generate QR to retry.';
      this.state.watchdog.health = 'IDLE';
      logActivity('OpenWA', 'error', this.state.lastError);
      this.killPendingBrowser().catch(() => {});
    }, startupTimeoutMs);
    if (typeof this.startupWatchTimer.unref === 'function') this.startupWatchTimer.unref();

    this.startPromise = (async () => {
      let wwebClient = null;
      try {
        const { Client, LocalAuth, MessageMedia } = require('whatsapp-web.js');
        const self = this;
        this.cleanStaleChromeLocks();

        wwebClient = new Client({
          authStrategy: new LocalAuth({ clientId: SESSION_ID, dataPath: WA_SESSION_DIR }),
          authTimeoutMs: 0,
          qrMaxRetries: 0,
          puppeteer: {
            headless: process.env.OPENWA_HEADLESS !== 'false',
            executablePath: findChromeExecutable(),
            args: [
              '--no-sandbox',
              '--disable-setuid-sandbox',
              '--disable-dev-shm-usage',
              '--disable-gpu',
            ],
          },
        });
        this.rawClient = wwebClient;

        const resolveTargetChatId = async (chatId) => {
          if (!String(chatId).endsWith('@c.us')) return chatId;
          try {
            const digits = String(chatId).replace(/@c\.us$/i, '');
            const registered = await wwebClient.getNumberId(digits);
            return registered?._serialized || chatId;
          } catch {
            return chatId;
          }
        };

        const readyPromise = new Promise((resolve, reject) => {
          wwebClient.on('qr', (qr) => {
            self.captureQr(qr, myGen);
          });
          wwebClient.on('authenticated', () => {
            if (self.startGeneration !== myGen) return;
            logActivity('OpenWA', 'info', 'WhatsApp Web authenticated (persistent profile saved on disk)');
          });
          wwebClient.on('auth_failure', (msg) => {
            if (self.startGeneration !== myGen) return;
            reject(new Error(`WhatsApp authentication failed: ${msg || 'session rejected'}`));
          });
          wwebClient.on('ready', () => {
            if (self.startGeneration !== myGen) return;
            resolve();
          });
          wwebClient.on('disconnected', (reason) => {
            if (self.startGeneration !== myGen) return;
            const reasonStr = String(reason || '');
            logActivity('OpenWA', 'warn', `WhatsApp session disconnected: ${reasonStr || 'unknown'}`);
            self.client = null;
            self.rawClient = null;
            if (/logout|conflict|unpaired/i.test(reasonStr)) {
              self.clearSessionStorage();
              self.desiredActive = false;
              self.state.status = 'DISCONNECTED';
              self.state.hostNumber = null;
              self.state.watchdog.health = 'IDLE';
              self.stopWatchdog();
            } else if (self.desiredActive) {
              self.state.status = 'DISCONNECTED';
              self.attemptRecovery(`Disconnected (${reasonStr || 'connection drop'})`);
            }
          });
        });

        await Promise.race([
          (async () => {
            await wwebClient.initialize();
            await readyPromise;
          })(),
          new Promise((_, reject) => {
            const checkCancel = setInterval(() => {
              if (self.startGeneration !== myGen || !self.desiredActive) {
                clearInterval(checkCancel);
                reject(new Error('OpenWA startup cancelled'));
              }
            }, 300);
            if (typeof checkCancel.unref === 'function') checkCancel.unref();
          }),
        ]);

        this.clearStartupWatch();
        if (this.startGeneration !== myGen || !this.desiredActive) {
          await wwebClient.destroy().catch(() => {});
          await this.killPendingBrowser();
          if (this.startGeneration === myGen) this.state.status = 'STOPPED';
          return this.state;
        }

        this.pendingBrowser = wwebClient.pupBrowser || null;
        const adapter = {
          async getHostNumber() {
            const state = await wwebClient.getState().catch(() => null);
            if (state && state !== 'CONNECTED') throw new Error(`WhatsApp socket state: ${state}`);
            return wwebClient.info?.wid?.user || null;
          },
          async sendText(chatId, body) {
            const target = await resolveTargetChatId(chatId);
            const sent = await wwebClient.sendMessage(target, body, { sendSeen: false });
            return sent?.id?._serialized || null;
          },
          async sendFile(chatId, localPath, filename, opts = {}) {
            const target = await resolveTargetChatId(chatId);
            const media = MessageMedia.fromFilePath(localPath);
            if (filename) media.filename = filename;
            const sent = await wwebClient.sendMessage(target, media, {
              sendMediaAsDocument: true,
              caption: opts.caption || '',
              sendSeen: false,
            });
            return sent?.id?._serialized || null;
          },
          async decryptMedia(wrappedMsg) {
            const raw = wrappedMsg?._raw;
            if (!raw || typeof raw.downloadMedia !== 'function') return null;
            const media = await raw.downloadMedia();
            if (!media || !media.data) return null;
            return `data:${media.mimetype || 'application/octet-stream'};base64,${media.data}`;
          },
          async kill() {
            await wwebClient.destroy();
          },
        };

        this.client = adapter;
        this.state.status = 'CONNECTED';
        this.state.watchdog.health = 'HEALTHY';
        this.state.watchdog.lastHeartbeatAt = nowIstIso();
        this.state.watchdog.reconnectAttempts = 0;
        this.state.qrRaw = null;
        this.state.qrSvg = null;
        this.state.qrDataUrl = null;
        this.state.hostNumber = wwebClient.info?.wid?.user || null;
        logActivity('OpenWA', 'success', 'WhatsApp Web session connected (persistent LocalAuth active)', { hostNumber: this.state.hostNumber });

        wwebClient.on('change_state', (nextState) => {
          if (this.startGeneration !== myGen) return;
          logActivity('OpenWA', 'info', `Session state changed: ${nextState}`);
          if (nextState === 'UNPAIRED' || nextState === 'UNLAUNCHED' || nextState === 'CONFLICT') {
            this.state.status = 'DISCONNECTED';
            this.attemptRecovery(`State changed to ${nextState}`);
          } else if (nextState === 'CONNECTED') {
            this.state.status = 'CONNECTED';
            this.state.watchdog.health = 'HEALTHY';
          }
        });

        wwebClient.on('message', async (m) => {
          const wrapped = {
            from: m.from,
            fromMe: Boolean(m.fromMe),
            isGroupMsg: String(m.from || '').endsWith('@g.us'),
            type: m.type,
            filename: m._data?.filename || '',
            caption: m._data?.caption || '',
            body: m.body || '',
            sender: { id: m.author || m.from },
            _raw: m,
          };
          await this.handleIncomingMessage(wrapped);
        });

        return this.state;
      } catch (err) {
        this.clearStartupWatch();
        if (wwebClient) await wwebClient.destroy().catch(() => {});
        await this.killPendingBrowser();
        this.rawClient = null;
        if (this.startGeneration !== myGen || !this.desiredActive) {
          return this.state;
        }
        this.state.status = 'ERROR';
        this.state.lastError = err.message;
        this.state.watchdog.health = 'RECOVERING';
        logActivity('OpenWA', 'error', `WhatsApp startup failed: ${err.message}`);
        throw err;
      } finally {
        if (this.startGeneration === myGen) {
          this.startPromise = null;
        }
      }
    })();

    return this.startPromise;
  }

  async stop(clearDesired = true) {
    this.clearStartupWatch();
    this.startGeneration += 1;
    this.startPromise = null;
    if (clearDesired) {
      this.desiredActive = false;
      this.stopWatchdog();
    }
    if (this.client && typeof this.client.kill === 'function') {
      try {
        await this.client.kill();
      } catch (err) {
        logActivity('OpenWA', 'warn', `Error closing WhatsApp client: ${err.message}`);
      }
    } else if (this.rawClient && typeof this.rawClient.destroy === 'function') {
      await this.rawClient.destroy().catch(() => {});
    }
    this.client = null;
    this.rawClient = null;
    await this.killPendingBrowser();
    this.state.status = 'STOPPED';
    this.state.qrRaw = null;
    this.state.qrSvg = null;
    this.state.qrDataUrl = null;
    this.state.qrUpdatedAt = null;
    logActivity('OpenWA', 'info', 'WhatsApp session stopped (saved profile preserved on disk)');
    return this.state;
  }

  async handleIncomingMessage(msg) {
    try {
      if (!msg || msg.fromMe || msg.isGroupMsg || msg.from === 'status@broadcast') return;
      const rawPhoneCandidate = [msg.sender?.pn, msg.sender?.phoneNumber, msg.sender?.id, msg.from]
        .find((v) => v && /@c\.us$/i.test(String(v))) || msg.sender?.pn || msg.sender?.id || msg.from;
      const senderPhone = normalizePhone(rawPhoneCandidate);
      if (!this.checkInboundSpam(senderPhone || String(msg.from))) return;
      this.state.messagesIn += 1;

      const isDocument = msg.type === 'document' || /\.(csv|xlsx|xlsm)$/i.test(String(msg.filename || ''));
      const rawMsgText = isDocument ? (msg.caption || '') : (msg.caption || msg.body || msg.selectedButtonId || msg.text || '');
      const text = /^(?:data:image\/|\/9j\/|iVBOR|R0lGOD|UklGR)/i.test(String(rawMsgText || '').trim())
        ? ''
        : stripInvisibleChars(rawMsgText);

      // Only process messages from registered active distributors (customer online booking is disabled).
      const activeDist = senderPhone
        ? db.prepare('SELECT * FROM distributor_master WHERE active = 1 AND whatsapp_number = ?').get(senderPhone)
        : null;
      if (!activeDist) {
        logActivity('OpenWA', 'info', `Ignored non-distributor WhatsApp message from ${senderPhone || msg.from}`);
        return;
      }

      if (isDocument && /\.(csv|xlsx|xlsm)$/i.test(String(msg.filename || '')) && this.client && typeof this.client.decryptMedia === 'function') {
        try {
          const dataUrl = await this.client.decryptMedia(msg);
          const match = /^data:([^;]+);base64,(.+)$/.exec(String(dataUrl || ''));
          if (match) {
            const parsed = await parseSpreadsheetInput({ file_base64: match[2], filename: msg.filename || 'rates.csv' });
            const { imported } = importOffersFromParsed(parsed, activeDist.distributor_name);
            logActivity('Distributor_Offers', 'success', `WhatsApp rate sheet from ${activeDist.distributor_name} (${msg.filename}): imported ${imported} quote(s)`);
            await this.sendText(msg.from, `Received rate sheet *${msg.filename}* — updated *${imported}* quote(s) for *${activeDist.distributor_name}*.`).catch(() => {});
            return;
          }
        } catch (docErr) {
          logActivity('Distributor_Offers', 'warn', `Failed to process WhatsApp rate sheet from ${activeDist.distributor_name}: ${docErr.message}`);
          return;
        }
      }

      if (text) {
        logActivity('Distributor_Reply', 'info', `WhatsApp reply from ${activeDist.distributor_name}: ${text.slice(0, 140)}`);
        const lower = text.toLowerCase();
        const latestPo = db.prepare(`
          SELECT * FROM distributor_orders_log
          WHERE distributor_name = ? AND status IN ('Sent', 'Confirmed')
          ORDER BY created_at DESC LIMIT 1
        `).get(activeDist.distributor_name);
        if (latestPo) {
          let nextPoStatus = '';
          if (/\b(dispatch|dispatched|shipped|out for delivery|bhej diya)\b/i.test(lower)) nextPoStatus = 'Dispatched';
          else if (/\b(deliver|delivered|received)\b/i.test(lower)) nextPoStatus = 'Delivered';
          else if (/\b(confirm|confirmed|accepted|ok|okay|done|noted|packed)\b/i.test(lower)) nextPoStatus = 'Confirmed';
          else if (/\b(out of stock|oos|unavailable|cancel|cannot supply)\b/i.test(lower)) nextPoStatus = 'Issue_OOS';
          if (nextPoStatus) {
            db.prepare('UPDATE distributor_orders_log SET status = ? WHERE po_id = ?').run(nextPoStatus, latestPo.po_id);
            logActivity('Distributor_Orders_Log', 'success', `${activeDist.distributor_name} marked ${latestPo.po_id} -> ${nextPoStatus}`);
          }
        }
      }
    } catch (err) {
      logActivity('OpenWA', 'error', `Inbound handler error: ${err.message}`);
    }
  }

  isLive() {
    return Boolean(this.client && this.state.status === 'CONNECTED');
  }

  enqueueGuardedSend(chatId, dedupSeed, taskFn) {
    const run = async () => {
      const cfg = this.getSafetyConfig();
      const metrics = this.refreshMetrics();

      if (!this.isLive()) {
        throw new GatewayError(
          'WhatsApp is not connected. Scan the QR code on the WhatsApp page and retry once the session shows CONNECTED.',
          503,
          'WA_NOT_CONNECTED'
        );
      }

      if (metrics.circuitOpen) {
        return { ok: false, blocked: true, reason: `Circuit breaker open: ${metrics.circuitOpenReason}` };
      }

      const now = Date.now();
      const contentHash = crypto.createHash('sha256').update(`${chatId}|${dedupSeed}`).digest('hex');
      const prevDupAt = this.recentContentHashes.get(contentHash);
      if (prevDupAt && now - prevDupAt < 60_000) {
        metrics.suppressedDuplicates += 1;
        logActivity('Watchdog', 'warn', `Suppressed duplicate outbound message to ${chatId} within 60s`);
        return { ok: true, mode: 'dedup_suppressed', chatId };
      }

      if (metrics.sentLastHour >= cfg.hourlyLimit || metrics.sentLast24h >= cfg.dailyLimit) {
        metrics.rateLimitedCount += 1;
        logActivity('Watchdog', 'warn', `Anti-ban rate cap reached (${metrics.sentLastHour}/${cfg.hourlyLimit} hr, ${metrics.sentLast24h}/${cfg.dailyLimit} 24h)`);
        throw new GatewayError(
          'Anti-ban WhatsApp quota reached for this hour/day. No message was sent; retry after the cooldown.',
          429,
          'WA_RATE_LIMIT'
        );
      }

      const globalWait = Math.max(0, (this.lastGlobalSendAt + cfg.cooldownMs) - now);
      const recLast = this.recipientLastSent.get(chatId) || 0;
      const recWait = Math.max(0, (recLast + cfg.perRecipientCooldownMs) - now);
      const jitter = Math.floor(Math.random() * 2200);
      const totalDelay = Math.max(globalWait, recWait) + (this.lastGlobalSendAt > 0 ? jitter : 0);
      if (totalDelay > 0) {
        this.state.watchdog.cooldownUntil = new Date(now + totalDelay + 330 * 60 * 1000).toISOString().replace('Z', '+05:30');
        await new Promise((r) => setTimeout(r, totalDelay));
        this.state.watchdog.cooldownUntil = null;
      }

      try {
        const result = await taskFn();
        const sentAt = Date.now();
        this.recentContentHashes.set(contentHash, sentAt);
        this.lastGlobalSendAt = sentAt;
        this.recipientLastSent.set(chatId, sentAt);
        this.sentTimestamps.push(sentAt);
        this.state.messagesOut += 1;
        this.state.watchdog.consecutiveSendErrors = 0;
        this.refreshMetrics();
        return result;
      } catch (err) {
        this.state.watchdog.consecutiveSendErrors += 1;
        if (/ban|block|429|rate|logout|unpaired/i.test(err.message) || this.state.watchdog.consecutiveSendErrors >= 3) {
          this.tripCircuit(err.message);
        }
        throw err;
      }
    };

    this.queueDepth += 1;
    this.refreshMetrics();
    const job = this.sendChain.then(run, run);
    this.sendChain = job.then(() => {}, () => {});
    return job.finally(() => {
      this.queueDepth = Math.max(0, this.queueDepth - 1);
      this.refreshMetrics();
    });
  }

  async sendText(to, text) {
    const chatId = toChatId(to);
    if (!chatId) throw new GatewayError('Invalid recipient phone/chatId', 400, 'INVALID_RECIPIENT');
    const body = String(text || '').trim();
    if (!body) throw new GatewayError('Message text is required', 400, 'EMPTY_MESSAGE');

    return this.enqueueGuardedSend(chatId, body, async () => {
      const msgId = await this.client.sendText(chatId, body);
      logActivity('OpenWA', 'success', `Sent WhatsApp text to ${chatId}`, { chatId, preview: body.slice(0, 80) });
      return { ok: true, mode: 'openwa_live', chatId, messageId: msgId };
    });
  }

  async sendFile(to, filePathOrUrl, filename, caption = '') {
    const chatId = toChatId(to);
    if (!chatId) throw new GatewayError('Invalid recipient phone/chatId', 400, 'INVALID_RECIPIENT');

    let localPath = path.resolve(String(filePathOrUrl || ''));
    if (String(filePathOrUrl).includes('/api/po-sheets/')) {
      const safe = safeFileName(filePathOrUrl.split('/api/po-sheets/').pop());
      if (safe) localPath = path.join(PO_EXPORT_DIR, safe);
    }
    const allowedRoots = [PO_EXPORT_DIR, MEDIA_DIR];
    if (!allowedRoots.some((root) => localPath === root || localPath.startsWith(root + path.sep)) || !fs.existsSync(localPath)) {
      throw new GatewayError('Attachment not found in the pharmacy export folder', 404, 'FILE_NOT_FOUND');
    }

    return this.enqueueGuardedSend(chatId, `${filename}|${caption}`, async () => {
      const res = await this.client.sendFile(
        chatId,
        localPath,
        filename || path.basename(localPath),
        caption ? { type: 'document', caption } : {}
      );
      logActivity('OpenWA', 'success', `Sent WhatsApp file (${filename || path.basename(localPath)}) to ${chatId}`, { chatId });
      return { ok: true, mode: 'openwa_live', chatId, result: res };
    });
  }
}

const openwa = new OpenWAManager();

// --- n8n Forwarding & AI Helpers ---
async function forwardToN8n(webhookPath, jsonPayload) {
  const url = `${N8N_BASE_URL}${webhookPath}`;
  const resp = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(jsonPayload),
  });
  const text = await resp.text();
  let parsed = text;
  try { parsed = JSON.parse(text); } catch { /* keep string */ }
  if (!resp.ok) {
    throw new Error(`n8n webhook ${webhookPath} HTTP ${resp.status}: ${text.slice(0, 200)}`);
  }
  return parsed;
}

const PO_PREP_SYSTEM_PROMPT = `You are an autonomous Pharmacy Inventory & Procurement Planner integrating with Samarth Pharmacy Software and Pharmarack.
Given (1) parsed inventory rows exported from Samarth Software, (2) the pharmacy's Distributor_Master directory, and (3) multi-distributor rate, CD/TD discount, and scheme quotes, generate optimal Draft Purchase Orders grouped strictly by the winning lowest-effective-cost distributor.

PROCUREMENT RULES:
1. Filter OUT any item where current_stock > min_reorder_level (keep ONLY items where current_stock <= min_reorder_level).
2. For each qualifying low-stock item, compute optimal "order_qty" using recent sales velocity:
   - Target 21 days of stock cover: target_stock = max(min_reorder_level * 2, ceil(avg_daily_sales * 21))
   - If avg_daily_sales is 0 or missing, derive it from sales_last_30d / 30.
   - order_qty = max(1, target_stock - current_stock)
3. Compare ALL in-stock distributor offers for each medicine by effective landed unit cost after Trade Discount (TD%), Cash Discount (CD%), and Schemes (e.g. 10+1 free strips => 10/(10+1) cost dilution when order_qty >= 10, or scheme_pct%). Never blindly pick the first distributor when another in-stock distributor offers a lower effective unit cost.
4. Match each winning distributor against Distributor_Master (case-insensitive trim). Populate "distributor_id", "whatsapp_number", and "email". If no match exists, set "distributor_id": "UNMAPPED" and add a warning.
5. Compute "effective_unit_cost", "estimated_line_cost" = round(order_qty * effective_unit_cost, 2), "savings_inr", and distributor "estimated_total_inr".
6. Output ONLY a single valid JSON object matching the schema below. Do NOT include markdown fences or extra prose.

REQUIRED JSON SCHEMA:
{
  "generated_at_ist": "string",
  "total_items_scanned": integer,
  "low_stock_items_count": integer,
  "skipped_above_threshold_count": integer,
  "warnings": ["string"],
  "distributors": [
    {
      "distributor_id": "string",
      "distributor_name": "string",
      "whatsapp_number": "string",
      "email": "string",
      "total_units": integer,
      "estimated_total_inr": number,
      "items": [
        {
          "item_code": "string",
          "medicine_name": "string",
          "pack_size": "string",
          "current_stock": number,
          "min_reorder_level": number,
          "avg_daily_sales": number,
          "order_qty": integer,
          "ptr_rate": number,
          "td_pct": number,
          "cd_pct": number,
          "scheme": "string",
          "effective_unit_cost": number,
          "estimated_line_cost": number,
          "savings_inr": number,
          "rationale": "string"
        }
      ]
    }
  ]
}`;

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

function parseSchemeSpec(rawScheme, explicitBuy = 0, explicitFree = 0, explicitPct = 0) {
  let buy = Math.max(0, Math.floor(Number(explicitBuy) || 0));
  let free = Math.max(0, Math.floor(Number(explicitFree) || 0));
  let pct = clampPct(explicitPct);
  const text = String(rawScheme || '').trim();
  if (text && buy === 0 && free === 0 && pct === 0) {
    // Pharmarack formats include "6+16.67%" (min qty 6 for 16.67% off), "5+1,10+2", or "16.67%".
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

/**
 * Computes net rate after TD%, CD%, and free-goods/percentage schemes.
 * Returns both per-received-unit effective cost and billing totals for orderQty.
 */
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

    // Optional profit optimization: bump orderQty slightly when a small gap unlocks a free-strip scheme.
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
  const upsert = db.prepare(`
    INSERT INTO distributor_offers (
      offer_id, distributor_id, distributor_name, item_code, medicine_name, pack_size,
      mrp, ptr_rate, td_pct, cd_pct, scheme_buy, scheme_free, scheme_pct, in_stock, available_qty, notes, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(offer_id) DO UPDATE SET
      mrp = excluded.mrp, ptr_rate = excluded.ptr_rate, td_pct = excluded.td_pct, cd_pct = excluded.cd_pct,
      scheme_buy = excluded.scheme_buy, scheme_free = excluded.scheme_free, scheme_pct = excluded.scheme_pct,
      in_stock = excluded.in_stock, available_qty = excluded.available_qty, notes = excluded.notes, updated_at = excluded.updated_at
  `);
  let imported = 0;
  for (const rawRow of rows) {
    const r = mapCanonicalRow(rawRow);
    const distName = String(r.distributor_name || fallbackDistributor || '').trim();
    const medName = String(r.medicine_name || '').trim();
    if (!distName || !medName) continue;
    const scheme = parseSchemeSpec(r.scheme || '', r.scheme_buy, r.scheme_free, r.scheme_pct);
    const keyHash = crypto.createHash('sha1').update(`${distName.toLowerCase()}|${normalizeMedKey(medName)}`).digest('hex').slice(0, 10).toUpperCase();
    const offerId = `OFF-${keyHash}`;
    const rawAvail = r.available_qty !== undefined && r.available_qty !== '' ? Number(r.available_qty) : -1;
    const availQty = Number.isFinite(rawAvail) ? Math.floor(rawAvail) : -1;
    const inStock = (r.in_stock === '0' || String(r.in_stock || '').toLowerCase() === 'false' || String(r.in_stock || '').toLowerCase() === 'no' || availQty === 0) ? 0 : 1;
    upsert.run(
      offerId,
      distMap.get(distName.toLowerCase()) || '',
      distName,
      String(r.item_code || '').trim(),
      medName,
      String(r.pack_size || '').trim(),
      round2(r.mrp || 0),
      round2(r.ptr_rate || 0),
      clampPct(r.td_pct),
      clampPct(r.cd_pct),
      scheme.scheme_buy,
      scheme.scheme_free,
      round2(scheme.scheme_pct),
      inStock,
      availQty,
      String(r.notes || '').trim(),
      nowIstIso()
    );
    imported += 1;
  }
  return { imported };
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
    round2(scheme.scheme_pct),
    inStock,
    availQty,
    isMapped,
    String(b.pharmarack_store_id || b.StoreId || '').trim(),
    String(b.pharmarack_product_code || b.ProductCode || '').trim(),
    round2(b.gst_pct ?? b.StoreProductGST ?? 0),
    round2(b.hidden_ptr ?? b.HiddenPTR ?? 0),
    Math.floor(Number(b.priority_id ?? b._priority ?? 0) || 0),
    round2(b.net_rate ?? b.NetRate ?? 0),
    String(b.notes || '').trim(),
    nowIstIso()
  );
  return offerId;
}

async function dispatchDraftToDistributors(draftId, { distributorName = '', triggeredBy = 'Admin Panel', autoMode = false } = {}) {
  const row = db.prepare('SELECT * FROM po_drafts WHERE draft_id = ?').get(draftId);
  if (!row) throw new GatewayError('Draft PO not found', 404, 'DRAFT_NOT_FOUND');
  const plan = JSON.parse(row.plan_json || '{}');
  const onlyDist = String(distributorName || '').trim().toLowerCase();
  const candidates = (plan.distributors || []).filter((d) => !onlyDist || d.distributor_name.toLowerCase() === onlyDist);
  if (candidates.length === 0) {
    if (autoMode) return { ok: false, dispatched: [], skipped: [], reason: 'No distributor groups in draft' };
    throw new GatewayError('No matching distributor group in draft', 400, 'NO_MATCHING_DISTRIBUTOR');
  }

  const profile = getProfile(true) || {};
  const onlyMapped = profile.only_mapped_distributors !== false;
  const eligible = [];
  const skipped = [];
  for (const dist of candidates) {
    if (dist.distributor_name === 'Unassigned Distributor' || (onlyMapped && dist.distributor_id === 'UNMAPPED')) {
      skipped.push({ distributor_name: dist.distributor_name, reason: 'Non-mapped or unassigned distributor blocked' });
      continue;
    }
    if (!dist.whatsapp_number) {
      if (onlyDist && !autoMode) {
        throw new GatewayError(`Distributor ${dist.distributor_name} has no WhatsApp number in Distributor Master`, 400, 'NO_WHATSAPP');
      }
      skipped.push({ distributor_name: dist.distributor_name, reason: 'Missing WhatsApp number in Distributor Master' });
      continue;
    }
    eligible.push(dist);
  }

  if (eligible.length === 0) {
    if (autoMode) {
      return { ok: false, dispatched: [], skipped, reason: skipped[0]?.reason || 'No eligible distributor with WhatsApp' };
    }
    throw new GatewayError(skipped[0]?.reason || 'No distributor has a WhatsApp number configured', 400, 'NO_WHATSAPP');
  }

  if (!openwa.isLive()) {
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

async function maybeAutoDispatchDraft(draft, plan, triggerSource = 'Auto-Procurement') {
  const profile = getProfile(true) || {};
  if (!profile.auto_dispatch_po) {
    return { triggered: false, reason: 'AUTO_DISPATCH_DISABLED', dispatched: [], skipped: [] };
  }
  if (!plan || !Array.isArray(plan.distributors) || plan.distributors.length === 0) {
    return { triggered: false, reason: 'NO_LOW_STOCK_ITEMS', dispatched: [], skipped: [] };
  }
  try {
    const res = await dispatchDraftToDistributors(draft.draft_id, { triggeredBy: triggerSource, autoMode: true });
    return { triggered: true, ...res };
  } catch (err) {
    logActivity('DraftPO-Auto', 'warn', `Auto-dispatch failed for ${draft.draft_id}: ${err.message}`);
    return { triggered: true, ok: false, dispatched: [], skipped: [], reason: err.message };
  }
}

async function scanSamarthExportFolder({ force = false } = {}) {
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
  const autoDispatch = await maybeAutoDispatchDraft(draft, plan, `Auto-Watch: ${latest.name}`);
  return { scanned: true, processed: true, file: latest.name, draft, plan, auto_dispatch: autoDispatch };
}

function stripJsonFences(text) {
  const cleaned = String(text || '')
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/```json\s*/gi, '')
    .replace(/```/g, '')
    .trim();
  const firstBrace = cleaned.indexOf('{');
  const lastBrace = cleaned.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    return cleaned.slice(firstBrace, lastBrace + 1);
  }
  return cleaned;
}

async function callGroq({ systemPrompt, userText, imageBase64, imageMime, apiKey, model, jsonMode = true, maxTokens = 1400, temperature = 0.0 }) {
  const useVision = Boolean(imageBase64 && imageMime);
  const chosenModel = model || (useVision ? 'qwen/qwen3.8-27b' : 'openai/gpt-oss-120b');
  const userContent = useVision
    ? [
        { type: 'text', text: userText },
        { type: 'image_url', image_url: { url: `data:${imageMime};base64,${imageBase64}` } },
      ]
    : userText;

  const messages = systemPrompt
    ? [{ role: 'system', content: systemPrompt }, { role: 'user', content: userContent }]
    : [{ role: 'user', content: userContent }];

  const payload = {
    model: chosenModel,
    temperature,
    max_tokens: maxTokens,
    messages,
  };
  if (jsonMode) payload.response_format = { type: 'json_object' };

  for (let attempt = 0; attempt < 2; attempt++) {
    const resp = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify(payload),
    });
    const data = await resp.json();
    if (resp.ok) {
      const raw = data.choices?.[0]?.message?.content || (jsonMode ? '{}' : '');
      if (!jsonMode) return { text: raw, modelUsed: `groq:${chosenModel}` };
      return { parsed: JSON.parse(stripJsonFences(raw)), modelUsed: `groq:${chosenModel}` };
    }
    const errMsg = data.error?.message || `Groq HTTP ${resp.status}`;
    if (resp.status === 429 && attempt === 0) {
      const m = errMsg.match(/in\s+([\d.]+)s/i);
      const waitMs = Math.min(15000, Math.max(2000, m ? Math.ceil(Number(m[1]) * 1000) + 500 : 6000));
      logActivity('Groq', 'warn', `Groq 429 rate limit on ${chosenModel}, retrying in ${Math.round(waitMs / 1000)}s`);
      await new Promise((r) => setTimeout(r, waitMs));
      continue;
    }
    throw new Error(errMsg);
  }
}

async function runStructuredAi({ profile, systemPrompt, userText, imageBase64 = '', imageMime = '', logTag }) {
  const provider = profile.ai_provider || 'groq';
  try {
    if (provider === 'groq' && profile.groq_api_key) {
      const targetModel = imageBase64 ? (profile.groq_vision_model || 'qwen/qwen3.8-27b') : (profile.groq_model || 'openai/gpt-oss-120b');
      return await callGroq({ systemPrompt, userText, imageBase64, imageMime, apiKey: profile.groq_api_key, model: targetModel });
    }
    if (provider === 'openai' && profile.openai_api_key) {
      return { parsed: await callOpenAI({ systemPrompt, userText, imageBase64, imageMime, apiKey: profile.openai_api_key }), modelUsed: 'gpt-4o' };
    }
    if (provider === 'gemini' && profile.gemini_api_key) {
      return { parsed: await callGemini({ systemPrompt, userText, imageBase64, imageMime, apiKey: profile.gemini_api_key }), modelUsed: 'gemini-2.5-flash' };
    }
    if (profile.groq_api_key) {
      const targetModel = imageBase64 ? (profile.groq_vision_model || 'qwen/qwen3.8-27b') : (profile.groq_model || 'openai/gpt-oss-120b');
      return await callGroq({ systemPrompt, userText, imageBase64, imageMime, apiKey: profile.groq_api_key, model: targetModel });
    }
    if (profile.gemini_api_key) {
      return { parsed: await callGemini({ systemPrompt, userText, imageBase64, imageMime, apiKey: profile.gemini_api_key }), modelUsed: 'gemini-2.5-flash' };
    }
    if (profile.openai_api_key) {
      return { parsed: await callOpenAI({ systemPrompt, userText, imageBase64, imageMime, apiKey: profile.openai_api_key }), modelUsed: 'gpt-4o' };
    }
    throw new GatewayError(
      'No AI provider API key is configured. Add a Groq (or Gemini/OpenAI) key in Admin Panel > Settings > AI.',
      503,
      'AI_NOT_CONFIGURED'
    );
  } catch (err) {
    if (err instanceof GatewayError) throw err;
    logActivity(logTag, 'error', `LLM request failed: ${err.message}`);
    throw new GatewayError(`AI request failed: ${err.message}`, 502, 'AI_FAILED');
  }
}

async function callGemini({ systemPrompt, userText, imageBase64, imageMime, apiKey }) {
  const parts = [{ text: userText }];
  if (imageBase64 && imageMime) {
    parts.push({ inline_data: { mime_type: imageMime, data: imageBase64 } });
  }
  const resp = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(apiKey)}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        system_instruction: { parts: [{ text: systemPrompt }] },
        contents: [{ role: 'user', parts }],
        generationConfig: { temperature: 0.1, responseMimeType: 'application/json' },
      }),
    }
  );
  const data = await resp.json();
  if (!resp.ok) throw new Error(data.error?.message || `Gemini HTTP ${resp.status}`);
  const raw = data.candidates?.[0]?.content?.parts?.[0]?.text || '{}';
  return JSON.parse(stripJsonFences(raw));
}

async function callOpenAI({ systemPrompt, userText, imageBase64, imageMime, apiKey }) {
  const userContent = [{ type: 'text', text: userText }];
  if (imageBase64 && imageMime) {
    userContent.push({ type: 'image_url', image_url: { url: `data:${imageMime};base64,${imageBase64}` } });
  }
  const resp = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({
      model: 'gpt-4o',
      temperature: 0.1,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userContent },
      ],
    }),
  });
  const data = await resp.json();
  if (!resp.ok) throw new Error(data.error?.message || `OpenAI HTTP ${resp.status}`);
  const raw = data.choices?.[0]?.message?.content || '{}';
  return JSON.parse(stripJsonFences(raw));
}

// --- HTTP Request / Response Helpers ---
function allowedCorsOrigin(req) {
  const origin = String(req.headers.origin || '');
  if (origin === `http://localhost:${PORT}` || origin === `http://127.0.0.1:${PORT}`) {
    return origin;
  }
  if (origin.startsWith('chrome-extension://') && req.headers['x-samarth-secret'] === GATEWAY_SECRET) {
    return origin;
  }
  return `http://localhost:${PORT}`;
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data, null, 2);
  const corsOrigin = res.__req ? allowedCorsOrigin(res.__req) : `http://localhost:${PORT}`;
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': corsOrigin,
    'Vary': 'Origin',
    'Access-Control-Allow-Headers': 'Content-Type, x-samarth-secret',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
  });
  res.end(body);
}

function readRawBody(req, maxBytes = 15 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('Payload too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readJsonBody(req) {
  const buf = await readRawBody(req);
  const str = buf.toString('utf8').trim();
  return str ? JSON.parse(str) : {};
}

function isLocalLoopbackOrVm(req) {
  const ip = String(req.socket?.remoteAddress || '');
  return (
    ip === '127.0.0.1' ||
    ip === '::1' ||
    ip === '::ffff:127.0.0.1' ||
    ip.startsWith('192.168.5.') ||
    ip.startsWith('::ffff:192.168.5.')
  );
}

function requireGatewayAuth(req) {
  const header = req.headers['x-samarth-secret'];
  if (header === GATEWAY_SECRET) return true;
  if (!isLocalLoopbackOrVm(req)) return false;
  const origin = String(req.headers.origin || '');
  if (!origin) return true;
  return origin === `http://localhost:${PORT}` || origin === `http://127.0.0.1:${PORT}`;
}

function execCmd(bin, args) {
  return new Promise((resolve) => {
    execFile(bin, args, { timeout: 15000 }, (err, stdout, stderr) => {
      resolve({ ok: !err, stdout: String(stdout || '').trim(), stderr: String(stderr || '').trim() });
    });
  });
}

// --- HTTP Router ---
async function handleRequest(req, res) {
  res.__req = req;
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'geolocation=(), camera=(), microphone=()');
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': allowedCorsOrigin(req),
      'Vary': 'Origin',
      'Access-Control-Allow-Headers': 'Content-Type, x-samarth-secret',
      'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
    });
    return res.end();
  }
  const parsedUrl = new URL(req.url, `http://localhost:${PORT}`);
  const pathname = parsedUrl.pathname;

  if (pathname.startsWith('/api/') && !pathname.startsWith('/api/media/') && !pathname.startsWith('/api/po-sheets/') && !requireGatewayAuth(req)) {
    return sendJson(res, 401, { error: 'Unauthorized request' });
  }

  try {
    // 1. Admin Panel UI & SPA Client Routes
    const spaRoutes = new Set(['/', '/index.html', '/overview', '/po-automation', '/whatsapp', '/distributors', '/settings', '/logs']);
    if (req.method === 'GET' && spaRoutes.has(pathname)) {
      const htmlPath = path.join(ROOT_DIR, 'index.html');
      if (!fs.existsSync(htmlPath)) return sendJson(res, 404, { error: 'index.html not found' });
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        // The panel must never run a stale build after an update.
        'Cache-Control': 'no-store',
      });
      return fs.createReadStream(htmlPath).pipe(res);
    }

    // 2. Media & PO CSV File Serving
    if (req.method === 'GET' && pathname.startsWith('/api/media/')) {
      const safe = safeFileName(pathname.slice('/api/media/'.length));
      if (!safe) return sendJson(res, 400, { error: 'Invalid media ID' });
      const filePath = path.join(MEDIA_DIR, safe);
      if (!fs.existsSync(filePath)) return sendJson(res, 404, { error: 'Media not found' });
      const ext = path.extname(safe).toLowerCase();
      const mime = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : ext === '.pdf' ? 'application/pdf' : 'image/jpeg';
      res.writeHead(200, { 'Content-Type': mime });
      return fs.createReadStream(filePath).pipe(res);
    }

    if (req.method === 'GET' && pathname.startsWith('/api/po-sheets/')) {
      const safe = safeFileName(pathname.slice('/api/po-sheets/'.length));
      if (!safe) return sendJson(res, 400, { error: 'Invalid sheet filename' });
      const filePath = path.join(PO_EXPORT_DIR, safe);
      if (!fs.existsSync(filePath)) return sendJson(res, 404, { error: 'PO sheet not found' });
      res.writeHead(200, {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="${safe}"`,
      });
      return fs.createReadStream(filePath).pipe(res);
    }

    // 3. Health & Config
    if (req.method === 'GET' && pathname === '/api/health') {
      let n8nOnline = false;
      let n8nWorkflows = [];
      try {
        const hz = await fetch(`${N8N_BASE_URL}/healthz`, { signal: AbortSignal.timeout(2000) });
        n8nOnline = hz.ok;
      } catch { n8nOnline = false; }

      const listRes = await execCmd('docker', ['exec', 'samarth_pharmacy_n8n', 'n8n', 'list:workflow']);
      if (listRes.ok && listRes.stdout) {
        n8nWorkflows = listRes.stdout.split(/\r?\n/).filter((l) => l.includes('|')).map((line) => {
          const [id, name] = line.split('|');
          return { id: id?.trim(), name: name?.trim() };
        });
      }

      const draftAgg = db.prepare(`
        SELECT
          COALESCE(SUM(total_savings_inr), 0) AS total_savings_inr,
          COALESCE(SUM(net_total_inr), 0) AS total_net_inr
        FROM po_drafts
      `).get();
      const draftRowsForProfit = db.prepare('SELECT plan_json FROM po_drafts ORDER BY created_at DESC LIMIT 30').all();
      let totalProfitInr = 0;
      for (const r of draftRowsForProfit) {
        try {
          const p = JSON.parse(r.plan_json || '{}');
          totalProfitInr = round2(totalProfitInr + Number(p.expected_profit_inr || 0));
        } catch { /* ignore */ }
      }

      const counts = {
        distributors: db.prepare('SELECT COUNT(*) AS c FROM distributor_master WHERE active = 1').get().c,
        offers: db.prepare('SELECT COUNT(*) AS c FROM distributor_offers').get().c,
        draft_pos: db.prepare("SELECT COUNT(*) AS c FROM po_drafts WHERE status IN ('Draft', 'Saved')").get().c,
        pending_approvals: db.prepare("SELECT COUNT(*) AS c FROM pending_approvals WHERE status = 'Pending'").get().c,
        sent_pos: db.prepare("SELECT COUNT(*) AS c FROM distributor_orders_log WHERE status = 'Sent'").get().c,
        total_savings_inr: round2(draftAgg?.total_savings_inr || 0),
        total_profit_inr: totalProfitInr,
      };

      return sendJson(res, 200, {
        ok: true,
        ist_now: nowIstIso(),
        ist_today: istDateOffset(0),
        has_inventory_export: fs.existsSync(LATEST_EXPORT_PATH),
        n8n: { online: n8nOnline, url: N8N_BASE_URL, workflows: n8nWorkflows },
        openwa: openwa.getPublicState(),
        counts,
      });
    }

    if (req.method === 'GET' && pathname === '/api/config') {
      return sendJson(res, 200, { ok: true, profile: getProfile(false) });
    }

    if (req.method === 'GET' && pathname === '/api/config/extension-secret') {
      if (!isLocalLoopbackOrVm(req)) return sendJson(res, 401, { error: 'Local access only' });
      return sendJson(res, 200, { ok: true, gateway_secret: GATEWAY_SECRET, gateway_url: `http://localhost:${PORT}` });
    }

    if (req.method === 'PUT' && pathname === '/api/config') {
      const body = await readJsonBody(req);
      const current = getProfile(true);
      const nextGroq = body.groq_api_key && !String(body.groq_api_key).startsWith('••••') ? String(body.groq_api_key).trim() : current.groq_api_key;
      const nextGemini = body.gemini_api_key && !String(body.gemini_api_key).startsWith('••••') ? String(body.gemini_api_key).trim() : current.gemini_api_key;
      const nextOpenai = body.openai_api_key && !String(body.openai_api_key).startsWith('••••') ? String(body.openai_api_key).trim() : current.openai_api_key;
      const allowedProviders = new Set(['groq', 'gemini', 'openai']);
      const nextProvider = allowedProviders.has(body.ai_provider) ? body.ai_provider : current.ai_provider;

      db.prepare(`
        UPDATE business_profile SET
          store_name = ?, owner_name = ?, owner_whatsapp = ?, drug_license_no = ?, gstin = ?, address = ?,
          samarth_version = ?, samarth_export_dir = ?,
          ai_provider = ?, groq_api_key = ?, groq_model = ?, groq_vision_model = ?,
          gemini_api_key = ?, openai_api_key = ?, n8n_base_url = ?,
          workflow2_enabled = ?, auto_dispatch_po = ?, auto_unlock_schemes = ?,
          only_mapped_distributors = ?, pharmarack_login_phone = ?,
          wa_watchdog_enabled = ?, wa_cooldown_ms = ?, wa_per_recipient_cooldown_sec = ?,
          wa_hourly_limit = ?, wa_daily_limit = ?, wa_inbound_spam_limit = ?,
          updated_at = ?
        WHERE id = 1
      `).run(
        String(body.store_name ?? current.store_name),
        String(body.owner_name ?? current.owner_name),
        normalizePhone(body.owner_whatsapp ?? current.owner_whatsapp),
        String(body.drug_license_no ?? current.drug_license_no),
        String(body.gstin ?? current.gstin),
        String(body.address ?? current.address),
        String(body.samarth_version ?? current.samarth_version),
        String(body.samarth_export_dir ?? current.samarth_export_dir),
        nextProvider,
        nextGroq,
        String(body.groq_model || current.groq_model || 'openai/gpt-oss-120b'),
        String(body.groq_vision_model || current.groq_vision_model || 'qwen/qwen3.8-27b'),
        nextGemini,
        nextOpenai,
        String(body.n8n_base_url ?? current.n8n_base_url),
        body.workflow2_enabled === false ? 0 : 1,
        body.auto_dispatch_po === false ? 0 : 1,
        body.auto_unlock_schemes === true ? 1 : 0,
        body.only_mapped_distributors === false ? 0 : 1,
        normalizePhone(body.pharmarack_login_phone ?? current.pharmarack_login_phone),
        body.wa_watchdog_enabled === false ? 0 : 1,
        Math.max(500, Number(body.wa_cooldown_ms ?? current.wa_cooldown_ms ?? 4000)),
        Math.max(1, Number(body.wa_per_recipient_cooldown_sec ?? current.wa_per_recipient_cooldown_sec ?? 15)),
        Math.max(5, Number(body.wa_hourly_limit ?? current.wa_hourly_limit ?? 40)),
        Math.max(10, Number(body.wa_daily_limit ?? current.wa_daily_limit ?? 250)),
        Math.max(2, Number(body.wa_inbound_spam_limit ?? current.wa_inbound_spam_limit ?? 6)),
        nowIstIso()
      );
      logActivity('Admin', 'info', 'Business profile & automation settings updated');
      return sendJson(res, 200, { ok: true, profile: getProfile(false) });
    }

    // 4. OpenWA Session, Watchdog & Messaging Endpoints
    if (req.method === 'GET' && pathname === '/api/wa/status') {
      return sendJson(res, 200, { ok: true, ...openwa.getPublicState() });
    }

    if (req.method === 'GET' && pathname === '/api/wa/watchdog') {
      return sendJson(res, 200, { ok: true, watchdog: openwa.refreshMetrics(), safety: openwa.getSafetyConfig() });
    }

    if (req.method === 'POST' && pathname === '/api/wa/watchdog/reset') {
      return sendJson(res, 200, { ok: true, watchdog: openwa.resetCircuit() });
    }

    if (req.method === 'POST' && pathname === '/api/wa/start') {
      openwa.start().catch(() => { /* tracked in openwa.state */ });
      return sendJson(res, 202, { ok: true, message: 'OpenWA session startup initiated', ...openwa.getPublicState() });
    }

    if (req.method === 'POST' && pathname === '/api/wa/reset-qr') {
      const state = await openwa.resetSessionForFreshQr();
      return sendJson(res, 202, { ok: true, message: 'Generating fresh WhatsApp QR code', ...state });
    }

    if (req.method === 'POST' && pathname === '/api/wa/stop') {
      const state = await openwa.stop();
      return sendJson(res, 200, { ok: true, ...state });
    }

    if (req.method === 'POST' && pathname === '/api/wa/send') {
      if (!requireGatewayAuth(req)) return sendJson(res, 401, { error: 'Unauthorized gateway request' });
      const body = await readJsonBody(req);
      const result = await openwa.sendText(body.to, body.text || '');
      return sendJson(res, 200, result);
    }

    if (req.method === 'POST' && pathname === '/api/wa/send-file') {
      if (!requireGatewayAuth(req)) return sendJson(res, 401, { error: 'Unauthorized gateway request' });
      const body = await readJsonBody(req);
      const result = await openwa.sendFile(body.to, body.fileUrl || body.filePath, body.filename, body.caption || '');
      return sendJson(res, 200, result);
    }

    // 5. Lowest-Cost Distributor PO Prep Proxy (called by n8n Workflow 2)
    if (req.method === 'POST' && pathname === '/api/ai/prepare-po') {
      if (!requireGatewayAuth(req)) return sendJson(res, 401, { error: 'Unauthorized gateway request' });
      const body = await readJsonBody(req);
      const profile = getProfile(true);
      const inventoryRows = Array.isArray(body.inventory) ? body.inventory : [];
      if (inventoryRows.length === 0) {
        return sendJson(res, 400, { error: 'No inventory rows were supplied for purchase-order planning' });
      }
      const distributors = Array.isArray(body.distributors) ? body.distributors : db.prepare('SELECT * FROM distributor_master WHERE active = 1').all();
      const inactiveDistributors = db.prepare('SELECT distributor_name FROM distributor_master WHERE active = 0').all();
      const offers = Array.isArray(body.offers) ? body.offers : db.prepare('SELECT * FROM distributor_offers').all();
      // Always compute exact lowest-effective-cost plan deterministically so math/splits never hallucinate.
      const plan = buildOptimizedPoPlan(inventoryRows, distributors, offers, {
        autoUnlockSchemes: Boolean(profile?.auto_unlock_schemes),
        onlyMappedDistributors: profile?.only_mapped_distributors !== false,
        inactiveDistributors,
      });
      return sendJson(res, 200, { ok: true, model_used: 'lowest-cost-cd-td-scheme', plan });
    }

    // 7. Distributor Master Endpoints
    if (req.method === 'GET' && pathname === '/api/distributors') {
      const rows = db.prepare('SELECT * FROM distributor_master ORDER BY priority ASC, distributor_name ASC').all();
      return sendJson(res, 200, { ok: true, distributors: rows });
    }

    if (req.method === 'POST' && pathname === '/api/distributors') {
      const b = await readJsonBody(req);
      const id = b.distributor_id || `DIST-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
      db.prepare(`
        INSERT INTO distributor_master (distributor_id, distributor_name, whatsapp_number, email, gstin, payment_terms, lead_time_days, priority, default_cd_pct, active)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
        ON CONFLICT(distributor_id) DO UPDATE SET
          distributor_name = excluded.distributor_name,
          whatsapp_number = excluded.whatsapp_number,
          email = excluded.email,
          gstin = excluded.gstin,
          payment_terms = excluded.payment_terms,
          lead_time_days = excluded.lead_time_days,
          priority = excluded.priority,
          default_cd_pct = excluded.default_cd_pct,
          active = excluded.active
      `).run(
        id,
        String(b.distributor_name || '').trim(),
        normalizePhone(b.whatsapp_number),
        String(b.email || '').trim(),
        String(b.gstin || '').trim(),
        String(b.payment_terms || 'Net 30 Days'),
        Number(b.lead_time_days || 1),
        Number(b.priority || 999),
        Math.max(0, Number(b.default_cd_pct || 0))
      );
      logActivity('Distributor_Master', 'info', `Saved distributor ${b.distributor_name}`);
      return sendJson(res, 201, { ok: true, distributor: db.prepare('SELECT * FROM distributor_master WHERE distributor_id = ?').get(id) });
    }

    if (req.method === 'DELETE' && pathname.startsWith('/api/distributors/')) {
      const id = decodeURIComponent(pathname.slice('/api/distributors/'.length));
      db.prepare('DELETE FROM distributor_master WHERE distributor_id = ?').run(id);
      return sendJson(res, 200, { ok: true });
    }

    // 7b. Distributor Offers (Rates, CD%, TD% & Schemes for Pharmarack/Best-Deal Comparison)
    if (req.method === 'GET' && pathname === '/api/offers') {
      const distFilter = String(parsedUrl.searchParams.get('distributor') || '').trim().toLowerCase();
      const q = String(parsedUrl.searchParams.get('q') || '').trim().toLowerCase();
      let rows = db.prepare('SELECT * FROM distributor_offers ORDER BY medicine_name ASC, ptr_rate ASC').all();
      if (distFilter) rows = rows.filter((r) => r.distributor_name.toLowerCase() === distFilter);
      if (q) rows = rows.filter((r) => `${r.medicine_name} ${r.item_code} ${r.distributor_name}`.toLowerCase().includes(q));
      const enriched = rows.map((r) => ({ ...r, ...computeOfferEffectiveCost(r, Math.max(1, r.scheme_buy || 10)) }));
      return sendJson(res, 200, { ok: true, offers: enriched });
    }

    if (req.method === 'POST' && pathname === '/api/offers') {
      const b = await readJsonBody(req);
      const offerId = upsertOfferRecord(b);
      logActivity('Distributor_Offers', 'info', `Saved quote for ${b.medicine_name} from ${b.distributor_name}`);
      return sendJson(res, 201, { ok: true, offer: db.prepare('SELECT * FROM distributor_offers WHERE offer_id = ?').get(offerId) });
    }

    if (req.method === 'POST' && pathname === '/api/pharmarack/sync-stores') {
      const b = await readJsonBody(req);
      const stores = Array.isArray(b.stores) ? b.stores : [];
      if (stores.length === 0) {
        return sendJson(res, 400, { error: 'stores array is required' });
      }
      const upsertDist = db.prepare(`
        INSERT INTO distributor_master (
          distributor_id, distributor_name, whatsapp_number, email, gstin, payment_terms,
          lead_time_days, active, pharmarack_store_id, party_code, priority
        ) VALUES (?, ?, ?, '', '', 'Pharmarack Mapped', 1, 1, ?, ?, ?)
        ON CONFLICT(distributor_id) DO UPDATE SET
          distributor_name = excluded.distributor_name,
          whatsapp_number = CASE WHEN excluded.whatsapp_number != '' THEN excluded.whatsapp_number ELSE distributor_master.whatsapp_number END,
          active = 1,
          pharmarack_store_id = excluded.pharmarack_store_id,
          party_code = excluded.party_code,
          priority = excluded.priority
      `);
      const mappedMap = new Map();
      let skippedNonMapped = 0;
      for (const s of stores) {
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
      for (const item of mappedMap.values()) {
        const mergedPartyCode = item.partyCodes.join(' / ');
        // Merge by exact name if an existing manual row has the same distributor_name
        const existingByName = db.prepare('SELECT distributor_id, whatsapp_number FROM distributor_master WHERE LOWER(distributor_name) = LOWER(?)').get(item.name);
        if (existingByName && existingByName.distributor_id !== item.distId) {
          db.prepare("UPDATE distributor_master SET pharmarack_store_id = ?, party_code = ?, priority = ?, whatsapp_number = CASE WHEN ? != '' THEN ? ELSE whatsapp_number END, active = 1 WHERE distributor_id = ?")
            .run(item.storeId, mergedPartyCode, item.priority, item.phone, item.phone, existingByName.distributor_id);
        } else {
          upsertDist.run(
            item.distId,
            item.name,
            item.phone,
            item.storeId,
            mergedPartyCode,
            item.priority
          );
        }
      }
      // Deactivate any previously synced Pharmarack store that is no longer mapped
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
      const rp = b.retailer_profile && typeof b.retailer_profile === 'object' ? b.retailer_profile : null;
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
          normalizePhone(rp.owner_whatsapp || cur.owner_whatsapp || ''),
          normalizePhone(rp.pharmarack_login_phone || cur.pharmarack_login_phone || ''),
          String(rp.drug_license_no || cur.drug_license_no || '').trim(),
          String(rp.gstin || cur.gstin || '').trim(),
          String(rp.address || cur.address || '').trim(),
          nowIstIso()
        );
        profileSynced = true;
      }
      logActivity('Pharmarack_Sync', 'success', `Synced ${profileSynced ? 'store profile + ' : ''}${mappedIds.length} mapped Pharmarack distributor(s) (blocked ${skippedNonMapped} non-mapped)`);
      return sendJson(res, 200, { ok: true, profile_synced: profileSynced, mapped_synced: mappedIds.length, skipped_non_mapped: skippedNonMapped });
    }

    if (req.method === 'POST' && pathname === '/api/pharmarack/sync-offers') {
      const b = await readJsonBody(req);
      const offers = Array.isArray(b.offers) ? b.offers : [];
      if (offers.length === 0) {
        return sendJson(res, 400, { error: 'offers array is required' });
      }
      const distRows = db.prepare('SELECT distributor_id, distributor_name FROM distributor_master WHERE active = 1').all();
      const distMap = new Map(distRows.map((d) => [d.distributor_name.toLowerCase(), d.distributor_id]));
      let mappedCount = 0;
      let nonMappedCount = 0;
      for (const off of offers) {
        const isMapped = Number(off.is_mapped ?? off.IsMapped ?? 0) !== 0;
        if (isMapped) mappedCount += 1;
        else nonMappedCount += 1;
        upsertOfferRecord({
          ...off,
          is_mapped: isMapped ? 1 : 0,
          notes: off.notes || (isMapped ? 'Pharmarack Live (Mapped)' : 'Pharmarack Live (Non-Mapped)'),
        }, distMap);
      }
      let regeneratedDraft = null;
      if (b.regenerate_draft && fs.existsSync(LATEST_EXPORT_PATH)) {
        const parsed = await parseSpreadsheetInput({ csv_text: fs.readFileSync(LATEST_EXPORT_PATH, 'utf8'), filename: 'latest_samarth_export.csv' });
        const resDraft = validateAndGenerateDraftFromParsed(parsed, 'Pharmarack Live Sync');
        regeneratedDraft = { draft: resDraft.draft, plan: resDraft.plan };
      }
      logActivity('Pharmarack_Sync', 'success', `Synced ${mappedCount} mapped + ${nonMappedCount} non-mapped quote(s) from Pharmarack`);
      return sendJson(res, 200, {
        ok: true,
        synced_mapped: mappedCount,
        synced_non_mapped: nonMappedCount,
        draft: regeneratedDraft ? regeneratedDraft.draft : null,
        plan: regeneratedDraft ? regeneratedDraft.plan : null,
      });
    }

    if (req.method === 'POST' && (pathname === '/api/offers/import-csv' || pathname === '/api/offers/import-file')) {
      const b = await readJsonBody(req);
      const parsed = await parseSpreadsheetInput({
        csv_text: b.csv_text || '',
        file_base64: b.file_base64 || '',
        filename: b.filename || 'offers.csv',
      });
      const { imported } = importOffersFromParsed(parsed, b.distributor_name || '');
      logActivity('Distributor_Offers', 'success', `Imported ${imported} distributor rate/scheme quote(s)`);
      return sendJson(res, 200, { ok: true, imported });
    }

    if (req.method === 'DELETE' && pathname.startsWith('/api/offers/')) {
      const id = decodeURIComponent(pathname.slice('/api/offers/'.length));
      db.prepare('DELETE FROM distributor_offers WHERE offer_id = ?').run(id);
      return sendJson(res, 200, { ok: true });
    }

    // 7c. Draft Purchase Orders, Pharmarack Export, Folder Scan & Client Demo
    if (req.method === 'GET' && pathname === '/api/po-drafts') {
      const drafts = db.prepare('SELECT * FROM po_drafts ORDER BY created_at DESC LIMIT 30').all();
      return sendJson(res, 200, { ok: true, drafts });
    }

    if (req.method === 'POST' && pathname === '/api/po-drafts/generate') {
      const b = await readJsonBody(req);
      const filename = safeFileName(b.filename || '') || 'samarth_export.csv';
      let parsed;
      if (!String(b.csv_text || '').trim() && !b.file_base64) {
        if (!fs.existsSync(LATEST_EXPORT_PATH)) {
          return sendJson(res, 400, { error: 'Upload a Samarth CSV/XLSX export first or provide csv_text' });
        }
        parsed = await parseSpreadsheetInput({ csv_text: fs.readFileSync(LATEST_EXPORT_PATH, 'utf8'), filename });
      } else {
        parsed = await parseSpreadsheetInput({ csv_text: b.csv_text || '', file_base64: b.file_base64 || '', filename });
      }
      const { draft, plan } = validateAndGenerateDraftFromParsed(parsed, `Admin Panel: ${filename}`);
      logActivity('DraftPO', 'success', `Generated Draft ${draft.draft_id} (${plan.low_stock_items_count} low-stock items, saved Rs.${plan.total_savings_inr})`);
      return sendJson(res, 201, { ok: true, draft, plan });
    }

    if (req.method === 'GET' && pathname.startsWith('/api/po-drafts/') && pathname.endsWith('/export-xlsx')) {
      const draftId = decodeURIComponent(pathname.slice('/api/po-drafts/'.length, -'/export-xlsx'.length));
      const row = db.prepare('SELECT * FROM po_drafts WHERE draft_id = ?').get(draftId);
      if (!row) return sendJson(res, 404, { error: 'Draft PO not found' });
      const plan = JSON.parse(row.plan_json || '{}');
      const xlsxBuf = await buildDraftXlsxBuffer(plan, draftId);
      const outName = `${draftId}_pharmarack.xlsx`;
      fs.writeFileSync(path.join(PO_EXPORT_DIR, outName), Buffer.from(xlsxBuf));
      if (row.status === 'Draft' || row.status === 'Saved') {
        db.prepare("UPDATE po_drafts SET status = 'Exported_Pharmarack', updated_at = ? WHERE draft_id = ?").run(nowIstIso(), draftId);
      }
      res.writeHead(200, {
        'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'Content-Disposition': `attachment; filename="${outName}"`,
      });
      return res.end(Buffer.from(xlsxBuf));
    }

    if (req.method === 'GET' && pathname.startsWith('/api/po-drafts/') && pathname.endsWith('/pharmarack-csv')) {
      const draftId = decodeURIComponent(pathname.slice('/api/po-drafts/'.length, -'/pharmarack-csv'.length));
      const row = db.prepare('SELECT * FROM po_drafts WHERE draft_id = ?').get(draftId);
      if (!row) return sendJson(res, 404, { error: 'Draft PO not found' });
      const distFilter = String(parsedUrl.searchParams.get('distributor') || '').trim();
      const plan = JSON.parse(row.plan_json || '{}');
      const csvOut = buildPharmarackCsv(plan, distFilter);
      const safeDist = distFilter ? `_${distFilter.replace(/[^a-zA-Z0-9_-]/g, '_')}` : '';
      const outName = `${draftId}${safeDist}_pharmarack.csv`;
      fs.writeFileSync(path.join(PO_EXPORT_DIR, outName), csvOut, 'utf8');
      if (row.status === 'Draft' || row.status === 'Saved') {
        db.prepare("UPDATE po_drafts SET status = 'Exported_Pharmarack', updated_at = ? WHERE draft_id = ?").run(nowIstIso(), draftId);
      }
      res.writeHead(200, {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="${outName}"`,
      });
      return res.end(csvOut);
    }

    if (req.method === 'POST' && pathname.startsWith('/api/po-drafts/') && pathname.endsWith('/dispatch-whatsapp')) {
      const draftId = decodeURIComponent(pathname.slice('/api/po-drafts/'.length, -'/dispatch-whatsapp'.length));
      const b = await readJsonBody(req);
      const result = await dispatchDraftToDistributors(draftId, {
        distributorName: b.distributor_name || '',
        triggeredBy: b.distributor_name ? 'Admin Panel' : 'Admin Auto-Order',
        autoMode: false,
      });
      return sendJson(res, 200, result);
    }

    if (req.method === 'POST' && pathname.startsWith('/api/po-drafts/') && pathname.endsWith('/notify-cart-ready')) {
      const draftId = decodeURIComponent(pathname.slice('/api/po-drafts/'.length, -'/notify-cart-ready'.length));
      const b = await readJsonBody(req);
      const row = db.prepare('SELECT * FROM po_drafts WHERE draft_id = ?').get(draftId);
      if (!row) return sendJson(res, 404, { error: 'Draft PO not found' });
      const plan = JSON.parse(row.plan_json || '{}');
      if (!b.dry_run) {
        db.prepare("UPDATE po_drafts SET status = 'Pharmarack_Cart_Ready', updated_at = ? WHERE draft_id = ?").run(nowIstIso(), draftId);
      }

      const formatInr = (val) => Number(val || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
      const mappedDists = (plan.distributors || []).filter((d) => d.distributor_name !== 'Unassigned Distributor' && d.distributor_id !== 'UNMAPPED');
      const totalMappedItems = mappedDists.reduce((acc, d) => acc + (d.items || []).length, 0);
      const addedCount = b.added_count !== undefined ? Number(b.added_count) : totalMappedItems;
      const skippedCount = Number(b.skipped_count || 0);
      const profile = getProfile(true) || {};
      const storeName = profile.store_name || 'Samarth Pharmacy';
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

      const summaryLines = [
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

      const targetPhone = normalizePhone(b.to || profile.owner_whatsapp || '');
      let whatsappSent = false;
      let waError = '';
      if (openwa.isLive() && targetPhone) {
        try {
          await openwa.sendText(targetPhone, summaryLines);
          whatsappSent = true;
        } catch (err) {
          waError = err.message;
          logActivity('PharmarackCart', 'warn', `Cart ready WhatsApp notify failed: ${err.message}`);
        }
      }
      logActivity('PharmarackCart', 'success', `Option A Cart Ready for ${draftId}: ${addedCount} item(s), WA summary=${whatsappSent ? `sent to ${targetPhone}` : 'preview'}`);
      return sendJson(res, 200, {
        ok: true,
        draft: db.prepare('SELECT * FROM po_drafts WHERE draft_id = ?').get(draftId),
        whatsapp_sent: whatsappSent,
        target_phone: targetPhone,
        wa_error: waError,
        summary_text: summaryLines,
      });
    }

    if (req.method === 'PATCH' && pathname.startsWith('/api/po-drafts/')) {
      const draftId = decodeURIComponent(pathname.slice('/api/po-drafts/'.length));
      const row = db.prepare('SELECT * FROM po_drafts WHERE draft_id = ?').get(draftId);
      if (!row) return sendJson(res, 404, { error: 'Draft PO not found' });
      const b = await readJsonBody(req);
      const allowedStatuses = new Set(['Draft', 'Saved', 'Exported_Pharmarack', 'Pharmarack_Cart_Ready', 'Dispatched', 'Cancelled']);
      const nextStatus = b.status && allowedStatuses.has(b.status) ? b.status : row.status;
      if (b.status && !allowedStatuses.has(b.status)) {
        return sendJson(res, 400, { error: `Invalid draft status: ${b.status}` });
      }
      let nextPlan = JSON.parse(row.plan_json || '{}');
      if (Array.isArray(b.line_updates) && b.line_updates.length > 0) {
        const distributors = db.prepare('SELECT * FROM distributor_master WHERE active = 1').all();
        nextPlan = recalculateDraftPlan(nextPlan, distributors, b.line_updates);
      }
      const nextNotes = b.notes !== undefined ? String(b.notes) : row.notes;
      db.prepare(`
        UPDATE po_drafts SET
          status = ?, total_units = ?, gross_total_inr = ?, net_total_inr = ?,
          total_savings_inr = ?, plan_json = ?, notes = ?, updated_at = ?
        WHERE draft_id = ?
      `).run(
        nextStatus,
        Number(nextPlan.total_units || 0),
        Number(nextPlan.gross_total_inr || 0),
        Number(nextPlan.net_total_inr || 0),
        Number(nextPlan.total_savings_inr || 0),
        JSON.stringify(nextPlan),
        nextNotes,
        nowIstIso(),
        draftId
      );
      logActivity('DraftPO', 'info', `Updated Draft ${draftId} (${nextStatus})`);
      return sendJson(res, 200, { ok: true, draft: db.prepare('SELECT * FROM po_drafts WHERE draft_id = ?').get(draftId), plan: nextPlan });
    }

    if (req.method === 'DELETE' && pathname.startsWith('/api/po-drafts/')) {
      const draftId = decodeURIComponent(pathname.slice('/api/po-drafts/'.length));
      db.prepare('DELETE FROM po_drafts WHERE draft_id = ?').run(draftId);
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'POST' && pathname === '/api/samarth/scan-folder') {
      const b = await readJsonBody(req);
      const result = await scanSamarthExportFolder({ force: Boolean(b.force) });
      return sendJson(res, 200, { ok: true, ...result });
    }

    if (req.method === 'POST' && pathname === '/api/demo/load-po-sample') {
      const demoDistributors = [
        { id: 'DIST-DEMO-1', name: 'Mahavir Pharma Distributors', wa: '919820000101', email: 'orders@mahavirpharma.example', gstin: '27AAACM1111A1Z1', terms: 'Net 15 Days', lead: 1 },
        { id: 'DIST-DEMO-2', name: 'Siddharth Medico Agencies', wa: '919820000102', email: 'sales@siddharthmedico.example', gstin: '27AAACS2222B1Z2', terms: 'Net 30 Days', lead: 1 },
        { id: 'DIST-DEMO-3', name: 'Wellness Healthcare Stockist', wa: '919820000103', email: 'po@wellnessstockist.example', gstin: '27AAACW3333C1Z3', terms: 'Cash / 7 Days', lead: 2 },
      ];
      const upsertDist = db.prepare(`
        INSERT INTO distributor_master (distributor_id, distributor_name, whatsapp_number, email, gstin, payment_terms, lead_time_days, active)
        VALUES (?, ?, ?, ?, ?, ?, ?, 1)
        ON CONFLICT(distributor_id) DO UPDATE SET
          distributor_name = excluded.distributor_name, whatsapp_number = excluded.whatsapp_number,
          email = excluded.email, gstin = excluded.gstin, payment_terms = excluded.payment_terms,
          lead_time_days = excluded.lead_time_days, active = 1
      `);
      for (const d of demoDistributors) {
        upsertDist.run(d.id, d.name, d.wa, d.email, d.gstin, d.terms, d.lead);
      }

      const demoOffersCsv = [
        'distributor_name,item_code,medicine_name,pack_size,mrp,ptr_rate,td_pct,cd_pct,scheme,in_stock,notes',
        'Mahavir Pharma Distributors,SM-101,Dolo 650,1x15,34.50,24.80,8,2,10+1,1,Demo offer',
        'Siddharth Medico Agencies,SM-101,Dolo 650,1x15,34.50,23.90,2,0,None,1,Lower PTR but no scheme',
        'Wellness Healthcare Stockist,SM-101,Dolo 650,1x15,34.50,24.00,10,3,10+2,0,Out of stock today',
        'Mahavir Pharma Distributors,SM-102,Telma 40,1x15,224.00,164.00,5,1,None,1,Demo offer',
        'Siddharth Medico Agencies,SM-102,Telma 40,1x15,224.00,166.00,10,2,10+1,1,Best net landed cost',
        'Wellness Healthcare Stockist,SM-102,Telma 40,1x15,224.00,162.00,4,0,None,1,Demo offer',
        'Mahavir Pharma Distributors,SM-103,Pan-D Capsule,1x15,199.00,145.00,8,2,5+1,1,5+1 scheme active',
        'Siddharth Medico Agencies,SM-103,Pan-D Capsule,1x15,199.00,142.00,5,0,None,1,Demo offer',
        'Mahavir Pharma Distributors,SM-104,Augmentin 625 Duo,1x10,223.00,168.00,6,2,None,1,Demo offer',
        'Wellness Healthcare Stockist,SM-104,Augmentin 625 Duo,1x10,223.00,170.00,10,3,10+1,1,Best scheme + CD',
        'Siddharth Medico Agencies,SM-105,Glycomet-GP 1,1x15,148.00,108.00,8,2,10+1,1,Demo offer',
        'Wellness Healthcare Stockist,SM-105,Glycomet-GP 1,1x15,148.00,105.00,12,2,10+2,1,10+2 scheme wins',
        'Mahavir Pharma Distributors,SM-106,Azithral 500,1x5,132.00,96.00,10,2,5+1,1,Demo offer',
        'Siddharth Medico Agencies,SM-106,Azithral 500,1x5,132.00,98.00,5,1,None,1,Demo offer',
        'Siddharth Medico Agencies,SM-107,Shelcal 500,1x15,144.00,104.00,7,2,None,1,Demo offer',
        'Wellness Healthcare Stockist,SM-107,Shelcal 500,1x15,144.00,106.00,10,2,10+1,1,Demo offer',
      ].join('\n');

      const { rows: offerRows } = parseCsvRecords(demoOffersCsv);
      const distMap = new Map(demoDistributors.map((d) => [d.name.toLowerCase(), d.id]));
      const upsertOffer = db.prepare(`
        INSERT INTO distributor_offers (
          offer_id, distributor_id, distributor_name, item_code, medicine_name, pack_size,
          mrp, ptr_rate, td_pct, cd_pct, scheme_buy, scheme_free, scheme_pct, in_stock, notes, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(offer_id) DO UPDATE SET
          mrp = excluded.mrp, ptr_rate = excluded.ptr_rate, td_pct = excluded.td_pct, cd_pct = excluded.cd_pct,
          scheme_buy = excluded.scheme_buy, scheme_free = excluded.scheme_free, scheme_pct = excluded.scheme_pct,
          in_stock = excluded.in_stock, notes = excluded.notes, updated_at = excluded.updated_at
      `);
      for (const r of offerRows) {
        const scheme = parseSchemeSpec(r.scheme, 0, 0, 0);
        const keyHash = crypto.createHash('sha1').update(`${r.distributor_name.toLowerCase()}|${normalizeMedKey(r.medicine_name)}`).digest('hex').slice(0, 10).toUpperCase();
        upsertOffer.run(
          `OFF-${keyHash}`,
          distMap.get(r.distributor_name.toLowerCase()) || '',
          r.distributor_name,
          r.item_code,
          r.medicine_name,
          r.pack_size,
          round2(r.mrp),
          round2(r.ptr_rate),
          clampPct(r.td_pct),
          clampPct(r.cd_pct),
          scheme.scheme_buy,
          scheme.scheme_free,
          0,
          Number(r.in_stock),
          r.notes,
          nowIstIso()
        );
      }

      const demoSamarthCsv = [
        'item_code,medicine_name,pack_size,current_stock,min_reorder_level,sales_last_30d,avg_daily_sales,mrp,ptr_rate,distributor_name',
        'SM-101,Dolo 650,1x15,4,10,60,2,34.50,24.80,Siddharth Medico Agencies',
        'SM-102,Telma 40,1x15,3,8,30,1,224.00,164.00,Mahavir Pharma Distributors',
        'SM-103,Pan-D Capsule,1x15,2,6,24,0.8,199.00,145.00,Siddharth Medico Agencies',
        'SM-104,Augmentin 625 Duo,1x10,5,8,30,1,223.00,168.00,Mahavir Pharma Distributors',
        'SM-105,Glycomet-GP 1,1x15,6,10,36,1.2,148.00,108.00,Siddharth Medico Agencies',
        'SM-106,Azithral 500,1x5,2,5,15,0.5,132.00,96.00,Siddharth Medico Agencies',
        'SM-107,Shelcal 500,1x15,1,6,18,0.6,144.00,104.00,Siddharth Medico Agencies',
        'SM-108,Montair LC,1x15,22,8,18,0.6,235.00,170.00,Mahavir Pharma Distributors',
      ].join('\n');

      const { draft, plan } = validateAndGenerateDraftFromCsv(demoSamarthCsv, 'Client Demo (Samarth + Pharmarack)');
      logActivity('Demo', 'success', `Loaded client review demo: 3 distributors, ${offerRows.length} rate/scheme quotes, Draft ${draft.draft_id} (saved Rs.${plan.total_savings_inr})`);
      return sendJson(res, 200, { ok: true, draft, plan, offers_loaded: offerRows.length });
    }

    if (req.method === 'POST' && pathname === '/api/demo/clear-po-sample') {
      db.prepare("DELETE FROM distributor_master WHERE distributor_id LIKE 'DIST-DEMO-%'").run();
      db.prepare("DELETE FROM distributor_offers WHERE distributor_id LIKE 'DIST-DEMO-%'").run();
      db.prepare("DELETE FROM po_drafts WHERE source LIKE 'Client Demo%'").run();
      logActivity('Demo', 'info', 'Cleared client review demo records');
      return sendJson(res, 200, { ok: true });
    }

    // 8. Samarth CSV Export & Workflow 2 Triggers
    if (req.method === 'GET' && pathname === '/api/samarth/latest-export') {
      if (!fs.existsSync(LATEST_EXPORT_PATH)) {
        return sendJson(res, 404, { error: 'No Samarth inventory export has been uploaded yet' });
      }
      const fileToSend = LATEST_EXPORT_PATH;
      res.writeHead(200, {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': 'attachment; filename="samarth_low_stock_export.csv"',
      });
      return fs.createReadStream(fileToSend).pipe(res);
    }

    if (req.method === 'POST' && pathname === '/api/workflows/po-upload') {
      const b = await readJsonBody(req);
      const filename = safeFileName(b.filename || '') || 'samarth_export.csv';
      const parsedUpload = await parseSpreadsheetInput({
        csv_text: b.csv_text || '',
        file_base64: b.file_base64 || '',
        filename,
      });

      const { draft, plan } = validateAndGenerateDraftFromParsed(parsedUpload, `Upload: ${filename}`);
      const autoDispatch = await maybeAutoDispatchDraft(draft, plan, `Auto-Upload: ${filename}`);
      const latestDraft = db.prepare('SELECT * FROM po_drafts WHERE draft_id = ?').get(draft.draft_id) || draft;

      // Forward to n8n optionally without failing local PO processing when Docker/n8n is offline
      let n8nForwarded = false;
      let n8nResponse = null;
      try {
        const form = new FormData();
        form.append('data', new Blob([parsedUpload.csvText], { type: 'text/csv' }), filename.replace(/\.(xlsx|xlsm)$/i, '.csv'));
        form.append('source', 'samarth-admin-panel');
        const resp = await fetch(`${N8N_BASE_URL}/webhook/samarth-inventory-export`, {
          method: 'POST',
          body: form,
          signal: AbortSignal.timeout(3000),
        });
        const respText = await resp.text();
        try { n8nResponse = JSON.parse(respText); } catch { n8nResponse = respText; }
        n8nForwarded = resp.ok;
      } catch (err) {
        n8nResponse = err.message;
      }

      logActivity('Workflow2', 'success', `Processed ${filename} -> ${latestDraft.draft_id} (${plan.low_stock_items_count} low-stock items, saved Rs.${plan.total_savings_inr}, auto_dispatched=${Boolean(autoDispatch.ok)}; n8n=${n8nForwarded ? 'forwarded' : 'offline'})`);
      return sendJson(res, 200, { ok: true, filename, draft: latestDraft, plan, auto_dispatch: autoDispatch, n8n_forwarded: n8nForwarded, n8n: n8nResponse });
    }

    // 9. Owner Approval Gate & Distributor PO Log
    if (req.method === 'GET' && pathname === '/api/approvals') {
      const approvals = db.prepare('SELECT * FROM pending_approvals ORDER BY created_at DESC LIMIT 30').all();
      const poLogs = db.prepare('SELECT * FROM distributor_orders_log ORDER BY created_at DESC LIMIT 100').all();
      return sendJson(res, 200, { ok: true, approvals, po_logs: poLogs });
    }

    if (req.method === 'POST' && pathname === '/api/approvals') {
      if (!requireGatewayAuth(req)) return sendJson(res, 401, { error: 'Unauthorized gateway request' });
      const b = await readJsonBody(req);
      const approvalId = b.approval_id || `APR-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
      db.prepare(`
        INSERT INTO pending_approvals (approval_id, batch_run_id, created_at, resume_url, approval_token, summary_text, grouped_json, status)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'Pending')
      `).run(
        approvalId,
        String(b.batch_run_id || approvalId),
        nowIstIso(),
        String(b.resume_url),
        String(b.approval_token),
        String(b.summary_text || ''),
        typeof b.grouped_json === 'string' ? b.grouped_json : JSON.stringify(b.grouped_json || {})
      );
      logActivity('ApprovalGate', 'info', `PO Approval ${approvalId} awaiting owner confirmation`);
      return sendJson(res, 201, { ok: true, approval_id: approvalId });
    }

    if (req.method === 'POST' && pathname.startsWith('/api/approvals/') && pathname.endsWith('/decision')) {
      const approvalId = decodeURIComponent(pathname.slice('/api/approvals/'.length, -'/decision'.length));
      const b = await readJsonBody(req);
      const action = b.action === 'approve' ? 'approve' : 'cancel';
      const row = db.prepare('SELECT * FROM pending_approvals WHERE approval_id = ?').get(approvalId);
      if (!row) return sendJson(res, 404, { error: 'Approval record not found' });
      if (row.status !== 'Pending') return sendJson(res, 409, { error: `Approval already ${row.status}` });

      const sep = row.resume_url.includes('?') ? '&' : '?';
      const targetUrl = `${row.resume_url}${sep}action=${action}&token=${encodeURIComponent(row.approval_token)}&by=AdminPanel`;
      let resumeResp = null;
      let resumeBody = '';
      for (let attempt = 0; attempt < 12; attempt++) {
        resumeResp = await fetch(targetUrl, { method: 'GET' });
        resumeBody = await resumeResp.text();
        if (resumeResp.status !== 409) break;
        await new Promise((r) => setTimeout(r, 2000));
      }

      if (!resumeResp.ok) {
        return sendJson(res, resumeResp.status, { ok: false, status: row.status, n8n_status: resumeResp.status, n8n_response: resumeBody });
      }
      const nextStatus = action === 'approve' ? 'Approved' : 'Cancelled';
      db.prepare('UPDATE pending_approvals SET status = ?, decided_at = ?, decided_by = ? WHERE approval_id = ?')
        .run(nextStatus, nowIstIso(), 'Admin Panel', approvalId);
      logActivity('ApprovalGate', action === 'approve' ? 'success' : 'warn', `Owner ${nextStatus} PO batch ${approvalId}`);
      return sendJson(res, 200, { ok: true, status: nextStatus, n8n_status: resumeResp.status, n8n_response: resumeBody });
    }

    if (req.method === 'POST' && pathname.startsWith('/api/approvals/') && pathname.endsWith('/status')) {
      if (!requireGatewayAuth(req)) return sendJson(res, 401, { error: 'Unauthorized gateway request' });
      const approvalId = decodeURIComponent(pathname.slice('/api/approvals/'.length, -'/status'.length));
      const b = await readJsonBody(req);
      db.prepare('UPDATE pending_approvals SET status = ?, decided_at = ?, decided_by = ? WHERE approval_id = ?')
        .run(String(b.status || 'Approved'), nowIstIso(), String(b.decided_by || 'Owner WhatsApp'), approvalId);
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'POST' && pathname === '/api/po-log') {
      if (!requireGatewayAuth(req)) return sendJson(res, 401, { error: 'Unauthorized gateway request' });
      const b = await readJsonBody(req);
      const poId = b.po_id || `PO-${istDateOffset(0).replace(/-/g, '')}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
      const csvFilename = `${poId.replace(/[^a-zA-Z0-9_-]/g, '_')}.csv`;
      let poCsvUrl = '';
      if (b.csv_content) {
        fs.writeFileSync(path.join(PO_EXPORT_DIR, csvFilename), String(b.csv_content), 'utf8');
        poCsvUrl = `http://localhost:${PORT}/api/po-sheets/${csvFilename}`;
      }

      db.prepare(`
        INSERT INTO distributor_orders_log (
          po_id, batch_run_id, created_at, approved_at, dispatched_at,
          distributor_id, distributor_name, distributor_whatsapp, distributor_email,
          items_json, total_items, total_units, estimated_total_inr,
          dispatch_channel, po_csv_url, status, approved_by
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        poId,
        String(b.batch_run_id || ''),
        String(b.created_at || nowIstIso()),
        String(b.approved_at || nowIstIso()),
        String(b.dispatched_at || nowIstIso()),
        String(b.distributor_id || ''),
        String(b.distributor_name || ''),
        normalizePhone(b.distributor_whatsapp),
        String(b.distributor_email || ''),
        typeof b.items_json === 'string' ? b.items_json : JSON.stringify(b.items_json || []),
        Number(b.total_items || 0),
        Number(b.total_units || 0),
        Number(b.estimated_total_inr || 0),
        String(b.dispatch_channel || 'OpenWA'),
        poCsvUrl,
        String(b.status || 'Sent'),
        String(b.approved_by || 'Owner')
      );
      logActivity('Distributor_Orders_Log', 'success', `Dispatched ${poId} to ${b.distributor_name} (${b.total_units} units)`);
      return sendJson(res, 201, {
        ok: true,
        po_id: poId,
        po_csv_url: poCsvUrl,
        internal_csv_url: poCsvUrl ? `http://host.docker.internal:${PORT}/api/po-sheets/${csvFilename}` : '',
      });
    }

    // 10. Activity Logs & n8n Workflow Toggle
    if (req.method === 'GET' && pathname === '/api/logs') {
      const logs = db.prepare('SELECT * FROM activity_logs ORDER BY id DESC LIMIT 60').all();
      return sendJson(res, 200, { ok: true, logs });
    }

    if (req.method === 'POST' && pathname === '/api/workflows/toggle') {
      const b = await readJsonBody(req);
      const wfId = String(b.workflowId || '');
      const active = Boolean(b.active);
      if (!/^[a-zA-Z0-9_-]{3,40}$/.test(wfId)) return sendJson(res, 400, { error: 'Invalid workflowId' });
      const cmd = active ? 'publish:workflow' : 'unpublish:workflow';
      const result = await execCmd('docker', ['exec', 'samarth_pharmacy_n8n', 'n8n', cmd, `--id=${wfId}`]);
      if (result.ok) {
        await execCmd('docker', ['restart', 'samarth_pharmacy_n8n']);
      }
      logActivity('n8n-Control', result.ok ? 'info' : 'warn', `${cmd} ${wfId}: ${result.ok ? 'OK (reloaded)' : result.stderr}`);
      return sendJson(res, result.ok ? 200 : 500, { ok: result.ok, output: result.stdout || result.stderr });
    }

    return sendJson(res, 404, { error: 'Not found' });
  } catch (err) {
    const status = err instanceof GatewayError ? err.status : 500;
    const code = err instanceof GatewayError ? err.code : 'INTERNAL_ERROR';
    logActivity('Gateway', status >= 500 ? 'error' : 'warn', `${status} ${code}: ${err.message}`);
    return sendJson(res, status, { ok: false, error: err.message, code });
  }
}

const server = http.createServer(handleRequest);

server.listen(PORT, HOST, () => {
  console.log(`Samarth Pharmacy gateway listening on http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT} (n8n: ${N8N_BASE_URL})`);
  logActivity('Gateway', 'info', `Gateway started on port ${PORT} -> n8n at ${N8N_BASE_URL}`);
  if (!fs.existsSync(LATEST_EXPORT_PATH)) {
    console.warn('No Samarth inventory export uploaded yet. Upload one from PO Automation before running Workflow 2.');
  }
  const startupProfile = getProfile(true);
  if (startupProfile.needs_setup) {
    console.warn('Business profile is incomplete. Open the Admin Panel > Settings and enter the pharmacy details.');
  }
  if (process.env.OPENWA_AUTO_START === 'true' || openwa.hasPersistedSession()) {
    openwa.start().catch((err) => console.error('OpenWA auto-start error:', err.message));
  }
  const folderWatchTimer = setInterval(() => {
    scanSamarthExportFolder({ force: false }).catch((err) => logActivity('SamarthFolderWatch', 'warn', err.message));
  }, 30000);
  folderWatchTimer.unref();

  let lastEveningScanDate = '';
  const dailyScheduleTimer = setInterval(() => {
    try {
      const istNow = new Date(Date.now() + 330 * 60 * 1000);
      const today = istNow.toISOString().slice(0, 10);
      const hour = istNow.getUTCHours();
      const profile = getProfile(true) || {};
      if (hour === 20 && profile.workflow2_enabled && lastEveningScanDate !== today) {
        lastEveningScanDate = today;
        scanSamarthExportFolder({ force: false }).catch((err) => logActivity('SamarthFolderWatch', 'warn', err.message));
      }
    } catch { /* ignore */ }
  }, 60000);
  dailyScheduleTimer.unref();
});

let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`Shutting down gateway (${signal})...`);
  const forceExit = setTimeout(() => process.exit(0), 8000);
  forceExit.unref();
  try { await openwa.stop(); } catch (err) { console.error('OpenWA shutdown error:', err.message); }
  server.close();
  try { db.close(); } catch (err) { console.error('Database close error:', err.message); }
  process.exit(0);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('unhandledRejection', (err) => {
  console.error('Unhandled promise rejection:', err);
  logActivity('Gateway', 'error', `Unhandled rejection: ${err && err.message ? err.message : err}`);
});
process.on('uncaughtException', (err) => {
  console.error('Uncaught exception:', err);
  logActivity('Gateway', 'error', `Uncaught exception: ${err && err.message ? err.message : err}`);
  shutdown('uncaughtException');
});
