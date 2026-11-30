README

## TeamTeam 4910 Project Repository

* Members
  * Fernando Tello
  * Ford Scott
  * Alec Brinkley
  * Mir Patel

## Stack

Node.js + Express + EJS (server-rendered pages), MySQL via `mysql2`,
`bcryptjs` for password hashing, `express-session` for sessions,
Vitest + supertest for automated tests.

## Getting started

1. Install Node.js (v20+) and MySQL Community Server, then `npm install`.
2. Copy `.env.example` to `.env` and fill in your MySQL values (`DB_HOST=localhost`,
   `DB_NAME=gooddriver`, your `DB_USER`/`DB_PASSWORD`, any string for `SESSION_SECRET`).
3. `npm run db:setup` creates the database, `npm run db:migrate` applies every migration.
4. `npm run db:seed` creates driver1 / sponsor1 / admin1. Their passwords come from
   `SEED_ADMIN_PASSWORD`, `SEED_SPONSOR_PASSWORD` and `SEED_DRIVER_PASSWORD` in `.env`,
   never the repo. Running it against the shared database resets those three passwords.
5. `npm run dev` serves http://localhost:3000.

## Sessions (stories AA-5, AA-6, AA-12, AA-71)

- **Idle timeout:** 30 minutes (`SESSION_IDLE_MINUTES`; `0.25` for a demo). The login page
  then says why the visitor was signed out.
- **Warning:** a countdown appears 5 minutes before (`SESSION_WARNING_MINUTES`, capped at
  half the idle window). **Stay signed in** posts to `/session/keep-alive`. The browser
  only mirrors the server's clock, so with scripts off the session still expires the same.
- **Stored in MySQL** (`sessions`, migration 016, `src/auth/session-store.js`), so a deploy
  or a second instance signs nobody out. Rows outlive the idle limit (`SESSION_ROW_HOURS`,
  default 24) so an expired visitor can still be told why, and are pruned hourly
  (`SESSION_PRUNE_MINUTES`) by `src/server.js`. Tests set `SESSION_STORE=memory`.
- **Trap:** expiries stay in SQL (`FROM_UNIXTIME(? / 1000)` against `NOW()`). A `DATETIME`
  read into Node is rebuilt in the machine's zone, hours off from a UTC database.

## Signing out of all sessions (stories AA-13, AA-26)

**Profile → Sign out of all sessions** stamps `users.sessions_valid_from` (migrations
012, 013), and `src/auth/session-revocation.js` refuses any session issued before it, on
any device or server. The comparison is done in MySQL, to the millisecond: whole seconds
let a revocation in the same second as a sign-in miss it.

A password change uses the same cutoff (AA-26): your own change signs out other devices and
keeps this one, a reset link signs out everyone, and an admin reset signs out that account.
A refused change revokes nothing.

## Account lockout (stories AA-14, AA-15, AA-70, AA-72)

- **The rule:** failed sign-ins since the last success, per `(username, source_ip)`. The
  wait at the limit is 1 minute and doubles with each further failure, up to
  `LOGIN_LOCKOUT_MINUTES`. Tune with `LOGIN_MAX_FAILURES` (5), `LOGIN_FIRST_WAIT_MINUTES` (1)
  and `LOGIN_LOCKOUT_MINUTES` (15).
- **Per source (AA-70):** a stranger guessing a username locks only themselves, and the
  real user still signs in from their own machine. `source_ip <=> ?` is NULL-safe, so
  unknown origins count against each other. A shared NAT shares a bucket, the accepted
  trade-off. `trust proxy` makes `req.ip` the visitor, not the load balancer.
- **Nothing is stored:** the lock is counted from `login_attempts`, so it expires on its
  own, and the counting window equals the longest wait, so nobody is locked out for good.
- **The page (AA-15)** offers waiting, a reset link, or an admin, warns that retrying
  restarts the wait, and reads the same whether or not the account exists.
- **Unlock (AA-72):** **Users → Locked users** lists who is locked, and Manage users marks
  them. An unlock adds a `login_unlocks` row (migration 017) rather than editing the audit
  log, covers every source for that username, and the next run of failures locks again.
- **Trap:** the newest failure is read as epoch ms. As a `DATETIME` it once turned a
  15 minute lock into four hours.

## Role permissions (stories AA-45, AA-46, AA-47)

Every route group refuses a visitor with no session (`rememberAndRedirect()`, which saves
the page they wanted, AA-10) and a session with the wrong role (`denyAccess()`, a real 403
page naming both roles). Use `denyAccess(req, res, { needs: 'admin', detail })` rather than
a bare `res.status(403)`.

`/api/*` uses `requireApiLogin` and `requireApiRole(...)` instead, answering **401** or
**403** in JSON. `POST /api/users` and `/api/sponsors` are admin-only, `/api/about` is
public, and profile endpoints act on the session's account, never an id in the body.

## Sprint one: driver sponsor applications

Run `npm run db:setup` to add the sponsor and application tables to an existing
database, then `npm run db:migrate` to update existing tables for the admin API.
Run `npm run db:seed` to add a demo sponsor (this also resets the demo
user passwords). Log in as `driver1` and choose **Apply to join a sponsor**.
Drivers select a sponsor, fill in application information, review and edit it,
and submit once per sponsor (stories 22127, 2212, 22129, and 22130).
Required information: full name, contact email, and reason for applying.
Reviewing saves a temporary session draft; only the final submit stores an application.
Approval and rejection belong to sprint two.

## Sprint two: driver application status

Run `npm run db:migrate` to add application status and rejection reason fields.
Existing and new applications start as `pending`. Drivers select **View application
status** on their homepage to see pending, approved, or rejected applications.
Rejected applications also show the sponsor's reason, or a message if none was
recorded. The driver's original `reason` for applying stays separate from
`rejection_reason`. Refresh the page to see a changed decision.

