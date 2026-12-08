'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');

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
class OpenWAManager {
  constructor() {
    this.client = null;
    this.startPromise = null;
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
    const sessionFile = path.join(WA_SESSION_DIR, `${SESSION_ID}.data.json`);
    if (fs.existsSync(sessionFile)) {
      fs.unlinkSync(sessionFile);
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

  captureQr(qrPayload) {
    if (!qrPayload || typeof qrPayload !== 'string') return;
    if (qrPayload === 'QR_CODE_SUCCESS' || qrPayload === 'MULTI_DEVICE_DETECTED') return;
    this.state.status = 'QR_READY';
    this.state.qrUpdatedAt = nowIstIso();
    if (qrPayload.startsWith('data:image/')) {
      this.state.qrDataUrl = qrPayload;
      this.state.qrSvg = null;
      this.state.qrRaw = null;
    } else {
      this.state.qrRaw = qrPayload;
      this.state.qrSvg = qrStringToSvg(qrPayload);
      this.state.qrDataUrl = null;
    }
    logActivity('OpenWA', 'info', 'WhatsApp QR code ready for scanning');
  }

  async start() {
    this.desiredActive = true;
    if (this.client) return this.state;
    if (this.startPromise) return this.startPromise;

    this.state.status = 'STARTING';
    this.state.lastError = null;
    this.startWatchdog();
    logActivity('OpenWA', 'info', `Starting @open-wa/wa-automate session "${SESSION_ID}"`);

    this.startPromise = (async () => {
      try {
        const wa = require('@open-wa/wa-automate');
        const self = this;

        if (typeof wa.setCliOutputSink === 'function') {
          wa.setCliOutputSink({
            write(entry) {
              if (entry?.level === 'error') {
                self.state.lastError = entry.message;
                logActivity('OpenWA', 'error', entry.message || 'OpenWA error');
              }
            },
            status(update) {
              if (update?.phase === 'auth.qr' && update.detail) self.captureQr(update.detail);
              if (update?.phase === 'client.ready') {
                self.state.status = 'CONNECTED';
                self.state.watchdog.health = 'HEALTHY';
                self.state.qrRaw = null;
                self.state.qrSvg = null;
                self.state.qrDataUrl = null;
              }
            },
            qr(payload) {
              if (payload?.qr) self.captureQr(payload.qr);
            },
          });
        }

        if (wa.ev && typeof wa.ev.on === 'function') {
          wa.ev.removeAllListeners(`qr.${SESSION_ID}`);
          wa.ev.on(`qr.${SESSION_ID}`, (qr) => self.captureQr(qr));
          wa.ev.on('qr.**', (qr) => self.captureQr(qr));
        }

        const chromeMac = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
        const createOpts = {
          sessionId: SESSION_ID,
          sessionDataPath: WA_SESSION_DIR,
          multiDevice: true,
          headless: process.env.OPENWA_HEADLESS !== 'false',
          useChrome: true,
          executablePath: fs.existsSync(chromeMac) ? chromeMac : undefined,
          qrTimeout: 0,
          authTimeout: 0,
          disableSpins: true,
          popup: false,
          logConsole: false,
          qrLogSkip: true,
          killProcessOnBrowserClose: true,
          chromiumArgs: ['--no-sandbox', '--disable-setuid-sandbox'],
        };

        const client = await wa.create(createOpts);
        if (!this.desiredActive) {
          await client.kill().catch(() => {});
          this.state.status = 'STOPPED';
          return this.state;
        }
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
        this.state.status = 'ERROR';
        this.state.lastError = err.message;
        this.state.watchdog.health = 'RECOVERING';
        logActivity('OpenWA', 'error', `OpenWA startup failed: ${err.message}`);
        throw err;
      } finally {
        this.startPromise = null;
      }
    })();

    return this.startPromise;
  }

  async stop(clearDesired = true) {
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
    this.state.status = 'STOPPED';
    this.state.qrRaw = null;
    this.state.qrSvg = null;
    this.state.qrDataUrl = null;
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
      let hasMedia = !isVoiceOrAudio && !isSticker && Boolean(msg.isMedia || msg.mimetype || msg.type === 'image');
      const rawMsgText = (hasMedia || isVoiceOrAudio || isSticker)
        ? (msg.caption || msg.selectedButtonId || '')
        : (msg.caption || msg.body || msg.selectedButtonId || msg.text || '');
      let text = /^(?:data:image\/|\/9j\/|iVBOR|R0lGOD|UklGR)/i.test(String(rawMsgText || '').trim())
        ? ''
        : stripInvisibleChars(rawMsgText);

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

      await forwardToN8n('/webhook/openwa-incoming', payload);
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

const PO_PREP_SYSTEM_PROMPT = `You are an autonomous Pharmacy Inventory & Procurement Planner integrating with Samarth Pharmacy Software.
Given (1) parsed inventory rows exported from Samarth Software and (2) the pharmacy's Distributor_Master directory, generate optimal Purchase Orders grouped strictly by distributor.

PROCUREMENT RULES:
1. Filter OUT any item where current_stock > min_reorder_level (keep ONLY items where current_stock <= min_reorder_level).
2. For each qualifying low-stock item, compute optimal "order_qty" using recent sales velocity:
   - Target 21 days of stock cover: target_stock = max(min_reorder_level * 2, ceil(avg_daily_sales * 21))
   - If avg_daily_sales is 0 or missing, derive it from sales_last_30d / 30.
   - order_qty = max(1, target_stock - current_stock)
3. Match each item's "distributor_name" against the provided Distributor_Master list (case-insensitive trim). Populate "distributor_id", "whatsapp_number", and "email" from Distributor_Master. If no match exists, set "distributor_id": "UNMAPPED" and add a warning.
4. Compute "estimated_line_cost" = round(order_qty * ptr_rate, 2) and distributor "estimated_total_inr".
5. Output ONLY a single valid JSON object matching the schema below. Do NOT include markdown fences or extra prose.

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
          "estimated_line_cost": number,
          "rationale": "string"
        }
      ]
    }
  ]
}`;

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

      return sendJson(res, 200, { ok: true, model_used: modelUsed, extracted });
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

      const userPrompt = `CURRENT_IST_TIME: ${nowIstIso()}
SAMARTH_INVENTORY_ROWS (${inventoryRows.length} items):
${JSON.stringify(inventoryRows)}

DISTRIBUTOR_MASTER:
${JSON.stringify(distributors)}`;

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
      const phone = normalizePhone(b.customer_phone);
      if (!phone) return sendJson(res, 400, { error: 'customer_phone is required for every order' });

      const allowedStatuses = new Set(['Pending', 'Verified', 'Dispatched', 'Completed', 'Cancelled']);
      const status = allowedStatuses.has(String(b.status)) ? String(b.status) : 'Pending';

      let medicines;
      try {
        medicines = typeof b.medicines_json === 'string' ? JSON.parse(b.medicines_json || '[]') : (b.medicines_json || []);
      } catch {
        return sendJson(res, 400, { error: 'medicines_json must be valid JSON' });
      }
      if (!Array.isArray(medicines) || medicines.length === 0) {
        return sendJson(res, 400, { error: 'An order needs at least one medicine' });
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
          return sendJson(res, 409, { error: `Order ${orderId} already exists` });
        }
        throw err;
      }
      logActivity('Customer_Orders', 'success', `Logged order ${orderId} for ${cleanName}`, { orderId });
      const created = db.prepare('SELECT * FROM customer_orders WHERE order_id = ?').get(orderId);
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
      const n8nResp = await forwardToN8n('/webhook/refill-run', { triggered_at: nowIstIso(), source: 'admin-panel' });
      logActivity('Workflow1-Refill', 'info', 'Manual 10:00 AM Refill Check executed');
      return sendJson(res, 200, { ok: true, n8n: n8nResp });
    }

    if (req.method === 'POST' && pathname === '/api/workflows/po-upload') {
      const b = await readJsonBody(req);
      const csvText = String(b.csv_text || '');
      const filename = safeFileName(b.filename || '') || 'samarth_export.csv';

      const dataLines = csvText.split(/\r?\n/).filter((l) => l.trim());
      if (dataLines.length === 0) {
        return sendJson(res, 400, { error: 'Upload a Samarth inventory CSV export. The file is empty.' });
      }
      const headers = parseCsvLine(dataLines[0]).map((h) => h.toLowerCase());
      const requiredColumns = ['medicine_name', 'current_stock', 'min_reorder_level'];
      const missingColumns = requiredColumns.filter((c) => !headers.includes(c));
      if (missingColumns.length > 0) {
        return sendJson(res, 400, { error: `CSV is missing required column(s): ${missingColumns.join(', ')}` });
      }
      if (dataLines.length < 2) {
        return sendJson(res, 400, { error: 'CSV contains a header but no inventory rows' });
      }

      fs.writeFileSync(LATEST_EXPORT_PATH, csvText, 'utf8');

      // Send as multipart/form-data binary "data" so n8n's Extract from File node parses CSV directly
      const form = new FormData();
      form.append('data', new Blob([csvText], { type: 'text/csv' }), filename);
      form.append('source', 'samarth-admin-panel');
      const resp = await fetch(`${N8N_BASE_URL}/webhook/samarth-inventory-export`, {
        method: 'POST',
        body: form,
      });
      const respText = await resp.text();
      let parsed = respText;
      try { parsed = JSON.parse(respText); } catch { /* plain text */ }
      if (!resp.ok) throw new Error(`n8n Workflow 2 error (${resp.status}): ${respText}`);
      logActivity('Workflow2', 'info', `Triggered Samarth PO workflow with ${filename}`);
      return sendJson(res, 200, { ok: true, filename, n8n: parsed });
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
