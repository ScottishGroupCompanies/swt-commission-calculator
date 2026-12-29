# SWT Commission Calculator

Day-to-day commission calculator for Scottish Window Tinting accounting. Pick a sales rep, find one of their jobs, and edit film, square footage, the charged amount, and add-ons. List price, over/under, and commission update immediately.

This is a calculator, not a payroll report. It does not list every job or total a rep.

## Commission rules

Owner-confirmed 2026-11-05, with commissionable lines confirmed 2026-11-18. Commission is calculated on window film, film removal, C-Bond, and labor-only install, minus discounts (Over/Short, Discount, Less X%, military, and similar negative lines). The 4% fee, travel, mileage, lifts, equipment rental, permits, parking, and other non-film extras are not included. A line that cannot be classified is left out and the job is marked **commissionable amount not verified**. A discount does not raise that flag. A Books quote with no line items keeps the quote total with 4% removed and is marked **line items not available**.

Only these reps earn commission:

| Rep | Rate |
| --- | ---: |
| Dana Hojnacki | 7% |
| Amy Haley | 5% |
| Blake Parish | 15% |
| Scott Gafney | 15% |
| John | 15% |

- If the commissionable amount is at or above list, commission = rate × that amount. List $1,000 at 5%, sold for $1,100, pays **$55**.
- If undersold by less than 10% of list, commission = rate × list − 0.5 × (list − charged). List $1,000 at 5%, sold for $950, pays $50 − $25 = **$25**.
- If charged is at or under 90% of list, commission is **$0** unless a manager approved the price in writing. With that approval, commission is the rate times the commissionable amount: no 10% floor and no half-shortfall reduction. List $1,000 at 5%, sold for $900, pays **$45**. The same approval on a sale less than 10% under list also drops the half-shortfall reduction. List $1,000 at 5%, sold for $950, pays **$47.50** instead of $25.
- If list cannot be computed, commission = rate × the commissionable amount and the job is marked **list not verified**.
- A job missing film or square footage is marked **needs review**.
- Paid by credit card, and the commissionable amount is over $10,000: deduct 2.9% of that amount from the commission base after the list tier is chosen, then apply the rate. The fee cannot move a job into the undersold tiers. At $10,000 or under, the checkbox changes nothing. Example: $20,000 commissionable, fee $580, base $19,420, Blake at 15% pays **$2,913**. For undersold by less than 10% with no manager approval, let U be the undersold commission. Its base is U / rate. The fee is subtracted from that base and the rate is applied again: commission = U − rate × fee, and it does not go below $0. The shortfall in U still uses the original list and commissionable amount. A manager-approved job uses the at-or-over-list fee path: rate × (commissionable amount − fee).

List price is V-10.9 catalog sell $/SF × billed square feet, plus removal ($1.25/SF), C-Bond ($1.25/SF), and French panes ($3 each), minus the sheet's bulk discount. Square feet stay at full precision, including 4 or more decimal places. A line of 20.096 SF is priced as 20.096, not 20.1 or 21. Money is rounded to cents only on the final list and commission. That discount is one percent of the film total (catalog dollars + removal + French panes), from the Preferences table, using the highest pricing group on the job. C-Bond is added after the percent and is not discounted. The 4% fee stays out of the list. An optional list override replaces that total when accounting already knows the pre-fee list.

The math lives in [`src/lib/commission.ts`](src/lib/commission.ts). A future per-rep dashboard should import `priceJob` from that module instead of reimplementing it. [`scripts/engine/commission.py`](scripts/engine/commission.py) is the same policy for the data builder.

Kelly, Sarah, and Admin can mark a job **Paid by credit card**. The mark is stored in the same private Vercel Blob store as the usage log, under the prefix `swt-commission-flags/`, keyed by job number (or the estimate number when the job has no separate job number). Each object records who changed it and when. It is not in this repository. Toggling recalculates in the browser immediately and is still there after the 30-minute snapshot rebuild, because the rebuild does not write that prefix.

Written manager approval is stored two ways, and the page, the read API, and the snapshot all use the same result. [`data/source/manager-approvals.json`](data/source/manager-approvals.json) lists approved quote numbers. It does not store commission amounts. `npm run data:build` stamps `managerApproved`, `managerApprover`, and `managerApprovedOn` onto the matching job. A quote that matches no job, or more than one (a QT and a CO, for example), stops the build. `salesperson`, when set, must match the Books salesperson. Kelly, Sarah, and Admin can also approve or unapprove a job on the calculator. That write goes to the same private Blob store under `swt-manager-approvals/` and overrides the file. The manager on these special-pricing approvals is Mike. To add another approval in git, append a `{ "quoteNumber", "approver", "approvedOn", "salesperson" }` object and run `npm run data:build`.

