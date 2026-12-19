'use strict';

const fs = require('node:fs');
const path = require('node:path');

const ROOT_DIR = path.resolve(__dirname, '..');
const DATA_DIR = path.resolve(process.env.SAMARTH_DATA_DIR || path.join(ROOT_DIR, 'data'));
const MEDIA_DIR = path.join(DATA_DIR, 'media');
const PO_EXPORT_DIR = path.join(DATA_DIR, 'po_sheets');
const INVOICE_EXPORT_DIR = path.join(DATA_DIR, 'purchase_invoices');
const WA_SESSION_DIR = path.join(DATA_DIR, 'wa-sessions');
const LATEST_EXPORT_PATH = path.join(DATA_DIR, 'latest_samarth_export.csv');

for (const dir of [DATA_DIR, MEDIA_DIR, PO_EXPORT_DIR, INVOICE_EXPORT_DIR, WA_SESSION_DIR]) {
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
const HOST = process.env.GATEWAY_HOST || '::';
const N8N_BASE_URL = (process.env.N8N_BASE_URL || `http://localhost:${process.env.N8N_PORT || 5679}`).replace(/\/$/, '');
const SESSION_ID = process.env.OPENWA_SESSION_ID || 'samarth-pharmacy-wa';
const WEAK_GATEWAY_SECRETS = new Set(['samarth-local-dev-secret', 'changeme', 'change-me', 'secret', 'password', 'test', 'dev', 'admin']);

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

function nowIstIso() {
  const ist = new Date(Date.now() + 330 * 60 * 1000);
  return ist.toISOString().replace('Z', '+05:30');
}

function istDateOffset(days = 0) {
  const ist = new Date(Date.now() + 330 * 60 * 1000 + days * 86400 * 1000);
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

module.exports = {
  ROOT_DIR,
  DATA_DIR,
  MEDIA_DIR,
  PO_EXPORT_DIR,
  INVOICE_EXPORT_DIR,
  WA_SESSION_DIR,
  LATEST_EXPORT_PATH,
  PORT,
  HOST,
  N8N_BASE_URL,
  SESSION_ID,
  GATEWAY_SECRET,
  GatewayError,
  nowIstIso,
  istDateOffset,
  normalizePhone,
  toChatId,
  safeFileName,
  stripInvisibleChars,
};
