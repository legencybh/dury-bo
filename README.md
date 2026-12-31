# Dury BO

Back-office web app for Dury Dury durian buffet events: CRM, enquiry pipeline, quotations (PDF), event calendar with staffing check, follow-up reminders, deposit/balance payments and a dashboard.

中文部署与使用说明：[docs/部署说明.md](docs/部署说明.md)

## Stack

- Node.js 20+ / Express, server-rendered EJS pages (no build step)
- SQLite via `@libsql/client`: a local file by default, or Turso (hosted libSQL) with `DATABASE_URL`. PDFs with `pdfkit`
- Login with roles: `owner` (everything, sees cost & margin), `sales` (CRM & quotes, no cost), `ops` (events, staff, payments, no cost)

## Run locally

```bash
npm install
npm start            # http://localhost:3000, first visit creates the Owner account
npm test
```

Environment variables:

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT` | `3000` | HTTP port |
| `DATABASE_URL` | | Turso URL (`libsql://…`); used instead of a local file |
| `DATABASE_AUTH_TOKEN` | | Turso token |
| `DB_FILE` | `./data/dury.db` | Local SQLite file when `DATABASE_URL` is not set (must be on a persistent disk) |
| `SESSION_SECRET` | generated and stored in the DB | Cookie signing key |
| `NODE_ENV` | | `production` makes cookies HTTPS-only and requires `DATABASE_URL` or `DB_FILE` |

## Free hosting

`render.yaml` deploys a free Render web service; data lives in a free Turso database. `/backup` gives a JSON backup; `scripts/restore.js` loads it into an empty database. On a host with a local database file, 设定 › Google Drive 备份 saves a full copy every day (`src/lib/backup.js`).

## Business rules (editable in 设定 / Settings)

- Quote number `QT` + `YYYYMM` + 3-digit monthly sequence; revisions are `-V2`, `-V3`; alternative options get their own number.
- Amount in words: `RINGGIT MALAYSIA … ONLY`, generated from the total (same code on server and in the browser).
- Durian default 2 kg/pax, split by the customer's preference. Daily wholesale cost per group (MK / Black Thorn / 名种) → suggested price = cost ÷ (1 − target margin).
- Transport: RM150 when food + services ≤ RM20,000; above that "Transport & Workmanship" RM500–800.
- Staffing: cutters = ceil(durian kg ÷ 150), service crew = ceil(pax ÷ 50) (min 1), 1 customer PIC. An event cannot be marked "ready" until all three are filled.
- Accepting a quote confirms the deal, creates the event, a 50% deposit (due now) and the balance (due 5 working days before the event).
- Reminders: 2 days without info, quote day 2 and 5, deposit, event −7 days, balance due, event −1 day, review +2 days, anniversary −2 months, and "Future Follow Up" customers on 1 May (one month before the Jun–Aug season) unless another date is set.