Sponsor users can now approve or reject pending applications from their homepage.
Their account's `users.sponsor_id` must identify the organization they manage.
Use these controls to test decisions: approval also creates the driver's membership.
Updating only the application status manually bypasses that step.

## Submission confirmation, sponsor memberships, and points

After submission, drivers see a success message and a saved application reference
on the Sponsors page. That reference remains visible after refreshing or signing
in again. Confirmation means received; it does not mean approved.

Run `npm run db:migrate` before using **My sponsor and points**. Migration 008
creates `driver_sponsors` and adds memberships for already-approved applications.
New memberships start with 0 points. `npm run db:migrate` runs 008 only while
that table does not exist, so rerunning it preserves balances and does not bring
back removed sponsorships. A driver may now belong to several sponsors (migration
014). `users.sponsor_id` continues to identify the organization managed by a
sponsor-role account.

Approving a pending application saves its decision and membership together.
Completed decisions cannot be submitted again. Approval by a second sponsor is
blocked without changing the original membership or balance. Drivers can see
only their own approved program and current balance at `/driver/programs`.
An inactive sponsor is labeled as inactive, and its balance remains visible.
Point awards, deductions, redemption, and email confirmations are outside these
stories. To demonstrate a nonzero balance locally, update a test membership's
`point_balance` in Workbench and refresh the page.

The React frontend in `client/` is separate from these Express/EJS driver pages.
Continue using http://localhost:3000 for the driver application flow.

## Accounts and passwords (stories AA-20 to AA-29, AA-48 to AA-50, AA-79)

**Creating users (AA-48):** an admin creates users at **/admin/create-user**. A blank
password issues a one-time setup link instead, shown on the page and emailed. Links last
48 hours (`SETUP_LINK_HOURS`); Manage users offers a fresh one to accounts that never
finished setup (AA-50).

**Forgot password (AA-20):** emails a random link, stored as a SHA-256 hash, good for 30
minutes and once; a new one retires the old. An account gets 3 links per 15 minutes
(`RESET_LINK_MAX_REQUESTS`, `RESET_LINK_WINDOW_MINUTES`), and a refused request reads the
same as an accepted one, so the page never reveals whether an account exists.

**One place writes passwords:** `updateUserPassword()` in `src/users/store.js`, for the
profile form, admin reset, reset link and setup link. Every rule below lives there:

- **No reuse (AA-29, AA-79):** the current password or any of the last
  `PASSWORD_HISTORY_LIMIT` (5) is refused. `password_history` (migration 021) is the only
  table with old hashes, a few per account; an admin-chosen first password is remembered too.
- **Waiting links die (AA-23, AA-27):** any unused setup link or reset link is spent,
  the setup link *before* the new hash is stored.
- **Audited and announced (AA-25):** an audit row with how and by whom, then an email
  naming the method. A setup link is the one quiet method. A dead mail server never undoes
  the change.
- **Signs out elsewhere (AA-26):** see Signing out of all sessions.

**Mail:** `sendMail()` (`src/mail/mailer.js`). `MAIL_TRANSPORT=console` (default) writes
mail to the log; `smtp` sends it, and with settings missing names them and falls back to
the log. The deployed site uses Gmail: `MAIL_PASSWORD` must be a Google **app password**,
`MAIL_FROM` the same address. `npm run mail:test -- you@example.com` sends the account
notices to a real inbox.

## Profile and contact details (stories AA-35 to AA-41, AA-76, AA-78)

- **Profile → Edit** changes name, email and an optional phone (migration 027). A changed
  name or phone is emailed to the account (AA-37).
- **A new email waits for its own link (AA-38, AA-39):** the address only changes once the
  link sent to it is opened (`email_changes`, migration 028), and the old address is told.
  The profile shows the change waiting, with Resend and Cancel.
- **Account activity** (`/profile/activity`, AA-76, AA-78): recent sign-ins with where they
  came from, and what an administrator changed on the account.

## Audit log (stories AA-55, AA-57 to AA-60)

**Audit log** (`/admin/audit-log`; sponsors at `/reports/audit-log`, limited to their own
drivers) lists every audited event newest first, with filters and a CSV download. Each
event is stored once, and `findEvents` reads them as one list:

| Category | Stored in |
|---|---|
| Sign-in attempts | `login_attempts` |
| Point changes | `point_transactions` |
| Sign-in unlocks | `login_unlocks` |
| Passwords, application decisions, account changes, invoice emails | `audit_events` (migration 024) |

`recordEvent` is the only writer: the database sets the time, an impersonating admin is
recorded as the actor, never a password or hash, and a failed write never stops the action.
Triggers (migration 025) refuse `UPDATE` and `DELETE` on all four tables.

## Driver point history (DF-17, DF-20, DF-22)

Drivers can open **View my point history** from their homepage or **My sponsor
and points**. The page at `/driver/points/history` shows all of the signed-in
driver's recorded transactions, newest first, including the UTC date, sponsor,
positive or negative point change, and reason. History remains available even
without a current sponsor membership. Other drivers' records are not accessible.

This uses the existing `point_transactions` table from migration 009 and the
shared report query. No new migration is required; if 009 has not been applied,
run `npm run db:migrate` before using the page. Direct edits to `point_balance`
do not create transaction history; earlier unrecorded changes cannot be recovered
by this page. Awarding or deducting points is outside these viewing stories.

Sponsor affiliation (DF-12) was already implemented on **My sponsor and points**
and is unchanged.

## Driver product catalog (DF-27 to DF-31)

Drivers open **Product catalog** (`/driver/catalog`) to browse available selections
from their current sponsors, grouped by sponsor. Product names open detail pages
with the sponsor's saved title and the provider's description. Cards and details
also show the saved product image (when present) and the current provider price.
Point costs use the sponsor conversion rate described below. Admin-added
memberships also work. Ford's `/my-catalog` URL redirects to this same page.

