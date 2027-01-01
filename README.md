# InventoryPro Backend — Limra Speech & Hearing Clinic CRM

Node / Express / Prisma / PostgreSQL. The web app is in the `InventoryPro-Frontend` repo.

## Run

```bash
npm install
npx prisma generate
npx prisma db push      # adds new tables/columns; answer N to any data-loss warning
npm run dev             # or: pm2 restart inventory-backend
```

Tests use a separate, empty database (never the live one): set `DATABASE_URL` / `DIRECT_URL` to a test database and run `npm test`.

## Therapy module

Pages (web app, sidebar → Therapy): Today's Sessions, Children, Therapists, Sessions Overview, Packages & Renewals, Staff Salary, Therapy Settings, Import from Sheet. API prefix: `/api/therapy`.

### How the logic works

- **One session row = one child's attendance.** When a session is saved it keeps a copy of the fee, the therapist's pay terms and the therapist's earning on that date. Later fee or % changes never change saved sessions.
- **Changes are dated.** Fees (per child + therapy) and pay terms (per therapist) have an "effective from" date; each session uses what applied on its date.
- **Packages** count down on Present and Make-up. An absent child does not use a session. A finished package shows "Finished · 0 left"; further sessions are saved as unpaid until renewed.
- **Money** is stored in paise (whole numbers), percentages in basis points (50% = 5000). Rounding is half-up, once, on each session; totals are always added from saved rows.
- **Dates** are India time. A date is stored as midnight UTC of the IST day.
- **Therapist pay models:** Percentage, Fixed, Hybrid (fixed + % above a target), Per-session flat.
- **Staff salary:** fixed salary − (unpaid leave + paid leave above the monthly allowance) × salary ÷ days, − advance cuts, + incentive/bonus.
- **Send to Expenses** (main admin only) freezes the month: it adds two Expense entries (therapists and staff, category Salary) and locks the month. Changes after that go into the next month as corrections. Undo Send is main admin only and needs a reason.
- **Who sees what:** reception can add/edit today and yesterday; pay details (share %, earnings) are removed from API answers for anyone without Staff Salary view; pay terms, salary changes and pay/attendance rules are main admin only. Every change is written to the audit log; deletes are soft and need a reason.

### Where the code lives

| What | File |
|---|---|
| Fee / share / earning maths, package counts, WhatsApp text | `src/services/therapy/sessionMath.js` |
| Therapist and staff pay maths | `src/services/therapy/payroll.js` |
| Routes and permissions | `src/modules/therapy/therapy.routes.js` |
| Therapists, children, fees, schedules, settings | `masters.service.js`, `common.js` |
| Marking sessions, Today's Sessions | `sessions.service.js` |
| Packages, payments, renewals, reminders | `packages.service.js` |
| Profiles and overview | `profiles.service.js`, `overview.service.js` |
| Payroll runs, Send to Expenses, lock | `payroll.service.js` |
| Google Sheet import | `import.service.js` |
| Tests (includes the figures ₹1,456.00 … ₹2,85,621.20) | `tests/therapy.math.test.js`, `tests/therapy.integration.test.js` |

### Changing settings

Therapy → Therapy Settings: package alert level, payment due days, how many days back reception can edit, time format, WhatsApp templates (`{child}`, `{parent}`, `{sessions_left}`, `{therapy}`, `{amount_due}`), therapy types, and — main admin only — paid leaves per month, salary ÷ days and the attendance rules table (which attendance counts as a session, uses the package, pays the therapist).

### Importing the old Google Sheet

Therapy → Import from Sheet. Download the Form responses as CSV or Excel, choose the branch, press **Check file**. Match any therapist / therapy / child names that were not found (therapist matches are remembered), check the per-month counts, then **Import**. Nothing is saved before Import; running it twice never doubles a session; months already sent to Expenses are skipped.

### Demo data (local only)

```bash
node scripts/seed-therapy-demo.js
```

Creates 8 therapists, 30 children, about 3 months of sessions, packages and 4 staff. It refuses to run unless `DATABASE_URL` points at `localhost` and the therapy tables are empty — never run it on the server.