## Sign in

The calculator is behind a login. The name dropdown lists **Kelly** (code `1234`), **Sarah** (code `7807`), and **Admin** (code `1234`). Kelly, Sarah, and Admin share the same calculator, including the credit-card mark, manager approval, and API usage. Codes are stored as scrypt hashes in [`src/lib/auth/users.ts`](src/lib/auth/users.ts), not as plaintext.

Change one password:

```bash
node scripts/hash-password.mjs "a-new-password"
```

Paste the printed hash over that user's `passwordHash`. To replace the whole list without editing code, set `AUTH_USERS` to a JSON array of `{ "username", "passwordHash" }`.

Sessions are a signed httpOnly cookie (`sgc_session`, 12 hours). Set `AUTH_SECRET` to a long random string in `.env.local` and in the Vercel project for Production, Preview, and Development. Next.js 16 runs the gate in [`src/proxy.ts`](src/proxy.ts). That file is the request middleware: it checks the cookie before every page and API route. `/login` and `/api/login` stay public. `/api/v1/*` skips the cookie. `/api/v1/health` is public. The other `/api/v1` routes check an API key. See [`docs/API.md`](docs/API.md) and [`docs/BOT_API.md`](docs/BOT_API.md).

## Run locally

```bash
npm install
# create .env.local with AUTH_SECRET=...
npm test
npm run dev
```

