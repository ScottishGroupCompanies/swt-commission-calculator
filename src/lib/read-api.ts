import "server-only";
import { NextResponse } from "next/server";
import { identifyApiKey, loadApiKeyHashes, presentedApiKey } from "@/lib/api-key-auth";
import {
  CREDIT_CARD_FEE_THRESHOLD,
  REPS,
  findRep,
  roundMoney,
  type JobPriceResult,
  type ListBreakdown,
  type Rep,
} from "@/lib/commission";
import { isRealDate, policyForJob, undersoldPercent, type PolicyBranch } from "@/lib/commission-lookup";
import { flagForJob } from "@/lib/credit-card-flag";
import {
  creditCardFlagsReadable,
  readCreditCardFlags,
  type CreditCardFlag,
} from "@/lib/credit-card-flags";
import { managerApprovalForJob, type StoredManagerApproval } from "@/lib/manager-approval";
import {
  managerApprovalsReadable,
  readManagerApprovals,
  type ManagerApprovalRecord,
} from "@/lib/manager-approvals";
import { getCommissionDataSource } from "@/lib/data";
import { booksFreshnessIso } from "@/lib/freshness";
import { normalizeQuoteNumber, quoteMatches } from "@/lib/quotes";
import { allowRequest, rateLimits } from "@/lib/rate-limit";
import { priceSnapshotJob } from "@/lib/snapshot-price";
import type { CommissionSnapshot, DiscountLine, ExcludedLine, SnapshotJob } from "@/lib/types";
import { clientIp, recordUsage, safeQueryString, userAgent } from "@/lib/usage-log";

export const JOB_LIST_LIMIT = 1000;

const FLAG_CARD = "paid by credit card";
const FLAG_FEE = "credit card fee";
const FLAG_LIST = "list not verified";
const FLAG_REVIEW = "needs review";
const FLAG_FLOOR = "below 10% floor";
const FLAG_APPROVAL = "approval needed";
const FLAG_APPROVED = "manager approved";
const FLAG_APPROVALS_DOWN = "manager approvals unavailable";
const FLAG_UNSOLD = "not sold";
const FLAG_EARNER = "not an earner";
const FLAG_UNVERIFIED = "commissionable amount not verified";
const FLAG_NO_LINES = "line items not available";
const FLAG_FLAGS_DOWN = "credit card flags unavailable";

export type JobLine = {
  itemName: string;
  description: string;
  film: string | null;
  catalogProduct: string | null;
  sellPerSf: number | null;
  pricingGroup: number | null;
  sf: number | null;
  quoteLineAmount: number | null;
  listAmount: number | null;
  removal: boolean;
  cBond: boolean;
  french: boolean;
  lump: boolean;
};

export type JobListItem = {
  quoteNumber: string;
  estimateNumber: string | null;
  jobId: string;
  jobNumber: string;
  rep: string | null;
  repName: string | null;
  customer: string;
  /** Zoho Books estimate status. */
  status: string | null;
  acceptedDate: string | null;
  dateSold: string;
  /** Full Books quote, including the 4% fee when that line is present. */
  quoteAmount: number | null;
  listAmount: number | null;
  commissionableAmount: number | null;
  /** Commissionable amount minus list. Positive is over list. Same figure as the calculator. */
  overUnder: number | null;
  tier: PolicyBranch;
  commission: number | null;
  commissionBeforeCreditCard: number | null;
  paidByCreditCard: boolean;
  creditCardFee: number;
  /** True when a stored manager approval applies to this job. */
  managerApproved: boolean;
  /** Manager who approved the price. Null when the job is not approved. */
  managerApprover: string | null;
  commissionable: boolean;
  flags: string[];
};

export type JobDetail = JobListItem & {
  rate: number | null;
  undersoldPercent: number | null;
  reason: string | null;
  location: string;
  lines: JobLine[];
  /**
   * How list price was built. Null when the list could not be calculated.
   * `bulkDiscount` is the positive amount taken off the film total.
   * Line `listAmount` is still that line's catalog amount and does not
   * include this job-level discount.
   */
  listDetail: ListBreakdown | null;
  excludedLines: ExcludedLine[];
  discountLines: DiscountLine[];
};

export type ValidateStatus = "valid" | "mismatch" | "needs_review" | "not_commissionable" | "pending";

export type ValidateResponse = {
  quote: string;
  rep: string | null;
  status: ValidateStatus;
  expectedCommission: number | null;
  submittedCommission: number | null;
  difference: number | null;
  booksStatus: string | null;
  commissionable: boolean;
  list: number | null;
  tier: string | null;
  flags: string[];
  /** True when a stored manager approval applies. */
  managerApproved: boolean;
  /** Manager who approved the price. Null when the job is not approved. */
  managerApprover: string | null;
  reasons: string[];
  dataFetchedAt: string;
  nextSyncHint: string;
};

type ValidateInput = {
  quote: string;
  rep: string | null;
  commission: number | null;
  amount: number | null;
};

