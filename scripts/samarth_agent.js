'use strict';

/**
 * Lightweight Samarth Desktop Agent for the Client Windows PC.
 * Replaces the heavy local server.js on low-RAM shop PCs:
 *  1. Watches C:\LM\Orders for new Samarth order exports and forwards them to the VPS gateway (http://127.0.0.1:3001).
 *  2. Receives invoice CSVs from the VPS (via reverse SSH tunnel on 127.0.0.1:3009), writes them to C:\TRFRECD,
 *     and runs scripts/samarth_automator.py against the local GST Retail Chemist window.
 */

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { execFile } = require('node:child_process');

const ROOT_DIR = path.resolve(__dirname, '..');

function loadDotEnv() {
  const envPath = path.join(ROOT_DIR, '.env');
  if (!fs.existsSync(envPath)) return;
  for (const rawLine of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const k = line.slice(0, eq).trim();
    let v = line.slice(eq + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    if (!(k in process.env)) process.env[k] = v;
  }
}

loadDotEnv();

const AGENT_PORT = Number(process.env.SAMARTH_AGENT_PORT || 3009);
const AGENT_SECRET = String(process.env.GATEWAY_API_SECRET || '').trim();
const VPS_LOCAL_URL = String(process.env.VPS_LOCAL_URL || 'http://127.0.0.1:3001').replace(/\/+$/, '');
const SAMARTH_EXPORT_DIR = String(process.env.SAMARTH_EXPORT_DIR || 'C:\\LM\\Orders').trim();
const SAMARTH_IMPORT_DIR = String(process.env.SAMARTH_IMPORT_DIR || 'C:\\TRFRECD').trim();
const STATE_PATH = path.join(ROOT_DIR, 'data', 'samarth-agent-state.json');

const PY_PATH = path.join(ROOT_DIR, 'scripts', 'samarth_automator.py');
const PY_BIN = ['C:\\Python312\\python.exe', 'C:\\Program Files\\Python312\\python.exe', 'python']
  .find((c) => c === 'python' || fs.existsSync(c));

const DIAG_PATH = path.join(ROOT_DIR, 'scripts', 'samarth_diag.py');
const MODALS_PATH = path.join(ROOT_DIR, 'scripts', 'samarth_modals.py');
const DIAG_SCRIPTS = { map: DIAG_PATH, grid: DIAG_PATH, windows: DIAG_PATH, modals: MODALS_PATH, cleanup: DIAG_PATH, app: DIAG_PATH, mdi: DIAG_PATH, bills: DIAG_PATH, banner: DIAG_PATH, layout: DIAG_PATH, finditem: DIAG_PATH, prompt: DIAG_PATH, probe: DIAG_PATH };

function runPythonFile(scriptPath, args, timeout = 60000, missingMsg = 'Python script not found on client PC.') {
  return new Promise((resolve) => {
    if (!PY_BIN || !fs.existsSync(scriptPath)) {
      return resolve({ ok: false, error: missingMsg });
    }
    execFile(PY_BIN, [scriptPath, ...args], { timeout, windowsHide: true }, (err, stdout, stderr) => {
      try {
        resolve(JSON.parse(String(stdout || '').trim()));
      } catch {
        const msg = err?.killed
          ? `Timed out after ${Math.round(timeout / 1000)}s waiting for GST Retail Chemist.`
          : (String(stderr || '').trim() || err?.message || String(stdout || '').trim() || 'No output from script');
        resolve({
          ok: false,
          error: msg,
          exit_code: err && typeof err.code === 'number' ? err.code : null,
          stdout: String(stdout || '').slice(0, 4000),
          stderr: String(stderr || '').slice(0, 4000),
        });
      }
    });
  });
}

let activePythonChild = null;

function runPython(args, timeout = 60000) {
  return new Promise((resolve) => {
    if (!PY_BIN || !fs.existsSync(PY_PATH)) {
      return resolve({ ok: false, error: 'Python samarth_automator.py not found on client PC.' });
    }
    const child = execFile(PY_BIN, [PY_PATH, ...args], { timeout, windowsHide: true }, (err, stdout, stderr) => {
      if (activePythonChild === child) activePythonChild = null;
      try {
        resolve(JSON.parse(String(stdout || '').trim()));
      } catch {
        const msg = err?.killed
          ? `Timed out after ${Math.round(timeout / 1000)}s waiting for GST Retail Chemist.`
          : (String(stderr || '').trim() || err?.message || String(stdout || '').trim() || 'No output from samarth_automator.py');
        resolve({ ok: false, error: msg });
      }
    });
    activePythonChild = child;
  });
}

function killActivePython() {
  const child = activePythonChild;
  if (!child || !child.pid) return { ok: true, killed: false, message: 'No active automation process.' };
  const pid = child.pid;
  activePythonChild = null;
  return new Promise((resolve) => {
    if (process.platform === 'win32') {
      execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 8000 }, (err) => {
        if (err) {
          try { child.kill('SIGKILL'); } catch {}
        }
        resolve({ ok: true, killed: true, pid });
      });
    } else {
      try { child.kill('SIGTERM'); } catch {}
      resolve({ ok: true, killed: true, pid });
    }
  });
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (c) => {
      raw += c;
      if (raw.length > 15 * 1024 * 1024) {
        req.destroy();
        reject(new Error('Payload too large'));
      }
    });
    req.on('end', () => {
      if (!raw.trim()) return resolve({});
      try { resolve(JSON.parse(raw)); } catch { reject(new Error('Invalid JSON body')); }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function checkAuth(req) {
  if (!AGENT_SECRET) return true;
  return String(req.headers['x-gateway-secret'] || '').trim() === AGENT_SECRET;
}

// One Samarth UI action at a time. Two python runs driving the same VB6 windows at
// once steal focus and clicks from each other, which makes "Proceed to Mapping"
// succeed instantly one time and do nothing the next. Mutating actions fail fast
// with 409 SAMARTH_BUSY; read-only inspect waits up to `waitMs`.
let samarthBusyLabel = '';
const samarthWaiters = [];

function samarthAcquire(label, waitMs) {
  if (!samarthBusyLabel) {
    samarthBusyLabel = label;
    return Promise.resolve(true);
  }
  if (waitMs <= 0) return Promise.resolve(false);
  return new Promise((resolve) => {
    const entry = { label, resolve, timer: null };
    entry.timer = setTimeout(() => {
      const i = samarthWaiters.indexOf(entry);
      if (i >= 0) samarthWaiters.splice(i, 1);
      resolve(false);
    }, waitMs);
    samarthWaiters.push(entry);
  });
}

function samarthRelease() {
  const next = samarthWaiters.shift();
  if (next) {
    clearTimeout(next.timer);
    samarthBusyLabel = next.label;
    next.resolve(true);
  } else {
    samarthBusyLabel = '';
  }
}

async function runLocked(res, label, waitMs, fn) {
  const got = await samarthAcquire(label, waitMs);
  if (!got) {
    return sendJson(res, 409, {
      ok: false,
      code: 'SAMARTH_BUSY',
      error: `Samarth is busy: ${samarthBusyLabel || 'another automation'} is running. Wait for it to finish, then retry.`,
    });
  }
  try {
    await fn();
  } finally {
    samarthRelease();
  }
}

function writeImportCsv(filename, csvText) {
  const safeName = path.basename(String(filename || 'invoice.csv')).replace(/[<>:"/\\|?*]+/g, '_');
  fs.mkdirSync(SAMARTH_IMPORT_DIR, { recursive: true });
  const target = path.join(SAMARTH_IMPORT_DIR, safeName);
  const tmp = `${target}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, String(csvText || ''), 'utf8');
  fs.renameSync(tmp, target);
  return target;
}

function loadWatchState() {
  try { return JSON.parse(fs.readFileSync(STATE_PATH, 'utf8')); } catch { return { lastKey: '' }; }
}

function saveWatchState(state) {
  try {
    fs.mkdirSync(path.dirname(STATE_PATH), { recursive: true });
    fs.writeFileSync(STATE_PATH, JSON.stringify(state), 'utf8');
  } catch { /* ignore */ }
}

let scanningOrders = false;
async function scanSamarthOrdersFolder() {
  if (scanningOrders || !SAMARTH_EXPORT_DIR || !fs.existsSync(SAMARTH_EXPORT_DIR)) return;
  scanningOrders = true;
  try {
    const files = fs.readdirSync(SAMARTH_EXPORT_DIR)
      .filter((f) => /\.(csv|xlsx|xlsm|xls|tsv)$/i.test(f) && !f.startsWith('~') && !f.startsWith('.'))
      .map((f) => {
        const full = path.join(SAMARTH_EXPORT_DIR, f);
        const st = fs.statSync(full);
        return { name: f, full, mtimeMs: st.mtimeMs, size: st.size };
      })
      .filter((f) => f.size > 0)
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    if (!files.length) return;

    const latest = files[0];
    const key = `${latest.name}:${Math.round(latest.mtimeMs)}:${latest.size}`;
    const state = loadWatchState();
    if (state.lastKey === key) return;

    const buf = fs.readFileSync(latest.full);
    const payload = /\.(xlsx|xlsm|xls)$/i.test(latest.name)
      ? { filename: latest.name, file_base64: buf.toString('base64'), notify_whatsapp: true }
      : { filename: latest.name, csv_text: buf.toString('utf8'), notify_whatsapp: true };

    const resp = await fetch(`${VPS_LOCAL_URL}/api/po-drafts/generate`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(AGENT_SECRET ? { 'x-gateway-secret': AGENT_SECRET } : {}),
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(45000),
    });
    if (resp.ok) {
      saveWatchState({ lastKey: key, syncedAt: new Date().toISOString() });
      console.log(`[SamarthAgent] Synced new Samarth export ${latest.name} -> VPS`);
    }
  } catch (err) {
    console.warn('[SamarthAgent] Order folder sync error:', err.message);
  } finally {
    scanningOrders = false;
  }
}

const server = http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    const p = u.pathname;

    if (req.method === 'GET' && p === '/health') {
      return sendJson(res, 200, {
        ok: true,
        agent: 'samarth-client-agent',
        export_dir: SAMARTH_EXPORT_DIR,
        import_dir: SAMARTH_IMPORT_DIR,
        python_ok: Boolean(PY_BIN && fs.existsSync(PY_PATH)),
        samarth_busy: samarthBusyLabel || null,
      });
    }

    if (!checkAuth(req)) {
      return sendJson(res, 401, { ok: false, error: 'Unauthorized agent request' });
    }

    if (req.method === 'GET' && p === '/samarth/ui/ocr') {
      const ps = `
Add-Type -AssemblyName System.Drawing
[Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType=WindowsRuntime] | Out-Null
[Windows.Globalization.Language, Windows.Globalization, ContentType=WindowsRuntime] | Out-Null
[Windows.Graphics.Imaging.BitmapDecoder, Windows.Foundation, ContentType=WindowsRuntime] | Out-Null
[Windows.Storage.StorageFile, Windows.Foundation, ContentType=WindowsRuntime] | Out-Null
$tmp = [System.IO.Path]::Combine($env:TEMP, "samarth_ocr.png")
$b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
$bmp = New-Object System.Drawing.Bitmap($b.Width, $b.Height)
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.CopyFromScreen($b.Location, [System.Drawing.Point]::Empty, $b.Size)
$bmp.Save($tmp, [System.Drawing.Imaging.ImageFormat]::Png)
$g.Dispose(); $bmp.Dispose()
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$asTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation\`1' })[0]
function Await($op, $t) { $m = $asTask.MakeGenericMethod($t); $task = $m.Invoke($null, @($op)); $task.Wait(); $task.Result }
$file = Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync($tmp)) ([Windows.Storage.StorageFile])
$stream = Await ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
$dec = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
$sbmp = Await ($dec.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
$eng = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage([Windows.Globalization.Language]::new("en-US"))
$res = Await ($eng.RecognizeAsync($sbmp)) ([Windows.Media.Ocr.OcrResult])
$lines = $res.Lines | ForEach-Object { @{ text=$_.Text; y=[int]($_.Words[0].BoundingRect.Y); x=[int]($_.Words[0].BoundingRect.X) } }
@{ ok=$true; lines=$lines; screenshot_base64=[Convert]::ToBase64String([System.IO.File]::ReadAllBytes($tmp)) } | ConvertTo-Json -Depth 4 -Compress
`;
      const out = await new Promise((resolve) => {
        execFile('powershell.exe', ['-NoProfile', '-Command', `Add-Type -AssemblyName System.Windows.Forms; ${ps}`], { timeout: 15000, windowsHide: true }, (err, stdout, stderr) => {
          try { resolve(JSON.parse(String(stdout || '').trim())); } catch { resolve({ ok: false, error: String(stderr || err?.message || stdout || 'No output') }); }
        });
      });
      return sendJson(res, out.ok ? 200 : 500, out);
    }

    if (req.method === 'GET' && p === '/samarth/db-check') {
      const conn = process.env.SAMARTH_SQL_CONN || 'Server=USER2-PC\\SQLEXPRESS,1433;Integrated Security=True;Connection Timeout=5';
      const ps = `$c = New-Object System.Data.SqlClient.SqlConnection("${conn.replace(/"/g, '')}"); try { $c.Open(); $cmd = $c.CreateCommand(); $cmd.CommandText = "SELECT name FROM sys.databases"; $r = $cmd.ExecuteReader(); $dbs = @(); while($r.Read()){ $dbs += $r[0] }; $c.Close(); @{ok=$true;dbs=$dbs}|ConvertTo-Json -Compress } catch { @{ok=$false;error=$_.Exception.Message}|ConvertTo-Json -Compress }`;
      const out = await new Promise((resolve) => {
        execFile('powershell.exe', ['-NoProfile', '-Command', ps], { timeout: 10000, windowsHide: true }, (err, stdout, stderr) => {
          try { resolve(JSON.parse(String(stdout || '').trim())); } catch { resolve({ ok: false, error: String(stderr || err?.message || stdout || 'No output') }); }
        });
      });
      return sendJson(res, out.ok ? 200 : 409, out);
    }

    if (req.method === 'GET' && p === '/samarth/ui/inspect') {
      return runLocked(res, 'inspect', 15000, async () => {
        const out = await runPython(['inspect'], 30000);
        sendJson(res, out.ok ? 200 : 409, out);
      });
    }

    if (req.method === 'GET' && p === '/samarth/ui/inspect-find') {
      const screen = String(u.searchParams.get('screen') || 'item-master');
      return runLocked(res, 'inspect-find', 15000, async () => {
        const out = await runPython(['inspect-find', '--screen', screen], 35000);
        sendJson(res, out.ok ? 200 : 409, out);
      });
    }

    const b = req.method === 'POST' ? await readJsonBody(req) : {};

    if (req.method === 'POST' && p === '/samarth/ui/cancel') {
      const out = await killActivePython();
      return sendJson(res, 200, out);
    }

    if (req.method === 'POST' && p === '/samarth/ui/diag') {
      return runLocked(res, 'diag', 0, async () => {
      const action = String(b.action || 'map').trim();
      const script = DIAG_SCRIPTS[action];
      if (!script) {
        return sendJson(res, 400, { ok: false, error: `Invalid diag action (use ${Object.keys(DIAG_SCRIPTS).join(', ')}).` });
      }
      // Optional extra positional args, e.g. ["start"] for action "app" or
      // ["SZETALO PLUS 10TAB~15 TAB"] for action "finditem". execFile passes argv
      // directly with no shell, so spaces are safe.
      const extraArgs = (Array.isArray(b.args) ? b.args : [])
        .map((a) => String(a))
        .filter((a) => a.length <= 90 && !/[\r\n\0]/.test(a));
      // OCR dumps can be large; have the script write the JSON to a file and read that
      // back instead of relying on stdout, which execFile may truncate.
      const outFile = path.join(ROOT_DIR, 'data', `.diag-${action}-${process.pid}-${Date.now()}.json`);
      let out = await runPythonFile(script, [action, ...extraArgs, '--out', outFile], 120000, `Python ${path.basename(script)} not found on client PC.`);
      try {
        if (fs.existsSync(outFile)) {
          const parsed = JSON.parse(fs.readFileSync(outFile, 'utf8'));
          out = { ...out, ...parsed };
        }
      } catch { /* keep stdout-parsed result */ }
      try { fs.unlinkSync(outFile); } catch { /* ignore */ }
      sendJson(res, out.ok ? 200 : 409, out);
      });
    }

    if (req.method === 'POST' && p === '/samarth/ui/open') {
      const screen = String(b.screen || 'import').toLowerCase();
      return runLocked(res, 'open-screen', 0, async () => {
        const out = await runPython(['open', '--screen', screen], 30000);
        sendJson(res, out.ok ? 200 : 409, out);
      });
    }

    if (req.method === 'POST' && (p === '/samarth/export-and-check' || p === '/samarth/import-file')) {
      const importLabel = p === '/samarth/import-file' ? 'import-file' : 'check-file';
      return runLocked(res, importLabel, 0, async () => {
      const isImport = p === '/samarth/import-file';
      const targetPath = b.csv_text
        ? writeImportCsv(b.filename || 'invoice.csv', b.csv_text)
        : String(b.csv_path || '').trim();
      if (!targetPath) return sendJson(res, 400, { ok: false, error: 'csv_text or csv_path is required' });
      const fmt = String(b.format || 'Samarth').trim();
      const pyArgs = [isImport ? 'import-file' : 'check-file', '--csv', targetPath, '--format', fmt];
      if (b.supplier_code) pyArgs.push('--supplier-code', String(b.supplier_code).trim());
      else if (b.supplier_name) pyArgs.push('--supplier-name', String(b.supplier_name).trim());
      if (isImport && b.commit === true) pyArgs.push('--commit');
      if (isImport && b.post_update_inward === true) pyArgs.push('--post-update-inward');
      if (isImport && b.reconciled === true) pyArgs.push('--reconciled');
      let tmpPlan = '';
      if (isImport && b.plan) {
        tmpPlan = path.join(ROOT_DIR, 'data', `.agent-import-plan-${process.pid}-${Date.now()}.json`);
        fs.writeFileSync(tmpPlan, JSON.stringify(b.plan), 'utf8');
        pyArgs.push('--plan-file', tmpPlan);
      }
      try {
        const out = await runPython(pyArgs, isImport && tmpPlan ? 300000 : 60000);
        const status = out.ok ? 200 : (/not running|open|dialog/i.test(String(out.error || '')) ? 409 : 500);
        sendJson(res, status, { triggered: true, exported_csv_path: targetPath, format: fmt, ...out });
      } finally {
        if (tmpPlan) { try { fs.unlinkSync(tmpPlan); } catch { /* ignore */ } }
      }
      });
    }

    if (req.method === 'POST' && p === '/samarth/ui/lookup-supplier') {
      return runLocked(res, 'lookup-supplier', 0, async () => {
        const out = await runPython(['lookup-supplier', '--supplier-name', String(b.supplier_name || '')], 30000);
        sendJson(res, out.ok ? 200 : 409, out);
      });
    }

    if (req.method === 'POST' && p === '/samarth/ui/create-company') {
      return runLocked(res, 'create-company', 0, async () => {
        const pyArgs = ['create-company', '--company-name', String(b.name || '').trim()];
        if (b.code) pyArgs.push('--company-code', String(b.code).trim());
        if (b.commit === true) pyArgs.push('--commit');
        const out = await runPython(pyArgs, 35000);
        sendJson(res, out.ok ? 200 : 409, out);
      });
    }

    if (req.method === 'POST' && p === '/samarth/ui/create-item') {
      return runLocked(res, 'create-item', 0, async () => {
        const pyArgs = ['create-item', '--item-desc', String(b.description || '').trim()];
        if (b.item_type) pyArgs.push('--item-type', String(b.item_type));
        if (b.category) pyArgs.push('--category', String(b.category));
        if (b.manufacturer) pyArgs.push('--manufacturer', String(b.manufacturer));
        if (b.company_code) pyArgs.push('--company-code', String(b.company_code));
        if (b.packing) pyArgs.push('--packing', String(b.packing));
        if (b.commit === true) pyArgs.push('--commit');
        const out = await runPython(pyArgs, 35000);
        sendJson(res, out.ok ? 200 : 409, out);
      });
    }

    if (req.method === 'POST' && p === '/samarth/ensure-masters') {
      return runLocked(res, 'ensure-masters', 0, async () => {
        const tmpPlan = path.join(ROOT_DIR, 'data', `.agent-plan-${process.pid}-${Date.now()}.json`);
        fs.writeFileSync(tmpPlan, JSON.stringify(b.plan || {}), 'utf8');
        try {
          const pyArgs = ['ensure-masters', '--plan-file', tmpPlan];
          if (b.commit === true) pyArgs.push('--commit');
          const out = await runPython(pyArgs, 300000);
          sendJson(res, out.ok ? 200 : 409, out);
        } finally {
          try { fs.unlinkSync(tmpPlan); } catch { /* ignore */ }
        }
      });
    }

    if (req.method === 'POST' && p === '/samarth/ui/confirm-update-inward') {
      return runLocked(res, 'confirm-update-inward', 0, async () => {
        const out = await runPython(['confirm-update-inward'], 30000);
        sendJson(res, out.ok ? 200 : 409, out);
      });
    }

    if (req.method === 'POST' && p === '/samarth/ui/map-unmapped') {
      // Re-run ONLY the item-mapping step for a bill that is already imported into
      // Samarth. The Python side opens Map Items, loads the bill, runs AUTO Map,
      // creates missing masters, runs AUTO Map again, then manually maps what is left.
      return runLocked(res, 'map-unmapped', 0, async () => {
      const pyArgs = ['map-unmapped'];
      if (String(b.bill_no || '').trim()) pyArgs.push('--bill-no', String(b.bill_no).trim());
      if (b.commit === true) pyArgs.push('--commit');
      if (b.post_update_inward === true) pyArgs.push('--post-update-inward');
      if (b.reconciled === true) pyArgs.push('--reconciled');
      let tmpPlan = '';
      if (b.plan) {
        tmpPlan = path.join(ROOT_DIR, 'data', `.map-plan-${process.pid}-${Date.now()}.json`);
        fs.writeFileSync(tmpPlan, JSON.stringify(b.plan), 'utf8');
        pyArgs.push('--plan-file', tmpPlan);
      }
      const outFile = path.join(ROOT_DIR, 'data', `.map-unmapped-${process.pid}-${Date.now()}.json`);
      try {
        let out = await runPythonFile(PY_PATH, [...pyArgs, '--out', outFile], tmpPlan ? 300000 : 180000,
          'Python samarth_automator.py not found on client PC.');
        try {
          if (fs.existsSync(outFile)) {
            const parsed = JSON.parse(fs.readFileSync(outFile, 'utf8'));
            out = { ...out, ...parsed };
          }
        } catch { /* keep stdout-parsed result */ }
        const status = out.ok ? 200 : (/not running|open|dialog/i.test(String(out.error || '')) ? 409 : 500);
        sendJson(res, status, { triggered: true, ...out });
      } finally {
        if (tmpPlan) { try { fs.unlinkSync(tmpPlan); } catch { /* ignore */ } }
        try { fs.unlinkSync(outFile); } catch { /* ignore */ }
      }
      });
    }

    return sendJson(res, 404, { ok: false, error: 'Unknown agent route' });
  } catch (err) {
    return sendJson(res, 500, { ok: false, error: err.message });
  }
});

server.on('error', (err) => {
  if (err && err.code === 'EADDRINUSE') {
    // A second agent instance (e.g. a duplicate run-agent.cmd loop) exits cleanly
    // instead of crashing with a stack trace every few seconds.
    console.log(`[SamarthAgent] Port ${AGENT_PORT} is already served by another agent instance. Duplicate exits.`);
    process.exit(0);
  }
  console.error('[SamarthAgent] Server error:', err && err.message ? err.message : err);
  process.exit(1);
});

server.listen(AGENT_PORT, '127.0.0.1', () => {
  console.log(`[SamarthAgent] Listening on http://127.0.0.1:${AGENT_PORT} (Orders: ${SAMARTH_EXPORT_DIR} -> ${VPS_LOCAL_URL})`);
  setTimeout(scanSamarthOrdersFolder, 5000).unref();
  setInterval(scanSamarthOrdersFolder, 10000).unref();
});
