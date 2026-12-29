'use strict';
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const cookieSession = require('cookie-session');
const { getSettings } = require('./db');
const C = require('./lib/constants');
const dates = require('./lib/dates');
const { fmt } = require('./lib/money');
const { autoNextTime } = require('./services');
const i18n = require('./lib/i18n');
const { icon } = require('./lib/icons');
const { unreadCount } = require('./lib/mail');
const { bellFor } = require('./lib/reminders');
const push = require('./lib/push');

// Display names (Chinese source text; English comes from en.json).
const QUOTE_STATUS = { draft: '草稿', sent: '已发出', accepted: '已接受', rejected: '被拒绝', superseded: '已被新版取代' };
const ROLE_NAME = { owner: '老板', sales: '销售', ops: '运营' };
const GROUP_NAME = { MK: 'Musang King', BT: 'Black Thorn', BRANDED: '名种' };
const KIND_NAME = { stage: '阶段', quote: '报价', note: '备注', call: '电话', whatsapp: 'WhatsApp', email: '邮件', payment: '收款', event: '活动' };

function cookieLang(req) {
  const m = /(?:^|;\s*)lang=(\w+)/.exec(req.headers.cookie || '');
  if (m && i18n.LANGS.includes(m[1])) return m[1];
  // No choice made yet: the language set in Settings (English unless changed).
  return i18n.pickLang(req.settings.default_lang || 'en');
}

// Who can do what. The Super Owner (one account, users.is_super) can do everything. An Owner sees everything,
// but 'super' permissions stay with the Super Owner. Until someone is made Super Owner, every Owner has them.
const PERMS = {
  money_edit: ['super'], // product prices, price rules, wholesale and supplier costs, bank details
  users_edit: ['super'],
  backup: ['super'], // the backup file holds everyone's password hash
  see_cost: ['owner'],
  settings: ['owner'],
  costs: ['owner'],
  crm_edit: ['owner', 'sales'],
  deal_delete: ['owner'],
  quote_edit: ['owner', 'sales'],
  event_edit: ['owner', 'sales', 'ops'],
  staff_edit: ['owner', 'ops'],
  payments: ['owner', 'sales', 'ops'],
  supplier_edit: ['owner', 'ops'],
};

function can(user, perm) {
  if (!user) return false;
  const roles = PERMS[perm] || [];
  if (roles.includes('super') && user.role === 'owner' && (user.is_super || !user.supers)) return true;
  return roles.includes(user.role);
}

// SQLite stores UTC; show Malaysia time (UTC+8).
function localTime(ts) {
  if (!ts) return '';
  const t = new Date(String(ts).replace(' ', 'T') + 'Z');
  if (Number.isNaN(t.getTime())) return ts;
  return new Date(t.getTime() + 8 * 3600 * 1000).toISOString().slice(0, 16).replace('T', ' ');
}

async function sessionSecret(db) {
  if (process.env.SESSION_SECRET) return process.env.SESSION_SECRET;
  let row = await db.get(`SELECT value FROM settings WHERE key = 'session_secret'`);
  if (!row) {
    const v = crypto.randomBytes(32).toString('hex');
    await db.run(`INSERT INTO settings (key, value) VALUES ('session_secret', ?)`, v);
    row = { value: v };
  }
  return row.value;
}