type Priced = {
  job: SnapshotJob;
  price: JobPriceResult;
  branch: { policy: PolicyBranch; commissionable: boolean; reason: string | null };
  flags: string[];
};

type Loaded = {
  snapshot: CommissionSnapshot;
  flags: Record<string, CreditCardFlag>;
  approvals: Record<string, ManagerApprovalRecord>;
  readable: boolean;
  approvalsReadable: boolean;
  fetchedAt: string;
};

export function json(body: unknown, status: number, extraHeaders?: Record<string, string>) {
  return NextResponse.json(body, {
    status,
    headers: {
      "cache-control": "no-store",
      "x-robots-tag": "noindex",
      ...extraHeaders,
    },
  });
}

export function methodNotAllowed(allow = "GET") {
  return json({ error: "Method not allowed." }, 405, { allow });
}

/** WT-03656 and WT-03656-QT01 are the same quote. Substring search is not used here. */
function quoteIdentityMatches(job: SnapshotJob, quote: string): boolean {
  const raw = quote.trim().toUpperCase();
  if ((job.estimateNumber || "").toUpperCase() === raw || (job.zoho || "").toUpperCase() === raw) return true;
  const needle = normalizeQuoteNumber(quote);
  if (!needle) return false;
  return normalizeQuoteNumber(job.estimateNumber) === needle || normalizeQuoteNumber(job.zoho) === needle;
}

function repWords(name: string): string[] {
  return name.trim().split(/\s+/).filter(Boolean);
}

export function repInitials(name: string): string {
  return repWords(name)
    .map((part) => part.charAt(0).toUpperCase())
    .join("");
}

function firstLastInitials(name: string): string {
  const parts = repWords(name);
  if (parts.length === 0) return "";
  if (parts.length === 1) return parts[0].charAt(0).toUpperCase();
  return (parts[0].charAt(0) + parts[parts.length - 1].charAt(0)).toUpperCase();
}

function repAliases(rep: Rep): string[] {
  const aliases = [repInitials(rep.name), firstLastInitials(rep.name)];
  if (repWords(rep.name).length === 1) aliases.push(rep.shortName.charAt(0).toUpperCase());
  return aliases;
}

function normalizeRepToken(value: string): string {
  return value.trim().toUpperCase().replace(/[^A-Z]/g, "");
}

/** Dana, Dana Hojnacki, or sheet initials such as DH. */
export function findCommissionRep(value: string | null | undefined): Rep | null {
  const direct = findRep(value);
  if (direct) return direct;
  const token = normalizeRepToken(value || "");
  if (!token) return null;
  const matches = REPS.filter((rep) => repAliases(rep).includes(token));
  return matches.length === 1 ? matches[0] : null;
}

/** True when the submitted sheet rep is the job's salesperson. Initials count. */
export function repsEquivalent(submitted: string, salesperson: string | null | undefined): boolean {
  const name = (salesperson || "").trim();
  const raw = submitted.trim();
  if (!name || !raw) return false;
  const known = findCommissionRep(raw);
  const jobRep = findRep(name);
  if (known && jobRep) return known.id === jobRep.id;
  if (known && !jobRep) return false;
  if (!known && jobRep) return repAliases(jobRep).includes(normalizeRepToken(raw));
  if (raw.toLowerCase() === name.toLowerCase()) return true;
  const first = name.split(/\s+/)[0];
  if (raw.toLowerCase() === first.toLowerCase()) return true;
  const token = normalizeRepToken(raw);
  if (!token) return false;
  return token === repInitials(name) || token === firstLastInitials(name);
}

function businessFlags(job: SnapshotJob, price: JobPriceResult): string[] {
  const flags: string[] = [];
  if (price.paidByCreditCard) flags.push(FLAG_CARD);
  if (price.creditCardFee > 0) flags.push(FLAG_FEE);
  if (price.notSold) flags.push(FLAG_UNSOLD);
  else if (!price.listVerified) flags.push(FLAG_LIST);
  if (price.needsReview) flags.push(FLAG_REVIEW);
  if (price.managerApproved) flags.push(FLAG_APPROVED);
  if (price.belowFloor && !price.managerApproved) {
    flags.push(FLAG_FLOOR);
    flags.push(FLAG_APPROVAL);
  }
  if (!price.notSold && !findRep(job.salesperson)) flags.push(FLAG_EARNER);
  if (job.commissionableAmountVerified === false) flags.push(FLAG_UNVERIFIED);
  if (job.lineItemsAvailable === false) flags.push(FLAG_NO_LINES);
  return flags;
}

function priceOne(
  job: SnapshotJob,
  flags: Record<string, CreditCardFlag>,
  approvals: Record<string, StoredManagerApproval>,
): Priced {
  const paidByCreditCard = flagForJob(job, flags)?.paidByCreditCard === true;
  const approval = managerApprovalForJob(job, approvals);
  const price = priceSnapshotJob(job, {
    paidByCreditCard,
    managerApproved: approval.approved,
    managerApprover: approval.approver,
  });
  return {
    job,
    price,
    branch: policyForJob(job, price),
    flags: businessFlags(job, price),
  };
}

