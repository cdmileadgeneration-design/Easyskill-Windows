const express = require('express');
const cors = require('cors');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const path = require('path');
const os = require('os');
const fs = require('fs');
const crypto = require('crypto');

const CFG = require('./config');
const { createDatastore } = require('./lib/db');
const { hhmmToMinutes, minutesToHhmm, normalizeWorkHours } = require('./lib/db/shared');
const { createStorage, storageFor } = require('./lib/storage');

const app = express();

// ---------------------------------------------------------------------------
// Configuration (.env + config.json, see config.js for precedence)
// ---------------------------------------------------------------------------
const PORT = CFG.dashboard.port;
const HOST = CFG.dashboard.host;
const { jwtSecret: JWT_SECRET, agentKey: AGENT_KEY } = CFG.security;
const ADMIN_USER = CFG.security.adminUser;
const ADMIN_PASSWORD = CFG.security.adminPassword;
const ADMIN_PASSWORD_HASH = CFG.security.adminPasswordHash;
const SESSION_TIMEOUT = CFG.security.sessionTimeout;
const RETENTION_DAYS = CFG.monitoring.dataRetentionDays;
const LOGIN_LIMIT = CFG.security.loginRateLimit;
const API_LIMIT = CFG.security.apiRateLimit;

if (!CFG.configExists) {
  console.warn(`[Config] ${CFG.CONFIG_PATH} not found - using .env / defaults. Run setup.bat to generate it.`);
}
if (!JWT_SECRET || JWT_SECRET === 'change-this-to-secure-random-string') {
  console.warn('[Security] WARNING: weak/missing jwtSecret - set security.jwtSecret in config.json or JWT_SECRET in .env');
}
if (!AGENT_KEY) {
  console.warn('[Security] WARNING: no agent key configured - remote agents will be rejected');
}

let db = null;        // datastore (mongodb | sqlite) - assigned in start()
let storage = null;   // storage adapter (cloudinary | s3 | local) - assigned in start()

// ---------------------------------------------------------------------------
// Dashboard settings (editable from Settings tab, stored next to the database
// so they survive restarts and are shared by every dashboard user)
// ---------------------------------------------------------------------------
const SETTINGS_PATH = path.join(path.dirname(CFG.database.auditPath), 'dashboard-settings.json');