async function createApp(db) {
  const app = express();
  app.set('view engine', 'ejs');
  app.set('views', path.join(__dirname, '..', 'views'));
  app.set('trust proxy', 1);
  app.disable('x-powered-by');
  app.locals.db = db;
  // Changes on every restart, so browsers fetch new CSS/JS after an update.
  app.locals.v = Date.now().toString(36);
  app.locals.ET = require('./lib/eventtime');
  app.locals.FIELD = require('./lib/fieldnames');

  // Same amount-in-words code in the browser as on the server.
  const moneySrc = require('fs').readFileSync(path.join(__dirname, 'lib', 'money.js'), 'utf8');
  const wordsJs = `(function(){var module={exports:{}};${moneySrc}\nwindow.Money=module.exports;})();`;
  app.get('/static/words.js', (req, res) => res.type('application/javascript').send(wordsJs));
  app.use('/static', express.static(path.join(__dirname, '..', 'public'), { maxAge: '1h' }));
  // WhatsApp Cloud API webhook: raw body (to check Meta's signature), no login, no form token.
  app.use('/webhooks/whatsapp', express.raw({ type: '*/*', limit: '2mb' }));
  require('./lib/wacloud').routes(app, db);
  app.use(express.urlencoded({ extended: true, parameterLimit: 10000, limit: '2mb' }));
  app.use('/push', express.json({ limit: '20kb' }));
  app.use(cookieSession({
    name: 'dury',
    keys: [await sessionSecret(db)],
    maxAge: 14 * 24 * 3600 * 1000,
    sameSite: 'lax',
    httpOnly: true,
  }));
  // HTTPS-only cookie when the request really came over HTTPS (works behind Render, Railway or cPanel/Passenger).
  app.use((req, res, next) => {
    if (req.sessionOptions) req.sessionOptions.secure = req.secure && process.env.INSECURE_COOKIE !== '1';
    next();
  });

  // Load user, settings and view helpers.
  app.use(async (req, res, next) => {
    req.db = db;
    req.settings = await getSettings(db);
    if (req.session.uid) {
      req.user = await db.get(`SELECT id, name, username, role, is_super,
        (SELECT COUNT(*) FROM users WHERE is_super = 1 AND active = 1) supers FROM users WHERE id = ? AND active = 1`, req.session.uid);
      if (!req.user) req.session.uid = null;
    }
    if (!req.session.csrf) req.session.csrf = crypto.randomBytes(16).toString('hex');
    const flash = req.session.flash;
    req.session.flash = null;
    req.flash = (type, msg) => { req.session.flash = { type, msg }; };
    req.lang = cookieLang(req);
    req.t = i18n.translator(req.lang);
    Object.assign(res.locals, {
      lang: req.lang, t: req.t, originalUrl: req.originalUrl, icon, mailUnread: 0, bell: { count: 0, items: [] },
      user: req.user, settings: req.settings, csrf: req.session.csrf, flash, path: req.path, query: req.query,
      can: (perm) => can(req.user, perm), C, fmt, d: req.lang === 'en' ? dates.display : dates.displayZh,
      qs: (s) => req.t(QUOTE_STATUS[s] || s), roleLabel: (r) => req.t(ROLE_NAME[r] || r),
      userRole: (u) => (u.is_super ? 'Super Owner' : req.t(ROLE_NAME[u.role] || u.role)), groupLabel: (g) => req.t(GROUP_NAME[g] || g),
      kindLabel: (k) => req.t(KIND_NAME[k] || k), wd: dates.weekday, today: dates.today(), dt: localTime,
    });
    if (req.user) {
      // Unread emails: the number next to Email in the side menu.
      if (can(req.user, 'crm_edit')) {
        try { res.locals.mailUnread = await unreadCount(db); } catch (e) { console.error('unread', e); }
      }
      try { res.locals.bell = await bellFor(db, req.user.role, dates.today()); } catch (e) { console.error('bell', e); }
    }
    next();
  });

  // Housekeeping at most once an hour (the host may put the app to sleep, so this runs on a request, not a timer).
  let lastJob = 0;
  app.use(async (req, res, next) => {
    if (Date.now() - lastJob < 3600 * 1000) return next();
    lastJob = Date.now();
    try {
      const moved = await autoNextTime(db, req.settings);
      if (moved) console.log(`Moved ${moved} quiet deal(s) to Next Time`);
    } catch (e) { console.error('autoNextTime failed', e); }
    next();
  });

  // CSRF check for every form post.
  app.use(async (req, res, next) => {
    if (req.method !== 'POST') return next();
    const token = req.body && req.body._csrf;
    if (token && token === req.session.csrf) return next();
    res.status(403).send('表单已过期，请返回刷新页面再试。(Invalid form token)');
  });

  // Language switch (中 / EN), remembered in a cookie for a year. Works before login too.
  app.get('/lang/:code', (req, res) => {
    const lang = i18n.pickLang(req.params.code);
    res.cookie('lang', lang, { maxAge: 365 * 24 * 3600 * 1000, sameSite: 'lax', httpOnly: true, secure: req.secure });
    const back = String(req.query.back || '/');
    res.redirect(/^\/(?![\/\\])/.test(back) ? back : '/');
  });

  // Health check for the hosting platform.
  app.get('/healthz', (req, res) => res.send('ok'));

  // Service worker for desktop notifications (must be served from the site root).
  app.get('/sw.js', (req, res) => {
    res.set({ 'Service-Worker-Allowed': '/', 'Cache-Control': 'no-cache' });
    res.sendFile(path.join(__dirname, '..', 'public', 'sw.js'));
  });
  // cPanel cron calls this every 15 minutes to push due reminders to desktops.
  app.get('/cron/push', async (req, res) => {
    const want = Buffer.from(await push.cronKey(db));
    const got = Buffer.from(String(req.query.key || ''));
    if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) return res.status(403).send('bad key');
    res.json(await push.pushDue(db));
  });
  // cPanel cron calls this every 5 minutes to pull new customer emails into the Conversation logs.
  app.get('/cron/mail', async (req, res) => {
    const want = Buffer.from(await push.cronKey(db));
    const got = Buffer.from(String(req.query.key || ''));
    if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) return res.status(403).send('bad key');
    const r = await require('./lib/mail').syncMail(db);
    const intake = await require('./lib/intake').processNew(db);
    if (intake.enquiries) await push.pushDue(db); // tell the team now, not at the next 15-minute round
    res.json({ ...r, ...intake });
  });

  app.use(require('./routes/auth'));
  // Quotation PDF link sent to customers (no login).
  app.get('/q/:token', require('./routes/quotes').publicPdf);
  // Public pages Meta asks for (privacy policy, terms, data deletion).
  for (const page of ['privacy', 'terms', 'data-deletion']) {
    app.get('/' + page, (req, res) => res.render('legal', { title: { privacy: 'Privacy Policy', terms: 'Terms of Service', 'data-deletion': 'Data Deletion' }[page], page,
      company: req.settings.company_name || 'AGRO TECH ASIA SDN BHD', address: req.settings.company_address || '' }));
  }

  // Everything below needs a login.
  app.use(async (req, res, next) => {
    if (req.user) return next();
    if ((await db.get('SELECT COUNT(*) c FROM users')).c === 0) return res.redirect('/setup');
    res.redirect('/login');
  });

  app.use(require('./routes/dashboard'));
  app.use(require('./routes/crm'));
  app.use(require('./routes/quotes'));
  app.use(require('./routes/events'));
  app.use(require('./routes/finance'));
  app.use(require('./routes/admin'));
  app.use(require('./routes/push'));
  app.use(require('./routes/mail'));
  app.use(require('./routes/suppliers'));

  // Email and Chat are in the menu but not built yet.
  const soon = (title, message) => (req, res) => res.render('message', { title, message });
  app.get('/email/compose', soon('邮件', '即将推出：在系统里收发客户邮件。'));
  app.get('/chat', soon('聊天', '即将推出：在系统里和同事、客户聊天。'));

  app.use((req, res) => res.status(404).render('message', { title: '找不到', message: '这个页面不存在。' }));
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    console.error(err);
    res.status(500).render('message', { title: '出错了', message: '系统出错：' + err.message });
  });
  return app;
}

// Route guard: require one of the permissions.
function requirePerm(perm) {
  return async (req, res, next) => {
    if (can(req.user, perm)) return next();
    res.status(403).render('message', { title: '没有权限', message: '你的账号没有权限做这个动作。' });
  };
}

module.exports = { createApp, requirePerm, can };