function lineList(amount: number | null): number | null {
  if (amount == null || !Number.isFinite(amount)) return null;
  return roundMoney(amount);
}

function listItem(priced: Priced): JobListItem {
  const { job, price, branch, flags } = priced;
  const earner = findRep(job.salesperson);
  return {
    quoteNumber: job.zoho,
    estimateNumber: job.estimateNumber,
    jobId: job.id,
    jobNumber: job.jobNumber,
    rep: job.salesperson,
    repName: earner?.name ?? null,
    customer: job.client,
    status: job.quoteStatus,
    acceptedDate: job.acceptedDate,
    dateSold: job.dateSold,
    quoteAmount: job.quoteAmount ?? null,
    listAmount: price.listPrice,
    commissionableAmount: price.charged,
    overUnder: price.difference,
    tier: branch.policy,
    commission: price.commission,
    commissionBeforeCreditCard: price.commissionBeforeCreditCard,
    paidByCreditCard: price.paidByCreditCard,
    creditCardFee: price.creditCardFee,
    managerApproved: price.managerApproved,
    managerApprover: price.managerApprover,
    commissionable: branch.commissionable,
    flags,
  };
}

function detailItem(priced: Priced): JobDetail {
  const { job, price, branch } = priced;
  const earner = findRep(job.salesperson);
  return {
    ...listItem(priced),
    rate: earner?.rate ?? null,
    undersoldPercent: undersoldPercent(price.listPrice, price.charged),
    reason: branch.reason,
    location: job.location,
    lines: job.films.map((film, index) => ({
      itemName: film.itemName,
      description: film.description,
      film: film.film,
      catalogProduct: film.catalogProduct,
      sellPerSf: film.sellPerSf,
      pricingGroup: film.pricingGroup,
      sf: film.sf,
      quoteLineAmount: film.lineAmount,
      listAmount: lineList(price.lineAmounts[index] ?? null),
      removal: film.removal,
      cBond: film.cBond,
      french: film.french,
      lump: film.lump,
    })),
    listDetail: price.listBreakdown,
    excludedLines: job.excludedLines ?? [],
    discountLines: job.discountLines ?? [],
  };
}

async function loadData(): Promise<Loaded> {
  const [snapshot, flags, approvals] = await Promise.all([
    getCommissionDataSource().loadSnapshot(),
    readCreditCardFlags(),
    readManagerApprovals(),
  ]);
  return {
    snapshot,
    flags,
    approvals,
    readable: creditCardFlagsReadable(),
    approvalsReadable: managerApprovalsReadable(),
    fetchedAt: booksFreshnessIso(snapshot),
  };
}

function syncHint(fetchedAt: string, pending: boolean): string {
  if (pending) {
    return `This quote is not in the calculator data yet. The snapshot was read at ${fetchedAt} and refreshes about every 30 minutes. Call again after the next sync.`;
  }
  return `Calculator data was read at ${fetchedAt}. A Books change shows up on the next snapshot, about every 30 minutes.`;
}

function envelope(loaded: Loaded, extra: Record<string, unknown>) {
  return {
    fetchedAt: loaded.fetchedAt,
    dataAsOf: loaded.snapshot.asOf,
    creditCardFlagsReadable: loaded.readable,
    managerApprovalsReadable: loaded.approvalsReadable,
    ...extra,
  };
}

function compareJobs(a: SnapshotJob, b: SnapshotJob): number {
  const byDate = (b.acceptedDate || "").localeCompare(a.acceptedDate || "");
  if (byDate !== 0) return byDate;
  const byQuote = (a.zoho || "").localeCompare(b.zoho || "");
  if (byQuote !== 0) return byQuote;
  return a.id.localeCompare(b.id);
}

function firstParam(params: URLSearchParams, name: string): string {
  return (params.get(name) || "").trim();
}

