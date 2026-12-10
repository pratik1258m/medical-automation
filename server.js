'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const { createRequire } = require('node:module');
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

const PLACEHOLDER_NAMES_RE = /^(?:unknown|n\/a|na|none|null|undefined|customer|valued customer|walk-?in(?:\s+whatsapp)?\s+customer|whatsapp\s+customer|\.+|-+)$/i;

function stripInvisibleChars(str) {
  return String(str || '').replace(/[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g, '').replace(/\s+/g, ' ').trim();
}

function cleanCustomerName(rawName, phone = '', chatId = '') {
  const cleaned = stripInvisibleChars(rawName);
  if (cleaned && !PLACEHOLDER_NAMES_RE.test(cleaned) && /[a-zA-Z0-9\u0900-\u097F]/.test(cleaned)) {
    return cleaned;
  }
  const normPhone = normalizePhone(phone);
  const normChat = String(chatId || '').trim();
  if (normPhone || normChat) {
    try {
      const rows = db.prepare(`
        SELECT customer_name FROM customer_orders
        WHERE ((customer_phone = ? AND ? != '') OR (whatsapp_chat_id = ? AND ? != ''))
          AND customer_name != ''
        ORDER BY order_timestamp DESC LIMIT 5
      `).all(normPhone, normPhone, normChat, normChat);
      for (const r of rows) {
        const past = stripInvisibleChars(r.customer_name);
        if (past && !PLACEHOLDER_NAMES_RE.test(past) && /[a-zA-Z0-9\u0900-\u097F]/.test(past)) {
          return past;
        }
      }
    } catch { /* ignore before table init */ }
  }
  return '';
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

function lookupSamarthStock(queryText) {
  if (!fs.existsSync(LATEST_EXPORT_PATH)) return [];
  const csvPath = LATEST_EXPORT_PATH;
  const rawLines = fs.readFileSync(csvPath, 'utf8').split(/\r?\n/).filter((l) => l.trim());
  if (rawLines.length < 2) return [];

  const headers = parseCsvLine(rawLines[0]).map((h) => h.toLowerCase());
  const stopWords = new Set([
    'is', 'are', 'do', 'you', 'have', 'the', 'a', 'an', 'of', 'for', 'in', 'to', 'on', 'with',
    'stock', 'available', 'availability', 'price', 'rate', 'cost', 'mrp', 'check', 'quantity',
    'qty', 'how', 'much', 'kitne', 'ka', 'ki', 'ke', 'hai', 'milega', 'milegi', 'please', 'pls',
    'tell', 'me', 'what', 'this', 'that', 'medicine', 'tablets', 'tablet', 'tabs', 'tab',
    'capsule', 'capsules', 'caps', 'strip', 'strips', 'pack', 'packs', 'box', 'mg', 'ml'
  ]);
  const tokens = String(queryText || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .split(/\s+/)
    .filter((t) => t.length >= 2 && !stopWords.has(t));

  if (tokens.length === 0) return [];

  const matches = [];
  for (let i = 1; i < rawLines.length; i++) {
    const cols = parseCsvLine(rawLines[i]);
    const row = {};
    headers.forEach((h, idx) => { row[h] = cols[idx] || ''; });
    const name = String(row.medicine_name || '').trim();
    const code = String(row.item_code || '').trim();
    const hay = `${name} ${code}`.toLowerCase();
    let score = 0;
    for (const t of tokens) {
      if (hay.includes(t)) score += t.length >= 4 ? 2 : 1;
    }
    if (score > 0) {
      const currentStock = Number(row.current_stock || 0);
      matches.push({
        score,
        item_code: code,
        medicine_name: name,
        pack_size: String(row.pack_size || '').trim(),
        current_stock: currentStock,
        in_stock: currentStock > 0,
        mrp: Number(row.mrp || 0),
      });
    }
  }
  return matches.sort((a, b) => b.score - a.score).slice(0, 5).map(({ score, ...rest }) => rest);
}

function parseQuantityFollowup(text) {
  const clean = stripInvisibleChars(text).toLowerCase();
  if (!clean) return null;
  const m = clean.match(/^(?:(?:please|pls)\s+)?(?:(?:make\s+it|change(?:\s+(?:the\s+)?(?:qty|quantity))?(?:\s+to)?|update(?:\s+(?:qty|quantity))?(?:\s+to)?|i\s+(?:need|want)|need|want|send|give|qty|quantity)[:\s-]*)?(\d{1,3})\s*(strips?|tabs?|tablets?|caps?|capsules?|bottles?|packs?|boxes?|vials?|tubes?)?(?:\s+(?:only|please|pls))?$/i);
  if (!m) return null;
  const qty = Number(m[1]);
  const unit = m[2] ? m[2].toLowerCase() : '';
  if (!Number.isFinite(qty) || qty < 1) return null;
  if (!unit && qty > 50) return null; // avoid misreading strengths like "650" as bare quantity
  if (unit && qty > 200) return null;
  return { quantity: qty, unit };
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
  if (!cols.has('last_watched_export_key')) db.exec("ALTER TABLE business_profile ADD COLUMN last_watched_export_key TEXT NOT NULL DEFAULT ''");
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
    workflow1_enabled: Boolean(row.workflow1_enabled),
    refill_enabled: Boolean(row.refill_enabled),
    workflow2_enabled: Boolean(row.workflow2_enabled),
    wa_watchdog_enabled: row.wa_watchdog_enabled !== 0,
    auto_notify_status: row.auto_notify_status !== 0,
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

  async resetSessionForFreshQr() {
    await this.stop(true);
    this.state.hostNumber = null;
    this.state.qrRaw = null;
    this.state.qrSvg = null;
    this.state.qrDataUrl = null;
    this.state.qrUpdatedAt = null;
    this.state.lastError = null;
    let cleared = false;
    for (const suffix of ['.data.json', '.data.json.lock', '.data.json.tmp']) {
      const f = path.join(WA_SESSION_DIR, `${SESSION_ID}${suffix}`);
      if (fs.existsSync(f)) {
        try {
          fs.unlinkSync(f);
          if (suffix === '.data.json') cleared = true;
        } catch {
          // Best effort cleanup
        }
      }
    }
    if (cleared) {
      logActivity('OpenWA', 'info', 'Cleared saved WhatsApp session file to generate fresh QR code');
    }
    this.start().catch(() => { /* tracked in openwa.state */ });
    return this.getPublicState();
  }

  getPublicState() {
    this.refreshMetrics();
    const sessionFile = path.join(WA_SESSION_DIR, `${SESSION_ID}.data.json`);
    return {
      ...this.state,
      hasSavedSession: fs.existsSync(sessionFile),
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
    const browser = this.pendingBrowser;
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
    logActivity('OpenWA', 'info', `Starting @open-wa/wa-automate session "${SESSION_ID}"`);

    const startupTimeoutMs = Math.max(30_000, Number(process.env.OPENWA_STARTUP_TIMEOUT_MS || 75_000));
    this.startupWatchTimer = setTimeout(() => {
      if (this.startGeneration !== myGen || this.state.status !== 'STARTING') return;
      this.startGeneration += 1;
      this.startPromise = null;
      this.state.status = 'ERROR';
      this.state.lastError = 'Timed out waiting for WhatsApp Web QR code. Click Start / Generate QR to retry.';
      this.state.watchdog.health = 'IDLE';
      logActivity('OpenWA', 'error', this.state.lastError);
      this.killPendingBrowser().catch(() => {});
    }, startupTimeoutMs);
    if (typeof this.startupWatchTimer.unref === 'function') this.startupWatchTimer.unref();

    this.startPromise = (async () => {
      try {
        const wa = require('@open-wa/wa-automate');
        const waRequire = createRequire(require.resolve('@open-wa/wa-automate'));
        const { PuppeteerDriver } = waRequire('@open-wa/driver-puppeteer');
        const self = this;

        const driver = new PuppeteerDriver();
        const origLaunch = driver.launch.bind(driver);
        driver.launch = async (launchOpts) => {
          const browser = await origLaunch(launchOpts);
          if (self.startGeneration !== myGen || !self.desiredActive) {
            await browser.close().catch(() => {});
            throw new Error('OpenWA startup cancelled');
          }
          self.pendingBrowser = browser;
          return browser;
        };

        if (typeof wa.setCliOutputSink === 'function') {
          wa.setCliOutputSink({
            write(entry) {
              if (self.startGeneration !== myGen) return;
              if (entry?.level === 'error') {
                self.state.lastError = entry.message;
                logActivity('OpenWA', 'error', entry.message || 'OpenWA error');
              }
            },
            status(update) {
              if (self.startGeneration !== myGen) return;
              if (update?.phase === 'auth.qr' && update.detail) self.captureQr(update.detail, myGen);
              if (update?.phase === 'client.ready') {
                self.clearStartupWatch();
                self.state.status = 'CONNECTED';
                self.state.watchdog.health = 'HEALTHY';
                self.state.qrRaw = null;
                self.state.qrSvg = null;
                self.state.qrDataUrl = null;
              }
            },
            qr(payload) {
              if (self.startGeneration !== myGen) return;
              if (payload?.qr) self.captureQr(payload.qr, myGen);
            },
          });
        }

        if (wa.ev && typeof wa.ev.on === 'function') {
          wa.ev.removeAllListeners(`qr.${SESSION_ID}`);
          wa.ev.removeAllListeners('qr.**');
          wa.ev.on(`qr.${SESSION_ID}`, (qr) => self.captureQr(qr, myGen));
          wa.ev.on('qr.**', (qr) => self.captureQr(qr, myGen));
        }

        const createOpts = {
          sessionId: SESSION_ID,
          sessionDataPath: WA_SESSION_DIR,
          multiDevice: true,
          headless: process.env.OPENWA_HEADLESS !== 'false',
          driver,
          useChrome: true,
          executablePath: findChromeExecutable(),
          qrTimeout: 0,
          authTimeout: 0,
          disableSpins: true,
          popup: false,
          logConsole: false,
          qrLogSkip: false,
          killProcessOnBrowserClose: true,
          chromiumArgs: ['--no-sandbox', '--disable-setuid-sandbox'],
        };

        const client = await wa.create(createOpts);
        this.clearStartupWatch();
        if (this.startGeneration !== myGen || !this.desiredActive) {
          await client.kill().catch(() => {});
          await this.killPendingBrowser();
          if (this.startGeneration === myGen) this.state.status = 'STOPPED';
          return this.state;
        }
        this.pendingBrowser = null;
        this.client = client;
        this.state.status = 'CONNECTED';
        this.state.watchdog.health = 'HEALTHY';
        this.state.watchdog.lastHeartbeatAt = nowIstIso();
        this.state.watchdog.reconnectAttempts = 0;
        this.state.qrRaw = null;
        this.state.qrSvg = null;
        this.state.qrDataUrl = null;
        try {
          if (typeof client.getHostNumber === 'function') {
            this.state.hostNumber = await client.getHostNumber();
          }
        } catch {
          // Optional metadata
        }
        logActivity('OpenWA', 'success', 'WhatsApp Web session connected', { hostNumber: this.state.hostNumber });

        client.onStateChanged((nextState) => {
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

        client.onMessage(async (msg) => {
          await this.handleIncomingMessage(msg);
        });

        return this.state;
      } catch (err) {
        this.clearStartupWatch();
        await this.killPendingBrowser();
        if (this.startGeneration !== myGen || !this.desiredActive) {
          return this.state;
        }
        this.state.status = 'ERROR';
        this.state.lastError = err.message;
        this.state.watchdog.health = 'RECOVERING';
        logActivity('OpenWA', 'error', `OpenWA startup failed: ${err.message}`);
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
        logActivity('OpenWA', 'warn', `Error closing OpenWA client: ${err.message}`);
      }
    }
    this.client = null;
    await this.killPendingBrowser();
    this.state.status = 'STOPPED';
    this.state.qrRaw = null;
    this.state.qrSvg = null;
    this.state.qrDataUrl = null;
    this.state.qrUpdatedAt = null;
    logActivity('OpenWA', 'info', 'OpenWA session stopped');
    return this.state;
  }

  async handleIncomingMessage(msg) {
    try {
      if (!msg || msg.fromMe || msg.isGroupMsg || msg.from === 'status@broadcast') return;
      const profile = getProfile(true);
      if (!profile.workflow1_enabled) {
        logActivity('OpenWA', 'warn', 'Ignored inbound message because Workflow 1 is paused', { from: msg.from });
        return;
      }
      const rawPhoneCandidate = [msg.sender?.pn, msg.sender?.phoneNumber, msg.sender?.id, msg.from]
        .find((v) => v && /@c\.us$/i.test(String(v))) || msg.sender?.pn || msg.sender?.id || msg.from;
      const senderPhone = normalizePhone(rawPhoneCandidate);
      if (!this.checkInboundSpam(senderPhone || String(msg.from))) return;
      this.state.messagesIn += 1;

      const senderName = cleanCustomerName(
        msg.sender?.pushname || msg.sender?.verifiedName || msg.notifyName || '',
        senderPhone,
        msg.from
      );
      const isSticker = msg.type === 'sticker';
      const isVoiceOrAudio = msg.type === 'ptt' || msg.type === 'audio' || /^audio\//i.test(String(msg.mimetype || ''));
      const isDocument = msg.type === 'document' || /\.(csv|xlsx|xlsm)$/i.test(String(msg.filename || ''));
      let hasMedia = !isVoiceOrAudio && !isSticker && !isDocument && Boolean(msg.isMedia || msg.mimetype || msg.type === 'image');
      const rawMsgText = (hasMedia || isVoiceOrAudio || isSticker || isDocument)
        ? (msg.caption || msg.selectedButtonId || '')
        : (msg.caption || msg.body || msg.selectedButtonId || msg.text || '');
      let text = /^(?:data:image\/|\/9j\/|iVBOR|R0lGOD|UklGR)/i.test(String(rawMsgText || '').trim())
        ? ''
        : stripInvisibleChars(rawMsgText);

      // If an active distributor sends a CSV/XLSX price & scheme sheet on WhatsApp, ingest it directly
      if (isDocument && /\.(csv|xlsx|xlsm)$/i.test(String(msg.filename || '')) && this.client && typeof this.client.decryptMedia === 'function') {
        const activeDist = db.prepare('SELECT * FROM distributor_master WHERE active = 1 AND whatsapp_number = ?').get(senderPhone);
        if (activeDist) {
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
          }
        }
      }

      let mediaId = '';
      let mediaUrl = '';
      let publicMediaUrl = '';
      let mimeType = msg.mimetype || '';
      let mediaHash = '';

      if ((hasMedia || isVoiceOrAudio) && this.client && typeof this.client.decryptMedia === 'function') {
        try {
          const dataUrl = await this.client.decryptMedia(msg);
          const match = /^data:([^;]+);base64,(.+)$/.exec(String(dataUrl || ''));
          if (match) {
            mimeType = match[1];
            const buf = Buffer.from(match[2], 'base64');
            mediaHash = crypto.createHash('sha256').update(buf).digest('hex');
            if (isVoiceOrAudio) {
              const transcript = await transcribeAudioWithGroq(buf, mimeType, profile.groq_api_key);
              text = transcript || '';
              hasMedia = false;
              logActivity('OpenWA', transcript ? 'info' : 'warn', transcript ? `Transcribed WhatsApp voice note (${transcript.slice(0, 60)})` : 'Empty/failed voice note transcription');
            } else {
              const ext = mimeType.includes('png') ? 'png' : mimeType.includes('webp') ? 'webp' : 'jpg';
              mediaId = `rx_${Date.now()}_${crypto.randomBytes(4).toString('hex')}.${ext}`;
              fs.writeFileSync(path.join(MEDIA_DIR, mediaId), buf);
              mediaUrl = `http://host.docker.internal:${PORT}/api/media/${mediaId}`;
              publicMediaUrl = `http://localhost:${PORT}/api/media/${mediaId}`;
            }
          }
        } catch (mediaErr) {
          logActivity('OpenWA', 'warn', `Failed to decrypt media: ${mediaErr.message}`);
        }
      }

      const payload = {
        provider: 'openwa',
        messageId: msg.id || `msg_${Date.now()}`,
        timestamp: nowIstIso(),
        chatId: msg.from || toChatId(senderPhone),
        senderPhone,
        senderName,
        type: hasMedia ? 'image' : (isVoiceOrAudio ? 'audio' : 'text'),
        text,
        selectedButtonId: msg.selectedButtonId || '',
        hasMedia,
        mediaId,
        mediaHash,
        mediaUrl,
        publicMediaUrl,
        mimeType,
      };

      try {
        await forwardToN8n('/webhook/openwa-incoming', payload);
      } catch (n8nErr) {
        logActivity('Workflow1-Native', 'info', `n8n unreachable (${n8nErr.message}); handling inbound WhatsApp natively`);
        await processInboundCustomerMessage(payload);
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

const PRESCRIPTION_SYSTEM_PROMPT = `You are an expert clinical pharmacist assistant for an Indian retail medical store running Samarth Pharmacy Software.
Extract structured medicine/order details AND intent from a customer WhatsApp message (text and/or attached photo of a prescription or medicine pack).

STRICT RULES:
1. Output ONLY a single valid JSON object matching the exact schema below. Do NOT include markdown fences, commentary, or explanations.
2. Classify "intent_type":
   - "order": customer is ordering/refilling medicines or sent a prescription/medicine pack image without asking only for price/availability.
   - "stock_price_inquiry": customer is ONLY asking for price, MRP, rate, cost, or stock availability (e.g. "how much?", "is this available?", "kitne ka hai?").
   - "quantity_update": customer is specifying or changing quantity on an existing item.
   - "unclear": casual chatter, off-topic text, or non-medical/illegible image with no identifiable medicine.
3. Never invent medicine names or strengths. If a medicine name is illegible or uncertain, set "requires_pharmacist_review": true. If no medicine can be identified at all, return "medicines": [] and "intent_type": "unclear".
4. Set "quantity_explicit": true ONLY when the customer text or prescription clearly specifies an item count/days supply; otherwise set "quantity_explicit": false and default "quantity" to 1.
5. Set "is_chronic": true if ANY medicine is maintenance therapy (BP, diabetes/sugar, thyroid, cholesterol/statin, cardiac, asthma inhalers) OR if customer mentions monthly/regular/repeat/chronic. Otherwise false.
6. Set "refill_cycle_days" to an integer (30 default if chronic, 15 if 2-week supply, 0 if non-chronic).
7. Normalize phone numbers to digits only (prepend 91 if 10-digit Indian number).
8. For "customer_name": use "sender_name_hint" ONLY if it is a real person's name or printed on the prescription. If no real name is present, return "" (empty string). NEVER return "Unknown", "N/A", "Customer", or "null".

REQUIRED JSON SCHEMA:
{
  "intent_type": "order",
  "customer_name": "string",
  "customer_phone": "string",
  "medicines": [
    {
      "name": "string",
      "dosage_strength": "string",
      "quantity": integer,
      "unit": "string",
      "frequency": "string"
    }
  ],
  "quantity_explicit": boolean,
  "is_chronic": boolean,
  "refill_cycle_days": integer,
  "requires_pharmacist_review": boolean,
  "confidence": number,
  "extraction_notes": "string"
}`;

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
    const plusMatch = text.match(/(\d+)\s*\+\s*(\d+)/);
    if (plusMatch) {
      buy = Math.max(0, Number(plusMatch[1]));
      free = Math.max(0, Number(plusMatch[2]));
    } else {
      const pctMatch = text.match(/(\d+(?:\.\d+)?)\s*%/);
      if (pctMatch) pct = clampPct(pctMatch[1]);
    }
  }
  const label = buy > 0 && free > 0 ? `${buy}+${free}` : (pct > 0 ? `${pct}%` : 'None');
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
    effectiveUnitCost = netRateBeforeScheme * (1 - scheme.scheme_pct / 100);
    schemeApplied = true;
  }

  const billedTotal = round2(qty * netRateBeforeScheme);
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
        total_savings_inr: 0,
        items: [],
      });
    }
    const g = groups.get(groupKey);
    g.total_units += Number(item.order_qty || 0);
    g.total_free_units += Number(item.free_units || 0);
    g.gross_total_inr = round2(g.gross_total_inr + Number(item.gross_line_cost || 0));
    g.estimated_total_inr = round2(g.estimated_total_inr + Number(item.estimated_line_cost || 0));
    g.total_savings_inr = round2(g.total_savings_inr + Number(item.savings_inr || 0));
    g.items.push(item);

    totalUnits += Number(item.order_qty || 0);
    grossTotal = round2(grossTotal + Number(item.gross_line_cost || 0));
    netTotal = round2(netTotal + Number(item.estimated_line_cost || 0));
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
    total_savings_inr: totalSavings,
    warnings: Array.isArray(meta.warnings) ? meta.warnings : [],
    items: lineItems,
    distributors: Array.from(groups.values()).sort((a, b) => b.estimated_total_inr - a.estimated_total_inr),
  };
}

function buildOptimizedPoPlan(inventoryRows, distributors, offers) {
  const lookup = buildDistributorLookup(distributors);
  const offersByCode = new Map();
  const offersByMed = new Map();
  for (const off of (offers || [])) {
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
    const orderQty = Math.max(1, targetStock - currentStock);

    const codeKey = itemCode.toLowerCase();
    const medKey = normalizeMedKey(medicineName);
    const candidateMap = new Map();

    const addCandidate = (off) => {
      const distName = String(off.distributor_name || '').trim();
      if (!distName) return;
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
      const calc = computeOfferEffectiveCost(cand, orderQty);
      const rawAvail = cand.available_qty !== undefined && cand.available_qty !== '' && cand.available_qty !== null
        ? Number(cand.available_qty)
        : -1;
      const availQty = Number.isFinite(rawAvail) ? Math.floor(rawAvail) : -1;
      const inStock = Number(cand.in_stock ?? 1) !== 0 && availQty !== 0;
      return {
        offer_id: cand.offer_id || '',
        distributor_id: distInfo ? distInfo.distributor_id : (cand.distributor_id || 'UNMAPPED'),
        distributor_name: distInfo ? distInfo.distributor_name : String(cand.distributor_name).trim(),
        lead_time_days: distInfo ? Number(distInfo.lead_time_days || 1) : 1,
        in_stock: inStock,
        available_qty: availQty,
        ...calc,
      };
    });

    const inStockQuotes = evaluatedQuotes.filter((q) => q.in_stock);
    const pool = inStockQuotes.length > 0 ? inStockQuotes : evaluatedQuotes;
    if (inStockQuotes.length === 0) {
      warnings.push(`${medicineName}: All known distributors reported out-of-stock; kept lowest rate as fallback.`);
    }

    pool.sort((a, b) => {
      if (a.effective_unit_cost !== b.effective_unit_cost) return a.effective_unit_cost - b.effective_unit_cost;
      const discA = a.td_pct + a.cd_pct;
      const discB = b.td_pct + b.cd_pct;
      if (discA !== discB) return discB - discA;
      return a.lead_time_days - b.lead_time_days;
    });

    const sortedDisplayQuotes = evaluatedQuotes.slice().sort((a, b) => {
      if (a.in_stock !== b.in_stock) return a.in_stock ? -1 : 1;
      return a.effective_unit_cost - b.effective_unit_cost;
    });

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
        ptr_rate: allocCalc.ptr_rate,
        mrp: allocCalc.mrp,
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
        savings_inr: savingsInr,
        rationale: `${splitTag ? `${splitTag} — ` : ''}${altNote}${allocCalc.scheme_applied ? ` (${allocCalc.scheme} scheme applied)` : ''}`,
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

    return {
      ...item,
      order_qty: nextQty,
      selected_distributor_id: picked.distributor_id || item.selected_distributor_id,
      selected_distributor_name: picked.distributor_name || requestedDist,
      ptr_rate: picked.ptr_rate,
      mrp: picked.mrp,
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
  const offers = db.prepare('SELECT * FROM distributor_offers').all();
  const plan = buildOptimizedPoPlan(rows, distributors, offers);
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

async function extractPrescriptionFromPayload(body) {
  const profile = getProfile(true);
  let imageBase64 = body.image_base64 || '';
  let imageMime = body.mimeType || '';
  let ocrText = '';

  if (!imageBase64 && body.mediaId) {
    const safe = safeFileName(body.mediaId);
    if (safe) {
      const mediaFile = path.join(MEDIA_DIR, safe);
      if (fs.existsSync(mediaFile)) {
        imageBase64 = fs.readFileSync(mediaFile).toString('base64');
        imageMime = safe.endsWith('.png') ? 'image/png' : safe.endsWith('.webp') ? 'image/webp' : 'image/jpeg';
      }
    }
  }

  if (imageBase64) {
    const prep = await prepareImageWithOcr(body.mediaId, imageBase64, imageMime);
    imageBase64 = prep.base64;
    imageMime = prep.mime;
    ocrText = prep.ocrText;
  }

  const cleanHint = cleanCustomerName(body.senderName, body.senderPhone, body.chatId);
  const cleanMsgText = stripInvisibleChars(body.text || '');
  const catalogHint = getSamarthCatalogSummary();

  let extracted = null;
  let modelUsed = '';
  const useGroqTwoStage = Boolean((profile.ai_provider || 'groq') === 'groq' && profile.groq_api_key && imageBase64);

  if (useGroqTwoStage) {
    let visionNotes = '';
    try {
      const stage1 = await callGroq({
        apiKey: profile.groq_api_key,
        model: profile.groq_vision_model || 'qwen/qwen3.8-27b',
        jsonMode: false,
        maxTokens: 750,
        temperature: 0,
        imageBase64,
        imageMime,
        userText: `Inspect this Indian pharmacy WhatsApp image carefully.
customer_caption: "${cleanMsgText}"
printed_ocr_hints:
${ocrText ? ocrText.slice(0, 700) : '(none detected)'}

RULES:
1. IMAGE_TYPE: MEDICINE_PACK | PRINTED_RX | HANDWRITTEN_RX | NON_MEDICAL_IRRELEVANT. Random selfies, memes, baby stickers, screenshots without medicines = NON_MEDICAL_IRRELEVANT.
2. Extract Doctor Clinic / Specialty & Patient Name ONLY if genuinely visible.
3. Indian Rx layout grammar: numbered items (1 / Rx, 2)) are medicines; the regimen line directly BELOW a medicine (e.g. "0-0-1 Night x 20d", "1-0-0 x 20d", "BD x 5d") describes THAT medicine's dose and duration — NEVER invent a separate cream/ointment item out of "0-0-1" or "Night".
4. Prefixes: T./Tab.=Tablet, C./Cap.=Capsule, Syp.=Syrup, Oint./Crm./Gel=Topical.
5. For handwritten cursive text, read literal strokes first, rate each item certainty HIGH | MEDIUM | LOW, and list up to 2 plausible Indian brands matching doctor specialty when ambiguous.`,
      });
      visionNotes = stage1.text || '';
    } catch (vErr) {
      logActivity('AI-Vision', 'warn', `Stage 1 Vision error: ${vErr.message}`);
    }

    if (visionNotes || (ocrText && ocrText.length >= 12) || cleanMsgText.length >= 3) {
      try {
        const stage2Prompt = `You are a senior Indian retail pharmacist converting Vision observation + OCR hints + Samarth catalog into strict JSON.
Samarth store catalog: ${catalogHint || 'Standard Indian retail pharmacy stock'}

STRICT RULES:
1. Return ONLY a single valid JSON object matching the exact schema below.
2. If NEITHER the image/OCR NOR whatsapp_message_text contains any medicine or medical request (e.g. non-medical baby sticker, meme, blank chat), set "intent_type": "unclear" and "medicines": []. If whatsapp_message_text clearly names medicines, ALWAYS extract them cleanly even if the image lacks detail.
3. Set "intent_type": "stock_price_inquiry" ONLY when the customer explicitly asks price/MRP/availability/stock without placing an order; otherwise "order".
4. Enforce Indian Rx form-to-unit grammar strictly:
   - T. / Tab. => unit "tablets" (or "strip") — NEVER "tube" or "cream".
   - C. / Cap. => unit "capsules" (or "strip").
   - Oint. / Crm. / Gel / Lot. => unit "tube" / "bottle".
   - Syp. / Susp. => unit "bottle".
5. Compute exact tablet/capsule count whenever regimen + days are specified (e.g. "0-0-1 Night x 20 days" => quantity: 20, unit: "capsules", quantity_explicit: true; "1-0-1 x 5 days" => quantity: 10, unit: "tablets", quantity_explicit: true). If bare medicine pack/photo with no quantity specified, default quantity: 1, unit: "strip", quantity_explicit: false.
6. Keep per-item "reading_confidence": "high" | "medium" | "low". If ANY item is "medium" or "low", populate "alt_candidates" and set "requires_pharmacist_review": true.
7. Normalize chronic/maintenance medicines (BP, diabetes/sugar, thyroid, cholesterol/statin, cardiac, asthma inhaler) or explicit "monthly/regular" with "is_chronic": true and integer "refill_cycle_days": 30 (15 for 2-week); otherwise "is_chronic": false, "refill_cycle_days": 0.
8. Set numeric "confidence" between 0.0 and 1.0. For "customer_name", use ONLY a real visible name or sender_name_hint; return "" if none (NEVER "Unknown", "N/A", "Customer", or "null").

REQUIRED JSON SCHEMA:
{
  "intent_type": "order",
  "image_category": "MEDICINE_PACK",
  "customer_name": "string",
  "customer_phone": "string",
  "medicines": [
    {
      "name": "string",
      "dosage_strength": "string",
      "quantity": integer,
      "unit": "string",
      "frequency": "string",
      "reading_confidence": "high",
      "alt_candidates": ["string"]
    }
  ],
  "quantity_explicit": boolean,
  "is_chronic": boolean,
  "refill_cycle_days": integer,
  "requires_pharmacist_review": boolean,
  "confidence": number,
  "extraction_notes": "string"
}`;

        const stage2 = await callGroq({
          apiKey: profile.groq_api_key,
          model: profile.groq_model || 'openai/gpt-oss-120b',
          systemPrompt: stage2Prompt,
          jsonMode: true,
          maxTokens: 1500,
          temperature: 0,
          userText: `sender_name_hint: "${cleanHint}"
sender_phone_hint: "${body.senderPhone || ''}"
whatsapp_message_text: "${cleanMsgText}"

PRINTED_OCR:
${ocrText || '(none)'}

VISION_OBSERVATION:
${visionNotes || '(Vision model unavailable; extract strictly from printed OCR + customer text above and flag review if unclear.)'}`,
        });
        extracted = stage2.parsed;
        modelUsed = visionNotes
          ? `groq:${profile.groq_vision_model || 'qwen/qwen3.8-27b'}+${profile.groq_model || 'openai/gpt-oss-120b'}`
          : `groq:${profile.groq_model || 'openai/gpt-oss-120b'}-ocr-fallback`;
      } catch (s2Err) {
        logActivity('AI-Extract', 'warn', `Stage 2 Groq structurer failed: ${s2Err.message}`);
      }
    }
  }

  if (!extracted) {
    const userPrompt = `sender_name_hint: "${cleanHint}"
sender_phone_hint: "${body.senderPhone || ''}"
whatsapp_message_text: "${cleanMsgText}"
has_image_attached: ${Boolean(imageBase64)}
${ocrText ? `printed_ocr_hints:\n${ocrText.slice(0, 700)}\n` : ''}${catalogHint ? `store_catalog: ${catalogHint}` : ''}`;

    const resAi = await runStructuredAi({
      profile,
      systemPrompt: PRESCRIPTION_SYSTEM_PROMPT,
      userText: userPrompt,
      imageBase64,
      imageMime,
      logTag: 'AI-Extract',
    });
    extracted = resAi.parsed;
    modelUsed = resAi.modelUsed;
  }

  if (extracted && typeof extracted === 'object') {
    extracted.customer_name = cleanCustomerName(extracted.customer_name || cleanHint, body.senderPhone, body.chatId);
    extracted.refill_cycle_days = extracted.is_chronic ? Math.max(1, Number(extracted.refill_cycle_days || 30)) : 0;
    if (typeof extracted.confidence === 'string') {
      extracted.confidence = extracted.confidence === 'high' ? 0.92 : extracted.confidence === 'medium' ? 0.72 : 0.45;
    }
  }

  return { model_used: modelUsed, extracted };
}

function createOrderRecord(b) {
  const phone = normalizePhone(b.customer_phone);
  if (!phone) throw new GatewayError('customer_phone is required for every order', 400, 'MISSING_PHONE');

  const allowedStatuses = new Set(['Pending', 'Verified', 'Dispatched', 'Completed', 'Cancelled']);
  const status = allowedStatuses.has(String(b.status)) ? String(b.status) : 'Pending';

  let medicines;
  try {
    medicines = typeof b.medicines_json === 'string' ? JSON.parse(b.medicines_json || '[]') : (b.medicines_json || []);
  } catch {
    throw new GatewayError('medicines_json must be valid JSON', 400, 'INVALID_MEDICINES_JSON');
  }
  if (!Array.isArray(medicines) || medicines.length === 0) {
    throw new GatewayError('An order needs at least one medicine', 400, 'EMPTY_MEDICINES');
  }

  const orderId = String(b.order_id || `ORD-${istDateOffset(0).replace(/-/g, '')}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`);
  const isChronic = Boolean(b.is_chronic);
  const cycle = isChronic ? Math.min(365, Math.max(1, Number(b.refill_cycle_days || 30))) : 0;
  const nextRefillDate = isChronic ? (String(b.next_refill_date || '') || istDateOffset(cycle)) : '';
  const cleanName = cleanCustomerName(b.customer_name, phone, b.whatsapp_chat_id) || 'Walk-in Customer';
  const summary = String(b.medicines_summary || '').trim()
    || medicines.map((m) => `${m.name || 'Item'}${m.dosage_strength ? ` ${m.dosage_strength}` : ''} (${m.quantity || 1} ${m.unit || 'unit'})`).join(', ');

  try {
    db.prepare(`
      INSERT INTO customer_orders (
        order_id, order_timestamp, customer_name, customer_phone, whatsapp_chat_id,
        source_type, prescription_media_url, media_hash, raw_message_text, medicines_json, medicines_summary,
        is_chronic, refill_cycle_days, next_refill_date, reminder_sent, reminder_sent_at,
        requires_pharmacist_review, status, ai_model_used
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, '', ?, ?, ?)
    `).run(
      orderId,
      b.order_timestamp || nowIstIso(),
      cleanName,
      phone,
      String(b.whatsapp_chat_id || toChatId(phone)),
      String(b.source_type || 'text'),
      String(b.prescription_media_url || ''),
      String(b.media_hash || ''),
      String(b.raw_message_text || ''),
      JSON.stringify(medicines),
      summary,
      isChronic ? 1 : 0,
      cycle,
      nextRefillDate,
      b.requires_pharmacist_review ? 1 : 0,
      status,
      String(b.ai_model_used || '')
    );
  } catch (err) {
    if (/UNIQUE|PRIMARY KEY/i.test(err.message)) {
      throw new GatewayError(`Order ${orderId} already exists`, 409, 'DUPLICATE_ORDER');
    }
    throw err;
  }
  logActivity('Customer_Orders', 'success', `Logged order ${orderId} for ${cleanName}`, { orderId });
  return db.prepare('SELECT * FROM customer_orders WHERE order_id = ?').get(orderId);
}

async function processDueRefillsNative() {
  const profile = getProfile(true) || {};
  const leadDays = Math.max(1, Number(profile.refill_reminder_lead_days || 2));
  const targetDate = istDateOffset(leadDays);
  const dueOrders = db.prepare(`
    SELECT * FROM customer_orders
    WHERE is_chronic = 1
      AND reminder_sent = 0
      AND status NOT IN ('Cancelled', 'Snoozed')
      AND next_refill_date = ?
    ORDER BY order_timestamp DESC
  `).all(targetDate);

  let sent = 0;
  let failed = 0;
  for (const ord of dueOrders) {
    const store = profile.store_name || 'our pharmacy';
    const text = [
      `Hello ${ord.customer_name || ''},`,
      `Your monthly refill from *${store}* is due on *${ord.next_refill_date}*:`,
      `• ${ord.medicines_summary}`,
      '',
      'Reply *1* (or *Yes, Reorder*) to confirm refill, or *2* (*Not Now*) to remind in 7 days.',
    ].join('\n');
    try {
      await openwa.sendText(ord.whatsapp_chat_id || ord.customer_phone, text);
      db.prepare('UPDATE customer_orders SET reminder_sent = 1, reminder_sent_at = ? WHERE order_id = ?')
        .run(nowIstIso(), ord.order_id);
      sent += 1;
    } catch (err) {
      failed += 1;
      logActivity('Refill-Native', 'warn', `Could not send refill reminder for ${ord.order_id}: ${err.message}`);
    }
  }
  logActivity('Workflow1-Refill', 'info', `Native refill check (${targetDate}): ${dueOrders.length} due, ${sent} sent, ${failed} failed`);
  return { target_date: targetDate, due: dueOrders.length, sent, failed };
}

async function processInboundCustomerMessage(payload) {
  const profile = getProfile(true) || {};
  const storeName = profile.store_name || 'Samarth Pharmacy';
  const targetChat = payload.chatId || toChatId(payload.senderPhone);
  const cleanText = String(payload.text || '').trim();
  const lower = cleanText.toLowerCase();

  // 1. Check chronic refill quick-reply ("1" / "yes, reorder" vs "2" / "not now")
  const hasRecentReminder = Boolean(db.prepare(`
    SELECT 1 FROM customer_orders
    WHERE is_chronic = 1 AND reminder_sent = 1
      AND ((customer_phone = ? AND ? != '') OR (whatsapp_chat_id = ? AND ? != ''))
    ORDER BY order_timestamp DESC LIMIT 1
  `).get(payload.senderPhone, payload.senderPhone, targetChat, targetChat));

  if (hasRecentReminder && /^(?:1|yes|yes,?\s*reorder|reorder|confirm)$/i.test(lower)) {
    const prev = db.prepare(`
      SELECT * FROM customer_orders
      WHERE is_chronic = 1 AND ((customer_phone = ? AND ? != '') OR (whatsapp_chat_id = ? AND ? != ''))
      ORDER BY order_timestamp DESC LIMIT 1
    `).get(payload.senderPhone, payload.senderPhone, targetChat, targetChat);
    if (prev) {
      const created = createOrderRecord({
        customer_name: prev.customer_name,
        customer_phone: prev.customer_phone,
        whatsapp_chat_id: targetChat,
        source_type: 'reorder_button',
        prescription_media_url: prev.prescription_media_url,
        raw_message_text: `Refill confirmed for ${prev.order_id}`,
        medicines_json: prev.medicines_json,
        medicines_summary: prev.medicines_summary,
        is_chronic: true,
        refill_cycle_days: prev.refill_cycle_days || 30,
        ai_model_used: 'native-quick-reply-reorder',
      });
      await openwa.sendText(targetChat, `Thank you! Your refill order *${created.order_id}* at *${storeName}* is confirmed:\n${created.medicines_summary}`).catch(() => {});
      if (profile.owner_whatsapp) {
        await openwa.sendText(profile.owner_whatsapp, `New Refill Order *${created.order_id}* from ${created.customer_name} (+${created.customer_phone}):\n${created.medicines_summary}`).catch(() => {});
      }
      return;
    }
  }

  if (hasRecentReminder && /^(?:2|no|not\s*now|later|snooze)$/i.test(lower)) {
    const snoozeDate = istDateOffset(7);
    db.prepare(`
      UPDATE customer_orders SET next_refill_date = ?, reminder_sent = 0
      WHERE order_id = (
        SELECT order_id FROM customer_orders
        WHERE is_chronic = 1 AND ((customer_phone = ? AND ? != '') OR (whatsapp_chat_id = ? AND ? != ''))
        ORDER BY order_timestamp DESC LIMIT 1
      )
    `).run(snoozeDate, payload.senderPhone, payload.senderPhone, targetChat, targetChat);
    await openwa.sendText(targetChat, `No problem! We will remind you again on *${snoozeDate}*.`).catch(() => {});
    return;
  }

  // 2. Quantity follow-up on recent Pending order
  const qtyFollowup = !payload.hasMedia ? parseQuantityFollowup(cleanText) : null;
  if (qtyFollowup) {
    const pending = db.prepare(`
      SELECT * FROM customer_orders
      WHERE status = 'Pending' AND ((customer_phone = ? AND ? != '') OR (whatsapp_chat_id = ? AND ? != ''))
      ORDER BY order_timestamp DESC LIMIT 1
    `).get(payload.senderPhone, payload.senderPhone, targetChat, targetChat);
    if (pending && Date.now() - new Date(pending.order_timestamp).getTime() <= 60 * 60 * 1000) {
      let meds = [];
      try { meds = JSON.parse(pending.medicines_json || '[]'); } catch { meds = []; }
      if (meds.length > 0) {
        meds[meds.length - 1] = { ...meds[meds.length - 1], quantity: qtyFollowup.quantity, unit: qtyFollowup.unit || meds[meds.length - 1].unit || 'strip' };
        const summary = meds.map((m) => `${m.name}${m.dosage_strength ? ' ' + m.dosage_strength : ''} (${m.quantity} ${m.unit || 'unit'})`).join(', ');
        db.prepare('UPDATE customer_orders SET medicines_json = ?, medicines_summary = ? WHERE order_id = ?')
          .run(JSON.stringify(meds), summary, pending.order_id);
        await openwa.sendText(targetChat, `Updated quantity on order *${pending.order_id}*:\n${summary}`).catch(() => {});
        return;
      }
    }
  }

  // 3. AI Prescription / Stock Inquiry extraction
  if (!cleanText && !payload.hasMedia) return;
  const { model_used, extracted } = await extractPrescriptionFromPayload(payload);
  if (!extracted || extracted.intent_type === 'unclear' || !Array.isArray(extracted.medicines) || extracted.medicines.length === 0) {
    if (cleanText && !payload.hasMedia) {
      await openwa.sendText(targetChat, `Welcome to *${storeName}*! Please share your prescription photo or medicine name & quantity, and our pharmacist will assist you shortly.`).catch(() => {});
    }
    return;
  }

  if (extracted.intent_type === 'stock_price_inquiry') {
    const lines = [`Stock & MRP check at *${storeName}*:`];
    for (const m of extracted.medicines) {
      const hits = lookupSamarthStock(m.name);
      if (hits.length > 0) {
        const h = hits[0];
        lines.push(`• *${h.medicine_name}* (${h.pack_size || '-'}) — ${h.in_stock ? `In Stock (${h.current_stock})` : 'Out of Stock'} | MRP Rs.${h.mrp || '-'}`);
      } else {
        lines.push(`• *${m.name}* — Please allow our pharmacist to confirm availability.`);
      }
    }
    await openwa.sendText(targetChat, lines.join('\n')).catch(() => {});
    return;
  }

  const created = createOrderRecord({
    customer_name: extracted.customer_name || payload.senderName,
    customer_phone: extracted.customer_phone || payload.senderPhone,
    whatsapp_chat_id: targetChat,
    source_type: payload.type || 'text',
    prescription_media_url: payload.publicMediaUrl || '',
    media_hash: payload.mediaHash || '',
    raw_message_text: cleanText,
    medicines_json: extracted.medicines,
    is_chronic: Boolean(extracted.is_chronic),
    refill_cycle_days: extracted.refill_cycle_days || 30,
    requires_pharmacist_review: Boolean(extracted.requires_pharmacist_review),
    ai_model_used: model_used,
  });

  await openwa.sendText(
    targetChat,
    `Thank you! We received your request at *${storeName}* (Order *${created.order_id}*):\n${created.medicines_summary}\n\nOur pharmacist will verify stock & share your bill shortly.`
  ).catch(() => {});

  if (profile.owner_whatsapp) {
    const alert = [
      `*New Rx Order (${created.order_id})*`,
      `Customer: ${created.customer_name} (+${created.customer_phone})`,
      `Items: ${created.medicines_summary}`,
      created.requires_pharmacist_review ? '⚠️ Marked for pharmacist review' : '',
      created.prescription_media_url ? `Rx Image: ${created.prescription_media_url}` : '',
    ].filter(Boolean).join('\n');
    await openwa.sendText(profile.owner_whatsapp, alert).catch(() => {});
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
  return { scanned: true, processed: true, file: latest.name, draft, plan };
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

function getSamarthCatalogSummary() {
  if (!fs.existsSync(LATEST_EXPORT_PATH)) return '';
  const csvPath = LATEST_EXPORT_PATH;
  const rawLines = fs.readFileSync(csvPath, 'utf8').split(/\r?\n/).filter((l) => l.trim());
  if (rawLines.length < 2) return '';
  const headers = parseCsvLine(rawLines[0]).map((h) => h.toLowerCase());
  const nameIdx = headers.indexOf('medicine_name');
  const packIdx = headers.indexOf('pack_size');
  if (nameIdx < 0) return '';
  return rawLines
    .slice(1, 45)
    .map((line) => {
      const cols = parseCsvLine(line);
      const n = String(cols[nameIdx] || '').trim();
      const p = packIdx >= 0 ? String(cols[packIdx] || '').trim() : '';
      return p ? `${n} (${p})` : n;
    })
    .filter(Boolean)
    .join(', ');
}

async function prepareImageWithOcr(mediaId, rawBase64, rawMime) {
  const fallback = { base64: rawBase64 || '', mime: rawMime || 'image/jpeg', ocrText: '' };
  if (!mediaId && !rawBase64) return fallback;

  let targetFile = '';
  let isTemp = false;
  try {
    const safe = mediaId ? safeFileName(mediaId) : null;
    if (safe && fs.existsSync(path.join(MEDIA_DIR, safe))) {
      targetFile = path.join(MEDIA_DIR, safe);
    } else if (rawBase64) {
      const ext = String(rawMime || '').includes('png') ? 'png' : String(rawMime || '').includes('webp') ? 'webp' : 'jpg';
      targetFile = path.join(MEDIA_DIR, `_tmp_prep_${Date.now()}_${crypto.randomBytes(3).toString('hex')}.${ext}`);
      fs.writeFileSync(targetFile, Buffer.from(rawBase64, 'base64'));
      isTemp = true;
    }
    if (!targetFile) return fallback;

    const scriptPath = path.join(ROOT_DIR, 'scripts', 'prepare_rx_image.py');
    const res = await execCmd('python3', [scriptPath, targetFile]);
    if (res.ok && res.stdout) {
      const parsed = JSON.parse(res.stdout);
      if (parsed.base64) {
        return {
          base64: parsed.base64,
          mime: parsed.mime || 'image/jpeg',
          ocrText: String(parsed.ocr_text || ''),
        };
      }
    }
  } catch (err) {
    logActivity('Vision-Prep', 'warn', `Image preprocess fallback: ${err.message}`);
  } finally {
    if (isTemp && targetFile && fs.existsSync(targetFile)) {
      try { fs.unlinkSync(targetFile); } catch { /* ignore */ }
    }
  }
  return fallback;
}

async function transcribeAudioWithGroq(buffer, mimeType, apiKey) {
  if (!apiKey || !buffer?.length) return '';
  try {
    const ext = String(mimeType || '').includes('mp4') ? 'm4a' : String(mimeType || '').includes('mpeg') ? 'mp3' : 'ogg';
    const form = new FormData();
    form.append('file', new Blob([buffer], { type: mimeType || 'audio/ogg' }), `voice.${ext}`);
    form.append('model', 'whisper-large-v3-turbo');
    const resp = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}` },
      body: form,
    });
    if (!resp.ok) return '';
    const data = await resp.json();
    return stripInvisibleChars(data.text || '');
  } catch {
    return '';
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
    const spaRoutes = new Set(['/', '/index.html', '/overview', '/orders', '/po-automation', '/whatsapp', '/distributors', '/settings', '/logs']);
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

      const counts = {
        total_orders: db.prepare('SELECT COUNT(*) AS c FROM customer_orders').get().c,
        pending_orders: db.prepare("SELECT COUNT(*) AS c FROM customer_orders WHERE status = 'Pending'").get().c,
        chronic_orders: db.prepare('SELECT COUNT(*) AS c FROM customer_orders WHERE is_chronic = 1').get().c,
        due_refills_2d: db.prepare("SELECT COUNT(*) AS c FROM customer_orders WHERE is_chronic = 1 AND reminder_sent = 0 AND next_refill_date = ?").get(istDateOffset(2)).c,
        distributors: db.prepare('SELECT COUNT(*) AS c FROM distributor_master WHERE active = 1').get().c,
        offers: db.prepare('SELECT COUNT(*) AS c FROM distributor_offers').get().c,
        draft_pos: db.prepare("SELECT COUNT(*) AS c FROM po_drafts WHERE status IN ('Draft', 'Saved')").get().c,
        pending_approvals: db.prepare("SELECT COUNT(*) AS c FROM pending_approvals WHERE status = 'Pending'").get().c,
        sent_pos: db.prepare("SELECT COUNT(*) AS c FROM distributor_orders_log WHERE status = 'Sent'").get().c,
      };

      return sendJson(res, 200, {
        ok: true,
        ist_now: nowIstIso(),
        ist_today: istDateOffset(0),
        refill_target_date_2d: istDateOffset(2),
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
          samarth_version = ?, samarth_export_dir = ?, default_refill_cycle_days = ?, refill_reminder_lead_days = ?,
          ai_provider = ?, groq_api_key = ?, groq_model = ?, groq_vision_model = ?,
          gemini_api_key = ?, openai_api_key = ?, n8n_base_url = ?,
          workflow1_enabled = ?, refill_enabled = ?, workflow2_enabled = ?,
          wa_watchdog_enabled = ?, wa_cooldown_ms = ?, wa_per_recipient_cooldown_sec = ?,
          wa_hourly_limit = ?, wa_daily_limit = ?, wa_inbound_spam_limit = ?, auto_notify_status = ?,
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
        Math.max(1, Number(body.default_refill_cycle_days ?? current.default_refill_cycle_days)),
        Math.max(1, Number(body.refill_reminder_lead_days ?? current.refill_reminder_lead_days)),
        nextProvider,
        nextGroq,
        String(body.groq_model || current.groq_model || 'openai/gpt-oss-120b'),
        String(body.groq_vision_model || current.groq_vision_model || 'qwen/qwen3.8-27b'),
        nextGemini,
        nextOpenai,
        String(body.n8n_base_url ?? current.n8n_base_url),
        body.workflow1_enabled === false ? 0 : 1,
        body.refill_enabled === false ? 0 : 1,
        body.workflow2_enabled === false ? 0 : 1,
        body.wa_watchdog_enabled === false ? 0 : 1,
        Math.max(500, Number(body.wa_cooldown_ms ?? current.wa_cooldown_ms ?? 4000)),
        Math.max(1, Number(body.wa_per_recipient_cooldown_sec ?? current.wa_per_recipient_cooldown_sec ?? 15)),
        Math.max(5, Number(body.wa_hourly_limit ?? current.wa_hourly_limit ?? 40)),
        Math.max(10, Number(body.wa_daily_limit ?? current.wa_daily_limit ?? 250)),
        Math.max(2, Number(body.wa_inbound_spam_limit ?? current.wa_inbound_spam_limit ?? 6)),
        body.auto_notify_status === false ? 0 : 1,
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

    // 5. AI Extraction & PO Prep Proxy (called by n8n workflows)
    if (req.method === 'POST' && pathname === '/api/ai/extract-prescription') {
      if (!requireGatewayAuth(req)) return sendJson(res, 401, { error: 'Unauthorized gateway request' });
      const body = await readJsonBody(req);
      const result = await extractPrescriptionFromPayload(body);
      return sendJson(res, 200, { ok: true, ...result });
    }

    if (req.method === 'POST' && pathname === '/api/ai/prepare-po') {
      if (!requireGatewayAuth(req)) return sendJson(res, 401, { error: 'Unauthorized gateway request' });
      const body = await readJsonBody(req);
      const profile = getProfile(true);
      const inventoryRows = Array.isArray(body.inventory) ? body.inventory : [];
      if (inventoryRows.length === 0) {
        return sendJson(res, 400, { error: 'No inventory rows were supplied for purchase-order planning' });
      }
      const distributors = Array.isArray(body.distributors) ? body.distributors : db.prepare('SELECT * FROM distributor_master WHERE active = 1').all();
      const offers = Array.isArray(body.offers) ? body.offers : db.prepare('SELECT * FROM distributor_offers').all();
      const baselinePlan = buildOptimizedPoPlan(inventoryRows, distributors, offers);

      const hasAiKey = Boolean(profile.groq_api_key || profile.gemini_api_key || profile.openai_api_key);
      if (!hasAiKey || body.mode === 'deterministic') {
        return sendJson(res, 200, { ok: true, model_used: 'deterministic-cd-td-scheme', plan: baselinePlan });
      }

      const userPrompt = `CURRENT_IST_TIME: ${nowIstIso()}
SAMARTH_INVENTORY_ROWS (${inventoryRows.length} items):
${JSON.stringify(inventoryRows)}

DISTRIBUTOR_MASTER:
${JSON.stringify(distributors)}

DISTRIBUTOR_OFFERS (PTR, TD%, CD%, SCHEMES):
${JSON.stringify(offers)}

PRECOMPUTED_BEST_DEAL_BASELINE:
${JSON.stringify(baselinePlan)}`;

      const { parsed: plan, modelUsed } = await runStructuredAi({
        profile,
        systemPrompt: PO_PREP_SYSTEM_PROMPT,
        userText: userPrompt,
        logTag: 'AI-PO',
      });

      return sendJson(res, 200, { ok: true, model_used: modelUsed, plan });
    }

    // 6. Customer Orders Endpoints (Customer_Orders)
    if (req.method === 'GET' && pathname === '/api/orders') {
      const rows = db.prepare('SELECT * FROM customer_orders ORDER BY order_timestamp DESC LIMIT 100').all();
      return sendJson(res, 200, { ok: true, orders: rows });
    }

    if (req.method === 'GET' && pathname === '/api/orders/due-refills') {
      const daysAhead = Number(parsedUrl.searchParams.get('daysAhead') || 2);
      const targetDate = istDateOffset(daysAhead);
      const rows = db.prepare(`
        SELECT * FROM customer_orders
        WHERE is_chronic = 1
          AND reminder_sent = 0
          AND status NOT IN ('Cancelled', 'Snoozed')
          AND next_refill_date = ?
        ORDER BY order_timestamp DESC
      `).all(targetDate);
      return sendJson(res, 200, { ok: true, target_date: targetDate, count: rows.length, orders: rows });
    }

    if (req.method === 'GET' && pathname === '/api/samarth/check-stock') {
      const q = String(parsedUrl.searchParams.get('q') || '').trim();
      const matches = lookupSamarthStock(q);
      return sendJson(res, 200, { ok: true, query: q, matches });
    }

    if (req.method === 'POST' && pathname === '/api/orders/check-context') {
      if (!requireGatewayAuth(req)) return sendJson(res, 401, { error: 'Unauthorized gateway request' });
      const b = await readJsonBody(req);
      const phone = normalizePhone(b.senderPhone || '');
      const chatId = String(b.chatId || '').trim();
      const mediaHash = String(b.mediaHash || '').trim();
      const text = stripInvisibleChars(b.text || '');
      const nowMs = Date.now();

      const recentRows = db.prepare(`
        SELECT * FROM customer_orders
        WHERE (customer_phone = ? AND ? != '') OR (whatsapp_chat_id = ? AND ? != '')
        ORDER BY order_timestamp DESC LIMIT 10
      `).all(phone, phone, chatId, chatId);

      const parseOrderAgeMs = (r) => {
        const ts = new Date(r.order_timestamp).getTime();
        return Number.isFinite(ts) ? (nowMs - ts) : Infinity;
      };

      const duplicateOrder = mediaHash
        ? recentRows.find((r) => r.media_hash === mediaHash && r.status !== 'Cancelled' && parseOrderAgeMs(r) <= 120 * 60 * 1000) || null
        : null;

      const recentPendingOrder = recentRows.find((r) => r.status === 'Pending' && parseOrderAgeMs(r) <= 60 * 60 * 1000) || null;
      const hasRecentReminder = recentRows.some((r) => r.is_chronic === 1 && r.reminder_sent === 1);
      const qtyUpdate = (!b.hasMedia || Boolean(duplicateOrder)) ? parseQuantityFollowup(text) : null;

      const stockInquiryMatch = /\b(price|rate|mrp|cost|available|availability|in\s+stock|stock|check\s+qty|check\s+quantity|kitne|milega)\b/i.test(text);
      let stockMatches = [];
      if (stockInquiryMatch) {
        stockMatches = lookupSamarthStock(text);
        if (stockMatches.length === 0 && (duplicateOrder || recentPendingOrder)) {
          const refSummary = (duplicateOrder || recentPendingOrder).medicines_summary || '';
          stockMatches = lookupSamarthStock(refSummary);
        }
      }

      return sendJson(res, 200, {
        ok: true,
        known_name: cleanCustomerName(b.senderName || '', phone, chatId),
        duplicate_order: duplicateOrder,
        recent_pending_order: recentPendingOrder,
        has_recent_reminder: hasRecentReminder,
        qty_update: qtyUpdate,
        stock_matches: stockMatches,
      });
    }

    if (req.method === 'POST' && pathname === '/api/orders/update-quantity') {
      if (!requireGatewayAuth(req)) return sendJson(res, 401, { error: 'Unauthorized gateway request' });
      const b = await readJsonBody(req);
      const phone = normalizePhone(b.senderPhone || '');
      const chatId = String(b.chatId || '').trim();
      const newQty = Math.max(1, Math.min(200, Number(b.quantity || 1)));
      const newUnit = String(b.unit || '').trim().toLowerCase();

      let target = b.order_id
        ? db.prepare('SELECT * FROM customer_orders WHERE order_id = ?').get(String(b.order_id))
        : null;
      if (!target) {
        target = db.prepare(`
          SELECT * FROM customer_orders
          WHERE status = 'Pending' AND ((customer_phone = ? AND ? != '') OR (whatsapp_chat_id = ? AND ? != ''))
          ORDER BY order_timestamp DESC LIMIT 1
        `).get(phone, phone, chatId, chatId);
      }
      if (!target) return sendJson(res, 404, { ok: false, error: 'No pending order found to update' });

      let meds = [];
      try { meds = JSON.parse(target.medicines_json || '[]'); } catch { meds = []; }
      if (!Array.isArray(meds) || meds.length === 0) {
        meds = [{ name: target.medicines_summary || 'Requested item', dosage_strength: '', quantity: newQty, unit: newUnit || 'strip', frequency: 'As prescribed' }];
      } else {
        const lastIdx = meds.length - 1;
        meds[lastIdx] = {
          ...meds[lastIdx],
          quantity: newQty,
          unit: newUnit || meds[lastIdx].unit || 'strip',
        };
      }
      const summary = meds.map((m) => `${m.name}${m.dosage_strength ? ' ' + m.dosage_strength : ''} (${m.quantity || 1} ${m.unit || 'unit'})`).join(', ');
      db.prepare('UPDATE customer_orders SET medicines_json = ?, medicines_summary = ? WHERE order_id = ?')
        .run(JSON.stringify(meds), summary, target.order_id);
      logActivity('Customer_Orders', 'info', `Updated quantity on ${target.order_id} -> ${summary}`);
      const updated = db.prepare('SELECT * FROM customer_orders WHERE order_id = ?').get(target.order_id);
      return sendJson(res, 200, { ok: true, order: updated, medicines: meds });
    }

    if (req.method === 'POST' && pathname === '/api/orders') {
      if (!requireGatewayAuth(req)) return sendJson(res, 401, { error: 'Unauthorized gateway request' });
      const b = await readJsonBody(req);
      const created = createOrderRecord(b);
      return sendJson(res, 201, { ok: true, order: created });
    }

    if (req.method === 'GET' && pathname === '/api/orders/latest-by-phone') {
      const phone = normalizePhone(parsedUrl.searchParams.get('phone') || '');
      const chatId = String(parsedUrl.searchParams.get('chatId') || '').trim();
      const order = db.prepare(`
        SELECT * FROM customer_orders
        WHERE (customer_phone = ? AND ? != '') OR (whatsapp_chat_id = ? AND ? != '')
        ORDER BY order_timestamp DESC LIMIT 1
      `).get(phone, phone, chatId, chatId);
      return sendJson(res, 200, { ok: Boolean(order), order: order || null });
    }

    if (req.method === 'POST' && pathname === '/api/orders/reorder') {
      if (!requireGatewayAuth(req)) return sendJson(res, 401, { error: 'Unauthorized gateway request' });
      const b = await readJsonBody(req);
      const phone = normalizePhone(b.senderPhone);
      const chatId = String(b.chatId || '').trim();
      const prev = db.prepare(`
        SELECT * FROM customer_orders
        WHERE is_chronic = 1 AND ((customer_phone = ? AND ? != '') OR (whatsapp_chat_id = ? AND ? != ''))
        ORDER BY order_timestamp DESC LIMIT 1
      `).get(phone, phone, chatId, chatId);
      if (!prev) {
        return sendJson(res, 404, { ok: false, message: 'No previous chronic prescription found for customer' });
      }
      const cycle = Number(prev.refill_cycle_days || 30);
      const newOrderId = `ORD-${istDateOffset(0).replace(/-/g, '')}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
      db.prepare(`
        INSERT INTO customer_orders (
          order_id, order_timestamp, customer_name, customer_phone, whatsapp_chat_id,
          source_type, prescription_media_url, raw_message_text, medicines_json, medicines_summary,
          is_chronic, refill_cycle_days, next_refill_date, reminder_sent, reminder_sent_at,
          requires_pharmacist_review, status, ai_model_used
        ) VALUES (?, ?, ?, ?, ?, 'reorder_button', ?, ?, ?, ?, 1, ?, ?, 0, '', 0, 'Pending', 'quick-reply-reorder')
      `).run(
        newOrderId,
        nowIstIso(),
        prev.customer_name,
        prev.customer_phone,
        chatId || prev.whatsapp_chat_id,
        prev.prescription_media_url,
        `Refill confirmed for ${prev.order_id}`,
        prev.medicines_json,
        prev.medicines_summary,
        cycle,
        istDateOffset(cycle)
      );
      logActivity('Refill', 'success', `Created monthly reorder ${newOrderId} from ${prev.order_id}`);
      return sendJson(res, 201, { ok: true, order: db.prepare('SELECT * FROM customer_orders WHERE order_id = ?').get(newOrderId) });
    }

    if (req.method === 'POST' && pathname === '/api/orders/snooze') {
      if (!requireGatewayAuth(req)) return sendJson(res, 401, { error: 'Unauthorized gateway request' });
      const b = await readJsonBody(req);
      const phone = normalizePhone(b.senderPhone);
      const chatId = String(b.chatId || '').trim();
      const snoozeDate = istDateOffset(7);
      db.prepare(`
        UPDATE customer_orders SET next_refill_date = ?, reminder_sent = 0
        WHERE order_id = (
          SELECT order_id FROM customer_orders
          WHERE is_chronic = 1 AND ((customer_phone = ? AND ? != '') OR (whatsapp_chat_id = ? AND ? != ''))
          ORDER BY order_timestamp DESC LIMIT 1
        )
      `).run(snoozeDate, phone, phone, chatId, chatId);
      logActivity('Refill', 'info', `Snoozed refill reminder for ${phone || chatId} until ${snoozeDate}`);
      return sendJson(res, 200, { ok: true, snoozed_until: snoozeDate });
    }

    if (req.method === 'POST' && pathname === '/api/orders/cancel-by-customer') {
      if (!requireGatewayAuth(req)) return sendJson(res, 401, { error: 'Unauthorized gateway request' });
      const b = await readJsonBody(req);
      const phone = normalizePhone(b.senderPhone);
      const chatId = String(b.chatId || '').trim();
      const target = db.prepare(`
        SELECT * FROM customer_orders
        WHERE status IN ('Pending', 'Verified') AND ((customer_phone = ? AND ? != '') OR (whatsapp_chat_id = ? AND ? != ''))
        ORDER BY order_timestamp DESC LIMIT 1
      `).get(phone, phone, chatId, chatId);
      if (target) {
        db.prepare("UPDATE customer_orders SET status = 'Cancelled' WHERE order_id = ?").run(target.order_id);
        logActivity('Customer_Orders', 'warn', `Customer cancelled order ${target.order_id}`);
        return sendJson(res, 200, { ok: true, cancelled_order_id: target.order_id, order: target });
      }
      db.prepare(`
        UPDATE customer_orders SET reminder_sent = 1
        WHERE (customer_phone = ? AND ? != '') OR (whatsapp_chat_id = ? AND ? != '')
      `).run(phone, phone, chatId, chatId);
      return sendJson(res, 200, { ok: true, cancelled_order_id: null, reminders_paused: true });
    }

    if (req.method === 'POST' && pathname.startsWith('/api/orders/') && pathname.endsWith('/reminder-sent')) {
      if (!requireGatewayAuth(req)) return sendJson(res, 401, { error: 'Unauthorized gateway request' });
      const orderId = decodeURIComponent(pathname.slice('/api/orders/'.length, -'/reminder-sent'.length));
      db.prepare('UPDATE customer_orders SET reminder_sent = 1, reminder_sent_at = ? WHERE order_id = ?').run(nowIstIso(), orderId);
      return sendJson(res, 200, { ok: true, order_id: orderId });
    }

    if (req.method === 'POST' && pathname.startsWith('/api/orders/') && pathname.endsWith('/reply')) {
      const orderId = decodeURIComponent(pathname.slice('/api/orders/'.length, -'/reply'.length));
      const b = await readJsonBody(req);
      const order = db.prepare('SELECT * FROM customer_orders WHERE order_id = ?').get(orderId);
      if (!order) return sendJson(res, 404, { error: 'Order not found' });
      const msgText = String(b.message || '').trim();
      if (!msgText) return sendJson(res, 400, { error: 'Message text is required' });
      const target = order.whatsapp_chat_id || order.customer_phone;
      const sendRes = await openwa.sendText(target, msgText);
      logActivity('Customer_Orders', 'success', `Pharmacist replied to ${order.customer_name} (${orderId})`);
      return sendJson(res, 200, { ok: true, delivery: sendRes });
    }

    if (req.method === 'PATCH' && pathname.startsWith('/api/orders/')) {
      const orderId = decodeURIComponent(pathname.slice('/api/orders/'.length));
      const b = await readJsonBody(req);
      const allowed = new Set(['Pending', 'Verified', 'Dispatched', 'Completed', 'Cancelled']);
      if (!allowed.has(b.status)) return sendJson(res, 400, { error: 'Invalid status' });
      const existing = db.prepare('SELECT * FROM customer_orders WHERE order_id = ?').get(orderId);
      if (!existing) return sendJson(res, 404, { error: 'Order not found' });
      db.prepare('UPDATE customer_orders SET status = ? WHERE order_id = ?').run(b.status, orderId);
      logActivity('Customer_Orders', 'info', `Order ${orderId} updated to ${b.status}`);

      const profile = getProfile(true);
      const shouldNotify = (b.notify !== false) && profile?.auto_notify_status && existing.status !== b.status && b.status !== 'Pending';
      if (shouldNotify && openwa.isLive()) {
        const displayName = cleanCustomerName(existing.customer_name, existing.customer_phone, existing.whatsapp_chat_id);
        const greeting = displayName ? `Hello ${displayName}` : 'Hello';
        const statusNotes = {
          Verified: `*Prescription Verified - Order ${orderId}*\n${greeting}, our pharmacist at *${profile.store_name}* has verified your medicines (${existing.medicines_summary}). Your order is now being packed.`,
          Dispatched: `*Order Ready / Dispatched - Order ${orderId}*\n${greeting}, your medicines (${existing.medicines_summary}) from *${profile.store_name}* are ready for pickup / out for delivery.`,
          Completed: `*Order Completed - Order ${orderId}*\nThank you for ordering with *${profile.store_name}*${displayName ? `, ${displayName}` : ''}. Reply *STATUS* anytime or message us when you need refills.`,
          Cancelled: `*Order Cancelled - Order ${orderId}*\n${greeting}, your order at *${profile.store_name}* has been cancelled. Message us anytime to place a new order.`,
        };
        const notice = statusNotes[b.status];
        const target = existing.whatsapp_chat_id || existing.customer_phone;
        if (notice && target) {
          openwa.sendText(target, notice).catch((err) => logActivity('OpenWA', 'warn', `Status notify failed: ${err.message}`));
        }
      }
      return sendJson(res, 200, { ok: true, order: db.prepare('SELECT * FROM customer_orders WHERE order_id = ?').get(orderId) });
    }

    // 7. Distributor Master Endpoints
    if (req.method === 'GET' && pathname === '/api/distributors') {
      const rows = db.prepare('SELECT * FROM distributor_master ORDER BY distributor_id ASC').all();
      return sendJson(res, 200, { ok: true, distributors: rows });
    }

    if (req.method === 'POST' && pathname === '/api/distributors') {
      const b = await readJsonBody(req);
      const id = b.distributor_id || `DIST-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
      db.prepare(`
        INSERT INTO distributor_master (distributor_id, distributor_name, whatsapp_number, email, gstin, payment_terms, lead_time_days, active)
        VALUES (?, ?, ?, ?, ?, ?, ?, 1)
        ON CONFLICT(distributor_id) DO UPDATE SET
          distributor_name = excluded.distributor_name,
          whatsapp_number = excluded.whatsapp_number,
          email = excluded.email,
          gstin = excluded.gstin,
          payment_terms = excluded.payment_terms,
          lead_time_days = excluded.lead_time_days,
          active = excluded.active
      `).run(
        id,
        String(b.distributor_name || '').trim(),
        normalizePhone(b.whatsapp_number),
        String(b.email || '').trim(),
        String(b.gstin || '').trim(),
        String(b.payment_terms || 'Net 30 Days'),
        Number(b.lead_time_days || 1)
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
      const distributorName = String(b.distributor_name || '').trim();
      const medicineName = String(b.medicine_name || '').trim();
      if (!distributorName || !medicineName) {
        return sendJson(res, 400, { error: 'distributor_name and medicine_name are required' });
      }
      const scheme = parseSchemeSpec(b.scheme, b.scheme_buy, b.scheme_free, b.scheme_pct);
      const distRow = db.prepare('SELECT distributor_id FROM distributor_master WHERE LOWER(distributor_name) = LOWER(?)').get(distributorName);
      const offerId = b.offer_id || `OFF-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
      const rawAvail = b.available_qty !== undefined && b.available_qty !== '' && b.available_qty !== null ? Number(b.available_qty) : -1;
      const availQty = Number.isFinite(rawAvail) ? Math.floor(rawAvail) : -1;
      const inStock = (b.in_stock === false || b.in_stock === 0 || b.in_stock === '0' || availQty === 0) ? 0 : 1;
      db.prepare(`
        INSERT INTO distributor_offers (
          offer_id, distributor_id, distributor_name, item_code, medicine_name, pack_size,
          mrp, ptr_rate, td_pct, cd_pct, scheme_buy, scheme_free, scheme_pct, in_stock, available_qty, notes, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
          notes = excluded.notes,
          updated_at = excluded.updated_at
      `).run(
        offerId,
        distRow ? distRow.distributor_id : String(b.distributor_id || ''),
        distributorName,
        String(b.item_code || '').trim(),
        medicineName,
        String(b.pack_size || '').trim(),
        round2(b.mrp || 0),
        round2(b.ptr_rate || 0),
        clampPct(b.td_pct),
        clampPct(b.cd_pct),
        scheme.scheme_buy,
        scheme.scheme_free,
        round2(scheme.scheme_pct),
        inStock,
        availQty,
        String(b.notes || '').trim(),
        nowIstIso()
      );
      logActivity('Distributor_Offers', 'info', `Saved quote for ${medicineName} from ${distributorName}`);
      return sendJson(res, 201, { ok: true, offer: db.prepare('SELECT * FROM distributor_offers WHERE offer_id = ?').get(offerId) });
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
      const row = db.prepare('SELECT * FROM po_drafts WHERE draft_id = ?').get(draftId);
      if (!row) return sendJson(res, 404, { error: 'Draft PO not found' });
      const plan = JSON.parse(row.plan_json || '{}');
      const onlyDist = String(b.distributor_name || '').trim().toLowerCase();
      const dists = (plan.distributors || []).filter((d) => !onlyDist || d.distributor_name.toLowerCase() === onlyDist);
      if (dists.length === 0) return sendJson(res, 400, { error: 'No matching distributor group in draft' });

      const dispatched = [];
      for (const dist of dists) {
        if (!dist.whatsapp_number) {
          throw new GatewayError(`Distributor ${dist.distributor_name} has no WhatsApp number in Distributor Master`, 400, 'NO_WHATSAPP');
        }
        const poId = `PO-${istDateOffset(0).replace(/-/g, '')}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
        const csvFilename = `${poId}.csv`;
        const csvContent = buildPharmarackCsv(plan, dist.distributor_name);
        fs.writeFileSync(path.join(PO_EXPORT_DIR, csvFilename), csvContent, 'utf8');
        const poCsvUrl = `http://localhost:${PORT}/api/po-sheets/${csvFilename}`;
        const lines = [
          `*PURCHASE ORDER (${poId})*`,
          `From: ${getProfile(false)?.store_name || 'Samarth Pharmacy'}`,
          `Distributor: ${dist.distributor_name}`,
          '',
          ...(dist.items || []).map((it) => `- ${it.medicine_name} (${it.pack_size || '-'}) x *${it.order_qty}* | PTR Rs.${it.ptr_rate} | TD ${it.td_pct}% CD ${it.cd_pct}% | Scheme: ${it.scheme}`),
          '',
          `Est. Net Total: *Rs.${dist.estimated_total_inr}*`,
        ];
        await openwa.sendText(dist.whatsapp_number, lines.join('\n'), { source: 'DraftPO-Dispatch' });
        db.prepare(`
          INSERT INTO distributor_orders_log (
            po_id, batch_run_id, created_at, approved_at, dispatched_at,
            distributor_id, distributor_name, distributor_whatsapp, distributor_email,
            items_json, total_items, total_units, estimated_total_inr,
            dispatch_channel, po_csv_url, status, approved_by
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'OpenWA', ?, 'Sent', 'Admin Panel')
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
          poCsvUrl
        );
        dispatched.push({ po_id: poId, distributor_name: dist.distributor_name });
      }
      db.prepare("UPDATE po_drafts SET status = 'Dispatched', updated_at = ? WHERE draft_id = ?").run(nowIstIso(), draftId);
      logActivity('DraftPO-Dispatch', 'success', `Dispatched ${dispatched.length} PO(s) from ${draftId} via WhatsApp`);
      return sendJson(res, 200, { ok: true, dispatched });
    }

    if (req.method === 'PATCH' && pathname.startsWith('/api/po-drafts/')) {
      const draftId = decodeURIComponent(pathname.slice('/api/po-drafts/'.length));
      const row = db.prepare('SELECT * FROM po_drafts WHERE draft_id = ?').get(draftId);
      if (!row) return sendJson(res, 404, { error: 'Draft PO not found' });
      const b = await readJsonBody(req);
      const allowedStatuses = new Set(['Draft', 'Saved', 'Exported_Pharmarack', 'Dispatched', 'Cancelled']);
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

    if (req.method === 'POST' && pathname === '/api/workflows/refill-run') {
      let n8nResp = null;
      let mode = 'native';
      try {
        n8nResp = await forwardToN8n('/webhook/refill-run', { triggered_at: nowIstIso(), source: 'admin-panel' });
        mode = 'n8n';
      } catch {
        n8nResp = await processDueRefillsNative();
      }
      logActivity('Workflow1-Refill', 'info', `Refill Check executed (${mode})`);
      return sendJson(res, 200, { ok: true, mode, result: n8nResp });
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

      // Forward to n8n optionally without failing local Draft PO creation when Docker/n8n is offline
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

      logActivity('Workflow2', 'success', `Processed ${filename} -> Draft ${draft.draft_id} (${plan.low_stock_items_count} low-stock items, saved Rs.${plan.total_savings_inr}; n8n=${n8nForwarded ? 'forwarded' : 'offline'})`);
      return sendJson(res, 200, { ok: true, filename, draft, plan, n8n_forwarded: n8nForwarded, n8n: n8nResponse });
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
  if (!startupProfile.groq_api_key && !startupProfile.gemini_api_key && !startupProfile.openai_api_key) {
    console.warn('No AI provider key configured. Prescription extraction and PO planning stay disabled until a key is added in Settings.');
  }
  if (startupProfile.needs_setup) {
    console.warn('Business profile is incomplete. Open the Admin Panel > Settings and enter the pharmacy details.');
  }
  if (process.env.OPENWA_AUTO_START === 'true') {
    openwa.start().catch((err) => console.error('OpenWA auto-start error:', err.message));
  }
  const folderWatchTimer = setInterval(() => {
    scanSamarthExportFolder({ force: false }).catch((err) => logActivity('SamarthFolderWatch', 'warn', err.message));
  }, 30000);
  folderWatchTimer.unref();

  let lastRefillScheduleDate = '';
  let lastEveningScanDate = '';
  const dailyScheduleTimer = setInterval(() => {
    try {
      const istNow = new Date(Date.now() + 330 * 60 * 1000);
      const today = istNow.toISOString().slice(0, 10);
      const hour = istNow.getUTCHours();
      const profile = getProfile(true) || {};
      if (hour === 10 && profile.refill_enabled && lastRefillScheduleDate !== today) {
        lastRefillScheduleDate = today;
        processDueRefillsNative().catch((err) => logActivity('Workflow1-Refill', 'warn', err.message));
      }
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