Open [http://localhost:3000](http://localhost:3000).

## Deploy on Vercel

Set `AUTH_SECRET` on the Vercel project (Production, Preview, and Development) before deploying. The snapshot itself needs no other variables. The temporary passwords live in the repo as hashes.

The older lookup needs `BOT_API_KEYS` on Production and Preview. The read API needs `COMMISSION_API_KEY_HASHES` (SHA-256 hex digests only). Connect a private Vercel Blob store so usage history, the per-job credit-card flags, and live manager-approval overrides are kept. Neither the keys, the hashes, the usage log, nor those flags belong in git. The committed approval list is `data/source/manager-approvals.json`. Details are in [`docs/API.md`](docs/API.md) and [`docs/BOT_API.md`](docs/BOT_API.md).

1. Import this repository as a Next.js project.
2. Leave the build command as `npm run build` and the output as the Next.js default.
3. Deploy.

The page reads the checked-in snapshot at build time. It does not call Zoho.

## Refresh the snapshot

Zoho Books is the source of truth for whether a quote was sold, who sold it, and the date. A job pays commission only when its Books status is **accepted** or **invoiced**. Anything else shows “Not sold in Zoho Books — no commission” and $0. Date sold is the Books `accepted_date`. The rep is the Books salesperson. Dana, Amy, Blake, Scott, and John are the only commissionable reps.

`data/source/books-estimates.json` holds those Books fields, including line items. `npm run data:build` copies them onto each sheet job and **adds a snapshot job for every 2026 estimate that is not already in `jobs.json`**. A quote is already represented when its Books estimate id, estimate number, or `WT-#####` base key is on a job. 2026 means `date`, `acceptedDate`, or `createdDate` is in 2026. A quote with none of those dates is included when its WT number is higher than the last job in `jobs.json`, so a new draft is not dropped.

Film, square feet, and the pre-fee charged amount for those new jobs come from the estimate line items and `swt-film-catalog.csv`, using the same matching as `scripts/build_commission_data.py`. Commission is not stored in the snapshot; the app calculates it. A non-sold status (anything other than accepted or invoiced) shows “Not sold in Zoho Books — no commission” and $0. An estimate whose film lines do not match the catalog is still added and flagged **list not verified**.

The 30-minute sync only needs to replace `data/source/books-estimates.json` and run:

```bash
npm run data:build
```

`data:build` needs `python3` on the sync box. It does not call Zoho. Commit `data/source/books-estimates.json` and `src/data/snapshot.json`.

Zoho Books clears `acceptedDate` when a quote is invoiced. Keep the stored date: [`scripts/merge-estimates.mjs`](scripts/merge-estimates.mjs) preserves a non-null `acceptedDate` when the merged status is `accepted` or `invoiced` and the new value is null. The date is cleared only when the status becomes `declined`, `draft`, or `sent`. To merge a fresh read over the file already in git:

```bash
node scripts/merge-estimates.mjs data/source/books-estimates.json incoming.json > merged.json
```

`npm run data:build` applies the same rule from the previous snapshot. If Books already wrote null for an accepted or invoiced quote, the build keeps the previous sold date and writes it back into `books-estimates.json`.

### What the sync must write

`books-estimates.json` is one JSON object:

| Field | Required | Meaning |
| --- | --- | --- |
| `source` | yes | `"zoho-books"` |
| `organizationId` | yes | Books organization id |
| `fetchedAt` | yes | ISO-8601 UTC time the estimates were read, e.g. `2026-11-17T22:16:18Z`. This is the freshness label. |
| `estimates` | yes | Array of estimate objects |

Each estimate:

| Field | Required | Meaning |
| --- | --- | --- |
| `estimateId` | yes | Books estimate id |
| `estimateNumber` | yes | e.g. `WT-03645-QT01` |
| `status` | yes | Lowercase Books status: `draft`, `sent`, `accepted`, `invoiced`, `declined`, … |
| `acceptedDate` | yes | `yyyy-mm-dd`, or `null` when the quote is not accepted. Do not replace a stored date with null while status stays `accepted` or `invoiced`. |
| `date` | yes | Estimate date `yyyy-mm-dd`. This is how an unaccepted 2026 quote is recognized. |
| `salesperson` | yes | Books salesperson name, or `null` |
| `customerName` | yes | Books customer name |
| `total` | yes | Books total. This includes the 4% fee when a fee line is present. |
| `lineItems` | yes | Array of line items. Use `[]` only when Books has no lines. Do not omit the key. |

Each line item:

| Field | Required | Meaning |
| --- | --- | --- |
| `name` | yes | Books item name |
| `description` | yes | Books line description (film name lives here) |
| `quantity` | yes | Quantity. For film this is square feet when `unit` is `sf`. |
| `rate` | yes | Books rate |
| `itemTotal` | yes | Books line total |
| `unit` | yes | Books unit, e.g. `sf`. Empty string when Books has none. |
| `category` | yes | Item custom field `cf_category`, or `null`. `Fee` marks the 4% fee line. A name containing “fee” is also treated as the fee. `Material - Film` is window film. |

The commissionable amount is the sum of line totals that count: window film, film removal, C-Bond, and labor-only install, minus negative discounts. Fees, travel, lifts, permits, parking, and other non-film extras are excluded. A line that matches none of those rules is excluded and the job is flagged commissionable amount not verified. A negative Over/Short, Discount, Less X%, or military line is a discount: it is subtracted and the job stays verified. The rules are in [`scripts/commissionable_lines.py`](scripts/commissionable_lines.py). With no line items, charged is the Books total divided by 1.04 and the job is flagged line items not available. List price is catalog sell $/SF × billed square feet, plus removal and C-Bond when the description says so, minus the V-10.9 bulk discount on the film total. Discount lines are not film and are not part of that list. They still reduce the charged amount. That list is compared with the commissionable amount. The page label and the bot API `fetchedAt` use the later of `fetchedAt` and the job export time.

```bash
npm run data:build
```

That reads:

- `data/source/jobs.json` — job facts exported from the 2026 master sheet
- `data/source/books-estimates.json` — Books estimates, including line items for quotes that are not in the sheet export
- `data/source/swt-film-catalog.csv` — V-10.9 cost, pricing group, and sell $/SF

and writes `src/data/snapshot.json`. The page shows Zoho Books freshness from `fetchedAt` (`booksAsOf` on the snapshot).

To pull a newer read-only export from Zoho, put credentials in an untracked `.env` (see `.env.example`) and place the master-sheet dump at `data/raw/sheet_2026.json` plus `data/raw/estimate_index.json`. Then:

```bash
python3 scripts/build_commission_data.py
npm run data:build
```

`--assemble` rebuilds `data/source/jobs.json` from `data/raw/details` without calling Zoho. The script never writes to Zoho.

## Data layer

`getCommissionDataSource()` in [`src/lib/data/index.ts`](src/lib/data/index.ts) returns the bundled snapshot. A later live reader can implement the same `CommissionDataSource` interface (see [`src/lib/data/zoho.ts`](src/lib/data/zoho.ts)) and return the same snapshot shape. Keep tokens out of the repository.
