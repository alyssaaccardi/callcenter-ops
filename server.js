require('dotenv').config();
const express = require('express');
const cors = require('cors');
const axios = require('axios');
const path = require('path');
const crypto = require('crypto');
const fs = require('fs');
const https = require('https');
const session = require('express-session');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const { isRecordingOnly, passport, requireAuth, requireRole, isAuthedOrKey, requireAnsweringLegalDomain, listUsers, addUser, removeUser } = require('./auth');
const multer = require('multer');
const XLSX   = require('xlsx');
const { Document, Packer, Paragraph, TextRun, HeadingLevel } = require('docx');
const Anthropic = require('@anthropic-ai/sdk');
const mitelLeaderboard = require('./mitel-leaderboard');

https.globalAgent.setMaxListeners(200);
require('events').EventEmitter.defaultMaxListeners = 100;

const app = express();
const PORT = process.env.PORT || 3001;

let mitelQueueCache = null;
let mitelLastPush   = 0;
const mitelSseClients = new Set();

const auditorJobs = new Map(); // jobId → { status, results, total, done, error }

// Cache for Zendesk incremental public-reply maps (avoids hammering the 10 req/min limit)
// Key is start timestamp so "today" and "this-week" share the same entry on Monday.
const zdPublicReplyCache    = new Map(); // startTs -> { map, expires }
const zdPublicReplyInflight = new Map(); // startTs -> Promise (dedup concurrent fetches)

// Cache for full leaderboard responses — prevents TV display 10s polling from firing
// 36 Zendesk search queries every cycle and exhausting the rate limit.
const zdLeaderboardCache    = new Map(); // `${team}:${period}` -> { data, expires }
const zdLeaderboardInflight = new Map(); // `${team}:${period}` -> Promise

// ─── Tutorial helpers ─────────────────────────────────────────────────────────
const TUTORIALS_FILE = path.join(__dirname, 'tutorials.json');
const USERS_FILE     = path.join(__dirname, 'users.json');

function loadTutorials() {
  try { return JSON.parse(fs.readFileSync(TUTORIALS_FILE, 'utf8')); } catch { return {}; }
}
function saveTutorials(t) { fs.writeFileSync(TUTORIALS_FILE, JSON.stringify(t, null, 2)); }

function dismissTutorialForUser(email, id) {
  try {
    const users = JSON.parse(fs.readFileSync(USERS_FILE, 'utf8'));
    if (!users[email]) return;
    const d = users[email].dismissedTutorials || [];
    if (!d.includes(id)) { users[email].dismissedTutorials = [...d, id]; fs.writeFileSync(USERS_FILE, JSON.stringify(users, null, 2)); }
  } catch {}
}
function resetTutorialDismissals(id) {
  try {
    const users = JSON.parse(fs.readFileSync(USERS_FILE, 'utf8'));
    for (const email of Object.keys(users)) {
      if (users[email].dismissedTutorials) users[email].dismissedTutorials = users[email].dismissedTutorials.filter(x => x !== id);
    }
    fs.writeFileSync(USERS_FILE, JSON.stringify(users, null, 2));
  } catch {}
}

app.set('trust proxy', 1);

app.use(cors({
  origin: process.env.CLIENT_ORIGIN || (process.env.NODE_ENV === 'production' ? false : true),
  credentials: true,
}));

app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc:  ["'self'", "'unsafe-inline'", "'wasm-unsafe-eval'"],
      workerSrc:  ["'self'", 'blob:'],
      styleSrc:   ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
      fontSrc:    ["'self'", 'https://fonts.gstatic.com'],
      imgSrc:     ["'self'", 'data:', 'https://lh3.googleusercontent.com'],
      mediaSrc:   ["'self'", 'blob:'],
      connectSrc: ["'self'"],
      frameSrc:   ["'self'", 'https://al-app-portal.vercel.app', 'https://calendar.google.com'],
    },
  },
}));

// 5MB is well above any current payload (MiCC leaderboard reports + staff broadcast
// posts can comfortably exceed the 100KB default).
app.use(express.json({ limit: '5mb' }));

if (process.env.NODE_ENV === 'production' && !process.env.SESSION_SECRET) {
  throw new Error('SESSION_SECRET must be set in production');
}

app.use(session({
  store: new (require('./session-store'))(path.join(__dirname, 'sessions.db')),
  secret: process.env.SESSION_SECRET || 'dev-secret-change-in-prod',
  resave: false,
  saveUninitialized: false,
  cookie: {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    maxAge: 8 * 60 * 60 * 1000,
  },
}));

app.use(passport.initialize());
app.use(passport.session());

// AIRI Interns only get /api/me and the QC recording routes. Answer everything else with 403
// (not 401) so the client does not bounce them through /login in a loop.
app.use('/api', (req, res, next) => {
  if (req.isAuthenticated?.() && isRecordingOnly(req.user) && req.path !== '/me' && !req.path.startsWith('/ai-bot-qc/')) {
    return res.status(403).json({ error: 'Forbidden' });
  }
  next();
});

// Block cross-site state-changing requests. Browsers always send Origin on
// cross-origin POST/PUT/PATCH/DELETE; server-to-server callers send none.
app.use('/api', (req, res, next) => {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  const origin = req.get('origin');
  if (origin) {
    let host = '';
    try { host = new URL(origin).host; } catch { /* invalid origin */ }
    if (host !== req.get('host')) return res.status(403).json({ error: 'Cross-origin request blocked' });
  }
  next();
});

// ─── Tool-run notifications ──────────────────────────────────────────────────
// Posts to Slack whenever someone kicks off one of the board's jobs, so tool
// usage is visible without anyone having to watch the activity log.
//
// Driven by one registry rather than a call in each route handler: adding a
// tool means adding a line here, and nobody has to remember to instrument a
// new route by hand.
//
// Goes to a single incoming webhook (SLACK_TOOL_USAGE_URL). Incoming webhooks
// are bound to one channel and cannot DM, so that URL should point at a
// private channel. Unset means the whole feature no-ops.
const TOOL_RUN_ROUTES = [
  { method: 'POST', pattern: /^\/api\/overage-alerter\/run$/,           tool: 'Overage Alerter' },
  { method: 'POST', pattern: /^\/api\/zendesk-auditor\/run$/,           tool: 'Zendesk Cancellation Auditor',
    detail: req => req.file?.originalname },
  { method: 'POST', pattern: /^\/api\/zendesk-auditor\/lookup$/,        tool: 'Zendesk Auditor lookup',
    detail: req => req.body?.ticketId || req.body?.email },
  { method: 'POST', pattern: /^\/api\/minute-auditor\/upload$/,         tool: 'Minute Auditor',
    detail: req => req.file?.originalname },
  { method: 'POST', pattern: /^\/api\/salesperson-auditor\/upload$/,    tool: 'Salesperson Auditor',
    detail: req => req.file?.originalname },
  { method: 'POST', pattern: /^\/api\/slack\/workflows\/[^/]+\/fire$/, tool: 'Slack workflow',
    detail: req => req.body?.name || req.params?.id },
  { method: 'POST', pattern: /^\/api\/qa\/rounds\/[^/]+\/generate$/, tool: 'AI Receptionist Testing — brief generation' },
  { method: 'POST', pattern: /^\/api\/qa\/rounds\/[^/]+\/assign$/,   tool: 'AI Receptionist Testing — assignment' },
];

function postToolRunNotice({ tool, detail, user, email, when }) {
  const url = process.env.SLACK_TOOL_USAGE_URL;
  if (!url) return;
  const who = user || email || 'Unknown user';
  const lines = [`:wrench: *${tool}* run by *${who}*`, when];
  if (detail) lines.push(`\u2022 ${detail}`);
  if (email && email !== who) lines.push(`\u2022 ${email}`);
  // Fire and forget. A Slack outage must never fail or slow a tool run, so
  // failures are logged here and go no further.
  axios.post(url, { text: lines.join('\n'), mrkdwn: true }, { timeout: 8000 })
    .catch(err => console.error('[tool-usage] Slack post failed:', err.message));
}

app.use((req, res, next) => {
  const route = TOOL_RUN_ROUTES.find(
    r => r.method === req.method && r.pattern.test(req.path)
  );
  if (!route) return next();

  // Read the user on finish, not now: for dev and API-key requests req.user is
  // set inside the route's own requireAuth/requireRole, which has not run yet.
  res.on('finish', () => {
    // Only a run that actually started. A 400 for a missing file or a 403 for
    // the wrong role is not someone using the tool.
    if (res.statusCode >= 400) return;
    let detail;
    try { detail = route.detail?.(req); } catch { /* detail is optional */ }
    postToolRunNotice({
      tool: route.tool,
      detail,
      user: req.user?.name,
      email: req.user?.email,
      when: activityLogTimestamp(),
    });
  });
  next();
});

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
});

app.use(express.static(path.join(__dirname, 'public')));

// ─── Embeddable Widget (allow iframing from any origin) ───────────────────────
app.get('/widget', (req, res) => {
  res.removeHeader('X-Frame-Options');
  res.setHeader('Content-Security-Policy', "frame-ancestors *");
  res.sendFile(path.join(__dirname, 'public', 'CCOB_Widget.html'));
});

app.get('/site-widget', (req, res) => {
  res.removeHeader('X-Frame-Options');
  res.setHeader('Content-Security-Policy', "frame-ancestors *");
  res.sendFile(path.join(__dirname, 'public', 'CCOB_SiteWidget.html'));
});

app.get('/mitel-widget', (req, res) => {
  res.removeHeader('X-Frame-Options');
  res.setHeader('Content-Security-Policy', "frame-ancestors *");
  res.sendFile(path.join(__dirname, 'public', 'CCOB_MitelWidget_Legacy.html'));
});

// ─── TV Session Token Store ───────────────────────────────────────────────────
const TV_SESSIONS_FILE = path.join(__dirname, 'tv-sessions.json');

function loadTvSessions() {
  try {
    const raw = fs.readFileSync(TV_SESSIONS_FILE, 'utf8');
    const obj = JSON.parse(raw);
    const now = Date.now();
    const map = new Map();
    for (const [t, exp] of Object.entries(obj)) {
      if (exp > now) map.set(t, exp);
    }
    return map;
  } catch { return new Map(); }
}

function saveTvSessions(map) {
  const obj = {};
  for (const [t, exp] of map) obj[t] = exp;
  fs.writeFileSync(TV_SESSIONS_FILE, JSON.stringify(obj));
}

const tvSessions = loadTvSessions();

setInterval(() => {
  const now = Date.now();
  for (const [t, exp] of tvSessions) if (exp < now) tvSessions.delete(t);
  saveTvSessions(tvSessions);
}, 60 * 60 * 1000);

// ─── Serve React app (production build) ──────────────────────────────────────
app.use('/assets', express.static(path.join(__dirname, 'public', 'app', 'assets')));
// Root-level files copied by Vite into public/app/ (favicons, page images like
// rob-osetta-stone.png) need their own static mount — public/ (line 115) does
// not descend into public/app/, and without this they fall through to the SPA
// catch-all which returns index.html.
app.use(express.static(path.join(__dirname, 'public', 'app')));

// ─── TV Session: Validate Token (no auth required — used by TV display pages) ─
app.get('/api/tv-session/validate', (req, res) => {
  const t = req.query.t;
  const exp = t && tvSessions.get(t);
  res.json({ valid: !!(t && exp && exp > Date.now()) });
});

// ─── Auth Routes ──────────────────────────────────────────────────────────────
app.get('/auth/google', authLimiter, (req, res, next) => {
  // Remember where to land after login (e.g. /rob). Only allow local paths
  // (must start with a single '/') to avoid open-redirect abuse.
  const rt = req.query.returnTo;
  if (typeof rt === 'string' && rt.startsWith('/') && !rt.startsWith('//')) {
    req.session.returnTo = rt;
  }
  passport.authenticate('google', {
    scope: [
      'profile',
      'email',
      'https://www.googleapis.com/auth/calendar.readonly',
    ],
    accessType: 'offline',    // returns a refresh_token
    prompt:     'consent',    // force consent screen so we actually get one
  })(req, res, next);
});

app.get('/auth/google/callback', authLimiter,
  passport.authenticate('google', { failureRedirect: '/login?error=unauthorized', keepSessionInfo: true }),
  (req, res) => {
    const dest = req.session.returnTo || '/';
    delete req.session.returnTo;
    res.redirect(dest);
  }
);

app.get('/auth/logout', (req, res, next) => {
  req.logout(err => {
    if (err) return next(err);
    res.redirect('/login');
  });
});

app.get('/api/me', (req, res) => {
  const isDev = process.env.NODE_ENV !== 'production' && !process.env.GOOGLE_CLIENT_ID;
  if (isDev) {
    return res.json({ authenticated: true, user: { email: 'dev@local', name: 'Dev User', role: 'super_admin', additionalRoles: [] } });
  }
  if (req.isAuthenticated()) {
    return res.json({ authenticated: true, user: req.user });
  }
  res.json({ authenticated: false });
});

// ─── Slack Config (authenticated) ────────────────────────────────────────────
app.get('/api/slack-config', requireAuth, (req, res) => {
  res.json({
    didsUnavailable: process.env.SLACK_DID_UNAVAILABLE_URL || '',
    didsAvailable:   process.env.SLACK_DID_AVAILABLE_URL   || '',
    // savvyActive:     process.env.SLACK_SAVVY_ACTIVE_URL    || '',   // RESERVED - SAVVY PHONE
    // savvyInactive:   process.env.SLACK_SAVVY_INACTIVE_URL  || '',   // RESERVED - SAVVY PHONE
  });
});

// ─── User Management (super_admin only) ──────────────────────────────────────
app.get('/api/users', requireRole('super_admin'), (req, res) => {
  const users = listUsers();
  res.json({ users: Object.entries(users).map(([email, u]) => ({ email, ...u })) });
});

const VALID_ROLES = ['super_admin', 'call_center_ops', 'tv_display', 'support', 'tech', 'zendesk_auditor', 'billing', 'scriptor', 'staffing', 'newsletter_contributor', 'rob_ai_board', 'onboarding', 'qa_admin', 'qa_tester', 'qa_leadership', 'ai_bot_qc', 'ai_bot_qc_admin', 'ai_bot_qc_intern'];

app.post('/api/users', requireRole('super_admin'), (req, res) => {
  const { email, name, role, additionalRoles = [] } = req.body;
  if (!email || !name || !role) return res.status(400).json({ error: 'email, name, and role are required' });
  if (!VALID_ROLES.includes(role)) return res.status(400).json({ error: 'invalid role' });
  if (!/^[^\s@]+@answeringlegal\.com$/i.test(String(email).trim())) {
    return res.status(400).json({ error: 'email must be an @answeringlegal.com address (check spelling)' });
  }
  // Any valid role can be granted as an additional role. Filter out
  // the primary role (redundant) and super_admin (already grants all).
  const validExtra = [...new Set(
    (additionalRoles || [])
      .filter(r => VALID_ROLES.includes(r))
      .filter(r => r !== role && r !== 'super_admin')
  )];
  addUser(email, name, role, validExtra);
  res.json({ success: true });
});

app.delete('/api/users/:email', requireRole('super_admin'), (req, res) => {
  removeUser(req.params.email);
  res.json({ success: true });
});

// ─── Tutorial Routes ──────────────────────────────────────────────────────────
// Tutorials the current user should see (enabled + role/user match + not dismissed)
app.get('/api/tutorials', requireAuth, (req, res) => {
  const tutorials = loadTutorials();
  const users     = listUsers();
  const dismissed = users[req.user.email]?.dismissedTutorials || [];
  const { role, email } = req.user;
  const visible = Object.values(tutorials).filter(t => {
    if (!t.enabled) return false;
    if (dismissed.includes(t.id)) return false;
    const roles = t.enabledRoles || t.roles || [];
    const ulist = t.enabledUsers || [];
    return roles.includes('all') || roles.includes(role) || ulist.includes(email);
  });
  res.json({ tutorials: visible });
});

// Permanently dismiss a tutorial for the current user
app.post('/api/tutorials/:id/dismiss', requireAuth, (req, res) => {
  dismissTutorialForUser(req.user.email, req.params.id);
  res.json({ success: true });
});

// Admin: list all tutorials with config
app.get('/api/tutorials/admin', requireRole('super_admin'), (req, res) => {
  res.json({ tutorials: Object.values(loadTutorials()) });
});

// Admin: update tutorial config (enabled, enabledRoles, enabledUsers, resetDismissals)
app.patch('/api/tutorials/:id', requireRole('super_admin'), (req, res) => {
  const tutorials = loadTutorials();
  if (!tutorials[req.params.id]) return res.status(404).json({ error: 'Not found' });
  const t = tutorials[req.params.id];
  if (req.body.enabled       !== undefined) t.enabled      = req.body.enabled;
  if (req.body.enabledRoles  !== undefined) t.enabledRoles = req.body.enabledRoles;
  if (req.body.enabledUsers  !== undefined) t.enabledUsers = req.body.enabledUsers;
  saveTutorials(tutorials);
  if (req.body.resetDismissals) resetTutorialDismissals(req.params.id);
  res.json({ success: true, tutorial: t });
});

// ─── Dashboard Routes ─────────────────────────────────────────────────────────
app.get('/dashboard', (req, res) => res.redirect('/'));
app.get('/mobile', (req, res) => res.sendFile(path.join(__dirname, 'public', 'app', 'index.html')));

// ─── TV Session: Generate Token ───────────────────────────────────────────────
app.post('/api/tv-session', requireAuth, (req, res) => {
  const token = crypto.randomBytes(20).toString('hex');
  tvSessions.set(token, Date.now() + 24 * 60 * 60 * 1000);
  saveTvSessions(tvSessions);
  res.json({ token });
});

// ─── TV Display Routes (token validated client-side by React) ─────────────────
app.get('/dialed-in',       (req, res) => res.sendFile(path.join(__dirname, 'public', 'app', 'index.html')));
app.get('/dialed-in-pulse', (req, res) => res.sendFile(path.join(__dirname, 'public', 'app', 'index.html')));

// ─── Status Store (persisted to disk) ────────────────────────────────────────
const STATUS_FILE = path.join(__dirname, 'status-store.json');

// ─── Activity Log ─────────────────────────────────────────────────────────────
const LOG_FILE = path.join(__dirname, 'activity-log.json');
const LOG_MAX  = 500;

// ─── SMS History Store ────────────────────────────────────────────────────────
const SMS_HISTORY_FILE = path.join(__dirname, 'sms-history.json');
const SMS_HISTORY_MAX  = 200;

function loadSmsHistory() {
  try { return JSON.parse(fs.readFileSync(SMS_HISTORY_FILE, 'utf8')); } catch { return []; }
}
function saveSmsHistory(entries) {
  fs.writeFileSync(SMS_HISTORY_FILE, JSON.stringify(entries));
}
let smsHistory = loadSmsHistory();

function loadLog() {
  try { return JSON.parse(fs.readFileSync(LOG_FILE, 'utf8')); } catch { return []; }
}
function saveLog(entries) {
  fs.writeFileSync(LOG_FILE, JSON.stringify(entries));
}

// EST timestamp used across all activity-log entries — includes date so
// entries older than "today" are still recognizable.
function activityLogTimestamp() {
  return new Date().toLocaleString('en-US', {
    month: 'short', day: 'numeric',
    hour: 'numeric', minute: '2-digit', second: '2-digit',
    hour12: true, timeZone: 'America/New_York',
  }) + ' EST';
}

let activityLog = loadLog();

app.get('/api/activity-log', requireAuth, (req, res) => {
  res.json(activityLog);
});

app.post('/api/activity-log', requireAuth, (req, res) => {
  const { msg, type, user } = req.body;
  if (!msg) return res.status(400).json({ error: 'msg required' });
  const entry = {
    time: activityLogTimestamp(),
    user: user || req.user?.name || '',
    userPicture: req.user?.picture || '',
    msg,
    type: type || 'info',
  };
  activityLog = [entry, ...activityLog].slice(0, LOG_MAX);
  saveLog(activityLog);
  res.json({ ok: true });
});

// Internal SMS history — full record incl. recipient phone numbers / sender.
// Wix widget reads sanitized data from /api/widget/sms-history instead.
app.get('/api/sms-history', requireAuth, (req, res) => {
  const limit = Math.min(parseInt(req.query.limit) || 50, 100);
  res.json(smsHistory.slice(0, limit));
});

// ─── Canned Responses ─────────────────────────────────────────────────────────
const CANNED_FILE = path.join(__dirname, 'canned-responses.json');

function loadCanned() {
  try { return JSON.parse(fs.readFileSync(CANNED_FILE, 'utf8')); } catch { return []; }
}
function saveCanned(arr) {
  fs.writeFileSync(CANNED_FILE, JSON.stringify(arr, null, 2));
}

app.get('/api/canned-responses', requireAuth, (req, res) => {
  res.json(loadCanned());
});

app.post('/api/canned-responses', requireRole('super_admin', 'call_center_ops'), (req, res) => {
  const { label = '', msg = '' } = req.body;
  const arr = loadCanned();
  const entry = { id: Date.now().toString(), label, msg };
  arr.push(entry);
  saveCanned(arr);
  res.json(entry);
});

app.put('/api/canned-responses/:id', requireRole('super_admin', 'call_center_ops'), (req, res) => {
  const arr = loadCanned();
  const idx = arr.findIndex(c => c.id === req.params.id);
  if (idx < 0) return res.status(404).json({ error: 'not found' });
  const { label, msg } = req.body;
  if (label !== undefined) arr[idx].label = label;
  if (msg !== undefined) arr[idx].msg = msg;
  saveCanned(arr);
  res.json(arr[idx]);
});

app.delete('/api/canned-responses/:id', requireRole('super_admin', 'call_center_ops'), (req, res) => {
  const arr = loadCanned();
  const next = arr.filter(c => c.id !== req.params.id);
  if (next.length === arr.length) return res.status(404).json({ error: 'not found' });
  saveCanned(next);
  res.json({ ok: true });
});

function loadStatusStore() {
  try {
    return JSON.parse(fs.readFileSync(STATUS_FILE, 'utf8'));
  } catch {
    return {
      savvyPhone:   { state: 'UP', didCount: null, message: '', changedBy: '', changedAt: null },
      mitelClassic: { state: 'UP', didCount: null, message: '', changedBy: '', changedAt: null },
      mobileApp:    { state: 'UP', messagesDown: false, message: '', changedBy: '', changedAt: null },
      integrations: { state: 'UP', messagesDown: false, message: '', changedBy: '', changedAt: null },
      didStatus: 'UP',
      systemsMessage: '',
      publicState: 'operational',
      updatedAt: null,
    };
  }
}

function saveStatusStore() {
  fs.writeFileSync(STATUS_FILE, JSON.stringify(statusStore));
}

let statusStore = loadStatusStore();

// Same as tvOrAuth but layered on top of a role check when no TV token is
// present. Lets TV displays hit role-gated endpoints (auth is proven by the
// short-lived tv-session token issued to logged-in operators).
function tvOrRole(...roles) {
  return function (req, res, next) {
    const token = req.query.t;
    if (token) {
      const sessions = loadTvSessions();
      if (!sessions.has(token)) return res.status(401).json({ error: 'Invalid or expired token' });
      return next();
    }
    return requireRole(...roles)(req, res, next);
  };
}

// Middleware: accepts a TV session token via ?t= OR delegates to requireAuth
// (which accepts session cookie or X-API-Key on GETs). Used on endpoints that
// must be reachable by both the internal React app and the office TV displays.
function tvOrAuth(req, res, next) {
  const token = req.query.t;
  if (token) {
    const sessions = loadTvSessions();
    if (!sessions.has(token)) return res.status(401).json({ error: 'Invalid or expired token' });
    return next();
  }
  return requireAuth(req, res, next);
}

app.get('/api/status', tvOrAuth, (req, res) => {
  res.json(statusStore);
});

// ─── Public Widget Endpoints (no auth — for the Wix embed) ───────────────────
// Return only the fields the widget renders. Strips employee names, internal
// flags, and unrelated systems' state so a public scrape can't pivot from them.
function setWidgetCors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Cache-Control', 'no-store');
}

app.get('/api/widget/status', (req, res) => {
  setWidgetCors(res);
  const pick = (s) => s ? { state: s.state, message: s.message || '' } : { state: 'UP', message: '' };
  res.json({
    mitelClassic: pick(statusStore.mitelClassic),
    savvyPhone:   pick(statusStore.savvyPhone),
    updatedAt:    statusStore.updatedAt,
  });
});

app.get('/api/widget/sms-history', (req, res) => {
  setWidgetCors(res);
  const limit = Math.min(parseInt(req.query.limit) || 50, 100);
  // Strip fields that aren't needed publicly (e.g. sender identity, recipient phone numbers)
  const safe = smsHistory.slice(0, limit).map(e => ({
    message: e.message,
    sentAt:  e.sentAt,
    groups:  e.groups || [],
  }));
  res.json(safe);
});

app.get('/api/widget/staff-broadcast', (req, res) => {
  setWidgetCors(res);
  const b = loadBroadcast();
  if (!b) return res.json({ empty: true });
  // Drop `updatedBy` so the broadcast author's name isn't exposed publicly
  res.json({
    title:     b.title     || '',
    body:      b.body      || '',
    imageUrl:  b.imageUrl  || '',
    links:     b.links     || [],
    updatedAt: b.updatedAt || null,
  });
});

app.post('/api/status', requireAuth, async (req, res) => {
  const { savvyPhone, mitelClassic, mobileApp, integrations, publicState, didStatus, systemsMessage, updatedAt } = req.body;

  const changedBy = req.user?.name || req.user?.email || 'Unknown';

  function stampChange(obj) {
    if (!obj) return obj;
    const out = { ...obj, changedBy, changedAt: obj.changedAt || new Date().toISOString() };
    if ('message' in obj) {
      out.messageBy = changedBy;
      out.messageAt = new Date().toISOString();
    }
    return out;
  }

  if (savvyPhone)   statusStore.savvyPhone   = { ...statusStore.savvyPhone,   ...stampChange(savvyPhone) };
  if (mitelClassic) statusStore.mitelClassic = { ...statusStore.mitelClassic, ...stampChange(mitelClassic) };
  if (mobileApp)    statusStore.mobileApp    = { ...statusStore.mobileApp,    ...stampChange(mobileApp) };
  if (integrations) statusStore.integrations = { ...statusStore.integrations, ...stampChange(integrations) };
  if (publicState)                statusStore.publicState    = publicState;
  if (didStatus !== undefined)    statusStore.didStatus      = didStatus;
  if (systemsMessage !== undefined) statusStore.systemsMessage = systemsMessage;
  statusStore.updatedAt = updatedAt || new Date().toISOString();
  saveStatusStore();

  res.json({ success: true });
});

// ─── Slack Workflows (persisted) ─────────────────────────────────────────────
const WORKFLOWS_FILE = path.join(__dirname, 'slack-workflows.json');

const BUILTIN_WORKFLOWS = [
  { id: 'builtin_didsUnavailable', name: 'DIDs Unavailable', scope: 'DID Status', icon: '🔴', builtin: true, envKey: 'SLACK_DID_UNAVAILABLE_URL' },
  { id: 'builtin_didsAvailable',   name: 'DIDs Available',   scope: 'DID Status', icon: '🟢', builtin: true, envKey: 'SLACK_DID_AVAILABLE_URL'   },
  // { id: 'builtin_savvyActive',   name: 'Savvy Phone Active',   scope: 'Savvy Phone', icon: '✅', builtin: true, envKey: 'SLACK_SAVVY_ACTIVE_URL'   }, // RESERVED - SAVVY PHONE
  // { id: 'builtin_savvyInactive', name: 'Savvy Phone Inactive', scope: 'Savvy Phone', icon: '⚠️', builtin: true, envKey: 'SLACK_SAVVY_INACTIVE_URL' }, // RESERVED - SAVVY PHONE
];

function loadWorkflows() {
  let stored = [];
  try { stored = JSON.parse(fs.readFileSync(WORKFLOWS_FILE, 'utf8')); } catch { stored = []; }
  const storedIds = new Set(stored.map(w => w.id));
  for (const b of BUILTIN_WORKFLOWS) {
    if (!storedIds.has(b.id)) stored.unshift({ ...b, url: process.env[b.envKey] || '', description: '' });
  }
  return stored;
}

function saveWorkflows(wfs) {
  fs.writeFileSync(WORKFLOWS_FILE, JSON.stringify(wfs));
}

function auditWorkflow(msg, userName, userPicture) {
  const entry = {
    time: activityLogTimestamp(),
    user: userName || '',
    userPicture: userPicture || '',
    msg,
    type: 'info',
  };
  activityLog = [entry, ...activityLog].slice(0, LOG_MAX);
  saveLog(activityLog);
}

app.get('/api/slack/workflows', requireAuth, (req, res) => {
  const wfs = loadWorkflows();
  if (req.user?.role !== 'super_admin') {
    return res.json(wfs.map(({ url, ...rest }) => rest));
  }
  res.json(wfs);
});

app.post('/api/slack/workflows/:id/fire', requireRole('super_admin', 'call_center_ops'), async (req, res) => {
  const wfs = loadWorkflows();
  const wf  = wfs.find(w => w.id === req.params.id);
  if (!wf)      return res.status(404).json({ error: 'Workflow not found' });
  if (!wf.url)  return res.status(400).json({ error: 'No URL configured for this workflow' });
  if (wf.url.includes('slack.com/shortcuts/')) {
    auditWorkflow(`Fired workflow: "${wf.name}"`, req.user?.name, req.user?.picture);
    return res.json({ success: true, openUrl: wf.url });
  }
  try {
    await axios.post(wf.url, {});
    auditWorkflow(`Fired workflow: "${wf.name}"`, req.user?.name, req.user?.picture);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to fire workflow', details: err.message });
  }
});

app.post('/api/slack/workflows', requireRole('super_admin'), (req, res) => {
  const { name, scope, icon, url, description } = req.body;
  if (!name) return res.status(400).json({ error: 'name is required' });
  const wfs = loadWorkflows();
  const wf = {
    id: `custom_${Date.now()}`,
    name: name.trim(),
    scope: (scope || '').trim(),
    icon: icon || '⚡',
    url: (url || '').trim(),
    description: (description || '').trim(),
    builtin: false,
    createdAt: new Date().toISOString(),
  };
  wfs.push(wf);
  saveWorkflows(wfs);
  auditWorkflow(`Added Slack workflow: "${wf.name}"`, req.user?.name, req.user?.picture);
  res.json(wf);
});

app.put('/api/slack/workflows/:id', requireRole('super_admin'), (req, res) => {
  const wfs = loadWorkflows();
  const idx = wfs.findIndex(w => w.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: 'Workflow not found' });
  const prev = wfs[idx].name;
  const { name, scope, icon, url, description } = req.body;
  wfs[idx] = {
    ...wfs[idx],
    name: (name || wfs[idx].name).trim(),
    scope: scope !== undefined ? scope.trim() : wfs[idx].scope,
    icon: icon || wfs[idx].icon,
    url: url !== undefined ? url.trim() : wfs[idx].url,
    description: description !== undefined ? description.trim() : (wfs[idx].description || ''),
    updatedAt: new Date().toISOString(),
  };
  saveWorkflows(wfs);
  const label = name && name.trim() !== prev ? `"${prev}" → "${name.trim()}"` : `"${prev}"`;
  auditWorkflow(`Updated Slack workflow: ${label}`, req.user?.name, req.user?.picture);
  res.json(wfs[idx]);
});

app.delete('/api/slack/workflows/:id', requireRole('super_admin'), (req, res) => {
  const wfs = loadWorkflows();
  const target = wfs.find(w => w.id === req.params.id);
  if (!target) return res.status(404).json({ error: 'Workflow not found' });
  if (target.builtin) return res.status(403).json({ error: 'Built-in workflows cannot be deleted' });
  saveWorkflows(wfs.filter(w => w.id !== req.params.id));
  auditWorkflow(`Deleted Slack workflow: "${target.name}"`, req.user?.name, req.user?.picture);
  res.json({ ok: true });
});

// ─── Slack Proxy ──────────────────────────────────────────────────────────────
app.post('/api/slack/notify', requireAuth, async (req, res) => {
  const { url, text } = req.body;
  if (!url) return res.status(400).json({ error: 'url is required' });
  if (url.includes('slack.com/shortcuts/')) {
    return res.json({ success: true, openUrl: url });
  }
  try {
    await axios.post(url, { text });
    res.json({ success: true });
  } catch (err) {
    console.error('Slack proxy error:', err.message);
    res.status(500).json({ error: 'Failed to notify Slack', details: err.message });
  }
});

// ─── Health Check ─────────────────────────────────────────────────────────────
app.get('/health', requireRole('super_admin'), (req, res) => {
  res.json({ status: 'ok', time: new Date().toISOString() });
});

// ─── EZTexting: Get Groups ─────────────────────────────────────────────────────
app.get('/api/eztexting/groups', requireAuth, async (req, res) => {
  try {
    const username = process.env.EZTEXTING_USERNAME;
    const password = process.env.EZTEXTING_PASSWORD;

    if (!username || !password) {
      return res.status(500).json({ error: 'EZTexting credentials not configured' });
    }

    const groups = [];
    let page = 1;
    while (true) {
      const response = await axios.get('https://app.eztexting.com/groups', {
        params: { User: username, Password: password, format: 'json', ResultsPerPage: 100, Page: page },
      });
      const entries = response.data?.Response?.Entries || [];
      if (!entries.length) break;
      groups.push(...entries);
      page++;
    }
    res.json({ groups });
  } catch (err) {
    console.error('EZTexting groups error:', err.response?.data || err.message);
    res.status(500).json({ error: 'Failed to fetch EZTexting groups', details: err.message });
  }
});

// ─── EZTexting: Send SMS ───────────────────────────────────────────────────────
app.post('/api/eztexting/send', requireAuth, async (req, res) => {
  try {
    const { groups, groupNames, phoneNumber, message } = req.body;

    if ((!groups || !groups.length) && !phoneNumber) {
      return res.status(400).json({ error: 'groups or phoneNumber and message are required' });
    }
    if (!message) {
      return res.status(400).json({ error: 'message is required' });
    }

    const username = process.env.EZTEXTING_USERNAME;
    const password = process.env.EZTEXTING_PASSWORD;

    if (!username || !password) {
      return res.status(500).json({ error: 'EZTexting credentials not configured' });
    }

    const form = new URLSearchParams();
    form.append('User', username);
    form.append('Password', password);
    form.append('Message', message);
    form.append('SendingTime', 'now');

    if (groups && groups.length) {
      groups.forEach(g => form.append('Groups[]', g));
    }
    if (phoneNumber) {
      form.append('PhoneNumbers[]', phoneNumber.replace(/\D/g, ''));
    }

    const response = await axios.post(
      'https://app.eztexting.com/sending/messages',
      form,
      {
        params: { format: 'json' },
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      }
    );

    const sentAt = new Date().toISOString();

    // Record group sends to the SMS history store
    if (groups && groups.length) {
      const names = groupNames && groupNames.length ? groupNames : groups.map(String);
      const entry = {
        sentAt,
        message,
        groups: names,
        sentBy: req.user?.name || req.user?.email || 'Unknown',
      };
      smsHistory = [entry, ...smsHistory].slice(0, SMS_HISTORY_MAX);
      saveSmsHistory(smsHistory);
    }

    res.json({ success: true, result: response.data, sentAt });
  } catch (err) {
    console.error('EZTexting send error:', err.response?.data || err.message);
    res.status(500).json({ error: 'Failed to send SMS', details: err.message });
  }
});

// ─── SMS.to: Send to List (Team B / Belize) ───────────────────────────────────
app.post('/api/smsto/send', requireAuth, async (req, res) => {
  const apiKey = process.env.SMSTO_API_KEY;
  const listId = process.env.SMSTO_LIST_ID;
  const { message } = req.body;

  if (!apiKey) return res.status(500).json({ error: 'SMSTO_API_KEY not set in .env' });
  if (!listId) return res.status(500).json({ error: 'SMSTO_LIST_ID not set in .env' });
  if (!message) return res.status(400).json({ error: 'message is required' });

  try {
    const response = await axios.post(
      'https://api.sms.to/sms/send',
      { message, list_id: parseInt(listId, 10) },
      { headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' } }
    );
    res.json({ success: true, result: response.data, sentAt: new Date().toISOString() });
  } catch (err) {
    console.error('SMS.to send error:', err.response?.data || err.message);
    res.status(500).json({ error: 'Failed to send via SMS.to', details: err.response?.data || err.message });
  }
});

// ─── Bandwidth: DID Counts ─────────────────────────────────────────────────────
app.get('/api/bandwidth/dids', tvOrAuth, async (req, res) => {
  try {
    const accountId = process.env.BANDWIDTH_ACCOUNT_ID;
    const clientId = process.env.BANDWIDTH_API_TOKEN;
    const clientSecret = process.env.BANDWIDTH_API_SECRET;
    const savvySiteId = process.env.BANDWIDTH_SAVVY_SITE_ID;
    const savvyPeerId = process.env.BANDWIDTH_SAVVY_PEER_ID;
    const mitelSiteId = process.env.BANDWIDTH_MITEL_SITE_ID;
    const mitelPeerId = process.env.BANDWIDTH_MITEL_PEER_ID;

    if (!accountId || !clientId || !clientSecret) {
      return res.status(500).json({ error: 'Bandwidth credentials not configured' });
    }

    const tokenResponse = await axios.post(
      'https://api.bandwidth.com/api/v1/oauth2/token',
      'grant_type=client_credentials',
      {
        auth: { username: clientId, password: clientSecret },
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      }
    );
    const accessToken = tokenResponse.data.access_token;
    const authHeader = { Authorization: `Bearer ${accessToken}` };

    const totalResponse = await axios.get('https://api.bandwidth.com/api/tns', {
      headers: { ...authHeader, Accept: 'application/xml' },
      params: { size: 1 },
    });
    const totalMatch = totalResponse.data.match(/<TelephoneNumberCount>(\d+)<\/TelephoneNumberCount>/);
    const total = totalMatch ? parseInt(totalMatch[1]) : 0;

    async function countPeerTns(siteId, peerId) {
      if (!siteId || !peerId) return 0;
      let count = 0;
      let cursor = null;

      while (true) {
        const params = { size: 500 };
        if (cursor) params.page = cursor;

        const r = await axios.get(
          `https://api.bandwidth.com/api/accounts/${accountId}/sites/${siteId}/sippeers/${peerId}/tns`,
          {
            headers: { ...authHeader, Accept: 'application/xml' },
            params,
            maxRedirects: 5,
            responseType: 'text',
            transformResponse: [d => d],
          }
        );
        const xml = r.data;
        count += (xml.match(/<FullNumber>/g) || []).length;

        const nextBlock = xml.match(/<next>(.*?)<\/next>/)?.[1];
        const nextCursor = nextBlock?.match(/page=(\d+)/)?.[1];
        if (!nextCursor || nextCursor === '1') break;
        cursor = nextCursor;
      }
      return count;
    }

    const [savvy, mitel] = await Promise.all([
      countPeerTns(savvySiteId, savvyPeerId),
      countPeerTns(mitelSiteId, mitelPeerId),
    ]);

    res.json({ savvy, mitel, total, syncedAt: new Date().toISOString() });
  } catch (err) {
    console.error('Bandwidth DID error:', err.response?.data || err.message);
    res.status(500).json({ error: 'Failed to fetch Bandwidth DID counts', details: err.message });
  }
});

// ─── Wix: Push Status ─────────────────────────────────────────────────────────
app.post('/api/wix/status', requireRole('super_admin'), async (req, res) => {
  try {
    const { centers } = req.body;

    if (!centers || !Array.isArray(centers)) {
      return res.status(400).json({ error: 'centers array is required' });
    }

    const siteId = process.env.WIX_SITE_ID;
    const apiKey = process.env.WIX_API_KEY;
    const accountId = process.env.WIX_ACCOUNT_ID;
    const collectionName = process.env.WIX_COLLECTION_NAME || 'SystemStatus';

    if (!siteId || !apiKey) {
      return res.status(500).json({ error: 'Wix credentials not configured' });
    }

    const wixHeaders = {
      Authorization: apiKey,
      'wix-site-id': siteId,
      'Content-Type': 'application/json',
      ...(accountId && { 'wix-account-id': accountId }),
    };

    const results = [];

    for (const center of centers) {
      const { name, status, message } = center;

      const queryResponse = await axios.post(
        `https://www.wixapis.com/wix-data/v2/items/query`,
        {
          dataCollectionId: collectionName,
          query: {
            filter: { name: { $eq: name } },
            paging: { limit: 1 },
          },
        },
        { headers: wixHeaders }
      );

      const existingItems = queryResponse.data?.dataItems || [];
      const now = new Date().toISOString();

      if (existingItems.length > 0) {
        const itemId = existingItems[0]._id;
        await axios.patch(
          `https://www.wixapis.com/wix-data/v2/items/${itemId}`,
          {
            dataCollectionId: collectionName,
            dataItem: { data: { name, status, message, updatedAt: now } },
          },
          { headers: wixHeaders }
        );
        results.push({ name, action: 'updated' });
      } else {
        await axios.post(
          `https://www.wixapis.com/wix-data/v2/items`,
          {
            dataCollectionId: collectionName,
            dataItem: { data: { name, status, message, updatedAt: now } },
          },
          { headers: wixHeaders }
        );
        results.push({ name, action: 'created' });
      }
    }

    res.json({ success: true, results, pushedAt: new Date().toISOString() });
  } catch (err) {
    console.error('Wix status push error:', err.response?.data || err.message);
    res.status(500).json({ error: 'Failed to push Wix status', details: err.message });
  }
});

// ─── Wix: Get Status ──────────────────────────────────────────────────────────
app.get('/api/wix/status', requireAuth, async (req, res) => {
  try {
    const siteId = process.env.WIX_SITE_ID;
    const apiKey = process.env.WIX_API_KEY;
    const accountId = process.env.WIX_ACCOUNT_ID;
    const collectionName = process.env.WIX_COLLECTION_NAME || 'SystemStatus';

    if (!siteId || !apiKey) {
      return res.status(500).json({ error: 'Wix credentials not configured' });
    }

    const wixHeaders = {
      Authorization: apiKey,
      'wix-site-id': siteId,
      'Content-Type': 'application/json',
      ...(accountId && { 'wix-account-id': accountId }),
    };

    const response = await axios.post(
      `https://www.wixapis.com/wix-data/v2/items/query`,
      {
        dataCollectionId: collectionName,
        query: { paging: { limit: 50 } },
      },
      { headers: wixHeaders }
    );

    const items = (response.data?.dataItems || []).map((item) => item.data);
    res.json({ centers: items });
  } catch (err) {
    console.error('Wix get status error:', err.response?.data || err.message);
    res.status(500).json({ error: 'Failed to get Wix status', details: err.message });
  }
});

// ─── Staff Broadcast ─────────────────────────────────────────────────────────
const STAFF_BROADCAST_FILE = path.join(__dirname, 'staff-broadcast.json');

function loadBroadcast() {
  try { return JSON.parse(fs.readFileSync(STAFF_BROADCAST_FILE, 'utf8')); } catch { return null; }
}
function saveBroadcast(data) {
  fs.writeFileSync(STAFF_BROADCAST_FILE, JSON.stringify(data, null, 2));
}

// Internal — full record incl. author identity. Wix embed uses /api/widget/staff-broadcast.
app.get('/api/staff-broadcast', requireAuth, (req, res) => {
  const b = loadBroadcast();
  if (!b) return res.json({ empty: true });
  res.json(b);
});

app.post('/api/staff-broadcast', requireAuth, (req, res) => {
  const { title, body, links, imageUrl } = req.body;
  if (!title && !body) return res.status(400).json({ error: 'title or body required' });
  const data = {
    title:     title    || '',
    body:      body     || '',
    imageUrl:  imageUrl || '',
    links:     Array.isArray(links) ? links.filter(l => l.url) : [],
    updatedAt: new Date().toISOString(),
    updatedBy: req.user?.name || req.user?.email || 'unknown',
  };
  saveBroadcast(data);
  res.json({ ok: true, data });
});

app.delete('/api/staff-broadcast', requireAuth, (req, res) => {
  try { fs.unlinkSync(STAFF_BROADCAST_FILE); } catch {}
  res.json({ ok: true });
});

// ─── Monday.com: Get Agents (cursor-paginated) ───────────────────────────────
app.get('/api/monday/agents', (req, res, next) => {
  const token = req.query.t;
  if (token) {
    const sessions = loadTvSessions();
    if (!sessions.has(token)) return res.status(401).json({ error: 'Unauthorized' });
    return next();
  }
  requireAuth(req, res, next);
}, async (req, res) => {
  const apiKey         = process.env.MONDAY_API_KEY;
  const boardId        = process.env.MONDAY_BOARD_ID;
  const statusColumnId = process.env.MONDAY_STATUS_COLUMN_ID    || 'status';
  const ccColumnId     = process.env.MONDAY_CALLCENTER_COLUMN_ID || 'color_mkvtbm60';
  const hereLabel      = process.env.MONDAY_HERE_LABEL           || 'Here';
  const standbyLabel   = process.env.MONDAY_STANDBY_LABEL        || 'On Standby';

  if (!apiKey || !boardId) {
    return res.status(500).json({ error: 'Monday.com credentials not configured' });
  }

  const headers = { Authorization: apiKey, 'Content-Type': 'application/json' };
  const itemFields = `id name updated_at column_values(ids: ["${statusColumnId}", "${ccColumnId}"]) { id text }`;

  try {
    const allItems = [];
    let cursor = null;

    do {
      const query = cursor
        ? `query { next_items_page(limit: 200, cursor: "${cursor}") { cursor items { ${itemFields} } } }`
        : `query { boards(ids: [${boardId}]) { items_page(limit: 200) { cursor items { ${itemFields} } } } }`;

      const response = await axios.post('https://api.monday.com/v2', { query }, { headers });

      const page = cursor
        ? response.data?.data?.next_items_page
        : response.data?.data?.boards?.[0]?.items_page;

      allItems.push(...(page?.items || []));
      cursor = page?.cursor || null;
    } while (cursor);

    const agents = allItems
      .filter(item => {
        const statusCol = item.column_values?.find(c => c.id === statusColumnId);
        const s = statusCol?.text || '';
        return s === hereLabel || s === standbyLabel;
      })
      .map(item => {
        const statusCol = item.column_values?.find(c => c.id === statusColumnId);
        const ccCol     = item.column_values?.find(c => c.id === ccColumnId);
        return {
          id:         item.id,
          name:       item.name,
          status:     statusCol?.text || '',
          callCenter: ccCol?.text     || '',
          lastUpdate: item.updated_at,
        };
      });

    res.json({ agents });
  } catch (err) {
    console.error('Monday agents error:', err.response?.data || err.message);
    res.status(500).json({ error: 'Failed to fetch Monday.com agents', details: err.message });
  }
});

// ─── Monday.com: Move Agent to Standby ────────────────────────────────────────
app.post('/api/monday/agent/:id/standby', requireAuth, async (req, res) => {
  const apiKey = process.env.MONDAY_API_KEY;
  const boardId = process.env.MONDAY_BOARD_ID;
  const statusColumnId = process.env.MONDAY_STATUS_COLUMN_ID;
  const standbyLabel = process.env.MONDAY_STANDBY_LABEL || 'On Standby';

  if (!apiKey || !boardId || !statusColumnId) {
    return res.status(500).json({ error: 'Monday.com credentials not configured' });
  }

  const mutation = `mutation {
    change_simple_column_value(
      board_id: ${boardId},
      item_id: ${req.params.id},
      column_id: "${statusColumnId}",
      value: "${standbyLabel}"
    ) { id }
  }`;

  try {
    const response = await axios.post(
      'https://api.monday.com/v2',
      { query: mutation },
      { headers: { Authorization: apiKey, 'Content-Type': 'application/json' } }
    );

    if (response.data?.errors) {
      throw new Error(response.data.errors[0]?.message || 'Monday.com mutation failed');
    }

    res.json({ success: true, itemId: req.params.id });
  } catch (err) {
    console.error('Monday standby error:', err.response?.data || err.message);
    res.status(500).json({ error: 'Failed to move agent to standby', details: err.message });
  }
});

// ─── Monday.com: Move Agent to Here ──────────────────────────────────────────
app.post('/api/monday/agent/:id/here', requireAuth, async (req, res) => {
  const apiKey         = process.env.MONDAY_API_KEY;
  const boardId        = process.env.MONDAY_BOARD_ID;
  const statusColumnId = process.env.MONDAY_STATUS_COLUMN_ID;
  const hereLabel      = process.env.MONDAY_HERE_LABEL || 'Here';

  if (!apiKey || !boardId || !statusColumnId) {
    return res.status(500).json({ error: 'Monday.com credentials not configured' });
  }

  const mutation = `mutation {
    change_simple_column_value(
      board_id: ${boardId},
      item_id: ${req.params.id},
      column_id: "${statusColumnId}",
      value: "${hereLabel}"
    ) { id }
  }`;

  try {
    const response = await axios.post(
      'https://api.monday.com/v2',
      { query: mutation },
      { headers: { Authorization: apiKey, 'Content-Type': 'application/json' } }
    );
    if (response.data?.errors) {
      throw new Error(response.data.errors[0]?.message || 'Monday.com mutation failed');
    }
    res.json({ success: true, itemId: req.params.id });
  } catch (err) {
    console.error('Monday here error:', err.response?.data || err.message);
    res.status(500).json({ error: 'Failed to move agent to here', details: err.message });
  }
});

// ─── Monday.com: Support Overdue Tasks ───────────────────────────────────────
app.get('/api/monday/support-tasks', async (req, res) => {
  const token = req.query.t;
  if (token) {
    const sessions = loadTvSessions();
    if (!sessions.has(token)) return res.status(401).json({ error: 'Invalid or expired token' });
  } else if (!isAuthedOrKey(req)) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const apiKey  = process.env.MONDAY_API_KEY;
  const boardId = process.env.MONDAY_SUPPORT_TASK_BOARD_ID || '18358060875';
  if (!apiKey) return res.status(500).json({ error: 'Monday.com credentials not configured' });

  const headers = { Authorization: apiKey, 'Content-Type': 'application/json' };
  const itemFields = `id name updated_at group { id title } column_values(ids: ["color_mkxwxqsx", "status", "date_mkx5zfsz", "dropdown_mkzc9hm", "text_mkx5ca0q", "text_mkx5cpnb", "dropdown_mkxjmeyh", "multiple_person_mkx5smfv", "multiple_person_mm38yn50", "multiple_person_mkzcjc37"]) { id text value }`;

  try {
    const allItems = [];
    let cursor = null;

    do {
      const query = cursor
        ? `query { next_items_page(limit: 200, cursor: "${cursor}") { cursor items { ${itemFields} } } }`
        : `query { boards(ids: [${boardId}]) { items_page(limit: 200) { cursor items { ${itemFields} } } } }`;

      const response = await axios.post('https://api.monday.com/v2', { query }, { headers });
      if (response.data?.errors) throw new Error(response.data.errors[0]?.message);

      const page = cursor
        ? response.data?.data?.next_items_page
        : response.data?.data?.boards?.[0]?.items_page;

      allItems.push(...(page?.items || []));
      cursor = page?.cursor || null;
    } while (cursor);

    // Day-boundary comparisons use YYYY-MM-DD strings in America/New_York
    // (the Monday.com workspace timezone) to avoid Date-parsing timezone drift.
    // task.dueDate is dateCol.text — "YYYY-MM-DD" or "YYYY-MM-DD HH:MM" in EST.
    const todayEST = new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
    const DONE_PHRASES = ['done', 'complete', 'closed', "won't fix", 'cancelled', 'resolved', 'send zendesk', 'send tech'];

    const allMapped = allItems.map(item => {
      const statusCol   = item.column_values?.find(c => c.id === 'color_mkxwxqsx');
      const priorityCol = item.column_values?.find(c => c.id === 'status');
      const dateCol     = item.column_values?.find(c => c.id === 'date_mkx5zfsz');
      const taskTypeCol = item.column_values?.find(c => c.id === 'dropdown_mkzc9hm');
      const accountCol  = item.column_values?.find(c => c.id === 'text_mkx5ca0q');
      const descCol     = item.column_values?.find(c => c.id === 'text_mkx5cpnb');
      const assigneeCol = item.column_values?.find(c => c.id === 'multiple_person_mkx5smfv');
      const workerCol    = item.column_values?.find(c => c.id === 'multiple_person_mm38yn50');
      const solvedByCol  = item.column_values?.find(c => c.id === 'multiple_person_mkzcjc37');

      let dueTime = '';
      try {
        const raw = dateCol?.value ? JSON.parse(dateCol.value) : null;
        if (raw?.time) {
          // dateCol.text is "YYYY-MM-DD HH:MM" in workspace timezone (EST).
          // Use the time portion from text instead of raw.time which is UTC.
          const textParts = (dateCol?.text || '').split(' ');
          dueTime = textParts.length === 2 ? textParts[1] : raw.time.slice(0, 5);
        }
      } catch { /* ignore */ }

      return {
        id:          item.id,
        name:        item.name,
        status:      statusCol?.text  || '',
        groupTitle:  item.group?.title || '',
        priority:    priorityCol?.text || '',
        dueDate:     dateCol?.text    || '',
        dueTime,
        taskType:    taskTypeCol?.text || '',
        accountName: accountCol?.text  || '',
        description: descCol?.text     || '',
        assignee:    assigneeCol?.text  || '',
        worker:      workerCol?.text    || '',
        solvedBy:    solvedByCol?.text  || '',
        lastUpdate:  item.updated_at,
        link:        `https://answeringlegal-unit.monday.com/boards/${boardId}/pulses/${item.id}`,
      };
    });

    const DONE_GROUP_PHRASES = ['closed', 'complet'];
    const EXCLUDED_GROUPS    = ['escalation'];
    function isDone(task) {
      const statusLow = (task.status || '').toLowerCase();
      const groupLow  = (task.groupTitle || '').toLowerCase();
      return DONE_PHRASES.some(p => statusLow.includes(p)) || DONE_GROUP_PHRASES.some(p => groupLow.includes(p));
    }
    function isExcluded(task) {
      const groupLow = (task.groupTitle || '').toLowerCase();
      return EXCLUDED_GROUPS.some(g => groupLow.includes(g));
    }

    const countable = allMapped.filter(task => !isExcluded(task));

    const completedToday = countable.filter(task => {
      if (!isDone(task)) return false;
      if (!task.lastUpdate) return false;
      const updateDate = new Date(task.lastUpdate).toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
      return updateDate === todayEST;
    });

    const mapped = countable.filter(task => !isDone(task));

    const overdue  = mapped.filter(task => {
      if (!(task.groupTitle || '').toLowerCase().includes('in progress')) return false;
      const statusLow = (task.status || '').toLowerCase();
      if (statusLow === 'overdue') return true;
      if (!task.dueDate) return false;
      const dueDay = String(task.dueDate).split(' ')[0]; // "YYYY-MM-DD"
      return /^\d{4}-\d{2}-\d{2}$/.test(dueDay) && dueDay < todayEST;
    });

    const upcoming = mapped.filter(task => {
      if (!task.dueDate) {
        return (task.status || '').toLowerCase() === 'due';
      }
      const dueDay = String(task.dueDate).split(' ')[0];
      return /^\d{4}-\d{2}-\d{2}$/.test(dueDay) && dueDay === todayEST;
    });

    res.json({ tasks: overdue, overdue, upcoming, completedToday });
  } catch (err) {
    console.error('Monday support tasks error:', err.response?.data || err.message);
    res.status(500).json({ error: 'Failed to fetch support tasks', details: err.message });
  }
});

// ─── Google Calendar: Agent Interviews (US + Belize) ─────────────────────────
// Two calendars: US = group calendar, Belize = user calendar hiringint@... .
// We use the OAuth refresh token stored on any logged-in user during
// authentication (offline access) to mint short-lived access tokens
// server-side; that way both the in-app dash and the TV display can hit
// this endpoint without the requester needing their own Google session.
const INTERVIEW_CALENDARS = [
  { key: 'US',     label: 'US Team',    id: process.env.INTERVIEW_CALENDAR_US     || 'answeringlegal.com_343f4o4tcusdj29ci7b28g3slk@group.calendar.google.com' },
  { key: 'BELIZE', label: 'Team Belize', id: process.env.INTERVIEW_CALENDAR_BELIZE || 'hiringint@answeringlegal.com' },
];

const gcalTokenCache = { token: null, expires: 0 };

async function getCalendarAccessToken() {
  if (gcalTokenCache.token && gcalTokenCache.expires > Date.now() + 30_000) {
    return gcalTokenCache.token;
  }
  // Find any user with a stored google_refresh_token.
  const usersObj = listUsers();
  const authorized = Object.values(usersObj).find(u => u.google_refresh_token);
  if (!authorized) {
    const err = new Error('No Google refresh token stored yet. An ops user must sign out and back in to grant Calendar scope.');
    err.code = 'no_refresh_token';
    throw err;
  }
  const resp = await axios.post('https://oauth2.googleapis.com/token', new URLSearchParams({
    client_id:     process.env.GOOGLE_CLIENT_ID,
    client_secret: process.env.GOOGLE_CLIENT_SECRET,
    refresh_token: authorized.google_refresh_token,
    grant_type:    'refresh_token',
  }), { headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, timeout: 8000 });
  const token = resp.data?.access_token;
  const expiresIn = (resp.data?.expires_in || 3600) * 1000;
  if (!token) throw new Error('Google returned no access_token when refreshing');
  gcalTokenCache.token   = token;
  gcalTokenCache.expires = Date.now() + expiresIn;
  return token;
}

const interviewCache = { data: null, expires: 0 };

app.get('/api/interviews', tvOrRole('super_admin', 'call_center_ops', 'zendesk_auditor'), async (req, res) => {
  if (interviewCache.data && interviewCache.expires > Date.now()) return res.json(interviewCache.data);

  const days = Math.min(parseInt(req.query.days) || 14, 90);
  const now = Date.now();
  const timeMin = new Date(now - days * 24 * 60 * 60 * 1000).toISOString();
  const timeMax = new Date(now + days * 24 * 60 * 60 * 1000).toISOString();

  try {
    const token = await getCalendarAccessToken();
    const perCal = await Promise.all(INTERVIEW_CALENDARS.map(async cal => {
      try {
        const r = await axios.get(
          `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(cal.id)}/events`,
          {
            headers: { Authorization: `Bearer ${token}` },
            params: {
              timeMin, timeMax,
              singleEvents: true,
              orderBy: 'startTime',
              maxResults: 100,
              showDeleted: false,
            },
            timeout: 8000,
          }
        );
        const events = (r.data?.items || []).map(ev => {
          // Candidates = attendees whose email is NOT on the answeringlegal.com
          // domain (interviewers/organizers are all @answeringlegal.com).
          const allAttendees = (ev.attendees || []).map(a => ({
            email:       a.email || '',
            displayName: a.displayName || '',
            response:    a.responseStatus || '',
            organizer:   !!a.organizer,
            self:        !!a.self,
          }));
          const candidates = allAttendees.filter(a =>
            a.email && !/@answeringlegal\.com$/i.test(a.email) && !a.organizer
          );
          const interviewers = allAttendees.filter(a =>
            a.email && /@answeringlegal\.com$/i.test(a.email)
          );
          // Strip HTML tags from description, cap length.
          const rawDesc = (ev.description || '')
            .replace(/<[^>]*>/g, ' ')
            .replace(/&nbsp;/g, ' ')
            .replace(/&amp;/g, '&')
            .replace(/&lt;/g, '<')
            .replace(/&gt;/g, '>')
            .replace(/\s+/g, ' ')
            .trim();
          const description = rawDesc.length > 240 ? rawDesc.slice(0, 240) + '…' : rawDesc;
          return {
            id:            ev.id,
            title:         ev.summary || '(untitled)',
            description,
            start:         ev.start?.dateTime || ev.start?.date || null,
            end:           ev.end?.dateTime   || ev.end?.date   || null,
            isAllDay:      !ev.start?.dateTime,
            hangout:       ev.hangoutLink || ev.conferenceData?.entryPoints?.find(e => e.entryPointType === 'video')?.uri || null,
            htmlLink:      ev.htmlLink || null,
            location:      ev.location || null,
            status:        ev.status || null,
            organizerEmail:ev.organizer?.email || '',
            candidates,
            interviewers,
          };
        });
        return { team: cal.key, label: cal.label, events, error: null };
      } catch (e) {
        console.warn(`[interviews:${cal.key}] failed: ${e.response?.status || e.message}`);
        return { team: cal.key, label: cal.label, events: [], error: e.response?.data?.error?.message || e.message };
      }
    }));

    const payload = {
      windowDays: days,
      rangeStart: timeMin,
      rangeEnd:   timeMax,
      teams:      perCal,
      generatedAt: new Date().toISOString(),
    };
    interviewCache.data    = payload;
    interviewCache.expires = Date.now() + 120_000;
    res.json(payload);
  } catch (err) {
    if (err.code === 'no_refresh_token') return res.status(503).json({ error: 'setup_required', message: err.message });
    console.error('[interviews]', err.response?.data || err.message);
    res.status(500).json({ error: 'Failed to fetch interviews', details: err.response?.data?.error?.message || err.message });
  }
});

// ─── Monday.com: Trainees / New Hires ────────────────────────────────────────
// Reads the Training board (id 9606096056). Returns everyone on the board
// with parsed status, Day 1/2 training dates, and Independent Start Date, plus
// a derived flag `isNewHireThisMonth` for anyone with status "Passed QC Shifts"
// whose Independent Start Date (or Day 2 fallback) lands in the current EST
// calendar month. Cached 60s in memory.
const TRAINEE_BOARD_ID = process.env.MONDAY_TRAINEE_BOARD_ID || '9606096056';
const traineeCache = { data: null, expires: 0 };

app.get('/api/monday/trainees', tvOrRole('super_admin', 'call_center_ops', 'zendesk_auditor'), async (req, res) => {
  if (traineeCache.data && traineeCache.expires > Date.now()) return res.json(traineeCache.data);

  const apiKey = process.env.MONDAY_API_KEY;
  if (!apiKey) return res.status(500).json({ error: 'Monday.com credentials not configured' });
  const headers = { Authorization: apiKey, 'Content-Type': 'application/json' };
  // Status, Team, Day 1, Day 2, Independent Start Date
  const itemFields = `id name updated_at column_values(ids: ["color_mksx4rsq","dropdown_mksxj4z6","date_mksy9mn9","date_mksyez12","date_mksxxran"]) { id text }`;

  try {
    const allItems = [];
    let cursor = null;
    do {
      const query = cursor
        ? `query { next_items_page(limit: 200, cursor: "${cursor}") { cursor items { ${itemFields} } } }`
        : `query { boards(ids: [${TRAINEE_BOARD_ID}]) { items_page(limit: 200) { cursor items { ${itemFields} } } } }`;
      const response = await axios.post('https://api.monday.com/v2', { query }, { headers });
      if (response.data?.errors) throw new Error(response.data.errors[0]?.message);
      const page = cursor
        ? response.data?.data?.next_items_page
        : response.data?.data?.boards?.[0]?.items_page;
      allItems.push(...(page?.items || []));
      cursor = page?.cursor || null;
    } while (cursor);

    // Current EST calendar month, as YYYY-MM
    const monthKey = new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' }).slice(0, 7);

    const trainees = allItems.map(item => {
      const cols = Object.fromEntries((item.column_values || []).map(c => [c.id, c.text || '']));
      const status               = cols['color_mksx4rsq'] || '';
      const team                 = cols['dropdown_mksxj4z6'] || '';
      const day1Date             = cols['date_mksy9mn9']  || '';
      const day2Date             = cols['date_mksyez12']  || '';
      const independentStartDate = cols['date_mksxxran']  || '';
      // "New hire this month" = passed QC AND their independent-start (or Day 2 fallback) is in this month
      const passedQC = /passed qc/i.test(status);
      const effectiveDate = independentStartDate || day2Date;
      const isNewHireThisMonth = passedQC && effectiveDate && effectiveDate.slice(0, 7) === monthKey;
      return {
        id:                   item.id,
        name:                 item.name,
        status,
        team,
        day1Date,
        day2Date,
        independentStartDate,
        isNewHireThisMonth,
        link:                 `https://answeringlegal-unit.monday.com/boards/${TRAINEE_BOARD_ID}/pulses/${item.id}`,
      };
    });

    const newHiresThisMonth = trainees.filter(t => t.isNewHireThisMonth);
    // Active trainees: still moving through the pipeline (not failed, not yet passed).
    const activeTrainees = trainees.filter(t => /training day/i.test(t.status));

    const payload = {
      boardId:            TRAINEE_BOARD_ID,
      monthKey,
      totalOnBoard:       trainees.length,
      activeTrainees,
      newHiresThisMonth,
      generatedAt:        new Date().toISOString(),
    };
    traineeCache.data    = payload;
    traineeCache.expires = Date.now() + 60_000;
    res.json(payload);
  } catch (err) {
    console.error('[monday-trainees]', err.response?.data || err.message);
    res.status(500).json({ error: 'Failed to fetch trainees', details: err.message });
  }
});

// ─── Monday.com: Support Task Board Stats ────────────────────────────────────
app.get('/api/monday/support-stats', async (req, res) => {
  const token = req.query.t;
  if (token) {
    const sessions = loadTvSessions();
    if (!sessions.has(token)) return res.status(401).json({ error: 'Invalid or expired token' });
  } else if (!isAuthedOrKey(req)) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const apiKey  = process.env.MONDAY_API_KEY;
  const boardId = process.env.MONDAY_SUPPORT_TASK_BOARD_ID || '18358060875';
  if (!apiKey) return res.status(500).json({ error: 'Monday.com credentials not configured' });

  const headers = { Authorization: apiKey, 'Content-Type': 'application/json' };
  const itemFields = `id name updated_at group { id title } column_values(ids: ["color_mkxwxqsx", "status", "date_mkx5zfsz", "dropdown_mkxjmeyh", "multiple_person_mkx5smfv", "dropdown_mkzc9hm"]) { id text }`;

  try {
    const allItems = [];
    let cursor = null;

    do {
      const query = cursor
        ? `query { next_items_page(limit: 200, cursor: "${cursor}") { cursor items { ${itemFields} } } }`
        : `query { boards(ids: [${boardId}]) { items_page(limit: 200) { cursor items { ${itemFields} } } } }`;

      const response = await axios.post('https://api.monday.com/v2', { query }, { headers });
      if (response.data?.errors) throw new Error(response.data.errors[0]?.message);

      const page = cursor
        ? response.data?.data?.next_items_page
        : response.data?.data?.boards?.[0]?.items_page;

      allItems.push(...(page?.items || []));
      cursor = page?.cursor || null;
    } while (cursor);

    const today = new Date();
    today.setHours(0, 0, 0, 0);

    const STATS_DONE_PHRASES    = ['done', 'complete', 'closed', "won't fix", 'cancelled', 'resolved', 'send zendesk'];
    const STATS_DONE_GROUPS     = ['closed', 'complet'];
    const STATS_EXCLUDED_GROUPS = ['escalation'];

    const activeItems = allItems.filter(item => {
      const groupLow  = (item.group?.title || '').toLowerCase();
      if (STATS_EXCLUDED_GROUPS.some(g => groupLow.includes(g))) return false;
      if (STATS_DONE_GROUPS.some(g => groupLow.includes(g))) return false;
      const statusLow = (item.column_values?.find(c => c.id === 'color_mkxwxqsx')?.text || '').toLowerCase();
      return !STATS_DONE_PHRASES.some(p => statusLow.includes(p));
    });

    const byStatus = {};
    const byPriority = {};
    const bySquad = {};
    const byAssignee = {};
    let overdue = 0, dueToday = 0, dueThisWeek = 0;

    const endOfWeek = new Date(today);
    endOfWeek.setDate(today.getDate() + (7 - today.getDay()));

    for (const item of activeItems) {
      const statusText   = item.column_values?.find(c => c.id === 'color_mkxwxqsx')?.text || 'Not Set';
      const priorityText = item.column_values?.find(c => c.id === 'status')?.text || 'None';
      const dueDateText  = item.column_values?.find(c => c.id === 'date_mkx5zfsz')?.text || '';
      const squadText    = item.column_values?.find(c => c.id === 'dropdown_mkxjmeyh')?.text || 'Unassigned';
      const assigneeTxt  = item.column_values?.find(c => c.id === 'multiple_person_mkx5smfv')?.text || '';

      byStatus[statusText] = (byStatus[statusText] || 0) + 1;
      byPriority[priorityText] = (byPriority[priorityText] || 0) + 1;
      bySquad[squadText] = (bySquad[squadText] || 0) + 1;
      if (assigneeTxt) {
        for (const name of assigneeTxt.split(',').map(s => s.trim()).filter(Boolean)) {
          byAssignee[name] = (byAssignee[name] || 0) + 1;
        }
      }

      if (dueDateText) {
        const due = new Date(dueDateText);
        if (!isNaN(due)) {
          const dueDay = new Date(due); dueDay.setHours(0,0,0,0);
          if (dueDay < today) overdue++;
          else if (dueDay.getTime() === today.getTime()) dueToday++;
          else if (dueDay <= endOfWeek) dueThisWeek++;
        }
      }
      if ((statusText || '').toLowerCase() === 'overdue') overdue = Math.max(overdue, 1);
    }

    res.json({
      total: activeItems.length,
      overdue,
      dueToday,
      dueThisWeek,
      byStatus:   Object.entries(byStatus).sort((a,b) => b[1]-a[1]).map(([label,count]) => ({ label, count })),
      byPriority: Object.entries(byPriority).sort((a,b) => b[1]-a[1]).map(([label,count]) => ({ label, count })),
      bySquad:    Object.entries(bySquad).sort((a,b) => b[1]-a[1]).map(([label,count]) => ({ label, count })),
      byAssignee: Object.entries(byAssignee).sort((a,b) => b[1]-a[1]).slice(0,10).map(([label,count]) => ({ label, count })),
    });
  } catch (err) {
    console.error('Monday support stats error:', err.response?.data || err.message);
    res.status(500).json({ error: 'Failed to fetch support stats', details: err.message });
  }
});

// ─── Zendesk Helpers ─────────────────────────────────────────────────────────
function zdHeaders() {
  const email = process.env.ZENDESK_EMAIL;
  const token = process.env.ZENDESK_API_TOKEN;
  if (!email || !token) throw new Error('Zendesk not configured');
  const encoded = Buffer.from(`${email}/token:${token}`).toString('base64');
  return { Authorization: `Basic ${encoded}`, 'Content-Type': 'application/json' };
}

function zdBase() {
  const sub = process.env.ZENDESK_SUBDOMAIN;
  if (!sub) throw new Error('ZENDESK_SUBDOMAIN not configured');
  return `https://${sub}.zendesk.com/api/v2`;
}

// ─── Zendesk Group IDs ────────────────────────────────────────────────────────
const ZD_SUPPORT_GROUPS   = ['21144265188763', '29126651333275'];
const ZD_ESCALATION_GROUP = '37189086269723';
const ZD_SUPPORT_EXCLUDE_GROUPS = ['29755770910107']; // AL Intake Chat Pro — agents here excluded from support views
const TECH_GROUP_DEFS = [
  { id: '37940070419611', name: 'Tech Team' },
  { id: '21144204914587', name: 'Mobile App Team' },
  { id: '21144716643995', name: 'Integrations Team' },
  { id: '27880413441307', name: 'Legal Video Calls' },
  { id: '40495779771547', name: 'Intake Chat Pro' },
];
const ZD_TECH_GROUPS = TECH_GROUP_DEFS.map(g => g.id);

// Agents excluded from support leaderboard (managers, non-agents, etc.)
const SUPPORT_LB_EXCLUDE = ['chrissy'];

async function zdGroupMembers(base, headers, groupIds) {
  const sets = await Promise.all(groupIds.map(async id => {
    try {
      const r = await axios.get(`${base}/group_memberships.json?group_id=${id}&per_page=100`, { headers });
      return (r.data?.group_memberships || []).map(m => m.user_id);
    } catch { return []; }
  }));
  return [...new Set(sets.flat())];
}

function subtractBusinessHours(date, hours) {
  const result = new Date(date);
  let remaining = hours;
  while (remaining > 0) {
    result.setTime(result.getTime() - 3600000);
    const day = result.getDay(), hr = result.getHours();
    if (day >= 1 && day <= 5 && hr >= 9 && hr < 17) remaining--;
  }
  return result;
}

// ─── Zendesk: Stale Tickets (NEW/OPEN, not touched N+ biz hours) ─────────────
app.get('/api/zendesk/stale-tickets', async (req, res) => {
  const token = req.query.t;
  if (token) {
    const sessions = loadTvSessions();
    if (!sessions.has(token)) return res.status(401).json({ error: 'Invalid or expired token' });
  } else if (!isAuthedOrKey(req)) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  try {
    const headers = zdHeaders();
    const base    = zdBase();
    const hours   = Math.min(Math.max(parseInt(req.query.hours) || 24, 1), 168);
    const cutoff  = subtractBusinessHours(new Date(), hours);
    const sub     = process.env.ZENDESK_SUBDOMAIN;
    const team    = req.query.team || null;

    const pad = n => String(n).padStart(2, '0');
    const zdDate = d => `${d.getUTCFullYear()}-${pad(d.getUTCMonth()+1)}-${pad(d.getUTCDate())}T${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:00Z`;

    // Build group filter for team-scoped views
    // Support also claims tickets with no group/assignee (unrouted new tickets)
    let groupFilter = '';
    if (team) {
      const groups = team === 'tech' ? ZD_TECH_GROUPS : ZD_SUPPORT_GROUPS;
      groupFilter = ' ' + groups.map(id => `group_id:${id}`).join(' ');
      if (team !== 'tech') groupFilter += ' group_id:none';
    }

    const query = `type:ticket status:new status:open -status:solved -status:closed -status:deleted updated<${zdDate(cutoff)}${groupFilter}`;

    const resp = await axios.get(`${base}/search.json`, {
      headers,
      params: { query, sort_by: 'updated_at', sort_order: 'asc', per_page: 100 },
    });

    const tickets = (resp.data?.results || [])
      .filter(t => t.status === 'new' || t.status === 'open')
      .map(t => ({
        id:        t.id,
        subject:   t.subject,
        status:    t.status,
        updatedAt: t.updated_at,
        link:      `https://${sub}.zendesk.com/agent/tickets/${t.id}`,
      }))
      .sort((a, b) => new Date(a.updatedAt) - new Date(b.updatedAt));

    res.json({ tickets, hours, cutoff: cutoff.toISOString() });
  } catch (err) {
    if (err.message === 'Zendesk not configured') return res.json({ tickets: [], unconfigured: true });
    console.error('Zendesk stale tickets error:', err.response?.data || err.message);
    res.status(500).json({ error: 'Failed to fetch stale tickets', details: err.message });
  }
});

// Resolve a period name to a UTC start Date. Shared by CSAT + Quality endpoints.
// Returns null for "all" / unrecognized so callers can fall back to their own default.
function resolvePeriodStart(period) {
  if (!period || period === 'all') return null;
  const now = new Date();
  if (period === 'today')      { const s = new Date(now); s.setUTCHours(0, 0, 0, 0); return s; }
  if (period === 'yesterday')  { const s = new Date(now); s.setUTCDate(s.getUTCDate() - 1); s.setUTCHours(0, 0, 0, 0); return s; }
  if (period === '90d')        { const s = new Date(now); s.setUTCDate(s.getUTCDate() - 90); return s; }
  if (period === '180d')       { const s = new Date(now); s.setUTCDate(s.getUTCDate() - 180); return s; }
  if (period === 'this-week')  {
    const s = new Date(now);
    const dow = now.getUTCDay();
    s.setUTCDate(now.getUTCDate() - (dow === 0 ? 6 : dow - 1));
    s.setUTCHours(0, 0, 0, 0);
    return s;
  }
  if (period === 'last-week')  {
    const s = new Date(now);
    const dow = now.getUTCDay();
    s.setUTCDate(now.getUTCDate() - (dow === 0 ? 6 : dow - 1) - 7);
    s.setUTCHours(0, 0, 0, 0);
    return s;
  }
  if (period === 'this-month') return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  if (period === 'last-month') return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
  return null;
}

// ─── Zendesk: CSAT + SLA rollup for the Admin Dashboard ──────────────────────
// Returns aggregate CSAT (all ratings, not just those with comments) and
// SLA breach counts for a period. 2-minute cache per period key.
const qualityCache = new Map(); // period → { data, expires }

app.get('/api/zendesk/quality', tvOrRole('super_admin', 'call_center_ops', 'zendesk_auditor'), async (req, res) => {
  const period = req.query.period || 'this-week';
  const cached = qualityCache.get(period);
  if (cached && cached.expires > Date.now()) return res.json(cached.data);

  try {
    const headers = zdHeaders();
    const base    = zdBase();
    const sub     = process.env.ZENDESK_SUBDOMAIN;

    const start = resolvePeriodStart(period);
    if (!start) return res.status(400).json({ error: `Unsupported period "${period}"` });
    const startDay = start.toISOString().slice(0, 10);
    const startTs  = Math.floor(start.getTime() / 1000);

    // Fetch full ticket lists (up to per_page=100) so each satisfaction rating
    // includes subject + status for click-through, plus counts in the same call.
    const [goodRes, badRes, slaRes, ratingsRes] = await Promise.all([
      axios.get(`${base}/search.json`, { headers, params: { query: `type:ticket satisfaction:good created>${startDay}`, sort_by: 'created_at', sort_order: 'desc', per_page: 100 } }),
      axios.get(`${base}/search.json`, { headers, params: { query: `type:ticket satisfaction:bad created>${startDay}`,  sort_by: 'created_at', sort_order: 'desc', per_page: 100 } }),
      axios.get(`${base}/search.json`, { headers, params: { query: `type:ticket sla_breach:true created>${startDay}`,   sort_by: 'created_at', sort_order: 'desc', per_page: 25  } }).catch(() => null),
      axios.get(`${base}/satisfaction_ratings.json?sort_order=desc&per_page=100&start_time=${startTs}`, { headers }).catch(() => null),
    ]);

    const good = goodRes.data?.count || 0;
    const bad  = badRes.data?.count  || 0;
    const total = good + bad;
    const pct   = total > 0 ? Math.round((good / total) * 1000) / 10 : null;

    // Merge tickets with rating comments/requester so each row has full context.
    const ratingByTicket = new Map();
    for (const r of (ratingsRes?.data?.satisfaction_ratings || [])) {
      if (r.score === 'unoffered') continue;
      ratingByTicket.set(r.ticket_id, {
        comment:   r.comment || '',
        requester: r.requester?.name || '',
        ratedAt:   r.created_at,
      });
    }
    function toRatingRow(t, score) {
      const r = ratingByTicket.get(t.id) || {};
      return {
        ticketId:  t.id,
        subject:   t.subject,
        status:    t.status,
        score,
        comment:   r.comment || '',
        requester: r.requester || '',
        createdAt: t.created_at,
        link:      `https://${sub}.zendesk.com/agent/tickets/${t.id}`,
      };
    }
    const badRows  = (badRes.data?.results  || []).map(t => toRatingRow(t, 'bad'));
    const goodRows = (goodRes.data?.results || []).map(t => toRatingRow(t, 'good'));
    const ratedTickets = [...badRows, ...goodRows].slice(0, 40);

    const slaSupported = !!slaRes;
    const slaTotal     = slaRes?.data?.count || 0;
    const slaTickets   = (slaRes?.data?.results || []).slice(0, 25).map(t => ({
      id:        t.id,
      subject:   t.subject,
      status:    t.status,
      createdAt: t.created_at,
      link:      `https://${sub}.zendesk.com/agent/tickets/${t.id}`,
    }));

    const payload = {
      period,
      rangeStart: startDay,
      csat: { good, bad, total, pct, ratedTickets },
      sla:  { supported: slaSupported, totalBreaches: slaTotal, tickets: slaTickets },
      generatedAt: new Date().toISOString(),
    };
    qualityCache.set(period, { data: payload, expires: Date.now() + 120_000 });
    res.json(payload);
  } catch (err) {
    if (err.message === 'Zendesk not configured') return res.json({ unconfigured: true });
    console.error('[zendesk-quality]', err.response?.data || err.message);
    res.status(500).json({ error: 'Failed to fetch quality metrics', details: err.message });
  }
});

// ─── Zendesk: CSAT Ratings ───────────────────────────────────────────────────
app.get('/api/zendesk/csat', async (req, res) => {
  const token = req.query.t;
  if (token) {
    const sessions = loadTvSessions();
    if (!sessions.has(token)) return res.status(401).json({ error: 'Invalid or expired token' });
  } else if (!isAuthedOrKey(req)) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  try {
    const headers = zdHeaders();
    const base    = zdBase();
    const sub     = process.env.ZENDESK_SUBDOMAIN;

    // Resolve start time from period param (or legacy days param)
    const period = req.query.period;
    let startTime = null;
    if (period && period !== 'all') {
      const now = new Date();
      let start;
      if      (period === 'today')      { start = new Date(now); start.setUTCHours(0, 0, 0, 0); }
      else if (period === 'yesterday')  { start = new Date(now); start.setUTCDate(start.getUTCDate() - 1); start.setUTCHours(0, 0, 0, 0); }
      else if (period === '90d')        { start = new Date(now); start.setUTCDate(start.getUTCDate() - 90); }
      else if (period === '180d')       { start = new Date(now); start.setUTCDate(start.getUTCDate() - 180); }
      else if (period === 'this-week')  {
        start = new Date(now);
        const dow = now.getUTCDay();
        start.setUTCDate(now.getUTCDate() - (dow === 0 ? 6 : dow - 1));
        start.setUTCHours(0, 0, 0, 0);
      }
      else if (period === 'last-week')  {
        start = new Date(now);
        const dow = now.getUTCDay();
        start.setUTCDate(now.getUTCDate() - (dow === 0 ? 6 : dow - 1) - 7);
        start.setUTCHours(0, 0, 0, 0);
      }
      else if (period === 'last-month') {
        start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
      }
      if (start) startTime = Math.floor(start.getTime() / 1000);
    } else {
      const days = Math.min(parseInt(req.query.days) || 180, 365);
      const since = new Date();
      since.setDate(since.getDate() - days);
      startTime = Math.floor(since.getTime() / 1000);
    }

    const stParam = startTime ? `&start_time=${startTime}` : '';
    const [goodRes, badRes] = await Promise.all([
      axios.get(`${base}/satisfaction_ratings.json?score=good&sort_order=desc&per_page=100${stParam}`, { headers }),
      axios.get(`${base}/satisfaction_ratings.json?score=bad&sort_order=desc&per_page=100${stParam}`, { headers }),
    ]);

    // Build optional team filter — use group membership for team-scoped filtering
    let teamAgentIds = null;
    const team = req.query.team || null;
    if (team) {
      try {
        const groupIds  = team === 'tech' ? ZD_TECH_GROUPS : ZD_SUPPORT_GROUPS;
        const memberIds = await zdGroupMembers(base, headers, groupIds);
        if (memberIds.length) teamAgentIds = new Set(memberIds);
      } catch { /* non-fatal — fall through to unfiltered */ }
    }

    const byTeam = r => !teamAgentIds || teamAgentIds.has(r.assignee_id);

    const mapRating = (r, score) => ({
      id:        r.id,
      score,
      comment:   r.comment || '',
      createdAt: r.created_at,
      ticketId:  r.ticket_id,
      requester: r.requester?.name || '',
      link:      `https://${sub}.zendesk.com/agent/tickets/${r.ticket_id}`,
    });

    const goodAll = (goodRes.data?.satisfaction_ratings || [])
      .filter(r => byTeam(r) && r.comment && r.comment.trim())
      .map(r => mapRating(r, 'good'));

    const badAll = (badRes.data?.satisfaction_ratings || [])
      .filter(r => byTeam(r))
      .map(r => mapRating(r, 'bad'));

    // Combined, most recent first (capped for list display)
    const ratings = [...goodAll, ...badAll]
      .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
      .slice(0, 60);

    // Weekly trend — roll back to Monday for each rating's week
    const weeklyMap = {};
    [...goodAll, ...badAll].forEach(r => {
      const d   = new Date(r.createdAt);
      const dow = d.getUTCDay(); // 0=Sun
      const mon = new Date(d);
      mon.setUTCDate(d.getUTCDate() - (dow === 0 ? 6 : dow - 1));
      mon.setUTCHours(0, 0, 0, 0);
      const key = mon.toISOString().slice(0, 10);
      if (!weeklyMap[key]) weeklyMap[key] = { week: key, good: 0, bad: 0 };
      if (r.score === 'good') weeklyMap[key].good++;
      else weeklyMap[key].bad++;
    });
    const trend = Object.values(weeklyMap).sort((a, b) => a.week.localeCompare(b.week));

    res.json({ ratings, trend, totalGood: goodAll.length, totalBad: badAll.length });
  } catch (err) {
    if (err.message === 'Zendesk not configured') return res.json({ ratings: [], trend: [], totalGood: 0, totalBad: 0, unconfigured: true });
    console.error('Zendesk CSAT error:', err.response?.data || err.message);
    res.status(500).json({ error: 'Failed to fetch CSAT ratings', details: err.message });
  }
});

// ─── Zendesk: Leaderboard — all active agents across all groups ───────────────
app.get('/api/zendesk/leaderboard', async (req, res) => {
  const token = req.query.t;
  if (token) {
    const sessions = loadTvSessions();
    if (!sessions.has(token)) return res.status(401).json({ error: 'Invalid or expired token' });
  } else if (!isAuthedOrKey(req)) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const period   = req.query.period || 'this-week';
  const team     = req.query.team   || 'support';
  const cacheKey = `${team}:${period}`;

  try {
    // Return cached result if fresh — prevents TV display 10s polling from firing
    // 36+ Zendesk search queries every cycle and exhausting the rate limit.
    const cached = zdLeaderboardCache.get(cacheKey);
    if (cached && cached.expires > Date.now()) return res.json(cached.data);
    if (zdLeaderboardInflight.has(cacheKey)) {
      const data = await zdLeaderboardInflight.get(cacheKey);
      return res.json(data);
    }

    const buildPromise = (async () => {
    const headers = zdHeaders();
    const base    = zdBase();

    // Resolve full user records
    const usersRes  = await axios.get(`${base}/users.json?role=agent&per_page=100`, { headers });
    const allAgents = (usersRes.data?.users || []).filter(u => u.active && !u.suspended);

    let users;
    const groupIds = team === 'tech' ? ZD_TECH_GROUPS : ZD_SUPPORT_GROUPS;

    // For tech: fetch per-group membership to build delineated sections
    let techGroupSets = null;
    if (team === 'tech') {
      techGroupSets = await Promise.all(
        TECH_GROUP_DEFS.map(async g => {
          const ids = await zdGroupMembers(base, headers, [g.id]);
          return { name: g.name, memberSet: new Set(ids) };
        })
      );
      const allTechIds = new Set(techGroupSets.flatMap(g => [...g.memberSet]));
      users = allAgents.filter(u => allTechIds.has(u.id));
    } else {
      const memberIds = await zdGroupMembers(base, headers, groupIds);
      if (!memberIds.length) return res.json({ support: [], escalation: [], csatGood: 0, csatBad: 0, zdSubdomain: process.env.ZENDESK_SUBDOMAIN || null });
      const memberSet = new Set(memberIds);
      const excludeIds = await zdGroupMembers(base, headers, ZD_SUPPORT_EXCLUDE_GROUPS);
      const excludeSet = new Set(excludeIds);
      users = allAgents
        .filter(u => memberSet.has(u.id))
        .filter(u => !excludeSet.has(u.id))
        .filter(u => !SUPPORT_LB_EXCLUDE.some(n => u.name.toLowerCase().includes(n)));
    }
    if (!users.length) return res.json({ sections: null, support: [], escalation: [], csatGood: 0, csatBad: 0, zdSubdomain: process.env.ZENDESK_SUBDOMAIN || null });

    // For support leaderboard: track escalation sub-section membership
    let escalationSet = new Set();
    if (team !== 'tech') {
      const escIds = await zdGroupMembers(base, headers, [ZD_ESCALATION_GROUP]);
      escalationSet = new Set(escIds);
    }
    const isEscalation = u => escalationSet.has(u.id);

    // Build date filter string for solved tickets
    const now    = new Date();
    const pad    = n => String(n).padStart(2, '0');
    const zdDate = d => `${d.getUTCFullYear()}-${pad(d.getUTCMonth()+1)}-${pad(d.getUTCDate())}T${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:00Z`;

    // Fetch all public reply data ONCE for the period, then look up per-agent.
    // Cache key = startTs so "today" and "this-week" share an entry when they have the same start.
    // In-flight dedup prevents concurrent requests from hitting the API simultaneously.
    async function getPublicReplyMap(startTs, endTs) {
      const cached = zdPublicReplyCache.get(startTs);
      if (cached && cached.expires > Date.now()) return cached.map;

      // If another request is already fetching this, wait for it
      if (zdPublicReplyInflight.has(startTs)) return zdPublicReplyInflight.get(startTs);

      const fetchPromise = (async () => {
        const agentTickets = new Map(); // agentId -> Set<ticketId>
        let url = `${base}/incremental/ticket_events.json?start_time=${startTs}&include=comment_events`;
        let pages = 0;
        while (url && pages < 100) {
          const res = await axios.get(url, { headers, timeout: 15000 });
          if (res.data?.errors) break;
          const events = res.data?.ticket_events || [];
          for (const ev of events) {
            if (endTs && new Date(ev.created_at) > endTs) continue;
            for (const child of (ev.child_events || [])) {
              if (child.event_type === 'Comment' && child.public === true) {
                const aid = String(child.author_id);
                if (!agentTickets.has(aid)) agentTickets.set(aid, new Set());
                agentTickets.get(aid).add(ev.ticket_id);
              }
            }
          }
          url = res.data.end_of_stream ? null : (res.data.next_page || null);
          pages++;
          if (!events.length) break;
        }
        zdPublicReplyCache.set(startTs, { map: agentTickets, expires: Date.now() + 3 * 60 * 1000 });
        zdPublicReplyInflight.delete(startTs);
        return agentTickets;
      })();

      zdPublicReplyInflight.set(startTs, fetchPromise);
      return fetchPromise;
    }

    let solvedFilter  = '';
    let commentFilter = '';
    let replyFilter   = '';
    let periodStart   = null;
    let periodEnd     = null;
    if (period !== 'all') {
      let start, end;
      if      (period === 'today')     { start = new Date(now); start.setUTCHours(0, 0, 0, 0); }
      else if (period === 'yesterday') { start = new Date(now); start.setUTCDate(start.getUTCDate() - 1); start.setUTCHours(0, 0, 0, 0); end = new Date(now); end.setUTCHours(0, 0, 0, 0); }
      else if (period === '90d')       { start = new Date(now); start.setUTCDate(start.getUTCDate() - 90); }
      else if (period === '180d')      { start = new Date(now); start.setUTCDate(start.getUTCDate() - 180); }
      else if (period === 'this-week') {
        start = new Date(now);
        const dow = now.getUTCDay();
        start.setUTCDate(now.getUTCDate() - (dow === 0 ? 6 : dow - 1));
        start.setUTCHours(0, 0, 0, 0);
      }
      else if (period === 'last-week') {
        const dow = now.getUTCDay();
        start = new Date(now);
        start.setUTCDate(now.getUTCDate() - (dow === 0 ? 6 : dow - 1) - 7);
        start.setUTCHours(0, 0, 0, 0);
        end = new Date(start);
        end.setUTCDate(start.getUTCDate() + 6);
        end.setUTCHours(23, 59, 0, 0);
      }
      else if (period === 'last-month') {
        start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
        end   = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 0, 23, 59, 0, 0));
      }
      if (start) {
        periodStart   = start;
        periodEnd     = end || null;
        solvedFilter  = ` solved>${zdDate(start)}`;
        if (end) solvedFilter  += ` solved<${zdDate(end)}`;
        commentFilter = ` created>${zdDate(start)}`;
        if (end) commentFilter += ` created<${zdDate(end)}`;
        replyFilter   = ` updated>${zdDate(start)}`;
        if (end) replyFilter   += ` updated<${zdDate(end)}`;
      }
    }

    // Fetch public reply map once for all agents (single incremental API call + cache)
    let publicReplyMap = new Map();
    if (periodStart) {
      try {
        publicReplyMap = await getPublicReplyMap(Math.floor(periodStart / 1000), periodEnd);
      } catch (e) { console.error('getPublicReplyMap error:', e.response?.data || e.message); }
    }

    const agentStats = await Promise.all(users.map(async u => {
      try {
        const [openRes, solvedRes] = await Promise.all([
          axios.get(`${base}/search.json`, { headers, params: { query: `type:ticket assignee_id:${u.id} status:open status:new` } }),
          axios.get(`${base}/search.json`, { headers, params: { query: `type:ticket assignee_id:${u.id} status:solved${solvedFilter}` } }),
        ]);
        const replies = periodStart
          ? (publicReplyMap.get(String(u.id))?.size ?? 0)
          : (await axios.get(`${base}/search.json`, { headers, params: { query: `type:ticket commenter:${u.id}` } })).data?.count || 0;
        const solved = solvedRes.data?.count || 0;
        return { id: u.id, name: u.name, email: u.email || null, photoUrl: u.photo?.thumb_url || null, open: openRes.data?.count || 0, replies, solved, touched: solved, _u: u };
      } catch (e) {
        console.error(`Leaderboard agent stats error [${u.name}]:`, e.response?.data || e.message);
        return { id: u.id, name: u.name, email: u.email || null, photoUrl: u.photo?.thumb_url || null, open: 0, replies: 0, solved: 0, touched: 0, _u: u };
      }
    }));

    const hasActivity = a => a.replies > 0 || a.solved > 0 || a.open > 0;
    const byActivity  = (a, b) => b.replies - a.replies || b.solved - a.solved || a.open - b.open;

    let sections = null;
    let support, escalation;

    if (team === 'tech' && techGroupSets) {
      // Build delineated sections — one per Zendesk group, agents can appear in multiple
      sections = techGroupSets
        .map(g => ({
          name: g.name,
          agents: agentStats
            .filter(a => g.memberSet.has(a.id))
            .sort(byActivity)
            .map(({ _u, ...rest }) => rest),
        }))
        .filter(s => s.agents.length > 0);
      // Flat deduplicated list for summary stats
      const seen = new Set();
      support = agentStats
        .filter(a => { if (seen.has(a.id)) return false; seen.add(a.id); return true; })
        .sort(byActivity)
        .map(({ _u, ...rest }) => rest);
      escalation = [];
    } else {
      // For "today" always show all agents in the group — it's a daily view and agents start
      // with 0 replied/solved; filtering by hasActivity would hide everyone until they work a ticket.
      // For all other periods, filter to agents with at least some activity.
      const showAll = period === 'today';
      support    = agentStats.filter(a => !isEscalation(a._u) && (showAll || hasActivity(a))).sort(byActivity).map(({ _u, ...rest }) => rest);
      escalation = agentStats.filter(a =>  isEscalation(a._u) && (showAll || hasActivity(a))).sort(byActivity).map(({ _u, ...rest }) => rest);
    }

    // Fetch team-scoped CSAT counts via group filter on ticket search
    let csatGood = 0, csatBad = 0;
    try {
      const csatGroups = groupIds.map(id => `group_id:${id}`).join(' ');
      const dateFilter = periodStart ? ` solved>${zdDate(periodStart)}` : '';
      const [cgRes, cbRes] = await Promise.all([
        axios.get(`${base}/search.json`, { headers, params: { query: `type:ticket satisfaction:good ${csatGroups}${dateFilter}` } }),
        axios.get(`${base}/search.json`, { headers, params: { query: `type:ticket satisfaction:bad ${csatGroups}${dateFilter}` } }),
      ]);
      csatGood = cgRes.data?.count || 0;
      csatBad  = cbRes.data?.count || 0;
    } catch { /* non-fatal */ }

    const responseData = { sections, agents: [...support, ...escalation], support, escalation, groupName: null, csatGood, csatBad, zdSubdomain: process.env.ZENDESK_SUBDOMAIN || null };
    zdLeaderboardCache.set(cacheKey, { data: responseData, expires: Date.now() + 3 * 60 * 1000 });
    zdLeaderboardInflight.delete(cacheKey);
    return responseData;
    })();

    zdLeaderboardInflight.set(cacheKey, buildPromise);
    const data = await buildPromise;
    res.json(data);
  } catch (err) {
    zdLeaderboardInflight.delete(cacheKey);
    if (err.message === 'Zendesk not configured') return res.json({ agents: [], unconfigured: true });
    console.error('Zendesk leaderboard error:', err.response?.data || err.message);
    res.status(500).json({ error: 'Failed to fetch leaderboard', details: err.message });
  }
});

// ─── Zendesk: List all groups (admin debug) ──────────────────────────────────
app.get('/api/zendesk/groups', requireAuth, async (req, res) => {
  try {
    const headers = zdHeaders();
    const base    = zdBase();
    const r = await axios.get(`${base}/groups.json?per_page=100`, { headers });
    const groups  = (r.data?.groups || []).map(g => ({ id: g.id, name: g.name }));
    // Also get member counts for ZD_TECH_GROUPS
    const techCounts = await Promise.all(ZD_TECH_GROUPS.map(async id => {
      try {
        const mr = await axios.get(`${base}/group_memberships.json?group_id=${id}&per_page=100`, { headers });
        return { id, count: mr.data?.group_memberships?.length ?? 0 };
      } catch { return { id, count: 'error' }; }
    }));
    res.json({ groups, techGroupMemberCounts: techCounts });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── Zendesk: List all active agents (admin debug) ───────────────────────────
app.get('/api/zendesk/agents', requireAuth, async (req, res) => {
  try {
    const headers = zdHeaders();
    const base    = zdBase();
    const r = await axios.get(`${base}/users.json?role=agent&per_page=100`, { headers });
    const agents = (r.data?.users || [])
      .filter(u => u.active && !u.suspended)
      .map(u => ({ id: u.id, name: u.name, email: u.email }))
      .sort((a, b) => a.name.localeCompare(b.name));
    res.json({ agents, count: agents.length });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── Zendesk: Admin Overview ─────────────────────────────────────────────────
let zendeskAdminOverviewCache = null;
let zendeskAdminOverviewCachedAt = 0;
let zendeskAdminOverviewPending = null;
let zendeskAdminTicketActivityCache = new Map();
const ZD_ADMIN_OVERVIEW_CACHE_TTL = 60_000;

function subtractEasternBusinessMinutes(date, minutes) {
  const result = new Date(date);
  const weekdayHour = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    weekday: 'short',
    hour: 'numeric',
    hourCycle: 'h23',
  });
  let remaining = minutes;
  while (remaining > 0) {
    result.setTime(result.getTime() - 60_000);
    const parts = Object.fromEntries(weekdayHour.formatToParts(result).map(part => [part.type, part.value]));
    if (['Mon', 'Tue', 'Wed', 'Thu', 'Fri'].includes(parts.weekday) && Number(parts.hour) >= 9 && Number(parts.hour) < 17) {
      remaining--;
    }
  }
  return result;
}

async function fetchZendeskPaginated(url, headers, params = {}) {
  const rows = [];
  let nextUrl = url;
  let nextParams = params;
  while (nextUrl) {
    const response = await axios.get(nextUrl, { headers, params: nextParams });
    rows.push(...(response.data?.groups || response.data?.users || response.data?.results || []));
    nextUrl = response.data?.next_page || null;
    nextParams = {};
  }
  return rows;
}

async function mapWithConcurrency(items, concurrency, worker) {
  const results = new Array(items.length);
  let nextIndex = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (nextIndex < items.length) {
      const index = nextIndex++;
      results[index] = await worker(items[index], index);
    }
  }));
  return results;
}

async function getZendeskTicketAudits(base, headers, ticketId) {
  const audits = [];
  let url = `${base}/tickets/${ticketId}/audits.json`;
  let params = { per_page: 100 };
  while (url) {
    const response = await axios.get(url, { headers, params });
    audits.push(...(response.data?.audits || []));
    url = response.data?.next_page || null;
    params = {};
    if (!url && response.data?.meta?.has_more && response.data?.meta?.after_cursor) {
      url = `${base}/tickets/${ticketId}/audits.json`;
      params = { 'page[after]': response.data.meta.after_cursor, 'page[size]': 100 };
    }
  }
  return audits;
}

async function buildZendeskAdminOverview() {
  const headers = zdHeaders();
  const base = zdBase();
  const groups = await fetchZendeskPaginated(`${base}/groups.json`, headers, { per_page: 100 });
  const activeGroups = groups.filter(group => group.active !== false);
  const groupResults = await mapWithConcurrency(activeGroups, 3, async group => {
    const query = `type:ticket status<solved group_id:${group.id}`;
    const results = [];
    let count = 0;
    let page = 1;
    while (page <= 10) {
      const response = await axios.get(`${base}/search.json`, {
        headers,
        params: { query, per_page: 100, page, sort_by: 'updated_at', sort_order: 'asc' },
      });
      count = response.data?.count ?? count;
      const tickets = response.data?.results || [];
      results.push(...tickets);
      if (tickets.length < 100 || results.length >= count) break;
      page++;
    }
    return { group, count, tickets: results, truncated: count > results.length };
  });

  const unassignedTickets = [];
  let unassignedCount = 0;
  for (let page = 1; page <= 10; page++) {
    const response = await axios.get(`${base}/search.json`, {
      headers,
      params: { query: 'type:ticket status<solved group_id:none', per_page: 100, page, sort_by: 'updated_at', sort_order: 'asc' },
    });
    unassignedCount = response.data?.count ?? unassignedCount;
    const rows = response.data?.results || [];
    unassignedTickets.push(...rows);
    if (rows.length < 100 || unassignedTickets.length >= unassignedCount) break;
  }

  const allTicketRows = [
    ...groupResults.flatMap(result => result.tickets.map(ticket => ({ ...ticket, groupName: result.group.name }))),
    ...unassignedTickets.map(ticket => ({ ...ticket, groupName: 'Unassigned' })),
  ];
  const uniqueTickets = [...new Map(allTicketRows.map(ticket => [ticket.id, ticket])).values()];
  const ticketUsers = new Map();

  for (const role of ['agent', 'admin']) {
    const users = await fetchZendeskPaginated(`${base}/users.json`, headers, { role, per_page: 100 });
    for (const user of users) {
      ticketUsers.set(user.id, user);
    }
  }

  const activityByTicket = new Map();
  const ticketsNeedingAudits = [];
  for (const ticket of uniqueTickets) {
    const cached = zendeskAdminTicketActivityCache.get(ticket.id);
    if (cached?.updatedAt === ticket.updated_at) activityByTicket.set(ticket.id, cached.activity);
    else ticketsNeedingAudits.push(ticket);
  }
  const auditResults = await mapWithConcurrency(ticketsNeedingAudits, 5, async ticket => {
    try {
      return { ticketId: ticket.id, audits: await getZendeskTicketAudits(base, headers, ticket.id) };
    } catch (error) {
      return { ticketId: ticket.id, error };
    }
  });
  const auditErrors = auditResults.filter(result => result.error);
  if (auditErrors.length) {
    console.error(`[zendesk-admin-overview] Failed to load ticket audits for ${auditErrors.length} ticket(s):`,
      auditErrors.slice(0, 10).map(result => `${result.ticketId}: ${result.error.response?.status || result.error.message}`).join('; '));
  }

  const agentIds = new Set([...ticketUsers.keys()].map(String));
  const ticketById = new Map(uniqueTickets.map(ticket => [ticket.id, ticket]));
  const currentTicketIds = new Set(uniqueTickets.map(ticket => ticket.id));
  zendeskAdminTicketActivityCache = new Map([...zendeskAdminTicketActivityCache].filter(([ticketId]) => currentTicketIds.has(ticketId)));
  for (const result of auditResults) {
    if (result.error) {
      activityByTicket.set(result.ticketId, { available: false });
      continue;
    }
    let lastTouch = null;
    let lastReply = null;
    let lastRequesterReply = null;
    for (const audit of result.audits) {
      const at = audit.created_at;
      const actorId = String(audit.author_id);
      if (agentIds.has(actorId)) {
        if (!lastTouch || new Date(at) > new Date(lastTouch.at)) {
          lastTouch = { at, userId: audit.author_id };
        }
      }
      for (const event of audit.events || []) {
        if (event.type !== 'Comment' || event.public !== true) continue;
        const authorId = String(event.author_id ?? audit.author_id);
        if (agentIds.has(authorId) && (!lastReply || new Date(at) > new Date(lastReply.at))) {
          lastReply = { at, userId: Number(authorId) };
        }
        const requesterId = String(ticketById.get(result.ticketId)?.requester_id ?? '');
        if (requesterId && authorId === requesterId && (!lastRequesterReply || new Date(at) > new Date(lastRequesterReply.at))) {
          lastRequesterReply = { at, userId: Number(authorId) };
        }
      }
    }
    const activity = { available: true, lastTouch, lastReply, lastRequesterReply };
    activityByTicket.set(result.ticketId, activity);
    const ticket = ticketById.get(result.ticketId);
    if (ticket) zendeskAdminTicketActivityCache.set(result.ticketId, { updatedAt: ticket.updated_at, activity });
  }

  const missingAssignees = [...new Set(uniqueTickets.map(ticket => ticket.assignee_id).filter(id => id && !ticketUsers.has(id)))];
  for (let offset = 0; offset < missingAssignees.length; offset += 100) {
    const ids = missingAssignees.slice(offset, offset + 100);
    const response = await axios.get(`${base}/users/show_many.json`, {
      headers,
      params: { ids: ids.join(',') },
    });
    for (const user of response.data?.users || []) ticketUsers.set(user.id, user);
  }

  const cutoff = subtractEasternBusinessMinutes(new Date(), 24 * 60);
  const tickets = uniqueTickets.map(ticket => {
    const activity = activityByTicket.get(ticket.id) || { available: false };
    const replyAt = activity.lastReply?.at || null;
    const requesterReplyAt = activity.lastRequesterReply?.at || null;
    const waitingSince = requesterReplyAt
      ? (!replyAt || new Date(requesterReplyAt) > new Date(replyAt) ? requesterReplyAt : null)
      : (replyAt ? null : ticket.created_at);
    return {
      id: ticket.id,
      subject: ticket.subject || '(no subject)',
      status: ticket.status,
      groupId: ticket.group_id || null,
      groupName: ticket.groupName,
      assigneeName: ticketUsers.get(ticket.assignee_id)?.name || null,
      createdAt: ticket.created_at,
      updatedAt: ticket.updated_at,
      activityAvailable: activity.available,
      lastAgentTouchAt: activity.lastTouch?.at || null,
      lastAgentTouchBy: ticketUsers.get(activity.lastTouch?.userId)?.name || null,
      lastAgentReplyAt: replyAt,
      lastAgentReplyBy: ticketUsers.get(activity.lastReply?.userId)?.name || null,
      waitingSince,
      sitting: activity.available && Boolean(waitingSince) && ['new', 'open'].includes(ticket.status) && new Date(waitingSince) <= cutoff,
      link: `https://${process.env.ZENDESK_SUBDOMAIN}.zendesk.com/agent/tickets/${ticket.id}`,
    };
  }).sort((a, b) => {
    if (a.sitting !== b.sitting) return a.sitting ? -1 : 1;
    const aAt = a.waitingSince || a.updatedAt || a.createdAt;
    const bAt = b.waitingSince || b.updatedAt || b.createdAt;
    return new Date(aAt) - new Date(bAt);
  });

  const groupsSummary = groupResults.map(({ group, count, tickets: rows, truncated }) => ({
    id: group.id,
    name: group.name,
    total: count,
    truncated,
    new: rows.filter(ticket => ticket.status === 'new').length,
    open: rows.filter(ticket => ticket.status === 'open').length,
    pending: rows.filter(ticket => ticket.status === 'pending').length,
    hold: rows.filter(ticket => ticket.status === 'hold').length,
  }));
  if (unassignedCount > 0) {
    groupsSummary.push({
      id: null,
      name: 'Unassigned',
      total: unassignedCount,
      truncated: unassignedCount > unassignedTickets.length,
      new: unassignedTickets.filter(ticket => ticket.status === 'new').length,
      open: unassignedTickets.filter(ticket => ticket.status === 'open').length,
      pending: unassignedTickets.filter(ticket => ticket.status === 'pending').length,
      hold: unassignedTickets.filter(ticket => ticket.status === 'hold').length,
    });
  }

  return {
    generatedAt: new Date().toISOString(),
    sittingThresholdBusinessHours: 24,
    activeGroupCount: activeGroups.length,
    totalUnsolved: groupsSummary.reduce((sum, group) => sum + group.total, 0),
    sittingCount: tickets.filter(ticket => ticket.sitting).length,
    activityErrors: auditErrors.length,
    groups: groupsSummary.sort((a, b) => b.total - a.total),
    tickets,
    zdSubdomain: process.env.ZENDESK_SUBDOMAIN || null,
  };
}

// ─── Zendesk: Agent Activity (who is working tickets) ────────────────────────
const ZD_AGENT_ACTIVITY_TTL = 2 * 60 * 1000;
const ZD_AGENT_ACTIVITY_PERIODS = { today: 0, yesterday: 1, '7d': 6 };
const zendeskAgentActivityCache = new Map();
const zendeskAgentActivityPending = new Map();
let zendeskAuditEventCache = new Map();

function easternDayStartUtc(daysAgo) {
  const fmt = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hourCycle: 'h23',
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const offsetAt = ms => {
    const p = Object.fromEntries(fmt.formatToParts(new Date(ms)).map(x => [x.type, x.value]));
    return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - ms;
  };
  const p = Object.fromEntries(fmt.formatToParts(new Date()).map(x => [x.type, x.value]));
  const target = Date.UTC(p.year, p.month - 1, Number(p.day) - daysAgo);
  return new Date(target - offsetAt(target - offsetAt(target)));
}

async function zdGetWithRetry(url, config) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await axios.get(url, config);
    } catch (error) {
      if (error.response?.status !== 429 || attempt >= 2) throw error;
      const wait = Math.min(Number(error.response.headers?.['retry-after']) || 5, 30);
      await new Promise(resolve => setTimeout(resolve, wait * 1000));
    }
  }
}

// Compact per-audit actions: reply (public comment), note (internal comment), solve, update (any other field change).
function summarizeAuditActions(audits) {
  return audits.map(audit => {
    const actions = [];
    for (const event of audit.events || []) {
      if (event.type === 'Comment') actions.push(event.public === true ? 'reply' : 'note');
      else if (event.type === 'Change') {
        if (event.field_name === 'status' && event.value === 'solved') actions.push('solve');
        else actions.push('update');
      }
    }
    return { at: audit.created_at, authorId: String(audit.author_id), actions };
  }).filter(entry => entry.actions.length);
}

async function buildZendeskAgentActivity(period) {
  const headers = zdHeaders();
  const base = zdBase();
  const start = easternDayStartUtc(ZD_AGENT_ACTIVITY_PERIODS[period]);
  const end = period === 'yesterday' ? easternDayStartUtc(0) : new Date();

  const agents = new Map();
  for (const role of ['agent', 'admin']) {
    for (const user of await fetchZendeskPaginated(`${base}/users.json`, headers, { role, per_page: 100 })) {
      if (user.active !== false && !user.suspended) agents.set(String(user.id), user);
    }
  }

  // Search by date is coarse (day granularity), so start a day early and filter by audit timestamp.
  const searchFrom = new Date(start.getTime() - 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const tickets = [];
  let count = 0;
  for (let page = 1; page <= 10; page++) {
    const response = await zdGetWithRetry(`${base}/search.json`, {
      headers, params: { query: `type:ticket updated>=${searchFrom}`, per_page: 100, page, sort_by: 'updated_at', sort_order: 'desc' },
    });
    count = response.data?.count ?? count;
    const rows = response.data?.results || [];
    tickets.push(...rows);
    if (rows.length < 100 || tickets.length >= count) break;
  }

  const eventsByTicket = new Map();
  const toLoad = [];
  for (const ticket of tickets) {
    const cached = zendeskAuditEventCache.get(ticket.id);
    if (cached?.updatedAt === ticket.updated_at) eventsByTicket.set(ticket.id, cached.entries);
    else toLoad.push(ticket);
  }
  let failed = 0;
  await mapWithConcurrency(toLoad, 5, async ticket => {
    try {
      const entries = summarizeAuditActions(await (async () => {
        const audits = [];
        let url = `${base}/tickets/${ticket.id}/audits.json`;
        let params = { per_page: 100 };
        while (url) {
          const response = await zdGetWithRetry(url, { headers, params });
          audits.push(...(response.data?.audits || []));
          url = response.data?.next_page || null;
          params = {};
        }
        return audits;
      })());
      eventsByTicket.set(ticket.id, entries);
      zendeskAuditEventCache.set(ticket.id, { updatedAt: ticket.updated_at, entries });
    } catch (error) {
      failed++;
    }
  });
  const liveIds = new Set(tickets.map(ticket => ticket.id));
  zendeskAuditEventCache = new Map([...zendeskAuditEventCache].filter(([id]) => liveIds.has(id)));

  const stats = new Map();
  const feed = [];
  const ticketById = new Map(tickets.map(ticket => [ticket.id, ticket]));
  for (const [ticketId, entries] of eventsByTicket) {
    for (const entry of entries) {
      const at = new Date(entry.at);
      const agent = agents.get(entry.authorId);
      if (!agent || at < start || at >= end) continue;
      if (!stats.has(entry.authorId)) {
        stats.set(entry.authorId, { id: entry.authorId, name: agent.name, email: agent.email, replies: 0, notes: 0, solves: 0, updates: 0, tickets: new Set(), lastActivityAt: null });
      }
      const row = stats.get(entry.authorId);
      row.tickets.add(ticketId);
      for (const action of entry.actions) {
        if (action === 'reply') row.replies++;
        else if (action === 'note') row.notes++;
        else if (action === 'solve') row.solves++;
        else row.updates++;
      }
      if (!row.lastActivityAt || at > new Date(row.lastActivityAt)) row.lastActivityAt = entry.at;
      const primary = ['solve', 'reply', 'note', 'update'].find(a => entry.actions.includes(a));
      feed.push({ at: entry.at, agentName: agent.name, action: primary, ticketId, subject: ticketById.get(ticketId)?.subject || '(no subject)' });
    }
  }
  // Agents with no activity still appear, so a quiet teammate is visible.
  const supportAgents = [...agents.values()].filter(user => user.role === 'agent' || user.role === 'admin');
  const rows = supportAgents.map(user => {
    const row = stats.get(String(user.id));
    return {
      id: String(user.id), name: user.name, email: user.email,
      replies: row?.replies || 0, notes: row?.notes || 0, solves: row?.solves || 0, updates: row?.updates || 0,
      ticketsTouched: row?.tickets.size || 0, lastActivityAt: row?.lastActivityAt || null,
    };
  }).sort((a, b) => (b.replies + b.notes + b.solves + b.updates) - (a.replies + a.notes + a.solves + a.updates) || a.name.localeCompare(b.name));
  feed.sort((a, b) => new Date(b.at) - new Date(a.at));

  return {
    generatedAt: new Date().toISOString(),
    period,
    windowStart: start.toISOString(),
    windowEnd: end.toISOString(),
    agents: rows,
    feed: feed.slice(0, 100).map(item => ({ ...item, link: `https://${process.env.ZENDESK_SUBDOMAIN}.zendesk.com/agent/tickets/${item.ticketId}` })),
    truncated: count > tickets.length,
    activityErrors: failed,
    zdSubdomain: process.env.ZENDESK_SUBDOMAIN,
  };
}

app.get('/api/zendesk/agent-activity', requireRole('super_admin'), async (req, res) => {
  const period = Object.hasOwn(ZD_AGENT_ACTIVITY_PERIODS, req.query.period) ? req.query.period : 'today';
  try {
    if (!process.env.ZENDESK_SUBDOMAIN || !process.env.ZENDESK_EMAIL || !process.env.ZENDESK_API_TOKEN) {
      return res.json({ unconfigured: true });
    }
    const cached = zendeskAgentActivityCache.get(period);
    if (cached && Date.now() - cached.at < ZD_AGENT_ACTIVITY_TTL) return res.json(cached.data);
    if (!zendeskAgentActivityPending.has(period)) {
      zendeskAgentActivityPending.set(period, buildZendeskAgentActivity(period)
        .then(data => { zendeskAgentActivityCache.set(period, { at: Date.now(), data }); return data; })
        .finally(() => zendeskAgentActivityPending.delete(period)));
    }
    res.json(await zendeskAgentActivityPending.get(period));
  } catch (error) {
    console.error('[zendesk-agent-activity]', error.response?.status || error.message);
    res.status(502).json({ error: 'Could not load Zendesk agent activity' });
  }
});

const ZD_ADMIN_TV_SECTIONS = [
  { key: 'support',    label: 'Support',    groupIds: ['54526693127963'] },
  { key: 'billing',    label: 'Billing',    groupIds: ['21144086647963', '54535973877787'] },
  { key: 'escalation', label: 'Escalation', groupIds: [ZD_ESCALATION_GROUP] },
];

// Wall-display view: Support/Billing/Escalation only, no ticket subjects.
function buildZendeskAdminTvView(data) {
  const sections = ZD_ADMIN_TV_SECTIONS.map(section => {
    const ids = new Set(section.groupIds.map(String));
    const groups = data.groups.filter(group => ids.has(String(group.id)));
    const tickets = data.tickets.filter(ticket => ids.has(String(ticket.groupId)));
    const sitting = tickets.filter(ticket => ticket.sitting);
    const sum = key => groups.reduce((total, group) => total + group[key], 0);
    return {
      key: section.key,
      label: section.label,
      total: sum('total'),
      new: sum('new'),
      open: sum('open'),
      pending: sum('pending'),
      hold: sum('hold'),
      sitting: sitting.length,
      partial: groups.some(group => group.truncated),
      oldestWaiting: sitting
        .sort((a, b) => new Date(a.waitingSince) - new Date(b.waitingSince))
        .slice(0, 5)
        .map(ticket => ({
          id: ticket.id,
          status: ticket.status,
          assigneeName: ticket.assigneeName,
          waitingSince: ticket.waitingSince,
        })),
    };
  });
  return {
    generatedAt: data.generatedAt,
    activityErrors: data.activityErrors,
    sections,
    totalUnsolved: sections.reduce((total, section) => total + section.total, 0),
    sittingCount: sections.reduce((total, section) => total + section.sitting, 0),
  };
}

app.get('/api/zendesk/admin-overview', tvOrRole('super_admin'), async (req, res) => {
  try {
    let data = zendeskAdminOverviewCache;
    if (!data || Date.now() - zendeskAdminOverviewCachedAt >= ZD_ADMIN_OVERVIEW_CACHE_TTL) {
      if (!zendeskAdminOverviewPending) {
        zendeskAdminOverviewPending = buildZendeskAdminOverview()
          .then(result => {
            zendeskAdminOverviewCache = result;
            zendeskAdminOverviewCachedAt = Date.now();
            return result;
          })
          .finally(() => { zendeskAdminOverviewPending = null; });
      }
      data = await zendeskAdminOverviewPending;
    }
    res.json(req.query.t ? buildZendeskAdminTvView(data) : data);
  } catch (err) {
    if (err.message === 'Zendesk not configured' || err.message === 'ZENDESK_SUBDOMAIN not configured') {
      return res.json({ unconfigured: true });
    }
    console.error('Zendesk admin overview error:', err.response?.data || err.message);
    res.status(500).json({ error: 'Failed to fetch Zendesk admin overview' });
  }
});

// ─── Zendesk: Queue stats — open/new/pending counts ─────────────────────────
app.get('/api/zendesk/queue-stats', async (req, res) => {
  const token = req.query.t;
  if (token) {
    const sessions = loadTvSessions();
    if (!sessions.has(token)) return res.status(401).json({ error: 'Invalid or expired token' });
  } else if (!isAuthedOrKey(req)) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  try {
    const headers = zdHeaders();
    const base    = zdBase();
    const team    = req.query.team || null;

    // Build group filter for team-scoped views
    // Support also claims tickets with no group/assignee (unrouted new tickets)
    let groupFilter = '';
    if (team) {
      const groups = team === 'tech' ? ZD_TECH_GROUPS : ZD_SUPPORT_GROUPS;
      groupFilter = ' ' + groups.map(id => `group_id:${id}`).join(' ');
      if (team !== 'tech') groupFilter += ' group_id:none';
    }

    const q = (status) => `type:ticket status:${status}${groupFilter}`;
    const [newRes, openRes, pendingRes, onHoldRes] = await Promise.all([
      axios.get(`${base}/search.json`, { headers, params: { query: q('new')     } }),
      axios.get(`${base}/search.json`, { headers, params: { query: q('open')    } }),
      axios.get(`${base}/search.json`, { headers, params: { query: q('pending') } }),
      axios.get(`${base}/search.json`, { headers, params: { query: q('hold')    } }),
    ]);
    res.json({
      new:           newRes.data?.count     || 0,
      open:          openRes.data?.count    || 0,
      pending:       pendingRes.data?.count || 0,
      onHold:        onHoldRes.data?.count  || 0,
      zdGroupFilter: groupFilter.trim()     || null,
      zdSubdomain:   process.env.ZENDESK_SUBDOMAIN || null,
    });
  } catch (err) {
    if (err.message === 'Zendesk not configured') return res.json({ new: 0, open: 0, pending: 0, onHold: 0, unconfigured: true });
    console.error('Zendesk queue-stats error:', err.response?.data || err.message);
    res.status(500).json({ error: 'Failed to fetch queue stats' });
  }
});

// ─── HubSpot: DID Pool Counts ────────────────────────────────────────────────
let hubspotDidCache = null;
let hubspotDidCacheAt = 0;
const HUBSPOT_CACHE_TTL = 60_000;

const HS_STAGE_AVAILABLE          = '249924503';
const HS_STAGE_INSTANT_AL         = '1214659642';
const HS_STAGE_INSTANT_RS         = '1295878407';
const HS_STAGE_ONBOARDING_OPEN    = '237099698';
const HS_STAGE_ONBOARDING_NEEDS_PAY = '240513402';

app.get('/api/hubspot/dids', tvOrAuth, async (req, res) => {
  try {
    const token = process.env.HUBSPOT_PRIVATE_APP_TOKEN;
    if (!token) return res.status(500).json({ error: 'HUBSPOT_PRIVATE_APP_TOKEN not configured' });

    if (hubspotDidCache && (Date.now() - hubspotDidCacheAt) < HUBSPOT_CACHE_TTL) {
      return res.json(hubspotDidCache);
    }

    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

    async function countByStage(stageId) {
      const r = await axios.post(
        'https://api.hubapi.com/crm/v3/objects/deals/search',
        {
          filterGroups: [{ filters: [{ propertyName: 'dealstage', operator: 'EQ', value: stageId }] }],
          limit: 1,
          properties: ['dealstage'],
        },
        { headers }
      );
      return r.data?.total ?? 0;
    }

    // Serialise: HubSpot's search endpoint enforces a secondly rate limit and five
    // parallel calls reliably trip it, returning 500 to the dashboard.
    const didPool         = await countByStage(HS_STAGE_AVAILABLE);
    const instantAL       = await countByStage(HS_STAGE_INSTANT_AL);
    const instantRS       = await countByStage(HS_STAGE_INSTANT_RS);
    const needsToBeOpened = await countByStage(HS_STAGE_ONBOARDING_OPEN);
    const needsToPay      = await countByStage(HS_STAGE_ONBOARDING_NEEDS_PAY);

    const result = {
      didPool,
      instantDidPool: instantAL + instantRS,
      needsToBeOpened,
      needsToPay,
      syncedAt: new Date().toISOString(),
    };
    hubspotDidCache   = result;
    hubspotDidCacheAt = Date.now();
    res.json(result);
  } catch (err) {
    console.error('HubSpot DID error:', err.response?.data || err.message);
    res.status(500).json({ error: 'Failed to fetch HubSpot DID counts', details: err.message });
  }
});

// ─── Monday.com: Account Review Board ────────────────────────────────────────
const ACCOUNT_REVIEW_BOARD_ID = '18374393367';

app.get('/api/monday/account-review', requireAuth, async (req, res) => {

  const apiKey = process.env.MONDAY_API_KEY;
  if (!apiKey) return res.status(500).json({ error: 'Monday.com credentials not configured' });

  const headers = { Authorization: apiKey, 'Content-Type': 'application/json' };
  const colIds  = `["date4","dropdown_mkx66k90","status","rating_mkx62jww","rating_mm0ma61q","long_text_mkx82hag","integration_mkxjtjnt","dropdown_mkxjq6br","numeric_mm0j487r","multiple_person_mm0j46sv"]`;
  const itemFields = `id name updated_at column_values(ids: ${colIds}) { id text }`;

  // Fetch the 500 most recently updated items — the board has 17k+ items total and
  // Monday's column filter rules don't work on this board type, so order_by is the
  // only way to get a manageable slice without timing out.
  const gqlQuery = `query {
    boards(ids: [${ACCOUNT_REVIEW_BOARD_ID}]) {
      items_page(limit: 500, query_params: {
        order_by: [{ column_id: "__last_updated__", direction: desc }]
      }) { items { ${itemFields} } }
    }
  }`;

  try {
    const usersQuery = `query { users(kind: non_guests) { id name email photo_thumb } }`;

    const [response, usersRes] = await Promise.all([
      axios.post('https://api.monday.com/v2', { query: gqlQuery }, { headers, timeout: 20000 }),
      axios.post('https://api.monday.com/v2', { query: usersQuery }, { headers, timeout: 10000 }).catch(() => null),
    ]);

    if (response.data?.errors) throw new Error(response.data.errors[0]?.message);

    const allItems = response.data?.data?.boards?.[0]?.items_page?.items || [];
    const mondayUsers = (usersRes?.data?.data?.users || []).map(u => ({
      id:         u.id,
      name:       u.name,
      email:      u.email || null,
      photoThumb: u.photo_thumb || null,
    }));

    const col = (item, id) => item.column_values?.find(c => c.id === id)?.text || '';

    const items = allItems.map(item => {
      const buildRaw     = col(item, 'rating_mkx62jww');
      const usabilityRaw = col(item, 'rating_mm0ma61q');
      const adjustCount  = parseInt(col(item, 'numeric_mm0j487r')) || 0;
      const hubspotRaw   = col(item, 'integration_mkxjtjnt');

      return {
        id:           item.id,
        name:         item.name,
        dateOpened:   col(item, 'date4'),
        openedBy:     col(item, 'dropdown_mkx66k90') || col(item, 'multiple_person_mm0j46sv'),
        status:       col(item, 'status'),
        buildQuality: buildRaw     ? parseInt(buildRaw)     || null : null,
        usability:    usabilityRaw ? parseInt(usabilityRaw) || null : null,
        adjustments:  col(item, 'long_text_mkx82hag'),
        adjustCount,
        dealStage:    col(item, 'dropdown_mkxjq6br'),
        hubspotUrl:   hubspotRaw || '',
        updatedAt:    item.updated_at,
        link:         `https://answeringlegal-unit.monday.com/boards/${ACCOUNT_REVIEW_BOARD_ID}/pulses/${item.id}`,
      };
    });

    res.json({ items, mondayUsers });
  } catch (err) {
    console.error('Account review error:', err.response?.data || err.message);
    res.status(500).json({ error: 'Failed to fetch account review data', details: err.message });
  }
});

// ─── Monday.com: Rob's AI Board ──────────────────────────────────────────────
const ROB_AI_BOARD_ID = '18424304525';
const ROB_AI_POLL_MS  = 10_000;

const ROB_AI_COL_IDS = [
  'person','status','date4','text_mm5qhveb','dropdown_mm5qvrnf','link_mm5qd6fd',
  'location_mm5qqqav','text_mm5q18yn','text_mm5q1f9s','text_mm5rse7y',
  'dropdown_mm5qsgmy','text_mm5r1w34','text_mm5rkkb5','phone_mm5q78nv',
  'email_mm5rh2bj','date_mm5rmtn5','long_text_mm5r5gd',
];

let robAiBoardCache = null; // { items, groups, mondayUsers, updatedAt }
const robAiBoardSseClients = new Set();

async function fetchRobAiBoardOnce() {
  const apiKey = process.env.MONDAY_API_KEY;
  if (!apiKey) throw new Error('MONDAY_API_KEY not configured');
  const headers = { Authorization: apiKey, 'Content-Type': 'application/json' };
  const colIds  = JSON.stringify(ROB_AI_COL_IDS);
  const itemFields = `id name updated_at group { id title } column_values(ids: ${colIds}) { id type text value }`;

  // First page + board meta
  const initial = `query {
    boards(ids: [${ROB_AI_BOARD_ID}]) {
      groups { id title }
      items_page(limit: 500) { cursor items { ${itemFields} } }
    }
  }`;
  const first = await axios.post('https://api.monday.com/v2', { query: initial }, { headers, timeout: 25000 });
  if (first.data?.errors) throw new Error(first.data.errors[0]?.message || 'Monday GraphQL error');
  const board  = first.data?.data?.boards?.[0] || {};
  const groups = board.groups || [];
  let items    = board.items_page?.items || [];
  let cursor   = board.items_page?.cursor;

  while (cursor) {
    const nextQ = `query { next_items_page(limit: 500, cursor: "${cursor}") { cursor items { ${itemFields} } } }`;
    const next  = await axios.post('https://api.monday.com/v2', { query: nextQ }, { headers, timeout: 25000 });
    if (next.data?.errors) throw new Error(next.data.errors[0]?.message || 'Monday pagination error');
    items = items.concat(next.data?.data?.next_items_page?.items || []);
    cursor = next.data?.data?.next_items_page?.cursor;
  }

  return { items, groups };
}

async function fetchMondayUsers() {
  const apiKey = process.env.MONDAY_API_KEY;
  if (!apiKey) return [];
  const headers = { Authorization: apiKey, 'Content-Type': 'application/json' };
  try {
    const r = await axios.post('https://api.monday.com/v2', {
      query: `query { users(kind: non_guests) { id name email photo_thumb } }`,
    }, { headers, timeout: 10000 });
    return (r.data?.data?.users || []).map(u => ({
      id: u.id, name: u.name, email: u.email || null, photoThumb: u.photo_thumb || null,
    }));
  } catch { return []; }
}

let robAiUsersCache = { users: [], fetchedAt: 0 };
async function getMondayUsersCached() {
  if (Date.now() - robAiUsersCache.fetchedAt < 5 * 60 * 1000 && robAiUsersCache.users.length) {
    return robAiUsersCache.users;
  }
  const users = await fetchMondayUsers();
  if (users.length) robAiUsersCache = { users, fetchedAt: Date.now() };
  return users;
}

function broadcastRobAiBoard() {
  if (!robAiBoardCache) return;
  const payload = `data: ${JSON.stringify(robAiBoardCache)}\n\n`;
  for (const c of robAiBoardSseClients) c.write(payload);
}

let robAiPolling = false;
async function pollRobAiBoard() {
  if (robAiPolling) return;
  robAiPolling = true;
  try {
    const [{ items, groups }, mondayUsers] = await Promise.all([
      fetchRobAiBoardOnce(),
      getMondayUsersCached(),
    ]);
    robAiBoardCache = { items, groups, mondayUsers, updatedAt: new Date().toISOString() };
    broadcastRobAiBoard();
  } catch (err) {
    // Truncate: Monday error pages are full HTML (~80 KB) which spams the logs.
    const body = err.response?.data;
    const short = typeof body === 'string' ? body.slice(0, 200) : body ? JSON.stringify(body).slice(0, 200) : '';
    console.error('Rob AI board poll error:', err.response?.status || '', short || err.message);
  } finally {
    robAiPolling = false;
  }
}

if (process.env.MONDAY_API_KEY) {
  pollRobAiBoard();
  setInterval(pollRobAiBoard, ROB_AI_POLL_MS);
}

app.get('/api/rob-ai-board/items', requireRole('super_admin', 'rob_ai_board'), (req, res) => {
  if (!process.env.MONDAY_API_KEY) return res.status(500).json({ error: 'Monday.com not configured' });
  if (!robAiBoardCache) return res.status(503).json({ error: 'Board not yet loaded' });
  res.json(robAiBoardCache);
});

app.get('/api/rob-ai-board/stream', requireRole('super_admin', 'rob_ai_board'), (req, res) => {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders();
  if (robAiBoardCache) res.write(`data: ${JSON.stringify(robAiBoardCache)}\n\n`);
  robAiBoardSseClients.add(res);
  const heartbeat = setInterval(() => res.write(':heartbeat\n\n'), 25000);
  req.on('close', () => { clearInterval(heartbeat); robAiBoardSseClients.delete(res); });
});

// Write a single column value. `value` may be a plain string (uses change_simple_column_value)
// or a JSON object (serialized and passed to change_column_value). Client shapes the value
// per Monday's column-type schema.
app.post('/api/rob-ai-board/update', requireRole('super_admin', 'rob_ai_board'), async (req, res) => {
  const apiKey = process.env.MONDAY_API_KEY;
  if (!apiKey) return res.status(500).json({ error: 'Monday.com not configured' });
  const { itemId, columnId, value } = req.body || {};
  if (!itemId || !columnId) return res.status(400).json({ error: 'itemId and columnId required' });
  if (columnId === 'text_mm5rkkb5') return res.status(403).json({ error: 'Hubspot ID is read-only' });

  const headers = { Authorization: apiKey, 'Content-Type': 'application/json' };
  const isString = typeof value === 'string' || value === null || value === '';
  const mutation = isString
    ? `mutation { change_simple_column_value(board_id: ${ROB_AI_BOARD_ID}, item_id: ${itemId}, column_id: "${columnId}", value: ${JSON.stringify(value ?? '')}) { id } }`
    : `mutation { change_column_value(board_id: ${ROB_AI_BOARD_ID}, item_id: ${itemId}, column_id: "${columnId}", value: ${JSON.stringify(JSON.stringify(value))}) { id } }`;

  try {
    const r = await axios.post('https://api.monday.com/v2', { query: mutation }, { headers, timeout: 15000 });
    if (r.data?.errors) return res.status(400).json({ error: r.data.errors[0]?.message || 'Monday error' });
    // Refresh cache soon so other clients see the change quickly
    setTimeout(pollRobAiBoard, 500);
    res.json({ ok: true });
  } catch (err) {
    console.error('Rob AI update error:', err.response?.data || err.message);
    res.status(500).json({ error: 'Failed to update Monday item', details: err.message });
  }
});

// Fetch Monday "updates" (activity feed) for a single item. Fetched on-demand
// rather than in the poll so we don't hammer the API for every item every 10s.
app.get('/api/rob-ai-board/updates/:itemId', requireRole('super_admin', 'rob_ai_board'), async (req, res) => {
  const apiKey = process.env.MONDAY_API_KEY;
  if (!apiKey) return res.status(500).json({ error: 'Monday.com not configured' });
  const itemId = String(req.params.itemId).replace(/[^0-9]/g, '');
  if (!itemId) return res.status(400).json({ error: 'Invalid itemId' });
  const headers = { Authorization: apiKey, 'Content-Type': 'application/json' };
  const query = `query { items(ids: [${itemId}]) { updates(limit: 100) { id body text_body created_at creator { id name photo_thumb } } } }`;
  try {
    const r = await axios.post('https://api.monday.com/v2', { query }, { headers, timeout: 15000 });
    if (r.data?.errors) return res.status(400).json({ error: r.data.errors[0]?.message || 'Monday error' });
    const updates = r.data?.data?.items?.[0]?.updates || [];
    res.json({ updates });
  } catch (err) {
    console.error('Rob AI updates fetch error:', err.response?.data || err.message);
    res.status(500).json({ error: 'Failed to fetch updates', details: err.message });
  }
});

app.post('/api/rob-ai-board/updates', requireRole('super_admin', 'rob_ai_board'), async (req, res) => {
  const apiKey = process.env.MONDAY_API_KEY;
  if (!apiKey) return res.status(500).json({ error: 'Monday.com not configured' });
  const { itemId, body } = req.body || {};
  if (!itemId || !body?.trim()) return res.status(400).json({ error: 'itemId and body required' });
  const headers = { Authorization: apiKey, 'Content-Type': 'application/json' };
  const mutation = `mutation { create_update(item_id: ${Number(itemId)}, body: ${JSON.stringify(body)}) { id body created_at creator { id name photo_thumb } } }`;
  try {
    const r = await axios.post('https://api.monday.com/v2', { query: mutation }, { headers, timeout: 15000 });
    if (r.data?.errors) return res.status(400).json({ error: r.data.errors[0]?.message || 'Monday error' });
    res.json({ update: r.data?.data?.create_update });
  } catch (err) {
    console.error('Rob AI update-post error:', err.response?.data || err.message);
    res.status(500).json({ error: 'Failed to post update', details: err.message });
  }
});

// ─── Xcally Realtime Queue ───────────────────────────────────────────────────
const XCALLY_QUEUE_NAME  = 'Answering_Legal';
const XCALLY_BUFFER_MS   = 4 * 60 * 60 * 1000; // 4 hours — covers 3 completed + boundary
const XCALLY_BUFFER_FILE = path.join(__dirname, 'xcally-buffer.json');
const xcallyHoldBuffer   = []; // { ts, answered, cumulativeWait }

// Persist buffer so server restarts don't lose hours of history
function saveXcallyBuffer() {
  try { fs.writeFileSync(XCALLY_BUFFER_FILE, JSON.stringify(xcallyHoldBuffer)); } catch (_) {}
}
function loadXcallyBuffer() {
  try {
    const data = JSON.parse(fs.readFileSync(XCALLY_BUFFER_FILE, 'utf8'));
    if (Array.isArray(data)) {
      const cutoff = Date.now() - XCALLY_BUFFER_MS;
      xcallyHoldBuffer.push(...data.filter(e => e.ts > cutoff && e.answered != null && e.cumulativeWait != null));
    }
  } catch (_) {}
}
loadXcallyBuffer();
setInterval(saveXcallyBuffer, 60 * 1000);

function xcallyBufferPush(answered, sumHoldTime) {
  if (answered == null || sumHoldTime == null) return;
  const ts   = Date.now();
  const prev = xcallyHoldBuffer[xcallyHoldBuffer.length - 1];
  if (prev && answered < prev.answered) xcallyHoldBuffer.length = 0; // midnight reset
  xcallyHoldBuffer.push({ ts, answered, cumulativeWait: sumHoldTime });
  const cutoff = ts - XCALLY_BUFFER_MS;
  while (xcallyHoldBuffer.length > 1 && xcallyHoldBuffer[0].ts < cutoff) xcallyHoldBuffer.shift();
}

// Returns speed-of-answer for each of the last 3 completed EST hours, newest first
function xcallyHourlyStats() {
  if (xcallyHoldBuffer.length < 2) return [];
  const now = new Date();
  // Compute EST offset: diff between UTC and EST wall-clock time
  const parts  = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  }).formatToParts(now);
  const gp = t => parseInt(parts.find(p => p.type === t).value);
  const estNowMs    = Date.UTC(gp('year'), gp('month') - 1, gp('day'), gp('hour'), gp('minute'), gp('second'));
  const offsetMs    = now.getTime() - estNowMs; // how far UTC is ahead of EST
  const estHour     = gp('hour');

  const results = [];
  for (let h = 1; h <= 3; h++) {
    // UTC timestamps for this EST hour boundary
    const hourStartMs = Date.UTC(gp('year'), gp('month') - 1, gp('day'), estHour - h,     0, 0) + offsetMs;
    const hourEndMs   = Date.UTC(gp('year'), gp('month') - 1, gp('day'), estHour - h + 1, 0, 0) + offsetMs;

    const startSnap = xcallyHoldBuffer.filter(e => e.ts <= hourStartMs).at(-1);
    const endSnap   = xcallyHoldBuffer.filter(e => e.ts <= hourEndMs).at(-1);

    let avgWait = null;
    if (startSnap && endSnap && endSnap !== startSnap) {
      const dAns  = endSnap.answered       - startSnap.answered;
      const dWait = endSnap.cumulativeWait - startSnap.cumulativeWait;
      avgWait = dAns > 0 ? Math.round(dWait / dAns) : null;
    }

    const label = new Date(hourStartMs).toLocaleTimeString('en-US', {
      timeZone: 'America/New_York', hour: 'numeric', hour12: true,
    });
    results.push({ label, avgWait });
  }
  return results; // [most recent completed hour, ..., 3 hours ago]
}

async function pollXcallyBuffer() {
  try {
    const base = process.env.XCALLY_URL;
    const user = process.env.XCALLY_USER;
    const pass = process.env.XCALLY_PASS;
    if (!base || !user || !pass) return;
    const auth = { username: user, password: pass };
    const queueRes = await axios.get(`${base}/api/realtime/queues`, { auth });
    const queue = (queueRes.data?.rows || []).find(q => q.name === XCALLY_QUEUE_NAME);
    if (queue) xcallyBufferPush(queue.answered, queue.sumHoldTime ?? null);
  } catch (_) {}
}

pollXcallyBuffer();
setInterval(pollXcallyBuffer, 60 * 1000);

app.get('/api/xcally/queue', requireAuth, async (req, res) => {
  try {
    const base = process.env.XCALLY_URL;
    const user = process.env.XCALLY_USER;
    const pass = process.env.XCALLY_PASS;
    if (!base || !user || !pass) return res.status(500).json({ error: 'Xcally not configured' });

    const auth = { username: user, password: pass };
    const [queueRes, channelsRes] = await Promise.all([
      axios.get(`${base}/api/realtime/queues`, { auth }),
      axios.get(`${base}/api/rpc/voice/queues/channels`, { auth }),
    ]);

    const queue = (queueRes.data?.rows || []).find(q => q.name === XCALLY_QUEUE_NAME);
    if (!queue) return res.status(404).json({ error: `Queue ${XCALLY_QUEUE_NAME} not found` });

    const activeCallers = (channelsRes.data?.rows || []).filter(
      r => r.queue === XCALLY_QUEUE_NAME && !r.queuecallerexit && !r.queuecallerabandon
    );
    const longestWait = activeCallers.length > 0
      ? Math.max(...activeCallers.map(r => r.holdtime || 0))
      : 0;

    xcallyBufferPush(queue.answered, queue.sumHoldTime ?? null);

    const avgHoldTime = queue.answered > 0 && queue.sumHoldTime != null
      ? Math.round(queue.sumHoldTime / queue.answered) : null;

    res.json({
      waiting:      queue.waiting,
      longestWait,
      answered:     queue.answered,
      abandoned:    queue.abandoned,
      avgHoldTime,
      hourlyStats:  xcallyHourlyStats(),
    });
  } catch (err) {
    console.error('Xcally queue error:', err.message);
    res.status(500).json({ error: 'Failed to fetch Xcally queue data' });
  }
});

// Mitel queue stats — inbound push from office PC poller (replaces JSONBin pull)
app.post('/api/mitel/queue-stats', (req, res) => {
  const secret = process.env.MITEL_POLLER_SECRET;
  if (!secret || req.headers['x-poller-secret'] !== secret) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  const data = req.body;
  if (!data || !Array.isArray(data.queues)) {
    return res.status(400).json({ error: 'Invalid payload' });
  }
  mitelQueueCache = data;
  mitelLastPush   = Date.now();
  const payload = `data: ${JSON.stringify(data)}\n\n`;
  for (const client of mitelSseClients) client.write(payload);
  res.json({ ok: true });
});

// Watchdog: if no push in 90s, notify SSE clients the poller is offline
setInterval(() => {
  if (mitelQueueCache && Date.now() - mitelLastPush > 90_000) {
    mitelQueueCache = null;
    const offline = `data: ${JSON.stringify({ offline: true })}\n\n`;
    for (const client of mitelSseClients) client.write(offline);
  }
}, 30_000);

// Mitel queue stats — returns from in-memory cache (updated by office PC push)
app.get('/api/mitel/queue-stats', (req, res) => {
  const token = req.query.t;
  if (token) {
    const sessions = loadTvSessions();
    if (!sessions.has(token)) return res.status(401).json({ error: 'Invalid or expired token' });
  } else if (!isAuthedOrKey(req)) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  if (!process.env.MITEL_POLLER_SECRET) return res.json({ unconfigured: true });
  if (mitelQueueCache) return res.json(mitelQueueCache);
  res.status(503).json({ error: 'Mitel stats not yet available' });
});

// Mitel queue stats — SSE stream (pushes update within ~5s of new poller data)
app.get('/api/mitel/queue-stats/stream', (req, res) => {
  const token = req.query.t;
  if (token) {
    const sessions = loadTvSessions();
    if (!sessions.has(token)) return res.status(401).end();
  } else if (!isAuthedOrKey(req)) {
    return res.status(401).end();
  }

  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders();

  res.write(`data: ${JSON.stringify(mitelQueueCache ?? { offline: true })}\n\n`);

  mitelSseClients.add(res);
  const heartbeat = setInterval(() => res.write(':heartbeat\n\n'), 25000);
  req.on('close', () => { clearInterval(heartbeat); mitelSseClients.delete(res); });
});

// ─── Mitel CloudLink REST API ─────────────────────────────────────────────────
// Token cache — shared across requests, auto-refreshed
let mitelClToken = null;     // { access_token, refresh_token, expiresAt }
let mitelClFetching = false; // mutex to prevent concurrent auth calls

async function getMitelClToken() {
  const username   = process.env.MITEL_CL_USERNAME;
  const password   = process.env.MITEL_CL_PASSWORD;
  const account_id = process.env.MITEL_CL_ACCOUNT_ID;
  if (!username || !password || !account_id) return null;

  // Still valid (60s buffer)
  if (mitelClToken && mitelClToken.expiresAt > Date.now() + 60_000) return mitelClToken.access_token;

  // Mutex — only one concurrent auth request
  if (mitelClFetching) {
    await new Promise(r => setTimeout(r, 800));
    return mitelClToken?.access_token || null;
  }
  mitelClFetching = true;

  try {
    // Try refresh first if we have a refresh token
    if (mitelClToken?.refresh_token) {
      try {
        const r = await axios.post('https://api.mitel.io/2017-09-01/token', {
          grant_type: 'refresh_token',
          refresh_token: mitelClToken.refresh_token,
        });
        mitelClToken = {
          access_token:  r.data.access_token,
          refresh_token: r.data.refresh_token || mitelClToken.refresh_token,
          expiresAt:     Date.now() + (r.data.expires_in || 3600) * 1000,
        };
        return mitelClToken.access_token;
      } catch { /* fall through to password grant */ }
    }

    const r = await axios.post('https://api.mitel.io/2017-09-01/token', {
      grant_type: 'password',
      username,
      password,
      account_id,
    });
    mitelClToken = {
      access_token:  r.data.access_token,
      refresh_token: r.data.refresh_token || null,
      expiresAt:     Date.now() + (r.data.expires_in || 3600) * 1000,
    };
    return mitelClToken.access_token;
  } catch (err) {
    console.error('Mitel CloudLink auth error:', err.response?.data || err.message);
    return null;
  } finally {
    mitelClFetching = false;
  }
}

// GET /api/mitel/cloudlink/calls — returns raw call data from all configured endpoints
app.get('/api/mitel/cloudlink/calls', requireAuth, async (req, res) => {
  const appId     = process.env.MITEL_CL_APP_ID;
  const endpoints = (process.env.MITEL_CL_ENDPOINTS || '').split(',').map(s => s.trim()).filter(Boolean);

  if (!process.env.MITEL_CL_USERNAME || !appId) return res.json({ unconfigured: true });
  if (endpoints.length === 0) return res.json({ unconfigured: true, reason: 'no endpoints configured' });

  const token = await getMitelClToken();
  if (!token) return res.status(502).json({ error: 'Mitel CloudLink auth failed' });

  const headers = { Authorization: `Bearer ${token}`, 'X-Mitel-App': appId };

  try {
    const results = await Promise.all(
      endpoints.map(async endpointId => {
        try {
          const r = await axios.get(
            `https://media.api.mitel.io/2017-09-01/endpoints/${endpointId}/calls`,
            { headers }
          );
          return { endpointId, calls: r.data };
        } catch (err) {
          return { endpointId, error: err.response?.data || err.message };
        }
      })
    );
    res.json({ results, fetchedAt: new Date().toISOString() });
  } catch (err) {
    console.error('Mitel CloudLink calls error:', err.message);
    res.status(502).json({ error: 'Failed to fetch CloudLink calls', details: err.message });
  }
});

// ─── Zendesk Auditor ─────────────────────────────────────────────────────────

const AUDITOR_CATEGORIES = [
  'Non-Payment',
  'Switched to AI Service', 'Went to Competitor', 'Price Too High',
  'Did Not Want to Pay Rate Increase / Overages',
  'Billing Issue',
  'Downsizing Practice', 'Hired Staff',
  'IVR / Auto Attendant',
  'Quality', 'Call Forwarding Issue',
  'Closed Practice', 'Retired',
  'Leaving Firm', 'Fired', 'Not Enough Call Volume',
  "Wanted Features/Services We Don't Offer",
  'Wanted Real Time Reporting / Portal',
  'Answering Service Included In Suite',
  'Moved to Shared Office Space',
  'Appointed Judge',
  "Doesn't See Value", 'Unknown / Unspecified',
  'No Cancellation Evidence Found',
];

const auditorUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });

function auditorDelay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

const NOTE_NOISE_VALUES = new Set([
  '', '(none)', 'none', '(blank)', 'blank', 'no note', 'no notes',
  'unknown', 'unknown or unspecified reason', 'unspecified',
  'no reason given', 'no reason stated', 'no other reason given',
  'no other reason given.', 'no reason given.', 'no response',
  'no response.',
]);

// Normalize spreadsheet column names to known fields. Notes columns are
// concatenated rather than overwritten — many real exports have notes
// split across multiple columns (raw note, Monday note, billing note,
// updated reason, etc.).
function normalizeAuditorRow(raw) {
  const normalized = {};
  const noteFragments = [];
  for (const [key, val] of Object.entries(raw)) {
    const k = String(key).toLowerCase().trim().replace(/[\s_\-()]+/g, '');
    if (['accountname','account','company','firmname','firm','name','client','clientname',
         'business','businessname','customer','customername','lawfirm','practicename'].includes(k))
      normalized.accountName = String(val || '').trim();
    else if (['emaildomain','domain'].includes(k))
      normalized.emailDomain = String(val || '').trim();
    else if (['customeremail','email','contactemail','primaryemail','billingemail','emailaddress'].includes(k))
      normalized.customerEmail = String(val || '').trim();
    else if (['orgname','organizationname','org','organization'].includes(k))
      normalized.orgName = String(val || '').trim();
    else if (['tenant','chargeovertenant','businesstype'].includes(k) && !normalized.chargeoverTenant) {
      const t = String(val || '').trim().toUpperCase();
      if (['AL', 'RS'].includes(t)) normalized.chargeoverTenant = t;
      else if (/^answering\s*legal$/i.test(String(val || '').trim())) normalized.chargeoverTenant = 'AL';
      else if (/^ring\s*savvy$/i.test(String(val || '').trim())) normalized.chargeoverTenant = 'RS';
    }
    else if (k.includes('note') || k.includes('reason') || k.includes('comment') || k.includes('description') || k.includes('details')) {
      const v = String(val || '').trim();
      if (v && !NOTE_NOISE_VALUES.has(v.toLowerCase())) noteFragments.push(v);
    }
  }
  if (noteFragments.length > 0) {
    normalized.notes = [...new Set(noteFragments)].join(' | ');
  }
  return normalized;
}

// Extract explicit ticket IDs from any cell value
// Catches: "ticket #331182", "#331182", "314123 is ticket number", bare 5-7 digit numbers
function parseTicketIdsFromRow(raw) {
  const ids = new Set();
  for (const val of Object.values(raw)) {
    const text = String(val || '');
    // Match any standalone 5-7 digit number (Zendesk ticket IDs)
    // Years are 4 digits, phone numbers are 10 — this range is safe
    const pattern = /\b(\d{5,7})\b/g;
    let m;
    while ((m = pattern.exec(text)) !== null) ids.add(parseInt(m[1]));
  }
  return [...ids];
}

// Retry-aware Zendesk fetch: 429/5xx/network errors get up to 3 backoff
// retries, respecting Retry-After when Zendesk sends it. Without this the
// batch script's silent-swallow catch handlers turn a rate-limit into a
// no_match, which killed 100% of RS lookups in the Jan-2025→today batch.
async function zdAuditorGet(url, params = {}, attempt = 0) {
  try {
    const resp = await axios.get(url, { headers: zdHeaders(), params, timeout: 10000 });
    return resp.data;
  } catch (e) {
    const status = e.response?.status;
    const netErr = ['ECONNRESET','ETIMEDOUT','ECONNABORTED','EAI_AGAIN'].includes(e.code);
    const retryable = status === 429 || (status >= 500 && status < 600) || netErr;
    if (retryable && attempt < 3) {
      const retryAfter = parseInt(e.response?.headers?.['retry-after'], 10);
      const delay = Number.isFinite(retryAfter) && retryAfter > 0
        ? Math.min(retryAfter * 1000, 15000)
        : 500 * Math.pow(2, attempt);  // 500ms, 1s, 2s
      await new Promise(r => setTimeout(r, delay));
      return zdAuditorGet(url, params, attempt + 1);
    }
    throw e;
  }
}

function normalizeMatchText(s) {
  return String(s || '')
    .toLowerCase()
    // Possessive 's -> s so "Oakey's LLC" collapses to "oakeys llc" and
    // matches the CSV's punctuation-stripped "OAKEYS LLC". Without this the
    // apostrophe becomes a space, leaving the standalone "s" which gets
    // dropped as too-short, and the base token ("oakey") diverges from the
    // plural spelling ("oakeys"). Handles regular ('s) and typographic (’s)
    // apostrophes.
    .replace(/[’']s\b/g, 's')
    .replace(/[&,.()"'’\/\\\-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// Common firm / business boilerplate that carries no discriminating signal.
// A search for "Law Office of Mark Winn" must not match "Law Office of Anthony
// Lana" 60% just because they share "law office of". Score only on the
// non-boilerplate tokens (the actual identifying words).
const NAME_STOPWORDS = new Set([
  'the', 'an', 'of', 'and',
  'law', 'laws', 'office', 'offices', 'firm', 'firms',
  'attorney', 'attorneys', 'esq', 'esquire', 'legal', 'group', 'groups',
  'llc', 'lc', 'pllc', 'pc', 'pa', 'llp', 'lp', 'inc', 'corp', 'company', 'co',
  'associates', 'associate', 'partners', 'partner', 'chartered', 'services',
  'practice', 'practices', 'counsel', 'counselors',
]);

// Score a candidate name/text against a target (accountName). Returns 0..1.
// 1.0 = exact normalized match, 0.95 = phrase substring, else fraction of
// *discriminating* target tokens present in candidate (stopwords stripped).
// Short tokens (< 2 chars) are ignored on both sides.
function nameMatchScore(target, candidate) {
  const t = normalizeMatchText(target);
  const c = normalizeMatchText(candidate);
  if (!t || !c) return 0;
  if (t === c) return 1.0;
  if (c.includes(t)) return 0.95;

  const tRaw = t.split(' ').filter(w => w.length >= 2);
  const cRaw = c.split(' ').filter(w => w.length >= 2);
  let tTokens = new Set(tRaw.filter(w => !NAME_STOPWORDS.has(w)));
  let cTokens = new Set(cRaw.filter(w => !NAME_STOPWORDS.has(w)));
  // If stripping leaves nothing on either side (extreme-boilerplate input),
  // fall back to raw tokens so we still return *some* signal.
  if (tTokens.size === 0) tTokens = new Set(tRaw);
  if (cTokens.size === 0) cTokens = new Set(cRaw);
  if (tTokens.size === 0 || cTokens.size === 0) return 0;

  let hits = 0;
  for (const w of tTokens) if (cTokens.has(w)) hits++;
  return hits / tTokens.size;
}

async function matchCustomer(row) {
  const base = zdBase();
  const userSet = new Map();
  const nameQuery = row.accountName || row.orgName || '';
  const domain = String(row.emailDomain || '').toLowerCase().trim();

  // Track which users came from which signal so we can weight confidence later
  const emailHits = new Set();
  const domainHits = new Set();

  const searches = [];

  // Signal 1 — exact email match
  if (row.customerEmail) {
    searches.push(
      zdAuditorGet(`${base}/users/search`, { query: `email:${row.customerEmail}` })
        .then(data => { for (const u of (data.users || [])) { userSet.set(u.id, u); emailHits.add(u.id); } })
        .catch(() => {})
    );
  }

  // Signal 2 — domain match (find users whose email ends in @domain)
  if (domain) {
    searches.push(
      zdAuditorGet(`${base}/users/search`, { query: `email:*@${domain}`, per_page: 25 })
        .then(data => {
          for (const u of (data.users || [])) {
            if (u.role !== 'agent' && u.role !== 'admin') { userSet.set(u.id, u); domainHits.add(u.id); }
          }
        })
        .catch(() => {})
    );
  }

  // Signal 3 — name search (broader, per_page bumped; short tokens now preserved)
  if (nameQuery) {
    // Split camelCase before other tokenization so "EZDivorce" becomes
    // "EZ Divorce" (matching how Zendesk indexes the name with a space).
    const camelSplit = nameQuery.replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2').replace(/([a-z0-9])([A-Z])/g, '$1 $2');
    const clean = camelSplit.replace(/[&,.()"'\/\\]/g, ' ').replace(/\s+/g, ' ').trim();
    // Bug fix: previously filtered w.length > 2 which dropped "EZ" from "EZ Divorce"
    // (leaving the search as just "Divorce" and matching any random Divorce customer).
    // Keep any token of length >= 2 so short-but-critical name components survive.
    const tokens = clean.split(' ').filter(w => w.length >= 2);
    const q = tokens.slice(0, 5).join(' ');
    if (q.length >= 2) {
      searches.push(
        zdAuditorGet(`${base}/users/search`, { query: q, per_page: 25 })
          .then(data => {
            for (const u of (data.users || [])) {
              if (u.role !== 'agent' && u.role !== 'admin') userSet.set(u.id, u);
            }
          })
          .catch(() => {})
      );
    }
  }

  // Signal 4 — direct organization search by name (highest-signal for firm/account names)
  const orgCandidates = new Map(); // orgId -> org
  if (nameQuery) {
    const cleanForOrg = nameQuery.replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2').replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/["]/g, '').trim();
    if (cleanForOrg.length >= 2) {
      searches.push(
        zdAuditorGet(`${base}/search`, { query: `type:organization ${cleanForOrg}`, per_page: 10 })
          .then(data => {
            for (const org of (data.results || [])) {
              if (org && org.id && (org.result_type === 'organization' || org.name)) {
                orgCandidates.set(org.id, org);
              }
            }
          })
          .catch(() => {})
      );
    }
  }

  await Promise.all(searches);

  const users = [...userSet.values()];

  // Fetch org details for every unique organization_id referenced by returned users
  const userOrgIds = [...new Set(users.filter(u => u.organization_id).map(u => u.organization_id))];
  const missingOrgIds = userOrgIds.filter(id => !orgCandidates.has(id));
  const fetched = await Promise.all(
    missingOrgIds.map(id => zdAuditorGet(`${base}/organizations/${id}`)
      .then(d => d.organization)
      .catch(() => null))
  );
  for (const org of fetched) { if (org && org.id) orgCandidates.set(org.id, org); }

  if (users.length === 0 && orgCandidates.size === 0) return null;

  // Build scored candidate list. Each candidate is either an org (preferred) or an orgless user.
  const candidates = [];

  for (const [orgId, org] of orgCandidates) {
    const usersInOrg = users.filter(u => u.organization_id === orgId);
    let score = 0;
    let source = 'orgName';

    // Strongest — exact email match landed in this org
    if (usersInOrg.some(u => emailHits.has(u.id))) { score = 1.0; source = 'email'; }

    // Domain match — user email or org.domain_names
    if (domain) {
      const userDomainMatch = usersInOrg.some(u =>
        domainHits.has(u.id) || String(u.email || '').toLowerCase().endsWith('@' + domain)
      );
      const orgDomainMatch = Array.isArray(org.domain_names) &&
        org.domain_names.some(d => String(d).toLowerCase() === domain);
      if (orgDomainMatch && score < 0.95) { score = 0.95; source = source === 'email' ? source : 'orgDomain'; }
      else if (userDomainMatch && score < 0.9)  { score = 0.9;  source = source === 'email' ? source : 'userDomain'; }
    }

    // Name overlap on the org's own name
    if (nameQuery) {
      const ns = nameMatchScore(nameQuery, org.name);
      if (ns > score) { score = ns; source = 'orgName'; }
    }

    candidates.push({
      user: usersInOrg[0] || null,
      users: usersInOrg,
      org,
      score,
      source,
    });
  }

  // Orgless users (rare, but keep them as fallback candidates)
  for (const u of users) {
    if (u.organization_id) continue;
    let score = 0;
    let source = 'userName';
    if (emailHits.has(u.id)) { score = 1.0; source = 'email'; }
    if (domain && (domainHits.has(u.id) || String(u.email || '').toLowerCase().endsWith('@' + domain))) {
      if (score < 0.9) { score = 0.9; source = source === 'email' ? source : 'userDomain'; }
    }
    if (nameQuery) {
      const ns = nameMatchScore(nameQuery, u.name);
      if (ns > score) { score = ns; source = 'userName'; }
    }
    candidates.push({ user: u, users: [u], org: null, score, source });
  }

  candidates.sort((a, b) => b.score - a.score);
  const best = candidates[0];
  if (!best) return null;

  // Minimum score gate. When only accountName was provided (no email, no domain),
  // demand a stronger name overlap so we don't hand Gemini tickets from a random
  // customer that happens to share one word with the query.
  const hadStrongSignal = emailHits.size > 0 || domainHits.size > 0;
  const MIN_SCORE = hadStrongSignal ? 0.3 : 0.6;
  if (best.score < MIN_SCORE) {
    console.log(`[auditor:match] rejected best candidate — score ${best.score.toFixed(2)} < ${MIN_SCORE} (source=${best.source})`);
    return null;
  }

  const zdOrgId = best.org?.id || best.user?.organization_id || null;
  const zdOrgName = best.org?.name || best.user?.name || nameQuery;
  const zdUserId = best.user?.id || null;
  let zdUserIds = best.users.filter(u => u).map(u => u.id).slice(0, 5);

  // Orgless-winner expansion: when the top candidate has no organization
  // (Zendesk sometimes stores whole firms as several orgless users, e.g. "The
  // Sawaya Law Firm (Brad)", "The Sawaya Law Firm (Audrey)", etc.), fetching
  // tickets from only ONE user misses the firm's actual ticket history. Pull
  // in every orgless user whose name still scores highly against the query.
  if (!best.org && best.user && nameQuery) {
    const peers = users
      .filter(u => !u.organization_id && u.id !== best.user.id)
      .map(u => ({ user: u, score: nameMatchScore(nameQuery, u.name) }))
      .filter(x => x.score >= 0.7)
      .sort((a, b) => b.score - a.score)
      .slice(0, 4)
      .map(x => x.user.id);
    zdUserIds = [zdUserId, ...peers].slice(0, 5);
  }

  const zdUserEmail = best.user?.email || null;
  const matchConfidence = best.score >= 0.9 ? 'High' : best.score >= 0.5 ? 'Medium' : 'Low';

  return {
    zdOrgId,
    zdOrgName,
    zdUserId,
    zdUserEmail,
    zdUserIds: zdUserIds.length ? zdUserIds : (zdUserId ? [zdUserId] : []),
    matchType: best.source,
    matchConfidence,
    matchScore: Math.round(best.score * 100) / 100,
  };
}

async function fetchTicketComments(ticketId) {
  const base = zdBase();
  try {
    const data = await zdAuditorGet(`${base}/tickets/${ticketId}/comments`);
    return (data.comments || []).map(c => ({ body: c.body, public: c.public }));
  } catch (e) {
    return [];
  }
}

async function fetchTicketById(ticketId) {
  const base = zdBase();
  try {
    const data = await zdAuditorGet(`${base}/tickets/${ticketId}`);
    const t = data.ticket;
    const comments = await fetchTicketComments(t.id);
    return { id: t.id, subject: t.subject, created_at: t.created_at, status: t.status, comments };
  } catch (e) {
    console.error(`[auditor] fetchTicketById(${ticketId}) failed: ${e.response?.status} ${e.response?.data?.error || e.message}`);
    return null;
  }
}

async function getRecentSolvedTickets(match, limit) {
  const base = zdBase();
  const ticketMap = new Map();
  const userIds = match.zdUserIds?.length ? match.zdUserIds.slice(0, 3) : (match.zdUserId ? [match.zdUserId] : []);

  const fetches = [];
  if (match.zdOrgId) {
    fetches.push(
      zdAuditorGet(`${base}/organizations/${match.zdOrgId}/tickets`, {
        sort_by: 'created_at', sort_order: 'desc', per_page: limit,
      }).then(data => { for (const t of (data.tickets || [])) ticketMap.set(t.id, t); }).catch(() => {})
    );
  }
  for (const userId of userIds) {
    fetches.push(
      zdAuditorGet(`${base}/users/${userId}/tickets/requested`, {
        sort_by: 'created_at', sort_order: 'desc', per_page: limit,
      }).then(data => {
        for (const t of (data.tickets || [])) { if (!ticketMap.has(t.id)) ticketMap.set(t.id, t); }
      }).catch(() => {})
    );
  }
  await Promise.all(fetches);

  const sorted = [...ticketMap.values()].sort((a, b) => new Date(b.created_at) - new Date(a.created_at)).slice(0, limit);
  return Promise.all(sorted.map(async t => {
    const comments = await fetchTicketComments(t.id);
    return { id: t.id, subject: t.subject, created_at: t.created_at, comments, satisfactionRating: t.satisfaction_rating || null };
  }));
}

async function getCancellationKeywordTickets(match) {
  const base = zdBase();
  const keywords = '(cancel OR cancellation OR terminate OR "close account" OR competitor OR refund OR "cancel service")';
  const ticketMap = new Map();
  const userIds = match.zdUserIds?.length ? match.zdUserIds.slice(0, 3) : (match.zdUserId ? [match.zdUserId] : []);

  const searches = [];
  if (match.zdOrgId) {
    searches.push(
      zdAuditorGet(`${base}/search`, {
        query: `${keywords} organization_id:${match.zdOrgId} type:ticket`,
        sort_by: 'created_at', sort_order: 'desc', per_page: 5,
      }).then(data => { for (const t of (data.results || [])) ticketMap.set(t.id, t); }).catch(() => {})
    );
  }

  for (const userId of userIds) {
    searches.push(
      zdAuditorGet(`${base}/search`, {
        query: `${keywords} requester_id:${userId} type:ticket`,
        sort_by: 'created_at', sort_order: 'desc', per_page: 5,
      }).then(data => {
        for (const t of (data.results || [])) { if (!ticketMap.has(t.id)) ticketMap.set(t.id, t); }
      }).catch(() => {})
    );
  }
  await Promise.all(searches);

  const tickets = [...ticketMap.values()].sort((a, b) => new Date(b.created_at) - new Date(a.created_at)).slice(0, 8);
  return Promise.all(tickets.map(async t => {
    const comments = await fetchTicketComments(t.id);
    return { id: t.id, subject: t.subject, created_at: t.created_at, comments };
  }));
}

// ─── ChargeOver enrichment (dual-tenant AL + RS) ─────────────────────────────
// Ops records cancellation categories in the subscription's custom_3 field
// (custom_6 = quality subcategory, custom_4 = secondary). About 80% of recent
// cancellations have custom_3 populated with a category that already aligns
// with AUDITOR_CATEGORIES (with minor casing/punctuation drift, normalized
// below). The remaining ~20% are blank/Unknown — those are where the AI's
// Zendesk analysis is the primary reason.

const CHARGEOVER_TENANTS = {
  AL: {
    url: process.env.CHARGEOVER_AL_URL || '',
    auth: (process.env.CHARGEOVER_AL_PUBLIC_KEY && process.env.CHARGEOVER_AL_PRIVATE_KEY)
      ? Buffer.from(`${process.env.CHARGEOVER_AL_PUBLIC_KEY}:${process.env.CHARGEOVER_AL_PRIVATE_KEY}`).toString('base64')
      : '',
  },
  RS: {
    url: process.env.CHARGEOVER_RS_URL || '',
    auth: (process.env.CHARGEOVER_RS_PUBLIC_KEY && process.env.CHARGEOVER_RS_PRIVATE_KEY)
      ? Buffer.from(`${process.env.CHARGEOVER_RS_PUBLIC_KEY}:${process.env.CHARGEOVER_RS_PRIVATE_KEY}`).toString('base64')
      : '',
  },
};

async function chargeoverGet(tenant, endpoint, params = {}, attempt = 0) {
  const cfg = CHARGEOVER_TENANTS[tenant];
  if (!cfg?.url || !cfg?.auth) throw new Error(`ChargeOver tenant "${tenant}" not configured`);
  try {
    const resp = await axios.get(`${cfg.url}${endpoint}`, {
      params,
      headers: { Authorization: `Basic ${cfg.auth}` },
      timeout: 10000,
    });
    return resp.data?.response ?? null;
  } catch (e) {
    const status = e.response?.status;
    const netErr = ['ECONNRESET','ETIMEDOUT','ECONNABORTED','EAI_AGAIN'].includes(e.code);
    const retryable = status === 429 || (status >= 500 && status < 600) || netErr;
    if (retryable && attempt < 4) {
      const retryAfter = parseInt(e.response?.headers?.['retry-after'], 10);
      const delay = Number.isFinite(retryAfter) && retryAfter > 0
        ? Math.min(retryAfter * 1000, 30000)
        : 750 * Math.pow(2, attempt); // 750ms, 1.5s, 3s, 6s
      await new Promise(r => setTimeout(r, delay));
      return chargeoverGet(tenant, endpoint, params, attempt + 1);
    }
    throw e;
  }
}

// POST counterpart to chargeoverGet. Same auth, deliberately different retry
// policy: the action endpoints this calls SEND EMAIL, and a timeout or 5xx may
// mean the mail already left. Retrying those could email a customer twice, so
// only an explicit 429 (rate limit, which means ChargeOver rejected the request
// outright) is retried — everything else is surfaced to the caller.
async function chargeoverPost(tenant, endpoint, body = {}, attempt = 0) {
  const cfg = CHARGEOVER_TENANTS[tenant];
  if (!cfg?.url || !cfg?.auth) throw new Error(`ChargeOver tenant "${tenant}" not configured`);
  try {
    const resp = await axios.post(`${cfg.url}${endpoint}`, body, {
      headers: { Authorization: `Basic ${cfg.auth}`, 'Content-Type': 'application/json' },
      timeout: 20000,
    });
    return resp.data?.response ?? resp.data ?? null;
  } catch (e) {
    if (e.response?.status === 429 && attempt < 2) {
      const retryAfter = parseInt(e.response?.headers?.['retry-after'], 10);
      const delay = Number.isFinite(retryAfter) && retryAfter > 0
        ? Math.min(retryAfter * 1000, 15000)
        : 1000 * (attempt + 1);
      await new Promise(r => setTimeout(r, delay));
      return chargeoverPost(tenant, endpoint, body, attempt + 1);
    }
    throw e;
  }
}

// ChargeOver custom_3 values → AUDITOR_CATEGORIES (case-insensitive keys).
// null value means "treat as unset" (Unknown / blank) — AI should fill in.
const CHARGEOVER_CATEGORY_MAP = {
  'price is too high': 'Price Too High',
  'quality': 'Quality',
  'hired staff': 'Hired Staff',
  'went to competitor': 'Went to Competitor',
  'not enough call volume': 'Not Enough Call Volume',
  'closed practice/retired': 'Closed Practice',
  'closed practice': 'Closed Practice',
  'retired': 'Retired',
  'non-payment': 'Non-Payment',
  'non payment': 'Non-Payment',
  "doesnt see value in service": "Doesn't See Value",
  "doesn't see value in service": "Doesn't See Value",
  'call forwarding issue': 'Call Forwarding Issue',
  'downsizing practice': 'Downsizing Practice',
  'fired': 'Fired',
  'leaving firm': 'Leaving Firm',
  'wanted real time reporting/portal': 'Wanted Real Time Reporting / Portal',
  "wanted features or services we dont offer": "Wanted Features/Services We Don't Offer",
  "wanted features or services we don't offer": "Wanted Features/Services We Don't Offer",
  'did not want to pay rate increase/overages': 'Did Not Want to Pay Rate Increase / Overages',
  'answering service included in "suite/co-work space"': 'Answering Service Included In Suite',
  'answering service included in suite/co-work space': 'Answering Service Included In Suite',
  'went to ai': 'Switched to AI Service',
  'appointed judge': 'Appointed Judge',
  'unknown': null,
  '': null,
};

const CHARGEOVER_QUALITY_SUBCAT_MAP = {
  'inconsistent call handling': 'Receptionist Conduct',
  'incorrect message details': 'Message / Intake Errors',
  'low professionalism or poor tone from agents': 'Receptionist Conduct',
  'ring/hold times': 'Missed Calls',
  'limited product or business knowledge by agents': 'Receptionist Conduct',
  'missed or dropped calls': 'Missed Calls',
  'insufficient help from support teams': 'General Quality',
  'unknown': 'General Quality',
};

function normalizeChargeoverCategory(raw) {
  if (raw == null) return null;
  const k = String(raw).toLowerCase().trim();
  if (!k) return null;
  return CHARGEOVER_CATEGORY_MAP[k] ?? null;
}

function normalizeChargeoverQualitySubcat(raw) {
  if (raw == null) return null;
  const k = String(raw).toLowerCase().trim();
  return CHARGEOVER_QUALITY_SUBCAT_MAP[k] ?? null;
}

// Look up a single tenant. Try in signal-quality order:
//   1. exact email (highest signal)
//   2. email-ends-with-domain (any user at that firm's domain)
//   3. company-name CONTAINS (Zendesk-user-name-like suffixes stripped)
// Returns the customer + their most recent subscription (canceled preferred).
async function lookupChargeoverCustomer(tenant, { email, domain, company }) {
  let customers = [];
  if (email) {
    try {
      customers = await chargeoverGet(tenant, '/customer', {
        where: `superuser_email:EQUALS:${email}`,
        limit: 5,
      }) || [];
    } catch (e) { /* ignore, fall through */ }
  }
  if (customers.length === 0 && domain) {
    // Any user whose email ends in @domain — catches cases where the ops
    // person typed the firm's domain but not a specific contact email.
    try {
      customers = await chargeoverGet(tenant, '/customer', {
        where: `superuser_email:CONTAINS:@${domain}`,
        limit: 5,
      }) || [];
    } catch (e) { /* ignore */ }
  }
  if (customers.length === 0 && company) {
    // Normalize the company for CO's search:
    //  - split camelCase (EZDivorce -> EZ Divorce)
    //  - strip parenthetical suffixes ("(Brad)", "(2)") that Zendesk adds
    //  - collapse whitespace
    const cleanCompany = String(company)
      .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2').replace(/([a-z0-9])([A-Z])/g, '$1 $2')
      .replace(/\s*\([^)]*\)\s*/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (cleanCompany) {
      // ChargeOver's CONTAINS is a substring match, not token-based. Ops can
      // type "milian air" and expect to find "Milian Quality Air" — but the
      // literal substring "milian air" doesn't appear in that name. So: pick
      // the longest non-stopword token from the query, use that to fetch
      // candidates from CO, then score client-side against the full query to
      // pick the best match.
      const rawTokens = cleanCompany.split(' ').filter(t => t.length >= 2);
      const contentTokens = rawTokens.filter(t => !NAME_STOPWORDS.has(t.toLowerCase()));
      const anchorTokens = contentTokens.length > 0 ? contentTokens : rawTokens;
      // Longest token = most distinctive (rare) — best filter for CO
      const anchor = [...anchorTokens].sort((a, b) => b.length - a.length)[0] || cleanCompany;
      try {
        const raw = await chargeoverGet(tenant, '/customer', {
          where: `company:CONTAINS:${anchor}`,
          limit: 25,
        }) || [];
        if (rawTokens.length <= 1) {
          customers = raw.slice(0, 5);
        } else {
          customers = raw
            .map(c => ({ c, s: nameMatchScore(cleanCompany, c.company || '') }))
            .filter(x => x.s >= 0.5)
            .sort((a, b) => b.s - a.s)
            .slice(0, 5)
            .map(x => x.c);
        }
      } catch (e) { /* ignore */ }
    }
  }
  if (customers.length === 0) return null;
  const cust = customers[0];

  let subs = [];
  try {
    subs = await chargeoverGet(tenant, '/package', {
      where: `customer_id:EQUALS:${cust.customer_id}`,
      order: 'cancel_datetime:desc',
      limit: 5,
    }) || [];
  } catch (e) { /* leave subs empty */ }

  const canceledSub = subs.find(s => s.package_status_str === 'canceled-manual');
  const activeSub   = subs.find(s => s.package_status_str === 'active-current' || s.package_status_str === 'active-overdue');
  const sub = canceledSub || activeSub || subs[0] || null;

  return {
    tenant,
    customerId: cust.customer_id,
    company: cust.company || null,
    email: cust.superuser_email || cust.email || null,
    status: cust.customer_status_str || null,
    admin: cust.admin_name || null,
    mrr: cust.mrr ?? null,
    arr: cust.arr ?? null,
    balance: cust.balance ?? null,
    canceledAt: sub?.cancel_datetime?.slice(0, 10) || null,
    category: normalizeChargeoverCategory(sub?.custom_3),
    categoryRaw: sub?.custom_3 || null,
    secondaryCategory: normalizeChargeoverCategory(sub?.custom_4),
    qualitySubcategory: normalizeChargeoverQualitySubcat(sub?.custom_6),
    planTier: sub?.custom_2 || null,
    overageRate: sub?.custom_1 || null,
    daysOverdue: sub?.days_overdue ?? 0,
    amountOverdue: sub?.amount_overdue ?? 0,
    subStatus: sub?.package_status_str || null,
    url: cust.url_self || null,
  };
}

// Query one or both tenants. When 'both', prefer canceled over active, else
// prefer first tenant that returned a hit.
async function enrichWithChargeover({ email, domain, company, tenant }) {
  if (!CHARGEOVER_TENANTS.AL.url && !CHARGEOVER_TENANTS.RS.url) return null;
  const tenants = tenant && ['AL', 'RS'].includes(tenant) ? [tenant] : ['AL', 'RS'];
  const results = [];
  for (const t of tenants) {
    if (!CHARGEOVER_TENANTS[t]?.auth) continue;
    try {
      const r = await lookupChargeoverCustomer(t, { email, domain, company });
      if (r) results.push(r);
    } catch (e) {
      console.warn(`[chargeover:${t}] lookup failed: ${e.message}`);
    }
  }
  if (results.length === 0) return null;
  results.sort((a, b) => {
    // Prefer canceled subs, then active, then anything
    const rank = r => r.subStatus === 'canceled-manual' ? 0 : r.subStatus?.startsWith('active') ? 1 : 2;
    return rank(a) - rank(b);
  });
  return results[0];
}

// Direct lookup by ChargeOver customer_id. Returns the same shape as
// lookupChargeoverCustomer(). If tenant is null/unknown, tries AL then RS
// and returns whichever hit first.
async function lookupChargeoverById(tenant, customerId) {
  const id = String(customerId || '').trim();
  if (!id) return null;
  const tenants = tenant && ['AL', 'RS'].includes(tenant) ? [tenant] : ['AL', 'RS'];
  for (const t of tenants) {
    if (!CHARGEOVER_TENANTS[t]?.auth) continue;
    try {
      const customers = await chargeoverGet(t, '/customer', {
        where: `customer_id:EQUALS:${id}`,
        limit: 1,
      }) || [];
      if (customers.length === 0) continue;
      const cust = customers[0];
      let subs = [];
      try {
        subs = await chargeoverGet(t, '/package', {
          where: `customer_id:EQUALS:${cust.customer_id}`,
          order: 'cancel_datetime:desc',
          limit: 5,
        }) || [];
      } catch (e) { /* leave subs empty */ }
      const canceledSub = subs.find(s => s.package_status_str === 'canceled-manual');
      const activeSub   = subs.find(s => s.package_status_str === 'active-current' || s.package_status_str === 'active-overdue');
      const sub = activeSub || canceledSub || subs[0] || null;
      return {
        tenant: t,
        customerId: cust.customer_id,
        company: cust.company || null,
        email: cust.superuser_email || cust.email || null,
        status: cust.customer_status_str || null,
        admin: cust.admin_name || null,
        mrr: cust.mrr ?? null,
        arr: cust.arr ?? null,
        balance: cust.balance ?? null,
        canceledAt: sub?.cancel_datetime?.slice(0, 10) || null,
        planTier: sub?.custom_2 || null,
        overageRate: sub?.custom_1 || null,
        daysOverdue: sub?.days_overdue ?? 0,
        amountOverdue: sub?.amount_overdue ?? 0,
        subStatus: sub?.package_status_str || null,
        url: cust.url_self || null,
      };
    } catch (e) {
      console.warn(`[chargeover:${t}] id-lookup ${id} failed: ${e.message}`);
    }
  }
  return null;
}

function computeAuditAgreement(chargeoverCategory, aiCategory) {
  if (chargeoverCategory && aiCategory) {
    return chargeoverCategory === aiCategory ? 'agree' : 'disagree';
  }
  if (chargeoverCategory && !aiCategory) return 'chargeover-only';
  if (aiCategory && !chargeoverCategory) return 'ai-only';
  return 'none';
}

// ─── Known competitor / AI service name lookup ────────────────────────────────
const AI_SERVICE_NAMES = [
  { name: 'Smith.ai',      pattern: /smith\.ai/i },
  { name: 'Lex',           pattern: /\blex\b/i },
  { name: 'Goodcall',      pattern: /goodcall/i },
  { name: 'Answering.AI',  pattern: /answering\.ai/i },
  { name: 'Dialpad AI',    pattern: /dialpad/i },
  { name: 'Convoso',       pattern: /convoso/i },
  { name: 'Rosie',         pattern: /\brosie\b/i },
  { name: 'Numa',          pattern: /\bnuma\b/i },
];

const HUMAN_COMPETITOR_NAMES = [
  { name: 'Ruby',                  pattern: /\bruby\b/i },
  { name: 'PATLive',               pattern: /patlive/i },
  { name: 'AnswerConnect',         pattern: /answer\s*connect/i },
  { name: 'Gabbyville',            pattern: /gabbyville/i },
  { name: 'MAP Communications',    pattern: /map\s*communications/i },
  { name: 'Davinci',               pattern: /\bdavinci\b/i },
  { name: 'Moneypenny',            pattern: /moneypenny/i },
  { name: 'Abby Connect',          pattern: /abby\s*connect/i },
  { name: 'Alert Communications',  pattern: /alert\s*communications/i },
  { name: 'VoiceNation',           pattern: /voicenation/i },
  { name: 'Answering365',          pattern: /answering\s*365/i },
  { name: 'Nexa',                  pattern: /\bnexa\b/i },
];

// Cancellation signals — at least one must match for keyword analysis to classify churn
const CANCELLATION_SIGNALS = [
  /cancel(l?ing|l?ed|lation)/i,
  /terminat(e|ing|ed|ion)/i,
  /discontinu(e|ing|ed)/i,
  /closing (the\s+)?(account|service|subscription)/i,
  /shut(ting)?\s+down/i,
  /no longer (need|want|use|require)/i,
  /going (with|to) (another|a\s+(different|new|other))/i,
  /switch(ing|ed)\s+(to|away)/i,
  /moving (to|away|on)/i,
  /leaving (the\s+)?(service|firm|company|practice)/i,
  /want(ed|ing)?\s+to\s+cancel/i,
  /request(ing|ed)?\s+(to\s+)?cancel/i,
  /please\s+(cancel|close|terminate)\s+(my|our|the)\s+account/i,
  /clos(e|ing|ed)\s+(my|our|the)?\s+account/i,
  /end(ing)?\s+(my|our|the)?\s+(service|subscription|account)/i,
  /notice\s+(of\s+)?cancel/i,
  /30[\s-]day\s+(cancel|notice)/i,
  /winding\s+down/i,
  /retir(e|ing|ed)/i,
  /out\s+of\s+business/i,
  /dissolv(e|ing|ed)/i,
  /no\s+longer\s+practicing/i,
  /hired\s+(a\s+)?(receptionist|staff|assistant|employee|secretary)/i,
  /in(-|\s*)house\s+(receptionist|staff|answering)/i,
  /\bfired\b/i, /\blaid\s+off\b/i,
  /non[-\s]?payment/i, /lack\s+of\s+communication/i, /\bnsf\b/i,
  /failed\s+payment/i, /(account|service)\s+closed\s+due\s+to/i,
  /past\s+due/i, /unpaid\s+(invoice|balance)/i, /collections?/i,
  /shared\s+office/i, /co[-\s]?work(ing)?\s+space/i, /wework/i, /regus/i,
];

// ─── Keyword-based cancellation analysis (no external AI needed) ─────────────
const CATEGORY_RULES = [
  { category: 'Non-Payment', patterns: [
    [/non[-\s]?payment/i, 6], [/lack\s+of\s+communication/i, 6],
    [/(account|service)\s+closed\s+due\s+to/i, 6],
    [/closed\s+(account|service)\s+(due\s+to|for)\s+(non[-\s]?payment|lack\s+of)/i, 6],
    [/failed\s+payment/i, 5], [/\bnsf\b/i, 5],
    [/past\s+due/i, 4], [/unpaid\s+(invoice|balance)/i, 5],
    [/(sent|went)\s+to\s+collections?/i, 5],
    [/(card|payment)\s+(declined|failed)/i, 4],
    [/never\s+(paid|responded)/i, 4], [/no\s+response\s+to\s+(billing|invoice)/i, 5],
    [/auto[-\s]?cancel(led|ed)?/i, 4], [/involuntarily\s+(cancel|terminat)/i, 6],
    [/we\s+(cancel(l?ed)?|terminated|closed)\s+(the|their)\s+(account|service)/i, 5],
  ]},
  { category: 'Switched to AI Service', patterns: [
    [/smith\.ai/i, 5], [/\blex\b/i, 4], [/goodcall/i, 5],
    [/answering\.ai/i, 5], [/dialpad/i, 4],
    [/convoso/i, 5], [/\brosie\b/i, 5], [/\bnuma\b/i, 5],
    [/\bai\s+(answering|receptionist|service|intake|solution|platform|tool|product|system|bot|chatbot)/i, 5],
    [/(answering|receptionist|intake)\s+ai/i, 4],
    [/went\s+to\s+ai\b/i, 5], [/switched?\s+to\s+(an?\s+)?ai\b/i, 5],
    [/using\s+(an?\s+)?ai\b/i, 4], [/moved?\s+to\s+(an?\s+)?ai\b/i, 5],
    [/trying\s+(an?\s+)?ai\s+(answering|service|receptionist|platform|tool)/i, 4],
    [/artificial intelligence/i, 3], [/ai\s+platform/i, 5],
  ]},
  { category: 'Went to Competitor', patterns: [
    [/competi(tor|tors|ng)/i, 4], [/switch(ing|ed)\s+to\s+(another|a\s+(different|new|other))\s+(answering|service)/i, 4],
    [/going with (another|different|other|a\s+new)\s+(answering\s+)?(service|company|provider)/i, 3],
    [/ruby\b/i, 4], [/patlive/i, 5], [/answer\s*connect/i, 5],
    [/gabbyville/i, 5], [/map\s*communications/i, 5], [/davinci\b/i, 4],
    [/moneypenny/i, 5], [/abby\s*connect/i, 5], [/voicenation/i, 5],
    [/answering\s*365/i, 5], [/\bnexa\b/i, 5],
    [/different answering service/i, 3], [/another answering service/i, 3],
    [/different (service|provider|company) (for|to handle)\s+(our|my|the)?\s*(calls?|answering)/i, 3],
    [/found (a\s+)?cheaper/i, 3],
  ]},
  { category: 'Price Too High', patterns: [
    [/too expensive/i, 4], [/can'?t afford/i, 4], [/overpriced/i, 4],
    [/over\s*budget/i, 3], [/cheaper (option|alternative|service|provider)/i, 4],
    [/price(s)? (too |are )?(high|much)/i, 4],
    [/cost(ing|s)? too much/i, 4], [/cut(ting)?\s+(back\s+)?cost/i, 3],
    [/reduc(e|ing)\s+(our\s+)?cost/i, 3], [/save money/i, 2], [/billing concern/i, 2],
    [/what (i'?m|we'?re) pay(ing)?/i, 3], [/for what (i|we) pay/i, 3],
    [/could (hire|get|find|pay) .{0,40}(\$\d|\d+\s*dollar|\bless\b)/i, 4],
    [/\$\d+\s*(\/|per|a)\s*(hour|hr|month|mo)/i, 3],
    [/not worth (the price|what (i|we) pay)/i, 4],
  ]},
  { category: 'Did Not Want to Pay Rate Increase / Overages', patterns: [
    [/rate\s+increase/i, 5], [/price\s+increase/i, 5],
    [/(don'?t|wont|won'?t|refus(e|ed|ing))\s+to\s+pay\s+(the\s+)?(rate|price)\s+increase/i, 6],
    [/overage(s|\s+fee)?/i, 5], [/over\s+(my|our|the)\s+minutes?/i, 4],
    [/(went|going)\s+over\s+(my|our|the)?\s*minutes?/i, 5],
    [/exceeded?\s+(my|our|the)?\s*(plan|minutes?|allotment)/i, 4],
    [/(charged|billed)\s+(for\s+)?overages?/i, 5],
    [/(reached|hit)\s+(my|our|the)?\s*(allotted|allowed)?\s*minutes?/i, 4],
    [/new\s+(pricing|rate)/i, 3],
  ]},
  { category: 'Downsizing Practice', patterns: [
    [/downsiz(ing|e|ed)/i, 4], [/scaling (back|down)/i, 4],
    [/reducing (staff|size|team|office)/i, 3], [/smaller (practice|firm|office)/i, 3],
    [/cutting back/i, 3], [/shrink(ing)?\s+(the\s+)?(practice|firm)/i, 3],
    [/slow(er|ing)\s+(business|down)/i, 2], [/less (call|client|business) volume/i, 2],
  ]},
  { category: 'Hired Staff', patterns: [
    [/hired (a\s+)?(receptionist|staff|assistant|employee|secretary)/i, 4],
    [/hire(d|ing)\s+(someone|a\s+person|in-?house)/i, 3],
    [/new (receptionist|staff|assistant|employee|hire)/i, 3],
    [/in(-|\s*)house (receptionist|staff|coverage|answering)/i, 4],
    [/front\s*desk (person|staff|coverage)/i, 3],
    [/have (someone|staff) (now|to answer)/i, 3],
  ]},
  { category: 'Billing Issue', patterns: [
    [/(hidden|undisclosed|surprise|unexpected|added|extra)\s+(fee|fees|charge|charges|cost|costs)/i, 6],
    [/(not|never)\s+(told|informed|disclosed|advised|notified)\s+(about|of|that|us|me)?/i, 4],
    [/(disconnect|termination|cancellation|early\s+termination)\s+fee/i, 5],
    [/carrier\s+recovery\s+fund/i, 5],
    [/(assured|promised|told|quoted)\s+.{0,40}\$\d/i, 5],
    [/(shocked|surprised)\s+(to\s+see|by)\s+(the\s+)?(charge|bill|cost|fee)/i, 6],
    [/didn'?t\s+(know|realize)\s+.{0,30}(charge|fee|cost|bill)/i, 5],
    [/unauthorized\s+(charge|charges|billing|payment)/i, 6],
    [/(credit\s+card|cc)\s+dispute/i, 6], [/chargeback/i, 6],
    [/(dispute|disputing)\s+(the|these|those|our|my)?\s*(charge|charges|bill|billing|invoice|amount)/i, 6],
    [/filing\s+(a\s+)?dispute/i, 5],
    [/lack\s+of\s+transparency\s+(regarding|about|with|on)\s+(the\s+)?(billing|charges|minutes\s+billed|call\s+volume)/i, 5],
    [/(unclear|unpredictable|opaque)\s+(billing|invoicing|charges)/i, 5],
    [/(improper|incorrect|wrong|erroneous)\s+billing/i, 6],
    [/billing (error|dispute|issue|problem|discrepanc(y|ies)|mistake|concern)/i, 6],
    [/billed (incorrectly|wrong|twice)/i, 6],
    [/(wrongly|improperly|incorrectly)\s+(charged|billed)/i, 6],
    [/double[-\s]?charged/i, 6], [/duplicate\s+charge/i, 5],
    [/(disputed|dispute)\s+(the\s+)?(charge|bill|invoice)/i, 5],
    [/charged (the )?wrong (plan|amount|rate|price)/i, 6],
    [/charged (despite|after)\s+(downgrade|cancel|cancellation|cancel(l?)ed)/i, 6],
    [/still (billed|charged)\s+(after|despite)/i, 6],
    [/(billed|charged)\s+after\s+(i|we)\s+cancel(l?)ed/i, 6],
    [/wrong (amount|charge)\s+on\s+(my|our|the)\s+(bill|invoice)/i, 5],
    [/invoice\s+(is|was)\s+(wrong|incorrect|not right)/i, 5],
    [/refund (request|required|owed|for\s+(a|the|an)\s+(improper|wrong|incorrect|erroneous))/i, 5],
    [/owe(d|s)?\s+(me|us)\s+a\s+refund/i, 5],
    [/should not have (been\s+)?charged/i, 5],
  ]},
  { category: 'Quality', patterns: [
    [/miss(ing|ed) calls?/i, 5], [/calls? (went|going) to voicemail/i, 5],
    [/calls? (not\s+)?(being\s+)?answered/i, 5], [/calls? (being\s+)?dropped/i, 4],
    [/no one (answered|picked up)/i, 4], [/unanswered calls?/i, 4],
    [/calls? roll(ing|ed)? (over|to) voicemail/i, 4],
    [/wrong (message|information|number|name|callback)/i, 5],
    [/incorrect (message|information|details?)/i, 5],
    [/bad (intake|message|information)/i, 4],
    [/message(s)? (wrong|incorrect|inaccurate|missing)/i, 4],
    [/intake (error|issue|problem)/i, 4],
    [/information (not\s+)?(captured|recorded|taken) (correctly|properly|right)/i, 4],
    [/unprofessional/i, 5], [/\brude\b/i, 5], [/disrespectful/i, 5],
    [/(bad|poor|terrible|awful) (receptionist|operator|agent|staff)/i, 5],
    [/(hard|difficult) to (understand|hear)/i, 4], [/accent (issue|problem|concern)/i, 4],
    [/quality (issue|problem|concern)/i, 4],
    [/(bad|poor|terrible) (service|quality|experience)/i, 4],
    [/not (satisfied|happy) with (the\s+)?service/i, 3],
    [/dissatisf(ied|action)/i, 4],
  ]},
  { category: 'Call Forwarding Issue', patterns: [
    [/patch(ing|ed)? (calls?|through)/i, 5], [/can'?t (patch|reach|transfer) calls?/i, 5],
    [/(busy|silent) (signal|line)/i, 4], [/ring(ing)? (busy|silent|no answer)/i, 4],
    [/calls? (not\s+)?going through/i, 4], [/calls? (not\s+)?connecting/i, 4],
    [/call (transfer|forwarding|routing) (issue|problem|fail)/i, 6],
    [/(call\s+)?forwarding\s+(is|was|isn'?t|wasn'?t|not|stopped)?\s*(working|functioning)/i, 6],
    [/(call\s+)?forwarding\s+(broken|down|failed|stopped)/i, 6],
    [/\bcf\s+(not\s+)?(working|broken|down|failed)/i, 6],
    [/forward(ing)?\s+(issue|problem|not working|fail)/i, 5],
    [/calls? (not\s+)?(being\s+)?forward(ed)?/i, 5],
    [/calls? (were\s+)?(not\s+)?(reaching|getting to)\s+(you|us|answering)/i, 5],
    [/(lines?|phones?) (ringing|are) busy/i, 4],
  ]},
  { category: 'Closed Practice', patterns: [
    [/clos(ing|ed|e) (the\s+)?(practice|firm|office|business)/i, 4],
    [/shut(ting)?\s+(down|the\s+practice)/i, 4],
    [/no longer practicing/i, 4], [/dissolv(ing|ed)\s+(the\s+)?(firm|practice)/i, 4],
    [/going out of business/i, 4], [/winding down/i, 3],
  ]},
  { category: 'Retired', patterns: [
    [/retir(ing|ed|ement|e)/i, 5],
    [/(i'?m|i\s+am|going\s+to)\s+retir/i, 6],
    [/end\s+of\s+(my\s+)?career/i, 4],
    [/stepping\s+down/i, 3],
  ]},
  { category: 'Leaving Firm', patterns: [
    [/leaving (the\s+)?(firm|company|practice)/i, 4], [/left (the\s+)?(firm|company)/i, 4],
    [/no longer (at|with) (the\s+)?(firm|company)/i, 4],
    [/moving on/i, 3], [/parting ways/i, 3], [/transition(ing)? (out|away)/i, 3],
  ]},
  { category: 'Fired', patterns: [
    [/\bfired\b/i, 4], [/\bterminat(ed|ion)\b/i, 3], [/\blet go\b/i, 3],
    [/\blaid off\b/i, 3], [/\bdismiss(ed|al)\b/i, 3],
  ]},
  { category: 'Not Enough Call Volume', patterns: [
    [/not enough (calls?|volume)/i, 4], [/low (call\s+)?volume/i, 4],
    [/too few calls/i, 4], [/(barely|rarely) (get|receive|have) calls/i, 3],
    [/don'?t (receive|get) enough calls/i, 3],
    [/calls? (have\s+)?(slowed|decreased|dropped)/i, 3],
    [/tax season (is\s+)?(over|ended|done|finished)/i, 5],
    [/(slow|quiet|off)\s*(season|period|time)/i, 4],
    [/seasonal(ly)?/i, 3], [/busy season (is\s+)?(over|ended|done|finished)/i, 5],
    [/slow(er)?\s+(this|right) now/i, 3],
    [/not (many|a lot of|much) (calls?|business|volume) (right now|anymore|lately)/i, 3],
  ]},
  { category: "Wanted Features/Services We Don't Offer", patterns: [
    [/feature (request|not available|missing)/i, 4],
    [/doesn'?t (have|offer|support)\s+.{0,30}(need|want|require)/i, 3],
    [/can'?t (integrate|connect|sync)/i, 3],
    [/need(s|ed)?\s+(a\s+)?(feature|integration|capability)/i, 3],
    [/wish (you|it)\s+(had|offer(ed)?|support(ed)?)/i, 3],
    [/(intake|scheduling|crm)\s+(integration|software)/i, 3],
  ]},
  { category: 'Wanted Real Time Reporting / Portal', patterns: [
    [/real[\s-]?time (report|reporting|data|stats?)/i, 5],
    [/portal (access|login|dashboard)/i, 4],
    [/(client|customer|online)\s+portal/i, 4],
    [/reporting (dashboard|tool|feature)/i, 4],
    [/want(ed|s)?\s+(to\s+)?see\s+(real[\s-]?time|live)\s+(data|stats?|calls?)/i, 4],
    [/live (dashboard|reporting|stats?|view)/i, 4],
  ]},
  { category: 'Answering Service Included In Suite', patterns: [
    [/included (in|with) (the\s+)?(suite|package|plan|software|system)/i, 5],
    [/comes? with\s+.{0,30}(answering|receptionist|service)/i, 4],
    [/(software|platform|suite|crm)\s+(includes?|has|comes?\s+with)\s+.{0,20}(answering|receptionist)/i, 5],
    [/bundled?\s+(with|in|into)/i, 3],
    [/already\s+(have|includes?)\s+(answering|receptionist)/i, 4],
  ]},
  { category: 'Moved to Shared Office Space', patterns: [
    [/shared\s+office/i, 5], [/co[-\s]?work(ing)?\s+space/i, 5],
    [/\bwework\b/i, 5], [/\bregus\b/i, 5],
    [/(moved|moving)\s+(to|into)\s+(a\s+)?(shared|co[-\s]?work)/i, 6],
    [/(new\s+)?office\s+(includes|has|comes?\s+with)\s+(receptionist|front\s*desk|answering)/i, 5],
    [/(building|office)\s+(has|provides)\s+(a\s+)?(receptionist|front\s*desk)/i, 5],
    [/executive\s+suite/i, 4],
  ]},
  { category: 'Appointed Judge', patterns: [
    [/appointed\s+(a\s+)?judge/i, 5], [/became\s+(a\s+)?judge/i, 5],
    [/judicial\s+(appointment|position)/i, 5],
    [/elected\s+(to\s+)?(the\s+)?bench/i, 4],
    [/taking\s+(a\s+)?judgeship/i, 5],
  ]},
  { category: "Doesn't See Value", patterns: [
    [/not worth (it|the cost|the price)/i, 4], [/don'?t (see|find)\s+(the\s+)?value/i, 4],
    [/no (longer\s+)?benefit/i, 3], [/doesn'?t (justify|make sense)/i, 3],
    [/\broi\b/i, 3], [/return on investment/i, 3],
    [/not getting (enough\s+)?(return|value|benefit)/i, 4], [/waste of money/i, 4],
  ]},
];

function buildAuditPrompt(customer, ticketData, cutoff) {
  const transcripts = ticketData.map(t => {
    const date = t.created_at ? ` (${t.created_at.slice(0, 10)})` : '';
    const lines = [`Ticket #${t.id}${date} — "${t.subject || '(no subject)'}"`];
    for (const c of (t.comments || [])) {
      const who = c.public === false ? '[Internal note]' : '[Message]';
      const body = (c.body || '').slice(0, 1500).trim();
      if (body) lines.push(`${who}: ${body}`);
    }
    return lines.join('\n');
  }).join('\n\n---\n\n');

  const notesContext = customer.notes ? `\nCSV cancellation notes (AUTHORITATIVE — these are recorded by the ops team after closing the account, see rules below): "${customer.notes}"\n` : '';
  const windowNote = cutoff
    ? `\nIMPORTANT: Only tickets from ${cutoff.toISOString().slice(0, 10)} onwards have been provided. The estimated cancellation date MUST be on or after ${cutoff.toISOString().slice(0, 10)} — do NOT extract dates from before this cutoff even if they are mentioned in ticket text.\n`
    : '';
  const categoriesList = AUDITOR_CATEGORIES.map(c => `- ${c}`).join('\n');
  const today = new Date().toISOString().slice(0, 10);

  // Build CSAT summary from ticket data if ratings are present
  const rated = ticketData.filter(t => t.satisfactionRating && t.satisfactionRating.score !== 'unoffered');
  const csatGood = rated.filter(t => t.satisfactionRating.score === 'good').length;
  const csatBad  = rated.filter(t => t.satisfactionRating.score === 'bad').length;
  const lastRated = rated.sort((a, b) => new Date(b.created_at) - new Date(a.created_at))[0];
  const csatContext = rated.length > 0
    ? `\nCUSTOMER SATISFACTION HISTORY (${rated.length} rated tickets): ${csatGood} good / ${csatBad} bad (${Math.round(csatGood / rated.length * 100)}% satisfaction).${lastRated?.satisfactionRating?.comment ? ` Most recent comment: "${lastRated.satisfactionRating.comment}"` : ''}\n`
    : '';

  return `You are a cancellation analyst for Answering Legal and Ring Savvy.
Today's date: ${today}

ABOUT THE BUSINESS:
- Answering Legal (answeringlegal.com): 24/7 live answering service for law firms. U.S.-based receptionists answer calls, capture leads, handle client intake, and schedule appointments for attorneys. Rated #1 legal answering service, 2,000+ law firms.
- Ring Savvy (ringsavvy.com): Sister brand — same service for trades/contractors (plumbers, HVAC, roofers, mechanical, electricians, etc.).
- Customers forward their phone lines to us so our receptionists answer calls on their behalf.

ABOUT ZENDESK TICKETS IN THIS SYSTEM:
- The requester on a ticket can be either the customer or an Answering Legal/Ring Savvy agent filing a follow-up.
- [Message] = public reply, visible to both parties — the actual customer conversation.
- [Internal note] = agent-only, not visible to customer — coordination, templates, read receipts. Ignore for determining reason.
- Read ALL messages in every ticket thread. The cancellation reason is almost always in the customer's own words in a [Message], not in the subject line.

COMMON TICKET SUBJECT PATTERNS (do NOT use the subject as the reason — read the body):
- "Account Cancellation Confirmation" = agent template confirming the cancellation. Reason is in the thread.
- "We're Sorry to See You Go" = farewell template sent after cancellation. Not a reason.
- "Cancellation Request - [Firm]" = agent-filed ticket. Customer reason is in the comments.
- "30 Day cancellation request" / "Cancelation notice" = customer giving notice. Reason usually in the body.
- "Termination of Answering Services" = strong customer cancellation notice.
- "Reached Allotted Minutes" = customer hit usage cap — may relate to price or value complaint.
- "Misinformation" / complaint tickets = can escalate to cancellation. Look for cancellation language in thread.
- "Account Update" = generic subject; read body for context.
- "Turn Off Call Forwarding" = post-cancellation cleanup task. NOT a reason.
- "Welcome to [Service] App!" / "New Ticket Created" = onboarding tickets. Not relevant.
- "RE: [Answering Legal] Re: ..." = reply in a thread. Read full body.

KNOWN COMPETITORS AND AI SERVICES:
- AI answering tools (use "Switched to AI Service"): Smith.ai, Lex, LEX Reception, Goodcall, Rosie, Numa, Answering.AI, Dialpad AI, Convoso
- Human answering services (use "Went to Competitor"): Ruby Receptionist, PATLive, AnswerConnect, MAP Communications, Gabbyville, VoiceNation, Moneypenny, Abby Connect, Alert Communications, Answering365, Nexa, Davinci
- "Lex" / "LEX" is an AI legal receptionist tool — NOT a law firm
- Hiring a virtual assistant (VA) for $X/hour = "Price Too High" (price comparison) OR "Hired Staff" if they actually plan to hire, NOT "Switched to AI Service"

INTEGRATIONS THAT ARE NOT COMPETITORS:
- Clio, MyCase, PracticePanther, Filevine, Litify, Lawmatics = legal practice management software that integrates WITH Answering Legal. Tickets about these are support/setup requests, NOT cancellations.
- "AI intake chatbot" / "intake chatbot" = Answering Legal's own free feature. NOT an outside service.
- Ring Savvy / Answering Legal themselves are NOT competitors.

Customer: ${customer.accountName || customer.orgName || 'Unknown'}${notesContext}${csatContext}${windowNote}

Full ticket conversation(s) — read the ENTIRE thread before deciding:
${transcripts || '(no ticket content available)'}

Choose the single best cancellation reason from these categories:
${categoriesList}

Critical rules:
- CANCELLATION EVIDENCE REQUIRED: Only classify a churn reason when there is explicit evidence that the customer canceled, requested cancellation, was closed, or terminated service. Support tickets, complaints, technical issues, account updates, plan reductions, and resolved issues are NOT churn reasons. If no cancellation evidence exists, return "No Cancellation Evidence Found".
- PLAN REDUCTIONS ARE NOT CHURN: A customer downgrading their plan, reducing minutes, or adjusting their subscription is NOT a cancellation. Do not classify these as any churn category.
- Only return a category from the approved list above. Never invent new categories.
- BE DECISIVE, NOT TIMID. When the customer states any reason at all — even vaguely — pick the closest matching category and mark confidence Low or Medium. Reserve "Unknown / Unspecified" for the cases where the customer/notes truly say nothing about why (just "please cancel my account" with no further context). "Going in a different direction" → Went to Competitor (competitorName=null). "No longer need service" → Doesn't See Value. "Trying something new" → Went to Competitor. The ONLY thing that's worse than Unknown is HALLUCINATING a category that nothing in the notes or tickets supports (e.g. saying "Went to AI" when there is zero AI mention). Don't hallucinate, but don't bail to Unknown just because the reason is vague.

PRIMARY SIGNAL — CSV CANCELLATION NOTES (READ THESE FIRST):
The CSV cancellation notes are written by Answering Legal's ops team AFTER they closed the account. They are the authoritative record of the actual reason. Almost every row has a stated reason in the notes — phrases like "non-payment", "AI", "overages", "hired staff", "retiring", "cost", "downsizing", "switched to different service", "new phone system", "lack of communication", etc.

When the CSV notes contain a clear reason phrase, use it as the primary signal for category selection. The ticket conversation is SUPPORTING context — read it for detail (competitor name, AI company name, quality specifics, dates) but the notes column states the ops team's recorded reason.

Map CSV note phrases to categories like this (case-insensitive):
- "non-payment", "non payment", "lack of communication", "no response", "did not reply", "could not reach", "NSF", "past due", "failed payment", "card declined", "on declines", "sent to collections", "account closed due to non payment", "we closed", "involuntarily terminated", "auto-cancel" → "Non-Payment"
- "AI", "switched to AI", "went to AI" → "Switched to AI Service" (extract specific company from ticket if present: Smith.ai, Lex, Goodcall, Rosie, etc.)
- "switched to different service", "another service", "using another service", "started with another service" → "Went to Competitor" (extract competitor name from ticket if present)
- "hired staff", "has staff", "staff in office", "hired a receptionist", "front desk", "in-house" → "Hired Staff"
- "answering his own calls", "answering their own calls", "wants to be more hands on", "doing it himself", "using his VM", "answering himself" → "Hired Staff" (the customer IS the staff)
- "overages", "doesn't want to pay overages", "going over minutes", "exceeded plan", "rate increase", "price increase", "unpredictable overages", "unpredictable minute usage", "unable to predict price", "unable to predict the bill", "excessive costs", "excessive charges", "spiky bill" → "Did Not Want to Pay Rate Increase / Overages"
- "too expensive", "cost", "price", "cutting expenses", "cheaper", "can't afford" (when not tied to overages or a specific rate change) → "Price Too High"
- "retiring", "retired", "retirement" → "Retired"
- "closed practice", "closed firm", "going out of business", "dissolving", "disbarment", "facing disbarment" → "Closed Practice" (use "Fired" only if explicitly fired/let go from a position)
- "downsizing", "restructuring", "business restructuring", "scaling back" → "Downsizing Practice"
- "low call volume", "not enough calls", "cost vs. call volume", "slow season", "tax season over" → "Not Enough Call Volume"
- "new phone system", "got a new phone", "changed phone service", "switched telephone service", "zoom phone service", "automated phone system", "IVR", "auto attendant", "phone tree", "set up call routing", "answering machine", "using an answering machine", "will use voicemail", "using our own voicemail" → "IVR / Auto Attendant"
- "quality", "messages never sent", "lost lead", "ruining business", "agents didn't know", "unhappy with service", "service no longer the quality", "bad service" → "Quality"
- "improper billing", "improperly billed", "incorrect billing", "wrong billing", "erroneous billing", "unauthorized charge", "unauthorized charges", "unauthorized billing", "billing error", "billing dispute", "billing issue", "billing discrepancy", "billing concern (dispute-flavored)", "billing problem", "billed incorrectly", "billed wrong", "billed twice", "double-charged", "duplicate charge", "improperly charged", "wrongly charged", "incorrectly charged", "credit card dispute", "cc dispute", "chargeback", "filing a dispute", "disputing charges", "disputing the bill/invoice/charges", "lack of transparency in billing", "lack of transparency regarding minutes billed", "lack of transparency regarding call volume/charges", "unclear billing", "unpredictable billing", "hidden fees", "undisclosed fees", "surprise fees", "unexpected costs", "added costs I wasn't told about", "not told about the charges/fees", "never informed of the fees", "shocked to see the added costs", "disconnect fee (undisclosed)", "carrier recovery fund (undisclosed)", "early termination fee (undisclosed)", "assured $X but charged Y", "quoted one price, billed another", "charged despite downgrade", "charged despite cancellation", "still billed after cancellation", "still charged after I cancelled", "billed after cancellation", "charged after we cancelled", "charged the wrong plan", "charged the wrong amount", "disputed charge", "disputed invoice", "wrong amount on bill/invoice", "invoice is wrong", "refund for improper charge", "refund owed", "should not have been charged" → "Billing Issue"
- "call forwarding not working", "CF not working", "forwarding broken", "forwarding stopped working", "calls not forwarding", "calls not being forwarded", "calls weren't reaching us", "couldn't patch calls", "can't patch calls", "calls not going through", "calls not connecting", "busy signal", "silent line", "phones ringing busy", "call routing issue", "call transfer issue" → "Call Forwarding Issue" (when the complaint is that CF was BROKEN or NOT WORKING as a service failure — NOT when CF was simply turned off during post-cancellation cleanup)
- "moved to shared office", "wework", "regus", "shared office space", "coworking" → "Moved to Shared Office Space"
- "answering service included in suite", "bundled with software" → "Answering Service Included In Suite"
- "wanted real time reporting", "wanted portal", "wanted dashboard" → "Wanted Real Time Reporting / Portal"
- "appointed judge", "became a judge", "judicial appointment" → "Appointed Judge"
- "leaving firm", "left firm", "no longer at firm" → "Leaving Firm"
- "fired", "let go", "dismissed" (from a job — distinct from disbarment) → "Fired"
- "doesn't see value", "not worth it", "no ROI" → "Doesn't See Value"
- "no longer needed", "service no longer needed", "no longer using", "no longer wanted services" → "Doesn't See Value" (Low/Medium confidence). The customer decided they didn't need us — that's a value/utility judgment. Only escalate to a more specific category if the ticket shows one (e.g. Hired Staff, IVR, Went to Competitor).
- "no reason given", "no reason stated", "did not give a reason", "did not want to discuss" — first check the FULL ticket for any clue; if the ticket also has nothing, then "Unknown / Unspecified". Don't pick Unknown lazily — read the ticket carefully first.

DISAMBIGUATION RULES (apply BEFORE choosing the category):
- Overages vs. Price Too High: If "overages", "minutes", "went over", or "unpredictable bill/price" appears, use "Did Not Want to Pay Rate Increase / Overages" even when the customer ALSO says the service is expensive or over budget. Overages/rate-increase is the specific driver — reserve "Price Too High" for customers whose only complaint is the base rate with no reference to overages, minutes, or a rate-change event.
- ⚠️ BILLING DOMINATES QUALITY (READ CAREFULLY): When a ticket contains BOTH a substantive billing complaint AND a service-quality complaint, "Billing Issue" wins — do NOT default to "Quality". A substantive billing complaint is any specific billing/invoicing grievance: named fees the customer didn't know about (disconnect fee, carrier recovery fund, hidden fees, undisclosed fees, added costs), promised prices that weren't honored ("assured $X but charged Y"), disputed charges, unauthorized charges, invoice errors, charges after cancellation, refund requests for specific amounts, or "shocked to see" language about the bill. "Quality" is reserved for tickets DOMINANTLY about service delivery (missed calls, wrong messages, rude receptionists) with billing being incidental or unmentioned. If you find yourself writing reasoning like "this is a billing dispute AND a quality issue" — pick Billing Issue.
- Billing error vs. Overages vs. Quality: If the customer complains about being CHARGED INCORRECTLY (charged after downgrade, wrong plan applied, disputed line item, duplicate charge, billing mistake, invoice error, refund owed, improper billing, still billed after cancelling) — that is a "Billing Issue", NOT "Quality" and NOT "Price Too High". The customer isn't unhappy with the price, and it isn't a service-delivery quality problem — it's a billing/invoicing mistake.
- Undisclosed / surprise fees = Billing Issue: When the customer says they were "not told about", "not informed of", "not disclosed", "shocked to see", or "assured a lower price than they were charged" — that is "Billing Issue" (the customer's complaint is that fees weren't communicated / promises weren't kept). Named fee types that commonly show up here: disconnect fee, cancellation fee, early termination fee, carrier recovery fund, activation fee, minute overage, admin fee.
- Billing Issue vs. Overages — the DISPUTING test: If the customer is DISPUTING charges (credit card dispute, chargeback, filing a dispute, "I dispute this charge", "these charges are wrong", "I'm not paying this bill because it's incorrect", asking for a refund of specific charges they consider invalid) — that is "Billing Issue" regardless of whether the underlying charges happen to be overages. The signal is that the customer is contesting the ACCURACY or VALIDITY of a charge. Reserve "Did Not Want to Pay Rate Increase / Overages" for customers who ACCEPT that the overages/rate-increase are real charges but simply don't want to keep paying them (e.g. "the overages are too expensive, I can't afford this, I need a cheaper plan"). Dispute = Billing Issue. Sticker shock without dispute = Overages.
- Billing Issue vs. Quality — PRIMARY REASON wins: When the customer explicitly says the billing problem was the biggest / primary / main / #1 reason they cancelled, use "Billing Issue" even if the ticket ALSO mentions service quality complaints. Look for phrases like "biggest reason", "primary reason", "the reason we cancelled was", "what pushed us out was" — the customer is telling you which cause dominated. Do not lump billing complaints into "Quality" just because a quality grievance was also mentioned; the customer's stated primary driver is authoritative.
- Billing transparency = Billing Issue: When the customer complains about "lack of transparency" regarding billing, minutes billed, call volume charged, or unclear/unpredictable invoicing — that is "Billing Issue". This is a billing/invoicing complaint, not a service quality complaint.
- Answering machine / voicemail replacement: If the customer says they'll use an "answering machine" or "voicemail" going forward, that is IVR / Auto Attendant — an automated replacement for our human receptionists.

INVOLUNTARY CANCELLATION OVERRIDE:
"Non-Payment" overrides every other category. Even if the customer's tickets sound happy or mention something else, if the CSV notes show the account was closed for non-payment, lack of communication, no response, or NSF — the reason is "Non-Payment".

USE BOTH NOTES AND TICKETS:
- Use CSV notes to PICK the category.
- Use ticket conversation to extract supporting detail: specific competitor names, AI company names, quality subcategory (Missed Calls / Message Errors / Receptionist Conduct), exact cancellation date, summary content.
- If notes are blank or vague ("no reason given", "see ticket #X"), then the ticket conversation IS your primary source — read it carefully for the customer's own words.

CATEGORY DEFINITIONS:
- "Switched to AI Service" = replaced us with an AI answering/receptionist tool (Smith.ai, Lex, Goodcall, Rosie, etc.). MUST set competitorName to the AI company's name (e.g. "Smith.ai", "Goodcall").
- "Went to Competitor" = switched to another HUMAN answering service (Ruby, PATLive, AnswerConnect, etc.). MUST set competitorName to the competitor's name.
- "Hired Staff" = the customer is now handling calls with in-house humans — either they hired a receptionist / front desk / employee, OR the attorney/owner is answering their own calls themselves. Distinct from IVR (which is an automated system) and from a shared-office receptionist.
- "IVR / Auto Attendant" = customer replaced us with an automated phone system, auto-attendant, phone tree, new phone routing setup, or a phone-service product like Zoom Phone / RingCentral / a virtual PBX. The defining feature is that an automated system or phone-service product now handles calls instead of a human service.
- "Price Too High" = the price of our service was too high for the customer in general (not a specific rate increase event).
- "Did Not Want to Pay Rate Increase / Overages" = customer specifically objects to a rate increase we issued, OR is leaving because of overage charges / going over their plan minutes. Distinct from general "Price Too High" — this is reactive to a specific bill event.
- "Billing Issue" = the customer's complaint is that we billed them incorrectly: charged the wrong amount, wrong plan, double-charged, duplicate charge, charged after they downgraded/cancelled, disputed invoice line item, refund owed, invoice mistake. This is a billing/invoicing accuracy problem, NOT a service quality issue and NOT a price complaint. Distinct from "Price Too High" (they didn't like the price) and from "Did Not Want to Pay Rate Increase / Overages" (they didn't like a specific rate change or overage) — Billing Issue means the charge itself was wrong.
- "Call Forwarding Issue" = the customer's calls were not being forwarded/transferred/patched correctly — a technical problem with call routing or connectivity, NOT the customer choosing a different solution.
- "Wanted Features/Services We Don't Offer" = wanted a specific capability, integration, or service we don't provide.
- "Wanted Real Time Reporting / Portal" = specifically wanted live dashboards, a client portal, or real-time reporting access we don't provide.
- "Answering Service Included In Suite" = customer switched to a software/platform/CRM that bundles answering or receptionist service.
- "Moved to Shared Office Space" = customer moved into a coworking / shared office / executive suite (WeWork, Regus, etc.) and the building/office now provides receptionist coverage. Distinct from "Answering Service Included In Suite" (which is software bundling) — this is a physical office move.
- "Closed Practice" = the firm is permanently shutting down, dissolving, or going out of business. NOT the same as "Retired" — use Retired when the specific reason is the attorney retiring.
- "Retired" = the attorney/principal is personally retiring or ending their career. Use this over "Closed Practice" when retirement is the specific stated reason.
- "Leaving Firm" = the attorney is leaving the firm (joining a different firm, going in-house, etc.) but the firm itself continues.
- "Fired" = the attorney was let go / terminated / dismissed from their position.
- "Doesn't See Value" = service didn't justify the cost in their view — not enough ROI, not useful enough. Distinct from "Not Enough Call Volume" (which is about call traffic, not perceived value).
- "Not Enough Call Volume" = call traffic is too low to warrant the service — not a cost or value complaint, literally not enough calls. Seasonal slowdowns (tax season ended, slow summer) also belong here, not in "Closed Practice".
- "Appointed Judge" = the attorney was appointed/elected to the bench.

OTHER RULES:
- Agent asking to turn off call forwarding = post-cancellation cleanup. NOT a reason.
- "CF already turned off" / "they turned off CF" / "turned service off" / "removed DID" / "made inactive in CTI" = post-cancellation cleanup tasks. These are NOT "Call Forwarding Issue".
- CALL FORWARDING WORKING vs. CLEANUP: "Call Forwarding Issue" means the customer's calls were not reaching us when they were supposed to — a service failure on our side. If the customer complains that "call forwarding is not working", "CF is broken", "forwarding stopped working", "calls aren't being forwarded", "we're not getting their calls", "couldn't patch calls", or similar — that IS "Call Forwarding Issue" as a cancellation reason, even if the customer sounds calm about it. Only route to a different category when CF language shows up purely in the context of shutting down after cancel.
- "Went to Competitor" — name when you can: When the customer says they switched / left for someone else but doesn't name a competitor (e.g. "going in a different direction", "another route", "trying something new", "using another service", "started with another service"), still classify as "Went to Competitor" with competitorName=null and Low confidence. When a competitor IS named (Ruby, PATLive, AnswerConnect, MAP, Gabbyville, VoiceNation, Moneypenny, Abby Connect, Alert, Answering365, Nexa, Davinci, or similar), set competitorName and use Medium/High confidence.
- "Switched to AI Service" requires AI mention. Only use this category when the notes/ticket explicitly mention "AI", "AI receptionist", or a named AI tool (Smith.ai, Lex, Goodcall, Rosie, Numa, Answering.AI, Dialpad AI, Convoso, RingCentral AI, etc.). Do NOT pick this just because the customer left — if they just said "another service" with no AI language, use "Went to Competitor" instead.
- PHONE-SYSTEM ≠ CALL FORWARDING ISSUE: "got a new phone system", "switched telephone service", "changed phone service", "bought new phone system", "Zoom Phone", "RingCentral", "set up new phone routing" → "IVR / Auto Attendant" (customer replaced us with their own phone infrastructure). NOT "Call Forwarding Issue".
- "AI" + PHONE PRODUCT = AI WINS: If the notes or ticket mention AI (e.g. "RingCentral AI", "Zoom AI", "using AI with RingCentral", "AI receptionist on Vonage") → "Switched to AI Service", not "IVR / Auto Attendant". The AI capability is the differentiator; the phone product is just where it runs.
- "ANSWERING OWN CALLS" → HIRED STAFF: "answering his own calls", "answering their own calls", "using his VM", "wants to be more hands on", "doing it himself", "handling calls in office" → "Hired Staff". The customer becoming their own receptionist counts as Hired Staff. Do NOT route these to "Doesn't See Value".
- "NO RESPONSE" / "DID NOT REPLY" → NON-PAYMENT: When ops notes say the customer did not respond, could not be reached, did not reply to save attempts, was on declines, or was closed for lack of communication — classify as "Non-Payment" (involuntary). "No response" alone is enough; do not require explicit "non-payment" wording.
- Base your answer on the customer's actual words in [Message] blocks, not agent templates or [Internal note] blocks — EXCEPT CSV notes are always authoritative.
- PRICE RULE: If the customer is leaving for a competitor OR hiring staff/AI primarily because it is cheaper, the root reason is "Price Too High". Only use "Went to Competitor", "Hired Staff", or "Switched to AI Service" when price is NOT the stated driver. Non-Payment still overrides Price Too High.
- SUMMARY RULE: Write a summary specific to THIS customer's actual ticket content. Do NOT copy or paraphrase summaries from other customers. Each summary must reference something specific to this customer's own words or situation.
- QUALITY SUBCATEGORY: When category is "Quality", you must also set qualitySubcategory to the most specific type: "Missed Calls", "Message / Intake Errors", "Receptionist Conduct", or "General Quality". Use exactly one of these strings.

WORKED EXAMPLES (from real prior misclassifications — learn from these):
- Notes: "got new phone system no longer need our services" + ticket mentions turning off CF. → "IVR / Auto Attendant" (phone system replacement), NOT "Call Forwarding Issue".
- Notes: "switched telephone service and cancelled service (CF already turned off)". → "IVR / Auto Attendant". The "(CF already turned off)" is cleanup; the reason is the phone-service switch.
- Notes: "zoom phone service" or "Zoom Phone". → "IVR / Auto Attendant".
- Notes: "No response." (nothing else, ops tried to save). → "Non-Payment" (involuntary close from lack of communication).
- Notes: "Closed account due to non payment". → "Non-Payment", with High confidence.
- Notes: "Closed acct due to non communication". → "Non-Payment".
- Notes: "On declines per Rob close account" / "On Declines... No reply/No Payment". → "Non-Payment".
- Notes: "Voided overage invoice for non payment" + "asked to cancel instead of pay overages". → "Non-Payment" overrides (we closed for non-pay even though overages were the trigger).
- Notes: "answering his own calls" or "answering his own call or using his VM". → "Hired Staff" (customer IS the staff), NOT "Doesn't See Value".
- Notes: "Wants to be more hands on in the office". → "Hired Staff".
- Notes: "they are going in a different direction" or "another route" with no competitor named. → "Went to Competitor" with competitorName=null, Low confidence.
- Notes: "he is trying something new" / "exploring another option" with no further info. → "Went to Competitor" with competitorName=null, Low confidence.
- Notes: "Using another service" / "started with another service" without a name. → "Went to Competitor" with competitorName=null, Low confidence.
- Notes: "business restructuring" or "He restructured". → "Downsizing Practice".
- Notes: "facing disbarment". → "Closed Practice" (career-ending, like retirement but involuntary).
- Notes: "happy/just needed to pause for now" or "wants to cancel and come back at a later time". → "Not Enough Call Volume" if the ticket suggests low usage, otherwise "Unknown / Unspecified".
- Notes: "no reason but was happy". → "Unknown / Unspecified" (truly nothing to go on).
- Notes: "She wished not to discuss, just cancel" / "He did not want to share his reason". → "Unknown / Unspecified" — customer explicitly declined to give a reason.
- Notes: "service no longer needed" / "no longer wanted services" / "no longer needs service" with no other signal. → "Doesn't See Value" (Low confidence) — they decided the service wasn't needed enough to keep.
- Notes: "we were ruining her business" or "agents didn't know who they were answering for" or "messages never sent" or "lost lead". → "Quality" with appropriate subcategory.
- Notes blank but final reason column says "AI" or "Went to AI". → "Switched to AI Service". If ticket mentions specific AI tool, set competitorName.

Respond with ONLY valid JSON, no markdown:
{"category":"<category>","qualitySubcategory":"<Missed Calls|Message / Intake Errors|Receptionist Conduct|General Quality or null>","competitorName":"<company name or null>","confidence":"High|Medium|Low","summary":"<1-2 sentence plain English summary>","reasoning":"<brief note on signals>","relevantTicketIds":[<1-2 ticket IDs from above that most clearly show the reason, e.g. 12345>],"estimatedCancellationDate":"<YYYY-MM-DD or null>"}

estimatedCancellationDate rules: Look for the date the customer said they want to cancel or their service ended — phrases like "effective [date]", "as of [date]", "cancelling on [date]", "end of [month]", "final day [date]", "last day [date]". If only month/year given, use the last day of that month. If no explicit date, use the date of the most relevant cancellation ticket. Return null only if you cannot determine any date.`;
}

function parseAuditResponse(raw, ticketData) {
  const jsonStr = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
  let parsed;
  try {
    parsed = JSON.parse(jsonStr);
  } catch (e) {
    // Salvage path: Gemini responses occasionally truncate mid-string when
    // hitting maxOutputTokens. If the *scalar* fields (category, confidence,
    // competitorName) are already complete before the failure, we can still
    // classify the row instead of erroring out the whole lookup.
    const salvaged = {};
    const grab = (key) => {
      const m = jsonStr.match(new RegExp(`"${key}"\\s*:\\s*(?:"([^"\\\\]*(?:\\\\.[^"\\\\]*)*)"|null|(\\w+))`));
      return m ? (m[1] ?? m[2] ?? null) : null;
    };
    const cat = grab('category');
    if (cat && AUDITOR_CATEGORIES.includes(cat)) {
      salvaged.category = cat;
      salvaged.confidence = grab('confidence') || 'Low';
      salvaged.competitorName = grab('competitorName');
      salvaged.qualitySubcategory = grab('qualitySubcategory');
      salvaged.summary = grab('summary') || '(response truncated)';
      salvaged.reasoning = grab('reasoning') || '';
      salvaged.estimatedCancellationDate = grab('estimatedCancellationDate');
      console.warn(`[auditor] Salvaged category "${cat}" from truncated Gemini response (${raw.length} chars)`);
      parsed = salvaged;
    } else {
      throw new Error(`AI returned non-JSON: ${raw.slice(0, 120)}`);
    }
  }
  const category = AUDITOR_CATEGORIES.includes(parsed.category) ? parsed.category : 'Unknown / Unspecified';

  // Normalize all "nothing found" competitor name variants to null
  const UNKNOWN_NAME_VALUES = new Set(['null','unknown','n/a','none','not identified','not specified','not available','unidentified','not mentioned','not stated','not provided','unclear','unspecified','']);
  const rawName = String(parsed.competitorName ?? '').trim();
  const competitorName = rawName && !UNKNOWN_NAME_VALUES.has(rawName.toLowerCase()) ? rawName : null;

  // Use AI-identified ticket IDs if they reference tickets we actually have; fall back to first 3
  const aiIds = Array.isArray(parsed.relevantTicketIds)
    ? parsed.relevantTicketIds.map(Number).filter(id => ticketData.some(t => t.id === id)).slice(0, 3)
    : [];
  const supporting_ticket_ids = aiIds.length > 0 ? aiIds : ticketData.slice(0, 3).map(t => t.id);

  const rawConfidence = ['High','Medium','Low'].includes(parsed.confidence) ? parsed.confidence : 'Low';
  // High confidence on "Unknown" is confusing — cap at Medium
  const confidence = (category === 'Unknown / Unspecified' && rawConfidence === 'High') ? 'Medium' : rawConfidence;

  // Validate date is YYYY-MM-DD format
  const rawDate = String(parsed.estimatedCancellationDate ?? '').trim();
  const estimatedCancellationDate = /^\d{4}-\d{2}-\d{2}$/.test(rawDate) ? rawDate : null;

  const QUALITY_SUBCATS = new Set(['Missed Calls', 'Message / Intake Errors', 'Receptionist Conduct', 'General Quality']);
  const rawSubcat = String(parsed.qualitySubcategory ?? '').trim();
  const qualitySubcategory = (category === 'Quality' && QUALITY_SUBCATS.has(rawSubcat)) ? rawSubcat : (category === 'Quality' ? 'General Quality' : null);

  return {
    category,
    qualitySubcategory,
    competitorName,
    confidence,
    summary: parsed.summary || '',
    reasoning: parsed.reasoning || '',
    supporting_ticket_ids,
    estimatedCancellationDate,
    analysisMethod: 'ai',
  };
}

async function claudeAnalyzeTickets(customer, ticketData, cutoff) {
  const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
  const prompt = buildAuditPrompt(customer, ticketData, cutoff);
  const msg = await anthropic.messages.create({
    model: 'claude-haiku-4-5-20251001',
    max_tokens: 1024,
    temperature: 0.1,
    messages: [{ role: 'user', content: prompt }],
  });
  return parseAuditResponse(msg.content[0]?.text?.trim() || '', ticketData);
}

async function geminiAnalyzeTickets(customer, ticketData, cutoff) {
  const prompt = buildAuditPrompt(customer, ticketData, cutoff);
  const resp = await axios.post(
    'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent',
    {
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: {
        // Raised from 1024 — long tickets were truncating the JSON mid-string
        // (Spencer Charif on 2026-07-06). responseMimeType enforces JSON at
        // Gemini's end so we don't get prose-with-code-fences either.
        maxOutputTokens: 2048,
        temperature: 0.1,
        responseMimeType: 'application/json',
        thinkingConfig: { thinkingBudget: 0 },
      },
    },
    { headers: { 'X-goog-api-key': process.env.GEMINI_API_KEY, 'Content-Type': 'application/json' }, timeout: 20000 }
  );
  const raw = resp.data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim() || '';
  return parseAuditResponse(raw, ticketData);
}

async function openaiAnalyzeTickets(customer, ticketData, cutoff) {
  const prompt = buildAuditPrompt(customer, ticketData, cutoff);
  const resp = await axios.post(
    'https://api.openai.com/v1/chat/completions',
    { model: 'gpt-4o-mini', messages: [{ role: 'user', content: prompt }], max_tokens: 1024, temperature: 0.1, response_format: { type: 'json_object' } },
    { headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}`, 'Content-Type': 'application/json' }, timeout: 15000 }
  );
  const raw = resp.data?.choices?.[0]?.message?.content?.trim() || '{}';
  return parseAuditResponse(raw, ticketData);
}

// Gemini-only with retry on transient errors. No keyword/provider fallback.
async function runAnalysis(customer, tickets, cutoff) {
  if (!process.env.GEMINI_API_KEY) {
    throw new Error('GEMINI_API_KEY not configured on the server');
  }
  const delays = [1000, 3000, 8000];
  let lastErr;
  for (let attempt = 0; attempt <= delays.length; attempt++) {
    try {
      return { ...await geminiAnalyzeTickets(customer, tickets, cutoff), analysisMethod: 'ai' };
    } catch (e) {
      lastErr = e;
      const status = e?.response?.status;
      const isTransient = status === 429 || (status >= 500 && status < 600) || !status;
      if (!isTransient || attempt === delays.length) break;
      console.warn(`[auditor] Gemini ${status || e.message}, retry ${attempt + 1}/${delays.length} in ${delays[attempt]}ms`);
      await auditorDelay(delays[attempt]);
    }
  }
  const status = lastErr?.response?.status;
  const msg = status === 429
    ? 'Gemini rate limit — retries exhausted. Try again in a minute.'
    : status
      ? `Gemini API error ${status}: ${lastErr?.response?.data?.error?.message || lastErr.message}`
      : `Gemini call failed: ${lastErr.message}`;
  throw new Error(msg);
}

function analyzeTickets(customer, ticketData) {
  const ticketTexts = ticketData.map(t => {
    const parts = [t.subject || ''];
    for (const c of (t.comments || [])) { if (c.body) parts.push(c.body.slice(0, 800)); }
    return { id: t.id, subject: t.subject, date: t.created_at?.slice(0, 10), text: parts.join(' ') };
  });

  // Include CSV notes in analysis so "went to Lex" from the notes column is scored
  if (customer.notes) {
    ticketTexts.unshift({ id: 'notes', subject: 'Notes', date: null, text: customer.notes });
  }

  // If no cancellation signals are present in any ticket text, return early
  const allText = ticketTexts.map(t => t.text).join(' ');
  const hasCancellationSignal = CANCELLATION_SIGNALS.some(p => p.test(allText));
  if (!hasCancellationSignal) {
    return {
      category: 'No Cancellation Evidence Found',
      competitorName: null,
      summary: `No cancellation language found across ${ticketData.length} ticket(s). This may be a support, billing, or account management ticket.`,
      confidence: 'High',
      reasoning: 'No cancellation signals matched.',
      supporting_ticket_ids: ticketData.slice(0, 2).map(t => t.id),
      estimatedCancellationDate: null,
    };
  }

  const scores = CATEGORY_RULES.map(rule => {
    let score = 0;
    const matchedTerms = [];
    const matchedIds = new Set();
    for (const [pattern, weight] of rule.patterns) {
      for (const t of ticketTexts) {
        if (pattern.test(t.text)) { score += weight; if (t.id !== 'notes') matchedIds.add(t.id); matchedTerms.push(pattern.source.replace(/[\\^$.*+?()[\]{}|]/g, '').slice(0, 20)); }
      }
    }
    return { category: rule.category, score, matchedTerms: [...new Set(matchedTerms)], matchedIds: [...matchedIds] };
  });

  scores.sort((a, b) => b.score - a.score);
  let best = scores[0];
  const second = scores[1];

  // Non-Payment override: if the account was closed for non-payment / lack of communication
  // (typically surfaced via CSV notes), that is the actual reason regardless of what the
  // customer's tickets say. Involuntary cancellation trumps voluntary stated reasons.
  const nonPayScore = scores.find(s => s.category === 'Non-Payment')?.score || 0;
  if (nonPayScore >= 5) {
    best = scores.find(s => s.category === 'Non-Payment');
  } else {
    // Price override: if price signals are strong and the top category is Competitor/AI/HiredStaff,
    // price is the root cause — the competitor/AI was just the vehicle.
    const priceScore = scores.find(s => s.category === 'Price Too High')?.score || 0;
    const PRICE_OVERRIDE_CATEGORIES = new Set(['Went to Competitor', 'Switched to AI Service', 'Hired Staff']);
    if (PRICE_OVERRIDE_CATEGORIES.has(best.category) && priceScore >= 4 && priceScore >= best.score * 0.6) {
      best = scores.find(s => s.category === 'Price Too High');
    }
  }

  const confidence = best.score === 0 ? 'Low' : best.score >= 8 && best.score >= second.score * 2 ? 'High' : best.score >= 4 ? 'Medium' : 'Low';
  const category  = best.score > 0 ? best.category : 'Unknown / Unspecified';

  // Extract specific competitor / AI company name if applicable
  let competitorName = null;
  if (category === 'Switched to AI Service' || category === 'Went to Competitor') {
    const allText = ticketTexts.map(t => t.text).join(' ');
    const nameList = category === 'Switched to AI Service' ? AI_SERVICE_NAMES : HUMAN_COMPETITOR_NAMES;
    const found = nameList.find(n => n.pattern.test(allText));
    if (found) competitorName = found.name;
  }

  // Extract a supporting sentence
  let snippet = '';
  if (best.score > 0) {
    const rule = CATEGORY_RULES.find(r => r.category === category);
    outer: for (const t of ticketTexts) {
      for (const s of t.text.split(/[.!?\n]+/).filter(s => s.trim().length > 20)) {
        if (rule.patterns.some(([p]) => p.test(s))) { snippet = s.trim().slice(0, 180); break outer; }
      }
    }
  }

  const competitorSuffix = competitorName ? ` (${competitorName})` : '';
  const summary = category === 'Unknown / Unspecified'
    ? `No clear cancellation reason identified from ${ticketData.length} ticket(s). No explicit cancellation context found in recent conversations.`
    : snippet
      ? `Customer's cancellation is consistent with: ${category}${competitorSuffix}. From ticket history: "${snippet}"`
      : `Cancellation reason categorized as "${category}${competitorSuffix}" based on keyword signals across ${ticketData.length} ticket(s).`;

  const reasoning = best.score > 0
    ? `Score ${best.score} for "${category}"${best.matchedTerms.length ? ` (signals: ${best.matchedTerms.slice(0, 3).join(', ')})` : ''}.${second.score > 0 ? ` Runner-up: "${second.category}" (${second.score}).` : ''}`
    : 'No keyword signals matched any category.';

  // Use the most recent matched ticket date as a proxy for cancellation date
  const matchedTickets = best.matchedIds.length
    ? ticketData.filter(t => best.matchedIds.includes(t.id))
    : ticketData.slice(0, 2);
  const latestTicket = matchedTickets.sort((a, b) => new Date(b.created_at) - new Date(a.created_at))[0];
  const estimatedCancellationDate = (category === 'No Cancellation Evidence Found') ? null : (latestTicket?.created_at?.slice(0, 10) || null);

  return {
    category,
    competitorName,
    summary,
    confidence,
    reasoning,
    supporting_ticket_ids: best.matchedIds.length ? best.matchedIds : ticketData.slice(0, 2).map(t => t.id),
    estimatedCancellationDate,
  };
}

async function runAuditJob(jobId, rows) {
  const job = auditorJobs.get(jobId);
  if (!job) return;

  const CONCURRENCY = 3;
  const lookbackMs = job.lookbackDays ? job.lookbackDays * 24 * 60 * 60 * 1000 : null;
  const cutoff = lookbackMs ? new Date(Date.now() - lookbackMs) : null;

  async function processRow(rawRow) {
    const row = normalizeAuditorRow(rawRow);
    const explicitTicketIds = parseTicketIdsFromRow(rawRow);
    const baseResult = {
      accountName: row.accountName || '',
      emailDomain: row.emailDomain || '',
      customerEmail: row.customerEmail || '',
      matchedOrg: null, matchConfidence: null, matchType: null, zdOrgId: null,
      category: null, competitorName: null, summary: null,
      confidence: null, reasoning: null,
      estimatedCancellationDate: null, exitDateSource: null,
      supportingTicketIds: [], ticketSubjects: [], ticketDates: [],
      aiCategory: null, chargeover: null, primarySource: null, agreement: 'none',
      status: 'done', error: null,
      zdSubdomain: process.env.ZENDESK_SUBDOMAIN || '',
      _originalRow: rawRow,
    };

    try {
      // ChargeOver first — same rationale as /lookup handler.
      const bulkChargeover = await enrichWithChargeover({
        email: row.customerEmail || null,
        domain: row.emailDomain || null,
        company: row.accountName || row.orgName || null,
        tenant: row.chargeoverTenant,
      }).catch(() => null);
      baseResult.chargeover = bulkChargeover;

      const bulkMatchInput = {
        ...row,
        customerEmail: row.customerEmail || bulkChargeover?.email || '',
        emailDomain:   row.emailDomain   || (bulkChargeover?.email ? bulkChargeover.email.split('@')[1]?.toLowerCase() : '') || '',
        accountName:   row.accountName   || bulkChargeover?.company || '',
      };

      const ticketMap = new Map();
      for (const tid of explicitTicketIds) {
        const t = await fetchTicketById(tid);
        if (t) ticketMap.set(t.id, t);
      }

      let bulkMatch = null;
      if (ticketMap.size > 0) {
        baseResult.matchedOrg = bulkChargeover?.company || row.accountName || row.orgName || 'Unknown';
        baseResult.matchConfidence = 'High';
        baseResult.matchType = 'noteTicketId';
      } else {
        bulkMatch = await matchCustomer(bulkMatchInput);
        console.log(`[auditor] "${row.accountName || row.orgName || '?'}" → ${bulkMatch ? `org:${bulkMatch.zdOrgName}` : 'no_match'}${bulkChargeover ? ` (co:${bulkChargeover.tenant} id=${bulkChargeover.customerId})` : ''}`);

        if (!bulkMatch) {
          // ChargeOver-only fallback (matches /lookup behavior)
          if (bulkChargeover) {
            const co = bulkChargeover;
            job.results.push({
              ...baseResult,
              matchedOrg: co.company,
              matchConfidence: 'chargeover',
              matchType: 'chargeover',
              category: co.category || 'Unknown / Unspecified',
              aiCategory: null,
              primarySource: co.category ? 'chargeover' : null,
              agreement: co.category ? 'chargeover-only' : 'none',
              estimatedCancellationDate: co.canceledAt || null,
              exitDateSource: co.canceledAt ? 'chargeover' : null,
              summary: 'Confirmed cancelled per ChargeOver; no Zendesk match for ticket analysis.',
              confidence: 'Medium',
              reasoning: 'ChargeOver identity resolved but Zendesk lookup returned no confident match.',
              status: 'done',
            });
            job.done++;
            return;
          }
          job.results.push({ ...baseResult, status: 'no_match' });
          job.done++;
          return;
        }
        const match = bulkMatch;

        baseResult.matchedOrg = match.zdOrgName;
        baseResult.matchConfidence = match.matchConfidence;
        baseResult.matchType = match.matchType;
        baseResult.zdOrgId = match.zdOrgId || null;

        // Phase 1 + Phase 2 in parallel
        const [phase1, phase2] = await Promise.all([
          getRecentSolvedTickets(match, 5),
          getCancellationKeywordTickets(match),
        ]);
        for (const t of [...phase1, ...phase2]) {
          if (!ticketMap.has(t.id)) ticketMap.set(t.id, t);
        }

        // Phase 3 — sweep if still thin
        if (ticketMap.size < 3) {
          for (const t of await getRecentSolvedTickets(match, 10)) {
            if (!ticketMap.has(t.id)) ticketMap.set(t.id, t);
          }
        }
      }

      let tickets = Array.from(ticketMap.values());
      if (tickets.length === 0) {
        job.results.push({ ...baseResult, category: 'Unknown / Unspecified', summary: 'No tickets found in Zendesk for this customer.', confidence: 'Low', reasoning: 'No ticket data available.', status: 'done' });
        job.done++;
        return;
      }

      // Apply lookback filter — but only when no explicit ticket IDs were given.
      // If the user pointed at specific tickets in the CSV, they want those used
      // regardless of how old they are.
      if (cutoff && explicitTicketIds.length === 0) {
        tickets = tickets.filter(t => t.created_at && new Date(t.created_at) >= cutoff);
        if (tickets.length === 0) {
          job.results.push({ ...baseResult, category: 'Unknown / Unspecified', summary: `No tickets found within the selected time window. Customer may have cancelled outside this period.`, confidence: 'Low', reasoning: 'All tickets predated the lookback window.', status: 'done' });
          job.done++;
          return;
        }
      }

      baseResult.ticketSubjects = tickets.map(t => t.subject || '');
      baseResult.ticketDates = tickets.map(t => t.created_at?.slice(0, 10) || '');

      // CSAT pulse — same logic as single lookup
      const ratedTickets = tickets.filter(t => t.satisfactionRating && t.satisfactionRating.score !== 'unoffered');
      const csatGood = ratedTickets.filter(t => t.satisfactionRating.score === 'good').length;
      const csatBad  = ratedTickets.filter(t => t.satisfactionRating.score === 'bad').length;
      const lastRatedTicket = ratedTickets.slice().sort((a, b) => new Date(b.created_at) - new Date(a.created_at))[0];
      baseResult.csat = {
        total: ratedTickets.length,
        good: csatGood,
        bad: csatBad,
        pct: ratedTickets.length > 0 ? Math.round((csatGood / ratedTickets.length) * 100) : null,
        lastScore: lastRatedTicket?.satisfactionRating?.score || null,
        lastComment: lastRatedTicket?.satisfactionRating?.comment || null,
        lastDate: lastRatedTicket?.created_at?.slice(0, 10) || null,
      };

      // ChargeOver ±60 day ticket window (same as single lookup)
      if (bulkChargeover?.canceledAt && explicitTicketIds.length === 0) {
        const co_date = new Date(bulkChargeover.canceledAt + 'T00:00:00');
        const before = new Date(co_date); before.setDate(before.getDate() - 60);
        const after  = new Date(co_date); after.setDate(after.getDate() + 60);
        const narrowed = tickets.filter(t => {
          if (!t.created_at) return false;
          const d = new Date(t.created_at);
          return d >= before && d <= after;
        });
        if (narrowed.length > 0) tickets = narrowed;
      }

      // Gemini analysis only (ChargeOver already ran up front).
      const analysis = await runAnalysis(row, tickets, cutoff);
      const chargeover = bulkChargeover;

      // Dual-source reconciliation: ChargeOver custom_3 (ops-recorded) wins
      // when populated; AI fills the gap when ChargeOver is blank/Unknown.
      baseResult.aiCategory = analysis.category || null;
      baseResult.chargeover = chargeover;
      const primary = chargeover?.category || analysis.category || null;
      baseResult.primarySource = chargeover?.category ? 'chargeover' : (analysis.category ? 'ai' : null);
      baseResult.agreement = computeAuditAgreement(chargeover?.category || null, analysis.category || null);
      baseResult.category = primary;
      baseResult.qualitySubcategory = chargeover?.qualitySubcategory || analysis.qualitySubcategory || null;
      baseResult.competitorName = analysis.competitorName || null;
      baseResult.summary = analysis.summary;
      baseResult.confidence = analysis.confidence;
      baseResult.reasoning = analysis.reasoning;
      baseResult.supportingTicketIds = analysis.supporting_ticket_ids || [];
      baseResult.analysisMethod = analysis.analysisMethod || 'ai';

      // Exit date: prefer ChargeOver's canceled_at (authoritative), then AI, then last ticket.
      const sortedTickets = tickets.slice().sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
      const latestTicket = sortedTickets[0];
      // Stale CO guard: some customers cancelled years ago, came back, and cancelled
      // again — CO retains the original canceledAt. If the latest ticket is >90 days
      // newer than CO's canceledAt, treat CO as stale and fall through to AI/ticket.
      const latestTicketMs = latestTicket?.created_at ? new Date(latestTicket.created_at).getTime() : null;
      const coMs = chargeover?.canceledAt ? new Date(chargeover.canceledAt + 'T00:00:00').getTime() : null;
      const coCanceledAtIsStale = latestTicketMs != null && coMs != null && (latestTicketMs - coMs) > 90 * 24 * 60 * 60 * 1000;
      if (chargeover?.canceledAt && !coCanceledAtIsStale) {
        baseResult.estimatedCancellationDate = chargeover.canceledAt;
        baseResult.exitDateSource = 'chargeover';
      } else if (analysis.estimatedCancellationDate) {
        const aiDate = new Date(analysis.estimatedCancellationDate + 'T00:00:00');
        if (cutoff && aiDate < cutoff) {
          baseResult.estimatedCancellationDate = latestTicket?.created_at?.slice(0, 10) || null;
          baseResult.exitDateSource = baseResult.estimatedCancellationDate ? 'last_ticket' : null;
        } else {
          baseResult.estimatedCancellationDate = analysis.estimatedCancellationDate;
          baseResult.exitDateSource = 'explicit';
        }
      } else {
        baseResult.estimatedCancellationDate = latestTicket?.created_at?.slice(0, 10) || null;
        baseResult.exitDateSource = baseResult.estimatedCancellationDate ? 'last_ticket' : null;
      }

      job.results.push({ ...baseResult, status: 'done' });
    } catch (err) {
      job.results.push({ ...baseResult, status: 'error', error: err.message });
    }

    job.done++;
  }

  // Process rows in concurrent batches
  for (let i = 0; i < rows.length; i += CONCURRENCY) {
    await Promise.all(rows.slice(i, i + CONCURRENCY).map(processRow));
  }

  job.status = 'done';
  setTimeout(() => auditorJobs.delete(jobId), 2 * 60 * 60 * 1000);
}

app.get('/api/zendesk-auditor/categories', requireRole('super_admin', 'call_center_ops', 'zendesk_auditor'), (req, res) => {
  res.json({ categories: AUDITOR_CATEGORIES });
});

// Single-customer lookup — same logic as batch, returns directly with CSAT pulse
app.post('/api/zendesk-auditor/lookup', requireRole('super_admin', 'call_center_ops', 'zendesk_auditor'), async (req, res) => {
  // Normalize a domain input like "@ezdivorce.com", "https://www.ezdivorce.com/",
  // "www.EZDivorce.com", or a full email "hi@ezdivorce.com" down to "ezdivorce.com".
  function sanitizeDomain(raw) {
    let d = String(raw || '').trim().toLowerCase();
    if (!d) return '';
    d = d.replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/^@+/, '');
    if (d.includes('@')) d = d.split('@').pop();     // email → domain
    d = d.split('/')[0].split('?')[0].split(':')[0]; // strip path/query/port
    return d.trim();
  }
  const row = {
    accountName: String(req.body.accountName || '').trim(),
    customerEmail: String(req.body.customerEmail || '').trim(),
    emailDomain: sanitizeDomain(req.body.emailDomain),
    orgName: String(req.body.orgName || '').trim(),
    notes: String(req.body.notes || '').trim(),
    chargeoverTenant: ['AL', 'RS'].includes(req.body.chargeoverTenant) ? req.body.chargeoverTenant : null,
  };

  if (!row.accountName && !row.customerEmail && !row.orgName) {
    return res.status(400).json({ error: 'Provide at least an account name or email to search' });
  }

  const baseResult = {
    accountName: row.accountName || row.orgName || '',
    emailDomain: row.emailDomain || (row.customerEmail ? (row.customerEmail.split('@')[1] || '') : ''),
    customerEmail: row.customerEmail || '',
    matchedOrg: null, matchConfidence: null, matchType: null, zdOrgId: null,
    category: null, competitorName: null, summary: null,
    confidence: null, reasoning: null,
    supportingTicketIds: [], ticketSubjects: [], ticketDates: [],
    csat: null, status: 'done', error: null,
    // Dual-source classification: aiCategory = Gemini's read of Zendesk tickets;
    // chargeover.category = ops-recorded reason in ChargeOver subscription.custom_3.
    // `category` is the primary answer displayed to ops (ChargeOver if set, else AI).
    aiCategory: null, chargeover: null, primarySource: null, agreement: 'none',
    zdSubdomain: process.env.ZENDESK_SUBDOMAIN || '',
  };

  try {
    const explicitTicketIds = parseTicketIdsFromRow(req.body);
    const ticketMap = new Map();
    console.log(`[auditor:lookup] "${row.accountName || row.customerEmail || row.emailDomain}" — explicitIds: [${explicitTicketIds.join(', ')}]`);

    // ── Step 1: ChargeOver first (identity source of truth) ────────────────
    // Run this BEFORE matching Zendesk so the canonical email + company
    // seed the Zendesk lookup. Zendesk has data-entry noise (users pointing
    // at the wrong org, names like "Sawaya Law Firm (Brad)" that don't match
    // clean firm names, etc.) — ChargeOver's billing record is authoritative.
    const chargeover = await enrichWithChargeover({
      email: row.customerEmail || null,
      domain: row.emailDomain || null,
      company: row.accountName || row.orgName || null,
      tenant: row.chargeoverTenant,
    }).catch(() => null);
    baseResult.chargeover = chargeover;
    if (chargeover) {
      console.log(`[auditor:lookup] chargeover hit → ${chargeover.tenant} id=${chargeover.customerId} co=${chargeover.company} email=${chargeover.email} canceledAt=${chargeover.canceledAt} custom_3=${chargeover.categoryRaw || '(blank)'}`);
    }

    // Build the row we hand to matchCustomer, augmented with ChargeOver's
    // canonical identity when ChargeOver found the customer. Original inputs
    // still win when both are set — ops's typed input is intent.
    const matchInput = {
      ...row,
      customerEmail: row.customerEmail || chargeover?.email || '',
      emailDomain:   row.emailDomain   || (chargeover?.email ? chargeover.email.split('@')[1]?.toLowerCase() : '') || '',
      accountName:   row.accountName   || chargeover?.company || '',
    };

    let match = null;
    if (ticketMap.size > 0) {
      // Placeholder — the explicit-ticket-ID branch is set later when tickets are actually fetched
    }

    for (const tid of explicitTicketIds) {
      const t = await fetchTicketById(tid);
      if (t) ticketMap.set(t.id, t);
    }

    if (ticketMap.size > 0) {
      baseResult.matchedOrg = chargeover?.company || row.accountName || row.orgName || 'Unknown';
      baseResult.matchConfidence = 'High';
      baseResult.matchType = 'noteTicketId';
    } else {
      match = await matchCustomer(matchInput);
      console.log(`[auditor:lookup] match → ${match ? `org:${match.zdOrgName} source:${match.matchType} score:${match.matchScore} conf:${match.matchConfidence} userIds:[${match.zdUserIds?.join(',')}]` : 'null'}`);
      if (!match) {
        // If ChargeOver knew the customer but Zendesk couldn't match, we still
        // return the ChargeOver record — ops sees "confirmed cancelled per
        // ChargeOver, no Zendesk tickets to analyze" rather than a bald no_match.
        if (chargeover) {
          const aiFallback = chargeover.category || null;
          const primaryCategory = chargeover.category || 'Unknown / Unspecified';
          return res.json({
            ...baseResult,
            matchedOrg: chargeover.company,
            matchConfidence: 'chargeover',
            matchType: 'chargeover',
            category: primaryCategory,
            aiCategory: null,
            primarySource: chargeover.category ? 'chargeover' : null,
            agreement: chargeover.category ? 'chargeover-only' : 'none',
            estimatedCancellationDate: chargeover.canceledAt || null,
            exitDateSource: chargeover.canceledAt ? 'chargeover' : null,
            summary: 'Confirmed cancelled per ChargeOver, but no Zendesk match found for ticket analysis.',
            confidence: 'Medium',
            reasoning: 'ChargeOver identity resolved but Zendesk lookup returned no confident match.',
            status: 'done',
          });
        }
        return res.json({ ...baseResult, status: 'no_match' });
      }

      baseResult.matchedOrg = match.zdOrgName;
      baseResult.matchConfidence = match.matchConfidence;
      baseResult.matchType = match.matchType;
      baseResult.zdOrgId = match.zdOrgId || null;

      // Fetch more tickets than batch mode to get better CSAT coverage
      for (const t of await getRecentSolvedTickets(match, 15)) {
        if (!ticketMap.has(t.id)) ticketMap.set(t.id, t);
      }
      for (const t of await getCancellationKeywordTickets(match)) {
        if (!ticketMap.has(t.id)) ticketMap.set(t.id, t);
      }
      if (ticketMap.size < 3) {
        for (const t of await getRecentSolvedTickets(match, 25)) {
          if (!ticketMap.has(t.id)) ticketMap.set(t.id, t);
        }
      }
    }

    let tickets = Array.from(ticketMap.values());
    if (tickets.length === 0) {
      return res.json({ ...baseResult, category: 'Unknown / Unspecified', summary: 'No tickets found in Zendesk for this customer.', confidence: 'Low', reasoning: 'No ticket data available.', status: 'done' });
    }

    // Apply lookback filter — but only when no explicit ticket IDs were given.
    // Explicit IDs in the request mean the caller already chose the tickets.
    const lookbackDays = parseInt(req.body.lookbackDays, 10) || null;
    const lookbackCutoff = lookbackDays ? new Date(Date.now() - lookbackDays * 24 * 60 * 60 * 1000) : null;
    if (lookbackCutoff && explicitTicketIds.length === 0) {
      tickets = tickets.filter(t => t.created_at && new Date(t.created_at) >= lookbackCutoff);
      if (tickets.length === 0) {
        return res.json({ ...baseResult, category: 'Unknown / Unspecified', summary: `No tickets found within the selected time window. This customer may have cancelled outside this period.`, confidence: 'Low', reasoning: 'All tickets predated the lookback window.', status: 'done' });
      }
    }

    // ChargeOver window: when we know the authoritative cancellation date,
    // narrow the ticket set to ±60 days around it so Gemini isn't reading
    // year-old support tickets as evidence of a recent cancellation.
    if (chargeover?.canceledAt && explicitTicketIds.length === 0) {
      const co_date = new Date(chargeover.canceledAt + 'T00:00:00');
      const before = new Date(co_date); before.setDate(before.getDate() - 60);
      const after  = new Date(co_date); after.setDate(after.getDate() + 60);
      const narrowed = tickets.filter(t => {
        if (!t.created_at) return false;
        const d = new Date(t.created_at);
        return d >= before && d <= after;
      });
      // Only apply if it leaves us with at least one ticket — otherwise trust
      // the broader set (customer may have cancelled long after last ticket).
      if (narrowed.length > 0) tickets = narrowed;
    }

    baseResult.ticketSubjects = tickets.map(t => t.subject || '');
    baseResult.ticketDates = tickets.map(t => t.created_at?.slice(0, 10) || '');
    baseResult.ticketCount = tickets.length;

    // ── CSAT pulse ──────────────────────────────────────────────────────────────
    const rated = tickets.filter(t => t.satisfactionRating && t.satisfactionRating.score !== 'unoffered');
    const csatGood = rated.filter(t => t.satisfactionRating.score === 'good').length;
    const csatBad  = rated.filter(t => t.satisfactionRating.score === 'bad').length;
    // sorted desc by date, so rated[0] is the most recent rated ticket
    const last = rated.sort((a, b) => new Date(b.created_at) - new Date(a.created_at))[0];
    baseResult.csat = {
      total: rated.length,
      good: csatGood,
      bad: csatBad,
      pct: rated.length > 0 ? Math.round((csatGood / rated.length) * 100) : null,
      lastScore: last?.satisfactionRating?.score || null,
      lastComment: last?.satisfactionRating?.comment || null,
      lastDate: last?.created_at?.slice(0, 10) || null,
    };

    // Gemini analysis (ChargeOver already ran up front as the identity source).
    const analysis = await runAnalysis(row, tickets, lookbackCutoff);

    const sortedLookup = tickets.slice().sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
    const latestLookup = sortedLookup[0];
    // Exit date preference: ChargeOver's canceled_at (authoritative) > AI-extracted > last ticket.
    // Stale CO guard: some customers cancelled years ago, came back, and cancelled again —
    // CO retains the original canceledAt. If the latest ticket is >90 days newer than CO's
    // canceledAt, treat CO as stale and fall through to AI/ticket.
    const latestLookupMs = latestLookup?.created_at ? new Date(latestLookup.created_at).getTime() : null;
    const coLookupMs = chargeover?.canceledAt ? new Date(chargeover.canceledAt + 'T00:00:00').getTime() : null;
    const coCanceledAtIsStale = latestLookupMs != null && coLookupMs != null && (latestLookupMs - coLookupMs) > 90 * 24 * 60 * 60 * 1000;
    let exitDate = null;
    let exitDateSource = null;
    if (chargeover?.canceledAt && !coCanceledAtIsStale) {
      exitDate = chargeover.canceledAt;
      exitDateSource = 'chargeover';
    } else if (analysis.estimatedCancellationDate) {
      exitDate = analysis.estimatedCancellationDate;
      exitDateSource = 'explicit';
      if (lookbackCutoff && new Date(exitDate + 'T00:00:00') < lookbackCutoff) {
        exitDate = latestLookup?.created_at?.slice(0, 10) || null;
        exitDateSource = exitDate ? 'last_ticket' : null;
      }
    } else {
      exitDate = latestLookup?.created_at?.slice(0, 10) || null;
      exitDateSource = exitDate ? 'last_ticket' : null;
    }

    // Reconcile primary category: ChargeOver custom_3 wins when set, AI fills gaps.
    const aiCategory = analysis.category || null;
    const coCategory = chargeover?.category || null;
    const primarySource = coCategory ? 'chargeover' : (aiCategory ? 'ai' : null);
    const primaryCategory = coCategory || aiCategory || null;
    const agreement = computeAuditAgreement(coCategory, aiCategory);

    return res.json({
      ...baseResult,
      category: primaryCategory,
      aiCategory,
      chargeover,
      primarySource,
      agreement,
      competitorName: analysis.competitorName || null,
      summary: analysis.summary,
      confidence: analysis.confidence,
      reasoning: analysis.reasoning,
      estimatedCancellationDate: exitDate,
      exitDateSource,
      supportingTicketIds: analysis.supporting_ticket_ids || [],
      analysisMethod: analysis.analysisMethod || 'ai',
      status: 'done',
    });
  } catch (err) {
    console.error(`[auditor:lookup] error: ${err.message}`);
    return res.status(500).json({ ...baseResult, status: 'error', error: err.message });
  }
});

// ── Farewell Insights ────────────────────────────────────────────────────────
// Aggregate widget: cancellation reasons this-period vs last-period, plus a
// short Gemini narrative. Primary "ChargeOver" source queries CO directly
// (cheap; custom_3 IS the categorization). AI/Agree sources read the cache
// written by scripts/farewell-chargeover-batch.js.

const FAREWELL_CACHE_FILE = path.join(__dirname, 'farewell-cache.json');

function loadFarewellCache() {
  try {
    return JSON.parse(fs.readFileSync(FAREWELL_CACHE_FILE, 'utf8'));
  } catch { return null; }
}

// Group cancellation rows by category. `key` picks which category to count on
// each row (coCategoryRaw / aiCategory / primary). Rows where both sources
// were blank land in "Not yet reviewed" (a separate bucket from
// "Unknown / Unspecified" so ops can see the un-reviewed queue growing).
function bucketByCategory(rows, keyFn) {
  const buckets = new Map();
  let notYetReviewed = 0;
  for (const r of rows) {
    const cat = keyFn(r);
    if (cat === null) { notYetReviewed++; continue; }
    const key = cat || 'Unknown / Unspecified';
    buckets.set(key, (buckets.get(key) || 0) + 1);
  }
  return { buckets, notYetReviewed };
}

function categoryArray(buckets, notYetReviewed, total) {
  const out = [...buckets.entries()]
    .map(([category, count]) => ({ category, count, pct: total > 0 ? Math.round((count / total) * 1000) / 10 : 0 }))
    .sort((a, b) => b.count - a.count);
  if (notYetReviewed > 0) {
    out.push({ category: 'Not yet reviewed', count: notYetReviewed, pct: total > 0 ? Math.round((notYetReviewed / total) * 1000) / 10 : 0 });
  }
  return out;
}

// Pull cancellations directly from ChargeOver for a date range (both tenants
// by default). Used for the primary "ChargeOver" source view where no cache
// is needed. Returns cache-shaped rows.
async function fetchChargeoverCancellationsInRange({ from, to, tenants }) {
  const wanted = tenants && tenants.length ? tenants : ['AL', 'RS'];
  const results = [];
  for (const t of wanted) {
    const cfg = CHARGEOVER_TENANTS[t];
    if (!cfg?.auth) continue;
    let offset = 0;
    const pageSize = 100;
    while (true) {
      let batch;
      try {
        batch = await chargeoverGet(t, '/package', {
          where: 'package_status_str:EQUALS:canceled-manual',
          order: 'cancel_datetime:desc',
          limit: pageSize,
          offset,
        }) || [];
      } catch (e) { break; }
      if (!batch.length) break;
      let hitBelow = false;
      for (const s of batch) {
        if (!s.cancel_datetime) continue;
        const canceledAt = s.cancel_datetime.slice(0, 10);
        if (canceledAt < from) { hitBelow = true; continue; }
        if (canceledAt > to)   continue;
        results.push({
          tenant: t,
          customerId: s.customer_id,
          canceledAt,
          coCategoryRaw: s.custom_3 || null,
          coCategory: normalizeChargeoverCategory(s.custom_3),
          coSecondary: normalizeChargeoverCategory(s.custom_4),
          coQualitySubcat: normalizeChargeoverQualitySubcat(s.custom_6),
        });
      }
      offset += pageSize;
      if (hitBelow || batch.length < pageSize) break;
      if (offset > 3000) break; // safety
    }
  }
  return results;
}

// Rehydrate customer companies for a set of cache-shaped rows (best-effort;
// used for drilldown). Small batches per tenant to keep it snappy.
async function hydrateCancellationCompanies(rows) {
  const byTenant = new Map();
  for (const r of rows) {
    if (!byTenant.has(r.tenant)) byTenant.set(r.tenant, new Set());
    byTenant.get(r.tenant).add(r.customerId);
  }
  const companyByKey = new Map();
  for (const [tenant, ids] of byTenant) {
    const cfg = CHARGEOVER_TENANTS[tenant];
    if (!cfg?.auth) continue;
    const arr = [...ids];
    for (let i = 0; i < arr.length; i += 10) {
      await Promise.all(arr.slice(i, i + 10).map(async id => {
        try {
          const r = await chargeoverGet(tenant, `/customer/${id}`);
          const c = Array.isArray(r) ? r[0] : r;
          if (c) companyByKey.set(`${tenant}:${id}`, c.company || null);
        } catch (e) { /* skip */ }
      }));
    }
  }
  for (const r of rows) r.company = companyByKey.get(`${r.tenant}:${r.customerId}`) || null;
  return rows;
}

// ─── Outstanding balances — sourced from Monday "Daily Declines" board ───────
// Ops manages collections on the "Daily Declines" Monday board (8265660040),
// not directly in ChargeOver — so the board is the source of truth for what's
// actually being worked. ChargeOver's `active-overdue` package status misses
// accounts that were suspended, cancelled, or have prior-cycle balances but
// aren't currently overdue on the active package. Balance/tenant/status columns
// on the board are hand-maintained; we exclude rows already marked "Paid".
const DAILY_DECLINES_BOARD_ID = '8265660040';
const DAILY_DECLINES_COLS = {
  balance:      'numbers_mkm9wp6z',
  company:      'company_mkm92cpy',
  status:       'status_mkm9kp4v',
  contact:      'contact_mkm9ygh7',
  email:        'email_mkt4kngd',
  phone:        'phone_mkm9n762',
  paymentLink:  'link_mkmagxyg',
  weekOf:       'date_mknapcya',
};
const DAILY_DECLINES_TENANTS = ['AL', 'RS', 'ARE', 'TS'];
// Rows with a blank or unrecognized Company column land here instead of being
// silently dropped from the total — ops needs to see them so they can tag them.
const DAILY_DECLINES_UNTAGGED = 'UNTAGGED';
const DAILY_DECLINES_ALL_BUCKETS = [...DAILY_DECLINES_TENANTS, DAILY_DECLINES_UNTAGGED];
const DAILY_DECLINES_EXCLUDED_STATUSES = new Set(['paid']);

async function fetchDailyDeclinesOutstanding() {
  const apiKey = process.env.MONDAY_API_KEY;
  if (!apiKey) throw new Error('MONDAY_API_KEY not configured');

  const headers = { Authorization: apiKey, 'Content-Type': 'application/json' };
  const colIds = Object.values(DAILY_DECLINES_COLS).map(id => `"${id}"`).join(',');
  const itemFields = `id name column_values(ids:[${colIds}]) { id text value }`;

  const items = [];
  let cursor = null;
  do {
    const query = cursor
      ? `query { next_items_page(limit:200, cursor:"${cursor}") { cursor items { ${itemFields} } } }`
      : `query { boards(ids:[${DAILY_DECLINES_BOARD_ID}]) { items_page(limit:200) { cursor items { ${itemFields} } } } }`;
    const r = await axios.post('https://api.monday.com/v2', { query }, { headers });
    if (r.data?.errors) throw new Error(r.data.errors[0]?.message || 'Monday query failed');
    const page = cursor ? r.data?.data?.next_items_page : r.data?.data?.boards?.[0]?.items_page;
    items.push(...(page?.items || []));
    cursor = page?.cursor || null;
  } while (cursor);

  const buckets = {};
  for (const t of DAILY_DECLINES_ALL_BUCKETS) {
    buckets[t] = { count: 0, totalOverdue: 0, customers: [], configured: true };
  }

  const todayMs = Date.now();
  for (const item of items) {
    const cv = Object.fromEntries(item.column_values.map(c => [c.id, c]));
    const status = cv[DAILY_DECLINES_COLS.status]?.text || '';
    if (DAILY_DECLINES_EXCLUDED_STATUSES.has(status.toLowerCase())) continue;

    const companyText = cv[DAILY_DECLINES_COLS.company]?.text || '';
    const bucket = DAILY_DECLINES_TENANTS.includes(companyText)
      ? companyText
      : DAILY_DECLINES_UNTAGGED;

    const amountOverdue = parseFloat(cv[DAILY_DECLINES_COLS.balance]?.text || '0') || 0;
    if (amountOverdue <= 0) continue;

    const weekOfText = cv[DAILY_DECLINES_COLS.weekOf]?.text || '';
    let daysOverdue = null;
    if (weekOfText) {
      const wkMs = new Date(weekOfText + 'T00:00:00').getTime();
      if (!Number.isNaN(wkMs)) daysOverdue = Math.max(0, Math.floor((todayMs - wkMs) / 86400000));
    }

    // Payment link column value is JSON: {"url":"...","text":"..."}; text
    // column returns the display text. Prefer the link URL for pulse target.
    let paymentUrl = null;
    try {
      const raw = cv[DAILY_DECLINES_COLS.paymentLink]?.value;
      if (raw) paymentUrl = JSON.parse(raw)?.url || null;
    } catch { /* ignore */ }

    buckets[bucket].customers.push({
      customerId:    item.id,
      company:       item.name || null,
      email:         cv[DAILY_DECLINES_COLS.email]?.text || null,
      admin:         cv[DAILY_DECLINES_COLS.contact]?.text || null,
      phone:         cv[DAILY_DECLINES_COLS.phone]?.text || null,
      daysOverdue,
      amountOverdue,
      status,
      planTier:      null,
      companyRaw:    bucket === DAILY_DECLINES_UNTAGGED ? (companyText || null) : null,
      url:           paymentUrl || `https://answeringlegal-unit.monday.com/boards/${DAILY_DECLINES_BOARD_ID}/pulses/${item.id}`,
    });
    buckets[bucket].count += 1;
    buckets[bucket].totalOverdue += amountOverdue;
  }

  for (const t of DAILY_DECLINES_ALL_BUCKETS) {
    buckets[t].customers.sort((a, b) => (b.amountOverdue || 0) - (a.amountOverdue || 0));
  }

  const combined = {
    count:        DAILY_DECLINES_ALL_BUCKETS.reduce((s, t) => s + buckets[t].count, 0),
    totalOverdue: DAILY_DECLINES_ALL_BUCKETS.reduce((s, t) => s + buckets[t].totalOverdue, 0),
  };

  return {
    ...buckets,
    combined,
    source: 'monday:daily-declines',
    boardId: DAILY_DECLINES_BOARD_ID,
    generatedAt: new Date().toISOString(),
  };
}

const outstandingCache = { data: null, expires: 0 };

async function getCachedOutstanding() {
  if (outstandingCache.data && outstandingCache.expires > Date.now()) return outstandingCache.data;
  const payload = await fetchDailyDeclinesOutstanding();
  outstandingCache.data    = payload;
  outstandingCache.expires = Date.now() + 60_000;
  return payload;
}

app.get('/api/outstanding', tvOrRole('super_admin', 'call_center_ops', 'zendesk_auditor'), async (req, res) => {
  try {
    res.json(await getCachedOutstanding());
  } catch (e) {
    console.error('[outstanding]', e.message);
    res.status(500).json({ error: e.message });
  }
});

// Legacy alias — kept so any older TV sessions / cached clients keep working.
// Same Monday-sourced payload as /api/outstanding.
app.get('/api/chargeover/outstanding', tvOrRole('super_admin', 'call_center_ops', 'zendesk_auditor'), async (req, res) => {
  try {
    res.json(await getCachedOutstanding());
  } catch (e) {
    console.error('[chargeover-outstanding]', e.message);
    res.status(500).json({ error: e.message });
  }
});

// GET /api/farewell-insights
//   ?from=YYYY-MM-DD&to=YYYY-MM-DD
//   &compareFrom=YYYY-MM-DD&compareTo=YYYY-MM-DD
//   &tenant=AL|RS|BOTH   (default BOTH)
//   &source=chargeover|ai|agree   (default chargeover)
//   &drilldown=<category>   (optional — return customer list for that bucket)
app.get('/api/farewell-insights', requireRole('super_admin', 'call_center_ops', 'zendesk_auditor'), async (req, res) => {
  try {
    const from        = String(req.query.from || '').slice(0, 10);
    const to          = String(req.query.to || '').slice(0, 10);
    const compareFrom = String(req.query.compareFrom || '').slice(0, 10);
    const compareTo   = String(req.query.compareTo   || '').slice(0, 10);
    const tenantRaw   = String(req.query.tenant || 'BOTH').toUpperCase();
    const tenants     = tenantRaw === 'BOTH' ? ['AL', 'RS'] : (['AL', 'RS'].includes(tenantRaw) ? [tenantRaw] : ['AL', 'RS']);
    const source      = ['chargeover', 'ai', 'agree'].includes(req.query.source) ? req.query.source : 'chargeover';
    const drilldown   = String(req.query.drilldown || '');

    if (!from || !to) return res.status(400).json({ error: 'from and to required (YYYY-MM-DD)' });

    let currentRows = [];
    let compareRows = [];
    let cacheAgeMs  = null;

    if (source === 'chargeover') {
      // Live from ChargeOver — always fresh, no cache required.
      currentRows = await fetchChargeoverCancellationsInRange({ from, to, tenants });
      if (compareFrom && compareTo) {
        compareRows = await fetchChargeoverCancellationsInRange({ from: compareFrom, to: compareTo, tenants });
      }
    } else {
      // AI or Agree — needs the cache.
      const cache = loadFarewellCache();
      if (!cache) return res.status(503).json({ error: 'AI cache not populated yet. Run the batch script to build it.' });
      cacheAgeMs = Date.now() - new Date(cache.generatedAt).getTime();
      const filter = (r) => tenants.includes(r.tenant);
      const inRange = (r, a, b) => r.canceledAt >= a && r.canceledAt <= b;
      currentRows = (cache.rows || []).filter(r => filter(r) && inRange(r, from, to));
      if (compareFrom && compareTo) {
        compareRows = (cache.rows || []).filter(r => filter(r) && inRange(r, compareFrom, compareTo));
      }
    }

    // Row → category picker per source
    const keyFn = source === 'chargeover'
      ? (r) => r.coCategory ?? null                                            // null = not-yet-reviewed
      : source === 'ai'
        ? (r) => r.aiCategory && r.aiCategory !== 'Unknown / Unspecified' ? r.aiCategory : (r.coCategory ? null : null)
        : (r) => (r.agreement === 'agree' && r.coCategory) ? r.coCategory : null;  // agree: only rows where sources match

    const cur = bucketByCategory(currentRows, keyFn);
    const cmp = bucketByCategory(compareRows, keyFn);

    const current = {
      range: { from, to },
      total: currentRows.length,
      byCategory: categoryArray(cur.buckets, cur.notYetReviewed, currentRows.length),
    };
    const compare = compareFrom && compareTo ? {
      range: { from: compareFrom, to: compareTo },
      total: compareRows.length,
      byCategory: categoryArray(cmp.buckets, cmp.notYetReviewed, compareRows.length),
    } : null;

    // Deltas — one row per category present in either period
    let deltas = null;
    if (compare) {
      const all = new Set([...current.byCategory.map(x => x.category), ...compare.byCategory.map(x => x.category)]);
      deltas = [...all].map(cat => {
        const c = current.byCategory.find(x => x.category === cat)?.count || 0;
        const p = compare.byCategory.find(x => x.category === cat)?.count || 0;
        return { category: cat, current: c, compare: p, delta: c - p };
      }).sort((a, b) => Math.max(b.current, b.compare) - Math.max(a.current, a.compare));
    }

    // Optional drilldown: rehydrate company names for the drilldown category
    let drilldownRows = null;
    if (drilldown) {
      const matches = currentRows.filter(r => (keyFn(r) === drilldown) || (drilldown === 'Not yet reviewed' && keyFn(r) === null));
      await hydrateCancellationCompanies(matches);
      drilldownRows = matches.map(r => ({
        tenant: r.tenant,
        customerId: r.customerId,
        company: r.company || `(id ${r.customerId})`,
        canceledAt: r.canceledAt,
        coCategoryRaw: r.coCategoryRaw,
        aiCategory: r.aiCategory,
        agreement: r.agreement,
      }));
    }

    // Disagreement count (only meaningful when we have the AI cache)
    let disagreements = null;
    if (source !== 'chargeover' || loadFarewellCache()) {
      const cache = loadFarewellCache();
      if (cache) {
        disagreements = (cache.rows || []).filter(r =>
          tenants.includes(r.tenant) && r.canceledAt >= from && r.canceledAt <= to && r.agreement === 'disagree'
        ).length;
      }
    }

    res.json({
      source,
      tenants,
      current,
      compare,
      deltas,
      disagreements,
      drilldown: drilldownRows,
      cacheAgeMs,
    });
  } catch (e) {
    console.error('[farewell-insights] error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// POST /api/farewell-insights/narrative — Gemini 2-sentence summary
app.post('/api/farewell-insights/narrative', requireRole('super_admin', 'call_center_ops', 'zendesk_auditor'), async (req, res) => {
  try {
    if (!process.env.GEMINI_API_KEY) return res.status(503).json({ error: 'Gemini not configured' });
    const { current, compare, deltas, disagreements, source } = req.body || {};
    if (!current) return res.status(400).json({ error: 'current payload required' });

    const bullets = (deltas || []).slice(0, 8).map(d => `- ${d.category}: ${d.current} (vs ${d.compare}, ${d.delta >= 0 ? '+' : ''}${d.delta})`).join('\n');
    const prompt = `You are a retention analyst. Write TWO concise sentences summarizing the cancellation trend below. Highlight the biggest movement, notable increases, and — if the delta is small — say so plainly. Do not restate raw numbers unless they add signal.

Source: ${source} (${source === 'chargeover' ? 'ops-recorded categories' : source === 'ai' ? 'AI-inferred from Zendesk tickets' : 'only cancellations where CO and AI agree'})
Current period: ${current.range.from} to ${current.range.to}, ${current.total} cancellations
${compare ? `Prior period: ${compare.range.from} to ${compare.range.to}, ${compare.total} cancellations` : ''}
${disagreements != null ? `Disagreements between CO and AI this period: ${disagreements}` : ''}

Category breakdown:
${bullets}

Write just the two sentences, no preamble.`;

    const r = await axios.post(
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent',
      {
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: { maxOutputTokens: 200, temperature: 0.2, thinkingConfig: { thinkingBudget: 0 } },
      },
      { headers: { 'X-goog-api-key': process.env.GEMINI_API_KEY, 'Content-Type': 'application/json' }, timeout: 15000 }
    );
    const text = (r.data?.candidates?.[0]?.content?.parts?.[0]?.text || '').trim();
    res.json({ narrative: text });
  } catch (e) {
    console.error('[farewell-insights:narrative] error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/zendesk-auditor/run', requireRole('super_admin', 'call_center_ops', 'zendesk_auditor'), auditorUpload.single('file'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file uploaded' });

  let rows;
  try {
    const wb = XLSX.read(req.file.buffer, { type: 'buffer' });
    const ws = wb.Sheets[wb.SheetNames[0]];
    rows = XLSX.utils.sheet_to_json(ws, { defval: '' });
  } catch (e) {
    return res.status(400).json({ error: 'Failed to parse file: ' + e.message });
  }

  if (!rows || rows.length === 0) return res.status(400).json({ error: 'Spreadsheet is empty or could not be parsed' });

  const lookbackDays = parseInt(req.body.lookbackDays, 10) || null;
  const jobId = Date.now().toString(36);
  auditorJobs.set(jobId, { status: 'running', results: [], total: rows.length, done: 0, error: null, lookbackDays: lookbackDays || null });

  // Fire and forget — results stream via SSE
  runAuditJob(jobId, rows).catch(err => {
    const job = auditorJobs.get(jobId);
    if (job) { job.status = 'error'; job.error = err.message; }
  });

  res.json({ jobId, total: rows.length });
});

app.get('/api/zendesk-auditor/stream/:jobId', requireRole('super_admin', 'call_center_ops', 'zendesk_auditor'), (req, res) => {
  const { jobId } = req.params;
  const job = auditorJobs.get(jobId);
  if (!job) return res.status(404).json({ error: 'Job not found' });

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  let sentCount = 0;

  const interval = setInterval(() => {
    const current = auditorJobs.get(jobId);
    if (!current) { clearInterval(interval); res.end(); return; }

    // Send any new results
    while (sentCount < current.results.length) {
      const result = current.results[sentCount];
      res.write(`data: ${JSON.stringify({ type: 'result', result, done: current.done, total: current.total })}\n\n`);
      sentCount++;
    }

    // Also send progress even if no new result
    res.write(`data: ${JSON.stringify({ type: 'progress', done: current.done, total: current.total, status: current.status })}\n\n`);

    if (current.status === 'done' || current.status === 'error') {
      res.write(`data: ${JSON.stringify({ type: 'done', done: current.done, total: current.total, status: current.status, error: current.error })}\n\n`);
      clearInterval(interval);
      res.end();
    }
  }, 800);

  req.on('close', () => clearInterval(interval));
});

app.get('/api/zendesk-auditor/results/:jobId', requireRole('super_admin', 'call_center_ops', 'zendesk_auditor'), (req, res) => {
  const { jobId } = req.params;
  const job = auditorJobs.get(jobId);
  if (!job) return res.status(404).json({ error: 'Job not found' });
  res.json(job);
});

// ─── Mitel 3300 Leaderboard ──────────────────────────────────────────────────
// Import + browse "Agent Group Performance by Agent" reports exported from MiCC.
const mitelLeaderboardUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } });

// List all imported snapshots (lightweight — no agent rows)
app.get('/api/mitel-leaderboard', requireAuth, (req, res) => {
  res.json({ snapshots: mitelLeaderboard.listSnapshots() });
});

// Aggregate snapshots whose period falls in [from, to] into one per-agent view.
// Dates are ISO yyyy-mm-dd (omit for "all time").
app.get('/api/mitel-leaderboard/aggregate', requireAuth, (req, res) => {
  const { from, to } = req.query;
  res.json(mitelLeaderboard.aggregate({ from, to }));
});

// Per-agent history — every row for one extension across all snapshots.
app.get('/api/mitel-leaderboard/agent/:reportingId', requireAuth, (req, res) => {
  res.json(mitelLeaderboard.agentHistory(req.params.reportingId));
});

// Excluded extensions (admins, supervisors, system accounts) — hidden from rankings.
app.get('/api/mitel-leaderboard/exclusions', requireAuth, (req, res) => {
  res.json({ exclusions: mitelLeaderboard.loadExclusions() });
});

app.post('/api/mitel-leaderboard/exclusions', requireRole('super_admin', 'call_center_ops'), (req, res) => {
  const { extension, name, reason } = req.body || {};
  if (!extension) return res.status(400).json({ error: 'extension is required' });
  try {
    const addedBy = req.user?.name || req.user?.email || 'unknown';
    const entry = mitelLeaderboard.addExclusion(extension, { name, reason, addedBy });
    res.json({ ok: true, entry });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.delete('/api/mitel-leaderboard/exclusions/:extension', requireRole('super_admin', 'call_center_ops'), (req, res) => {
  const ok = mitelLeaderboard.removeExclusion(req.params.extension);
  if (!ok) return res.status(404).json({ error: 'Exclusion not found' });
  res.json({ ok: true });
});

// Fetch a single snapshot with full agent rows
app.get('/api/mitel-leaderboard/:id', requireAuth, (req, res) => {
  const snap = mitelLeaderboard.getSnapshot(req.params.id);
  if (!snap) return res.status(404).json({ error: 'Snapshot not found' });
  res.json(snap);
});

// Import a new report — accepts either raw text in the JSON body or a multipart file upload.
// requireRole gates writes: only ops/admin can import or delete.
app.post(
  '/api/mitel-leaderboard/import',
  requireRole('super_admin', 'call_center_ops'),
  mitelLeaderboardUpload.single('file'),
  (req, res) => {
    let raw = '';
    if (req.file)             raw = req.file.buffer.toString('utf8');
    else if (req.body?.text)  raw = String(req.body.text);
    console.log(`[mitel-leaderboard] import: file=${!!req.file} text-len=${req.body?.text?.length || 0} raw-len=${raw.length}`);
    if (!raw.trim()) return res.status(400).json({ error: 'No report content provided' });

    try {
      const parsed = mitelLeaderboard.parseReport(raw);
      const importedBy = req.user?.name || req.user?.email || 'unknown';
      const saved = mitelLeaderboard.saveSnapshot(parsed, importedBy);
      res.json({ ok: true, snapshot: { id: saved.id, periodLine: saved.periodLine, agentCount: saved.agents.length } });
    } catch (err) {
      console.error('Mitel leaderboard import error:', err.message);
      res.status(400).json({ error: 'Failed to parse report', details: err.message });
    }
  }
);

app.delete('/api/mitel-leaderboard/:id', requireRole('super_admin', 'call_center_ops'), (req, res) => {
  const ok = mitelLeaderboard.deleteSnapshot(req.params.id);
  if (!ok) return res.status(404).json({ error: 'Snapshot not found' });
  res.json({ ok: true });
});

// ─── The Rob-osetta Stone — handwriting → clean text ─────────────────────────
// Deciphers a handwritten note (phone photo or PDF scan) into typed, cleaned-up
// text. Uses Gemini vision (handles images AND PDFs natively, long context for
// the glossary), falling back to OpenAI GPT-4o for images if GEMINI_API_KEY
// isn't set. OpenAI cannot process PDFs — those require Gemini.
//
// The "glossary" is the trick that replaces training a model: it's a freeform
// note about the writer's quirks (how they form letters/numbers), their common
// abbreviations, and recurring names/terms. It's injected into every request so
// the model has context. Corrections you save get appended and reused.
const SCRIBE_STORE_FILE = path.join(__dirname, 'scriptor-store.json');
// Model is env-overridable so you can upgrade (e.g. gemini-2.5-pro for tougher
// handwriting) without a code change.
const SCRIBE_MODEL = process.env.SCRIPTOR_MODEL || 'gemini-2.5-flash';
const SCRIBE_ROLES = ['super_admin', 'scriptor'];

function loadScribeStore() {
  try { return JSON.parse(fs.readFileSync(SCRIBE_STORE_FILE, 'utf8')); }
  catch { return { glossary: '', corrections: [], updatedAt: null }; }
}
function saveScribeStore(store) {
  store.updatedAt = new Date().toISOString();
  fs.writeFileSync(SCRIBE_STORE_FILE, JSON.stringify(store, null, 2));
}

// Accept images + PDFs, up to 20MB (phone photos can be large).
const scribeUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 20 * 1024 * 1024 } });

function buildScribePrompt(store) {
  const lines = [
    'You are transcribing a handwritten note into clean, typed text.',
    'Transcribe exactly what is written — do not invent, summarize, or omit content.',
    'Fix only obvious spelling/spacing slips and lay it out with sensible paragraphs,',
    'line breaks, and punctuation so it reads naturally. Preserve lists, dates, names,',
    'numbers, and any structure (headings, bullet points) as written.',
    'If the page is a FORM (printed field labels with handwritten answers), output one',
    '"Label: value" per line using the printed labels, and skip fields that are blank.',
    'Group related fields together (e.g. all phone numbers, then the address, then login',
    'details) and put a blank line between each group so it is easy to scan. Ignore text',
    'that is struck through / crossed out. Put margin notes, asides, and instructions at',
    'the end under a "Notes:" heading (one item per line); when ink colors clearly differ,',
    'group those notes by color. Do not use Markdown symbols (#, *, -) — plain text only.',
    'If a word is genuinely illegible, transcribe your best guess and mark it like [?word].',
    'Return ONLY the transcribed text — no preamble, no commentary, no code fences.',
  ];
  if (store.glossary && store.glossary.trim()) {
    lines.push('', 'Reference notes about THIS writer\'s handwriting (use them to resolve ambiguity):', store.glossary.trim());
  }
  const recent = (store.corrections || []).slice(-40);
  if (recent.length) {
    lines.push('', 'Known corrections from past transcriptions (misread → correct):');
    for (const c of recent) lines.push(`- "${c.before}" → "${c.after}"`);
  }
  return lines.join('\n');
}

async function scribeTranscribeGemini(prompt, b64, mime, isPdf) {
  const resp = await axios.post(
    `https://generativelanguage.googleapis.com/v1beta/models/${SCRIBE_MODEL}:generateContent`,
    {
      contents: [{
        parts: [
          { inline_data: { mime_type: isPdf ? 'application/pdf' : mime, data: b64 } },
          { text: prompt },
        ],
      }],
      generationConfig: {
        temperature: 0,
        maxOutputTokens: 4096,
      },
    },
    { headers: { 'X-goog-api-key': process.env.GEMINI_API_KEY, 'Content-Type': 'application/json' }, timeout: 60000 }
  );
  const text = (resp.data?.candidates?.[0]?.content?.parts?.[0]?.text || '').trim();
  return { text, provider: `gemini:${SCRIBE_MODEL}` };
}

async function scribeTranscribeOpenAI(prompt, b64, mime, isPdf) {
  if (isPdf) throw new Error('PDF transcription requires the Gemini provider (set GEMINI_API_KEY). Upload a photo/image instead, or add the Gemini key.');
  const resp = await axios.post(
    'https://api.openai.com/v1/chat/completions',
    {
      model: 'gpt-4o',
      max_tokens: 4096,
      temperature: 0,
      messages: [{ role: 'user', content: [
        { type: 'text', text: prompt },
        { type: 'image_url', image_url: { url: `data:${mime};base64,${b64}` } },
      ] }],
    },
    { headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}`, 'Content-Type': 'application/json' }, timeout: 60000 }
  );
  return { text: (resp.data?.choices?.[0]?.message?.content || '').trim(), provider: 'openai:gpt-4o' };
}

// GET the glossary + saved corrections
app.get('/api/scriptor/glossary', requireRole(...SCRIBE_ROLES), (req, res) => {
  res.json(loadScribeStore());
});

// PUT the glossary text (freeform notes about the writer's handwriting)
app.put('/api/scriptor/glossary', requireRole(...SCRIBE_ROLES), (req, res) => {
  const store = loadScribeStore();
  if (typeof req.body.glossary === 'string') store.glossary = req.body.glossary;
  saveScribeStore(store);
  res.json(store);
});

// POST a correction (misread → correct) — teaches the glossary over time
app.post('/api/scriptor/correction', requireRole(...SCRIBE_ROLES), (req, res) => {
  const { before, after } = req.body || {};
  if (!before || !after) return res.status(400).json({ error: 'before and after are required' });
  const store = loadScribeStore();
  store.corrections = store.corrections || [];
  store.corrections.push({ before: String(before).slice(0, 200), after: String(after).slice(0, 200), at: new Date().toISOString() });
  saveScribeStore(store);
  res.json(store);
});

// POST a file (image or PDF) → cleaned transcription
app.post('/api/scriptor/transcribe', requireRole(...SCRIBE_ROLES), scribeUpload.single('file'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file uploaded.' });
  const mime = req.file.mimetype || '';
  const isPdf = mime === 'application/pdf' || /\.pdf$/i.test(req.file.originalname || '');
  const isImg = /^image\//.test(mime);
  if (!isPdf && !isImg) return res.status(400).json({ error: 'Please upload an image (JPEG/PNG/HEIC) or a PDF.' });

  const b64 = req.file.buffer.toString('base64');
  const prompt = buildScribePrompt(loadScribeStore());
  const hasGemini = !!process.env.GEMINI_API_KEY;
  const hasOpenAI = !!process.env.OPENAI_API_KEY;

  try {
    let result;
    if (hasGemini) {
      try {
        result = await scribeTranscribeGemini(prompt, b64, mime, isPdf);
      } catch (e) {
        if (!hasOpenAI || isPdf) throw e;
        console.warn(`[scribe] Gemini failed (${e.message}), falling back to OpenAI`);
        result = await scribeTranscribeOpenAI(prompt, b64, mime, isPdf);
      }
    } else if (hasOpenAI) {
      result = await scribeTranscribeOpenAI(prompt, b64, mime, isPdf);
    } else {
      return res.status(503).json({ error: 'No vision provider configured. Set GEMINI_API_KEY (recommended) or OPENAI_API_KEY on the server.' });
    }
    if (!result.text) return res.status(502).json({ error: 'The model returned no text. Try a clearer photo or a different provider.' });
    res.json(result);
  } catch (e) {
    const status = e?.response?.status;
    const detail = e?.response?.data?.error?.message || e.message;
    console.error('[scribe] transcribe error:', status || '', detail);
    res.status(502).json({ error: `Transcription failed: ${detail}` });
  }
});

// POST transcription text → downloadable Word (.docx)
app.post('/api/scriptor/docx', requireRole(...SCRIBE_ROLES), async (req, res) => {
  const text = typeof req.body?.text === 'string' ? req.body.text : '';
  if (!text.trim()) return res.status(400).json({ error: 'No text to export.' });
  const title = (req.body?.title || 'Transcription').toString().slice(0, 120);

  try {
    // One paragraph per line; blank lines become spacer paragraphs so the
    // layout of the original note is preserved.
    const bodyParas = text.replace(/\r\n/g, '\n').split('\n').map(line =>
      new Paragraph({
        spacing: { after: 120 },
        children: line.trim() ? [new TextRun(line)] : [],
      })
    );

    const doc = new Document({
      creator: 'Dialed In Dash — The Rob-osetta Stone',
      title,
      sections: [{
        children: [
          new Paragraph({ heading: HeadingLevel.HEADING_1, children: [new TextRun(title)] }),
          new Paragraph({
            spacing: { after: 200 },
            children: [new TextRun({ text: `Transcribed ${new Date().toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' })}`, italics: true, color: '888888', size: 18 })],
          }),
          ...bodyParas,
        ],
      }],
    });

    const buffer = await Packer.toBuffer(doc);
    const safeName = title.replace(/[^\w\-]+/g, '_').replace(/^_+|_+$/g, '') || 'transcription';
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    res.setHeader('Content-Disposition', `attachment; filename="${safeName}.docx"`);
    res.send(buffer);
  } catch (e) {
    console.error('[scribe] docx export error:', e.message);
    res.status(500).json({ error: `Could not build the Word document: ${e.message}` });
  }
});

// ─── Invoice Reconciliation (read-only) ──────────────────────────────────────
const INVOICE_RECONCILIATION_ROLES = ['super_admin', 'call_center_ops', 'billing'];
const invoiceReviewUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 15 * 1024 * 1024, files: 20 },
});
const invoiceReviewJobs = new Map();
const INVOICE_REVIEW_MAX_ROWS = 5000;

function invoiceReviewHeaderKey(value) {
  return String(value || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

function invoiceReviewColumn(headers, aliases) {
  const keys = new Set(aliases.map(invoiceReviewHeaderKey));
  return headers.findIndex(header => keys.has(invoiceReviewHeaderKey(header)));
}

function parseInvoiceReviewDate(value) {
  const text = String(value || '').trim();
  let match = text.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
  let date;
  if (match) date = `${match[1]}-${match[2].padStart(2, '0')}-${match[3].padStart(2, '0')}`;
  match = text.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{2}|\d{4})$/);
  if (!date && match) {
    const year = Number(match[3]) < 100 ? 2000 + Number(match[3]) : Number(match[3]);
    date = `${year}-${match[1].padStart(2, '0')}-${match[2].padStart(2, '0')}`;
  }
  if (!date) return null;
  const [year, month, day] = date.split('-').map(Number);
  const parsed = new Date(Date.UTC(year, month - 1, day));
  return parsed.getUTCFullYear() === year && parsed.getUTCMonth() === month - 1 && parsed.getUTCDate() === day
    ? date
    : null;
}

function invoiceReviewDateFromFileName(filename) {
  const name = path.basename(String(filename || ''));
  const match = name.match(/(?:^|[\s_-])(\d{1,2})[_-](\d{1,2})[_-](\d{4})(?=$|[\s_.-])/);
  if (!match) return null;
  return parseInvoiceReviewDate(`${match[1]}/${match[2]}/${match[3]}`);
}

function parseInvoiceReviewAmount(value) {
  const text = String(value ?? '').trim();
  if (!text) return null;
  const negative = /^\(.*\)$/.test(text);
  const parsed = Number(text.replace(/[,$\s()]/g, ''));
  if (!Number.isFinite(parsed)) return null;
  return Math.round((negative ? -parsed : parsed) * 100) / 100;
}

function invoiceReviewOutlierBounds(values) {
  if (values.length < 4) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const percentile = p => sorted[Math.floor((sorted.length - 1) * p)];
  const q1 = percentile(0.25);
  const q3 = percentile(0.75);
  const spread = q3 - q1;
  if (spread === 0) {
    const median = percentile(0.5);
    return { low: median > 0 ? median / 5 : null, high: median > 0 ? median * 5 : 0 };
  }
  return { low: q1 - 3 * spread, high: q3 + 3 * spread };
}

function invoiceReviewTotal(invoice) {
  for (const key of ['total', 'total_amount', 'amount']) {
    if (invoice?.[key] !== undefined && invoice?.[key] !== null && invoice?.[key] !== '') {
      return parseInvoiceReviewAmount(invoice[key]);
    }
  }
  return null;
}

function invoiceReviewParseFiles(files) {
  const rows = [];
  for (const file of files) {
    if (!/\.csv$/i.test(file.originalname || '')) {
      throw new Error(`${file.originalname || 'An uploaded file'} is not a .csv file.`);
    }
    let sheetRows;
    try {
      const workbook = XLSX.read(file.buffer, { type: 'buffer', raw: false });
      const sheet = workbook.Sheets[workbook.SheetNames[0]];
      sheetRows = sheet ? XLSX.utils.sheet_to_json(sheet, { header: 1, defval: '', raw: false, blankrows: false }) : [];
    } catch (e) {
      throw new Error(`Could not read ${file.originalname}: ${e.message}`);
    }
    if (sheetRows.length < 2) throw new Error(`${file.originalname} has no data rows.`);

    const headers = sheetRows[0].map(value => String(value || '').trim());
    const fileInvoiceDate = invoiceReviewDateFromFileName(file.originalname);
    const columns = {
      customerNumber: invoiceReviewColumn(headers, ['customer number', 'customer #', 'customer id', 'chargeover customer id', 'chargeover customer number', 'co customer id', 'co customer number', 'account number']),
      customerName: invoiceReviewColumn(headers, ['customer name', 'company name', 'company', 'account name', 'client', 'client name', 'customer']),
      invoiceDate: invoiceReviewColumn(headers, ['invoice date', 'date', 'billing date', 'bill date']),
      amount: invoiceReviewColumn(headers, ['invoice', 'invoice amount', 'invoice amount usd', 'amount', 'amount usd', 'invoice total', 'total amount', 'total usd', 'total', 'amount due']),
      tenant: invoiceReviewColumn(headers, ['client type', 'tenant', 'chargeover tenant', 'co tenant']),
    };
    const missingFields = Object.entries(columns).filter(([field, index]) =>
      field !== 'tenant' && field !== 'invoiceDate' && index < 0
    ).map(([field]) => ({
      customerNumber: 'customer number',
      customerName: 'customer name',
      invoiceDate: 'invoice date',
      amount: 'invoice amount',
    }[field]));
    if (columns.invoiceDate < 0 && !fileInvoiceDate) missingFields.push('invoice date (or a date in the filename, e.g. 11_30_2026)');
    if (missingFields.length) {
      throw new Error(`${file.originalname} is missing required column(s): ${missingFields.join(', ')}. Found: ${headers.filter(Boolean).join(', ') || 'no headers'}.`);
    }

    sheetRows.slice(1).forEach((cells, index) => {
      if (!cells.some(value => String(value ?? '').trim())) return;
      const amount = parseInvoiceReviewAmount(cells[columns.amount]);
      const invoiceDate = (columns.invoiceDate >= 0 ? parseInvoiceReviewDate(cells[columns.invoiceDate]) : null) || fileInvoiceDate;
      const customerNumber = String(cells[columns.customerNumber] ?? '').trim();
      const customerName = String(cells[columns.customerName] ?? '').trim();
      const tenantValue = columns.tenant >= 0 ? String(cells[columns.tenant] ?? '').trim().toUpperCase() : '';
      const row = {
        fileName: file.originalname,
        rowNumber: index + 2,
        customerNumber,
        customerName,
        invoiceDate,
        amount,
        tenantHint: ['AL', 'RS'].includes(tenantValue) ? tenantValue : '',
        status: 'invalid-row',
        message: '',
        outlier: false,
        uploadDuplicate: false,
        tenant: null,
        chargeOverCompany: null,
        invoiceId: null,
        invoiceAmount: null,
        invoiceStatus: null,
      };
      if (!customerNumber || !customerName || !invoiceDate || amount === null) {
        const missing = [];
        if (!customerNumber) missing.push('customer number');
        if (!customerName) missing.push('customer name');
        if (!invoiceDate) missing.push('valid invoice date');
        if (amount === null) missing.push('valid amount');
        row.message = `Missing or invalid ${missing.join(', ')}.`;
      } else {
        row.status = 'pending';
      }
      rows.push(row);
    });
  }
  if (!rows.length) throw new Error('No non-empty CSV data rows were found.');
  if (rows.length > INVOICE_REVIEW_MAX_ROWS) {
    throw new Error(`The upload has ${rows.length} rows; the limit is ${INVOICE_REVIEW_MAX_ROWS}. Split the files into smaller batches.`);
  }
  return rows;
}

async function fetchInvoiceReviewInvoices(tenant, customerId, months) {
  const earliestMonth = [...months].sort()[0];
  const out = [];
  let offset = 0;
  const pageSize = 200;
  while (true) {
    const page = await chargeoverGet(tenant, '/invoice', {
      where: `customer_id:EQUALS:${customerId}`,
      expand: 'line_items',
      order: 'date:desc',
      limit: pageSize,
      offset,
    });
    if (!Array.isArray(page) || page.length === 0) break;
    let reachedEarlierMonth = false;
    for (const invoice of page) {
      const date = String(invoice.date || '').slice(0, 10);
      const month = date.slice(0, 7);
      if (month && month < earliestMonth) reachedEarlierMonth = true;
      if (months.has(month)) out.push(invoice);
    }
    if (reachedEarlierMonth || page.length < pageSize) break;
    offset += page.length;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  return out;
}

async function runInvoiceReview(jobId, rows) {
  const job = invoiceReviewJobs.get(jobId);
  if (!job) return;
  try {
    const customersByTenant = {};
    for (const tenant of ['AL', 'RS']) {
      if (!CHARGEOVER_TENANTS[tenant]?.auth) {
        throw new Error(`ChargeOver tenant "${tenant}" is not configured; both tenants are required for an unambiguous review.`);
      }
      const customers = await chargeoverListAll(tenant, '/customer');
      const byNumber = new Map();
      for (const customer of customers) {
        const identifiers = [customer.customer_id, customer.customer_number, customer.number]
          .filter(value => value !== undefined && value !== null && String(value).trim());
        for (const identifier of identifiers) {
          const key = String(identifier).trim();
          const matches = byNumber.get(key) || [];
          if (!matches.some(item => String(item.customer_id) === String(customer.customer_id))) matches.push(customer);
          byNumber.set(key, matches);
        }
      }
      customersByTenant[tenant] = byNumber;
    }

    const duplicateRows = new Map();
    const customerGroups = new Map();
    for (const row of rows) {
      if (row.status !== 'pending') continue;
      const duplicateKey = `${row.tenantHint}|${row.customerNumber}|${normalizeCompanyKey(row.customerName)}|${row.invoiceDate}|${row.amount}`;
      const duplicates = duplicateRows.get(duplicateKey) || [];
      duplicates.push(row);
      duplicateRows.set(duplicateKey, duplicates);

      const candidates = ['AL', 'RS']
        .flatMap(tenant => (customersByTenant[tenant].get(row.customerNumber) || [])
          .map(customer => ({ tenant, customer })));
      if (!candidates.length) {
        row.status = 'customer-not-found';
        row.message = row.tenantHint
          ? `Customer number was not found in the ${row.tenantHint} ChargeOver tenant.`
          : 'Customer number was not found in either ChargeOver tenant.';
        continue;
      }
      const tenantCandidates = row.tenantHint
        ? candidates.filter(candidate => candidate.tenant === row.tenantHint)
        : candidates;
      if (!tenantCandidates.length) {
        row.status = 'customer-not-found';
        row.tenant = row.tenantHint;
        row.chargeOverCompany = candidates.map(candidate => `${candidate.tenant}: ${candidate.customer.company || '(unnamed)'}`).join(' / ');
        row.message = `Customer number exists in ${candidates.map(candidate => candidate.tenant).join(' / ')}, but not in the CSV's ${row.tenantHint} tenant.`;
        continue;
      }
      const exactMatches = candidates.filter(candidate =>
        normalizeCompanyKey(candidate.customer.company || '') === normalizeCompanyKey(row.customerName));
      const selectedCandidates = row.tenantHint
        ? exactMatches.filter(candidate => candidate.tenant === row.tenantHint)
        : exactMatches;
      if (selectedCandidates.length !== 1) {
        row.status = 'customer-name-mismatch';
        row.chargeOverCompany = tenantCandidates.map(candidate => candidate.customer.company || '(unnamed)').join(' / ');
        row.tenant = row.tenantHint || tenantCandidates.map(candidate => candidate.tenant).join(' / ');
        row.message = selectedCandidates.length > 1
          ? 'Customer number and name match multiple ChargeOver customers; tenant is ambiguous.'
          : 'Customer number exists, but the ChargeOver customer name does not match the CSV.';
        continue;
      }
      const { tenant, customer } = selectedCandidates[0];
      row.tenant = tenant;
      row.chargeOverCompany = customer.company || '';
      const groupKey = `${tenant}:${customer.customer_id}`;
      const group = customerGroups.get(groupKey) || { tenant, customerId: String(customer.customer_id), months: new Set(), rows: [] };
      group.months.add(row.invoiceDate.slice(0, 7));
      group.rows.push(row);
      customerGroups.set(groupKey, group);
    }

    for (const duplicates of duplicateRows.values()) {
      if (duplicates.length < 2) continue;
      for (const row of duplicates) {
        row.uploadDuplicate = true;
      }
    }

    const outliersByFile = new Map();
    for (const row of rows) {
      if (row.amount === null) continue;
      const values = outliersByFile.get(row.fileName) || [];
      values.push(row.amount);
      outliersByFile.set(row.fileName, values);
    }
    for (const row of rows) {
      if (row.amount === null) continue;
      const bounds = invoiceReviewOutlierBounds(outliersByFile.get(row.fileName) || []);
      if (bounds && (row.amount < bounds.low || row.amount > bounds.high)) {
        row.outlier = true;
      }
    }

    const groups = [...customerGroups.values()];
    job.total = groups.length;
    job.done = 0;
    const reconcileGroup = async group => {
      let invoices;
      try {
        invoices = await fetchInvoiceReviewInvoices(group.tenant, group.customerId, group.months);
      } catch (e) {
        for (const row of group.rows) {
          if (row.status === 'pending') {
            row.status = 'verification-error';
            row.message = `Could not verify invoices in ChargeOver: ${e.response?.data?.message || e.message}`;
          }
        }
        job.done++;
        return;
      }
      for (const row of group.rows) {
        if (row.status !== 'pending') continue;
        const monthInvoices = invoices.filter(invoice => String(invoice.date || '').slice(0, 7) === row.invoiceDate.slice(0, 7));
        const sameMonth = monthInvoices.filter(invoice => !invoice.is_void && !invoice.void_datetime);
        if (!sameMonth.length) {
          row.status = 'missing';
          row.message = monthInvoices.length
            ? 'Only voided invoices were found for this customer in the invoice month.'
            : 'No invoice was found for this customer in the invoice month.';
          continue;
        }
        const comparable = sameMonth.map(invoice => ({ invoice, amount: invoiceReviewTotal(invoice) }));
        const matches = comparable.filter(item => item.amount !== null && Math.abs(item.amount - row.amount) <= 0.01);
        const selected = matches[0] || comparable[0];
        row.invoiceId = selected.invoice.invoice_id ?? selected.invoice.id ?? null;
        row.invoiceAmount = selected.amount;
        row.invoiceStatus = selected.invoice.invoice_status_str || selected.invoice.status || null;
        if (matches.length > 1) {
          row.status = 'potential-duplicate';
          row.message = `${matches.length} invoices in the same month match this amount within $0.01.`;
        } else if (matches.length === 1) {
          row.status = 'matched';
          row.message = 'One invoice matches the customer, month, and amount (within $0.01).';
        } else if (comparable.length > 1) {
          row.status = 'potential-duplicate';
          row.message = `${comparable.length} invoices exist for this customer in the same month; none matches the CSV amount.`;
        } else if (selected.amount === null) {
          row.status = 'verification-error';
          row.message = 'An invoice exists for this month, but ChargeOver returned no readable invoice total.';
        } else {
          row.status = 'amount-mismatch';
          row.message = 'An invoice exists for this customer and month, but its amount differs by more than $0.01.';
        }
      }
      job.done++;
    };
    let nextGroup = 0;
    const workerCount = Math.min(5, groups.length);
    await Promise.all(Array.from({ length: workerCount }, async () => {
      while (nextGroup < groups.length) {
        const group = groups[nextGroup++];
        await reconcileGroup(group);
      }
    }));

    for (const row of rows) {
      if (row.outlier) {
        row.message = `${row.message ? `${row.message} ` : ''}Amount is a statistical outlier within this CSV.`;
      }
      if (row.uploadDuplicate) {
        row.message = `${row.message ? `${row.message} ` : ''}The same customer, invoice date, and amount appears more than once in the uploaded CSVs.`;
      }
    }

    job.results = rows;
    job.summary = {
      total: rows.length,
      outliers: rows.filter(row => row.outlier).length,
      statuses: rows.reduce((counts, row) => {
        counts[row.status] = (counts[row.status] || 0) + 1;
        return counts;
      }, {}),
    };
    job.status = 'done';
    job.finishedAt = Date.now();
  } catch (e) {
    job.status = 'error';
    job.error = e.message;
    job.finishedAt = Date.now();
  }
}

app.post('/api/invoice-reconciliation/run', requireRole(...INVOICE_RECONCILIATION_ROLES), invoiceReviewUpload.array('files', 20), (req, res) => {
  if (!req.files?.length) return res.status(400).json({ error: 'Select at least one CSV file.' });
  let rows;
  try {
    rows = invoiceReviewParseFiles(req.files);
  } catch (e) {
    return res.status(400).json({ error: e.message });
  }
  const jobId = Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  invoiceReviewJobs.set(jobId, { status: 'running', results: [], summary: null, done: 0, total: 0, startedAt: Date.now(), finishedAt: null });
  runInvoiceReview(jobId, rows);
  const cutoff = Date.now() - 2 * 60 * 60 * 1000;
  for (const [id, job] of invoiceReviewJobs) {
    if ((job.finishedAt || job.startedAt) < cutoff) invoiceReviewJobs.delete(id);
  }
  res.json({ jobId });
});

app.get('/api/invoice-reconciliation/results/:jobId', requireRole(...INVOICE_RECONCILIATION_ROLES), (req, res) => {
  const job = invoiceReviewJobs.get(req.params.jobId);
  if (!job) return res.status(404).json({ error: 'Reconciliation job not found or expired.' });
  res.json({
    status: job.status,
    error: job.error || null,
    done: job.done || 0,
    total: job.total || 0,
    results: job.status === 'done' ? job.results : [],
    summary: job.status === 'done' ? job.summary : null,
  });
});

// ─── Minute Usage vs. Paid Auditor ───────────────────────────────────────────
// Ingest a "Percentage_YYYY-MM-DD.csv" export (multi-section by billing cycle
// and billing category), enrich each row via ChargeOver by COCustomerId, and
// return a paid/unpaid verdict. Client Type column (AL/RS) hints the tenant;
// blank/unknown rows fall back to trying both.
const MINUTE_AUDITOR_ROLES = ['super_admin', 'call_center_ops', 'billing'];
const minuteAuditorUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 15 * 1024 * 1024 } });
const minuteAuditorJobs = new Map();

// Parse one CSV line respecting double quotes ("" = escaped quote inside quoted field)
function parseCsvLine(line) {
  const out = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') { cur += '"'; i++; }
        else inQuotes = false;
      } else cur += ch;
    } else {
      if (ch === '"') inQuotes = true;
      else if (ch === ',') { out.push(cur); cur = ''; }
      else cur += ch;
    }
  }
  out.push(cur);
  return out.map(s => s.trim());
}

// Parse the multi-section Percentage CSV. Emits one flat array of row objects,
// each carrying the billing cycle + billing category context it was found in.
function parsePercentageCsv(text) {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const rows = [];
  let currentCycle = '';
  let currentSection = '';
  let headerFields = null;

  for (const raw of lines) {
    const line = raw.trim();
    if (!line) { headerFields = null; continue; }

    // Section title, e.g.: "Clients - Minutes Overage Percentage 0% allotted for 03/13/2026 - STANDARD "
    // Trailing token can include digits (PAID LAST 30) and slashes (CLOSED/RETIRED)
    const secMatch = line.match(/^"?Clients - Minutes Overage Percentage[^"]*-\s*([A-Z][A-Z0-9\s/]*?)\s*"?$/);
    if (secMatch) {
      currentSection = secMatch[1].trim();
      headerFields = null;
      continue;
    }

    // Billing cycle, e.g.: "Billing Cycle 1st - Date Range: 03/01/2026 - 03/12/2026"
    const cycleMatch = line.match(/^"?Billing Cycle\s+([^-]+?)\s*-\s*Date Range:\s*([^"]+?)"?$/);
    if (cycleMatch) {
      currentCycle = `${cycleMatch[1].trim()} (${cycleMatch[2].trim()})`;
      headerFields = null;
      continue;
    }

    const fields = parseCsvLine(line);

    // Header row detection: first cell is "Client" and includes "ClientId"
    if (fields[0] === 'Client' && fields.some(f => f === 'ClientId' || f === 'COCustomerId')) {
      headerFields = fields;
      continue;
    }

    if (!headerFields) continue;
    if (fields.every(f => !f)) continue;

    const rec = {};
    for (let i = 0; i < headerFields.length; i++) {
      rec[headerFields[i]] = fields[i] ?? '';
    }
    // Skip entirely empty rows (Client blank AND ClientId blank)
    if (!String(rec.Client || '').trim() && !String(rec.ClientId || '').trim()) continue;

    rows.push({
      billingCycle: currentCycle,
      csvSection: currentSection,
      client: String(rec.Client || '').trim(),
      clientId: String(rec.ClientId || '').trim(),
      allotted: String(rec.Alloted || rec.Allotted || '').trim(),
      used: String(rec.Used || '').trim(),
      remaining: String(rec.Remaining || '').trim(),
      clientType: String(rec['Client Type'] || '').trim().toUpperCase(),
      overageRate: String(rec['Overage Rate per Minute'] || '').trim(),
      totalCalls: String(rec['Total Calls'] || '').trim(),
      emails: String(rec['Total # of Emails Sent'] || '').trim(),
      smsPages: String(rec['Total # of SMS Pages'] || '').trim(),
      overageProtection: String(rec['Overage Protection'] || '').trim(),
      billingCategory: String(rec['Billing Category'] || '').trim(),
      coCustomerId: String(rec.COCustomerId || '').trim(),
      dateCreated: String(rec['Date Created'] || '').trim(),
    });
  }
  return rows;
}

// A CO customer counts as "active" when the customer record is active AND
// has an active subscription (current or overdue — overdue is still a live
// subscription, they just haven't paid the latest invoice). Anything else
// (canceled/suspended/none) = inactive.
//
// Note: CO uses hyphenated status strings like 'active-current',
// 'active-overdue', 'canceled-manual', 'suspended-manual', so both checks
// use startsWith('active') rather than exact equality.
function isChargeoverActive(co) {
  if (!co) return false;
  const custActive = String(co.status || '').toLowerCase().startsWith('active');
  const subActive  = String(co.subStatus || '').toLowerCase().startsWith('active');
  return custActive && subActive;
}

// Billing categories excluded from the audit — these customers aren't
// expected to have a live paid subscription in ChargeOver.
const MINUTE_AUDITOR_SKIP_CATEGORIES = new Set(['INTERNAL', 'FREE']);

// Fetch every customer (or every package) for a tenant with paginated /list.
// One-shot bulk fetch replaces per-row API calls — a 2500-row audit that
// used to make 5000+ requests now makes ~30, and side-steps CO's rate limit.
async function chargeoverListAll(tenant, endpoint, extraParams = {}, progressCb) {
  const PAGE = 200;
  const out = [];
  let offset = 0;
  while (true) {
    const page = await chargeoverGet(tenant, endpoint, { ...extraParams, limit: PAGE, offset });
    if (!Array.isArray(page) || page.length === 0) break;
    for (const item of page) out.push(item);
    if (progressCb) progressCb(out.length);
    if (page.length < PAGE) break;
    offset += page.length;
    // Small breather to keep CO happy
    await new Promise(r => setTimeout(r, 100));
  }
  return out;
}

async function prefetchTenantData(tenant, progressCb) {
  if (!CHARGEOVER_TENANTS[tenant]?.auth) return null;
  const customers = await chargeoverListAll(tenant, '/customer', {}, n => progressCb?.(`${tenant} customers`, n));
  const packages  = await chargeoverListAll(tenant, '/package',  {}, n => progressCb?.(`${tenant} packages`,  n));
  const customerById = new Map();
  for (const c of customers) customerById.set(String(c.customer_id), c);
  const packagesByCustomer = new Map();
  for (const p of packages) {
    const key = String(p.customer_id);
    const list = packagesByCustomer.get(key) || [];
    list.push(p);
    packagesByCustomer.set(key, list);
  }
  // Cross-record "return customer" lookup: index every CO customer that has at
  // least one canceled-manual package by three identity signals. Used from
  // resolveInPrefetched to detect the case where a returning client got a whole
  // new CO customer record instead of a new subscription on the old one —
  // which the same-record check misses entirely.
  const canceledBySuperuserEmail = new Map();
  const canceledByAdminEmail     = new Map();
  const canceledByCompanyKey     = new Map();
  const pushIdx = (map, keyRaw, id) => {
    const key = String(keyRaw || '').trim().toLowerCase();
    if (!key) return;
    const list = map.get(key) || [];
    if (!list.includes(id)) list.push(id);
    map.set(key, list);
  };
  for (const c of customers) {
    const id = String(c.customer_id);
    const pkgs = packagesByCustomer.get(id) || [];
    if (!pkgs.some(p => p.package_status_str === 'canceled-manual')) continue;
    pushIdx(canceledBySuperuserEmail, c.superuser_email, id);
    pushIdx(canceledByAdminEmail,     c.admin_email,     id);
    // Company key uses normalizeCompanyKey (already lowercased); pushIdx will
    // re-lowercase harmlessly.
    pushIdx(canceledByCompanyKey,     normalizeCompanyKey(c.company || ''), id);
  }
  return {
    customerById, packagesByCustomer,
    canceledBySuperuserEmail, canceledByAdminEmail, canceledByCompanyKey,
    counts: { customers: customers.length, packages: packages.length },
  };
}

function resolveInPrefetched(prefetched, tenantHint, coId, hintName) {
  const id = String(coId).trim();
  if (!id) return null;
  // ChargeOver customer_ids overlap between AL and RS — the same numeric id
  // exists in both tenants pointing to unrelated customers. Resolution order:
  //   1. Trust the CSV Client Type (tenantHint) — look up coId in that tenant.
  //   2. Verify by name: if the hinted tenant's company doesn't match the CSV
  //      client name, fall back to the other tenant.
  //   3. No hint → fuzzy name match picks the winner.
  // Name-first (the previous behavior) mis-picked the AL customer for
  // short/acronym client names like "FLAC" where AL#N happened to fuzzy-score
  // higher against the acronym than the real RS#N did.
  const candidates = [];
  for (const tt of ['AL', 'RS']) {
    const dd = prefetched[tt];
    if (!dd) continue;
    const cc = dd.customerById.get(id);
    if (!cc) continue;
    candidates.push({ t: tt, data: dd, cust: cc });
  }
  if (candidates.length === 0) return null;
  const HARD_MISS_THRESHOLD = 0.3;
  const scoreOf = c => (hintName && c?.cust?.company) ? nameMatchScore(hintName, c.cust.company) : null;
  let winner;
  if (candidates.length === 1) {
    winner = candidates[0];
  } else if (tenantHint && ['AL', 'RS'].includes(tenantHint)) {
    const hinted = candidates.find(c => c.t === tenantHint);
    const other  = candidates.find(c => c.t !== tenantHint);
    if (!hinted) {
      winner = other;
    } else {
      const hintedScore = scoreOf(hinted);
      const otherScore  = scoreOf(other);
      // Trust the hint unless its name is a hard miss AND the other tenant is
      // a clearly better match. Otherwise stick with the hinted tenant.
      if (hintedScore != null && hintedScore < HARD_MISS_THRESHOLD &&
          otherScore  != null && otherScore  >= HARD_MISS_THRESHOLD) {
        winner = other;
      } else {
        winner = hinted;
      }
    }
  } else if (hintName) {
    winner = candidates
      .map(c => ({ c, s: c.cust.company ? nameMatchScore(hintName, c.cust.company) : 0 }))
      .sort((a, b) => b.s - a.s)[0].c;
  } else {
    winner = candidates[0];
  }
  // Hard-miss guard applies ONLY when we had to CHOOSE between candidates
  // AND we had no tenant hint to trust. When the CSV tenant is set, we defer
  // to it (that's the whole point of the new priority); the alias display
  // still surfaces any name divergence to ops.
  //
  // With a single candidate, the id is authoritative. A low name score is
  // either a CO typo ("Liston PLLC" vs CSV "Litson PLLC") or a genuinely
  // wrong id, but either way ops needs to see the row — the alias display
  // already surfaces the divergence. Silently rejecting hides both real
  // billing issues and CO data-quality problems.
  if (candidates.length > 1 && !tenantHint && hintName && winner.cust.company) {
    const winnerScore = nameMatchScore(hintName, winner.cust.company);
    if (winnerScore < HARD_MISS_THRESHOLD) return null;
  }
  const t = winner.t, data = winner.data, cust = winner.cust;
  const subs = data.packagesByCustomer.get(id) || [];
  const activeSub   = subs.find(s => s.package_status_str === 'active-current' || s.package_status_str === 'active-overdue');
  const canceledSub = subs.find(s => s.package_status_str === 'canceled-manual');
  const sub = activeSub || canceledSub || subs[0] || null;
  // "Return customer" — two paths, either one is enough:
  //   1. Same-record: ≥1 canceled + ≥1 active on THIS CO customer. Ops
  //      added a new sub to the old record.
  //   2. Cross-record: this customer has an active sub, and a *different*
  //      CO customer (same tenant) with the same identity signal has a
  //      canceled-manual sub. Ops opened a whole new CO record instead of
  //      reusing the old one. Cascading match on superuser_email →
  //      admin_email → normalized company (strong signal first shields
  //      against company-name false positives).
  const canceledPkgs = subs.filter(s => s.package_status_str === 'canceled-manual');
  const activePkgs   = subs.filter(s => s.package_status_str === 'active-current' || s.package_status_str === 'active-overdue');
  const hasActive    = activePkgs.length >= 1;
  const sameRecordReturn = canceledPkgs.length >= 1 && hasActive;

  let returnCustomerLinkedTo = null;
  let returnCustomerMatchedBy = null;
  if (hasActive) {
    const selfId = String(cust.customer_id);
    const attempts = [
      ['superuser_email', String(cust.superuser_email || '').trim().toLowerCase(), data.canceledBySuperuserEmail],
      ['admin_email',     String(cust.admin_email     || '').trim().toLowerCase(), data.canceledByAdminEmail],
      ['company_name',    normalizeCompanyKey(cust.company || ''),                data.canceledByCompanyKey],
    ];
    for (const [matchedBy, key, map] of attempts) {
      if (!key || !map) continue;
      const ids = map.get(key);
      if (!ids) continue;
      const otherId = ids.find(x => x !== selfId);
      if (otherId) {
        returnCustomerLinkedTo  = otherId;
        returnCustomerMatchedBy = matchedBy;
        break;
      }
    }
  }
  const isReturnCustomer = sameRecordReturn || !!returnCustomerLinkedTo;
  // Look up the parent customer (if any) from the same prefetch map so
  // MULTIPLE-category rows can group by their parent (see the MULTIPLE
  // tab in the client). Also check the parent's subscription status —
  // a child shouldn't flag "No subscription" if their parent is the one
  // actually paying.
  const parentId = cust.parent_customer_id ? String(cust.parent_customer_id) : null;
  const parent = parentId ? data.customerById.get(parentId) : null;
  let parentHasActiveSub = false;
  if (parent) {
    const parentSubs = data.packagesByCustomer.get(parentId) || [];
    parentHasActiveSub = parentSubs.some(s =>
      s.package_status_str === 'active-current' || s.package_status_str === 'active-overdue');
  }

  return {
    tenant: t,
    customerId: cust.customer_id,
    company: cust.company || null,
    email: cust.superuser_email || cust.email || null,
    status: cust.customer_status_str || null,
    subStatus: sub?.package_status_str || null,
    canceledAt: sub?.cancel_datetime?.slice(0, 10) || null,
    planMinutes: sub?.custom_2 ?? null,       // Allotted minutes plan
    overageRate: sub?.custom_1 ?? null,       // $/min over plan
    // Bill day comes from `next_invoice_datetime` — that's the day the
    // subscription actually bills going forward. `holduntil_datetime` is
    // the ORIGINAL hold date and doesn't update when a customer is later
    // moved to a different billing day (e.g. package 672: hold anchored
    // Feb 3 2015, current invoices land on the 1st). Falls back to
    // `holduntil_datetime` only when next-invoice is unset (canceled subs).
    billAnchorDate:  sub?.next_invoice_datetime || sub?.holduntil_datetime || null,
    nextInvoiceDate: sub?.next_invoice_datetime || null,
    // Sales-rep + linkage fields used by the HubSpot cross-check.
    superuserName: [cust.superuser_first_name, cust.superuser_last_name].filter(Boolean).join(' ') || null,
    adminName:     cust.admin_name  || null,   // account manager, not salesperson
    adminEmail:    cust.admin_email || null,
    // Salesperson email — the CO custom field that holds the internal AL/RS
    // salesperson. Slot differs by tenant (confirmed against sampled data):
    // AL uses custom_6, RS uses custom_2. Values are @answeringlegal.com
    // emails; anything else (short names, "Web", "Returning Customer") is
    // legacy noise and gets nulled so the mismatch check can't false-fire.
    salesperson: (() => {
      const raw = t === 'AL' ? cust.custom_6 : cust.custom_2;
      const s = String(raw || '').trim().toLowerCase();
      return /@/.test(s) ? s : null;
    })(),
    createdAt:     cust.write_datetime?.slice(0, 10) || null,
    // Parent/child grouping for MULTIPLE accounts. parentCustomerId is
    // null on parents (they have no parent) and populated on children.
    // parentHasActiveSub suppresses the "No subscription" flag on
    // children — if the parent is paying, the whole family is covered.
    parentCustomerId:   parentId,
    parentCompany:      parent?.company || null,
    parentHasActiveSub,
    isReturnCustomer,
    // Populated only when the cross-record path matched. Same-record returns
    // leave both null — there's no separate CO record to link to.
    returnCustomerLinkedTo,
    returnCustomerMatchedBy,
    url: cust.url_self || null,
  };
}

// Normalize a person name for map keys and fuzzy compare — lower, strip
// punctuation, collapse whitespace. Used for both dealname↔CO-superuser and
// sales-rep↔admin comparisons.
function normPersonName(s) {
  return String(s || '').toLowerCase().replace(/[^a-z ]/g, ' ').replace(/\s+/g, ' ').trim();
}

// True if two rep names look like the same person after stopword/token
// normalization. Handles "Jeff Victoriano" vs "Jeffry Victoriano" (nickname)
// by requiring the last word (typically surname) match strictly and the
// first word to share a 3-char prefix.
function salesRepsMatch(a, b) {
  const na = normPersonName(a);
  const nb = normPersonName(b);
  if (!na || !nb) return null;   // insufficient data to judge
  if (na === nb) return true;
  const at = na.split(' '), bt = nb.split(' ');
  if (at.length < 2 || bt.length < 2) return na.includes(nb) || nb.includes(na);
  const aLast = at[at.length - 1], bLast = bt[bt.length - 1];
  if (aLast !== bLast) return false;
  const aFirst = at[0], bFirst = bt[0];
  return aFirst === bFirst || aFirst.startsWith(bFirst.slice(0, 3)) || bFirst.startsWith(aFirst.slice(0, 3));
}

// ─── HubSpot: prefetch PAID deals in Onboarding 2 ────────────────────────────
// The audit joins each CO customer to a HubSpot deal by the customer's
// superuser (contact) name matching the deal's name. Coverage is thin (~5%
// on active accounts) but every match gives us a sales-rep cross-check.
const HS_ONBOARDING_PIPELINE   = '137772405';
const HS_ONBOARDING_PAID_STAGE = '240513405';
// Fallback grandfather cutoff, used only when the HubSpot prefetch is
// unavailable. Normally the cutoff is derived at runtime from HubSpot's oldest
// deal (see prefetchHubspotPaidDeals → earliestDealDate), so the boundary
// tracks the CRM's real coverage instead of a hand-picked date.
const MINUTE_AUDITOR_LEGACY_CUTOFF = '2020-01-01';

// Key a firm-style name for HubSpot ↔ CO ↔ Answer matching. Strips
// LLC/PC/Law/Office/etc via NAME_STOPWORDS, then sorts the remaining
// discriminating tokens alphabetically so "Law Office of Bruce Egert" and
// "Bruce Egert Law Firm" hash to the same key.
function normalizeCompanyKey(name) {
  const norm = normalizeMatchText(name);
  if (!norm) return '';
  const tokens = norm.split(' ').filter(t => t.length >= 2 && !NAME_STOPWORDS.has(t));
  const chosen = tokens.length > 0 ? tokens : norm.split(' ').filter(t => t.length >= 2);
  return [...chosen].sort().join(' ');
}

// Resolve HubSpot owner ids → { name, isActive }. Deal Owner is the sales rep
// of record; the custom sales_rep property is the fallback for deals with no
// owner set. Requires the crm.objects.owners.read scope on the private app —
// without it HubSpot 403s and we degrade to sales_rep for every deal.
async function fetchHubspotOwners(token) {
  const owners = new Map();
  try {
    // Two passes: active owners, then deactivated ones. Deactivated owners
    // still need resolving — their deals exist and ops still see the name.
    for (const archived of [false, true]) {
      let after;
      while (true) {
        const resp = await axios.get('https://api.hubapi.com/crm/v3/owners', {
          headers: { Authorization: 'Bearer ' + token },
          params: { limit: 100, archived, ...(after ? { after } : {}) },
          timeout: 15000,
        });
        for (const o of resp.data.results || []) {
          const name  = [o.firstName, o.lastName].filter(Boolean).join(' ').trim();
          const email = String(o.email || '').trim().toLowerCase() || null;
          if (name || email) owners.set(String(o.id), { name, email, isActive: !archived });
        }
        if (!resp.data.paging?.next?.after) break;
        after = resp.data.paging.next.after;
      }
    }
  } catch (e) {
    if (e.response?.status === 403) {
      console.warn('[minute-auditor] HubSpot owners unavailable — private app is missing the "crm.objects.owners.read" scope. Falling back to the sales_rep property for every deal.');
    } else {
      console.warn('[minute-auditor] HubSpot owners lookup failed:', e.response?.data?.message || e.message);
    }
    return null;
  }
  return owners;
}

// Discover the deal property that holds the "previously paying customer" flag.
// The internal name isn't standardized across HubSpot portals, so we list every
// deal property once and look for a name/label match. Cached per process.
let hubspotPreviouslyPayingProp = undefined;
async function discoverPreviouslyPayingProperty(token) {
  if (hubspotPreviouslyPayingProp !== undefined) return hubspotPreviouslyPayingProp;
  try {
    const resp = await axios.get('https://api.hubapi.com/crm/v3/properties/deals', {
      headers: { Authorization: 'Bearer ' + token },
      timeout: 15000,
    });
    for (const p of resp.data.results || []) {
      const nm  = String(p.name  || '').toLowerCase();
      const lbl = String(p.label || '').toLowerCase();
      if (nm.includes('previously_paying') || lbl.includes('previously paying') ||
          nm.includes('previous_paying')  || lbl.includes('previous paying')) {
        hubspotPreviouslyPayingProp = p.name;
        return p.name;
      }
    }
  } catch (e) {
    console.warn('[minute-auditor] could not list HubSpot deal properties:', e.response?.data?.message || e.message);
  }
  hubspotPreviouslyPayingProp = null;
  return null;
}

// Normalize HubSpot's boolean serialization (varies: true, "true", "Yes", 1).
function hsTruthy(v) {
  if (v === true || v === 1) return true;
  const s = String(v ?? '').trim().toLowerCase();
  return s === 'true' || s === 'yes' || s === '1' || s === 'y';
}

// Rolling window: only audit deals that entered the PAID stage within the last
// N days. Older deals fall outside the HubSpot check entirely (no deal match →
// no HS flags). Bounded so recent onboarding hygiene stays in focus and the
// audit doesn't churn on stable long-standing customers.
const MINUTE_AUDITOR_HUBSPOT_WINDOW_DAYS = 90;

async function prefetchHubspotPaidDeals(progressCb) {
  const token = process.env.HUBSPOT_PRIVATE_APP_TOKEN;
  if (!token) return null;
  const previouslyPayingProp = await discoverPreviouslyPayingProperty(token);
  const dealByPerson  = new Map();   // norm(dealname) → deal (superuser fallback)
  const dealByCompany = new Map();   // firm-key → deal (primary match path)
  const allDeals      = [];          // every record, for post-fetch owner resolution
  const stageEnteredProp = `hs_date_entered_${HS_ONBOARDING_PAID_STAGE}`;
  const windowCutoffMs = Date.now() - MINUTE_AUDITOR_HUBSPOT_WINDOW_DAYS * 24 * 60 * 60 * 1000;
  const windowCutoffDate = new Date(windowCutoffMs).toISOString().slice(0, 10);
  let after;
  let count = 0;
  while (true) {
    const properties = ['dealname', 'hubspot_owner_id', 'company_name', 'account_name', 'chargeover_package_customer_id', 'createdate', stageEnteredProp];
    if (previouslyPayingProp) properties.push(previouslyPayingProp);
    const body = {
      filterGroups: [{ filters: [
        { propertyName: 'pipeline',  operator: 'EQ',  value: HS_ONBOARDING_PIPELINE },
        { propertyName: 'dealstage', operator: 'EQ',  value: HS_ONBOARDING_PAID_STAGE },
        { propertyName: stageEnteredProp, operator: 'GTE', value: String(windowCutoffMs) },
      ] }],
      limit: 100,
      properties,
      after,
    };
    const resp = await axios.post(
      'https://api.hubapi.com/crm/v3/objects/deals/search',
      body,
      { headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, timeout: 15000 }
    );
    for (const d of resp.data.results || []) {
      const record = {
        dealId:       d.id,
        dealName:     d.properties.dealname,
        ownerId:      d.properties.hubspot_owner_id || null,
        ownerName:    null,    // filled in below once owners resolve
        ownerActive:  null,
        companyName:  d.properties.company_name || null,
        accountName:  d.properties.account_name || null,
        coCustomerId: d.properties.chargeover_package_customer_id || null,
        createdAt:    (d.properties.createdate || '').slice(0, 10) || null,
        paidEnteredAt: (d.properties[stageEnteredProp] || '').slice(0, 10) || null,
        previouslyPaying: previouslyPayingProp ? hsTruthy(d.properties[previouslyPayingProp]) : null,
      };
      allDeals.push(record);
      const personKey = normPersonName(d.properties.dealname);
      if (personKey) dealByPerson.set(personKey, record);
      // Prefer company_name (92% populated) but also index account_name (32%)
      // as a fallback. First writer wins on collisions — with ~2,400 deals
      // in Onboarding 2 / PAID and firm names, dupes are rare.
      for (const rawFirm of [d.properties.company_name, d.properties.account_name]) {
        const firmKey = normalizeCompanyKey(rawFirm);
        if (firmKey && !dealByCompany.has(firmKey)) dealByCompany.set(firmKey, record);
      }
      count++;
    }
    progressCb?.(count);
    if (!resp.data.paging?.next?.after) break;
    after = resp.data.paging.next.after;
    await new Promise(r => setTimeout(r, 100));
  }

  // Deal Owner is the sales rep of record. No fallback — the sales_rep
  // custom property is stale on many deals, so falling back to it caused
  // false rep-mismatch flags.
  const owners = await fetchHubspotOwners(token);
  for (const rec of allDeals) {
    const o = owners && rec.ownerId ? owners.get(String(rec.ownerId)) : null;
    if (o) { rec.ownerName = o.name; rec.ownerEmail = o.email; rec.ownerActive = o.isActive; }
    rec.rep       = rec.ownerName  || null;
    rec.repEmail  = rec.ownerEmail || null;   // used for CO↔HS salesperson match
    rec.repSource = rec.ownerName ? 'deal owner' : null;
  }

  // The rolling window is the effective coverage floor: any customer whose
  // deal moved to PAID before `windowCutoffDate` simply isn't in the prefetch
  // and won't be cross-checked. The old `earliestDealDate` (oldest deal HS
  // has) is no longer meaningful — we're intentionally not looking past the
  // window.
  return {
    dealByPerson, dealByCompany, previouslyPayingProp,
    windowCutoffDate,
    windowDays: MINUTE_AUDITOR_HUBSPOT_WINDOW_DAYS,
    dealCount: allDeals.length,
  };
}

// Parse "1st (03/01/2026 - 03/12/2026)" or "15th (...)" → day of month integer.
function parseCycleDay(billingCycle) {
  if (!billingCycle) return null;
  const m = String(billingCycle).match(/^\s*(\d+)/);
  return m ? parseInt(m[1], 10) : null;
}

// Extract day-of-month from a "YYYY-MM-DD HH:MM:SS" string.
function parseInvoiceDay(dt) {
  if (!dt) return null;
  const m = String(dt).match(/^\d{4}-\d{2}-(\d{2})/);
  return m ? parseInt(m[1], 10) : null;
}

function parseNumericPlan(v) {
  const n = parseInt(String(v ?? '').replace(/[^\d-]/g, ''), 10);
  return Number.isFinite(n) ? n : null;
}

// Parse a $/min overage rate. Accepts "$3.25", "3.25", " 3.2500 " → 3.25.
function parseRate(v) {
  const n = parseFloat(String(v ?? '').replace(/[^\d.-]/g, ''));
  return Number.isFinite(n) ? n : null;
}

async function runMinuteAuditorJob(jobId, rows) {
  const job = minuteAuditorJobs.get(jobId);
  if (!job) return;

  // ── Phase 1: bulk prefetch every customer + package from AL and RS,
  //             plus every PAID deal in HubSpot Onboarding 2 ──
  job.phase = 'prefetching';
  job.prefetch = {};
  const prefetched = { AL: null, RS: null, hubspot: null };
  try {
    const updateProgress = (label, n) => { job.prefetch[label] = n; };
    const [al, rs, hs] = await Promise.all([
      prefetchTenantData('AL', updateProgress),
      prefetchTenantData('RS', updateProgress),
      prefetchHubspotPaidDeals(n => updateProgress('HubSpot paid deals', n))
        .catch(e => { console.warn('[minute-auditor] hubspot prefetch failed:', e.message); return null; }),
    ]);
    prefetched.AL = al;
    prefetched.RS = rs;
    prefetched.hubspot = hs;
  } catch (e) {
    console.error('[minute-auditor] prefetch failed:', e.message);
    job.status = 'error';
    job.error = 'ChargeOver prefetch failed: ' + e.message;
    job.finishedAt = Date.now();
    return;
  }

  // ── Phase 2: resolve every row against the in-memory maps ──
  job.phase = 'matching';
  // "Has usage" signal — prefer explicit minutes-used column, fall back to
  // total-calls (some Percentage CSV exports omit Used but always include
  // Total Calls). Either signal > 0 means the customer used the service.
  const hasUsage = row => {
    const used = parseFloat(String(row.used || '').replace(/,/g, ''));
    if (Number.isFinite(used) && used > 0) return true;
    const calls = parseInt(String(row.totalCalls || '').replace(/,/g, ''), 10);
    return Number.isFinite(calls) && calls > 0;
  };

  // Threshold below which the CSV client name and CO company are considered
  // different accounts (bad linkage). nameMatchScore returns 1.0 for exact,
  // 0.95 for substring, else a token-overlap ratio; 0.7 catches clear
  // mismatches while forgiving punctuation/entity-suffix drift.
  const NAME_MATCH_THRESHOLD = 0.7;

  for (const row of rows) {
    const cat = String(row.billingCategory || '').toUpperCase();
    if (MINUTE_AUDITOR_SKIP_CATEGORIES.has(cat)) {
      job.results.push({ ...row, chargeover: null, active: null, error: null, skipped: true, flagged: false, nameMismatch: false, nameMatchScore: null, isLegacy: false, legacyReason: null, hubspotDealFound: false, zeroUsageActiveSub: false, ctiClosedActiveSub: false });
      job.done++;
      continue;
    }
    const result = {
      ...row,
      chargeover: null, active: null, error: null, skipped: false,
      flagged: false, flagReasons: [],
      nameMismatch: false,    nameMatchScore: null,
      planMismatch: false,    csvPlan: null, coPlan: null,
      billDayMismatch: false, csvBillDay: null, coBillDay: null,
      rateMismatch: false,    csvRate: null, coRate: null,
      zeroUsageActiveSub: false,
      ctiClosedActiveSub: false,
      // HubSpot cross-check fields
      hubspotDealFound: false, hubspotDealId: null, hubspotDealName: null, hubspotDealCompany: null,
      hubspotSalesRep: null, hubspotMatchedBy: null,
      coAdminName: null, coAdminEmail: null, coCreatedAt: null,
      salesRepMismatch: false, isLegacy: false, legacyReason: null,
    };
    if (!row.coCustomerId) {
      result.error = 'No COCustomerId';
    } else {
      const tenantHint = ['AL', 'RS'].includes(row.clientType) ? row.clientType : null;
      // Pass the CSV client name so resolveInPrefetched can disambiguate
      // when the same coCustomerId exists in BOTH tenants (AL and RS share
      // the numeric id space). Without this, the CSV's clientType could
      // point at the wrong tenant and we'd surface an unrelated customer,
      // showing up as a bogus "Name mismatch".
      const co = resolveInPrefetched(prefetched, tenantHint, row.coCustomerId, row.client);
      result.chargeover = co;
      result.active = co ? isChargeoverActive(co) : false;
      if (!co) result.error = 'Not found in ChargeOver';

      if (co) {
        // Name check — reuse existing fuzzy scorer (stopwords: LLC/PC/Law/Office/etc.)
        if (row.client && co.company) {
          const score = nameMatchScore(row.client, co.company);
          result.nameMatchScore = Math.round(score * 100) / 100;
          result.nameMismatch = score < NAME_MATCH_THRESHOLD;
        }
        // Plan + bill-day checks. Values populated for display regardless, but
        // the mismatch flag only fires when the CO sub is ACTIVE. A canceled
        // sub's custom_2 / next_invoice_datetime are stale — comparing a live
        // CSV plan to a dead sub's plan produces bogus "Plan mismatch" flags
        // (the real issue is that the sub is canceled, which is surfaced by
        // the usage-issue branch further down).
        result.csvPlan    = parseNumericPlan(row.allotted);
        result.coPlan     = parseNumericPlan(co.planMinutes);
        result.csvBillDay = parseCycleDay(row.billingCycle);
        result.coBillDay  = parseInvoiceDay(co.billAnchorDate);
        result.csvRate    = parseRate(row.overageRate);
        result.coRate     = parseRate(co.overageRate);
        if (result.active === true) {
          if (result.csvPlan != null && result.coPlan != null) {
            result.planMismatch = result.csvPlan !== result.coPlan;
          }
          if (result.csvBillDay != null && result.coBillDay != null) {
            result.billDayMismatch = result.csvBillDay !== result.coBillDay;
          }
          if (result.csvRate != null && result.coRate != null) {
            // Rates are $/min; treat differences under half a cent as equal.
            result.rateMismatch = Math.abs(result.csvRate - result.coRate) > 0.005;
          }
        }
        // HubSpot cross-check — match CO customer to a PAID deal by superuser
        // name ↔ dealname. Only meaningful when a match is found.
        result.coAdminName  = co.adminName;
        result.coAdminEmail = co.adminEmail;
        result.coCreatedAt  = co.createdAt;
        // HubSpot cross-check. Match strategies in preference order:
        //   1. Firm name — CSV Client OR CO company vs deal's company_name
        //      (92% populated) or account_name (32%). This is the primary
        //      path and lifts coverage from ~5% to ~60-80%.
        //   2. Person name — CO superuser first+last vs deal's dealname
        //      (individual attorney). Fallback for firm-name misses.
        if (prefetched.hubspot) {
          let deal = null;
          let matchedBy = null;
          for (const candidate of [row.client, co.company]) {
            const firmKey = normalizeCompanyKey(candidate);
            if (firmKey) {
              const hit = prefetched.hubspot.dealByCompany.get(firmKey);
              if (hit) { deal = hit; matchedBy = 'firm'; break; }
            }
          }
          if (!deal && co.superuserName) {
            const hit = prefetched.hubspot.dealByPerson.get(normPersonName(co.superuserName));
            if (hit) { deal = hit; matchedBy = 'person'; }
          }
          if (deal) {
            result.hubspotDealFound = true;
            result.hubspotDealId       = deal.dealId;
            result.hubspotDealName     = deal.dealName;
            result.hubspotDealCompany  = deal.companyName || deal.accountName || null;
            result.hubspotPaidEnteredAt = deal.paidEnteredAt || null;
            result.hubspotWindowDays    = prefetched.hubspot.windowDays || null;
            // Deal Owner is the sales rep of record; sales_rep is the fallback
            // for deals with no owner. Informational only — the sales rep does
            // NOT flag a row. See the flag aggregation below.
            result.hubspotSalesRep      = deal.rep;
            result.hubspotSalesRepEmail = deal.repEmail || null;
            result.hubspotRepSource     = deal.repSource;
            result.hubspotOwnerActive   = deal.ownerActive;
            result.hubspotMatchedBy     = matchedBy;
            // Salesperson check: exact-email match between the HubSpot Deal
            // Owner and the CO salesperson custom field. Both sides normalize
            // to lowercase @answeringlegal.com emails, so no fuzzy name
            // matching is needed (which was the old source of false flags —
            // "Steve O" vs "Steve Ollmann" and admin_name/salesperson
            // confusion). Missing on either side = unknown, no flag.
            result.coSalesperson = co.salesperson || null;
            result.salesRepMismatch = !!(result.coSalesperson
              && result.hubspotSalesRepEmail
              && result.coSalesperson !== result.hubspotSalesRepEmail);

            // ── The HubSpot tab's actual job: does the account name agree in
            // all three systems? Answer (CSV) ↔ ChargeOver ↔ HubSpot. Same
            // fuzzy scorer and threshold as the core CSV↔CO name check, so
            // "match" means the same thing everywhere. Each pair is null when
            // either side is missing a name — unknown, not mismatched.
            const pairScore = (a, b) => (a && b) ? Math.round(nameMatchScore(a, b) * 100) / 100 : null;
            // Split display from comparison. Comparison uses ONLY the deal's
            // company/account name — falling back to deal.dealName (a person
            // name on Onboarding 2 deals) would compare a firm name to a
            // person name and false-flag CO↔HS mismatch. Display can still
            // fall back to dealName so the row shows something.
            const hsCompareName = result.hubspotDealCompany || null;
            const hsDisplayName = result.hubspotDealCompany || deal.dealName || null;
            const sAnswerCo = pairScore(row.client, co.company);
            const sCoHs     = pairScore(co.company,  hsCompareName);
            const sAnswerHs = pairScore(row.client,  hsCompareName);
            result.hubspotName        = hsDisplayName;
            result.nameScoreAnswerCo  = sAnswerCo;
            result.nameScoreCoHs      = sCoHs;
            result.nameScoreAnswerHs  = sAnswerHs;
            const pairs = [sAnswerCo, sCoHs, sAnswerHs];
            const known = pairs.filter(s => s != null);
            // All three agree only when every comparable pair clears the bar.
            result.nameAllThreeMatch = known.length === 3
              ? known.every(s => s >= NAME_MATCH_THRESHOLD)
              : null;   // not enough names to judge
            result.nameThreeWaySources = known.length;

            // ── HubSpot flags now feed the main flag pipeline (was
            // informational-only). Three checks with a matched deal:
            //   1. CO company vs HubSpot company must match (CO is what we
            //      bill; HubSpot is what sales sold — they should agree).
            //   2. Sales rep in CO must match HubSpot (source of truth).
            //   3. Return customers (canceled + separate active in CO) must
            //      have "previously paying customer" checked on the deal.
            result.hsVsCoMismatch = sCoHs != null && sCoHs < NAME_MATCH_THRESHOLD;

            result.previouslyPayingProp     = prefetched.hubspot.previouslyPayingProp || null;
            result.previouslyPayingRequired = co.isReturnCustomer === true;
            result.previouslyPayingChecked  = deal.previouslyPaying === true;
            // Cross-record return link (null on same-record returns). Lets the
            // UI show "linked to CO#12345 (matched on email)" so ops can find
            // the prior record without hunting.
            result.returnCustomerLinkedTo   = co.returnCustomerLinkedTo || null;
            result.returnCustomerMatchedBy  = co.returnCustomerMatchedBy || null;
            // Only flag when the property exists in HubSpot AND we required it
            // AND it wasn't checked. When the property couldn't be discovered
            // we can't judge — leave the flag off rather than false-positive
            // every return customer.
            result.previouslyPayingMissing  = !!result.previouslyPayingProp
              && result.previouslyPayingRequired
              && deal.previouslyPaying !== true;
          }
        }
        // Legacy grandfathering — pre-churn-cutoff CO customers. Deals do
        // exist for these but their rep assignments predate HubSpot being
        // source of truth, so a "mismatch" there is confident and wrong.
        // The old "coverage floor" branch (older than HubSpot's oldest deal)
        // was retired when the HubSpot prefetch became a rolling 90-day
        // window — coverage is now intentional scope, not historical gap.
        const churnCutoff = MINUTE_AUDITOR_LEGACY_CUTOFF;
        const created     = co.createdAt || null;
        const beforeChurn = !!created && created < churnCutoff;
        result.legacyCutoff = churnCutoff;
        result.isLegacy     = beforeChurn;
        result.legacyReason = beforeChurn
          ? `created in ChargeOver ${created}, before the ${churnCutoff} cutoff — 2018-19 admin churn, rep data predates HubSpot as source of truth`
          : null;
      }
    }

    // The zero-usage rule: a customer with 0 minutes AND 0 calls on the CSV
    // shouldn't have an active ChargeOver subscription. They're either
    // deactivated in Answer with the CO sub not caught up, or they onboarded
    // and never went live — either way it's a billing issue worth surfacing.
    result.zeroUsageActiveSub = !hasUsage(row) && result.active === true;

    // CTI-closed rule: Answer exports closed/retired customers in their own
    // section ("CLOSED/RETIRED" etc.). If CO still shows an active sub for one
    // of those rows, we're billing a closed account — CO needs to catch up.
    result.ctiClosedActiveSub = /closed|retired/i.test(row.csvSection || '') && result.active === true;

    // Aggregate reasons and set the flag. Legacy suppresses name + sales-rep
    // mismatches (both are CRM-drift issues, not billing issues).
    // Category-aware flag rules. TRIAL is audited inversely (should NOT
    // have an active sub); MANUAL customers don't have subscriptions by
    // design; MULTIPLE customers legitimately span different plans.
    const catUpper   = String(row.billingCategory || '').toUpperCase();
    const isTrial    = catUpper === 'TRIAL';
    const isManual   = catUpper === 'MANUAL';
    const isMultiple = catUpper === 'MULTIPLE';

    // Flag pipeline runs every applicable check for every row. Category
    // exemptions are per-check, not per-row, so a TRIAL with an active sub
    // AND a plan drift now flags both, and a MANUAL customer with a bill-day
    // drift still surfaces. Previous version early-returned on category and
    // silently dropped downstream flags.
    //
    // Exemptions:
    //   - "Trial with active sub" only meaningful for TRIAL.
    //   - "No CO match" / "Not paying" (usage without sub) is skipped for
    //     TRIAL and MANUAL — trials don't pay by design and manuals are
    //     invoiced outside CO subs.
    //   - "Plan mismatch" skipped for MULTIPLE (parent + child span
    //     different plans legitimately).
    if (isTrial && result.active === true) result.flagReasons.push('Trial with active sub');
    if (!isTrial && !isManual) {
      const parentCovers = result.chargeover?.parentHasActiveSub === true;
      const usageIssue   = hasUsage(row) && result.active !== true && !parentCovers;
      if (usageIssue) {
        result.flagReasons.push(result.error === 'Not found in ChargeOver' || result.error === 'No COCustomerId'
          ? 'No CO match' : 'Not paying');
      }
    }
    if (result.zeroUsageActiveSub)  result.flagReasons.push('Zero usage');
    if (result.ctiClosedActiveSub)  result.flagReasons.push('CTI closed with active sub');
    if (result.planMismatch && !isMultiple) result.flagReasons.push('Plan mismatch');
    if (result.rateMismatch && !isMultiple) result.flagReasons.push('Rate mismatch');
    if (result.billDayMismatch)     result.flagReasons.push('Bill day mismatch');
    // CSV(Answer)<->CO name divergence is informational only — the required
    // name check is CO<->HubSpot, handled in the HubSpot cross-check block.
    // HubSpot cross-check flags apply to every category (including TRIAL and
    // MANUAL) once a deal is matched. Legacy accounts still suppress CRM-drift
    // flags but a missing "previously paying" tick is a data-entry gap that
    // legacy status shouldn't excuse.
    if (result.hubspotDealFound) {
      if (result.hsVsCoMismatch && !result.isLegacy)  result.flagReasons.push('HubSpot name mismatch');
      if (result.salesRepMismatch && !result.isLegacy) result.flagReasons.push('Sales rep mismatch');
      if (result.previouslyPayingMissing)              result.flagReasons.push('Previously paying unchecked');
    }
    result.flagged = result.flagReasons.length > 0;

    job.results.push(result);
    job.done++;
  }

  job.status = 'done';
  job.finishedAt = Date.now();
}

app.post('/api/minute-auditor/upload', requireRole(...MINUTE_AUDITOR_ROLES), minuteAuditorUpload.single('file'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
  let text;
  try {
    text = req.file.buffer.toString('utf8');
  } catch (e) {
    return res.status(400).json({ error: 'Could not read file as text' });
  }
  let rows;
  try {
    rows = parsePercentageCsv(text);
  } catch (e) {
    return res.status(400).json({ error: 'Failed to parse CSV: ' + e.message });
  }
  const parsedCount = rows.length;
  const skippedCount = rows.filter(r => MINUTE_AUDITOR_SKIP_CATEGORIES.has(String(r.billingCategory || '').toUpperCase())).length;
  if (rows.length === 0) return res.status(400).json({ error: 'No data rows found in CSV' });

  const jobId = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  minuteAuditorJobs.set(jobId, {
    status: 'running',
    results: [],
    total: rows.length,
    done: 0,
    parsedCount,
    skippedCount,
    startedAt: Date.now(),
    finishedAt: null,
    filename: req.file.originalname || 'upload.csv',
  });

  runMinuteAuditorJob(jobId, rows).catch(err => {
    const job = minuteAuditorJobs.get(jobId);
    if (job) { job.status = 'error'; job.error = err.message; }
  });

  // Prune jobs older than 2h to avoid unbounded memory growth
  const cutoff = Date.now() - 2 * 60 * 60 * 1000;
  for (const [id, j] of minuteAuditorJobs.entries()) {
    if ((j.finishedAt || j.startedAt) < cutoff) minuteAuditorJobs.delete(id);
  }

  res.json({ jobId, total: rows.length, parsedCount, skippedCount });
});

app.get('/api/minute-auditor/stream/:jobId', requireRole(...MINUTE_AUDITOR_ROLES), (req, res) => {
  const { jobId } = req.params;
  const job = minuteAuditorJobs.get(jobId);
  if (!job) return res.status(404).json({ error: 'Job not found' });

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  let sent = 0;
  const interval = setInterval(() => {
    const current = minuteAuditorJobs.get(jobId);
    if (!current) { clearInterval(interval); res.end(); return; }
    while (sent < current.results.length) {
      res.write(`data: ${JSON.stringify({ type: 'result', result: current.results[sent], done: current.done, total: current.total })}\n\n`);
      sent++;
    }
    res.write(`data: ${JSON.stringify({ type: 'progress', done: current.done, total: current.total, status: current.status, phase: current.phase || null, prefetch: current.prefetch || null })}\n\n`);
    if (current.status === 'done' || current.status === 'error') {
      res.write(`data: ${JSON.stringify({ type: 'done', done: current.done, total: current.total, status: current.status, phase: current.phase || null, prefetch: current.prefetch || null, error: current.error || null })}\n\n`);
      clearInterval(interval);
      res.end();
    }
  }, 700);

  req.on('close', () => clearInterval(interval));
});

app.get('/api/minute-auditor/results/:jobId', requireRole(...MINUTE_AUDITOR_ROLES), (req, res) => {
  const { jobId } = req.params;
  const job = minuteAuditorJobs.get(jobId);
  if (!job) return res.status(404).json({ error: 'Job not found' });
  res.json(job);
});

// ─── Overage Alerter ─────────────────────────────────────────────────────────
// Which customers keep paying minute overages? Pulls every invoice carrying an
// "Overage" line from both ChargeOver tenants, files each under the cycle whose
// minutes it bills, and measures the overage against the customer's plan size.
//
// Three ChargeOver behaviors drive the shape of this code:
//   1. The "Overage" item id is PER-TENANT (AL 52, RS 39), and RS reuses id 52
//      for an unrelated "200 minutes free" item. Ids are resolved by name at
//      run time — hardcoding 52 silently audits the wrong item on RS.
//   2. CO drops a `date:` filter when it's combined with a `line_items.item_id:`
//      filter — no error, it just returns unfiltered rows (a
//      GREATER_EQUAL:2026-06-01 query returns 2018 invoices). The window is
//      therefore enforced here, by walking date:desc pages until we pass the
//      cutoff.
//   3. `expand=line_items` returns line items on the LIST endpoint, so the
//      minutes and rate come back without a detail call per invoice.
const OVERAGE_ALERTER_ROLES = ['super_admin', 'call_center_ops', 'billing'];
// How many billing cycles each customer is shown. Three is what a biller can
// act on: enough to tell a chronic overager from a one-off spike, without a
// wall of history. Longer-range analysis lives on the Monday board instead.
const OVERAGE_ALERTER_CYCLES = 3;
// Invoice-date window to fetch. Wider than the cycles shown because each
// invoice bills the PREVIOUS cycle, customers bill on different days of the
// month (the 1st and the 15th), and the newest cycle may not have invoiced yet.
// Trimmed to exactly OVERAGE_ALERTER_CYCLES per customer after aggregation.
const OVERAGE_ALERTER_WINDOW_MONTHS = 5;
const overageAlerterJobs = new Map();

// ── Run-time estimation ──────────────────────────────────────────────
// This job takes minutes, and a progress display that just spins reads as a
// hang — users report it as a bug. ChargeOver's list endpoints return no total
// count (the response envelope is code/status/message/details/response and
// nothing else), so there's no exact denominator to divide by. Instead each
// completed run records how many records it pulled and how long that took, and
// the next run divides against those numbers. The seed below is a real measured
// run so the very first run on a fresh install still shows a sane estimate; it
// is overwritten the first time a run finishes here.
const OVERAGE_CALIBRATION_FILE = path.join(__dirname, 'overage-alerter-calibration.json');
const OVERAGE_CALIBRATION_SEED = { totalItems: 36445, totalMs: 362000 };

function loadOverageCalibration() {
  try {
    const c = JSON.parse(fs.readFileSync(OVERAGE_CALIBRATION_FILE, 'utf8'));
    if (c && c.totalItems > 0 && c.totalMs > 0) return c;
  } catch { /* fall through to the seed */ }
  return OVERAGE_CALIBRATION_SEED;
}

function saveOverageCalibration(totalItems, totalMs) {
  if (!(totalItems > 0) || !(totalMs > 0)) return;
  try {
    fs.writeFileSync(OVERAGE_CALIBRATION_FILE,
      JSON.stringify({ totalItems, totalMs, updatedAt: new Date().toISOString() }, null, 2));
  } catch (e) {
    console.warn('[overage-alerter] could not save calibration:', e.message);
  }
}

// Fraction complete + seconds remaining. Records fetched is the progress
// signal: every counter in job.prefetch is a running total of rows pulled, and
// each page costs about the same, so rows are a fair proxy for work done.
// Early on (before enough rows to extrapolate from) the estimate comes from the
// previous run's wall time; after that it comes from this run's own rate, so a
// slow day self-corrects instead of lying.
function overageAlerterProgress(job) {
  const elapsedMs = Date.now() - job.startedAt;
  if (job.status === 'done' || job.status === 'error') {
    return { pct: 100, etaSeconds: 0, elapsedMs };
  }
  const items = Object.values(job.prefetch || {}).reduce((s, n) => s + (Number(n) || 0), 0);
  const expected = job.calibration?.totalItems || OVERAGE_CALIBRATION_SEED.totalItems;
  // Aggregating is the last, short phase — the row counters have stopped moving
  // by then, so pin it high rather than letting it sit wherever fetching ended.
  const raw = job.phase === 'aggregating' ? 0.98 : items / expected;
  const fraction = Math.max(0, Math.min(raw, 0.98));

  let etaMs;
  if (fraction >= 0.05) {
    etaMs = elapsedMs * (1 - fraction) / fraction;
  } else {
    const baseline = job.calibration?.totalMs || OVERAGE_CALIBRATION_SEED.totalMs;
    etaMs = Math.max(0, baseline - elapsedMs);
  }
  // Smooth it so the number counts down instead of jittering between ticks.
  const prev = job.etaMs;
  job.etaMs = prev == null ? etaMs : prev * 0.7 + etaMs * 0.3;

  return {
    pct: Math.round(fraction * 100),
    etaSeconds: Math.max(0, Math.round(job.etaMs / 1000)),
    elapsedMs,
  };
}

// "YYYY-MM" arithmetic. delta is signed.
function shiftYearMonth(ym, delta) {
  const m = String(ym).match(/^(\d{4})-(\d{2})/);
  if (!m) return null;
  const d = new Date(Date.UTC(parseInt(m[1], 10), parseInt(m[2], 10) - 1 + delta, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

// Classify a tenant's overage-related items. Charged items are what we count;
// waived items still mark the month (the customer DID go over) but are flagged
// so a waived month is visibly different from one they actually paid.
// Excluded: "Overage Protection Discount 500-Test" and "Overage Charges-Test"
// (test/scratch items) and anything that is a protection/discount add-on rather
// than an overage charge.
async function resolveOverageItems(tenant) {
  const items = await chargeoverListAll(tenant, '/item', {});
  const charged = [];
  const waived = [];
  for (const it of items) {
    const name = String(it.name || '').trim();
    if (!/overage/i.test(name)) continue;
    if (String(it.item_type || '').toLowerCase() === 'discount') continue;
    if (/test/i.test(name)) continue;
    if (/protection|discount/i.test(name)) continue;
    (/waiv/i.test(name) ? waived : charged).push({ id: it.item_id, name });
  }
  return { charged, waived };
}

// Walk date:desc pages of invoices carrying `itemId`, stopping at `cutoffDate`
// (inclusive, "YYYY-MM-DD"). See note 2 above for why the cutoff can't be a
// query filter.
async function fetchOverageInvoices(tenant, itemId, cutoffDate, progressCb) {
  const PAGE = 200;
  const out = [];
  let offset = 0;
  while (true) {
    const page = await chargeoverGet(tenant, '/invoice', {
      where: `line_items.item_id:EQUALS:${itemId}`,
      expand: 'line_items',
      order: 'date:desc',
      limit: PAGE,
      offset,
    });
    if (!Array.isArray(page) || page.length === 0) break;
    let reachedCutoff = false;
    for (const inv of page) {
      const date = String(inv.date || '').slice(0, 10);
      if (!date) continue;
      if (date < cutoffDate) { reachedCutoff = true; continue; }
      out.push(inv);
    }
    progressCb?.(out.length);
    if (reachedCutoff || page.length < PAGE) break;
    offset += page.length;
    await new Promise(r => setTimeout(r, 100));
  }
  return out;
}

// The ChargeOver admin profile URL for a customer. CO hands this back on the
// record as `url_self` (correctly pointed at that tenant's own subdomain), so
// it's read rather than constructed. The fallback derives it from the tenant's
// API base for the rare record that arrives without one.
function chargeoverCustomerUrl(tenant, customerId) {
  const base = String(CHARGEOVER_TENANTS[tenant]?.url || '').replace(/\/api\/v3\/?$/, '');
  return base ? `${base}/admin/r/customer/view/${customerId}` : null;
}

// The customer's plan size in minutes, from their subscription. Prefers a live
// subscription; falls back to the most recent one so a just-canceled customer
// still shows the plan their overages were measured against.
function planMinutesForCustomer(pkgs) {
  if (!Array.isArray(pkgs) || pkgs.length === 0) {
    return { planMinutes: null, planRate: null, subStatus: null, subChangedAt: null };
  }
  const active = pkgs.find(p => String(p.package_status_str || '').startsWith('active'));
  const sub = active || pkgs.slice().sort((a, b) =>
    String(b.package_id).localeCompare(String(a.package_id), undefined, { numeric: true }))[0];
  return {
    planMinutes: parseNumericPlan(sub?.custom_2),
    planRate:    parseRate(sub?.custom_1),
    subStatus:   sub?.package_status_str || null,
    // What the subscription bills per month. ChargeOver's `mrr` on the package
    // is the whole recurring amount — the plan plus any add-ons such as the
    // carrier recovery fund — and is per customer, so it reflects negotiated
    // pricing. The product's own list price does not: "Plan 800" lists at
    // $1,250 while a customer on it can be paying $2,132, so the item price
    // would be badly wrong here. Comes back on the package list we already
    // fetch, at no extra cost.
    monthlyCost: Number.isFinite(Number(sub?.mrr)) && Number(sub?.mrr) > 0 ? Number(sub.mrr) : null,
    // When the subscription was last edited. ChargeOver keeps no plan-change
    // history, and this is the closest thing it exposes: it moves on ANY change
    // to the subscription, not only a plan swap — a bulk rate increase touched
    // roughly two thirds of active subs inside one window, for instance.
    //
    // That imprecision is in the safe direction for what this guards. A plan
    // change always updates it, so a recently re-planned customer is never
    // missed; the cost is flagging some customers whose subscription was edited
    // for another reason, which only prompts a look before emailing. Surfaced
    // as "subscription changed", never as "plan changed".
    subChangedAt: sub?.mod_datetime ? String(sub.mod_datetime).replace(' ', 'T') + 'Z' : null,
  };
}

// Longest run of consecutive calendar months in `months` (sorted "YYYY-MM"),
// plus the run that ends at the most recent one.
function overageStreaks(months) {
  if (months.length === 0) return { maxStreak: 0, currentStreak: 0 };
  let maxStreak = 1;
  let run = 1;
  for (let i = 1; i < months.length; i++) {
    run = shiftYearMonth(months[i - 1], 1) === months[i] ? run + 1 : 1;
    if (run > maxStreak) maxStreak = run;
  }
  // `run` is still the length of the final run, which ends at the last month.
  return { maxStreak, currentStreak: run };
}

async function runOverageAlerterJob(jobId) {
  const job = overageAlerterJobs.get(jobId);
  if (!job) return;

  job.calibration = loadOverageCalibration();

  const now = new Date();
  const cutoffDate = new Date(Date.UTC(
    now.getUTCFullYear(), now.getUTCMonth() - OVERAGE_ALERTER_WINDOW_MONTHS, 1,
  )).toISOString().slice(0, 10);

  try {
    // ── Phase 1: customers + subscriptions (plan size lives on the sub) ──
    job.phase = 'prefetching';
    const tenants = ['AL', 'RS'].filter(t => CHARGEOVER_TENANTS[t]?.auth);
    if (tenants.length === 0) throw new Error('No ChargeOver tenant is configured');

    const prefetched = {};
    await Promise.all(tenants.map(async t => {
      prefetched[t] = await prefetchTenantData(t, (label, n) => { job.prefetch[label] = n; });
    }));

    // ── Phase 2: every overage invoice in the window, per tenant ──
    job.phase = 'fetching invoices';
    const invoiceRows = [];
    for (const tenant of tenants) {
      const { charged, waived } = await resolveOverageItems(tenant);
      job.itemsResolved[tenant] = {
        charged: charged.map(i => `${i.id} "${i.name}"`),
        waived:  waived.map(i => `${i.id} "${i.name}"`),
      };
      if (charged.length === 0) {
        console.warn(`[overage-alerter] ${tenant}: no "Overage" item found — skipping tenant`);
        continue;
      }
      const waivedIds = new Set(waived.map(i => i.id));
      const wanted = new Set([...charged, ...waived].map(i => i.id));

      // An invoice can carry both a charged and a waived overage line, so it
      // comes back from more than one item query — dedupe by invoice id before
      // reading line items or those minutes get counted twice.
      const invoicesById = new Map();
      for (const item of [...charged, ...waived]) {
        const invs = await fetchOverageInvoices(tenant, item.id, cutoffDate,
          n => { job.prefetch[`${tenant} overage invoices`] = invoicesById.size + n; });
        for (const inv of invs) invoicesById.set(String(inv.invoice_id), inv);
      }
      job.prefetch[`${tenant} overage invoices`] = invoicesById.size;

      for (const inv of invoicesById.values()) {
        // A voided invoice was never collected — ops voids overage invoices
        // when an account goes to non-payment. It isn't an overage the
        // customer was charged for.
        if (inv.is_void || inv.void_datetime) continue;
        for (const line of (inv.line_items || [])) {
          if (!wanted.has(line.item_id)) continue;
          const minutes = Number(line.line_quantity);
          if (!Number.isFinite(minutes) || minutes <= 0) continue;
          invoiceRows.push({
            tenant,
            customerId: String(inv.customer_id),
            invoiceId:  inv.invoice_id,
            invoiceDate: String(inv.date || '').slice(0, 10),
            // The invoice bills the PREVIOUS cycle — CO's own line reads
            // "Minute overage usage charge occurring in the previous billing
            // cycle" — so a 9/15 invoice is August's usage.
            usageMonth: shiftYearMonth(String(inv.date || '').slice(0, 7), -1),
            minutes,
            rate:   parseRate(line.line_rate),
            amount: Number(line.line_total) || 0,
            waived: waivedIds.has(line.item_id),
            itemName: line.item_name || null,
          });
        }
      }
    }
    job.invoiceCount = invoiceRows.length;

    // ── Phase 3: roll up per customer per usage month ──
    job.phase = 'aggregating';
    const byCustomer = new Map();   // "TENANT:customerId" → record
    for (const row of invoiceRows) {
      if (!row.usageMonth) continue;
      // customer_ids overlap between AL and RS — always key by tenant too.
      const key = `${row.tenant}:${row.customerId}`;
      let rec = byCustomer.get(key);
      if (!rec) {
        const cust = prefetched[row.tenant]?.customerById.get(row.customerId) || null;
        const pkgs = prefetched[row.tenant]?.packagesByCustomer.get(row.customerId) || [];
        const plan = planMinutesForCustomer(pkgs);
        rec = {
          key,
          tenant: row.tenant,
          customerId: row.customerId,
          company: cust?.company || null,
          email: cust?.superuser_email || cust?.email || null,
          customerStatus: cust?.customer_status_str || null,
          coUrl: cust?.url_self || chargeoverCustomerUrl(row.tenant, row.customerId),
          ...plan,
          months: new Map(),
        };
        byCustomer.set(key, rec);
      }
      let m = rec.months.get(row.usageMonth);
      if (!m) {
        m = { month: row.usageMonth, minutes: 0, amount: 0, rate: null, waivedMinutes: 0, waivedAmount: 0, invoices: [] };
        rec.months.set(row.usageMonth, m);
      }
      if (row.waived) { m.waivedMinutes += row.minutes; m.waivedAmount += row.amount; }
      else            { m.minutes       += row.minutes; m.amount       += row.amount; }
      if (m.rate == null && row.rate != null) m.rate = row.rate;
      m.invoices.push({
        invoiceId: row.invoiceId, invoiceDate: row.invoiceDate,
        minutes: row.minutes, amount: row.amount, waived: row.waived, itemName: row.itemName,
      });
    }

    // ── Phase 4: per-customer percentages and streaks ──
    // Everything is measured over the most recent OVERAGE_ALERTER_CYCLES
    // cycles. The floor is a calendar month, not "the customer's last three
    // entries": a customer who overaged in January, February and August has not
    // been over for three cycles running, and counting their entries would say
    // they had. Anything older drops out, and a customer with nothing left
    // drops off the list.
    const newestMonth = [...byCustomer.values()]
      .flatMap(rec => [...rec.months.keys()])
      .reduce((a, b) => (b > a ? b : a), '');
    const monthFloor = newestMonth ? shiftYearMonth(newestMonth, -(OVERAGE_ALERTER_CYCLES - 1)) : null;

    const results = [];
    for (const rec of byCustomer.values()) {
      const months = [...rec.months.values()]
        .filter(m => !monthFloor || m.month >= monthFloor)
        .sort((a, b) => a.month.localeCompare(b.month));
      if (months.length === 0) continue;
      for (const m of months) {
        const totalMinutes = m.minutes + m.waivedMinutes;
        // "% over plan" = overage minutes as a share of the plan. A 400-minute
        // plan with 668 overage minutes is 167% over.
        m.pctOverPlan = rec.planMinutes > 0 ? (totalMinutes / rec.planMinutes) * 100 : null;
        m.totalMinutes = totalMinutes;
        m.totalAmount  = m.amount + m.waivedAmount;
        m.fullyWaived  = m.minutes === 0 && m.waivedMinutes > 0;
      }
      const { maxStreak, currentStreak } = overageStreaks(months.map(m => m.month));
      results.push({
        ...rec,
        months,
        monthCount: months.length,
        firstMonth: months[0]?.month || null,
        lastMonth:  months[months.length - 1]?.month || null,
        maxStreak,
        currentStreak,
        totalMinutes: months.reduce((s, m) => s + m.totalMinutes, 0),
        totalAmount:  months.reduce((s, m) => s + m.totalAmount, 0),
        // Worst single month, for sorting/triage.
        peakPctOverPlan: months.reduce((s, m) => m.pctOverPlan != null && m.pctOverPlan > s ? m.pctOverPlan : s, 0),
      });
      job.done = results.length;
    }
    results.sort((a, b) => b.currentStreak - a.currentStreak || b.totalAmount - a.totalAmount);

    // The most recent usage month anywhere in the data — the client uses this
    // to tell an ongoing streak from one that ended months ago.
    const latestMonth = results.reduce((s, r) => (r.lastMonth && r.lastMonth > s ? r.lastMonth : s), '');

    job.results = results;
    job.total = results.length;
    job.done = results.length;
    job.latestMonth = latestMonth || null;
    job.windowCutoffDate = cutoffDate;
    job.windowMonths = OVERAGE_ALERTER_WINDOW_MONTHS;
    job.cycles = OVERAGE_ALERTER_CYCLES;
    job.monthFloor = monthFloor;
    job.status = 'done';
    job.phase = 'done';
    job.finishedAt = Date.now();
    // Calibrate the next run's estimate off this one.
    saveOverageCalibration(
      Object.values(job.prefetch || {}).reduce((s, n) => s + (Number(n) || 0), 0),
      job.finishedAt - job.startedAt,
    );
  } catch (e) {
    console.error('[overage-alerter] job failed:', e.message);
    job.status = 'error';
    job.error = e.message;
    job.finishedAt = Date.now();
  }
}

app.post('/api/overage-alerter/run', requireRole(...OVERAGE_ALERTER_ROLES), (req, res) => {
  const jobId = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  overageAlerterJobs.set(jobId, {
    status: 'running',
    phase: 'starting',
    prefetch: {},
    itemsResolved: {},
    results: [],
    total: 0,
    done: 0,
    invoiceCount: 0,
    startedAt: Date.now(),
    finishedAt: null,
  });

  runOverageAlerterJob(jobId).catch(err => {
    const job = overageAlerterJobs.get(jobId);
    if (job) { job.status = 'error'; job.error = err.message; }
  });

  const cutoff = Date.now() - 2 * 60 * 60 * 1000;
  for (const [id, j] of overageAlerterJobs.entries()) {
    if ((j.finishedAt || j.startedAt) < cutoff) overageAlerterJobs.delete(id);
  }

  // Hand back the expected duration up front so the progress panel opens with a
  // real countdown instead of "estimating…" for the first few seconds.
  const cal = loadOverageCalibration();
  res.json({ jobId, estimatedSeconds: Math.round(cal.totalMs / 1000) });
});

app.get('/api/overage-alerter/stream/:jobId', requireRole(...OVERAGE_ALERTER_ROLES), (req, res) => {
  const job = overageAlerterJobs.get(req.params.jobId);
  if (!job) return res.status(404).json({ error: 'Job not found' });

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  const interval = setInterval(() => {
    const current = overageAlerterJobs.get(req.params.jobId);
    if (!current) { clearInterval(interval); res.end(); return; }
    const payload = {
      done: current.done, total: current.total, status: current.status,
      phase: current.phase, prefetch: current.prefetch, invoiceCount: current.invoiceCount,
      ...overageAlerterProgress(current),
    };
    res.write(`data: ${JSON.stringify({ type: 'progress', ...payload })}\n\n`);
    if (current.status === 'done' || current.status === 'error') {
      res.write(`data: ${JSON.stringify({ type: 'done', ...payload, error: current.error || null })}\n\n`);
      clearInterval(interval);
      res.end();
    }
  }, 700);

  req.on('close', () => clearInterval(interval));
});

app.get('/api/overage-alerter/results/:jobId', requireRole(...OVERAGE_ALERTER_ROLES), (req, res) => {
  const job = overageAlerterJobs.get(req.params.jobId);
  if (!job) return res.status(404).json({ error: 'Job not found' });
  // Carries the same estimate as the stream — this endpoint is also the
  // fallback the client polls when the stream is cut short mid-run.
  res.json({ ...job, ...overageAlerterProgress(job) });
});

// ─── Overage Outreach (ChargeOver canned email) ──────────────────────────────
// Lets billing email a repeat-overage customer straight from the alerter, using
// a ChargeOver email template ("canned email") on that customer's own tenant.
// Going through ChargeOver rather than Zendesk means branding and the sending
// address come from whichever instance the customer lives in — AL mail looks
// like AL, RS like RS — with no brand mapping on our side.
//
// SAFETY: ChargeOver's POST /customer/:id/_action/email treats `message_id` as
// OPTIONAL, and when it is omitted it sends a DEFAULT WELCOME MESSAGE. Emailing
// a years-old client a welcome note is precisely the kind of mistake that is
// impossible to take back, so every path here refuses to call the endpoint
// unless a template id has been configured for that tenant.
//
// ChargeOver records every send in its own Email Log (Report Center → Logs),
// which stays the authoritative record. The log kept here is a local index so
// the portal can show a last-sent date and enforce the re-send window without
// an API that ChargeOver doesn't expose.
const OVERAGE_OUTREACH_CONFIG_FILE = path.join(__dirname, 'overage-outreach-config.json');
const OVERAGE_OUTREACH_LOG_FILE    = path.join(__dirname, 'overage-outreach-log.json');
const OVERAGE_OUTREACH_COOLDOWN_DAYS = 30;

function loadOutreachConfig() {
  try {
    const c = JSON.parse(fs.readFileSync(OVERAGE_OUTREACH_CONFIG_FILE, 'utf8'));
    return { AL: c.AL || {}, RS: c.RS || {} };
  } catch { return { AL: {}, RS: {} }; }
}

function saveOutreachConfig(cfg) {
  const tmp = `${OVERAGE_OUTREACH_CONFIG_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2));
  fs.renameSync(tmp, OVERAGE_OUTREACH_CONFIG_FILE);
}

function loadOutreachLog() {
  try { return JSON.parse(fs.readFileSync(OVERAGE_OUTREACH_LOG_FILE, 'utf8')); } catch { return {}; }
}

// Write via a temp file and rename. A plain writeFileSync that is interrupted
// (deploy, crash, full disk) leaves a truncated file, and since a parse failure
// falls back to {} that would silently erase the entire send history — the one
// piece of state here that cannot be reconstructed from anywhere else.
// rename() is atomic within a filesystem, so a reader sees either the old file
// or the new one, never a half-written one.
function saveOutreachLog(log) {
  const tmp = `${OVERAGE_OUTREACH_LOG_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(log, null, 2));
  fs.renameSync(tmp, OVERAGE_OUTREACH_LOG_FILE);
}

// Sends are read-modify-write against that file. Two billers clicking at the
// same moment would otherwise both read the pre-send log and the second write
// would drop the first person's entry — losing a record of an email that really
// was sent. Serialising the send handler on one promise chain removes the race;
// this is a single Node process, so an in-process queue is sufficient.
let outreachWriteChain = Promise.resolve();
function withOutreachLock(fn) {
  const run = outreachWriteChain.then(fn, fn);
  // Keep the chain alive even when a send rejects.
  outreachWriteChain = run.then(() => {}, () => {});
  return run;
}

// ─── Overage Outreach: Monday mirror ─────────────────────────────────────────
// Every reach-out is written to a Monday board in the Billing workspace: one
// item per customer, one subitem per email. That gives billing a place to read
// and annotate the history outside this portal, and it means the record
// survives anything that happens to this server.
//
// The parent item carries a "Last Reach Out" date and a "Reach Outs" count that
// are updated on every send. The alerter needs a last-sent date for roughly a
// thousand visible rows, and reading a rollup column costs one paginated query
// where walking every subitem would get slower as history accumulates.
const MONDAY_OUTREACH = {
  boardId:    process.env.MONDAY_OUTREACH_BOARD_ID    || '',
  subBoardId: process.env.MONDAY_OUTREACH_SUBBOARD_ID || '',
  col: {
    tenant: process.env.MONDAY_OUTREACH_COL_TENANT || '',
    coId:   process.env.MONDAY_OUTREACH_COL_CO_ID  || '',
    email:  process.env.MONDAY_OUTREACH_COL_EMAIL  || '',
    last:   process.env.MONDAY_OUTREACH_COL_LAST   || '',
    count:  process.env.MONDAY_OUTREACH_COL_COUNT  || '',
    link:   process.env.MONDAY_OUTREACH_COL_LINK   || '',
    plan:   process.env.MONDAY_OUTREACH_COL_PLAN   || '',
  },
  sub: {
    sentBy:   process.env.MONDAY_OUTREACH_SUBCOL_SENT_BY   || '',
    sentTo:   process.env.MONDAY_OUTREACH_SUBCOL_SENT_TO   || '',
    template: process.env.MONDAY_OUTREACH_SUBCOL_TEMPLATE  || '',
    override: process.env.MONDAY_OUTREACH_SUBCOL_OVERRIDE  || '',
    usage:    process.env.MONDAY_OUTREACH_SUBCOL_USAGE     || '',
    streak:   process.env.MONDAY_OUTREACH_SUBCOL_STREAK    || '',
    plan:     process.env.MONDAY_OUTREACH_SUBCOL_PLAN      || '',
    date:     'date0',   // Monday's default subitem date column
  },
};

function mondayOutreachConfigured() {
  return !!(process.env.MONDAY_API_KEY && MONDAY_OUTREACH.boardId && MONDAY_OUTREACH.col.coId);
}

// GraphQL variables rather than string interpolation — company names carry
// quotes and apostrophes that would otherwise break the query or, worse, be
// injected into it.
async function mondayGql(query, variables) {
  const resp = await axios.post('https://api.monday.com/v2',
    { query, variables },
    { headers: { Authorization: process.env.MONDAY_API_KEY, 'Content-Type': 'application/json' }, timeout: 25000 });
  if (resp.data?.errors) throw new Error(JSON.stringify(resp.data.errors).slice(0, 300));
  return resp.data?.data;
}

// "TENANT:id" → { itemId, lastReachOut, reachOuts }. Cached briefly: the table
// asks for this on every load and the data only changes when someone sends.
let mondayOutreachCache = { at: 0, index: null };
const MONDAY_OUTREACH_CACHE_MS = 60 * 1000;

async function fetchMondayOutreachIndex(force = false) {
  if (!mondayOutreachConfigured()) return {};
  if (!force && mondayOutreachCache.index && Date.now() - mondayOutreachCache.at < MONDAY_OUTREACH_CACHE_MS) {
    return mondayOutreachCache.index;
  }
  const index = {};
  let cursor = null;
  const fields = `id name column_values (ids: ["${MONDAY_OUTREACH.col.tenant}","${MONDAY_OUTREACH.col.coId}","${MONDAY_OUTREACH.col.last}","${MONDAY_OUTREACH.col.count}"]) { id text }`;
  do {
    const query = cursor
      ? `query ($cursor: String!) { next_items_page (limit: 200, cursor: $cursor) { cursor items { ${fields} } } }`
      : `query ($board: [ID!]) { boards (ids: $board) { items_page (limit: 200) { cursor items { ${fields} } } } }`;
    const data = await mondayGql(query, cursor ? { cursor } : { board: [MONDAY_OUTREACH.boardId] });
    const page = cursor ? data?.next_items_page : data?.boards?.[0]?.items_page;
    if (!page) break;
    for (const item of page.items || []) {
      const cv = {};
      for (const c of item.column_values || []) cv[c.id] = c.text;
      const tenant = String(cv[MONDAY_OUTREACH.col.tenant] || '').trim().toUpperCase();
      const coId   = String(cv[MONDAY_OUTREACH.col.coId] || '').trim();
      if (!tenant || !coId) continue;
      index[`${tenant}:${coId}`] = {
        itemId: item.id,
        lastReachOut: cv[MONDAY_OUTREACH.col.last] || null,
        reachOuts: parseInt(cv[MONDAY_OUTREACH.col.count], 10) || 0,
      };
    }
    cursor = page.cursor;
  } while (cursor);

  mondayOutreachCache = { at: Date.now(), index };
  return index;
}

// Find the customer's item, creating it the first time they're contacted.
// The local log remembers the item id so the usual path is a straight write;
// the board search is the fallback for when that mapping is missing (fresh
// server, restored file) and stops us creating a duplicate item.
async function ensureMondayOutreachItem({ tenant, customerId, company, email, coUrl, knownItemId }) {
  const colVals = {};
  if (MONDAY_OUTREACH.col.tenant) colVals[MONDAY_OUTREACH.col.tenant] = { labels: [tenant] };
  if (MONDAY_OUTREACH.col.coId)   colVals[MONDAY_OUTREACH.col.coId]   = String(customerId);
  if (MONDAY_OUTREACH.col.email && email) colVals[MONDAY_OUTREACH.col.email] = { email, text: email };
  if (MONDAY_OUTREACH.col.link && coUrl)  colVals[MONDAY_OUTREACH.col.link]  = { url: coUrl, text: 'ChargeOver' };

  // Always consult the board. The reach-out count has to come from Monday, not
  // from local state: the local log can be cleared or restored on a new server,
  // and a count that silently restarts at 1 would misrepresent how many times a
  // customer has actually been contacted. Monday is the shared record, so it
  // owns the tally.
  const index = await fetchMondayOutreachIndex(true);
  const hit = index[`${tenant}:${customerId}`];
  const itemId = knownItemId || hit?.itemId || null;

  if (itemId) {
    // Refresh the contact details rather than leaving whatever was captured the
    // first time. Emails and company names change in ChargeOver, and a stale
    // address on the board is actively misleading about where mail is going.
    if (Object.keys(colVals).length) {
      await mondayGql(
        `mutation ($board: ID!, $item: ID!, $vals: JSON!) {
           change_multiple_column_values (board_id: $board, item_id: $item, column_values: $vals) { id }
         }`,
        { board: MONDAY_OUTREACH.boardId, item: itemId, vals: JSON.stringify(colVals) });
    }
    if (company) {
      await mondayGql(
        `mutation ($board: ID!, $item: ID!, $name: JSON!) {
           change_simple_column_value (board_id: $board, item_id: $item, column_id: "name", value: $name) { id }
         }`,
        { board: MONDAY_OUTREACH.boardId, item: itemId, name: company }).catch(() => {});
    }
    return { itemId, reachOuts: hit?.reachOuts || 0 };
  }

  const data = await mondayGql(
    `mutation ($board: ID!, $name: String!, $vals: JSON!) {
       create_item (board_id: $board, item_name: $name, column_values: $vals) { id }
     }`,
    { board: MONDAY_OUTREACH.boardId, name: company || `ChargeOver #${customerId}`, vals: JSON.stringify(colVals) });
  return { itemId: data?.create_item?.id || null, reachOuts: 0 };
}

// A plain-language summary of why this customer was contacted, written onto the
// reach-out itself. Usage moves every month, so a snapshot taken at send time is
// the only version that still makes sense when someone reads the board later.
function formatUsageSnapshot({ planMinutes, currentStreak, months }) {
  const lines = [];
  lines.push(planMinutes ? `Plan: ${Number(planMinutes).toLocaleString()} minutes/month`
                         : 'Plan: not set on the ChargeOver subscription');
  if (currentStreak) lines.push(`Billed an overage ${currentStreak} month${currentStreak === 1 ? '' : 's'} running.`);
  lines.push('');
  const recent = (Array.isArray(months) ? months : []).slice(-3);
  if (recent.length === 0) {
    lines.push('No overage months on record.');
  } else {
    lines.push(`Last ${recent.length} month${recent.length === 1 ? '' : 's'} of overage:`);
    for (const m of recent) {
      const mins = Number(m.totalMinutes) || 0;
      const pct  = m.pctOverPlan != null ? `${Math.round(m.pctOverPlan)}% over plan` : 'plan unknown';
      const amt  = Number(m.totalAmount) || 0;
      lines.push(`  ${m.month}: ${mins.toLocaleString()} overage min — ${pct} — $${amt.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);
    }
  }
  return lines.join('\n');
}

// One subitem per email, then refresh the parent's rollup columns.
async function recordMondayReachOut({ itemId, sentAt, sentBy, sentTo, templateId, override, reachOuts, usage }) {
  const day = String(sentAt).slice(0, 10);
  const subVals = {};
  if (MONDAY_OUTREACH.sub.date)     subVals[MONDAY_OUTREACH.sub.date]     = { date: day };
  if (MONDAY_OUTREACH.sub.sentBy)   subVals[MONDAY_OUTREACH.sub.sentBy]   = sentBy || '';
  if (MONDAY_OUTREACH.sub.sentTo && sentTo) subVals[MONDAY_OUTREACH.sub.sentTo] = { email: sentTo, text: sentTo };
  if (MONDAY_OUTREACH.sub.template) subVals[MONDAY_OUTREACH.sub.template] = String(templateId ?? '');
  if (MONDAY_OUTREACH.sub.override) subVals[MONDAY_OUTREACH.sub.override] = { checked: override ? 'true' : 'false' };
  if (usage) {
    if (MONDAY_OUTREACH.sub.usage)  subVals[MONDAY_OUTREACH.sub.usage]  = { text: formatUsageSnapshot(usage) };
    if (MONDAY_OUTREACH.sub.streak && usage.currentStreak) subVals[MONDAY_OUTREACH.sub.streak] = String(usage.currentStreak);
    if (MONDAY_OUTREACH.sub.plan   && usage.planMinutes)   subVals[MONDAY_OUTREACH.sub.plan]   = String(usage.planMinutes);
  }

  await mondayGql(
    `mutation ($parent: ID!, $name: String!, $vals: JSON!) {
       create_subitem (parent_item_id: $parent, item_name: $name, column_values: $vals) { id }
     }`,
    { parent: itemId, name: `Overage email — ${day}`, vals: JSON.stringify(subVals) });

  const parentVals = {};
  if (MONDAY_OUTREACH.col.last)  parentVals[MONDAY_OUTREACH.col.last]  = { date: day };
  if (MONDAY_OUTREACH.col.count) parentVals[MONDAY_OUTREACH.col.count] = String(reachOuts);
  if (MONDAY_OUTREACH.col.plan && usage?.planMinutes) parentVals[MONDAY_OUTREACH.col.plan] = String(usage.planMinutes);
  if (Object.keys(parentVals).length) {
    await mondayGql(
      `mutation ($board: ID!, $item: ID!, $vals: JSON!) {
         change_multiple_column_values (board_id: $board, item_id: $item, column_values: $vals) { id }
       }`,
      { board: MONDAY_OUTREACH.boardId, item: itemId, vals: JSON.stringify(parentVals) });
  }
  // The board changed, so the cached index is stale.
  mondayOutreachCache = { at: 0, index: null };
}

// Same "TENANT:id" key the alerter rows use — customer ids collide across AL
// and RS, so the tenant has to be part of the key.
function outreachKey(tenant, customerId) {
  return `${tenant}:${customerId}`;
}

function daysSince(iso) {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return null;
  return (Date.now() - t) / 86400000;
}

// Config + the whole send log. The client merges the log into the result rows so
// a last-sent date shows without re-running the six-minute audit.
app.get('/api/overage-alerter/outreach', requireRole(...OVERAGE_ALERTER_ROLES), async (req, res) => {
  const config = loadOutreachConfig();
  const log = loadOutreachLog();

  // Monday is the shared record — someone may have logged a reach-out there
  // that this server never saw. Merge it in, keeping whichever date is later,
  // so the table never shows a customer as less recently contacted than they
  // actually were. A Monday outage degrades to the local log rather than
  // failing the page.
  let mondayIndex = {};
  let mondayError = null;
  try {
    mondayIndex = await fetchMondayOutreachIndex();
  } catch (e) {
    mondayError = e.message;
    console.warn('[overage-outreach] monday index unavailable:', e.message);
  }
  for (const [key, m] of Object.entries(mondayIndex)) {
    if (!m.lastReachOut) continue;
    const local = log[key];
    const mondayAt = new Date(`${m.lastReachOut}T00:00:00Z`).toISOString();
    if (!local?.sentAt || mondayAt > local.sentAt) {
      log[key] = { ...(local || {}), sentAt: mondayAt, tenant: key.split(':')[0],
                   customerId: key.split(':')[1], mondayItemId: m.itemId,
                   reachOuts: m.reachOuts, fromMonday: !local?.sentAt };
    } else if (local && !local.mondayItemId) {
      log[key] = { ...local, mondayItemId: m.itemId };
    }
  }

  res.json({
    config,
    log,
    cooldownDays: OVERAGE_OUTREACH_COOLDOWN_DAYS,
    // Drives the "not set up yet" warning in the portal.
    ready: { AL: !!config.AL?.messageId, RS: !!config.RS?.messageId },
    monday: {
      configured: mondayOutreachConfigured(),
      boardUrl: MONDAY_OUTREACH.boardId
        ? `https://answeringlegal-unit.monday.com/boards/${MONDAY_OUTREACH.boardId}` : null,
      error: mondayError,
    },
  });
});

app.put('/api/overage-alerter/outreach/config', requireRole('super_admin', 'call_center_ops'), (req, res) => {
  const incoming = req.body || {};
  const cfg = loadOutreachConfig();
  for (const tenant of ['AL', 'RS']) {
    if (!(tenant in incoming)) continue;
    const raw = incoming[tenant]?.messageId;
    if (raw === null || raw === '' || raw === undefined) {
      cfg[tenant] = { ...cfg[tenant], messageId: null };
      continue;
    }
    const id = parseInt(String(raw), 10);
    if (!Number.isFinite(id) || id <= 0) {
      return res.status(400).json({ error: `${tenant}: template id must be a positive number` });
    }
    cfg[tenant] = { ...cfg[tenant], messageId: id, label: String(incoming[tenant]?.label || '').slice(0, 120) || null };
  }
  saveOutreachConfig(cfg);
  res.json({ config: cfg, ready: { AL: !!cfg.AL?.messageId, RS: !!cfg.RS?.messageId } });
});

app.post('/api/overage-alerter/outreach/send', requireRole(...OVERAGE_ALERTER_ROLES), async (req, res) => {
  // The cooldown check and the log write have to be one critical section: two
  // simultaneous clicks on the same customer must not both pass the cooldown.
  try {
    await withOutreachLock(() => handleOutreachSend(req, res));
  } catch (e) {
    if (!res.headersSent) res.status(500).json({ error: e.message });
  }
});

async function handleOutreachSend(req, res) {
  const tenant = String(req.body?.tenant || '').toUpperCase();
  const customerId = String(req.body?.customerId || '').trim();
  const override = req.body?.override === true;

  // Usage context comes from the audit the sender is looking at, so the board
  // records the same picture that justified the email. Sanitised rather than
  // trusted: only the fields we render, coerced to numbers, capped at the three
  // months we display.
  const rawUsage = req.body?.usage;
  const usage = rawUsage && typeof rawUsage === 'object' ? {
    planMinutes:   Number(rawUsage.planMinutes) || null,
    currentStreak: Number(rawUsage.currentStreak) || null,
    months: (Array.isArray(rawUsage.months) ? rawUsage.months : []).slice(-3).map(m => ({
      month:        String(m?.month || '').slice(0, 7),
      totalMinutes: Number(m?.totalMinutes) || 0,
      pctOverPlan:  m?.pctOverPlan == null ? null : Number(m.pctOverPlan),
      totalAmount:  Number(m?.totalAmount) || 0,
    })).filter(m => /^\d{4}-\d{2}$/.test(m.month)),
  } : null;

  if (!['AL', 'RS'].includes(tenant)) return res.status(400).json({ error: 'tenant must be AL or RS' });
  if (!customerId) return res.status(400).json({ error: 'customerId is required' });

  const cfg = loadOutreachConfig();
  const messageId = cfg[tenant]?.messageId;
  // The guard that matters: no template configured means ChargeOver would fall
  // back to its welcome email. Refuse rather than send the wrong thing.
  if (!messageId) {
    return res.status(400).json({
      error: `No ChargeOver email template is configured for ${tenant}. Set one in the portal before sending — without it ChargeOver sends a welcome email instead.`,
    });
  }

  const log = loadOutreachLog();
  const key = outreachKey(tenant, customerId);
  const previous = log[key];
  if (previous?.sentAt && !override) {
    const age = daysSince(previous.sentAt);
    if (age != null && age < OVERAGE_OUTREACH_COOLDOWN_DAYS) {
      return res.status(409).json({
        error: 'cooldown',
        message: `Last emailed ${Math.floor(age)} day${Math.floor(age) === 1 ? '' : 's'} ago. The re-send window is ${OVERAGE_OUTREACH_COOLDOWN_DAYS} days.`,
        lastSentAt: previous.sentAt,
        daysAgo: Math.floor(age),
      });
    }
  }

  // Confirm the customer exists and capture who the mail will actually reach,
  // so the log records the real recipient rather than what the browser claimed.
  let customer = null;
  try {
    customer = await lookupChargeoverById(tenant, customerId);
  } catch (e) {
    return res.status(502).json({ error: `ChargeOver lookup failed: ${e.message}` });
  }
  if (!customer) return res.status(404).json({ error: `Customer ${customerId} not found in ${tenant}` });

  try {
    await chargeoverPost(tenant, `/customer/${encodeURIComponent(customerId)}/_action/email`, { message_id: messageId });
  } catch (e) {
    const detail = e.response?.data?.message || e.message;
    console.error(`[overage-outreach] send failed ${key}:`, detail);
    return res.status(502).json({ error: `ChargeOver refused the send: ${detail}` });
  }

  const entry = {
    sentAt: new Date().toISOString(),
    tenant,
    customerId,
    company: customer.company || null,
    toEmail: customer.email || null,
    messageId,
    byEmail: req.user?.email || null,
    // Kept so an override is visible in the history rather than silent.
    override: override && !!previous,
  };

  // Record locally FIRST. The email has already left ChargeOver at this point,
  // so the one unacceptable outcome is finishing with no record of it. The
  // local write is synchronous and cannot fail on a network problem; Monday is
  // mirrored afterwards and is allowed to fail without losing the fact of the
  // send.
  log[key] = {
    ...entry,
    previousSentAt: previous?.sentAt || null,
    reachOuts: (previous?.reachOuts || 0) + 1,
    mondayItemId: previous?.mondayItemId || null,
    mondaySynced: false,
  };
  saveOutreachLog(log);

  let mondayWarning = null;
  if (mondayOutreachConfigured()) {
    try {
      const { itemId, reachOuts: priorReachOuts } = await ensureMondayOutreachItem({
        tenant, customerId,
        company: customer.company,
        email: customer.email,
        coUrl: customer.coUrl || chargeoverCustomerUrl(tenant, customerId),
        knownItemId: previous?.mondayItemId || null,
      });
      if (!itemId) throw new Error('Monday did not return an item id');
      // Whichever record has seen more sends wins, so neither a cleared local
      // log nor a board edit can quietly lower the count.
      const reachOuts = Math.max(priorReachOuts, previous?.reachOuts || 0) + 1;
      await recordMondayReachOut({
        itemId, sentAt: entry.sentAt,
        sentBy: req.user?.name || req.user?.email || null,
        sentTo: entry.toEmail, templateId: messageId,
        override: entry.override, reachOuts, usage,
      });
      log[key] = { ...log[key], mondayItemId: itemId, mondaySynced: true, reachOuts };
      saveOutreachLog(log);
    } catch (e) {
      // The customer HAS been emailed. Surface the mirroring failure without
      // implying the send failed, and leave mondaySynced false so it's visible.
      mondayWarning = `The email was sent, but writing it to the Monday board failed: ${e.message}`;
      console.error(`[overage-outreach] monday mirror failed ${key}:`, e.message);
    }
  }

  res.json({ ok: true, entry: log[key], warning: mondayWarning });
}

// ─── Salesperson Auditor ─────────────────────────────────────────────────────
// Same CSV as the minute auditor, different question: is the CO salesperson
// field on the matched customer a real salesperson? Real salespeople in CO
// are admins with login_count === 0 (they cannot log in) — anything else in
// the field (Karla/Debbie/other logged-in staff, Salesforce IDs, numeric
// junk, blanks) is a misassignment and gets flagged. Only customers created
// within the last SALESPERSON_AUDITOR_WINDOW_YEARS are checked; older
// customers predate the salesperson concept.
const SALESPERSON_AUDITOR_ROLES = ['super_admin', 'call_center_ops', 'billing'];
const SALESPERSON_AUDITOR_WINDOW_YEARS = 4;
const salespersonAuditorUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 15 * 1024 * 1024 } });
const salespersonAuditorJobs = new Map();

async function fetchSalespersonAllowlist(progressCb) {
  const allow = new Set();
  const adminsByTenant = { AL: [], RS: [] };
  for (const tenant of ['AL', 'RS']) {
    if (!CHARGEOVER_TENANTS[tenant]?.auth) continue;
    const list = await chargeoverListAll(tenant, '/admin', {}, n => progressCb?.(tenant + ' admins', n));
    adminsByTenant[tenant] = list;
    for (const a of list) {
      if (Number(a.login_count) === 0) {
        const email = String(a.email || '').trim().toLowerCase();
        if (email) allow.add(email);
      }
    }
  }
  return { allow, adminsByTenant };
}

// Read the raw salesperson custom-field value straight off the customer
// record — NOT resolveInPrefetched's `salesperson`, which nulls anything
// without an @. Non-email junk (numeric IDs, Salesforce IDs) is exactly
// what this auditor is supposed to surface.
function rawSalespersonValue(cust, tenant) {
  if (!cust) return '';
  const raw = tenant === 'AL' ? cust.custom_6 : cust.custom_2;
  return String(raw || '').trim();
}

async function runSalespersonAuditorJob(jobId, rows) {
  const job = salespersonAuditorJobs.get(jobId);
  if (!job) return;

  job.phase = 'prefetching';
  job.prefetch = {};
  const prefetched = { AL: null, RS: null };
  let allowlist = new Set();
  try {
    const updateProgress = (label, n) => { job.prefetch[label] = n; };
    const [al, rs, allowRes] = await Promise.all([
      prefetchTenantData('AL', updateProgress),
      prefetchTenantData('RS', updateProgress),
      fetchSalespersonAllowlist(updateProgress),
    ]);
    prefetched.AL = al;
    prefetched.RS = rs;
    allowlist = allowRes.allow;
    job.allowlistSize = allowlist.size;
    job.allowlist = [...allowlist].sort();
  } catch (e) {
    console.error('[salesperson-auditor] prefetch failed:', e.message);
    job.status = 'error';
    job.error = 'ChargeOver prefetch failed: ' + e.message;
    job.finishedAt = Date.now();
    return;
  }

  // Rolling window: (today - N years). Any customer whose CO write_datetime
  // is at or after this date must have a real salesperson assigned.
  const cutoffDate = new Date();
  cutoffDate.setFullYear(cutoffDate.getFullYear() - SALESPERSON_AUDITOR_WINDOW_YEARS);
  const cutoffStr = cutoffDate.toISOString().slice(0, 10);
  job.cutoffDate = cutoffStr;

  job.phase = 'matching';
  for (const row of rows) {
    const result = {
      client: row.client,
      coCustomerId: row.coCustomerId,
      clientType: row.clientType,
      billingCategory: row.billingCategory,
      tenant: null,
      customerId: null,
      coCompany: null,
      createdAt: null,
      salesperson: '',
      inWindow: null,
      flagged: false,
      flagReason: null,
      error: null,
      coUrl: null,
    };

    if (!row.coCustomerId) {
      result.error = 'No COCustomerId';
      job.results.push(result);
      job.done++;
      continue;
    }

    const tenantHint = ['AL', 'RS'].includes(row.clientType) ? row.clientType : null;
    const co = resolveInPrefetched(prefetched, tenantHint, row.coCustomerId, row.client);
    if (!co) {
      result.error = 'Not found in ChargeOver';
      job.results.push(result);
      job.done++;
      continue;
    }
    result.tenant       = co.tenant;
    result.customerId   = co.customerId;
    result.coCompany    = co.company;
    result.createdAt    = co.createdAt;
    result.coUrl        = co.url;

    const cust = prefetched[co.tenant]?.customerById.get(String(co.customerId));
    const raw  = rawSalespersonValue(cust, co.tenant);
    result.salesperson = raw;

    result.inWindow = !!(co.createdAt && co.createdAt >= cutoffStr);

    if (result.inWindow) {
      if (!raw) {
        result.flagged = true;
        result.flagReason = 'Unassigned';
      } else if (!allowlist.has(raw.toLowerCase())) {
        result.flagged = true;
        result.flagReason = 'Not a salesperson';
      }
    }

    job.results.push(result);
    job.done++;
  }

  job.status = 'done';
  job.finishedAt = Date.now();
}

app.post('/api/salesperson-auditor/upload', requireRole(...SALESPERSON_AUDITOR_ROLES), salespersonAuditorUpload.single('file'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
  let text;
  try { text = req.file.buffer.toString('utf8'); }
  catch (e) { return res.status(400).json({ error: 'Could not read file as text' }); }
  let rows;
  try { rows = parsePercentageCsv(text); }
  catch (e) { return res.status(400).json({ error: 'Failed to parse CSV: ' + e.message }); }
  if (rows.length === 0) return res.status(400).json({ error: 'No data rows found in CSV' });

  const jobId = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  salespersonAuditorJobs.set(jobId, {
    status: 'running',
    results: [],
    total: rows.length,
    done: 0,
    startedAt: Date.now(),
    finishedAt: null,
    filename: req.file.originalname || 'upload.csv',
  });

  runSalespersonAuditorJob(jobId, rows).catch(err => {
    const job = salespersonAuditorJobs.get(jobId);
    if (job) { job.status = 'error'; job.error = err.message; }
  });

  const cutoff = Date.now() - 2 * 60 * 60 * 1000;
  for (const [id, j] of salespersonAuditorJobs.entries()) {
    if ((j.finishedAt || j.startedAt) < cutoff) salespersonAuditorJobs.delete(id);
  }

  res.json({ jobId, total: rows.length });
});

app.get('/api/salesperson-auditor/stream/:jobId', requireRole(...SALESPERSON_AUDITOR_ROLES), (req, res) => {
  const { jobId } = req.params;
  const job = salespersonAuditorJobs.get(jobId);
  if (!job) return res.status(404).json({ error: 'Job not found' });

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  let sent = 0;
  const interval = setInterval(() => {
    const current = salespersonAuditorJobs.get(jobId);
    if (!current) { clearInterval(interval); res.end(); return; }
    while (sent < current.results.length) {
      res.write(`data: ${JSON.stringify({ type: 'result', result: current.results[sent], done: current.done, total: current.total })}\n\n`);
      sent++;
    }
    res.write(`data: ${JSON.stringify({ type: 'progress', done: current.done, total: current.total, status: current.status, phase: current.phase || null, prefetch: current.prefetch || null })}\n\n`);
    if (current.status === 'done' || current.status === 'error') {
      res.write(`data: ${JSON.stringify({ type: 'done', done: current.done, total: current.total, status: current.status, phase: current.phase || null, prefetch: current.prefetch || null, cutoffDate: current.cutoffDate || null, allowlistSize: current.allowlistSize || null, error: current.error || null })}\n\n`);
      clearInterval(interval);
      res.end();
    }
  }, 700);

  req.on('close', () => clearInterval(interval));
});

app.get('/api/salesperson-auditor/results/:jobId', requireRole(...SALESPERSON_AUDITOR_ROLES), (req, res) => {
  const { jobId } = req.params;
  const job = salespersonAuditorJobs.get(jobId);
  if (!job) return res.status(404).json({ error: 'Job not found' });
  res.json(job);
});

// ─── Belize Grid Watch (ESM router, dynamic import) ──────────────────────────
// gridwatch.mjs / bel-scraper.mjs use ESM; this file is CommonJS, so we
// lazy-load via dynamic import and gate at the mount. MUST be registered
// before the SPA catch-all below or every /api/grid/* request falls through
// to index.html.
let _gridwatchRouter = null;
import('./gridwatch.mjs')
  .then(m => { _gridwatchRouter = m.default; console.log('✅ Belize Grid Watch router loaded'); })
  .catch(err => console.error('❌ Failed to load Belize Grid Watch:', err.message));

// ─── AI Receptionist Testing Platform ────────────────────────────────────────
// Self-contained in ./qa: SQLite data layer, Claude brief generation, the
// assignment engine and CSV/PDF export. Role gating lives on its own routes.
const { router: qaRouter } = require('./qa/routes');
app.use('/api/qa', qaRouter);
app.use('/api/ai-bot-qc', require('./ai-bot-qc/routes'));
const _onboardingRoutes = require('./server/onboarding/routes');
const _publicApplyRoutes = require('./server/onboarding/public-routes').build({
  broadcast: _onboardingRoutes.__broadcast,
});
// Public, unauthenticated candidate application endpoints. Mounted BEFORE the
// authenticated onboarding routes so they are not caught by requireRole.
app.use('/api/public/apply', _publicApplyRoutes);
app.use('/api/onboarding', requireRole('super_admin', 'onboarding'), _onboardingRoutes);

// ─── Ornament Contest ─────────────────────────────────────────────────────────
// Public voting + admin results. The public routes mount BEFORE the SPA
// catch-all and carry no auth; the admin routes are gated to Ops roles.
app.use('/api/public/ornament-contest', require('./server/ornament-contest/public-routes'));
app.use('/api/ornament-contest', requireRole('super_admin', 'call_center_ops'), require('./server/ornament-contest/admin-routes'));

app.use('/api/grid', requireRole('super_admin', 'staffing'), (req, res, next) => {
  if (!_gridwatchRouter) return res.status(503).json({ error: 'Grid Watch initializing' });
  return _gridwatchRouter(req, res, next);
});

// ─── React SPA Catch-All ─────────────────────────────────────────────────────
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'app', 'index.html'));
});

// ─── Start ────────────────────────────────────────────────────────────────────

app.listen(PORT, () => {
  console.log(`✅ Call Center Ops Backend running on port ${PORT}`);
  console.log(`   App: http://localhost:${PORT}/`);
});
