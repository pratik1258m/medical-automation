'use strict';

const fs = require('node:fs');
const http = require('node:http');
const { PORT, HOST, N8N_BASE_URL, LATEST_EXPORT_PATH } = require('./src/config');
const { db, logActivity, getProfile } = require('./src/db');
const { OpenWAManager } = require('./src/whatsapp');
const {
  parseSpreadsheetInput,
  importOffersFromParsed,
  scanSamarthExportFolder,
  handleOwnerWhatsAppCommand,
} = require('./src/procurement');
const { syncGmailInvoices, handleOwnerInvoiceCommand } = require('./src/invoices');
const { createRequestHandler } = require('./src/router');

if (!Number.isFinite(PORT) || PORT <= 0 || PORT > 65535) {
  console.error(`FATAL: OPENWA_PORT is not a valid port number (got "${process.env.OPENWA_PORT}").`);
  process.exit(1);
}

const openwa = new OpenWAManager({
  onImportOfferSheet: async ({ file_base64, filename, distributorName }) => {
    const parsed = await parseSpreadsheetInput({ file_base64, filename });
    return importOffersFromParsed(parsed, distributorName);
  },
  onOwnerCommand: async ({ text, senderPhone, replyTarget }) => {
    const invRes = await handleOwnerInvoiceCommand(openwa, { text, replyTarget });
    if (invRes && invRes.handled) return invRes;
    return handleOwnerWhatsAppCommand(openwa, { text, senderPhone, replyTarget });
  },
});

const server = http.createServer(createRequestHandler({ openwa }));

// Without this, EADDRINUSE surfaces as an unhandled 'error' event →
// uncaughtException → a confusing shutdown loop under the supervisor.
server.on('error', (err) => {
  if (err && err.code === 'EADDRINUSE') {
    console.error(`FATAL: port ${PORT} is already in use. Stop the other process or set OPENWA_PORT in .env.`);
    logActivity('Gateway', 'error', `Port ${PORT} already in use`);
    process.exit(1);
  }
  console.error('Gateway server error:', err);
  logActivity('Gateway', 'error', `Server error: ${err && err.message ? err.message : err}`);
});

/** True when automatic Samarth folder processing is switched on in Settings. */
function folderWatchEnabled() {
  const profile = getProfile(true) || {};
  return profile.workflow2_enabled !== 0 && profile.workflow2_enabled !== false;
}

server.listen(PORT, HOST, () => {
  console.log(`Samarth Pharmacy gateway listening on http://${HOST === '0.0.0.0' || HOST === '::' ? 'localhost' : HOST}:${PORT} (n8n: ${N8N_BASE_URL})`);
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

  // Background folder watch every 10s for near real-time Samarth export detection.
  const folderWatchTimer = setInterval(() => {
    if (!folderWatchEnabled()) return;
    scanSamarthExportFolder({ force: false, openwa }).catch((err) => logActivity('SamarthFolderWatch', 'warn', err.message));
  }, 10000);
  folderWatchTimer.unref();

  let lastEveningScanDate = '';
  const dailyScheduleTimer = setInterval(() => {
    try {
      const istNow = new Date(Date.now() + 330 * 60 * 1000);
      const today = istNow.toISOString().slice(0, 10);
      const hour = istNow.getUTCHours();
      const profile = getProfile(true) || {};
      // hour >= 20 (not === 20) so a restart after 8 PM still catches up on
      // today's run instead of silently skipping it until tomorrow.
      if (hour >= 20 && profile.workflow2_enabled && lastEveningScanDate !== today) {
        scanSamarthExportFolder({ force: false, openwa })
          .then(() => { lastEveningScanDate = today; })
          .catch((err) => {
            // Leave the date unset so the next minute retries within the window.
            logActivity('SamarthFolderWatch', 'warn', `Evening scan failed (will retry): ${err.message}`);
          });
      }
    } catch (err) {
      logActivity('SamarthFolderWatch', 'warn', `Schedule tick error: ${err && err.message ? err.message : err}`);
    }
  }, 60000);
  dailyScheduleTimer.unref();

  // Background Gmail IMAP sync: run once 15s after startup, then every 2 minutes when enabled & configured.
  const runGmailAutoSync = () => {
    const profile = getProfile(true) || {};
    if (!profile.gmail_sync_enabled || !profile.gmail_email || !profile.has_gmail_password) return;
    syncGmailInvoices({ force: false, openwa, notifyOwner: true }).catch((err) => {
      logActivity('GmailSync', 'warn', `Background sync check failed: ${err.message}`);
    });
  };
  const gmailBootTimer = setTimeout(runGmailAutoSync, 15000);
  if (typeof gmailBootTimer.unref === 'function') gmailBootTimer.unref();
  const gmailWatchTimer = setInterval(runGmailAutoSync, 120000);
  gmailWatchTimer.unref();
});

let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`Shutting down gateway (${signal})...`);

  // Give in-flight requests (a PO dispatch, a DB write) a chance to finish
  // before the process disappears. Previously process.exit(0) ran immediately
  // after an un-awaited server.close(), killing them mid-flight.
  const deadline = setTimeout(() => process.exit(0), 8000);
  try {
    await openwa.stop();
  } catch (err) {
    console.error('OpenWA shutdown error:', err.message);
  }
  try {
    if (typeof server.closeIdleConnections === 'function') server.closeIdleConnections();
    await new Promise((resolve) => {
      server.close(() => resolve());
      setTimeout(resolve, 5000).unref();
    });
  } catch (err) {
    console.error('HTTP server close error:', err.message);
  }
  try { db.close(); } catch (err) { console.error('Database close error:', err.message); }
  clearTimeout(deadline);
  process.exit(0);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('unhandledRejection', (err) => {
  const msg = String(err && err.message ? err.message : err);
  if (/detached frame|target closed|session closed|execution context was destroyed/i.test(msg)) {
    console.warn('Ignored transient Puppeteer teardown rejection:', msg);
    return;
  }
  console.error('Unhandled promise rejection:', err);
  logActivity('Gateway', 'error', `Unhandled rejection: ${msg}`);
});
process.on('uncaughtException', (err) => {
  console.error('Uncaught exception:', err);
  logActivity('Gateway', 'error', `Uncaught exception: ${err && err.message ? err.message : err}`);
  shutdown('uncaughtException');
});
