import { commissionRateFor, priceJob, type JobPriceResult } from "@/lib/commission";
import { isSoldQuoteStatus } from "@/lib/quotes";
import type { SnapshotJob } from "@/lib/types";

/**
 * Commission for a snapshot job before any in-browser edits.
 * The calculator and the bot API both call this so the numbers match.
 * French panes stay 0, and there is no list override.
 * Manager approval comes from the snapshot stamp unless the caller passes it.
 * Pass `managerApproved: false` to price the job as if it were not approved.
 *
 * `job.charged` is the commissionable amount (film, removal, C-Bond, and
 * labor, minus discounts). List price is catalog sell $/SF × square feet plus
 * removal, C-Bond, and French panes, minus the V-10.9 bulk discount. The
 * comparison is commissionable charged against that list.
 */
export function priceSnapshotJob(
  job: SnapshotJob,
  options?: {
    paidByCreditCard?: boolean;
    managerApproved?: boolean;
    managerApprover?: string | null;
  },
): JobPriceResult {
  const managerApproved = options?.managerApproved ?? job.managerApproved === true;
  const managerApprover = managerApproved
    ? options?.managerApprover !== undefined
      ? options.managerApprover
      : (job.managerApprover ?? null)
    : null;
  return priceJob({
    rate: commissionRateFor(job.salesperson) ?? 0,
    charged: job.commissionableAmount ?? job.charged,
    sold: isSoldQuoteStatus(job.quoteStatus),
    lines: job.films.map((film) => ({
      sellPerSf: film.sellPerSf,
      sf: film.sf,
      removal: film.removal,
      cBond: film.cBond,
      pricingGroup: film.pricingGroup,
    })),
    paidByCreditCard: options?.paidByCreditCard,
    managerApproved,
    managerApprover,
  });
}
