# Working on Dury BO

`main` is the live site: every merge deploys to bo.durydury.com by itself.

## Every change
- Start from the latest `main` (`git fetch origin main`) on a new branch.
- One pull request per change. Say what changed in plain words and attach screenshots of changed pages.
- Never merge without the owner's (Jimmy, GitHub `legencybh`) approval, and never push to `main`.
- Run `npm test`. New Chinese text on a page also needs English in `src/i18n/en.json`.

## Money parts: owner only
Work asked for by anyone other than the owner (Jimmy) may change pages, functions and design, but not the money parts.
If a request needs one of them, stop and tell the person to ask Jimmy first. Do not work around it.

Money parts are:
- Prices, discounts, transport and service charges, tax, totals, rounding, deposit and balance amounts.
- Costs, margin, supplier prices, and who may see them.
- Payments: amounts, due dates, recording, marking as paid.
- Price and rule settings, product prices, bank details, and the amounts printed on the quotation PDF.
- Who has which permission (`PERMS` in `src/app.js`) and user roles.

Do not change these files:
- `src/lib/money.js`, `src/lib/quote.js`, `src/lib/pdf.js`, `public/quote.js`
- `src/routes/finance.js`, `src/routes/quotes.js`, `src/routes/admin.js`
- `views/payments.ejs`, `views/costs.ejs`

These files mix money with other things. Layout and wording may change; the money code in them may not:
- `src/services.js` (`acceptQuote`, `refreshPaid`), `src/lib/orders.js` and `src/routes/suppliers.js` (costs, prices)
- `src/routes/dashboard.js`, `src/routes/crm.js`, `src/lib/reminders.js` (amounts, payments)
- `src/db.js` (money tables, columns and starting prices), `src/app.js` (`PERMS`)
- `views/quote.ejs`, `views/settings.ejs`, `views/supplier.ejs`, `views/deal.ejs`, `views/event.ejs`, `views/dashboard.ejs`

Do not change the deploy workflow in `.github/` or the file `.github/CODEOWNERS` either.

In the pull request, state whether any money part was touched.