export async function listJobs(params: URLSearchParams) {
  const rep = firstParam(params, "rep");
  const status = firstParam(params, "status");
  const from = firstParam(params, "from");
  const to = firstParam(params, "to");
  const q = firstParam(params, "q");
  if (rep.length > 80 || q.length > 80) return json({ error: "A filter is longer than 80 characters." }, 400);
  if (status.length > 40) return json({ error: "status is longer than 40 characters." }, 400);
  if (from && !isRealDate(from)) return json({ error: "from must be a calendar date in YYYY-MM-DD form." }, 400);
  if (to && !isRealDate(to)) return json({ error: "to must be a calendar date in YYYY-MM-DD form." }, 400);
  if (from && to && from > to) return json({ error: "from is after to." }, 400);
  const repFilter = rep ? findCommissionRep(rep) : null;
  if (rep && !repFilter) {
    return json({ error: "Unknown rep. Commission reps are Dana, Amy, Blake, Scott, and John." }, 400);
  }

  const loaded = await loadData();
  const matched = loaded.snapshot.jobs
    .filter((job) => {
      if (repFilter && findRep(job.salesperson)?.id !== repFilter.id) return false;
      if (status && (job.quoteStatus || "").toLowerCase() !== status.toLowerCase()) return false;
      if (from && (!job.acceptedDate || job.acceptedDate < from)) return false;
      if (to && (!job.acceptedDate || job.acceptedDate > to)) return false;
      if (q) {
        const needle = q.toLowerCase();
        const hit =
          quoteMatches(job, q) ||
          job.client.toLowerCase().includes(needle) ||
          (job.jobNumber || "").toLowerCase().includes(needle) ||
          (job.estimateNumber || "").toLowerCase().includes(needle) ||
          (job.salesperson || "").toLowerCase().includes(needle);
        if (!hit) return false;
      }
      return true;
    })
    .sort(compareJobs);
  const page = matched.slice(0, JOB_LIST_LIMIT);
  return json(
    envelope(loaded, {
      matched: matched.length,
      count: page.length,
      truncated: matched.length > page.length,
      jobs: page.map((job) => listItem(priceOne(job, loaded.flags, loaded.approvals))),
    }),
    200,
  );
}

export async function jobDetail(quoteNumber: string) {
  let quote = quoteNumber.trim();
  try {
    quote = decodeURIComponent(quote).trim();
  } catch {
    quote = quoteNumber.trim();
  }
  if (!quote) return json({ error: "quote is required." }, 400);
  if (quote.length > 80) return json({ error: "quote is longer than 80 characters." }, 400);
  const loaded = await loadData();
  const matches = loaded.snapshot.jobs
    .filter((job) => quoteIdentityMatches(job, quote))
    .sort(compareJobs);
  if (matches.length === 0) {
    return json({ error: "No job in the commission snapshot matches that quote." }, 404);
  }
  return json(
    envelope(loaded, {
      count: matches.length,
      jobs: matches.map((job) => detailItem(priceOne(job, loaded.flags, loaded.approvals))),
    }),
    200,
  );
}

export async function repSummary(repValue: string, params: URLSearchParams) {
  let repText = repValue.trim();
  try {
    repText = decodeURIComponent(repText).trim();
  } catch {
    repText = repValue.trim();
  }
  const from = firstParam(params, "from");
  const to = firstParam(params, "to");
  if (!repText) return json({ error: "rep is required." }, 400);
  if (repText.length > 80) return json({ error: "rep is longer than 80 characters." }, 400);
  if (from && !isRealDate(from)) return json({ error: "from must be a calendar date in YYYY-MM-DD form." }, 400);
  if (to && !isRealDate(to)) return json({ error: "to must be a calendar date in YYYY-MM-DD form." }, 400);
  if (from && to && from > to) return json({ error: "from is after to." }, 400);
  const rep = findCommissionRep(repText);
  if (!rep) {
    return json({ error: "Unknown rep. Commission reps are Dana, Amy, Blake, Scott, and John." }, 400);
  }

  const loaded = await loadData();
  const jobs = loaded.snapshot.jobs
    .filter((job) => findRep(job.salesperson)?.id === rep.id)
    .filter((job) => {
      if (from && (!job.acceptedDate || job.acceptedDate < from)) return false;
      if (to && (!job.acceptedDate || job.acceptedDate > to)) return false;
      return true;
    })
    .map((job) => priceOne(job, loaded.flags, loaded.approvals));

  const totals = {
    jobs: jobs.length,
    quoteAmount: 0,
    listAmount: 0,
    commissionableAmount: 0,
    overUnder: 0,
    commission: 0,
    commissionBeforeCreditCard: 0,
    creditCardFee: 0,
    paidByCreditCard: 0,
    commissionable: 0,
    notCommissionable: 0,
  };
  const byTier: Record<string, { jobs: number; commission: number }> = {};
  for (const priced of jobs) {
    const { price, branch } = priced;
    if (priced.job.quoteAmount != null) totals.quoteAmount += priced.job.quoteAmount;
    if (price.listPrice != null) totals.listAmount += price.listPrice;
    if (price.charged != null) totals.commissionableAmount += price.charged;
    if (price.difference != null) totals.overUnder += price.difference;
    if (price.commission != null) totals.commission += price.commission;
    if (price.commissionBeforeCreditCard != null) {
      totals.commissionBeforeCreditCard += price.commissionBeforeCreditCard;
    }
    totals.creditCardFee += price.creditCardFee;
    if (price.paidByCreditCard) totals.paidByCreditCard += 1;
    if (branch.commissionable) totals.commissionable += 1;
    else totals.notCommissionable += 1;
    const bucket = byTier[branch.policy] ?? { jobs: 0, commission: 0 };
    bucket.jobs += 1;
    bucket.commission += price.commission ?? 0;
    byTier[branch.policy] = bucket;
  }
  for (const key of [
    "quoteAmount",
    "listAmount",
    "commissionableAmount",
    "overUnder",
    "commission",
    "commissionBeforeCreditCard",
    "creditCardFee",
  ] as const) {
    totals[key] = roundMoney(totals[key]);
  }
  for (const bucket of Object.values(byTier)) bucket.commission = roundMoney(bucket.commission);

  return json(
    envelope(loaded, {
      rep: rep.name,
      repId: rep.id,
      rate: rep.rate,
      from: from || null,
      to: to || null,
      count: jobs.length,
      totals,
      byTier,
    }),
    200,
  );
}