Both sponsor editing and driver browsing use Ford's `catalog_items` table. No
copy into `products` or `sponsor_catalog` is needed. Migration 020 now creates
`catalog_items` for new databases and does not change an existing table. The old
empty tables from the earlier draft are unused and can be left alone.

The driver pages use the shared product provider. Only saved selections still
present in the provider's normalized product list and not marked unavailable
are shown. A saved selection whose provider product disappeared shows
"Currently unavailable" on its detail page. DummyJSON stock and availability
status determine availability; FakeStore has no stock field, so presence in
its usable list is the available signal. Sponsor browsing uses a five-minute
cache; driver catalog, cart, and purchase checks request fresh provider results.
Snapshot fallback products show availability as unconfirmed and cannot be selected.
Removing a sponsor selection or membership takes effect on the next request.

### Driver product details and pricing (DF-32 through DF-37)

Detail pages show descriptions, images when available, availability, and point
costs. Catalog cards also show images and point costs. Unavailable or unconfirmed
offers cannot be added to the cart; checkout checks availability again before
spending points.

Apply `db/migrations/023_sponsor_point_rates.sql` to the app's database before
running this version (or use `npm run db:migrate` to apply pending migrations).
Sponsors can set **Points per $1** on their catalog page. The default is **10**.
Costs use the dollar price times that sponsor's rate, rounded up to whole
points, with a minimum of one point. For example, $24.99 at 10 points per dollar
costs 250 points. The same calculation is used for catalog, cart, and purchases;
it replaces the previous manually assigned point cost. A rate change affects
existing selections but does not change completed purchases. A changed checkout
cost requires the driver to review the cart again.

To verify: change a sponsor's rate, view its catalog as a driver, and confirm
the card, detail, and checkout costs agree. Provider tests cover out-of-stock
products and outages without editing the shared database.

### Current driver pricing and purchase review (DF-38 through DF-43)

Driver catalog cards, details, carts, and checkout use the provider's current
dollar price and the selected sponsor's conversion rate. Saved catalog prices
are only last-known values when current information cannot be confirmed; such
offers cannot be added or purchased. Sponsor selections and completed orders
are not rewritten by browsing the driver catalog.

Cards and details show an **Insufficient points** message when the driver's
balance with that sponsor is below the product cost. Drivers can select an
available item using the existing **Add to cart** button (the cart is their
purchase set); insufficient funds prevent checkout. Each add rechecks price
and availability without using the five-minute cache. The cart also checks the
total against the sponsor balance, including quantities.

The checkout review shows each product's name, image, unit point cost, quantity,
total, and availability. Confirmation checks current prices and availability
again. A changed price or point cost requires a new review before any points
are spent, including price changes that round to the same point cost.

No new migration or seed data is needed for DF-38 through DF-43. To verify,
open a driver product and compare its price, point cost, and balance message,
add it to the cart, then use **Check out** to inspect the review before buying.
Tests simulate price changes, low balances, unavailable products, and provider
outages without modifying the shared database or product services.

To test: as a sponsor, open **Add to your catalog**, save a product, then log in
as one of that sponsor's drivers and open **Product catalog**. Click its name to
check the detail page. Remove the selection as the sponsor and refresh the driver
page: the item disappears and its old detail URL returns 404. Other sponsors'
selections are inaccessible unless the driver also belongs to those sponsors.
Mocked tests cover provider removals and outages without changing the live API.

**Product images (sprint 8).** Every saved image is a `https://fakestoreapi.com`
URL. The content security policy used to allow images from this app only, so
the browser blocked them all and showed broken-image icons. The policy now also
allows that one host (`PRODUCT_IMAGE_HOST` in `src/security-headers.js`), and
nothing else outside. Catalog images render through
`src/views/partials/product-image.ejs`: a product with no image shows a "No image"
placeholder, and `public/product-images.js` swaps the same placeholder in for
an image that fails to load. If products ever come from another host, add it to
that one constant.

## Sponsor purchases for a driver (sprint 8)

Sponsors spend a driver's points on an item from their own catalog: **Item
catalog -> Your catalog -> Buy for a driver**. They pick one of their own active
drivers, each listed with the balance they hold with this sponsor, then review
the cost and the balance before and after, then **Confirm purchase**. If the
driver is short, the page says by how much, for example "Dana Driver has 40
points with Demo Sponsor. This item costs 250 points, so they need 210 more
points." and offers no confirm button.

The purchase goes through `adjustPoints()` with its `purchase` option, which in
one transaction locks the driver's balance, refuses if it is short, writes the
negative `point_transactions` row (reason `Catalog purchase: <item>`, made by the
sponsor user), updates the balance, adds the driver's point alert, and inserts
the `purchases` row with the item's saved price and points. So the purchase shows
in the driver's point history and alerts, and in the Sales by Sponsor, Sales by
Driver, Sponsor fees, and Invoices reports. The review is held in the session
with a one-time id: a double click, a replayed form, or a confirmation for a
different driver or item buys nothing. The item's saved price and points are
used, not a live price.

Drivers still cannot buy for themselves. Whoever builds that should call
`adjustPoints()` with `purchase` the same way.

## Security headers (story AA-74)

`src/security-headers.js` sets these on every response:

| Header | Stops |
| --- | --- |
| `Content-Security-Policy` | framing, and any script the app didn't serve |
| `X-Frame-Options: DENY` | framing, in older browsers |
| `X-Content-Type-Options: nosniff` | a response being run as a script |
| `Referrer-Policy: no-referrer` | reset and setup links leaking to other sites |

**No `<script>` blocks or `on...=` attributes in templates.** Put behaviour in `public/`
and hook it with a `data-` attribute (`data-autosubmit`, `data-confirm`, `data-show-for`
in `public/site.js`). Inline `style=` is still allowed. `curl -I http://localhost:3000/login`
shows the headers.

