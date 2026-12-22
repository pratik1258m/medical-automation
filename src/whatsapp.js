'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const {
  SESSION_ID,
  WA_SESSION_DIR,
  PO_EXPORT_DIR,
  MEDIA_DIR,
  GatewayError,
  nowIstIso,
  normalizePhone,
  toChatId,
  safeFileName,
  stripInvisibleChars,
} = require('./config');
const { db, logActivity, getProfile } = require('./db');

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
  constructor({ onImportOfferSheet = null, onOwnerCommand = null } = {}) {
    this.onImportOfferSheet = onImportOfferSheet;
    this.onOwnerCommand = onOwnerCommand;
    this.client = null;
    this.rawClient = null;
    this.pendingBrowser = null;
    this.startPromise = null;
    this.startGeneration = 0;
    this.startupWatchTimer = null;
    this.authSyncTimer = null;
    this._resetPromise = null;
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
      startingAt: null,
      startingMode: null,
      authStartedAt: null,
      loadingPercent: 0,
      loadingMessage: '',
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
      return fs.existsSync(dir) && fs.readdirSync(dir).length > 0;
    } catch {
      return false;
    }
  }

  async cleanStaleChromeLocks() {
    const dir = this.getSessionDir();
    // On Windows, a crashed/restarted node process can leave child chrome.exe processes
    // holding locks on this exact session folder. Run asynchronously so the HTTP server
    // never blocks, and only target our own session directory.
    if (process.platform === 'win32' && this.hasPersistedSession()) {
      await new Promise((resolve) => {
        const needle = `session-${SESSION_ID}`.replace(/'/g, '');
        execFile('powershell.exe', [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `Get-CimInstance Win32_Process -Filter "Name='chrome.exe'" | Where-Object { $_.CommandLine -like '*${needle}*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`,
        ], { timeout: 8000, windowsHide: true }, () => resolve());
      });
    }
    const lockPath = path.join(dir, 'SingletonLock');
    try {
      const target = fs.readlinkSync(lockPath);
      const pidMatch = /-(\d+)$/.exec(target);
      if (pidMatch) {
        const oldPid = Number(pidMatch[1]);
        if (oldPid && oldPid !== process.pid) {
          try {
            process.kill(oldPid, 'SIGTERM');
          } catch { /* already exited */ }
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
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 });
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
    if (this._resetPromise) {
      return this.getPublicState();
    }
    const prevRaw = this.rawClient;
    const wasConnected = this.state.status === 'CONNECTED';
    this.startGeneration += 1;
    this.state.status = 'STARTING';
    this.state.startingAt = nowIstIso();
    this.state.startingMode = 'qr';
    this.state.authStartedAt = null;
    this.state.qrRaw = null;
    this.state.qrSvg = null;
    this.state.qrDataUrl = null;
    this.state.qrUpdatedAt = null;
    this.state.loadingPercent = 0;
    this.state.loadingMessage = '';
    this.state.lastError = null;
    this.state.hostNumber = null;

    this._resetPromise = (async () => {
      try {
        // Only call logout() when actually connected — calling it during STARTING/QR_READY hangs Puppeteer!
        if (wasConnected && prevRaw && typeof prevRaw.logout === 'function') {
          await Promise.race([
            prevRaw.logout().catch(() => {}),
            new Promise((r) => setTimeout(r, 4000)),
          ]);
        }
        await this.stop(true);
        this.state.watchdog.circuitOpen = false;
        this.state.watchdog.circuitOpenReason = '';
        this.state.watchdog.consecutiveSendErrors = 0;
        this.state.watchdog.reconnectAttempts = 0;
        if (this.clearSessionStorage()) {
          logActivity('OpenWA', 'info', 'Logged out and cleared saved WhatsApp session for fresh QR code');
        }
        this.start({ manual: true, allowFreshFallback: false }).catch(() => { /* tracked in openwa.state */ });
      } finally {
        this._resetPromise = null;
      }
    })();

    await Promise.race([this._resetPromise, new Promise((r) => setTimeout(r, 250))]);
    return this.getPublicState();
  }

  getPublicState() {
    this.refreshMetrics();
    const qrAgeSec = this.state.qrUpdatedAt
      ? Math.max(0, Math.round((Date.now() - Date.parse(this.state.qrUpdatedAt)) / 1000))
      : null;
    const qrRefreshInSec = qrAgeSec === null ? null : Math.max(0, 150 - qrAgeSec);
    return {
      ...this.state,
      qrAgeSec,
      qrRefreshInSec,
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
    if (!cfg.watchdogEnabled || !this.desiredActive || this.recovering || this._resetPromise || this.state.watchdog.circuitOpen) return;
    if (this.state.status === 'STARTING' || this.state.status === 'AUTHENTICATING') return;
    if (this.state.status === 'QR_READY') {
      // WhatsApp stops issuing new QR challenges after ~2 minutes of inactivity; auto-refresh so the code stays scannable.
      const qrAgeMs = this.state.qrUpdatedAt ? (Date.now() - Date.parse(this.state.qrUpdatedAt)) : 0;
      if (qrAgeMs > 150_000) {
        logActivity('Watchdog', 'info', `WhatsApp QR code expired (${Math.round(qrAgeMs / 1000)}s old) — refreshing automatically`);
        this.attemptRecovery('Expired QR auto-refresh').catch(() => {});
      }
      return;
    }

    if (!this.client) {
      await this.attemptRecovery('Client handle missing while session active');
      return;
    }

    try {
      const hostNum = await Promise.race([
        this.client.getHostNumber(),
        new Promise((_, reject) => setTimeout(() => reject(new Error('Heartbeat timeout')), 30_000)),
      ]);
      if (hostNum) this.state.hostNumber = hostNum;
      this.state.watchdog.lastHeartbeatAt = nowIstIso();
      this.state.watchdog.health = 'HEALTHY';
      this.state.watchdog.reconnectAttempts = 0;
      this.consecutiveHeartbeatFailures = 0;
    } catch (err) {
      this.consecutiveHeartbeatFailures += 1;
      if (this.consecutiveHeartbeatFailures >= 3) {
        this.consecutiveHeartbeatFailures = 0;
        await this.attemptRecovery(`Watchdog heartbeat failed: ${err.message}`);
      } else {
        logActivity('Watchdog', 'warn', `Transient heartbeat check missed (#${this.consecutiveHeartbeatFailures}): ${err.message}`);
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
    if (this.authSyncTimer) {
      clearTimeout(this.authSyncTimer);
      this.authSyncTimer = null;
    }
  }

  async killPendingBrowser() {
    const browser = this.pendingBrowser || this.rawClient?.pupBrowser || null;
    this.pendingBrowser = null;
    if (!browser) return;
    let pid = null;
    try {
      if (typeof browser.processId === 'function') pid = browser.processId();
      else if (typeof browser.process === 'function' && browser.process()) pid = browser.process().pid;
    } catch { /* ignore */ }
    try {
      await Promise.race([
        browser.close(),
        new Promise((resolve) => setTimeout(resolve, 2500)),
      ]);
    } catch { /* ignore */ }
    if (pid) {
      if (process.platform === 'win32') {
        await new Promise((resolve) => {
          execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { timeout: 5000, windowsHide: true }, () => resolve());
        });
      } else {
        try {
          process.kill(pid, 'SIGKILL');
        } catch { /* already exited */ }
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
    // WhatsApp re-issues its QR challenge every ~20 seconds. Logging each one
    // produced more than a thousand identical rows and drowned out everything
    // else in the activity log — announce it once per start, then at most
    // occasionally when it actually rotates.
    const nowMs = Date.now();
    if (this._qrLoggedGen !== this.startGeneration) {
      this._qrLoggedGen = this.startGeneration;
      this._qrLastLoggedAt = nowMs;
      logActivity('OpenWA', 'info', 'WhatsApp QR code ready for scanning');
    } else if (!this._qrLastLoggedAt || nowMs - this._qrLastLoggedAt > 10 * 60 * 1000) {
      this._qrLastLoggedAt = nowMs;
      logActivity('OpenWA', 'info', 'WhatsApp QR code refreshed — scan the new code on the WhatsApp page');
    }
  }

  async start({ manual = false, allowFreshFallback = true } = {}) {
    this.desiredActive = true;
    if (this.client) return this.state;
    if (this.startPromise && (this.state.status === 'STARTING' || this.state.status === 'QR_READY')) {
      return this.startPromise;
    }

    if (manual) {
      this.state.watchdog.circuitOpen = false;
      this.state.watchdog.circuitOpenReason = '';
      this.state.watchdog.consecutiveSendErrors = 0;
      this.state.watchdog.reconnectAttempts = 0;
    }

    const myGen = ++this.startGeneration;
    const hadSavedSession = this.hasPersistedSession();
    this.clearStartupWatch();
    this.state.status = 'STARTING';
    this.state.startingAt = nowIstIso();
    this.state.startingMode = hadSavedSession ? 'restore' : 'qr';
    this.state.authStartedAt = null;
    this.state.loadingPercent = 0;
    this.state.loadingMessage = '';
    this.state.lastError = null;
    this.state.qrRaw = null;
    this.state.qrSvg = null;
    this.state.qrDataUrl = null;
    this.state.qrUpdatedAt = null;
    this.startWatchdog();
    logActivity('OpenWA', 'info', `Starting persistent WhatsApp session "${SESSION_ID}" (${hadSavedSession ? 'restoring saved profile' : 'waiting for QR scan'})`);

    const authTimeoutMs = Math.max(45_000, Math.min(120_000, Number(process.env.WA_AUTH_TIMEOUT_MS || 90_000)));
    const startupTimeoutMs = Math.max(authTimeoutMs + 30_000, Math.min(150_000, Number(process.env.OPENWA_STARTUP_TIMEOUT_MS || 120_000)));
    this.startupWatchTimer = setTimeout(() => {
      if (this.startGeneration !== myGen || this.state.status !== 'STARTING') return;
      this.startGeneration += 1;
      this.startPromise = null;
      this.state.status = 'ERROR';
      this.state.lastError = 'Timed out waiting for WhatsApp Web startup. Click New QR / Reset to retry.';
      this.state.watchdog.health = 'IDLE';
      logActivity('OpenWA', 'error', this.state.lastError);
      this.killPendingBrowser().catch(() => {});
    }, startupTimeoutMs);
    if (typeof this.startupWatchTimer.unref === 'function') this.startupWatchTimer.unref();

    this.startPromise = (async () => {
      let wwebClient = null;
      let readyPollTimer = null;
      const clearReadyPoll = () => {
        if (readyPollTimer) {
          clearInterval(readyPollTimer);
          readyPollTimer = null;
        }
      };

      try {
        const { Client, LocalAuth, MessageMedia } = require('whatsapp-web.js');
        const self = this;
        await this.cleanStaleChromeLocks();

        const defaultUa = process.platform === 'win32'
          ? 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36'
          : 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36';
        wwebClient = new Client({
          authStrategy: new LocalAuth({ clientId: SESSION_ID, dataPath: WA_SESSION_DIR }),
          authTimeoutMs,
          qrMaxRetries: 0,
          userAgent: process.env.WA_USER_AGENT || defaultUa,
          puppeteer: {
            headless: process.env.OPENWA_HEADLESS !== 'false',
            executablePath: findChromeExecutable(),
            args: [
              '--no-sandbox',
              '--disable-setuid-sandbox',
              '--disable-dev-shm-usage',
              '--disable-gpu',
              '--disable-software-rasterizer',
              '--disable-extensions',
              '--disable-background-networking',
              '--disable-sync',
              '--disable-translate',
              '--no-first-run',
              '--mute-audio',
              '--js-flags=--max-old-space-size=384',
            ],
          },
        });
        if (wwebClient.authStrategy && typeof wwebClient.authStrategy.logout === 'function') {
          const origLogout = wwebClient.authStrategy.logout.bind(wwebClient.authStrategy);
          wwebClient.authStrategy.logout = async () => {
            try {
              await origLogout();
            } catch (err) {
              if (!/EBUSY|EPERM|ENOTEMPTY|ENOENT/i.test(String(err?.message || err))) throw err;
            }
          };
        }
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
          let settled = false;
          const finishReady = () => {
            if (settled) return;
            settled = true;
            clearReadyPoll();
            resolve();
          };

          wwebClient.on('qr', (qr) => {
            self.captureQr(qr, myGen);
          });
          wwebClient.on('loading_screen', (percent, message) => {
            if (self.startGeneration !== myGen || !self.desiredActive || settled || self.client || self.state.status === 'CONNECTED') return;
            self.clearStartupWatch();
            self.state.status = 'AUTHENTICATING';
            if (!self.state.authStartedAt) self.state.authStartedAt = nowIstIso();
            self.state.loadingPercent = Math.max(0, Math.min(100, Number(percent || 0)));
            self.state.loadingMessage = String(message || 'Syncing chats…').slice(0, 80);
            self.state.qrRaw = null;
            self.state.qrSvg = null;
            self.state.qrDataUrl = null;
            self.authSyncTimer = setTimeout(() => {
              if (self.startGeneration !== myGen || self.state.status !== 'AUTHENTICATING') return;
              self.startGeneration += 1;
              self.startPromise = null;
              self.state.status = 'ERROR';
              self.state.lastError = 'Timed out while syncing WhatsApp chats after scan. Click New QR / Reset to retry.';
              logActivity('OpenWA', 'error', self.state.lastError);
              self.killPendingBrowser().catch(() => {});
            }, 120_000);
            if (typeof self.authSyncTimer.unref === 'function') self.authSyncTimer.unref();
          });
          wwebClient.on('authenticated', () => {
            if (self.startGeneration !== myGen || settled || self.client || self.state.status === 'CONNECTED') return;
            self.clearStartupWatch();
            self.state.status = 'AUTHENTICATING';
            if (!self.state.authStartedAt) self.state.authStartedAt = nowIstIso();
            self.state.qrRaw = null;
            self.state.qrSvg = null;
            self.state.qrDataUrl = null;
            logActivity('OpenWA', 'info', 'WhatsApp Web authenticated (persistent profile saved on disk)');
            self.authSyncTimer = setTimeout(() => {
              if (self.startGeneration !== myGen || self.state.status !== 'AUTHENTICATING') return;
              self.startGeneration += 1;
              self.startPromise = null;
              self.state.status = 'ERROR';
              self.state.lastError = 'Authenticated, but WhatsApp Web did not finish loading. Click Connect to retry.';
              logActivity('OpenWA', 'error', self.state.lastError);
              self.killPendingBrowser().catch(() => {});
            }, 120_000);
            if (typeof self.authSyncTimer.unref === 'function') self.authSyncTimer.unref();
            // Workaround for modern WhatsApp Web builds where Events.READY may be swallowed in page callback after ClientInfo is already populated.
            clearReadyPoll();
            readyPollTimer = setInterval(async () => {
              if (settled || self.startGeneration !== myGen || !self.desiredActive) {
                clearReadyPoll();
                return;
              }
              try {
                if (wwebClient.info && wwebClient.pupPage) {
                  const sockState = await wwebClient.getState().catch(() => null);
                  if (sockState === 'CONNECTED') {
                    await wwebClient.attachEventListeners().catch(() => {});
                    finishReady();
                  }
                }
              } catch { /* wait next tick */ }
            }, 1500);
            if (typeof readyPollTimer.unref === 'function') readyPollTimer.unref();
          });
          wwebClient.on('auth_failure', (msg) => {
            clearReadyPoll();
            if (self.startGeneration !== myGen) return;
            if (!settled) {
              settled = true;
              reject(new Error(`WhatsApp authentication failed: ${msg || 'session rejected'}`));
            }
          });
          wwebClient.on('ready', () => {
            if (self.startGeneration !== myGen) return;
            finishReady();
          });
          wwebClient.on('disconnected', (reason) => {
            clearReadyPoll();
            if (self.startGeneration !== myGen || self._resetPromise) return;
            const reasonStr = String(reason || '');
            logActivity('OpenWA', 'warn', `WhatsApp session disconnected: ${reasonStr || 'unknown'}`);
            self.client = null;
            self.rawClient = null;
            if (/logout|conflict|unpaired/i.test(reasonStr)) {
              // Avoid racing whatsapp-web.js's own framenavigated logout cleanup (caused "detached Frame").
              self.clearStartupWatch();
              self.startGeneration += 1;
              self.startPromise = null;
              self.state.status = 'DISCONNECTED';
              self.state.hostNumber = null;
              self.state.lastError = `WhatsApp logged out (${reasonStr}). Click Connect / New QR to link again.`;
              self.state.watchdog.health = 'IDLE';
              self.desiredActive = false;
              self.stopWatchdog();
              setTimeout(() => {
                this.killPendingBrowser().catch(() => {});
                this.clearSessionStorage();
              }, 1200).unref();
            } else if (self.desiredActive) {
              self.state.status = 'DISCONNECTED';
              self.attemptRecovery(`Disconnected (${reasonStr || 'connection drop'})`);
            }
          });
        });

        await Promise.race([
          Promise.all([wwebClient.initialize(), readyPromise]),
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

        clearReadyPoll();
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
        this.state.qrUpdatedAt = null;
        this.state.startingAt = null;
        this.state.startingMode = null;
        this.state.authStartedAt = null;
        this.state.loadingPercent = 0;
        this.state.loadingMessage = '';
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

        const resolveSenderDetails = async (rawSender, rawMsg) => {
          const jid = String(rawSender || '');
          if (jid.endsWith('@c.us') || jid.endsWith('@s.whatsapp.net')) {
            return { id: jid, pn: jid, phoneNumber: '' };
          }
          let pn = '';
          let phoneNumber = '';
          if (typeof wwebClient.getContactLidAndPhone === 'function' && jid) {
            try {
              const res = await wwebClient.getContactLidAndPhone([jid]);
              if (Array.isArray(res) && res[0]?.pn) pn = String(res[0].pn);
            } catch { /* ignore */ }
          }
          if (!pn && rawMsg && typeof rawMsg.getContact === 'function') {
            try {
              const contact = await rawMsg.getContact();
              if (contact?.id?._serialized && /@c\.us$/i.test(contact.id._serialized)) {
                pn = contact.id._serialized;
              } else if (contact?.number && String(contact.number) !== jid.replace(/@.*$/, '')) {
                phoneNumber = String(contact.number);
              }
            } catch { /* ignore */ }
          }
          return { id: jid, pn, phoneNumber };
        };

        wwebClient.on('message', async (m) => {
          const senderDetails = await resolveSenderDetails(m.author || m.from, m);
          const wrapped = {
            from: m.from,
            fromMe: Boolean(m.fromMe),
            isGroupMsg: String(m.from || '').endsWith('@g.us'),
            type: m.type,
            filename: m._data?.filename || '',
            caption: m._data?.caption || '',
            body: m.body || '',
            sender: senderDetails,
            _raw: m,
          };
          await this.handleIncomingMessage(wrapped);
        });

        return this.state;
      } catch (err) {
        clearReadyPoll();
        this.clearStartupWatch();
        if (wwebClient) await wwebClient.destroy().catch(() => {});
        await this.killPendingBrowser();
        this.rawClient = null;
        if (this.startGeneration !== myGen || !this.desiredActive) {
          return this.state;
        }
        const isStaleSessionTimeout = /waiting failed|auth timeout|session rejected/i.test(String(err && err.message ? err.message : err));
        if (allowFreshFallback && hadSavedSession && !this.state.qrRaw && !this.state.qrDataUrl && isStaleSessionTimeout) {
          logActivity('OpenWA', 'warn', 'Saved WhatsApp session stalled on startup; clearing stale profile and retrying fresh QR');
          this.clearSessionStorage();
          this.startPromise = null;
          this.state.status = 'STOPPED';
          return this.start({ manual, allowFreshFallback: false });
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
    this.state.startingAt = null;
    this.state.startingMode = null;
    this.state.authStartedAt = null;
    this.state.loadingPercent = 0;
    this.state.loadingMessage = '';
    logActivity('OpenWA', 'info', 'WhatsApp session stopped (saved profile preserved on disk)');
    return this.state;
  }

  async handleIncomingMessage(msg) {
    try {
      if (!msg || msg.fromMe || msg.isGroupMsg || msg.from === 'status@broadcast') return;
      let resolvedPn = msg.sender?.pn || '';
      let resolvedNumber = msg.sender?.phoneNumber || '';
      const rawSenderId = String(msg.sender?.id || msg.from || '');
      if (!resolvedPn && !resolvedNumber && rawSenderId && !/@c\.us$/i.test(rawSenderId) && this.rawClient) {
        if (typeof this.rawClient.getContactLidAndPhone === 'function') {
          try {
            const lidRes = await this.rawClient.getContactLidAndPhone([rawSenderId]);
            if (Array.isArray(lidRes) && lidRes[0]?.pn) resolvedPn = String(lidRes[0].pn);
          } catch { /* ignore */ }
        }
        if (!resolvedPn && msg._raw && typeof msg._raw.getContact === 'function') {
          try {
            const contact = await msg._raw.getContact();
            if (contact?.id?._serialized && /@c\.us$/i.test(contact.id._serialized)) {
              resolvedPn = contact.id._serialized;
            } else if (contact?.number && String(contact.number) !== rawSenderId.replace(/@.*$/, '')) {
              resolvedNumber = String(contact.number);
            }
          } catch { /* ignore */ }
        }
      }
      const rawPhoneCandidate = [resolvedPn, resolvedNumber, msg.sender?.id, msg.from]
        .find((v) => v && /@c\.us$/i.test(String(v))) || resolvedPn || resolvedNumber || msg.sender?.id || msg.from;
      const senderPhone = normalizePhone(rawPhoneCandidate);
      const replyTarget = (resolvedPn && /@c\.us$/i.test(resolvedPn)) ? resolvedPn : (senderPhone ? `${senderPhone}@c.us` : msg.from);
      if (!this.checkInboundSpam(senderPhone || String(msg.from))) return;
      this.state.messagesIn += 1;

      const isDocument = msg.type === 'document' || /\.(csv|xlsx|xlsm)$/i.test(String(msg.filename || ''));
      const rawMsgText = isDocument ? (msg.caption || '') : (msg.caption || msg.body || msg.selectedButtonId || msg.text || '');
      const text = /^(?:data:image\/|\/9j\/|iVBOR|R0lGOD|UklGR)/i.test(String(rawMsgText || '').trim())
        ? ''
        : stripInvisibleChars(rawMsgText);

      const profile = getProfile(true) || {};
      const ownerWhatsapp = normalizePhone(profile.owner_whatsapp || '');
      if (senderPhone && ownerWhatsapp && senderPhone === ownerWhatsapp && text && this.onOwnerCommand) {
        const ownerRes = await this.onOwnerCommand({ text, senderPhone, replyTarget });
        if (ownerRes && ownerRes.handled) return;
      }

      const activeDist = senderPhone
        ? db.prepare('SELECT * FROM distributor_master WHERE active = 1 AND whatsapp_number = ?').get(senderPhone)
        : null;
      if (!activeDist) {
        logActivity('OpenWA', 'info', `Ignored non-distributor WhatsApp message from ${senderPhone || msg.from}`);
        return;
      }

      if (isDocument && /\.(csv|xlsx|xlsm)$/i.test(String(msg.filename || '')) && this.client && typeof this.client.decryptMedia === 'function' && this.onImportOfferSheet) {
        try {
          const dataUrl = await this.client.decryptMedia(msg);
          const match = /^data:([^;]+);base64,(.+)$/.exec(String(dataUrl || ''));
          if (match) {
            const { imported } = await this.onImportOfferSheet({
              file_base64: match[2],
              filename: msg.filename || 'rates.csv',
              distributorName: activeDist.distributor_name,
            });
            logActivity('Distributor_Offers', 'success', `WhatsApp rate sheet from ${activeDist.distributor_name} (${msg.filename}): imported ${imported} quote(s)`);
            await this.sendText(replyTarget, `Received rate sheet *${msg.filename}* — updated *${imported}* quote(s) for *${activeDist.distributor_name}*.`).catch(() => {});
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

module.exports = {
  OpenWAManager,
};
