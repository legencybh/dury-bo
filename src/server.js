'use strict';
const fs = require('fs');
const path = require('path');
const { open } = require('./db');
const { createApp } = require('./app');

async function main() {
  const db = await open();
  const app = await createApp(db);
  const port = Number(process.env.PORT) || 3000;
  // While the app is awake, also push due reminders every 15 minutes (cPanel cron covers the rest).
  setInterval(() => {
    require('./lib/push').pushDue(db).catch((e) => console.error('pushDue', e));
    require('./lib/backup').runDue(db).catch((e) => console.error('backup', e));
  }, 15 * 60 * 1000).unref();
  const server = app.listen(port, () => {
    console.log(`Dury BO running on http://localhost:${port} (database: ${db.url})`);
  });
  watchRestart(server);
}

// The deploy writes tmp/restart.txt. The host only switches to the new version after the app has been
// idle for about 5 minutes, which never happens while cron jobs call it every 5 minutes. So the app
// watches the file itself: when it changes, it finishes the requests in hand and exits, and the host
// starts the new version on the next request.
function watchRestart(server) {
  const file = process.env.RESTART_FILE || path.join(__dirname, '..', 'tmp', 'restart.txt');
  const mtime = () => { try { return fs.statSync(file).mtimeMs; } catch (e) { return 0; } };
  const started = mtime();
  setInterval(() => {
    const now = mtime();
    if (!now || now === started) return;
    console.log('tmp/restart.txt changed: restarting to load the new version');
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5000).unref();
  }, Number(process.env.RESTART_WATCH_MS) || 10 * 1000).unref();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