function readSettings() {
  try {
    const parsed = JSON.parse(fs.readFileSync(SETTINGS_PATH, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch (e) {
    return {};
  }
}

function writeSettings(settings) {
  fs.mkdirSync(path.dirname(SETTINGS_PATH), { recursive: true });
  const tmp = `${SETTINGS_PATH}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(settings, null, 2), 'utf8');
  fs.renameSync(tmp, SETTINGS_PATH);
}

// A watchlist entry is { label, terms[] }. Validation is deliberately strict so
// a malformed save can never disable the alerting by accident.
function validateWatchlist(raw) {
  if (!Array.isArray(raw)) throw Object.assign(new Error('watchlist must be an array'), { status: 400 });
  if (raw.length > 200) throw Object.assign(new Error('watchlist is limited to 200 entries'), { status: 400 });
  const clean = [];
  for (const entry of raw) {
    const label = String(entry?.label ?? '').trim();
    const terms = (Array.isArray(entry?.terms) ? entry.terms : [])
      .map(t => String(t ?? '').trim().toLowerCase()).filter(Boolean);
    if (!label) throw Object.assign(new Error('every entry needs a name'), { status: 400 });
    if (label.length > 60) throw Object.assign(new Error(`entry name too long: ${label.slice(0, 60)}...`), { status: 400 });
    if (!terms.length) throw Object.assign(new Error(`"${label}" needs at least one keyword`), { status: 400 });
    if (terms.length > 20) throw Object.assign(new Error(`"${label}" has too many keywords (max 20)`), { status: 400 });
    for (const t of terms) {
      if (t.length > 60) throw Object.assign(new Error(`keyword too long in "${label}"`), { status: 400 });
    }
    clean.push({ label, terms: [...new Set(terms)] });
  }
  return clean;
}

// A productivity config is { productive: string[], unproductive: string[] } -
// keyword lists matched (case-insensitively) against the same
// "process name + window title" haystack the timeline colours by. Anything that
// matches neither list is neutral, so the defaults never mislabel work as
// unproductive.
function validateProductivity(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw Object.assign(new Error('productivity must be an object'), { status: 400 });
  }
  const cleanList = (value, field) => {
    if (value == null) return [];
    if (!Array.isArray(value)) throw Object.assign(new Error(`${field} must be an array`), { status: 400 });
    if (value.length > 200) throw Object.assign(new Error(`${field} is limited to 200 keywords`), { status: 400 });
    const out = [];
    for (const rawTerm of value) {
      const term = String(rawTerm ?? '').trim().toLowerCase();
      if (!term) continue;
      if (term.length > 60) throw Object.assign(new Error(`keyword too long: ${term.slice(0, 60)}...`), { status: 400 });
      out.push(term);
    }
    return [...new Set(out)];
  };
  return {
    productive: cleanList(raw.productive, 'productive'),
    unproductive: cleanList(raw.unproductive, 'unproductive')
  };
}

// Per-PC schedule: { default?: {start,end,grace}, machines?: { [pc]: {...} } }.
// Times are "HH:MM" against the employee's own local day; grace is the minutes
// of leeway before arriving late / leaving early counts as overtime. A PC set
// to null (or an empty object) falls back to the default, so clearing one row
// in the UI does not need a separate "delete" call.
function validateWorkHours(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw Object.assign(new Error('workHours must be an object'), { status: 400 });
  }
  const cleanOne = (value, where) => {
    if (value == null) return null;
    if (typeof value !== 'object' || Array.isArray(value)) {
      throw Object.assign(new Error(`${where} must be an object`), { status: 400 });
    }
    const norm = normalizeWorkHours(value);
    if (!norm) {
      throw Object.assign(
        new Error(`${where} needs start and end as HH:MM, with the end after the start`),
        { status: 400 });
    }
    return { start: minutesToHhmm(norm.start), end: minutesToHhmm(norm.end), grace: norm.grace };
  };

  const out = { machines: {} };
  if (raw.default != null) out.default = cleanOne(raw.default, 'the default schedule');

  const machines = raw.machines;
  if (machines != null) {
    if (typeof machines !== 'object' || Array.isArray(machines)) {
      throw Object.assign(new Error('machines must be an object keyed by PC name'), { status: 400 });
    }
    const names = Object.keys(machines);
    if (names.length > 500) {
      throw Object.assign(new Error('at most 500 PCs can have their own schedule'), { status: 400 });
    }
    for (const name of names) {
      const pc = String(name).trim();
      if (!pc) continue;
      if (pc.length > 80) {
        throw Object.assign(new Error(`PC name too long: ${pc.slice(0, 80)}...`), { status: 400 });
      }
      const entry = cleanOne(machines[name], `"${pc}"`);
      if (entry) out.machines[pc] = entry;
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Audit log (append-only trail of privileged actions)
// ---------------------------------------------------------------------------
async function audit(action, detail = {}, req = null) {
  const entry = {
    ts: new Date().toISOString(),
    action,
    user: detail.user || (req?.user?.username ?? null),
    ip: detail.ip || req?.ip || null,
    ...detail
  };
  if (db) return db.appendAudit(entry);
  try {
    fs.appendFileSync(CFG.database.auditPath, JSON.stringify(entry) + '\n');
  } catch (e) { /* never break a request because of auditing */ }
}

// ---------------------------------------------------------------------------
// Security middleware
// ---------------------------------------------------------------------------
const buckets = new Map();
setInterval(() => {
  const now = Date.now();
  for (const [k, b] of buckets) if (now - b.start > 300000) buckets.delete(k);
}, 60000).unref();

function rateLimit(name, windowMs, max, keyFn) {
  return (req, res, next) => {
    const key = `${name}:${keyFn(req)}`;
    const now = Date.now();
    let b = buckets.get(key);
    if (!b || now - b.start >= windowMs) {
      b = { start: now, count: 0 };
      buckets.set(key, b);
    }
    b.count += 1;
    if (b.count > max) {
      return res.status(429).json({ error: 'Too many requests, slow down' });
    }
    next();
  };
}
const ipOf = (req) => req.ip || req.socket?.remoteAddress || 'unknown';

// Anything slower than this is worth a log line: it is how you find the endpoint
// that a proxy in front of the dashboard eventually times out on (502/504).
const SLOW_REQUEST_MS = Number(process.env.SLOW_REQUEST_MS) || 2000;

app.disable('x-powered-by');
app.use((req, res, next) => {
  const started = Date.now();
  res.on('finish', () => {
    const ms = Date.now() - started;
    if (ms >= SLOW_REQUEST_MS) {
      console.warn(`[Slow] ${req.method} ${req.path} ${ms}ms ${res.statusCode}`);
    }
  });
  next();
});
app.use((req, res, next) => {
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
    'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'",
    'Cache-Control': 'no-store'
  });
  next();
});
app.use(cors());
app.use(express.json({ limit: '20mb' })); // base64 screenshots need headroom
app.use(express.static(path.join(__dirname, 'public')));

const authenticate = (req, res, next) => {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return res.status(401).json({ error: 'Unauthorized' });
  try {
    req.user = jwt.verify(token, JWT_SECRET);
    next();
  } catch (e) {
    return res.status(401).json({ error: 'Invalid or expired token' });
  }
};

const authenticateAgent = (req, res, next) => {
  const key = req.headers['x-agent-key'];
  if (!AGENT_KEY || key !== AGENT_KEY) {
    audit('agent_rejected', { ip: ipOf(req), path: req.path }, req);
    return res.status(401).json({ error: 'Invalid agent key' });
  }
  next();
};

const apiLimiter = rateLimit('api', API_LIMIT.windowMs, API_LIMIT.max, (req) =>
  req.headers.authorization ? 't' + req.headers.authorization.slice(-12) : ipOf(req)
);

// async route wrapper - thrown errors are forwarded to the error middleware
const h = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

// ---------------------------------------------------------------------------
// Auth
// ---------------------------------------------------------------------------
app.post('/api/auth/login', rateLimit('login', LOGIN_LIMIT.windowMs, LOGIN_LIMIT.max, ipOf), (req, res) => {
  const { username, password } = req.body || {};
  if (!username || !password) return res.status(400).json({ error: 'Username and password required' });

  let ok = false;
  try {
    if (ADMIN_PASSWORD_HASH) {
      ok = bcrypt.compareSync(password, ADMIN_PASSWORD_HASH) && username === ADMIN_USER;
    } else {
      ok = username === ADMIN_USER && password === ADMIN_PASSWORD;
    }
  } catch (e) {
    ok = false;
  }

  if (!ok) {
    audit('login_failed', { user: username, ip: ipOf(req) }, req);
    return res.status(401).json({ error: 'Invalid credentials' });
  }

  const token = jwt.sign({ username, role: 'admin' }, JWT_SECRET, { expiresIn: SESSION_TIMEOUT / 1000 });
  audit('login_success', { user: username, ip: ipOf(req) }, req);
  res.json({ token, user: { username, role: 'admin' }, expiresIn: SESSION_TIMEOUT });
});

app.get('/api/audit', authenticate, h(async (req, res) => {
  res.json(await db.listAudit(200));
}));

// ---------------------------------------------------------------------------
// Read APIs (dashboard)
// ---------------------------------------------------------------------------
app.get('/api/health', (req, res) => {
  res.json({
    status: 'ok',
    timestamp: new Date().toISOString(),
    db: db?.ready ? db.name : false,
    storage: storage?.name || false
  });
});

app.get('/api/stats/applications', apiLimiter, authenticate, h(async (req, res) => {
  const { startDate, endDate, user, machine_name } = req.query;
  res.json(await db.listApplications({ startDate, endDate, user, machineName: machine_name }));
}));

app.get('/api/stats/applications/raw', apiLimiter, authenticate, h(async (req, res) => {
  const { startDate, endDate, user, machine_name } = req.query;
  res.json(await db.listApplications({ startDate, endDate, user, machineName: machine_name, raw: true }));
}));

app.get('/api/stats/websites', apiLimiter, authenticate, h(async (req, res) => {
  const { startDate, endDate, user, machine_name } = req.query;
  res.json(await db.listWebsites({ startDate, endDate, user, machineName: machine_name }));
}));

app.get('/api/stats/websites/raw', apiLimiter, authenticate, h(async (req, res) => {
  const { startDate, endDate, user, machine_name } = req.query;
  res.json(await db.listWebsites({ startDate, endDate, user, machineName: machine_name, raw: true }));
}));

app.get('/api/stats/files', apiLimiter, authenticate, h(async (req, res) => {
  const { startDate, endDate, user, activityType, machine_name } = req.query;
  res.json(await db.listFiles({ startDate, endDate, user, activityType, machineName: machine_name }));
}));

app.get('/api/stats/events', apiLimiter, authenticate, h(async (req, res) => {
  const { startDate, endDate, eventType, machine_name } = req.query;
  res.json(await db.listEvents({ startDate, endDate, eventType, machineName: machine_name }));
}));

app.get('/api/stats/events/raw', apiLimiter, authenticate, h(async (req, res) => {
  const { startDate, endDate, machine_name } = req.query;
  res.json(await db.listEvents({ startDate, endDate, machineName: machine_name, raw: true }));
}));

app.get('/api/stats/usb', apiLimiter, authenticate, h(async (req, res) => {
  const { startDate, endDate, machine_name } = req.query;
  res.json(await db.listUsb({ startDate, endDate, machineName: machine_name }));
}));

app.get('/api/stats/usb/raw', apiLimiter, authenticate, h(async (req, res) => {
  const { startDate, endDate, machine_name } = req.query;
  res.json(await db.listUsb({ startDate, endDate, machineName: machine_name, raw: true }));
}));

app.get('/api/stats/processes', apiLimiter, authenticate, h(async (req, res) => {
  const { timestamp, machine_name } = req.query;
  res.json(await db.listProcesses({ timestamp, machineName: machine_name }));
}));

app.get('/api/stats/network', apiLimiter, authenticate, h(async (req, res) => {
  const { startDate, endDate, machine_name } = req.query;
  res.json(await db.listNetwork({ startDate, endDate, machineName: machine_name }));
}));

app.get('/api/dashboard/summary', apiLimiter, authenticate, h(async (req, res) => {
  const { date, startDate, endDate, machine_name } = req.query;
  res.json(await db.summary({ date, startDate, endDate, machineName: machine_name }));
}));

// ---------------------------------------------------------------------------
// Screenshots (encrypted at rest, stored through the storage adapter)
// ---------------------------------------------------------------------------
// scrypt is intentionally slow (tens of ms) and blocks the event loop, and the
// dashboard derives a key for every screenshot it displays. Caching the keys
// keeps opening the gallery from freezing every other request.
const keyCache = new Map();
const KEY_CACHE_MAX = 100;
function deriveKey(keyId) {
  const id = String(keyId);
  let key = keyCache.get(id);
  if (!key) {
    key = crypto.scryptSync(id, 'monitoring-salt', 32);
    if (keyCache.size >= KEY_CACHE_MAX) keyCache.delete(keyCache.keys().next().value);
    keyCache.set(id, key);
  }
  return key;
}

function encryptBuffer(buf, keyId) {
  const iv = crypto.randomBytes(16);
  const cipher = crypto.createCipheriv('aes-256-cbc', deriveKey(keyId), iv);
  return Buffer.concat([iv, cipher.update(buf), cipher.final()]);
}

function decryptBuffer(payload, row) {
  const iv = payload.slice(0, 16);
  const body = payload.slice(16);
  // Try the recorded key first, then legacy fallbacks for old records
  const candidates = [row.key_id, row.machine_name, row.machine_name && `${row.machine_name}${os.userInfo().username}`].filter(Boolean);
  let lastErr = null;
  for (const candidate of candidates) {
    try {
      const decipher = crypto.createDecipheriv('aes-256-cbc', deriveKey(candidate), iv);
      return Buffer.concat([decipher.update(body), decipher.final()]);
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr || new Error('Unable to decrypt screenshot');
}

async function readScreenshotBuffer(row) {
  if (!row?.storage) {
    const err = new Error('storage reference missing');
    err.notFound = true;
    throw err;
  }
  // Read through the provider that actually holds this blob: screenshots stored
  // before a storage switch (e.g. local disk or Cloudinary -> S3) still open.
  return storageFor(CFG, row.storage.provider).read(row.storage);
}

async function saveScreenshotRecord({ buffer, timestamp, reason, machineName, keyId, encrypted = false }) {
  const safeMachine = String(machineName || 'unknown').replace(/[^a-zA-Z0-9_-]/g, '_');
  // Sanitize everything that ends up in a storage key: Windows forbids several
  // characters, and a slash would silently create a different path.
  const ts = String(timestamp || new Date().toISOString()).replace(/[:.]/g, '-').replace(/[^a-zA-Z0-9_-]/g, '_');
  // Short random suffix so two sessions on one PC capturing at the same
  // millisecond can never overwrite each other's blob.
  const suffix = crypto.randomBytes(3).toString('hex');
  const filename = `${safeMachine}_screenshot_${ts}_${suffix}.enc`;
  const payload = encrypted ? buffer : encryptBuffer(buffer, keyId);
  const stored = await storage.write(payload, { filename });
  return db.insertScreenshot({
    storage: stored,
    timestamp: timestamp || new Date().toISOString(),
    reason: reason || 'scheduled',
    machineName,
    keyId
  });
}

function screenshotTokenGuard(req, res) {
  const token = req.query.token || req.headers.authorization?.split(' ')[1];
  if (!token) { res.status(401).json({ error: 'Unauthorized' }); return false; }
  try { jwt.verify(token, JWT_SECRET); return true; }
  catch (e) { res.status(401).json({ error: 'Invalid token' }); return false; }
}

async function screenshotResponse(req, res, asImage) {
  if (!screenshotTokenGuard(req, res)) return;
  const row = await db.getScreenshot(req.params.id);
  if (!row) return res.status(404).json({ error: 'Screenshot not found' });
  let buffer;
  try {
    buffer = await readScreenshotBuffer(row);
  } catch (e) {
    if (e.notFound) return res.status(404).json({ error: 'File not found' });
    throw e;
  }
  let image;
  try {
    image = decryptBuffer(buffer, row);
  } catch (e) {
    return res.status(500).json({ error: 'Decryption failed' });
  }
  // Older agents saved full-screen bitmaps with a .jpg name, which are
  // actually PNGs. Serve the real type so thumbnails render in every browser.
  const mime = imageMimeType(image);
  if (asImage) {
    // A captured screenshot never changes, so let the browser reuse it while
    // the timeline and gallery are panned instead of re-downloading it.
    res.writeHead(200, {
      'Content-Type': mime,
      'Content-Length': image.length,
      'Cache-Control': 'private, max-age=3600'
    });
    res.end(image);
  } else {
    res.json({ image: image.toString('base64'), mime });
  }
}

function imageMimeType(buf) {
  if (buf.length > 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8) return 'image/jpeg';
  return 'application/octet-stream';
}

app.get('/api/screenshots', apiLimiter, authenticate, h(async (req, res) => {
  const { startDate, endDate, reason, machine_name, limit } = req.query;
  res.json(await db.listScreenshots({ startDate, endDate, reason, machineName: machine_name, limit }));
}));

app.get('/api/screenshots/base64/:id', h((req, res) => screenshotResponse(req, res, false)));
app.get('/api/screenshots/image/:id', h((req, res) => screenshotResponse(req, res, true)));

app.post('/api/screenshots/capture', apiLimiter, authenticate, h(async (req, res) => {
  const { exec } = require('child_process');
  if (process.platform !== 'win32') {
    return res.status(501).json({ error: 'On-server capture is only available on Windows hosts' });
  }
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const tmpFile = path.join(os.tmpdir(), `capture_${timestamp}.jpg`);
  const keyId = os.hostname() + os.userInfo().username;

  const ps = `Add-Type -AssemblyName System.Windows.Forms; Add-Type -AssemblyName System.Drawing; $bounds = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds; $bmp = New-Object System.Drawing.Bitmap($bounds.Width, $bounds.Height); $g = [System.Drawing.Graphics]::FromImage($bmp); $g.CopyFromScreen($bounds.Location, [System.Drawing.Point]::Empty, $bounds.Size); $bmp.Save('${tmpFile.replace(/'/g, "''")}'); $g.Dispose(); $bmp.Dispose()`;

  await new Promise((resolve) => {
    exec(`powershell -NoProfile -Command "${ps}"`, { timeout: 15000 }, () => resolve());
  });

  if (!fs.existsSync(tmpFile)) return res.status(500).json({ error: 'Screenshot failed' });
  try {
    const buf = fs.readFileSync(tmpFile);
    await saveScreenshotRecord({ buffer: buf, timestamp, reason: 'manual', machineName: os.hostname(), keyId });
    await audit('screenshot_capture', { by: req.user.username, ip: ipOf(req) }, req);
    res.json({ success: true, timestamp });
  } catch (e) {
    res.status(500).json({ error: e.message });
  } finally {
    try { fs.unlinkSync(tmpFile); } catch (e) {}
  }
}));

