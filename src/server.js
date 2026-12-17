'use strict';
const { open } = require('./db');
const { createApp } = require('./app');

const db = open();
const app = createApp(db);
const port = Number(process.env.PORT) || 3000;
app.listen(port, () => {
  console.log(`Dury BO running on http://localhost:${port} (database: ${db.dbFile})`);
});
