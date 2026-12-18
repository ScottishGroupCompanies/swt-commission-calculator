import { findRep, roundMoney, type JobPriceResult } from "@/lib/commission";
import { booksFreshnessIso } from "@/lib/freshness";
import { normalizeQuoteNumber } from "@/lib/quotes";
import { priceSnapshotJob } from "@/lib/snapshot-price";
import type { CommissionSnapshot, DiscountLine, ExcludedLine, SnapshotJob } from "@/lib/types";

/** Policy branch names the bot API returns. */
export type PolicyBranch =
  | "at/over list"
  | "undersold <10%"
  | "undersold >=10% needs manager approval"
  | "manager approved"
  | "not an earner"
  | "not accepted"
  | "list not verified"
  | "needs review";

export type CommissionRecord = {
  estimateNumber: string | null;
  quoteNumber: string;
  jobId: string;
  jobNumber: string;
  customer: string;
  rep: string | null;
  repName: string | null;
  repInitials: string | null;
  status: string | null;
  /** Books accepted_date as yyyy-mm-dd. Null when the quote has no accepted date. */
  acceptedDate: string | null;
  commissionable: boolean;
  reason: string | null;
  /**
   * Amount the commission math uses. Window film, film removal, C-Bond, and
   * labor-only install, minus discounts. The 4% fee, travel, lifts, and other
   * non-film extras are not included. Same number as `commissionableAmount`.
   */
  preFeeCharged: number | null;
  /** Full Books quote total, including the 4% fee when that line is present. Null when this job has no Books total. */
  quoteAmount: number | null;
  /** Commissionable amount. Same number as `preFeeCharged`. */
  commissionableAmount: number | null;
  /** Lines left out of the commissionable amount, with their Books amounts. */
  excludedLines: ExcludedLine[];
  /**
   * Negative discounts already subtracted from the commissionable amount.
   * Not included in `excludedLines`.
   */
  discountLines: DiscountLine[];
  /** False when an unclassified line was left out. */
  commissionableAmountVerified: boolean;
  /** False when Books had no line items and the 4% fee was stripped from the quote total. */
  lineItemsAvailable: boolean;
  listAmount: number | null;
  /** Rep rate as a fraction (0.05 = 5%). Null when the salesperson is not an earner. */
  rate: number | null;
  /**
   * (list − commissionable amount) / list, in percent, rounded to cents.
   * Positive means undersold. Negative means over list. Null when list is unknown.
   */
  undersoldPercent: number | null;
  /**
   * Payable commission. This already includes the credit-card deduction when
   * `creditCardFee` is greater than 0, and it matches the calculator.
   * When the fee is $0 it is the same number the API returned before that flag existed.
   */
  commission: number | null;
  /** True when accounting has marked this job paid by credit card. */
  paidByCreditCard: boolean;
  /**
   * 2.9% of the commissionable amount when the job is paid by credit card and
   * that amount is over $10,000. Otherwise 0. The list tier is chosen before
   * this fee is subtracted, so the fee cannot move the job into a lower tier.
   */
  creditCardFee: number;
  /**
   * Payable commission after the credit-card fee. Same number as `commission`.
   */
  adjustedCommission: number | null;
  /** Tier commission before the credit-card fee. Equals `commission` when the fee is $0. */
  commissionBeforeCreditCard: number | null;
  /** True when a manager approved this price in writing and that approval is stored. */
  managerApproved: boolean;
  /** Manager who approved the price. Null when the job is not approved. */
  managerApprover: string | null;
  policy: PolicyBranch;
  /**
   * Later of the Books fetch time and the job-list build time.
   * Same instant as the calculator's "Zoho Books data as of" label.
   */
  fetchedAt: string;
  /** Master-sheet data-as-of label baked into the snapshot. */
  dataAsOf: string;
};

export type JobSelector = {
  estimate?: string;
  job?: string;
  jobId?: string;
};

const IDENTIFIER_MAX = 80;

export function repInitials(name: string | null | undefined): string | null {
  if (!name) return null;
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return null;
  if (parts.length === 1) return parts[0].charAt(0).toUpperCase();
  return parts.map((part) => part.charAt(0).toUpperCase()).join("");
}

export function undersoldPercent(list: number | null, charged: number | null): number | null {
  if (list == null || charged == null || !Number.isFinite(list) || list === 0) return null;
  if (!Number.isFinite(charged)) return null;
  return roundMoney(((list - charged) / list) * 100);
}

export function policyForJob(
  job: SnapshotJob,
  price: JobPriceResult,
): { policy: PolicyBranch; commissionable: boolean; reason: string | null } {
  if (price.notSold) {
    return {
      policy: "not accepted",
      commissionable: false,
      reason: "Not sold in Zoho Books — no commission.",
    };
  }
  if (!findRep(job.salesperson)) {
    return {
      policy: "not an earner",
      commissionable: false,
      reason: "This salesperson is not on the commission list (Dana, Amy, Blake, Scott, John).",
    };
  }
  if (price.commission == null || price.status === "needs_review") {
    return {
      policy: "needs review",
      commissionable: false,
      reason: price.reasons.join(" ") || "Charged amount or list price needs review.",
    };
  }
  if (price.managerApproved && price.status === "manager_approved") {
    const who = price.managerApprover ? ` by ${price.managerApprover}` : "";
    return {
      policy: "manager approved",
      commissionable: true,
      reason: `Manager approved${who}. Commission is the rate times the commissionable amount.`,
    };
  }
  if (price.belowFloor && !price.managerApproved) {
    return {
      policy: "undersold >=10% needs manager approval",
      commissionable: false,
      reason: "Below the 10% floor. Commission is $0 unless a manager approved this price in writing.",
    };
  }
  if (!price.listVerified || price.status === "list_not_verified") {
    const approval = price.managerApproved
      ? ` Manager approved${price.managerApprover ? ` by ${price.managerApprover}` : ""}.`
      : "";
    return {
      policy: "list not verified",
      commissionable: true,
      reason: `List not verified. Commission is the rep rate times the charged amount.${approval}`,
    };
  }
  if (price.status === "undersold") {
    return {
      policy: "undersold <10%",
      commissionable: true,
      reason: "Undersold by less than 10%. Commission is the rate times list minus half the shortfall.",
    };
  }
  return {
    policy: "at/over list",
    commissionable: true,
    reason:
      price.status === "oversold"
        ? "Charged is above list, so commission is the rate times the charged amount."
        : "Charged matches list, so commission is the rate times the charged amount.",
  };
}

