'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const {
  ROOT_DIR,
  MEDIA_DIR,
  PO_EXPORT_DIR,
  LATEST_EXPORT_PATH,
  PORT,
  N8N_BASE_URL,
  GATEWAY_SECRET,
  GatewayError,
  nowIstIso,
  istDateOffset,
  normalizePhone,
  safeFileName,
} = require('./config');
const { db, logActivity, getProfile } = require('./db');
const pharmarack = require('./pharmarack');
const {
  formatInvoiceRowForApi,
  ingestInvoiceSpreadsheet,
  getInvoiceCsvText,
  approveAndExportInvoice,
  resolveDistributorForInvoice,
  callSamarthAgent,
  isSamarthAgentConnError,
  logSamarthMappingResult,
  notifyOwnerOfInwardCompleted,
  notifyOwnerOfInwardFailed,
  ensureSamarthMastersForInvoice,
  runSamarthAutomatorForInvoice,
  buildSamarthMasterPlan,
  enrichSamarthMasterPlanWithPharmarack,
  testGmailConnection,
  syncGmailInvoices,
  handleOwnerInvoiceCommand,
} = require('./invoices');
const {
  round2,
  clampPct,
  normalizeMedKey,
  parseSpreadsheetInput,
  parseCsvRecords,
  parseSchemeSpec,
  computeOfferEffectiveCost,
  buildOptimizedPoPlan,
  recalculateDraftPlan,
  buildPharmarackCsv,
  buildDraftXlsxBuffer,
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
  handleOwnerWhatsAppCommand,
} = require('./procurement');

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

/**
 * Stream a file to the response with an error handler attached.
 * `fs.existsSync()` followed by `createReadStream()` has a race: if the file
 * disappears in between, the stream emits 'error' with no listener, which escapes
 * the request try/catch (streams are async) and trips uncaughtException — killing
 * the gateway and the WhatsApp session with it.
 */
function pipeFile(res, filePath, headers) {
  const stream = fs.createReadStream(filePath);
  const fail = () => {
    if (!res.headersSent) {
      try { res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' }); } catch { /* headers already out */ }
    }
    try { res.end(JSON.stringify({ ok: false, error: 'File is no longer available', code: 'FILE_ERROR' })); } catch { /* closed */ }
  };
  stream.on('error', fail);
  res.on('close', () => stream.destroy());
  try {
    res.writeHead(200, headers);
  } catch (err) {
    stream.destroy();
    return;
  }
  stream.pipe(res);
}

function readRawBody(req, maxBytes = 15 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      // Stop reading rather than killing the socket outright, so the caller can
      // still send a proper 413 before the connection is torn down.
      req.pause();
      reject(err);
    };
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        fail(new GatewayError('Payload too large', 413, 'PAYLOAD_TOO_LARGE'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    });
    req.on('error', (err) => fail(err));
  });
}

async function readJsonBody(req) {
  const buf = await readRawBody(req);
  const str = buf.toString('utf8').trim();
  if (!str) return {};
  try {
    return JSON.parse(str);
  } catch {
    // A malformed body is a client mistake, not a server fault.
    throw new GatewayError('Request body is not valid JSON', 400, 'BAD_JSON');
  }
}

/** True only for this machine — never the LAN. */
function isLoopbackOnly(req) {
  const ip = String(req.socket?.remoteAddress || '');
  return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
}

/**
 * Decide whether a request may proceed WITHOUT presenting the shared secret.
 *
 * Pure on purpose: the rule decides who can read supplier data and dispatch
 * WhatsApp POs, so it is unit-tested directly rather than only through the
 * HTTP surface. Only this machine qualifies — a LAN address is never trusted
 * for its own sake, because docker-compose.yml requires GATEWAY_API_SECRET and
 * n8n sends it in the x-samarth-secret header (accepted regardless of source).
 */
function isTrustedLocalRequest({ remoteAddress, origin, port = PORT }) {
  const ip = String(remoteAddress || '');
  const isLoopback = ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
  if (!isLoopback) return false;
  const o = String(origin || '');
  if (!o) return true;
  return o === `http://localhost:${port}` || o === `http://127.0.0.1:${port}`;
}

function requireGatewayAuth(req) {
  const header = req.headers['x-samarth-secret'];
  if (header === GATEWAY_SECRET) return true;
  return isTrustedLocalRequest({
    remoteAddress: req.socket?.remoteAddress,
    origin: req.headers.origin,
    port: PORT,
  });
}

function execCmd(bin, args, timeoutMs = 15000) {
  return new Promise((resolve) => {
    execFile(bin, args, { timeout: timeoutMs }, (err, stdout, stderr) => {
      resolve({ ok: !err, stdout: String(stdout || '').trim(), stderr: String(stderr || '').trim() });
    });
  });
}

let n8nHealthCache = { checkedAt: 0, online: false, workflows: [] };
async function getCachedN8nHealth() {
  const now = Date.now();
  if (now - n8nHealthCache.checkedAt < 60_000) return n8nHealthCache;
  let online = false;
  let workflows = [];
  try {
    const hz = await fetch(`${N8N_BASE_URL}/healthz`, { signal: AbortSignal.timeout(800) });
    online = hz.ok;
  } catch { online = false; }
  if (online) {
    const listRes = await execCmd('docker', ['exec', 'samarth_pharmacy_n8n', 'n8n', 'list:workflow']);
    if (listRes.ok && listRes.stdout) {
      workflows = listRes.stdout.split(/\r?\n/).filter((l) => l.includes('|')).map((line) => {
        const [id, name] = line.split('|');
        return { id: id?.trim(), name: name?.trim() };
      });
    }
  }
  n8nHealthCache = { checkedAt: now, online, workflows };
  return n8nHealthCache;
}