// ---------------------------------------------------------------------------
// Remote agent ingest API
// ---------------------------------------------------------------------------
app.post('/api/agent/events', authenticateAgent, rateLimit('agent', 60000, 1200, ipOf), h(async (req, res) => {
  const { events, machine_name, batch_id } = req.body || {};
  if (!Array.isArray(events)) return res.status(400).json({ error: 'events array required' });
  if (events.length > 500) return res.status(400).json({ error: 'batch too large (max 500)' });

  // Exactly-once: a retried batch (lost response, agent restart) is acknowledged
  // again but never inserted twice.
  const result = await db.ingestBatch({ batchId: batch_id, events, machineName: machine_name });
  if (result.errors?.length) {
    console.warn(`[Agent] ingest issues: ${result.errors.slice(0, 3).join('; ')}`);
  }
  res.json({
    success: true,
    inserted: result.inserted,
    duplicate: Boolean(result.duplicate),
    errors: (result.errors || []).slice(0, 10)
  });
}));

// Legacy single-event endpoint (kept for backwards compatibility)
app.post('/api/agent/event', authenticateAgent, h(async (req, res) => {
  const { table, data, machine_name } = req.body || {};
  const result = await db.ingestSingle({ table, data, machineName: machine_name });
  res.json(result);
}));

