'use strict';
// WhatsApp messages straight from Meta's official WhatsApp Cloud API (no middle company).
// Meta calls our webhook /webhooks/whatsapp for every customer message, and (when the number
// also stays on the WhatsApp Business phone app, "coexistence") for every reply sent from the phone.
// Each message goes into the `messages` table; the enquiry's Conversation log shows the ones
// whose phone number matches its contact's phone.

const crypto = require('crypto');
const { waPhone } = require('../util');

const KEYS = ['wa_verify_token', 'wa_app_secret', 'wa_token', 'wa_phone_id', 'wa_business_phone', 'wa_last_event', 'wa_last_error',
  'wa_app_id', 'wa_config_id', 'wa_waba_id', 'wa_connected_at', 'wa_sync'];
const MAX_BODY = 20000;

async function setSetting(db, key, value) {
  await db.run('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', key, value == null ? '' : String(value));
}

async function getWaSettings(db) {
  const rows = await db.all(`SELECT key, value FROM settings WHERE key IN (${KEYS.map(() => '?').join(',')})`, ...KEYS);
  const s = Object.fromEntries(rows.map((r) => [r.key, r.value]));
  let verifyToken = s.wa_verify_token || '';
  if (!verifyToken) { // made once, shown in Settings, pasted into Meta
    verifyToken = crypto.randomBytes(18).toString('hex');
    await setSetting(db, 'wa_verify_token', verifyToken);
  }
  return { verifyToken, appSecret: s.wa_app_secret || '', token: s.wa_token || '', phoneId: s.wa_phone_id || '',
    businessPhone: s.wa_business_phone || '', lastEvent: s.wa_last_event || '', lastError: s.wa_last_error || '',
    appId: s.wa_app_id || '', configId: s.wa_config_id || '', wabaId: s.wa_waba_id || '', connectedAt: s.wa_connected_at || '', sync: s.wa_sync || '' };
}

const sqlTime = (secs) => {
  const d = new Date(Number(secs) * 1000);
  return (Number.isNaN(d.getTime()) ? new Date() : d).toISOString().slice(0, 19).replace('T', ' ');
};

function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

// Meta signs every webhook with the app secret: X-Hub-Signature-256: sha256=<hex HMAC of the raw body>.
function validSignature(raw, header, appSecret) {
  if (!appSecret || !header || !Buffer.isBuffer(raw)) return false;
  const want = 'sha256=' + crypto.createHmac('sha256', appSecret).update(raw).digest('hex');
  return safeEqual(header, want);
}

// The words to keep from one WhatsApp message of any type.
function textOf(m) {
  if (!m || typeof m !== 'object') return '';
  const media = m[m.type] && typeof m[m.type] === 'object' ? m[m.type] : {};
  switch (m.type) {
    case 'text': return (m.text && m.text.body) || '';
    case 'image': case 'video': case 'document': case 'audio': case 'sticker':
      return [`[${m.type}]`, media.filename || '', media.caption || ''].filter(Boolean).join(' ');
    case 'button': return (m.button && m.button.text) || '';
    case 'interactive': {
      const i = m.interactive || {};
      const r = i.button_reply || i.list_reply || {};
      return r.title || '';
    }
    case 'reaction': return m.reaction && m.reaction.emoji ? `[reaction] ${m.reaction.emoji}` : '';
    case 'location': {
      const l = m.location || {};
      return ['[location]', l.name || '', l.address || '', l.latitude != null ? `${l.latitude},${l.longitude}` : ''].filter(Boolean).join(' ');
    }
    case 'contacts': return '[contact card]';
    case 'template': return '[template]';
    default: return m.type ? `[${m.type}]` : '';
  }
}

// Turn one webhook body into rows for the messages table.
function parseWebhook(body) {
  const out = [];
  const entries = body && body.object === 'whatsapp_business_account' && Array.isArray(body.entry) ? body.entry : [];
  for (const e of entries) {
    for (const ch of e.changes || []) {
      const v = ch.value || {};
      const business = String((v.metadata && v.metadata.display_phone_number) || '').replace(/\D/g, '');
      const names = Object.fromEntries((v.contacts || []).map((c) => [String(c.wa_id || ''), (c.profile && c.profile.name) || '']));
      const add = (m, direction, customer) => {
        const addr = waPhone('+' + String(customer || '').replace(/\D/g, ''));
        const text = textOf(m).slice(0, MAX_BODY);
        if (!m.id || !addr || !text) return;
        out.push({ ext_id: 'wam:' + m.id, direction, addr, name: direction === 'in' ? (names[customer] || '') : '', body: text, sent_at: sqlTime(m.timestamp) });
      };
      if (ch.field === 'messages') {
        for (const m of v.messages || []) if (m.type !== 'unsupported' && m.type !== 'system') add(m, 'in', m.from);
      } else if (ch.field === 'smb_message_echoes') { // sent from the phone app
        for (const m of v.message_echoes || []) add(m, 'out', m.to);
      } else if (ch.field === 'history') { // the old chats shared once when the number is connected
        for (const h of v.history || []) {
          for (const th of h.threads || []) {
            for (const m of th.messages || []) {
              const fromUs = business ? String(m.from || '').replace(/\D/g, '') === business : String(m.from) !== String(th.id);
              add(m, fromUs ? 'out' : 'in', fromUs ? (m.to || th.id) : (m.from || th.id));
            }
          }
        }
      }
    }
  }
  return out;
}

