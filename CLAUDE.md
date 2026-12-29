# Working on Dury BO

`main` is the live site: every merge deploys to bo.durydury.com by itself.

## Every change
- Start from the latest `main` (`git fetch origin main`) on a new branch.
- One pull request per change. Say what changed in plain words and attach screenshots of changed pages.
- Never push to `main`. A pull request goes live when it is merged:
  - No money part touched: the person who asked for the change may merge it, once the `test` check is green and they say so.
  - Any money part touched: only after the owner (Jimmy, GitHub `legencybh`) approves it.
- Run `npm test`. New Chinese text on a page also needs English in `src/i18n/en.json`.

## Money parts: owner only
Work asked for by anyone other than the owner (Jimmy) may change pages, functions and design, but not the money parts.
If a request needs one of them, stop and tell the person to ask Jimmy first. Do not work around it.

Money parts are:
- Prices, discounts, transport and service charges, tax, totals, rounding, deposit and balance amounts.
- Costs, margin, supplier prices, and who may see them.
- Payments: amounts, due dates, recording, marking as paid.
- Price and rule settings, product prices, bank details, and the amounts printed on the quotation PDF.
- Who has which permission (`src/lib/perms.js`) and user roles.

These files are locked: GitHub asks for Jimmy's approval on any change to them (`.github/CODEOWNERS`).
- `src/lib/money.js`, `src/lib/quote.js`, `src/lib/pdf.js`, `src/lib/orders.js`, `src/lib/perms.js`, `public/quote.js`
- `src/routes/finance.js`, `src/routes/quotes.js`, `src/routes/admin.js`, `src/routes/suppliers.js`, `src/routes/auth.js`
- `src/services.js`, `src/db.js`
- `views/payments.ejs`, `views/costs.ejs`, `views/quote.ejs`, `views/settings.ejs`, `views/supplier.ejs`
- `.github/`, `CLAUDE.md`, `scripts/`, the money tests, and `package.json` with its lock file (a new package needs a manual install on the server)

These files are open, but hold some money code. Layout, wording and other functions may change; the lines that read or write
prices, costs, amounts or payments, and the `can(...)` checks, may not:
- `src/app.js`, `src/routes/dashboard.js`, `src/routes/crm.js`, `src/routes/events.js`, `src/lib/reminders.js`
- `views/deal.ejs`, `views/deals.ejs`, `views/event.ejs`, `views/dashboard.ejs`

Do not get around the lock by writing money data from another file.

In the pull request, state whether any money part was touched.