## Automated Testing

Vitest and supertest, `tests/**/*.test.js`, no database: tests mock the db layer.
`tests/helpers/harness.js` is a shared fake database for tests that sign in. It answers the
queries every request runs and throws on any it doesn't know, and a file adds its own with
`answers`. Under Vitest passwords hash at bcrypt cost 4, not 12, to keep the suite fast.

### Run all tests
```bash
npm run test-run
```

### Run tests in watch mode during development
```bash
npm run test
```

## Driver Point Tracking report (stories AD-18 to AD-22)

Sponsors and admins open **Reports** in the header (or `/reports/points`) to see
every point award and deduction: driver, date, change, the sponsor it belongs
to, who made it, and the reason, with each driver's current total above the
table. A sponsor sees only drivers in their own organization; an admin sees all
drivers and can narrow to one sponsor. Filter by one driver or all, and by a
date range (date pickers plus quick ranges). **Download CSV** exports exactly
the rows on screen with the same filters.

Point history lives in `point_transactions` (migration 009). The driver's
current total is still `driver_sponsors.point_balance`, so anything that awards
or deducts points must insert a `point_transactions` row and update that
balance in the same database transaction. No page awards points yet.

The report header lists the filters in effect (sponsor, driver, dates, sort,
result count). Columns sort by clicking their headers, results page at 25 rows,
and a chart above the table shows net points per day (bars) with a running
total (line) for the filtered range. The CSV always exports every filtered row
in the on-screen sort order, not just the current page. When a range has no
changes the page says so explicitly rather than showing an empty table.

Sample data: `npm run db:seed:points` creates a second demo driver
(`driver2`, approved under Demo Sponsor) and inserts point
changes for both demo drivers over the last 60 days. It skips drivers that
already have history, so it is safe to rerun.

## Sponsor fee report and the purchases table (story AD-11)

Admins open **Reports -> Sponsor fees** (`/reports/fees`) to see, for one
calendar month, each sponsor's driver purchases and the **1% fee** it owes,
rounded to the cent, with a CSV download for billing.

The figures come from the `purchases` table (migration 010): one row per
completed purchase with `driver_id`, `sponsor_id`, `description`,
`amount_cents` (dollar value in cents, so sums are exact), `points_spent`, and
`purchased_at`. Sponsors buying for a driver write these rows through
`adjustPoints()` with its `purchase` option (sprint 8), in the same transaction
as the negative `point_transactions` row and the balance update, so the fee
report, the point report, and the driver's balance all agree. Driver
self-redemption is not built yet and must do the same.

The fee itself is calculated in the database by the `sponsor_monthly_fees`
procedure (story INF-33, migration 018), so billing logic stays in one place:

```sql
CALL sponsor_monthly_fees('2026-10-01', NULL);  -- every sponsor, October 2026
CALL sponsor_monthly_fees('2026-10-01', 2);     -- one sponsor
```

It takes the first day of the month and a sponsor id or `NULL`, and returns each
sponsor's purchases, total, and fee, rounded to the cent. The page and CSV show
what it returns, and the grand total adds up the sponsors' fees. To change the
rate, put the new procedure in a new migration and in `db/schema.sql`, and update
`FEE_PERCENT` in `src/reports/routes.js`, which only labels the page. The procedure
must be on the database before any code that calls it is deployed.

Sample data: `npm run db:seed:purchases` adds purchases for the demo drivers
under Demo Sponsor spread over the last three months. It skips a sponsor that
already has purchases, so it is safe to rerun.

## Sprint 6: alert settings and sponsor removal

Apply `db/migrations/015_driver_alert_preferences.sql` to the app database before
using these features. This adds tables without changing existing memberships or points.

Drivers can open **My points → Alert settings** to disable or enable addition and
deduction alerts. Alerts default to enabled and the setting persists across logins.
Disabled alerts are hidden; enabling them again shows undismissed changes.
Point history and balances are unaffected by the setting.

Sponsors can use **Adjust points → Remove a driver**, then confirm the removal.
The existing admin membership-removal screen also creates the same required alert.
Removing one sponsor leaves other memberships and point history intact. Removal
and notification are saved together. Drivers see the sponsor name and removal date
even with point alerts disabled, and can acknowledge the message after reading it.

Check with a test driver: disable point alerts, add/deduct points, and verify that
history and balance still change but point alerts are hidden. Re-enable to see them.
Disable again, remove that driver using the sponsor or admin screen, then log in as
the driver and verify the required removal message. Acknowledge it and refresh.

Testing story 23 was already covered in `tests/point-adjustments.test.js` (awards,
deductions, history and balance writes, ownership, validation, and rollback).
Sprint 6 extends those tests for preferences and adds membership-removal alert tests.

## Sprint 5: driver point updates

Apply `db/migrations/011_point_alerts.sql` to the application's database before
using the new point controls (or use `npm run db:migrate` for all migrations).
Deployment does not apply this migration automatically.

Sponsors can open **Adjust points**, select one of their drivers, and enter a
signed whole-number adjustment and reason. The history entry and current balance
are saved in one transaction. Negative balances are allowed; no zero-floor rule
has been specified. Existing balances and sample history are not reset.

Additions and deductions also create an in-app alert showing the amount, sponsor,
reason, date (UTC), and a link to that history entry. Drivers see it when opening
or refreshing a page, until they dismiss it. Old sample history does not generate
alerts, and there is no email or background polling.

To check: note a driver's balance, add 25 points as their sponsor, then sign in
as the driver and check the alert, history, and balance. Dismiss the alert and
refresh to confirm it stays dismissed. Deduct 10 points as the sponsor and check
that the driver's balance is now 15 above the starting balance, with a -10 history
entry and a new points-deducted alert.

## Sales by Sponsor report (stories AD-25 to AD-29)