app.post('/api/agent/screenshot', authenticateAgent, rateLimit('agent-ss', 60000, 120, ipOf), h(async (req, res) => {
  const { machine_name, image_data, timestamp, reason, key_id } = req.body || {};
  if (!image_data || !machine_name) return res.status(400).json({ error: 'image_data and machine_name required' });

  const buffer = Buffer.from(image_data, 'base64');
  if (!buffer.length) return res.status(400).json({ error: 'empty image payload' });
  if (buffer.length > 15 * 1024 * 1024) {
    console.warn(`[Agent] screenshot rejected: ${machine_name} sent ${Math.round(buffer.length / 1024 / 1024)}mb (limit 15mb) - agent ${machine_name} needs the JPEG screenshot build (2.2.1+)`);
    return res.status(413).json({ error: 'image too large (max 15mb) - update the agent' });
  }
  // Agent already encrypted it; key_id tells us how to decrypt it later
  try {
    await saveScreenshotRecord({ buffer, timestamp, reason, machineName: machine_name, keyId: key_id || machine_name, encrypted: true });
  } catch (e) {
    // Without this the agent only sees "HTTP 500", and a full disk / exhausted
    // storage quota is invisible in the dashboard logs.
    console.error(`[Agent] screenshot store failed for ${machine_name}: ${e.message}`);
    return res.status(500).json({ error: `could not store screenshot: ${e.message}` });
  }
  res.json({ success: true });
}));

