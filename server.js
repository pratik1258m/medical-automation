'use strict';

const fs = require('node:fs');
const http = require('node:http');
const { PORT, HOST, N8N_BASE_URL, LATEST_EXPORT_PATH } = require('./src/config');
const { db, logActivity, getProfile } = require('./src/db');
const { OpenWAManager } = require('./src/whatsapp');
const { parseSpreadsheetInput, importOffersFromParsed, scanSamarthExportFolder } = require('./src/procurement');
const { createRequestHandler } = require('./src/router');

const openwa = new OpenWAManager({
  onImportOfferSheet: async ({ file_base64, filename, distributorName }) => {
    const parsed = await parseSpreadsheetInput({ file_base64, filename });
    return importOffersFromParsed(parsed, distributorName);
  },
});

const server = http.createServer(createRequestHandler({ openwa }));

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
    scanSamarthExportFolder({ force: false, openwa }).catch((err) => logActivity('SamarthFolderWatch', 'warn', err.message));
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
        scanSamarthExportFolder({ force: false, openwa }).catch((err) => logActivity('SamarthFolderWatch', 'warn', err.message));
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