Admins open **Reports -> Sales by sponsor** (`/reports/sales`) to review driver
purchases from the `purchases` table. Choose **Summary** for one row per sponsor
(number of sales, total dollars, points spent, with a grand total row) or
**Detailed** for one row per purchase (date, sponsor, driver, item, amount,
points spent). Filter by all sponsors or one, and by a date range with quick
ranges; the header strip states the filters, version, and sort in effect.
Columns sort by clicking their headers, results page at 25 rows, and the CSV
exports every filtered row for the chosen version in the on-screen sort,
ending with the grand total row. Sponsors and drivers get the denied-access page.

Sample data: `npm run db:seed:sales` adds a second sponsor (Northstar Freight,
sponsor user `sponsor2`, driver `driver3`)
and more purchases for both sponsors. Run it after the points and purchases
seeds. It skips anything that already exists.

Charts (stories AD-30 and AD-31): both versions show the sales totals by sponsor,
largest first, and sales dollars over time, by day for up to a month, by week for
up to six months, then by month. They cover every filtered row, not the current
page, and redraw with the filters. A sponsor with no sales in the range is left
out of the first chart, and when only one sponsor has sales its total is shown as
a figure, since a single bar compares nothing. Each chart has hover and keyboard
tooltips and a **Show this chart as a table** link. They are inline SVG with no
library; `src/reports/charts.js` does the arithmetic.

## Sales by Driver report (stories AD-32 to AD-34)

Admins open **Reports -> Sales by driver** (`/reports/sales-by-driver`). **Summary**
has one row per driver with a purchase: the sponsors those purchases were with,
number of sales, total dollars, points spent, and last purchase, plus a grand
total row. **Detailed** has one row per purchase. Filter by **All Sponsors** or one,
**All Drivers** or one, and a date range with quick ranges. The driver list narrows
to the chosen sponsor after **Apply**, and a driver left selected from another
sponsor is dropped with a message saying so. The rest matches Sales by Sponsor:
the filter summary, sortable columns, 25-row pages, the loading indicator, the
empty message, both charts (the top 10 drivers, with the rest folded into one
bar), and a CSV of every filtered row in the on-screen version and sort.

A driver can belong to several sponsors. The totals read the `purchases` table and
never join `driver_sponsors`, so a driver with two sponsors is one row with each
purchase counted once, and past purchases stay on the report after a sponsorship
is removed. Choosing a sponsor counts only the purchases made with that sponsor.

When nothing matches (story AD-39), the message names the chosen driver with their
own capitalization, for example "Theo Trucker has no sales with Demo Sponsor from
2026-10-01 to 2026-10-31.", followed by a line saying the report ran successfully.
With no driver chosen it says "No sales ... for these filters." Versions (AD-36),
the date range (AD-35), the fields per version (AD-37), and the CSV (AD-38) are the
features described above.

## Invoices (story AD-40)

Admins open **Reports -> Invoices** (`/reports/invoices`). It defaults to the last
complete month, the one being billed, and lists every sponsor with an invoice
number, purchases, purchase total, and amount due, plus a CSV. The current month
is marked as not final. The Sponsor fees page links each row to its invoice.

Each invoice (`/reports/invoices/<sponsor id>?month=YYYY-MM`) is a printable bill:
invoice number `INV-YYYYMM-<sponsor id>`, billing period, issue date (the first
day after the month, or today while the month is in progress), the sponsor's name,
address, email, and phone, one line per purchase (date, driver, item, points,
amount), the purchase subtotal, the 1% program fee, and the amount due.
**Print or save as PDF** prints just the invoice, without the site's header and
buttons. A CSV of the lines is offered too.

The fee and totals come from `CALL sponsor_monthly_fees('<month>-01', <sponsor id>)`,
so an invoice always matches the Sponsor fees page. The line items are read
separately over the same dates. If a purchase lands between the two reads and
they disagree, the invoice says so instead of printing a wrong bill. Invoices
are not stored; each one is built from the purchases when it is opened. Admins
only for now.

## Startup database check and the error log (stories INF-07, INF-09)

When the server starts it checks that `DB_NAME` and `DB_USER` are set and that
the database answers `SELECT 1`, trying three times. It logs one line:
`[startup] database check OK`, or the error code of each failed try and then
`[startup] database check FAILED: ...`. It never stops the app; `/health` answers
503 until the database is reachable. Only setting names and error codes are
logged, never values.

Every unhandled error is logged as one line, `[error] <time> <method> <path>
<status> user=<id>`, followed by the stack. The query string is dropped, tokens
in the path (setup and reset links) are masked, and request bodies, headers and
cookies are never logged. The environment streams the app's log to CloudWatch
Logs, group `/aws/elasticbeanstalk/team13-gooddriver/var/log/web.stdout.log`,
kept for 7 days. To find failures, open that group in the CloudWatch console
and search for `[error]` or `[startup]`.

## Health check (story INF-10)

`GET /health` is public and tells the team whether the web service is running and
can reach the database. It runs `SELECT 1` and answers in JSON with no session:

| Situation | Status | Body |
|---|---|---|
| Database answers | 200 | `{"status":"ok","app":"ok","database":"ok"}` |
| Database is down, or silent for 3 seconds | 503 | `{"status":"unavailable","app":"ok","database":"unavailable"}` |

The reason for a failure goes to the server log only, never into the response.
Set `HEALTH_DB_TIMEOUT_MS` to change the wait. The deploy's smoke test requests
this page. The Beanstalk health check URL is deliberately left blank: a database
problem should not mark a working web server as unhealthy.

## Bulk upload (requirement change RC#1)

Admins use **Users -> Bulk upload** (`/admin/bulk-upload`), sponsors use **Bulk upload**
(`/organization/bulk-upload`). Both take a pipe-delimited file, no header line, bracketed
fields optional. The format lives in ONE place, the `FORMAT` object in
`src/bulk/parser.js`; the pages, sample files and tests follow it.