app.post('/api/agent/heartbeat', authenticateAgent, h(async (req, res) => {
  const { machine_name, hostname, ip, agent_version, platform } = req.body || {};
  if (!machine_name) return res.status(400).json({ error: 'machine_name required' });
  res.json(await db.upsertHeartbeat({ machineName: machine_name, hostname, ip, agentVersion: agent_version, platform }));
}));

// ---------------------------------------------------------------------------
// Fleet / machine listing
// ---------------------------------------------------------------------------
app.get('/api/agents', apiLimiter, authenticate, h(async (req, res) => {
  res.json(await db.listHeartbeats());
}));

app.get('/api/machines', apiLimiter, authenticate, h(async (req, res) => {
  const localMachine = os.hostname();
  const agents = await db.listHeartbeats();
  const machines = agents.map(a => ({
    machine_name: a.machine_name,
    hostname: a.hostname,
    ip: a.ip,
    agent_version: a.agent_version,
    platform: a.platform || '',
    last_seen: a.last_seen,
    is_local: a.machine_name === localMachine
  }));
  if (!machines.some(m => m.machine_name === localMachine)) {
    machines.unshift({
      machine_name: localMachine, hostname: localMachine, ip: '127.0.0.1',
      agent_version: CFG.app.version, platform: process.platform,
      last_seen: await db.maxApplicationStartTime(),
      is_local: true
    });
  }
  res.json(machines);
}));

