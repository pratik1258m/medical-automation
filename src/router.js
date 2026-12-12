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
  formatCartReadySummary,
  validateAndGenerateDraftFromParsed,
  validateAndGenerateDraftFromCsv,
  upsertOfferRecord,
  importOffersFromParsed,
  dispatchDraftToDistributors,
  maybeAutoDispatchDraft,
  scanSamarthExportFolder,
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

    if (pathname.startsWith('/api/') && !pathname.startsWith('/api/media/') && !pathname.startsWith('/api/po-sheets/') && !requireGatewayAuth(req)) {
      return sendJson(res, 401, { error: 'Unauthorized request' });
    }

    try {
      // 1. Admin Panel UI & SPA Client Routes
      const spaRoutes = new Set(['/', '/index.html', '/overview', '/po-automation', '/whatsapp', '/distributors', '/settings', '/logs']);
      if (req.method === 'GET' && spaRoutes.has(pathname)) {
        const htmlPath = path.join(ROOT_DIR, 'index.html');
        if (!fs.existsSync(htmlPath)) return sendJson(res, 404, { error: 'index.html not found' });
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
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
          body.workflow2_enabled !== undefined ? (body.workflow2_enabled ? 1 : 0) : (current.workflow2_enabled ? 1 : 0),
          body.auto_dispatch_po !== undefined ? (body.auto_dispatch_po ? 1 : 0) : (current.auto_dispatch_po ? 1 : 0),
          body.auto_unlock_schemes !== undefined ? (body.auto_unlock_schemes ? 1 : 0) : (current.auto_unlock_schemes ? 1 : 0),
          body.only_mapped_distributors !== undefined ? (body.only_mapped_distributors ? 1 : 0) : (current.only_mapped_distributors ? 1 : 0),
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
        db.prepare(`
          INSERT INTO distributor_master (distributor_id, distributor_name, whatsapp_number, email, gstin, payment_terms, lead_time_days, priority, default_cd_pct, min_order_inr, active)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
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
          Math.max(0, Number(b.min_order_inr || 0))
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
          const existingByName = db.prepare('SELECT distributor_id, whatsapp_number FROM distributor_master WHERE LOWER(distributor_name) = LOWER(?)').get(item.name);
          if (existingByName && existingByName.distributor_id !== item.distId) {
            db.prepare("UPDATE distributor_master SET pharmarack_store_id = ?, party_code = ?, priority = ?, whatsapp_number = CASE WHEN ? != '' THEN ? ELSE whatsapp_number END, active = 1 WHERE distributor_id = ?")
              .run(item.storeId, mergedPartyCode, item.priority, item.phone, item.phone, existingByName.distributor_id);
          } else {
            upsertDist.run(item.distId, item.name, item.phone, item.storeId, mergedPartyCode, item.priority);
          }
        }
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
        if (offers.length === 0) return sendJson(res, 400, { error: 'offers array is required' });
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
        let matchedItems = 0;
        let unassignedItems = 0;
        if (b.regenerate_draft && fs.existsSync(LATEST_EXPORT_PATH)) {
          const parsed = await parseSpreadsheetInput({ csv_text: fs.readFileSync(LATEST_EXPORT_PATH, 'utf8'), filename: 'latest_samarth_export.csv' });
          const resDraft = validateAndGenerateDraftFromParsed(parsed, 'Pharmarack Live Sync');
          regeneratedDraft = { draft: resDraft.draft, plan: resDraft.plan };
          const planItems = Array.isArray(resDraft.plan?.items) ? resDraft.plan.items : [];
          unassignedItems = planItems.filter((it) => it.selected_distributor_name === 'Unassigned Distributor' || it.selected_distributor_id === 'UNMAPPED').length;
          matchedItems = planItems.length - unassignedItems;
        }
        logActivity('Pharmarack_Sync', 'success', `Synced ${mappedCount} mapped + ${nonMappedCount} non-mapped quote(s) from Pharmarack`);
        return sendJson(res, 200, {
          ok: true,
          synced_mapped: mappedCount,
          synced_non_mapped: nonMappedCount,
          matched_items: matchedItems,
          unassigned_items: unassignedItems,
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
        const samarthKey = normalizeMedKey(samarthName);
        const mapId = `MAP-${crypto.createHash('sha1').update(samarthKey).digest('hex').slice(0, 8).toUpperCase()}`;
        db.prepare(`
          INSERT INTO medicine_mappings (mapping_id, samarth_key, samarth_name, pharmarack_product_code, pharmarack_product_name, pack_size, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(samarth_key) DO UPDATE SET
            samarth_name = excluded.samarth_name,
            pharmarack_product_code = excluded.pharmarack_product_code,
            pharmarack_product_name = excluded.pharmarack_product_name,
            pack_size = excluded.pack_size,
            updated_at = excluded.updated_at
        `).run(mapId, samarthKey, samarthName, pharmarackCode, pharmarackName, String(b.pack_size || '').trim(), nowIstIso());
        logActivity('MedicineMapping', 'info', `Mapped "${samarthName}" -> "${pharmarackName || pharmarackCode}"`);
        return sendJson(res, 201, { ok: true, mapping: db.prepare('SELECT * FROM medicine_mappings WHERE mapping_id = ?').get(mapId) });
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
        const row = db.prepare('SELECT * FROM po_drafts WHERE draft_id = ?').get(draftId);
        if (!row) return sendJson(res, 404, { error: 'Draft PO not found' });
        const plan = JSON.parse(row.plan_json || '{}');
        const mappedDists = (plan.distributors || []).filter((d) => d.distributor_name !== 'Unassigned Distributor' && d.distributor_id !== 'UNMAPPED');
        const totalMappedItems = mappedDists.reduce((acc, d) => acc + (d.items || []).length, 0);
        const addedItems = Array.isArray(b.added_items) ? b.added_items : null;
        const skippedItems = Array.isArray(b.skipped_items) ? b.skipped_items : null;
        const failedItems = Array.isArray(b.failed_items) ? b.failed_items : null;
        const addedCount = b.added_count !== undefined
          ? Number(b.added_count)
          : (addedItems ? addedItems.length : totalMappedItems);
        const skippedCount = b.skipped_count !== undefined
          ? Number(b.skipped_count)
          : (skippedItems ? skippedItems.length : 0);
        const failedCount = failedItems ? failedItems.length : 0;

        const cartHasItems = addedCount > 0 || (skippedCount > 0 && failedCount === 0);
        if (!b.dry_run && cartHasItems) {
          db.prepare("UPDATE po_drafts SET status = 'Pharmarack_Cart_Ready', updated_at = ? WHERE draft_id = ?").run(nowIstIso(), draftId);
        }

        const profile = getProfile(true) || {};
        const summaryLines = formatCartReadySummary(plan, {
          addedCount,
          skippedCount,
          storeName: profile.store_name || 'Samarth Pharmacy',
          addedItems,
          skippedItems,
          failedItems,
        });

        const targetPhone = normalizePhone(b.to || profile.owner_whatsapp || '');
        let whatsappSent = false;
        let waError = '';
        if (!targetPhone) {
          waError = 'Owner WhatsApp number is not configured in Settings.';
        } else if (!openwa.isLive()) {
          waError = 'WhatsApp is not connected. Scan the QR code on the WhatsApp page first.';
        } else {
          try {
            await openwa.sendText(targetPhone, summaryLines);
            whatsappSent = true;
          } catch (err) {
            waError = err.message;
            logActivity('PharmarackCart', 'warn', `Cart ready WhatsApp notify failed: ${err.message}`);
          }
        }
        logActivity('PharmarackCart', whatsappSent ? 'success' : 'warn', `Option A Cart Ready for ${draftId}: ${addedCount} added, ${skippedCount} skipped, ${failedCount} failed; WA=${whatsappSent ? `sent to ${targetPhone}` : (waError || 'not sent')}`);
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
        const result = await scanSamarthExportFolder({ force: Boolean(b.force), openwa });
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
        res.writeHead(200, {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': 'attachment; filename="samarth_low_stock_export.csv"',
        });
        return fs.createReadStream(LATEST_EXPORT_PATH).pipe(res);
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

      return sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      const status = err instanceof GatewayError ? err.status : 500;
      const code = err instanceof GatewayError ? err.code : 'INTERNAL_ERROR';
      logActivity('Gateway', status >= 500 ? 'error' : 'warn', `${status} ${code}: ${err.message}`);
      return sendJson(res, status, { ok: false, error: err.message, code });
    }
  };
}

module.exports = {
  createRequestHandler,
};