```
O|organization name                                          (admins only)
S|organization name|first name|last name|email|[points]|[reason]
D|organization name|first name|last name|email|[points]|[reason]
```

- **Admins** name an existing organization, or one created by an earlier `O` row; an `O`
  row for an existing one is skipped. **Sponsors** leave the organization empty: a name
  there is flagged and ignored, rows load into their own organization, `O` rows are refused.
- **Users are matched by email.** A new driver is created; an existing driver gets the
  points and joins the organization. Either way they're accepted, no application.
- **Points on an `S` row are flagged and ignored**, and the sponsor user is still created.
  An existing sponsor user is skipped.
- Points without a reason, or a reason without points, is an error. No row type for admins.
- Each row is reported by line as created, updated, flagged (loaded, part of it ignored),
  skipped, or error (not loaded); processing always continues. New users get a setup link.
- Points go through the shared point adjustment, so `point_transactions`, the balance and
  the driver alert are written together.

The file streams line by line (`busboy`), so there's no size limit, and
`.platform/nginx/conf.d/upload-size.conf` lifts the proxy's 1 MB default. Organizations from
an `O` row get placeholder contact details until a sponsor edits them. Samples:
`docs/bulk-upload-sample.txt` and `docs/bulk-upload-sponsor-sample.txt`, downloadable from
each page. `tests/rc1-bulk-upload.test.js` runs the professor's own sample files.

## Multiple sponsors per driver (requirement change RC#2)

Migration 014 changes the `driver_sponsors` key to `(driver_id, sponsor_id)`,
so a driver can belong to several sponsors, each with its own point balance.
Admins open **Manage users -> Edit sponsors** on a driver row to see every
sponsorship, add one, or remove one (confirmed first) while leaving the rest in
place. Removing a sponsorship deletes that balance; the point history stays in
`point_transactions`. The sponsor approval flow still creates a membership on
approval; its "one sponsor at a time" message now only applies to the same
sponsor twice.

## Deployment (GitHub Actions to AWS Elastic Beanstalk) (story INF-06)

The app runs on AWS Elastic Beanstalk (application `gooddriver`, environment
`team13-gooddriver`, Node.js 22, region `us-east-1`, one instance) and uses the
team's MySQL database on RDS. Any teammate with write access to this repository
can deploy by following these steps. Nobody needs to deploy from their own
computer.

### Deploying a change

1. **Run any database change first** (see the next section), if the change has
   one. A deploy never touches the database.
2. **Open a pull request into `master`.** Pull requests do not deploy anything
   and do not run the workflow, so run `npm run test-run` on your branch before
   asking for a merge.
3. **Merge it.** Every push or merge to `master` starts the deploy on its own.
4. **Watch it in the Actions tab.** On GitHub, open **Actions**, then the newest
   **Test and deploy** run. It has two jobs:
   - **Test** runs `npm ci` and the full test suite. If a test fails, nothing
     reaches AWS.
   - **Deploy to Elastic Beanstalk** zips the commit with `git archive`, uploads
     it, registers an application version named `gh-<commit>-<run>.<attempt>`,
     updates the environment, waits for it to be Ready on that version, and then
     smoke tests the live `/health` page. A 200 there means the new code is
     serving requests and can reach the database.
5. **Check the result.** A green run means the site is live on your commit. Open
   `/health` on the live site and expect `{"status":"ok","app":"ok","database":"ok"}`.
   With only one instance, the site can be briefly unavailable during an update.

Only one deploy runs at a time. A second merge waits for the running one instead
of overlapping it, and if several pile up, GitHub keeps only the newest.

**Deploying without a new commit:** on GitHub, open **Actions**, choose
**Test and deploy** in the list on the left, click **Run workflow**, choose
branch `master`, and click the green **Run workflow** button. Use it to redeploy
what is already on `master`, such as after changing an AWS secret. It runs the
tests either way, but only `master` is ever deployed: starting it from another
branch tests that branch and stops.

### Database changes come first, and on RDS

A deploy does not apply migrations, so new code that needs a new table, column,
or procedure fails if it reaches the site before the database has it.

1. Put the change in a new numbered file in `db/migrations/`, written so it is
   safe to rerun, and make the same change in `db/schema.sql`.
2. Get the team's OK. RDS is shared, so a change there affects everyone at once.
3. With your `.env` pointing at RDS, run:
   ```bash
   npm run db:migrate
   ```
   It applies every migration file in order and prints each one. It is safe to
   repeat, because each file checks before it acts. Migration 008, which filled
   memberships from approved applications once, is skipped once the table exists
   so that it cannot bring back sponsorships an admin has removed. It only runs
   on a database that has no `driver_sponsors` table yet, so a very old local
   database that runs `npm run db:setup` first, which creates that table empty,
   needs the backfill run by hand from that file.
4. Check the change is there, then merge the code.

Keep the change additive while the old code is still live, because the running
site must keep working until the deploy finishes. To remove or rename something,
deploy the code that stops using it first, and change the database after.

### Secrets and settings

No secrets are stored in the repository or the bundle. `.env` is gitignored, and
the workflow refuses to deploy if an env file is ever committed.

- **AWS access** comes from the repository secrets `AWS_ACCESS_KEY_ID` and
  `AWS_SECRET_ACCESS_KEY`, under **Settings -> Secrets and variables -> Actions**
  on GitHub. Changing them needs owner or admin access to the repository. They
  are not available to pull requests, so code from a fork can never reach them. If they
  are replaced, redeploy with **Run workflow** to confirm the new ones work.
- **Database and session settings** live on the Beanstalk environment, not in
  code: in the AWS console, open the environment, then **Configuration -> Updates,
  monitoring, and logging -> Environment properties**. Changing one restarts the
  app, which is the only step needed.
