'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { open } = require('../src/db');
const { createApp } = require('../src/app');

// Tiny HTTP client with a cookie jar and CSRF token handling.
async function startApp() {
  const file = path.join(os.tmpdir(), `dury-test-${process.pid}-${Date.now()}.db`);
  const db = await open('file:' + file);
  // Tests read Chinese text, so start in Chinese (the live default is English).
  await db.run(`INSERT INTO settings (key, value) VALUES ('default_lang', 'zh') ON CONFLICT(key) DO UPDATE SET value = 'zh'`);
  const app = await createApp(db);
  const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const close = async () => {
    await new Promise((r) => server.close(r));
    db.close();
    for (const f of [file, file + '-wal', file + '-shm']) fs.rmSync(f, { force: true });
  };
  return { db, app, server, base, close };
}

function client(base) {
  const jar = {};
  let csrf = null;
  const cookieHeader = () => Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ');
  async function req(method, path, form, json) {
    const headers = { cookie: cookieHeader() };
    let body;
    if (json) {
      headers['content-type'] = 'application/json';
      body = JSON.stringify({ _csrf: csrf || '', ...json });
    } else if (form) {
      headers['content-type'] = 'application/x-www-form-urlencoded';
      const params = new URLSearchParams();
      params.append('_csrf', csrf || '');
      for (const [k, v] of Object.entries(form)) {
        if (Array.isArray(v)) v.forEach((x) => params.append(k, x)); else params.append(k, v);
      }
      body = params.toString();
    }
    const res = await fetch(base + path, { method, headers, body, redirect: 'manual' });
    for (const c of res.headers.getSetCookie()) {
      const [pair] = c.split(';');
      const i = pair.indexOf('=');
      jar[pair.slice(0, i)] = pair.slice(i + 1);
    }
    const text = await res.text();
    const m = text.match(/name="_csrf" value="([a-f0-9]+)"/);
    if (m) csrf = m[1];
    return { status: res.status, location: res.headers.get('location'), text };
  }
  return {
    get: (p) => req('GET', p),
    post: async (p, form) => { if (!csrf) await req('GET', '/login'); return req('POST', p, form); },
    json: async (p, data) => { if (!csrf) await req('GET', '/login'); return req('POST', p, null, data); },
  };
}

module.exports = { startApp, client };