// ---------------------------------------------------------------------------
// Settings - unprofessional-activity watchlist
// ---------------------------------------------------------------------------
// GET returns the saved watchlist, or null when the dashboard should use its
// built-in defaults.
app.get('/api/settings/watchlist', apiLimiter, authenticate, h(async (req, res) => {
  const saved = readSettings().watchlist;
  res.json({ watchlist: Array.isArray(saved) ? saved : null });
}));

app.put('/api/settings/watchlist', apiLimiter, authenticate, h(async (req, res) => {
  const watchlist = validateWatchlist(req.body?.watchlist);
  const settings = readSettings();
  settings.watchlist = watchlist;
  writeSettings(settings);
  await audit('update_watchlist', { by: req.user.username, entries: watchlist.length }, req);
  res.json({ success: true, watchlist });
}));

app.delete('/api/settings/watchlist', apiLimiter, authenticate, h(async (req, res) => {
  const settings = readSettings();
  delete settings.watchlist;
  writeSettings(settings);
  await audit('reset_watchlist', { by: req.user.username }, req);
  res.json({ success: true, watchlist: null });
}));

// ---------------------------------------------------------------------------
// Settings - productivity categories (ManicTime-style work / not-work split)
// ---------------------------------------------------------------------------
app.get('/api/settings/productivity', apiLimiter, authenticate, h(async (req, res) => {
  const saved = readSettings().productivity;
  res.json({ productivity: saved && typeof saved === 'object' ? saved : null });
}));

