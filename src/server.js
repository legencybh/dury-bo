'use strict';
const { open } = require('./db');
const { createApp } = require('./app');

async function main() {
  const db = await open();
  const app = await createApp(db);
  const port = Number(process.env.PORT) || 3000;
  app.listen(port, () => {
    console.log(`Dury BO running on http://localhost:${port} (database: ${db.url})`);
  });
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