async function saveWebhook(db, body) {
  let added = 0;
  for (const m of parseWebhook(body)) {
    const r = await db.run(`INSERT OR IGNORE INTO messages (channel, direction, ext_id, addr, name, body, sent_at) VALUES ('whatsapp', ?, ?, ?, ?, ?, ?)`,
      m.direction, m.ext_id, m.addr, m.name, m.body, m.sent_at);
    if (Number(r.changes || 0) > 0) added += 1;
  }
  return added;
}

// ---- "Connect WhatsApp" button (Meta Embedded Signup, WhatsApp Business app number stays on the phone) ----
const GRAPH = () => process.env.WA_GRAPH_URL || 'https://graph.facebook.com/v25.0';

async function graph(method, path, { token, query, body } = {}) {
  const url = new URL(GRAPH() + path);
  for (const [k, v] of Object.entries(query || {})) url.searchParams.set(k, v);
  const res = await fetch(url, {
    method,
    headers: { ...(token ? { authorization: 'Bearer ' + token } : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  let data = {};
  try { data = await res.json(); } catch (e) { /* empty body */ }
  if (!res.ok || data.error) {
    const msg = (data.error && (data.error.error_user_msg || data.error.message)) || `HTTP ${res.status}`;
    throw new Error(`${path.split('?')[0]}: ${msg}`);
  }
  return data;
}

// After the person finishes the Meta popup: swap the 30-second code for a business token,
// subscribe our app to the number's webhooks, then ask Meta for the contacts and chat history once.
async function connect(db, { code, wabaId, phoneId }) {
  const cfg = await getWaSettings(db);
  if (!cfg.appId || !cfg.appSecret) throw new Error('App ID / App Secret missing');
  const tok = await graph('GET', '/oauth/access_token', { query: { client_id: cfg.appId, client_secret: cfg.appSecret, code } });
  const token = tok.access_token;
  if (!token) throw new Error('Meta gave no access token');
  wabaId = String(wabaId || '').replace(/\D/g, '');
  phoneId = String(phoneId || '').replace(/\D/g, '');
  if (!wabaId) throw new Error('No WhatsApp account id from Meta');
  if (!phoneId) {
    const list = await graph('GET', `/${wabaId}/phone_numbers`, { token });
    phoneId = String(((list.data || [])[0] || {}).id || '');
  }
  await graph('POST', `/${wabaId}/subscribed_apps`, { token });
  await setSetting(db, 'wa_token', token);
  await setSetting(db, 'wa_waba_id', wabaId);
  await setSetting(db, 'wa_phone_id', phoneId);
  await setSetting(db, 'wa_connected_at', new Date().toISOString().slice(0, 19).replace('T', ' '));
  const info = { phoneId, wabaId };
  if (phoneId) {
    try {
      const p = await graph('GET', `/${phoneId}`, { token, query: { fields: 'display_phone_number,verified_name,is_on_biz_app,platform_type' } });
      if (p.display_phone_number) await setSetting(db, 'wa_business_phone', waPhone('+' + p.display_phone_number));
      Object.assign(info, { number: p.display_phone_number || '', name: p.verified_name || '', onApp: !!p.is_on_biz_app });
    } catch (e) { info.infoError = e.message; }
    const sync = {};
    for (const type of ['smb_app_state_sync', 'history']) { // each can run only once, within 24 hours
      try {
        const r = await graph('POST', `/${phoneId}/smb_app_data`, { token, body: { messaging_product: 'whatsapp', sync_type: type } });
        sync[type] = r.request_id || 'ok';
      } catch (e) { sync[type] = 'error: ' + e.message; }
    }
    await setSetting(db, 'wa_sync', JSON.stringify(sync));
    info.sync = sync;
  }
  await setSetting(db, 'wa_last_error', '');
  return info;
}

// GET: Meta checks the webhook once when it is set up. POST: messages.
function routes(app, db) {
  app.get('/webhooks/whatsapp', async (req, res) => {
    const cfg = await getWaSettings(db);
    const q = req.query;
    if (q['hub.mode'] === 'subscribe' && safeEqual(q['hub.verify_token'] || '', cfg.verifyToken)) {
      return res.type('text/plain').send(String(q['hub.challenge'] || ''));
    }
    res.status(403).send('bad token');
  });
  app.post('/webhooks/whatsapp', async (req, res) => {
    const cfg = await getWaSettings(db);
    if (!validSignature(req.body, req.get('x-hub-signature-256'), cfg.appSecret)) {
      await setSetting(db, 'wa_last_error', 'Webhook signature did not match (check the App Secret)');
      return res.status(401).send('bad signature');
    }
    try {
      const n = await saveWebhook(db, JSON.parse(req.body.toString('utf8')));
      await setSetting(db, 'wa_last_event', new Date().toISOString().slice(0, 19).replace('T', ' '));
      if (n) await setSetting(db, 'wa_last_error', '');
    } catch (e) {
      console.error('whatsapp webhook', e);
      await setSetting(db, 'wa_last_error', String(e.message || e).slice(0, 200));
    }
    res.sendStatus(200); // always 200 once the signature is good, so Meta does not keep retrying
  });
}

module.exports = { getWaSettings, setSetting, validSignature, parseWebhook, saveWebhook, textOf, routes, connect, graph };