function createRequestHandler({ openwa }) {
  return async function handleRequest(req, res) {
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

    // Every /api/* route requires auth — including prescription images and PO CSVs.
    // Those two were previously exempt, which exposed PHI and supplier pricing to
    // anyone who could reach the port. The admin panel still works because same-origin
    // GETs (img tags, download links) carry no Origin header and come from loopback.
    if (pathname.startsWith('/api/') && !requireGatewayAuth(req)) {
      return sendJson(res, 401, { ok: false, error: 'Unauthorized request', code: 'UNAUTHORIZED' });
    }

    try {
      // 1. Admin Panel UI & SPA Client Routes
      const spaRoutes = new Set(['/', '/index.html', '/overview', '/po-automation', '/invoices', '/whatsapp', '/distributors', '/settings', '/logs']);
      if (req.method === 'GET' && spaRoutes.has(pathname)) {
        const htmlPath = path.join(ROOT_DIR, 'index.html');
        if (!fs.existsSync(htmlPath)) return sendJson(res, 404, { error: 'index.html not found' });
        return pipeFile(res, htmlPath, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate',
          Pragma: 'no-cache',
          Expires: '0',
        });
      }

      // 2. Media & PO CSV File Serving
      if (req.method === 'GET' && pathname.startsWith('/api/media/')) {
        const safe = safeFileName(pathname.slice('/api/media/'.length));
        if (!safe) return sendJson(res, 400, { error: 'Invalid media ID' });
        const filePath = path.join(MEDIA_DIR, safe);
        if (!fs.existsSync(filePath)) return sendJson(res, 404, { error: 'Media not found' });
        const ext = path.extname(safe).toLowerCase();
        const mime = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : ext === '.pdf' ? 'application/pdf' : 'image/jpeg';
        return pipeFile(res, filePath, { 'Content-Type': mime, 'Cache-Control': 'private, max-age=300' });
      }

      if (req.method === 'GET' && pathname.startsWith('/api/po-sheets/')) {
        const safe = safeFileName(pathname.slice('/api/po-sheets/'.length));
        if (!safe) return sendJson(res, 400, { error: 'Invalid sheet filename' });
        const filePath = path.join(PO_EXPORT_DIR, safe);
        if (!fs.existsSync(filePath)) return sendJson(res, 404, { error: 'PO sheet not found' });
        return pipeFile(res, filePath, {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': `attachment; filename="${safe}"`,
        });
      }

      // 3. Health & Config
      if (req.method === 'GET' && pathname === '/api/health') {
        const { online: n8nOnline, workflows: n8nWorkflows } = await getCachedN8nHealth();

        const draftAgg = db.prepare('SELECT COALESCE(SUM(total_savings_inr), 0) AS total_savings_inr, COALESCE(SUM(net_total_inr), 0) AS total_net_inr FROM po_drafts').get();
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
          pending_invoices: db.prepare("SELECT COUNT(*) AS c FROM purchase_invoices WHERE status = 'Pending'").get().c,
          exported_invoices: db.prepare("SELECT COUNT(*) AS c FROM purchase_invoices WHERE status = 'Exported'").get().c,
          imported_invoices: db.prepare("SELECT COUNT(*) AS c FROM purchase_invoices WHERE status = 'Imported'").get().c,
          total_savings_inr: round2(draftAgg?.total_savings_inr || 0),
          total_profit_inr: totalProfitInr,
        };

        let uiVersion = '';
        try {
          uiVersion = String(Math.round(fs.statSync(path.join(ROOT_DIR, 'index.html')).mtimeMs));
        } catch { /* ignore */ }

        return sendJson(res, 200, {
          ok: true,
          ui_version: uiVersion,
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

      // Hands the shared secret to the Chrome extension. Loopback only — a device on
      // the LAN must never be able to read the master secret with a single request.
      if (req.method === 'GET' && pathname === '/api/config/extension-secret') {
        if (!isLoopbackOnly(req)) return sendJson(res, 401, { ok: false, error: 'Local access only', code: 'NOT_LOOPBACK' });
        const origin = String(req.headers.origin || '');
        if (origin && origin !== `http://localhost:${PORT}` && origin !== `http://127.0.0.1:${PORT}` && !origin.startsWith('chrome-extension://')) {
          return sendJson(res, 403, { ok: false, error: 'Origin not allowed', code: 'BAD_ORIGIN' });
        }
        return sendJson(res, 200, { ok: true, gateway_secret: GATEWAY_SECRET, gateway_url: `http://localhost:${PORT}` });
      }

      if (req.method === 'PUT' && pathname === '/api/config') {
        const body = await readJsonBody(req);
        const current = getProfile(true);
        const nextGroq = body.groq_api_key && !String(body.groq_api_key).startsWith('••••') ? String(body.groq_api_key).trim() : current.groq_api_key;
        const nextGemini = body.gemini_api_key && !String(body.gemini_api_key).startsWith('••••') ? String(body.gemini_api_key).trim() : current.gemini_api_key;
        const nextOpenai = body.openai_api_key && !String(body.openai_api_key).startsWith('••••') ? String(body.openai_api_key).trim() : current.openai_api_key;
        const nextGmailPass = body.gmail_app_password !== undefined && !String(body.gmail_app_password).startsWith('••••')
          ? String(body.gmail_app_password).replace(/\s+/g, '').trim()
          : current.gmail_app_password;
        const allowedProviders = new Set(['groq', 'gemini', 'openai']);
        const nextProvider = allowedProviders.has(body.ai_provider) ? body.ai_provider : current.ai_provider;

        db.prepare(`
          UPDATE business_profile SET
            store_name = ?, owner_name = ?, owner_whatsapp = ?, drug_license_no = ?, gstin = ?, address = ?,
            samarth_version = ?, samarth_export_dir = ?, samarth_import_dir = ?,
            gmail_email = ?, gmail_app_password = ?, gmail_imap_host = ?, gmail_imap_port = ?, gmail_sync_enabled = ?,
            ai_provider = ?, groq_api_key = ?, groq_model = ?, groq_vision_model = ?,
            gemini_api_key = ?, openai_api_key = ?, n8n_base_url = ?,
            workflow2_enabled = ?, auto_dispatch_po = ?, auto_unlock_schemes = ?,
            only_mapped_distributors = ?, restrict_to_configured_distributors = ?, pharmarack_login_phone = ?,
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
          String(body.samarth_import_dir ?? current.samarth_import_dir ?? '').trim(),
          String(body.gmail_email ?? current.gmail_email ?? '').trim(),
          nextGmailPass,
          String(body.gmail_imap_host ?? current.gmail_imap_host ?? 'imap.gmail.com').trim() || 'imap.gmail.com',
          Math.max(1, Number(body.gmail_imap_port ?? current.gmail_imap_port ?? 993)),
          body.gmail_sync_enabled !== undefined ? (body.gmail_sync_enabled ? 1 : 0) : (current.gmail_sync_enabled ? 1 : 0),
          nextProvider,
          nextGroq,
          String(body.groq_model || current.groq_model || 'openai/gpt-oss-120b'),
          String(body.groq_vision_model || current.groq_vision_model || 'qwen/qwen3.8-27b'),
          nextGemini,
          nextOpenai,
          String(body.n8n_base_url ?? current.n8n_base_url),
          body.workflow2_enabled !== undefined ? (body.workflow2_enabled ? 1 : 0) : (current.workflow2_enabled ? 1 : 0),
          body.auto_dispatch_po !== undefined ? (body.auto_dispatch_po ? 1 : 0) : (current.auto_dispatch_po ? 1 : 0),
          body.auto_unlock_schemes !== undefined ? (body.auto_unlock_schemes ? 1 : 0) : (current.auto_unlock_schemes ? 1 : 0),
          body.only_mapped_distributors !== undefined ? (body.only_mapped_distributors ? 1 : 0) : (current.only_mapped_distributors ? 1 : 0),
          body.restrict_to_configured_distributors !== undefined ? (body.restrict_to_configured_distributors ? 1 : 0) : (current.restrict_to_configured_distributors ? 1 : 0),
          normalizePhone(body.pharmarack_login_phone ?? current.pharmarack_login_phone),
          body.wa_watchdog_enabled !== undefined ? (body.wa_watchdog_enabled ? 1 : 0) : (current.wa_watchdog_enabled ? 1 : 0),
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

      // 4. WhatsApp Session, Watchdog & Messaging Endpoints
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
        openwa.start({ manual: true }).catch(() => { /* tracked in openwa.state */ });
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
      if (req.method === 'POST' && pathname === '/api/wa/owner-command') {
        if (!requireGatewayAuth(req)) return sendJson(res, 401, { error: 'Unauthorized gateway request' });
        const body = await readJsonBody(req);
        const invCmd = await handleOwnerInvoiceCommand(openwa, {
          text: body.text || '',
          replyTarget: body.reply_target || '',
        });
        if (invCmd && invCmd.handled) return sendJson(res, 200, { ok: true, ...invCmd });
        const result = await handleOwnerWhatsAppCommand(openwa, {
          text: body.text || '',
          senderPhone: body.sender_phone || '',
          replyTarget: body.reply_target || '',
        });
        return sendJson(res, 200, { ok: true, ...result });
      }

      // 4b. Purchase Invoices & Gmail Auto-Import
      if (req.method === 'GET' && pathname === '/api/invoices') {
        const statusFilter = String(parsedUrl.searchParams.get('status') || '').trim();
        const rows = statusFilter
          ? db.prepare('SELECT * FROM purchase_invoices WHERE status = ? LIMIT 100').all(statusFilter)
          : db.prepare('SELECT * FROM purchase_invoices LIMIT 100').all();
        const statusRank = { Pending: 0, Exported: 1, Imported: 2, Skipped: 3 };
        const dateKey = (r) => {
          const s = String(r.bill_date || '').trim();
          const m = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})$/);
          if (m) {
            const yr = Number(m[3]) < 100 ? Number(m[3]) + 2000 : Number(m[3]);
            return Date.UTC(yr, Number(m[2]) - 1, Number(m[1]));
          }
          const t = Date.parse(s || '');
          return Number.isFinite(t) ? t : (Date.parse(r.created_at || '') || 0);
        };
        rows.sort((a, b) => {
          const ra = statusRank[a.status] ?? 9;
          const rb = statusRank[b.status] ?? 9;
          if (!statusFilter && ra !== rb) return ra - rb;
          const da = dateKey(a);
          const dbMs = dateKey(b);
          if (da !== dbMs) return dbMs - da;
          return String(b.created_at || '').localeCompare(String(a.created_at || ''));
        });
        return sendJson(res, 200, { ok: true, invoices: rows.map(formatInvoiceRowForApi) });
      }

      if (req.method === 'POST' && pathname === '/api/invoices/upload') {
        const b = await readJsonBody(req);
        const result = await ingestInvoiceSpreadsheet({
          csv_text: b.csv_text || '',
          file_base64: b.file_base64 || '',
          filename: b.filename || 'invoice.csv',
          source: 'upload',
          openwa,
          notifyOwner: Boolean(b.notify_owner),
        });
        return sendJson(res, 201, result);
      }

      if (req.method === 'POST' && pathname === '/api/invoices/gmail-test') {
        const result = await testGmailConnection();
        return sendJson(res, 200, result);
      }

      if (req.method === 'POST' && pathname === '/api/invoices/gmail-sync') {
        const b = await readJsonBody(req);
        const result = await syncGmailInvoices({
          force: Boolean(b.force),
          lookbackDays: Number(b.lookback_days || 7),
          openwa,
          notifyOwner: b.notify_owner !== false,
        });
        return sendJson(res, 200, result);
      }

      if (req.method === 'GET' && pathname.startsWith('/api/invoices/') && pathname.endsWith('/samarth-plan')) {
        const invoiceId = decodeURIComponent(pathname.slice('/api/invoices/'.length, -'/samarth-plan'.length));
        return sendJson(res, 200, buildSamarthMasterPlan(invoiceId));
      }

      if (req.method === 'GET' && pathname.startsWith('/api/invoices/') && pathname.endsWith('/csv')) {
        const invoiceId = decodeURIComponent(pathname.slice('/api/invoices/'.length, -'/csv'.length));
        const { filename, csv } = getInvoiceCsvText(invoiceId);
        res.writeHead(200, {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': `attachment; filename="${filename}"`,
          'Cache-Control': 'no-store',
        });
        res.end(csv);
        return;
      }

      if (req.method === 'POST' && pathname.startsWith('/api/invoices/') && pathname.endsWith('/approve')) {
        const invoiceId = decodeURIComponent(pathname.slice('/api/invoices/'.length, -'/approve'.length));
        const b = await readJsonBody(req);
        const result = await approveAndExportInvoice(invoiceId, {
          by: b.by || 'Admin Panel',
          force: Boolean(b.force),
          openwa,
        });
        return sendJson(res, 200, result);
      }

      if (req.method === 'POST' && pathname.startsWith('/api/invoices/') && pathname.endsWith('/ensure-masters')) {
        const invoiceId = decodeURIComponent(pathname.slice('/api/invoices/'.length, -'/ensure-masters'.length));
        const b = await readJsonBody(req);
        const out = await ensureSamarthMastersForInvoice(invoiceId, { commit: Boolean(b.commit), openwa });
        const status = out.ok ? 200 : (/not running|open|dialog/i.test(String(out.error || '')) ? 409 : 500);
        return sendJson(res, status, out);
      }

      if (req.method === 'POST' && pathname.startsWith('/api/invoices/') && pathname.endsWith('/samarth-import')) {
        const invoiceId = decodeURIComponent(pathname.slice('/api/invoices/'.length, -'/samarth-import'.length));
        const b = await readJsonBody(req);
        if (b.commit !== true) {
          return sendJson(res, 400, { ok: false, error: 'Set commit: true to click Import Purchase in GST Retail Chemist.' });
        }
        const out = await runSamarthAutomatorForInvoice(invoiceId, { commit: true, openwa });
        const freshRow = db.prepare('SELECT * FROM purchase_invoices WHERE invoice_id = ?').get(invoiceId);
        const errMsg = out.error || out.masters?.error || '';
        const status = out.ok ? 200 : (/not running|open|dialog/i.test(String(errMsg)) ? 409 : 500);
        return sendJson(res, status, {
          ok: Boolean(out.ok),
          error: errMsg || undefined,
          // True when the bill IS in Samarth but Find → AUTO Map did not finish
          // (map screen never opened, or unmapped rows remain). The invoice stays
          // Imported either way — this flag only tells the panel to nag.
          mapping_incomplete: Boolean(out.mapping_incomplete),
          samarth_ui: out,
          invoice: freshRow ? formatInvoiceRowForApi(freshRow) : null,
        });
      }

      if (req.method === 'POST' && pathname.startsWith('/api/invoices/') && pathname.endsWith('/samarth-confirm-inward')) {
        const invoiceId = decodeURIComponent(pathname.slice('/api/invoices/'.length, -'/samarth-confirm-inward'.length));
        const row = db.prepare('SELECT * FROM purchase_invoices WHERE invoice_id = ?').get(invoiceId);
        if (!row) return sendJson(res, 404, { ok: false, error: 'Invoice not found', code: 'NOT_FOUND' });
        const out = await callSamarthAgent('/samarth/ui/confirm-update-inward', { body: {}, timeoutMs: 45000 });
        if (!out?.ok || !out.done_clicked || !out.serial_no || !out.inward_no) {
          return sendJson(res, 409, { ok: false, error: out?.error || 'Exact Done popup was not acknowledged.', samarth_ui: out });
        }
        out.update_inward_done_clicked = true;
        out.whatsapp_completion_notification = await notifyOwnerOfInwardCompleted(openwa, row, out);
        logActivity('SamarthUI', 'success', `Acknowledged completed Update Inward popup for ${row.bill_no}`, {
          invoice_id: invoiceId, bill_no: row.bill_no, serial_no: out.serial_no, inward_no: out.inward_no,
        });
        return sendJson(res, 200, { ok: true, samarth_ui: out, invoice: formatInvoiceRowForApi(row) });
      }

      // Re-run ONLY the Map Items mapping step (Find → AUTO Map) for a bill that is
      // already in Samarth — never a full re-import. Tries the client agent's
      // dedicated /samarth/ui/map-unmapped first; if the deployed agent does not
      // know that route yet, it falls back to opening the Map Items screen and
      // reports partial: true so the operator can finish by hand.
      if (req.method === 'POST' && pathname.startsWith('/api/invoices/') && pathname.endsWith('/samarth-map')) {
        const invoiceId = decodeURIComponent(pathname.slice('/api/invoices/'.length, -'/samarth-map'.length));
        const row = db.prepare('SELECT * FROM purchase_invoices WHERE invoice_id = ?').get(invoiceId);
        if (!row) return sendJson(res, 404, { ok: false, error: 'Invoice not found', code: 'NOT_FOUND' });
        if (row.status !== 'Imported' && row.status !== 'Exported') {
          return sendJson(res, 409, {
            ok: false,
            error: `Re-run mapping needs the bill inside Samarth first (current status: ${row.status}). Import it, then retry.`,
            code: 'INVALID_STATUS',
            invoice: formatInvoiceRowForApi(row),
          });
        }
        await readJsonBody(req); // body is optional ({ force }) — consume it either way
        const agentUrl = String(process.env.SAMARTH_AGENT_URL || '').trim().replace(/\/+$/, '');
        if (!agentUrl) {
          return sendJson(res, 400, {
            ok: false,
            error: 'Re-run mapping requires SAMARTH_AGENT_URL (the client PC Samarth agent).',
            code: 'AGENT_REQUIRED',
            invoice: formatInvoiceRowForApi(row),
          });
        }
        logActivity('SamarthUI', 'info', `Re-run Samarth mapping requested for ${row.bill_no} (${row.supplier_name}) from the admin panel`);
        const rerunPlan = buildSamarthMasterPlan(invoiceId);
        await enrichSamarthMasterPlanWithPharmarack(rerunPlan);
        const mapOut = await callSamarthAgent('/samarth/ui/map-unmapped', {
          body: {
            invoice_id: invoiceId,
            bill_no: row.bill_no,
            supplier_name: String(row.supplier_name || ''),
            plan: rerunPlan,
            commit: true,
            post_update_inward: true,
            reconciled: row.reconcile_status === 'matched',
          },
          // Mapping can OCR the grid, create missing masters, and drive Manual Map.
          timeoutMs: 600000,
        });
        const routeMissing = Boolean(mapOut && mapOut.ok === false && /unknown.*(route|path)|no such route|not (yet )?(implemented|supported)/i.test(String(mapOut.error || '')));
        const freshRow = db.prepare('SELECT * FROM purchase_invoices WHERE invoice_id = ?').get(invoiceId);

        if (!routeMissing) {
          const matchedDist = resolveDistributorForInvoice(row);
          const ownerInvContext = {
            ...row,
            distributor_name: matchedDist?.name || row.supplier_name,
          };
          if (mapOut && mapOut.ok) {
            const summary = logSamarthMappingResult(row.bill_no, mapOut, { invoiceId, imported: true });
            if (mapOut.update_inward_done_clicked) {
              mapOut.whatsapp_completion_notification = await notifyOwnerOfInwardCompleted(openwa, ownerInvContext, mapOut);
            } else {
              mapOut.whatsapp_failure_notification = await notifyOwnerOfInwardFailed(openwa, ownerInvContext, mapOut);
            }
            return sendJson(res, 200, {
              ok: true,
              partial: false,
              mapping_incomplete: Boolean(summary ? summary.incomplete : mapOut.unmapped_remaining > 0),
              mapping: summary ? summary.meta : null,
              next_step: mapOut.update_inward_confirmed
                ? 'Update Inward completed and was confirmed by Samarth.'
                : mapOut.update_inward_clicked
                  ? (mapOut.update_inward_confirmation_error || 'Update Inward was clicked; its confirmation still needs attention.')
                  : (mapOut.update_inward_blocked_reason || 'Review Map Items and resolve the Update Inward gate before posting.'),
              samarth_ui: mapOut,
              invoice: formatInvoiceRowForApi(freshRow),
            });
          }
          const errMsg = mapOut?.error || 'Mapping run failed on the client PC.';
          logActivity('SamarthUI', isSamarthAgentConnError(errMsg) ? 'error' : 'warn', `Could not re-run Samarth mapping for ${row.bill_no}: ${errMsg}`);
          await notifyOwnerOfInwardFailed(openwa, ownerInvContext, mapOut || {}, errMsg);
          const status = /not running|open|dialog/i.test(String(errMsg)) ? 409 : 500;
          return sendJson(res, status, {
            ok: false,
            partial: false,
            error: errMsg,
            invoice: formatInvoiceRowForApi(freshRow),
          });
        }

        // Older client agent: no /samarth/ui/map-unmapped route — open Map Items only.
        const openOut = await callSamarthAgent('/samarth/ui/open', { body: { screen: 'map-items' }, timeoutMs: 35000 });
        const opened = Boolean(openOut && openOut.ok);
        if (opened) {
          logActivity('SamarthUI', 'info', `Opened Map Items for ${row.bill_no} (client agent has no mapping action yet — finish Find → AUTO Map → Update Inward by hand)`);
        } else {
          const errMsg = openOut?.error || 'Could not open Map Items.';
          logActivity('SamarthUI', isSamarthAgentConnError(errMsg) ? 'error' : 'warn', `Could not open Map Items for ${row.bill_no}: ${errMsg}`);
        }
        return sendJson(res, opened ? 200 : (/not running|open|dialog/i.test(String(openOut?.error || '')) ? 409 : 500), {
          ok: opened,
          partial: true,
          map_screen_opened: opened,
          next_step: opened
            ? 'Map Items screen is open in Samarth. Click Find → AUTO Map, map any remaining rows, then Update Inward. The client agent does not expose /samarth/ui/map-unmapped yet, so AUTO Map could not be clicked automatically.'
            : 'Map Items screen could not be opened — check that GST Retail Chemist is running on the client PC, then retry.',
          error: opened ? undefined : (openOut?.error || 'Could not open Map Items.'),
          invoice: formatInvoiceRowForApi(freshRow),
        });
      }

      if (req.method === 'POST' && pathname.startsWith('/api/invoices/') && pathname.endsWith('/mark-imported')) {
        const invoiceId = decodeURIComponent(pathname.slice('/api/invoices/'.length, -'/mark-imported'.length));
        const row = db.prepare('SELECT * FROM purchase_invoices WHERE invoice_id = ?').get(invoiceId);
        if (!row) return sendJson(res, 404, { error: 'Invoice not found' });
        const ts = nowIstIso();
        db.prepare("UPDATE purchase_invoices SET status = 'Imported', imported_at = ?, approved_at = COALESCE(NULLIF(approved_at, ''), ?), approved_by = COALESCE(NULLIF(approved_by, ''), 'Admin Panel') WHERE invoice_id = ?")
          .run(ts, ts, invoiceId);
        logActivity('PurchaseInvoices', 'success', `Marked bill ${row.bill_no} (${row.supplier_name}) as Imported in Samarth`);
        return sendJson(res, 200, { ok: true, invoice: formatInvoiceRowForApi(db.prepare('SELECT * FROM purchase_invoices WHERE invoice_id = ?').get(invoiceId)) });
      }

      if (req.method === 'POST' && pathname.startsWith('/api/invoices/') && pathname.endsWith('/skip')) {
        const invoiceId = decodeURIComponent(pathname.slice('/api/invoices/'.length, -'/skip'.length));
        const row = db.prepare('SELECT * FROM purchase_invoices WHERE invoice_id = ?').get(invoiceId);
        if (!row) return sendJson(res, 404, { error: 'Invoice not found' });
        db.prepare("UPDATE purchase_invoices SET status = 'Skipped', approved_at = ?, approved_by = 'Admin Panel' WHERE invoice_id = ?")
          .run(nowIstIso(), invoiceId);
        logActivity('PurchaseInvoices', 'info', `Skipped invoice ${row.bill_no} (${row.supplier_name})`);
        return sendJson(res, 200, { ok: true, invoice: formatInvoiceRowForApi(db.prepare('SELECT * FROM purchase_invoices WHERE invoice_id = ?').get(invoiceId)) });
      }

      if (req.method === 'DELETE' && pathname.startsWith('/api/invoices/')) {
        const invoiceId = decodeURIComponent(pathname.slice('/api/invoices/'.length));
        const info = db.prepare('DELETE FROM purchase_invoices WHERE invoice_id = ?').run(invoiceId);
        return sendJson(res, info.changes ? 200 : 404, { ok: Boolean(info.changes) });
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
        const medicineMappings = db.prepare('SELECT * FROM medicine_mappings').all();
        const plan = buildOptimizedPoPlan(inventoryRows, distributors, offers, {
          autoUnlockSchemes: Boolean(profile?.auto_unlock_schemes),
          onlyMappedDistributors: profile?.only_mapped_distributors !== false,
          inactiveDistributors,
          medicineMappings,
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
        const allowedSchemeRules = new Set(['standard', 'min_qty', 'full_half', 'none']);
        const schemeRule = allowedSchemeRules.has(String(b.scheme_rule || '').trim()) ? String(b.scheme_rule).trim() : 'standard';
        const minSchemeQty = Math.max(0, Math.floor(Number(b.min_scheme_qty || 0) || 0));
        const activeVal = b.active !== undefined ? (b.active ? 1 : 0) : 1;
        db.prepare(`
          INSERT INTO distributor_master (distributor_id, distributor_name, whatsapp_number, email, gstin, payment_terms, lead_time_days, priority, default_cd_pct, min_order_inr, scheme_rule, min_scheme_qty, active)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(distributor_id) DO UPDATE SET
            distributor_name = excluded.distributor_name,
            whatsapp_number = excluded.whatsapp_number,
            email = excluded.email,
            gstin = excluded.gstin,
            payment_terms = excluded.payment_terms,
            lead_time_days = excluded.lead_time_days,
            priority = excluded.priority,
            default_cd_pct = excluded.default_cd_pct,
            min_order_inr = excluded.min_order_inr,
            scheme_rule = excluded.scheme_rule,
            min_scheme_qty = excluded.min_scheme_qty,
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
          Math.max(0, Number(b.default_cd_pct || 0)),
          Math.max(0, Number(b.min_order_inr || 0)),
          schemeRule,
          minSchemeQty,
          activeVal
        );
        logActivity('Distributor_Master', 'info', `Saved distributor ${b.distributor_name}`);
        return sendJson(res, 201, { ok: true, distributor: db.prepare('SELECT * FROM distributor_master WHERE distributor_id = ?').get(id) });
      }

      if (req.method === 'DELETE' && pathname.startsWith('/api/distributors/')) {
        const id = decodeURIComponent(pathname.slice('/api/distributors/'.length));
        db.prepare('DELETE FROM distributor_master WHERE distributor_id = ?').run(id);
        return sendJson(res, 200, { ok: true });
      }

      // 7b. Distributor Offers & Pharmarack Sync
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
        if (stores.length === 0) return sendJson(res, 400, { error: 'stores array is required' });
        const result = applyPharmarackStores(stores, b.retailer_profile);
        return sendJson(res, 200, { ok: true, ...result });
      }

      if (req.method === 'POST' && pathname === '/api/pharmarack/sync-offers') {
        const b = await readJsonBody(req);
        const offers = Array.isArray(b.offers) ? b.offers : [];
        if (offers.length === 0) return sendJson(res, 400, { error: 'offers array is required' });
        const counts = applyPharmarackOffers(offers);
        let regeneratedDraft = null;
        if (b.regenerate_draft) {
          regeneratedDraft = await regenerateDraftFromLatestExport('Pharmarack Live Sync');
        }
        return sendJson(res, 200, {
          ok: true,
          synced_mapped: counts.mapped,
          synced_non_mapped: counts.non_mapped,
          matched_items: regeneratedDraft ? regeneratedDraft.matched_items : 0,
          unassigned_items: regeneratedDraft ? regeneratedDraft.unassigned_items : 0,
          draft: regeneratedDraft ? regeneratedDraft.draft : null,
          plan: regeneratedDraft ? regeneratedDraft.plan : null,
        });
      }

      // --- Tab-free Pharmarack session + live sync -------------------------
      // These are the endpoints the admin panel and the one-time extension handshake
      // use. They need no open Pharmarack tab: the gateway holds the bearer token.

      if (req.method === 'GET' && pathname === '/api/pharmarack/status') {
        return sendJson(res, 200, { ok: true, ...pharmarack.getStatus() });
      }

      if (req.method === 'POST' && pathname === '/api/pharmarack/session') {
        const b = await readJsonBody(req);
        const token = String(b.token || '').trim();
        if (!token) return sendJson(res, 400, { error: 'token is required' });
        const status = pharmarack.saveSession(token, b.retailer_phone || '');
        return sendJson(res, 200, { ok: true, ...status });
      }

      if (req.method === 'DELETE' && pathname === '/api/pharmarack/session') {
        return sendJson(res, 200, { ok: true, ...pharmarack.clearSession('Disconnected from panel') });
      }

      // Option A: add winning lines to the Pharmarack cart directly. Cart only — this
      // never calls an order-placement endpoint.
      if (req.method === 'POST' && pathname === '/api/pharmarack/cart') {
        const b = await readJsonBody(req);
        const items = Array.isArray(b.items) ? b.items : [];
        if (items.length === 0) return sendJson(res, 400, { error: 'items array is required' });
        const result = await pharmarack.addToCart(items);
        return sendJson(res, 200, result);
      }

      // Full pipeline executed by the gateway itself: stores -> live quotes -> draft.
      if (req.method === 'POST' && pathname === '/api/pharmarack/sync-live') {
        const b = await readJsonBody(req);
        const withStores = b.with_stores !== false;
        const withQuotes = b.with_quotes !== false;
        const regenerate = b.regenerate_draft !== false;

        const result = { ok: true, stores: null, offers: null, draft: null, plan: null };
        if (withStores) {
          const storeData = await pharmarack.syncMappedStores();
          result.stores = applyPharmarackStores(storeData.stores, storeData.profile);
        }
        if (withQuotes) {
          const mappedStoreIds = getMappedStoreIdsFromDb();
          const keywords = Array.isArray(b.keywords) && b.keywords.length
            ? b.keywords
            : collectDraftKeywords();
          if (keywords.length > 0) {
            const search = await pharmarack.searchQuotes(keywords, { mappedStoreIds });
            result.offers = applyPharmarackOffers(search.offers);
            result.searched = search.searched;
          } else {
            result.offers = { mapped: 0, non_mapped: 0, searched: 0 };
            result.searched = 0;
          }
          if (regenerate) {
            result.draft = await regenerateDraftFromLatestExport('Pharmarack Live Sync');
            if (result.draft && result.draft.unassigned_items > 0) {
              const histRes = await resolveUnassignedFromOrderHistory(result.draft.plan, { mappedStoreIds });
              if (histRes.resolvedCount > 0) {
                result.draft = await regenerateDraftFromLatestExport('Pharmarack Live Sync', result.draft.draft?.draft_id || '');
              }
            }
          }
        }
        pharmarack.markSynced();
        logActivity('Pharmarack_Sync', 'success',
          `Tab-free live sync complete (stores=${result.stores ? result.stores.mapped_synced : 'skipped'}, quotes=${result.offers ? result.offers.mapped + result.offers.non_mapped : 0})`);
        return sendJson(res, 200, result);
      }

      // Full Option A pipeline on the server (zero Pharmarack tab needed):
      // sync stores -> live quotes -> regenerate draft -> add to Pharmarack cart -> WhatsApp summary.
      if (req.method === 'POST' && pathname === '/api/pharmarack/run-option-a') {
        const b = await readJsonBody(req);
        const result = await runOptionAPipeline({
          openwa,
          draftId: String(b.draft_id || ''),
          withStores: b.with_stores !== false,
          withQuotes: b.with_quotes !== false,
          updateDraftInPlace: Boolean(b.update_in_place),
          trigger: 'Admin Panel Direct',
        });
        return sendJson(res, 200, result);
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

      // 7b-2. Samarth <-> Pharmarack SKU Mappings
      if (req.method === 'GET' && pathname === '/api/mappings') {
        const mappings = db.prepare('SELECT * FROM medicine_mappings ORDER BY samarth_name ASC').all();
        return sendJson(res, 200, { ok: true, mappings });
      }

      if (req.method === 'POST' && pathname === '/api/mappings') {
        const b = await readJsonBody(req);
        const samarthName = String(b.samarth_name || '').trim();
        const pharmarackCode = String(b.pharmarack_product_code || '').trim();
        const pharmarackName = String(b.pharmarack_product_name || '').trim();
        if (!samarthName || (!pharmarackCode && !pharmarackName)) {
          return sendJson(res, 400, { error: 'samarth_name and pharmarack_product_code or pharmarack_product_name are required' });
        }
        const mapping = upsertMedicineMapping({
          samarthName,
          pharmarackProductCode: pharmarackCode,
          pharmarackProductName: pharmarackName,
          packSize: String(b.pack_size || '').trim(),
        });
        logActivity('MedicineMapping', 'info', `Mapped "${samarthName}" -> "${pharmarackName || pharmarackCode}"`);
        return sendJson(res, 201, { ok: true, mapping });
      }

      if (req.method === 'DELETE' && pathname.startsWith('/api/mappings/')) {
        const id = decodeURIComponent(pathname.slice('/api/mappings/'.length));
        db.prepare('DELETE FROM medicine_mappings WHERE mapping_id = ?').run(id);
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
        const result = await dispatchDraftToDistributors(openwa, draftId, {
          distributorName: b.distributor_name || '',
          triggeredBy: b.distributor_name ? 'Admin Panel' : 'Admin Auto-Order',
          autoMode: false,
        });
        return sendJson(res, 200, result);
      }

      if (req.method === 'POST' && pathname.startsWith('/api/po-drafts/') && pathname.endsWith('/notify-cart-ready')) {
        const draftId = decodeURIComponent(pathname.slice('/api/po-drafts/'.length, -'/notify-cart-ready'.length));
        const b = await readJsonBody(req);
        const result = await notifyCartReadyForDraft(openwa, draftId, b);
        return sendJson(res, 200, result);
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
        const result = await scanSamarthExportFolder({ force: Boolean(b.force), openwa });
        return sendJson(res, 200, { ok: true, ...result });
      }

      if (pathname.startsWith('/api/samarth/ui/')) {
        const agentUrl = String(process.env.SAMARTH_AGENT_URL || '').trim().replace(/\/+$/, '');
        if (process.platform !== 'win32' && agentUrl) {
          const subPath = pathname.slice('/api'.length) + (parsedUrl.search || '');
          const b = req.method === 'POST' ? await readJsonBody(req) : null;
          if (pathname === '/api/samarth/ui/sync-supplier-codes') {
            const dists = b?.force
              ? db.prepare('SELECT distributor_id, distributor_name, samarth_supplier_code FROM distributor_master WHERE active = 1').all()
              : db.prepare("SELECT distributor_id, distributor_name, samarth_supplier_code FROM distributor_master WHERE active = 1 AND (samarth_supplier_code = '' OR samarth_supplier_code IS NULL)").all();
            const results = [];
            for (const d of dists) {
              const out = await callSamarthAgent('/samarth/ui/lookup-supplier', { body: { supplier_name: d.distributor_name }, timeoutMs: 30000 });
              const code = String(out?.supplier_code || '').trim();
              if (out?.ok && code) db.prepare('UPDATE distributor_master SET samarth_supplier_code = ? WHERE distributor_id = ?').run(code, d.distributor_id);
              results.push({ distributor_id: d.distributor_id, distributor_name: d.distributor_name, ok: Boolean(out?.ok && code), samarth_supplier_code: code, samarth_name: String(out?.supplier_name || ''), error: out?.error || '' });
            }
            return sendJson(res, 200, { ok: true, mapped_count: results.filter((r) => r.ok).length, total: results.length, results });
          }
          const out = await callSamarthAgent(subPath, { method: req.method, body: b, timeoutMs: 35000 });
          return sendJson(res, out.ok ? 200 : 409, out);
        }
        if (process.platform !== 'win32') {
          return sendJson(res, 400, { ok: false, error: 'Samarth desktop UI bridge requires Windows or SAMARTH_AGENT_URL.' });
        }
        const pyPath = path.join(ROOT_DIR, 'scripts', 'samarth_automator.py');
        const pyBin = ['C:\\Python312\\python.exe', 'C:\\Program Files\\Python312\\python.exe', 'python'].find((c) => c === 'python' || fs.existsSync(c));
        const usePython = fs.existsSync(pyPath) && Boolean(pyBin);
        const psBridgePath = path.join(ROOT_DIR, 'scripts', 'samarth-win32-bridge.ps1');
        if (!usePython && !fs.existsSync(psBridgePath)) {
          return sendJson(res, 404, { ok: false, error: 'No Samarth Win32 bridge script found.' });
        }

        const callPy = async (pyArgs) => {
          const r = await execCmd(pyBin, [pyPath, ...pyArgs], 30000);
          try {
            return JSON.parse(r.stdout);
          } catch {
            return { ok: false, error: r.stderr || r.stdout || 'Empty response from samarth_automator.py' };
          }
        };
        const callPs = async (extraArgs) => {
          const r = await execCmd('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', psBridgePath, ...extraArgs], 45000);
          try {
            return JSON.parse(r.stdout);
          } catch {
            return { ok: false, error: r.stderr || r.stdout || 'Empty response from Samarth Win32 bridge' };
          }
        };

        if (req.method === 'POST' && pathname === '/api/samarth/ui/cancel') {
          const out = await callSamarthAgent('/samarth/ui/cancel', { body: {}, timeoutMs: 10000 });
          logActivity('SamarthUI', 'warn', out.killed ? `Automation cancelled from portal (PID ${out.pid || 'active'})` : 'Cancel requested from portal (no active automation process)');
          return sendJson(res, 200, out);
        }
        if (req.method === 'GET' && pathname === '/api/samarth/ui/inspect') {
          const out = usePython ? await callPy(['inspect']) : await callPs(['-Action', 'inspect']);
          return sendJson(res, out.ok ? 200 : 500, out);
        }
        if (req.method === 'GET' && pathname === '/api/samarth/ui/inspect-find') {
          if (!usePython) return sendJson(res, 400, { ok: false, error: 'Python samarth_automator.py is required.' });
          const screen = String(parsedUrl.searchParams.get('screen') || 'item-master');
          const out = await callPy(['inspect-find', '--screen', screen]);
          return sendJson(res, out.ok ? 200 : 500, out);
        }
        if (req.method === 'POST' && pathname === '/api/samarth/ui/open') {
          const b = await readJsonBody(req);
          const screen = String(b.screen || '').toLowerCase();
          const actionMap = {
            import: 'open-import',
            'map-items': 'open-map-items',
            'company-master': 'open-company-master',
            'item-master': 'open-item-master',
          };
          if (!actionMap[screen]) return sendJson(res, 400, { ok: false, error: 'Invalid screen (use import, map-items, company-master, item-master).' });
          const out = usePython ? await callPy(['open', '--screen', screen]) : await callPs(['-Action', actionMap[screen]]);
          return sendJson(res, out.ok ? 200 : 500, out);
        }
        if (req.method === 'POST' && (pathname === '/api/samarth/ui/check-file' || pathname === '/api/samarth/ui/import-file')) {
          const b = await readJsonBody(req);
          const isImport = pathname.endsWith('/import-file');
          if (isImport && b.commit !== true) {
            return sendJson(res, 400, { ok: false, error: 'Set commit: true to click Import Purchase in Samarth.' });
          }
          let csvPath = String(b.csv_path || '').trim();
          let format = String(b.format || 'Samarth').trim();
          let supplierCode = String(b.supplier_code || '').trim();
          let supplierName = String(b.supplier_name || '').trim();
          if (b.invoice_id) {
            const inv = db.prepare('SELECT invoice_id, distributor_id, supplier_gstin, supplier_name, raw_csv_path, exported_csv_path, raw_headers_json FROM purchase_invoices WHERE invoice_id = ?').get(String(b.invoice_id));
            if (!inv) return sendJson(res, 404, { ok: false, error: 'Invoice not found' });
            const hasExported = Boolean(inv.exported_csv_path && fs.existsSync(inv.exported_csv_path));
            csvPath = hasExported ? inv.exported_csv_path : inv.raw_csv_path;
            const hdrs = String(inv.raw_headers_json || '').toLowerCase();
            if (!b.format && !hasExported && hdrs.includes('invoice number') && hdrs.includes('product name')) format = 'CGMktg';
            if (!supplierName && inv.supplier_name) supplierName = String(inv.supplier_name);
            if (!supplierCode) {
              const matchedDist = resolveDistributorForInvoice(inv);
              if (matchedDist && matchedDist.samarth_supplier_code) supplierCode = String(matchedDist.samarth_supplier_code).trim();
            }
          }
          if (!csvPath) return sendJson(res, 400, { ok: false, error: 'csv_path or invoice_id is required.' });
          const allowedFormats = new Set(['Samarth', 'CGMktg', 'Medica', 'Allied', 'Marg', 'Orion', 'Prompt', 'CareSoft']);
          if (!allowedFormats.has(format)) format = 'Samarth';
          let out;
          if (usePython) {
            const pyArgs = [isImport ? 'import-file' : 'check-file', '--csv', csvPath, '--format', format];
            if (supplierCode) pyArgs.push('--supplier-code', supplierCode);
            else if (supplierName) pyArgs.push('--supplier-name', supplierName);
            if (isImport) pyArgs.push('--commit');
            out = await callPy(pyArgs);
          } else {
            const psArgs = ['-Action', isImport ? 'import-file' : 'check-file', '-CsvPath', csvPath, '-Format', format];
            if (supplierCode) psArgs.push('-SupplierCode', supplierCode);
            out = await callPs(psArgs);
          }
          return sendJson(res, out.ok ? 200 : 500, out);
        }
        if (req.method === 'POST' && pathname === '/api/samarth/ui/sync-supplier-codes') {
          if (!usePython) return sendJson(res, 400, { ok: false, error: 'Python samarth_automator.py is required.' });
          const b = await readJsonBody(req);
          const dists = b.force
            ? db.prepare('SELECT distributor_id, distributor_name, samarth_supplier_code FROM distributor_master WHERE active = 1').all()
            : db.prepare("SELECT distributor_id, distributor_name, samarth_supplier_code FROM distributor_master WHERE active = 1 AND (samarth_supplier_code = '' OR samarth_supplier_code IS NULL)").all();
          const results = [];
          for (const d of dists) {
            const out = await callPy(['lookup-supplier', '--supplier-name', d.distributor_name]);
            const code = String(out?.supplier_code || '').trim();
            const samarthName = String(out?.supplier_name || '').trim();
            if (out?.ok && code) {
              db.prepare('UPDATE distributor_master SET samarth_supplier_code = ? WHERE distributor_id = ?').run(code, d.distributor_id);
            }
            results.push({ distributor_id: d.distributor_id, distributor_name: d.distributor_name, ok: Boolean(out?.ok && code), samarth_supplier_code: code, samarth_name: samarthName, error: out?.error || '' });
          }
          return sendJson(res, 200, { ok: true, mapped_count: results.filter((r) => r.ok).length, total: results.length, results });
        }
        if (req.method === 'POST' && pathname === '/api/samarth/ui/create-company') {
          const b = await readJsonBody(req);
          if (!String(b.name || '').trim()) return sendJson(res, 400, { ok: false, error: 'Company name is required.' });
          let out;
          if (usePython) {
            const pyArgs = ['create-company', '--company-name', String(b.name).trim()];
            if (b.code) pyArgs.push('--company-code', String(b.code).trim());
            if (b.commit === true) pyArgs.push('--commit');
            out = await callPy(pyArgs);
          } else {
            const psArgs = ['-Action', 'create-company', '-CompanyName', String(b.name).trim()];
            if (b.code) psArgs.push('-CompanyCode', String(b.code).trim());
            if (b.commit === true) psArgs.push('-Commit');
            out = await callPs(psArgs);
          }
          return sendJson(res, out.ok ? 200 : 500, out);
        }
        if (req.method === 'POST' && pathname === '/api/samarth/ui/create-item') {
          const b = await readJsonBody(req);
          if (!String(b.description || '').trim()) return sendJson(res, 400, { ok: false, error: 'Item description is required.' });
          let out;
          if (usePython) {
            const pyArgs = ['create-item', '--item-desc', String(b.description).trim()];
            if (b.item_type) pyArgs.push('--item-type', String(b.item_type));
            if (b.category) pyArgs.push('--category', String(b.category));
            if (b.manufacturer) pyArgs.push('--manufacturer', String(b.manufacturer));
            if (b.company_code) pyArgs.push('--company-code', String(b.company_code));
            if (b.packing) pyArgs.push('--packing', String(b.packing));
            if (b.commit === true) pyArgs.push('--commit');
            out = await callPy(pyArgs);
          } else {
            const psArgs = ['-Action', 'create-item', '-ItemDesc', String(b.description).trim()];
            if (b.item_type) psArgs.push('-ItemType', String(b.item_type));
            if (b.category) psArgs.push('-Category', String(b.category));
            if (b.manufacturer) psArgs.push('-Manufacturer', String(b.manufacturer));
            if (b.company_code) psArgs.push('-CompanyCode', String(b.company_code));
            if (b.packing) psArgs.push('-Packing', String(b.packing));
            if (b.commit === true) psArgs.push('-Commit');
            out = await callPs(psArgs);
          }
          return sendJson(res, out.ok ? 200 : 500, out);
        }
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
        return pipeFile(res, LATEST_EXPORT_PATH, {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': 'attachment; filename="samarth_low_stock_export.csv"',
        });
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
        const autoDispatch = await maybeAutoDispatchDraft(openwa, draft, plan, `Auto-Upload: ${filename}`);
        const latestDraft = db.prepare('SELECT * FROM po_drafts WHERE draft_id = ?').get(draft.draft_id) || draft;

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

      return sendJson(res, 404, { ok: false, error: 'Not found', code: 'NOT_FOUND' });
    } catch (err) {
      const status = err instanceof GatewayError ? err.status : 500;
      const code = err instanceof GatewayError ? err.code : 'INTERNAL_ERROR';
      logActivity('Gateway', status >= 500 ? 'error' : 'warn', `${status} ${code}: ${err.message}`);
      sendJson(res, status, { ok: false, error: err.message, code });
      // An oversized body is still streaming in. Answer first, then drop the
      // connection so the socket does not keep buffering the rest of it.
      if (code === 'PAYLOAD_TOO_LARGE') {
        try { req.destroy(); } catch { /* already gone */ }
      }
      return;
    }
  };
}

module.exports = {
  createRequestHandler,
  isTrustedLocalRequest,
};