- **Upload size:** `.platform/nginx/conf.d/upload-size.conf` lifts the proxy's
  1 MB default for bulk uploads and ships with every deploy.

### If a deploy fails

Open the failed run in the Actions tab and find the first red step. Then check
what the site is actually running, because a failure does not always mean the
old version is still live:

```bash
aws elasticbeanstalk describe-environments --application-name gooddriver \
  --environment-names team13-gooddriver --region us-east-1 \
  --query 'Environments[0].[Status,Health,VersionLabel]' --output text
```

| Red step | What it means | What to do |
|---|---|---|
| **Run the full test suite** | A test failed. AWS was not touched and the site is unchanged. | Fix it on a branch and merge again. |
| **Build the deploy bundle** | An env file was committed. Nothing was uploaded. | Remove the file from git and change every secret that was in it, since it is in the history. |
| **Configure AWS credentials** | The AWS secrets are wrong or expired. The site is unchanged. | Replace them as described above, then use **Run workflow**. |
| **Upload the bundle** or **Deploy the version** | AWS refused the version, the update failed, or it did not finish within about 20 minutes. | Read the events the step printed, or the environment's **Events** and **Logs -> Request logs** pages in the AWS console. If the problem was temporary, use **Re-run jobs** on the run. |
| **Smoke test the live health check** | The new version is live, but `/health` did not answer 200. **The site may be down.** | Open `/health` yourself. A 503 means the app is up but cannot reach the database, so check RDS and the environment properties. No answer means the app did not start, so read the logs. Roll back if it will take a while. |

**To roll back,** pick whichever is quicker:

- **Redeploy the last good version.** In the AWS console open the application's
  **Application versions** page, select the previous `gh-...` version, and click
  **Deploy**. The same thing from the command line:
  ```bash
  aws elasticbeanstalk update-environment --environment-name team13-gooddriver \
    --region us-east-1 --version-label <previous-version-label>
  ```
- **Revert the merge on GitHub.** Merging the revert into `master` runs the
  normal tests and deploy, and it also keeps the code on `master` matching the
  site. If you rolled back with the first option, do this as well, or the next
  deploy brings the problem back.

Rolling back does not undo a database change. That is another reason to keep
changes additive, so the old code still runs against the new database.

## Drivers sign themselves up (sprint 9)

**Create a driver account** on the login page opens `/signup`. Anyone may use
it, and it only ever creates a driver: the role is not a form field, so there
is nothing to tamper with, and an admin or sponsor account still has to be
made by an administrator.

It uses the same password rules, the same duplicate checks on username and
email, and the same `createUser` as every other way an account is made, so a
password chosen here is remembered against reuse like any other
(`src/auth/signup.js`).

The form is throttled per source address: five posts per fifteen minutes by
default, `SIGNUP_MAX_PER_WINDOW` and `SIGNUP_WINDOW_MINUTES` to change it.
Invalid posts count too, so the form cannot be used to discover which
usernames exist for free. The count lives in the web server's memory rather
than in a table, because a refused sign-up leaves no row behind to count and a
table of abuse attempts would grow with the abuse (`src/auth/rate-limit.js`).

A new account is not signed in. It lands on the login page, so its first
sign-in is audited in `login_attempts` like everyone else's.

## Two product services, and a lot more products (sprint 9)

FakeStoreAPI has about twenty products, which is too few to build a catalog
from. DummyJSON has about two hundred with images on its own CDN, and both are
used now (`src/products/sources.js`, `src/products/provider.js`).

FakeStore ids stay exactly as they were, because sponsors have already saved
those products and drivers have bought them. DummyJSON ids are offset by
1000, so the two sets share `catalog_items.product_id` without colliding, and
the offset is how a product id is routed back to the service that owns it.

Failure is per service. One that cannot be reached falls back to its cache and
then to a local snapshot; only when every service has nothing does the page
show an error. `src/products/dummyjson-products.json` is that snapshot, 194
products committed to the repository, so a DummyJSON outage is invisible.

Both image hosts are named in the content security policy
(`src/security-headers.js`), and a product whose image is hosted anywhere else
is stored with no image rather than one the browser will refuse.

## The driver's cart (sprint 9)

A driver adds catalog items to a cart, reviews it, and checks out for points.

**The cart is the session**, which is itself a row in MySQL, so it survives a
deployment and ends when the session does. Nothing in it is trusted beyond an
item id and a quantity: the title, the price, and the points cost are re-read
from the sponsor selection and current provider information on every page and
again at confirmation. The driver's balance is checked under lock at checkout.

**A cart holds one sponsor's items.** Points never mix between sponsors, so
adding an item from a second sponsor asks whether to replace the cart rather
than quietly mixing two balances.

**Checkout is one transaction** (`purchaseCart` in `src/points/store.js`). The
balance row is locked once and compared against the whole cart before anything
is written, so a cart that is short by a point writes nothing at all. Each
line then goes through the same code the sponsor's "Buy for a driver" flow
uses, so every purchase is a `point_transactions` row, a `point_alerts` row,
and a `purchases` row, and the sales, fee, and invoice reports pick them up
without knowing the cart exists.

**A confirmation cannot be replayed.** The reviewed order is pinned in the
session with a one-time id; the id is spent on the first submit, whatever
happens next, and the cart must still match what was reviewed.

After it saves, the driver gets a success page with a short burst of confetti
(`public/confetti.js`, no library, skipped entirely under
`prefers-reduced-motion`) and an email listing what they bought. The email is
sent after the commit and cannot undo it: a dead mail server is a logged
failure, not a lost purchase.

**A floating mini-cart** sits in the corner of every driver page once the
cart holds something, showing the count and opening the cart on a click. It
stays off the cart pages themselves and off paper.