function readOptionalNumber(
  value: unknown,
  name: string,
): { ok: true; value: number | null } | { ok: false; error: string } {
  if (value == null || value === "") return { ok: true, value: null };
  const text = typeof value === "number" ? String(value) : typeof value === "string" ? value.trim() : null;
  if (text == null || text === "") {
    if (typeof value === "string") return { ok: true, value: null };
    return { ok: false, error: `${name} must be a finite number.` };
  }
  if (typeof value === "string" && !/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(text)) {
    return { ok: false, error: `${name} must be a finite number.` };
  }
  const parsed = typeof value === "number" ? value : Number(text);
  if (!Number.isFinite(parsed) || Math.abs(parsed) > 1_000_000_000) {
    return { ok: false, error: `${name} must be a finite number.` };
  }
  return { ok: true, value: parsed };
}

function parseValidateFields(
  fields: Record<string, unknown>,
): { ok: true; input: ValidateInput } | { ok: false; error: string } {
  const quoteRaw = fields.quote;
  if (quoteRaw == null || (typeof quoteRaw === "string" && !quoteRaw.trim())) {
    return { ok: false, error: "quote is required." };
  }
  if (typeof quoteRaw !== "string") return { ok: false, error: "quote must be a string." };
  const quote = quoteRaw.trim();
  if (quote.length > 80) return { ok: false, error: "quote is longer than 80 characters." };

  let rep: string | null = null;
  if (fields.rep != null && fields.rep !== "") {
    if (typeof fields.rep !== "string") return { ok: false, error: "rep must be a string." };
    rep = fields.rep.trim() || null;
    if (rep && rep.length > 80) return { ok: false, error: "rep is longer than 80 characters." };
  }
  const commission = readOptionalNumber(fields.commission, "commission");
  if (!commission.ok) return commission;
  const amount = readOptionalNumber(fields.amount, "amount");
  if (!amount.ok) return amount;
  return { ok: true, input: { quote, rep, commission: commission.value, amount: amount.value } };
}

function moneyDelta(submitted: number | null, expected: number | null): number | null {
  if (submitted == null || expected == null) return null;
  const delta = roundMoney(roundMoney(submitted) - roundMoney(expected));
  return Object.is(delta, -0) ? 0 : delta;
}

function closeMoney(left: number, right: number): boolean {
  return Math.abs(roundMoney(left) - roundMoney(right)) <= 0.01 + 1e-9;
}

function overCardThreshold(amount: number | null): boolean {
  if (amount == null || !Number.isFinite(amount)) return false;
  return Math.round(roundMoney(amount) * 100) > Math.round(CREDIT_CARD_FEE_THRESHOLD * 100);
}

function dataNeedsReview(job: SnapshotJob, price: JobPriceResult): boolean {
  if (price.notSold) return false;
  if (price.needsReview) return true;
  if (!price.listVerified) return true;
  if (job.commissionableAmountVerified === false) return true;
  if (job.lineItemsAvailable === false) return true;
  return false;
}

function numbersDiffer(priced: Priced, input: ValidateInput): boolean {
  const expected = priced.price.commission;
  const charged = priced.price.charged;
  if (input.commission != null && (expected == null || !closeMoney(input.commission, expected))) return true;
  if (input.amount != null && (charged == null || !closeMoney(input.amount, charged))) return true;
  return false;
}