export function toCommissionRecord(
  job: SnapshotJob,
  snapshot: Pick<CommissionSnapshot, "booksAsOf" | "asOfIso" | "asOf">,
  options?: {
    paidByCreditCard?: boolean;
    managerApproved?: boolean;
    managerApprover?: string | null;
  },
): CommissionRecord {
  const price = priceSnapshotJob(job, options);
  const branch = policyForJob(job, price);
  const earner = findRep(job.salesperson);
  return {
    estimateNumber: job.estimateNumber,
    quoteNumber: job.zoho,
    jobId: job.id,
    jobNumber: job.jobNumber,
    customer: job.client,
    rep: job.salesperson,
    repName: earner?.name ?? null,
    repInitials: repInitials(earner?.name ?? job.salesperson),
    status: job.quoteStatus,
    acceptedDate: job.acceptedDate,
    commissionable: branch.commissionable,
    reason: branch.reason,
    preFeeCharged: price.charged,
    quoteAmount: job.quoteAmount ?? null,
    commissionableAmount: price.charged,
    excludedLines: job.excludedLines ?? [],
    discountLines: job.discountLines ?? [],
    commissionableAmountVerified: job.commissionableAmountVerified !== false,
    lineItemsAvailable: job.lineItemsAvailable !== false,
    listAmount: price.listPrice,
    rate: earner?.rate ?? null,
    undersoldPercent: undersoldPercent(price.listPrice, price.charged),
    commission: price.commission,
    paidByCreditCard: price.paidByCreditCard,
    creditCardFee: price.creditCardFee,
    adjustedCommission: price.commission,
    commissionBeforeCreditCard: price.commissionBeforeCreditCard,
    managerApproved: price.managerApproved,
    managerApprover: price.managerApprover,
    policy: branch.policy,
    fetchedAt: booksFreshnessIso(snapshot),
    dataAsOf: snapshot.asOf,
  };
}

function sameText(left: string | null | undefined, right: string): boolean {
  return (left || "").trim().toLowerCase() === right.trim().toLowerCase();
}

function matchesEstimate(job: SnapshotJob, estimate: string): boolean {
  const raw = estimate.trim().toUpperCase();
  if ((job.estimateNumber || "").toUpperCase() === raw || (job.zoho || "").toUpperCase() === raw) {
    return true;
  }
  const needle = normalizeQuoteNumber(estimate);
  if (!needle) return false;
  return (
    normalizeQuoteNumber(job.estimateNumber) === needle || normalizeQuoteNumber(job.zoho) === needle
  );
}

function matchesJob(job: SnapshotJob, jobKey: string): boolean {
  return (
    sameText(job.jobNumber, jobKey) ||
    sameText(job.id, jobKey) ||
    sameText(job.zoho, jobKey) ||
    sameText(job.estimateId, jobKey) ||
    sameText(job.estimateNumber, jobKey)
  );
}

/** Exact snapshot identifiers. Quote numbers treat WT-03533 and WT-03533-QT01 as the same quote. */
export function findSnapshotJobs(jobs: readonly SnapshotJob[], query: JobSelector): SnapshotJob[] {
  const estimate = query.estimate?.trim() || "";
  const job = query.job?.trim() || "";
  const jobId = query.jobId?.trim() || "";
  if (!estimate && !job && !jobId) return [];
  return jobs.filter((entry) => {
    if (jobId && !sameText(entry.id, jobId)) return false;
    if (job && !matchesJob(entry, job)) return false;
    if (estimate && !matchesEstimate(entry, estimate)) return false;
    return true;
  });
}

export function assertIdentifierLength(value: string | undefined): string | null {
  if (value && value.length > IDENTIFIER_MAX) {
    return "An identifier is longer than 80 characters.";
  }
  return null;
}

export function filterSnapshotJobs(
  jobs: readonly SnapshotJob[],
  filter: { repId: string | null; since: string | null },
): SnapshotJob[] {
  return jobs
    .filter((job) => {
      if (filter.repId && findRep(job.salesperson)?.id !== filter.repId) return false;
      if (filter.since && (!job.acceptedDate || job.acceptedDate < filter.since)) return false;
      return true;
    })
    .sort((a, b) => {
      const byDate = (b.acceptedDate || "").localeCompare(a.acceptedDate || "");
      if (byDate !== 0) return byDate;
      return (a.estimateNumber || a.zoho).localeCompare(b.estimateNumber || b.zoho);
    });
}

export function isRealDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
  );
}