app.put('/api/settings/productivity', apiLimiter, authenticate, h(async (req, res) => {
  const productivity = validateProductivity(req.body?.productivity);
  const settings = readSettings();
  settings.productivity = productivity;
  writeSettings(settings);
  await audit('update_productivity', {
    by: req.user.username,
    productive: productivity.productive.length,
    unproductive: productivity.unproductive.length
  }, req);
  res.json({ success: true, productivity });
}));

app.delete('/api/settings/productivity', apiLimiter, authenticate, h(async (req, res) => {
  const settings = readSettings();
  delete settings.productivity;
  writeSettings(settings);
  await audit('reset_productivity', { by: req.user.username }, req);
  res.json({ success: true, productivity: null });
}));

// ---------------------------------------------------------------------------
// Settings - per-PC working hours and overtime
// ---------------------------------------------------------------------------
app.get('/api/settings/work-hours', apiLimiter, authenticate, h(async (req, res) => {
  const saved = readSettings().workHours;
  res.json({ workHours: saved && typeof saved === 'object' ? saved : null });
}));

app.put('/api/settings/work-hours', apiLimiter, authenticate, h(async (req, res) => {
  const workHours = validateWorkHours(req.body?.workHours);
  const settings = readSettings();
  settings.workHours = workHours;
  writeSettings(settings);
  await audit('update_work_hours', {
    by: req.user.username,
    default: workHours.default || null,
    machines: Object.keys(workHours.machines || {}).length
  }, req);
  res.json({ success: true, workHours });
}));

app.delete('/api/settings/work-hours', apiLimiter, authenticate, h(async (req, res) => {
  const settings = readSettings();
  delete settings.workHours;
  writeSettings(settings);
  await audit('reset_work_hours', { by: req.user.username }, req);
  res.json({ success: true, workHours: null });
}));

// ---------------------------------------------------------------------------
// Search - one keyword across every lane the timeline renders
// ---------------------------------------------------------------------------
app.get('/api/search', apiLimiter, authenticate, h(async (req, res) => {
  const { q, startDate, endDate, machine_name, limit } = req.query;
  if (!q || !String(q).trim()) throw Object.assign(new Error('q is required'), { status: 400 });
  res.json(await db.search({
    q, startDate, endDate, machineName: machine_name, limit
  }));
}));

// ---------------------------------------------------------------------------
// Reports - aggregated over an arbitrary date range (not just one day)
// ---------------------------------------------------------------------------
app.get('/api/reports/applications', apiLimiter, authenticate, h(async (req, res) => {
  const { startDate, endDate, machine_name, limit } = req.query;
  res.json(await db.reportApplications({ startDate, endDate, machineName: machine_name, limit }));
}));

app.get('/api/reports/titles', apiLimiter, authenticate, h(async (req, res) => {
  const { startDate, endDate, machine_name, limit } = req.query;
  res.json(await db.reportTitles({ startDate, endDate, machineName: machine_name, limit }));
}));

app.get('/api/reports/websites', apiLimiter, authenticate, h(async (req, res) => {
  const { startDate, endDate, machine_name, limit } = req.query;
  res.json(await db.reportWebsites({ startDate, endDate, machineName: machine_name, limit }));
}));

app.get('/api/reports/attendance', apiLimiter, authenticate, h(async (req, res) => {
  const { startDate, endDate, machine_name, tz } = req.query;
  // The schedule comes from settings, not the query string: whoever edits the
  // per-PC hours decides how overtime is counted for every report.
  res.json(await db.reportAttendance({
    startDate, endDate, machineName: machine_name,
    tzOffsetMinutes: tz,
    workHours: readSettings().workHours || null
  }));
}));

// ---------------------------------------------------------------------------
// Admin
// ---------------------------------------------------------------------------
app.post('/api/admin/cleanup-file-activities', apiLimiter, authenticate, h(async (req, res) => {
  const remaining = await db.cleanupFileActivities();
  await audit('cleanup_file_activities', { by: req.user.username }, req);
  res.json({ success: true, remaining });
}));

app.post('/api/admin/purge-retention', apiLimiter, authenticate, h(async (req, res) => {
  await purgeOldData();
  await audit('purge_retention', { by: req.user.username }, req);
  res.json({ success: true });
}));