function explain(priced: Priced, input: ValidateInput, repMismatch: boolean): string[] {
  const { job, price } = priced;
  const reasons: string[] = [];
  if (repMismatch && input.rep) {
    reasons.push(
      `Submitted rep "${input.rep}" does not match the Books salesperson "${job.salesperson || "unknown"}".`,
    );
  }
  if (price.notSold) {
    reasons.push("Not sold in Zoho Books — no commission.");
  } else if (!findRep(job.salesperson)) {
    reasons.push("This salesperson is not on the commission list (Dana, Amy, Blake, Scott, John).");
  }
  if (job.lineItemsAvailable === false) {
    reasons.push("Line items not available. Commission uses the quote total with the 4% fee removed.");
  }
  if (job.commissionableAmountVerified === false) {
    reasons.push("Commissionable amount not verified. An unclassified line was left out.");
  }
  if (!price.notSold && !price.listVerified) {
    reasons.push(
      "List not verified. Commission is the rep rate times the commissionable amount, and this row needs review.",
    );
  }
  if (price.needsReview) {
    const text = price.reasons.filter(Boolean).join(" ");
    if (text) reasons.push(text);
  }
  if (price.managerApproved && price.status === "manager_approved") {
    const who = price.managerApprover ? ` by ${price.managerApprover}` : "";
    reasons.push(
      `Manager approved${who}. Commission is the rate times the commissionable amount.`,
    );
  }
  if (price.belowFloor && !price.managerApproved) {
    reasons.push(
      "Below the 10% floor. Commission is $0 unless a manager approved this price in writing.",
    );
  }
  if (price.paidByCreditCard && price.creditCardFee > 0) {
    reasons.push(
      `Paid by credit card. A 2.9% fee of ${price.creditCardFee} was deducted after the tier was chosen.`,
    );
  } else if (price.paidByCreditCard) {
    reasons.push(
      "Marked paid by credit card. The 2.9% fee applies only when the commissionable amount is over $10,000, so commission is unchanged.",
    );
  }
  if (input.amount != null) {
    if (price.charged == null) {
      reasons.push("Submitted amount cannot be compared because the commissionable amount is missing.");
    } else if (!closeMoney(input.amount, price.charged)) {
      if (job.quoteAmount != null && closeMoney(input.amount, job.quoteAmount)) {
        reasons.push("Submitted amount matches the full quote, not the commissionable amount.");
      } else {
        reasons.push("Submitted amount does not match the commissionable amount.");
      }
    }
  }
  if (input.commission != null) {
    if (price.commission == null) {
      reasons.push(
        "Submitted commission cannot be compared because the calculator does not have a commission for this job.",
      );
    } else if (!closeMoney(input.commission, price.commission)) {
      reasons.push("Submitted commission does not match the calculator.");
    }
  }
  return reasons;
}

function baseStatus(priced: Priced, input: ValidateInput, repMismatch: boolean): ValidateStatus {
  if (repMismatch) return "mismatch";
  if (priced.price.notSold || !findRep(priced.job.salesperson)) return "not_commissionable";
  if (dataNeedsReview(priced.job, priced.price)) return "needs_review";
  if (!priced.branch.commissionable || (priced.price.belowFloor && !priced.price.managerApproved)) {
    return "not_commissionable";
  }
  if (numbersDiffer(priced, input)) return "mismatch";
  return "valid";
}

function fromPriced(
  priced: Priced,
  input: ValidateInput,
  fetchedAt: string,
  repMismatch: boolean,
): ValidateResponse {
  return {
    quote: priced.job.zoho || input.quote,
    rep: priced.job.salesperson,
    status: baseStatus(priced, input, repMismatch),
    expectedCommission: priced.price.commission,
    submittedCommission: input.commission,
    difference: moneyDelta(input.commission, priced.price.commission),
    booksStatus: priced.job.quoteStatus,
    commissionable: priced.branch.commissionable,
    list: priced.price.listPrice,
    tier: priced.branch.policy,
    flags: priced.flags,
    managerApproved: priced.price.managerApproved,
    managerApprover: priced.price.managerApprover,
    reasons: explain(priced, input, repMismatch),
    dataFetchedAt: fetchedAt,
    nextSyncHint: syncHint(fetchedAt, false),
  };
}

function signature(body: ValidateResponse): string {
  return JSON.stringify([
    body.status,
    body.expectedCommission,
    body.difference,
    body.booksStatus,
    body.commissionable,
    body.list,
    body.tier,
    body.rep,
  ]);
}

