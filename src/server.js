'use strict';
const { open } = require('./db');
const { createApp } = require('./app');

async function main() {
  const db = await open();
  const app = await createApp(db);
  const port = Number(process.env.PORT) || 3000;
  // While the app is awake, also push due reminders every 15 minutes (cPanel cron covers the rest).
  setInterval(() => {
    require('./lib/push').pushDue(db).catch((e) => console.error('pushDue', e));
  }, 15 * 60 * 1000).unref();
  app.listen(port, () => {
    console.log(`Dury BO running on http://localhost:${port} (database: ${db.url})`);
  });
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