// Remove machines from the fleet: every row they reported, their heartbeat and
// their screenshot blobs. Test machines and hosts that were reinstalled under
// another name otherwise stay in the dropdown forever and are re-scanned on
// every dashboard load.
app.post('/api/admin/machines/remove', apiLimiter, authenticate, h(async (req, res) => {
  const list = req.body?.machines;
  if (!Array.isArray(list) || !list.length) {
    throw Object.assign(new Error('machines array required'), { status: 400 });
  }
  if (list.length > 100) {
    throw Object.assign(new Error('too many machines in one request (max 100)'), { status: 400 });
  }
  const names = [...new Set(list.map(n => String(n ?? '').trim()).filter(Boolean))];
  if (!names.length) throw Object.assign(new Error('machines array required'), { status: 400 });
  if (names.some(n => n.length > 100)) {
    throw Object.assign(new Error('machine name too long'), { status: 400 });
  }

  const removed = [];
  for (const name of names) {
    const result = await db.deleteMachine(name);
    let blobsRemoved = 0;
    for (const ref of result.staleScreenshots || []) {
      try { await storageFor(CFG, ref?.provider).remove(ref); blobsRemoved++; } catch (e) { /* best effort */ }
    }
    removed.push({ machine: name, rows: result.rows || 0, screenshots: (result.staleScreenshots || []).length, blobsRemoved });
    console.log(`[Admin] Removed machine ${name}: ${result.rows || 0} rows, ${blobsRemoved} screenshot(s)`);
  }

  await audit('remove_machines', { by: req.user.username, machines: names }, req);
  res.json({ success: true, removed });
}));

app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// Central error handler - must be registered after every route
app.use((err, req, res, next) => {
  if (err?.status) return res.status(err.status).json({ error: err.message });
  if (err?.type === 'entity.too.large') return res.status(413).json({ error: 'Payload too large' });
  console.error(`[Server] ${err.stack || err.message}`);
  res.status(500).json({ error: 'Internal server error' });
});

// ---------------------------------------------------------------------------
// Retention - keeps storage and database from growing without bound
// ---------------------------------------------------------------------------
async function purgeOldData() {
  const { staleScreenshots = [] } = await db.purgeExpired(RETENTION_DAYS);
  for (const ref of staleScreenshots) {
    try { await storageFor(CFG, ref?.provider).remove(ref); } catch (e) { /* best effort */ }
  }
}

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------
async function start() {
  db = createDatastore(CFG);
  await db.init();

  storage = createStorage(CFG);

  console.log(`[Dashboard] Datastore: ${db.name} | Storage: ${storage.name}`);

  await purgeOldData();
  setInterval(() => purgeOldData().catch(e => console.error(`[Retention] ${e.message}`)), 3600000).unref();

  app.listen(PORT, HOST, () => {
    console.log(`[Dashboard] Server running on http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}`);
    console.log(`[Dashboard] Login: ${ADMIN_USER} / ${ADMIN_PASSWORD_HASH ? '<hashed>' : ADMIN_PASSWORD}`);
    if (ADMIN_USER === 'admin' && ADMIN_PASSWORD === 'admin') {
      console.log('[Security] WARNING: default admin/admin credentials in use. Change them in config.json (security.adminUser / adminPassword) or run: node dashboard/set-password.js');
    }
    if (ADMIN_PASSWORD === 'admin') {
      console.log('[Security] WARNING: dashboard is exposed on the network with a default password.');
    }
  });
}

const shutdown = () => {
  if (db) Promise.resolve(db.close()).finally(() => process.exit(0));
  else process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('exit', () => { try { if (db && db.name === 'sqlite') db.close(); } catch (e) {} });

// A single rejected promise or bad request used to take the whole dashboard
// down, which is what turned one flaky agent batch into an outage. Log it and
// keep serving instead. If errors keep arriving faster than the process can
// absorb them, hand over to the supervisor (pm2 / systemd Restart=always) for a
// clean start rather than limping along half-broken.
const crashGuard = { windowStart: Date.now(), count: 0 };
function survive(where, err) {
  const msg = err && (err.stack || err.message) || String(err);
  console.error(`[FATAL] ${where}: ${msg}`);
  const now = Date.now();
  if (now - crashGuard.windowStart > 60000) {
    crashGuard.windowStart = now;
    crashGuard.count = 0;
  }
  if (++crashGuard.count > 20) {
    console.error(`[FATAL] ${crashGuard.count} failures in 60s - exiting for a supervised restart`);
    process.exit(1);
  }
}
process.on('uncaughtException', (err) => survive('uncaughtException', err));
process.on('unhandledRejection', (reason) => survive('unhandledRejection', reason));

if (require.main === module) {
  start().catch((err) => {
    console.error('[Dashboard] Failed to start:', err.message);
    process.exit(1);
  });
}

module.exports = app;