function union(lists: string[][]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const list of lists) {
    for (const item of list) {
      if (seen.has(item)) continue;
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

function shared<T>(values: T[]): { same: true; value: T } | { same: false } {
  if (values.length === 0) return { same: false };
  const first = values[0];
  return values.every((value) => value === first) ? { same: true, value: first } : { same: false };
}

function preferUnique(
  pool: Priced[],
  submitted: number | null,
  read: (priced: Priced) => number | null,
): Priced[] {
  if (submitted == null || pool.length < 2) return pool;
  const hits = pool.filter((priced) => {
    const value = read(priced);
    return value != null && closeMoney(submitted, value);
  });
  return hits.length > 0 ? hits : pool;
}

function pendingResponse(input: ValidateInput, fetchedAt: string): ValidateResponse {
  return {
    quote: input.quote,
    rep: input.rep,
    status: "pending",
    expectedCommission: null,
    submittedCommission: input.commission,
    difference: null,
    booksStatus: null,
    commissionable: false,
    list: null,
    tier: null,
    flags: [],
    managerApproved: false,
    managerApprover: null,
    reasons: ["This quote is not in the calculator data yet."],
    dataFetchedAt: fetchedAt,
    nextSyncHint: syncHint(fetchedAt, true),
  };
}

function repMismatchResponse(pool: Priced[], input: ValidateInput, fetchedAt: string): ValidateResponse {
  if (pool.length === 1) return fromPriced(pool[0], input, fetchedAt, true);
  const names = [...new Set(pool.map((priced) => priced.job.salesperson || "unknown"))];
  const expected = shared(pool.map((priced) => priced.price.commission));
  const list = shared(pool.map((priced) => priced.price.listPrice));
  const tier = shared(pool.map((priced) => priced.branch.policy));
  const books = shared(pool.map((priced) => priced.job.quoteStatus));
  const rep = shared(pool.map((priced) => priced.job.salesperson));
  const expectedCommission = expected.same ? expected.value : null;
  const approval = sharedApproval(pool);
  return {
    quote: pool[0].job.zoho || input.quote,
    rep: rep.same ? rep.value : null,
    status: "mismatch",
    expectedCommission,
    submittedCommission: input.commission,
    difference: moneyDelta(input.commission, expectedCommission),
    booksStatus: books.same ? books.value : null,
    commissionable: pool.every((priced) => priced.branch.commissionable),
    list: list.same ? list.value : null,
    tier: tier.same ? tier.value : null,
    flags: union(pool.map((priced) => priced.flags)),
    managerApproved: approval.managerApproved,
    managerApprover: approval.managerApprover,
    reasons: [
      `Submitted rep "${input.rep}" does not match the Books salesperson${names.length > 1 ? "s" : ""} ${names
        .map((name) => `"${name}"`)
        .join(", ")}.`,
      `This quote is on ${pool.length} jobs.`,
    ],
    dataFetchedAt: fetchedAt,
    nextSyncHint: syncHint(fetchedAt, false),
  };
}

function sharedApproval(pool: Priced[]): { managerApproved: boolean; managerApprover: string | null } {
  if (!pool.every((priced) => priced.price.managerApproved)) {
    return { managerApproved: false, managerApprover: null };
  }
  const approver = shared(pool.map((priced) => priced.price.managerApprover));
  return {
    managerApproved: true,
    managerApprover: approver.same ? approver.value : null,
  };
}

function ambiguousResponse(pool: Priced[], input: ValidateInput, fetchedAt: string): ValidateResponse {
  const names = [...new Set(pool.map((priced) => priced.job.salesperson || "unknown"))];
  const approval = sharedApproval(pool);
  return {
    quote: pool[0].job.zoho || input.quote,
    rep: names.length === 1 ? names[0] : null,
    status: "needs_review",
    expectedCommission: null,
    submittedCommission: input.commission,
    difference: null,
    booksStatus: null,
    commissionable: false,
    list: null,
    tier: null,
    flags: union(pool.map((priced) => priced.flags)),
    managerApproved: approval.managerApproved,
    managerApprover: approval.managerApprover,
    reasons: [
      `This quote is on ${pool.length} jobs and those jobs do not share a commission result.`,
      `Books salesperson${names.length > 1 ? "s" : ""}: ${names.join(", ")}.`,
    ],
    dataFetchedAt: fetchedAt,
    nextSyncHint: syncHint(fetchedAt, false),
  };
}

function applyFlagAvailability(body: ValidateResponse, readable: boolean, charged: Array<number | null>): ValidateResponse {
  if (readable) return body;
  const flags = body.flags.includes(FLAG_FLAGS_DOWN) ? body.flags : [...body.flags, FLAG_FLAGS_DOWN];
  if (body.status === "pending") return { ...body, flags };
  const could = charged.some(overCardThreshold);
  const reasons = [...body.reasons];
  let status = body.status;
  if (could && (status === "valid" || status === "mismatch")) {
    status = "needs_review";
    reasons.push(
      "Paid-by-credit-card marks could not be read, and a commissionable amount is over $10,000, so the 2.9% fee might still apply.",
    );
  } else if (could) {
    reasons.push(
      "Paid-by-credit-card marks could not be read. A 2.9% fee might apply on a commissionable amount over $10,000.",
    );
  } else {
    reasons.push(
      "Paid-by-credit-card marks could not be read. The 2.9% fee does not change commission at $10,000 or under.",
    );
  }
  return { ...body, status, flags, reasons };
}

function applyApprovalAvailability(body: ValidateResponse, readable: boolean): ValidateResponse {
  if (readable) return body;
  const flags = body.flags.includes(FLAG_APPROVALS_DOWN) ? body.flags : [...body.flags, FLAG_APPROVALS_DOWN];
  if (body.status === "pending") return { ...body, flags };
  return {
    ...body,
    flags,
    reasons: [
      ...body.reasons,
      "Manager-approval records could not be read from the private store. Approvals saved in the snapshot were still applied.",
    ],
  };
}

function finishValidate(
  body: ValidateResponse,
  loaded: Loaded,
  charged: Array<number | null>,
): ValidateResponse {
  return applyApprovalAvailability(applyFlagAvailability(body, loaded.readable, charged), loaded.approvalsReadable);
}

function validatePool(pool: Priced[], input: ValidateInput, loaded: Loaded): ValidateResponse {
  if (pool.length === 0) return finishValidate(pendingResponse(input, loaded.fetchedAt), loaded, []);
  let candidates = pool;
  if (input.rep) {
    const matched = candidates.filter((priced) => repsEquivalent(input.rep!, priced.job.salesperson));
    if (matched.length === 0) {
      return finishValidate(
        repMismatchResponse(candidates, input, loaded.fetchedAt),
        loaded,
        candidates.map((priced) => priced.price.charged),
      );
    }
    candidates = matched;
  }
  candidates = preferUnique(candidates, input.amount, (priced) => priced.price.charged);
  candidates = preferUnique(candidates, input.commission, (priced) => priced.price.commission);
  const results = candidates.map((priced) => fromPriced(priced, input, loaded.fetchedAt, false));
  let body: ValidateResponse;
  if (results.length === 1) {
    body = results[0];
  } else if (results.every((result) => signature(result) === signature(results[0]))) {
    body = {
      ...results[0],
      flags: union(results.map((result) => result.flags)),
      reasons: union([
        ...results.map((result) => result.reasons),
        [`This quote is on ${results.length} jobs with the same commission result.`],
      ]),
    };
  } else {
    body = ambiguousResponse(candidates, input, loaded.fetchedAt);
  }
  return finishValidate(
    body,
    loaded,
    candidates.map((priced) => priced.price.charged),
  );
}

export async function validateCommission(input: ValidateInput) {
  const loaded = await loadData();
  const pool = loaded.snapshot.jobs
    .filter((job) => quoteIdentityMatches(job, input.quote))
    .sort(compareJobs)
    .map((job) => priceOne(job, loaded.flags, loaded.approvals));
  return json(validatePool(pool, input, loaded), 200);
}

export async function validateFromRequest(request: Request, rawBody: string | null) {
  const url = new URL(request.url);
  let fields: Record<string, unknown> = Object.fromEntries(url.searchParams.entries());
  if (rawBody != null && rawBody.trim()) {
    if (rawBody.length > 20_000) return json({ error: "Request body is too large." }, 400);
    try {
      const parsed = JSON.parse(rawBody) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return json({ error: "Request body must be a JSON object." }, 400);
      }
      fields = { ...fields, ...parsed };
    } catch {
      return json({ error: "Request body must be JSON." }, 400);
    }
  }
  const parsed = parseValidateFields(fields);
  if (!parsed.ok) return json({ error: parsed.error }, 400);
  return validateCommission(parsed.input);
}

export async function health() {
  try {
    const snapshot = await getCommissionDataSource().loadSnapshot();
    return json({ ok: true, fetchedAt: booksFreshnessIso(snapshot) }, 200);
  } catch {
    return json({ ok: false, fetchedAt: null }, 503);
  }
}

type Gate =
  | { ok: true; label: string }
  | { ok: false; response: Response; keyName: string };

function authorize(request: Request): Gate {
  const loaded = loadApiKeyHashes();
  if (loaded.error) {
    console.error(JSON.stringify({ source: "swt-commission-usage", error: "COMMISSION_API_KEY_HASHES is invalid" }));
  }
  if (!loaded.configured || loaded.error) {
    return { ok: false, response: json({ error: "disabled" }, 503), keyName: "disabled" };
  }
  const presented = presentedApiKey(request.headers);
  const label = identifyApiKey(presented, loaded.keys);
  if (!label) {
    const ip = clientIp(request) || "unknown";
    const allowed = allowRequest(`read-api:invalid:${ip}`, rateLimits.invalidPerMinute);
    return {
      ok: false,
      keyName: "invalid",
      response: json(
        { error: allowed ? "Unauthorized" : "Too many requests." },
        allowed ? 401 : 429,
        allowed ? undefined : { "retry-after": "60" },
      ),
    };
  }
  if (!allowRequest(`read-api:key:${label}`, rateLimits.readPerMinute)) {
    return {
      ok: false,
      keyName: label,
      response: json({ error: "Too many requests." }, 429, { "retry-after": "60" }),
    };
  }
  return { ok: true, label };
}

/** Auth, per-instance rate limit, and a usage line that never stores the key. */
export async function handleRead(request: Request, run: () => Promise<Response> | Response): Promise<Response> {
  const url = new URL(request.url);
  const presented = presentedApiKey(request.headers);
  const gate = authorize(request);
  let status = 500;
  try {
    if (!gate.ok) {
      status = gate.response.status;
      return gate.response;
    }
    const response = await run();
    status = response.status;
    return response;
  } catch {
    status = 500;
    return json({ error: "Commission lookup failed." }, 500);
  } finally {
    try {
      await recordUsage({
        kind: "api",
        keyName: gate.ok ? gate.label : gate.keyName,
        method: request.method,
        path: url.pathname,
        query: safeQueryString(url.search, presented ? [presented] : []),
        status,
        userAgent: userAgent(request),
        ip: clientIp(request),
        secrets: presented ? [presented] : [],
      });
    } catch {
      console.error(JSON.stringify({ source: "swt-commission-usage", error: "log-failed" }));
    }
  }
}