**Why an add never disappears any more.** The session is saved whole at the
end of every request, so a slow request that began before an add could finish
after it and write back the cart it had loaded -- most often the alerts fetch
every driver page fires as it loads. Two changes close that: background
requests no longer count as activity and so never write the session
(`BACKGROUND_PATHS` in `src/auth/session-timeout.js`), and every cart change
re-reads the stored session immediately before changing and saving it
(`withFreshSession` in `src/driver/cart-session.js`). The same re-read is what
spends the checkout confirmation, so even two racing submits cannot both hold
it.

**My orders** (`/driver/orders`) is everything they have bought, newest first,
with sponsor and date filters, paging, and a CSV. It reads the same
`purchases` rows and the same query as the admin's Sales by Driver report,
pinned to the signed-in driver.

## Administration (sprint 9)

**Manage users** has a search box (name, username, or email), filters for
role, status, and sponsor, and pages at 25. The filters survive paging and
every action taken from a row: each row's form carries them as hidden fields,
read back through the same validation as the query string.

**Roles can be changed** from that list. The change is confirmed on a page
that lists exactly what it will remove -- sponsorships and the points held
with them, applications, alert preferences, the link to an organization --
and what it keeps, which is the point history and the purchases the reports
are built on. An administrator cannot change their own role, and the last
administrator who can sign in cannot be demoted, because an installation with
no administrator has no way back in. The cleanup and the role change are one
transaction, and the account is signed out everywhere afterwards.

**Each sponsor organization has a page** (`/admin/sponsors/:id`, linked from
Sponsor status) showing its details, the sponsor users who act for it, and its
drivers with the points they hold there. The sponsor's own Organization page
gained the same People section.

**A sponsor user always has an organization.** Create user and a role change to
Sponsor both ask for it. Manage users marks one without as "No organization",
with Assign/Change organization.

**Deleting an account** (Manage users, Delete) closes it for good but keeps its
row, so the audit log and reports still name it and the username is never reused.
A sponsor can delete its own sponsor users; drivers are only removed from an
organization. Needs migration 030: run `npm run db:migrate` before deploying.

## Purchase status and cancellation (DF-52, DF-55, DF-56, DF-58–DF-60)

Apply `npm run db:migrate` to the intended database before running this version.
Migration `029_purchase_cancellations.sql` adds cancellation records; it does not
change existing purchases. No shared database migration runs as part of tests.

Drivers open **My orders** and click a purchase to see its item, sponsor, original
point cost, date, and status. **Placed** means recorded in this application;
third-party fulfillment and shipping are not implemented (DF-53 is excluded).
The history CSV also includes the status.

A driver who still belongs to the sponsor can cancel within **24 hours** of the
purchase. **Cancel purchase** opens a confirmation page; only **Confirm
cancellation** performs the refund. Cancellation applies to the selected purchase
line, including its full quantity, and restores all points spent to that sponsor's
balance. The refund and cancellation are saved in one transaction. Repeated
requests cannot refund the same purchase twice. Original purchase and point
history records remain intact; the refund appears as a separate point adjustment.
Existing sales/invoice totals still report original purchase amounts, including
cancelled purchases; net refund reporting is outside this change.

Unexpected checkout/cancellation failures direct the driver to check their orders
and balance before retrying. An email failure after a committed purchase does not
turn that successful purchase into a failure message.

To check: make a purchase, open it from My orders, confirm cancellation, and verify
the Cancelled status, full points refund, and refund history entry. An expired or
already cancelled purchase cannot be cancelled again. Focused tests cover ownership,
confirmation, the time limit, refunds, duplicate requests, and rollback on failure:
`npm run test-run -- tests/purchase-cancellation.test.js tests/driver-cart.test.js`.

## Daylight and night (sprint 9)

The header has a theme toggle. It defaults to the computer's own setting and
remembers a choice in `localStorage`, applied by `public/theme.js` before the
first paint so there is no flash of the wrong palette. The script is a file
rather than two inline lines because the content security policy refuses
inline scripts. With scripts off the toggle is hidden and the page follows the
computer's setting.

Every colour in `public/styles.css` is a token on `:root`, with a soft
daylight set and a slate night one. Nothing outside those blocks names a
colour, and `tests/theme.test.js` fails the suite if a hex code appears in a
rule, if the two night palettes drift apart, or if a filled surface is defined
without the colour of the text on it. Printing forces the daylight values, so
an invoice printed at night is not pale text on white paper.

## Invoices: per driver, all at once, and by email (stories AD-41 to AD-46)

**Fee by driver (AD-43).** Each invoice itemizes the fee per driver: purchases,
purchase total, and their 1% share, above the full purchase line items. The
amount due is still the `sponsor_monthly_fees` procedure's number, rounded once
on the sponsor's whole month; the per-driver fees are a split of that number,
not a second calculation of it. They are apportioned by largest remainder
(`src/reports/invoice-drivers.js`): every driver gets the whole cents of their
exact share, and the cents left over go one each to the largest fractional
parts, ties broken by name. The fees therefore always sum to the cent to the
amount due, which `tests/invoice-drivers.test.js` checks across 200 random
invoices.

**Print all (AD-41).** "Print all invoices" on the invoice list opens one page
with every sponsor's complete invoice for the month, each starting on its own
printed sheet. Sponsors with no purchases that month are left out.

**Email (AD-46).** "Email this invoice" opens a confirm page showing the
recipient, the subject, and the full email exactly as it will arrive, with a
warning when the sponsor's address is a documentation-reserved placeholder.
Only the confirmed POST sends, through `sendMail` exactly as it is. The mailer
sends plain text only, so the email is the invoice laid out in columns within
72 characters; the PDF stays the browser's "Print or save as PDF" button. The
page reports whether the mail was sent, written to the server log, or failed,
and every send is recorded in the admin audit log.

**Printing at night.** The print styles force the daylight palette under the
same selectors the night palette uses, so an invoice printed in dark mode
comes out on white. Invoice totals print once after the last line, rather than
repeating at the foot of every printed page.
