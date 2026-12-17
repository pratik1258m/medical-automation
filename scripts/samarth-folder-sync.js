'use strict';

/**
 * Lightweight shop-PC folder watcher for VPS deployments (Option A).
 * Watches SAMARTH_EXPORT_DIR and uploads new CSV/XLSX files to the cloud gateway.
 *
 * Env:
 *   SAMARTH_EXPORT_DIR   Folder where Samarth exports order/stock files
 *   GATEWAY_URL          Cloud gateway base URL (e.g. https://your-vps.example)
 *   GATEWAY_API_SECRET   Shared secret matching the VPS .env
 */
const fs = require('node:fs');
const path = require('node:path');

const EXPORT_DIR = path.resolve(process.env.SAMARTH_EXPORT_DIR || '.');
const GATEWAY_URL = String(process.env.GATEWAY_URL || 'http://127.0.0.1:3001').replace(/\/$/, '');
const SECRET = String(process.env.GATEWAY_API_SECRET || '').trim();
const POLL_MS = Math.max(5000, Number(process.env.POLL_MS || 20000));
const STATE_FILE = path.join(EXPORT_DIR, '.samarth-sync-state.json');

if (!SECRET) {
  console.error('Missing GATEWAY_API_SECRET environment variable.');
  process.exit(1);
}

let lastKey = '';
try { lastKey = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')).lastKey || ''; } catch {}

async function scanOnce() {
  if (!fs.existsSync(EXPORT_DIR)) return;
  const files = fs.readdirSync(EXPORT_DIR)
    .filter((f) => /\.(csv|xlsx|xlsm|xls|tsv)$/i.test(f) && !f.startsWith('.'))
    .map((f) => {
      const full = path.join(EXPORT_DIR, f);
      const st = fs.statSync(full);
      return { name: f, full, mtimeMs: st.mtimeMs, size: st.size };
    })
    .filter((f) => f.size > 0)
    .sort((a, b) => b.mtimeMs - a.mtimeMs);

  const latest = files[0];
  if (!latest) return;
  const key = `${latest.full}::${Math.floor(latest.mtimeMs)}::${latest.size}`;
  if (key === lastKey) return;

  const buf = fs.readFileSync(latest.full);
  const res = await fetch(`${GATEWAY_URL}/api/workflows/po-upload`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-samarth-secret': SECRET },
    body: JSON.stringify({ filename: latest.name, file_base64: buf.toString('base64') }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    console.error(`[sync] Upload failed (${res.status}):`, body.error || res.statusText);
    return;
  }
  lastKey = key;
  try { fs.writeFileSync(STATE_FILE, JSON.stringify({ lastKey, syncedAt: new Date().toISOString() }), 'utf8'); } catch {}
  console.log(`[sync] Uploaded ${latest.name} -> Draft ${body.draft?.draft_id || 'ok'}`);
}

console.log(`Watching ${EXPORT_DIR} -> ${GATEWAY_URL} every ${POLL_MS / 1000}s`);
scanOnce().catch((err) => console.error('[sync]', err.message));
setInterval(() => { scanOnce().catch((err) => console.error('[sync]', err.message)); }, POLL_MS);
