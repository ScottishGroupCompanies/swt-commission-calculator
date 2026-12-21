# Commission read API

Read-only JSON for an external assistant (Sarah's bot). It uses the same snapshot and the same `priceSnapshotJob` rules as the calculator, including stored manager approvals. French panes stay at 0 and there is no list override. Commission is on window film, film removal, C-Bond, and labor-only install, minus discounts. The 4% fee, travel, mileage, lifts, equipment rental, permits, parking, and other non-film extras are excluded.

The paid-by-credit-card mark is read from the private Blob store when that store is available. The 2.9% rule matches the calculator: the tier is chosen first, and the fee (2.9% of the commissionable amount) is deducted only when the mark is on and that amount is over $10,000.

This API does not write jobs, flags, or logins. `POST /api/v1/validate` only submits a query. The older lookup at `/api/v1/commission` is unchanged and still uses `BOT_API_KEYS`. See [BOT_API.md](BOT_API.md).

Base URL: `https://swt-commission-calculator.vercel.app`

Every response sends `Cache-Control: no-store`.

## Auth

Send the key in either header. Do not put it in the query string.

```http
Authorization: Bearer YOUR_API_KEY
```

```http
x-api-key: YOUR_API_KEY
```

If both are sent, they must be the same key.

The server stores only SHA-256 hashes. Set `COMMISSION_API_KEY_HASHES` on Vercel (Production and Preview) to a comma-separated list:

```text
sarah-bot:<64-character-sha256-hex>,other-bot:<64-character-sha256-hex>
```

A bare 64-character hex digest is also allowed. Labels are optional and may contain letters, numbers, `.`, `_`, or `-`. The hash is SHA-256 of the key's UTF-8 bytes, with no trailing newline. Generate one locally and paste only the hash into Vercel:

```bash
node -e "const {createHash}=require('crypto'); console.log(createHash('sha256').update(process.argv[1]).digest('hex'))" "paste-the-key-here"
```

The plaintext key never goes in the repo or in that variable. A value that is not a SHA-256 hex digest makes the API return 503.

| Situation | Status | Body |
| --- | --- | --- |
| Variable unset, empty, or not valid hashes | 503 | `{ "error": "disabled" }` |
| Missing key, wrong key, or the two headers disagree | 401 | `{ "error": "Unauthorized" }` |
| Over the limit | 429 | `{ "error": "Too many requests." }` and `Retry-After: 60` |

401 and 503 bodies contain no job data. The key is compared by hashing it and checking every stored digest with a constant-time compare. It is not written to logs.

`GET /api/v1/health` does not require a key.

Calls are limited to 120 a minute per key, and failed keys to 30 a minute per IP. The limiter lives in the server process. Vercel can run more than one instance, and this app does not add a shared store for counters, so the cap is per instance rather than a single global total.

## Validate a sheet row

This is the call that checks one commission row from a rep's sheet. It does not save anything. Call it again with the same fields; there is no job id to keep.

`GET /api/v1/validate?quote=WT-03656&rep=Dana&commission=33.32`

`POST /api/v1/validate` with `{ "quote", "rep", "commission", "amount" }`. Query parameters are used when the body omits them. The body wins when both are set.

| Field | Required | Meaning |
| --- | --- | --- |
| `quote` | yes | `WT-03656` or `WT-03656-QT01`. Same quote. |
| `rep` | no | First name, full name, or sheet initials (`Dana`, `Dana Hojnacki`, `DH`, `AH`, `BP`, `SG`, `J`). Also a non-earner's name or initials. |
| `commission` | no | Commission on the sheet, in dollars. |
| `amount` | no | Commissionable amount on the sheet, not the full quote. |

`commission` and `amount` must be plain numbers (or numeric strings). Anything else is 400. An unknown quote is **200**, not 404.

```bash
curl -sS \
  -H "Authorization: Bearer YOUR_API_KEY" \
  "https://swt-commission-calculator.vercel.app/api/v1/validate?quote=WT-03656&rep=Dana&commission=33.32"
```

```bash
curl -sS \
  -H "Authorization: Bearer YOUR_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"quote":"WT-03656-QT01","rep":"DH","commission":33.32}' \
  https://swt-commission-calculator.vercel.app/api/v1/validate
```

In the current snapshot, WT-03656 is invoiced for Dana, the commissionable amount is $475.96, and list is $965.32. That is more than 10% under list, so the payable commission is $0. A sheet row of $33.32 comes back like this:

```json
{
  "quote": "WT-03656",
  "rep": "Dana Hojnacki",
  "status": "not_commissionable",
  "expectedCommission": 0,
  "submittedCommission": 33.32,
  "difference": 33.32,
  "booksStatus": "invoiced",
  "commissionable": false,
  "list": 965.32,
  "tier": "undersold >=10% needs manager approval",
  "flags": ["below 10% floor", "approval needed"],
  "reasons": [
    "Below the 10% floor. Commission is $0 unless a manager approved this price in writing.",
    "Submitted commission does not match the calculator."
  ],
  "dataFetchedAt": "2026-11-30T16:16:39Z",
  "nextSyncHint": "Calculator data was read at 2026-11-30T16:16:39Z. A Books change shows up on the next snapshot, about every 30 minutes."
}
```

`difference` is submitted commission minus expected commission, after both are rounded to cents. Positive means the sheet is higher. It is null when either side is missing. A later snapshot can change these numbers; trust the live response.

`status` is chosen in this order:

| Status | When |
| --- | --- |
| `pending` | The quote is not in the snapshot yet. HTTP 200. Retry after the next sync. |
| `mismatch` | A job was found and the submitted rep is not that job's salesperson. |
| `not_commissionable` | Not accepted or invoiced (including declined and sent), the salesperson is not Dana, Amy, Blake, Scott, or John, or the rule pays $0 (10% or more under list without a stored manager approval). A stored approval makes the job commissionable at rate × the commissionable amount. |
| `needs_review` | The calculator flags the row: list not verified, missing film or square footage, commissionable amount not verified, or line items not available. |
| `mismatch` | The rep matches, the row is payable, and the submitted commission or amount differs by more than $0.01. |
| `valid` | The job is commissionable, it does not need review, and every submitted number is within $0.01. If commission and amount were both omitted, that is enough. |

A difference is still returned when the status is `not_commissionable` or `needs_review`, and `reasons` says so. Do not pay a row unless the status is `valid`.

`tier` is the calculator branch: `at/over list`, `undersold <10%`, `undersold >=10% needs manager approval`, `manager approved`, `not an earner`, `not accepted`, `list not verified`, or `needs review`. `manager approved` means a stored approval applies and the job was under list, so commission is the rate times the commissionable amount.

`managerApproved` is true when that approval is in effect. `managerApprover` is the manager's name (Mike for the special-pricing list), or null when the job is not approved.

`flags` can include `paid by credit card`, `credit card fee`, `list not verified`, `needs review`, `below 10% floor`, `approval needed`, `manager approved`, `not sold`, `not an earner`, `commissionable amount not verified`, `line items not available`, `credit card flags unavailable`, and `manager approvals unavailable`. An approved job does not also carry `below 10% floor` or `approval needed`.

Two jobs can share a quote number. When they price the same way, one result is returned and `reasons` says how many jobs that was. When they do not, the status is `needs_review` and no single commission is claimed. The response has no job id.

`amount` is the commissionable amount. If the sheet sent the full Books quote (the total that includes the 4% fee), `reasons` says it matched the full quote rather than the commissionable amount.

List override, French pane counts, and edited film or square footage exist only in the browser. They are not stored. Manager approval is stored: the snapshot carries approvals from `data/source/manager-approvals.json`, and an admin approve or unapprove on the calculator overrides that from the private Blob store. This API applies the same approval the calculator shows before anyone edits the film or the amount.

## List jobs

`GET /api/v1/jobs?rep=&status=&from=&to=&q=`

All filters are optional.

| Filter | Meaning |
| --- | --- |
| `rep` | Dana, Amy, Blake, Scott, or John. Full name, first name, or initials. Unknown names are 400. |
| `status` | Books status: `accepted`, `invoiced`, `draft`, `sent`, `declined`, and so on. |
| `from`, `to` | Inclusive `YYYY-MM-DD` on the Books accepted date. Jobs with no accepted date are left out when either bound is set. |
| `q` | Customer, quote, estimate, job number, or salesperson. |

```bash
curl -sS \
  -H "Authorization: Bearer YOUR_API_KEY" \
  "https://swt-commission-calculator.vercel.app/api/v1/jobs?rep=Dana&status=invoiced&from=2026-11-01&to=2026-11-30"
```

One job looks like this. `matched` is the full filter count. `count` is how many jobs are in this response.

```json
{
  "fetchedAt": "2026-11-30T16:16:39Z",
  "dataAsOf": "2026-11-05 12:34 PM MST",
  "creditCardFlagsReadable": true,
  "matched": 1,
  "count": 1,
  "truncated": false,
  "jobs": [
    {
      "quoteNumber": "WT-03656",
      "estimateNumber": "WT-03656-QT01",
      "jobId": "WT-03656-QT01",
      "jobNumber": "WT-03656-QT01",
      "rep": "Dana Hojnacki",
      "repName": "Dana Hojnacki",
      "customer": "Gene Mannella Richmond TX",
      "status": "invoiced",
      "acceptedDate": "2026-11-30",
      "dateSold": "11/30/2026",
      "quoteAmount": 495,
      "listAmount": 965.32,
      "commissionableAmount": 475.96,
      "overUnder": -489.36,
      "tier": "undersold >=10% needs manager approval",
      "commission": 0,
      "commissionBeforeCreditCard": 0,
      "paidByCreditCard": false,
      "creditCardFee": 0,
      "commissionable": false,
      "flags": ["below 10% floor", "approval needed"]
    }
  ]
}
```

`overUnder` is the commissionable amount minus list, the same "Over / under" figure as the calculator. Positive is over list. `commission` is the payable amount after the credit-card fee. The list stops at 1000 jobs, newest accepted date first, and sets `truncated` when more matched.

`status` on each job is the Books status.

## One job

`GET /api/v1/jobs/WT-03656`

`WT-03656` and `WT-03656-QT01` match the same quote. A quote that is not in the snapshot is 404:

```json
{ "error": "No job in the commission snapshot matches that quote." }
```

A single match and several matches use the same envelope. `count` is the number of jobs. Each job has the list fields plus `rate`, `undersoldPercent`, `reason`, `location`, `lines`, `excludedLines`, and `discountLines`.

Each line has `itemName`, `description`, `film`, `catalogProduct`, `sellPerSf`, `pricingGroup`, `sf`, `quoteLineAmount`, `listAmount`, `removal`, `cBond`, `french`, and `lump`. `listAmount` is that line's catalog list (sell $/SF × square feet, plus removal and C-Bond). It does not include the job-level bulk discount.

`listDetail` is how the job list was built, or `null` when the list could not be calculated. `catalogFilm`, `removal`, `frenchPanes`, and `cBond` are cents. `bulkDiscountBase` is catalog + removal + French panes, the amount the percent multiplies. C-Bond is not in that base. `highestPricingGroup` is the highest group on the job. `bulkDiscountThreshold` is the dollar tier that rate came from. `bulkDiscountRate` is a fraction (`0.07` is 7%). `bulkDiscount` is the positive dollars taken off, rounded to cents. The job `listAmount` is the rounded full-precision net (base minus that percent, plus C-Bond). It can differ by one cent from adding the rounded `listDetail` figures. The 4% fee is not in the list. `excludedLines` and `discountLines` are the same lines the calculator shows. Zoho discount lines reduce the commissionable amount. They do not change this list discount.

## Rep summary

`GET /api/v1/reps/Dana/summary?from=2026-11-01&to=2026-11-30`

`rep` in the path accepts the same names and initials as the list. `from` and `to` are optional and use the accepted date. The totals below are the shape for a single job, not a full month.

```json
{
  "fetchedAt": "2026-11-30T16:16:39Z",
  "dataAsOf": "2026-11-05 12:34 PM MST",
  "creditCardFlagsReadable": true,
  "rep": "Dana Hojnacki",
  "repId": "dana",
  "rate": 0.07,
  "from": "2026-11-01",
  "to": "2026-11-30",
  "count": 1,
  "totals": {
    "jobs": 1,
    "quoteAmount": 495,
    "listAmount": 965.32,
    "commissionableAmount": 475.96,
    "overUnder": -489.36,
    "commission": 0,
    "commissionBeforeCreditCard": 0,
    "creditCardFee": 0,
    "paidByCreditCard": 0,
    "commissionable": 0,
    "notCommissionable": 1
  },
  "byTier": {
    "undersold >=10% needs manager approval": { "jobs": 1, "commission": 0 }
  }
}
```

`paidByCreditCard` in the totals is a count. Money totals are rounded to cents. Jobs with no accepted date are included only when `from` and `to` are omitted.

## Health

`GET /api/v1/health` needs no key.

```json
{ "ok": true, "fetchedAt": "2026-11-30T16:16:39Z" }
```

`fetchedAt` is the later of the Books read and the job-list build, the same instant as the calculator's "Zoho Books data as of" label.

## Credit-card flag

`creditCardFlagsReadable` is true when the private Blob store answered. Production has that store connected, so the flag can be read there. When it is false, the fee was not applied from the store. On validate, `flags` then includes `credit card flags unavailable`. A row over $10,000 that would have been `valid` or `mismatch` becomes `needs_review`, because a 2.9% fee might still be missing. At $10,000 or under the fee cannot apply, so the status is unchanged.

The flag is not an input. Sending `paidByCreditCard` to validate does not change the stored mark.

## What this API cannot see

- List override, French pane count, and any film, square-footage, or amount edit made in the calculator.
- A manager approval that was saved only in the private store while that store could not be read. Approvals stamped into the snapshot are still applied, and `flags` then includes `manager approvals unavailable`.
- Login codes, password hashes, `AUTH_SECRET`, and API keys. None of those are returned.

## Other errors

400 means the input is bad (`quote is required`, a date is not `YYYY-MM-DD`, `commission must be a finite number`, an unknown rep on the list or summary). 405 means the method is not allowed. 500 means the lookup failed. Validate does not use 404.
