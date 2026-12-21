/**
 * Bulk film discount from the V-10.9 reps' pricing workbook.
 *
 * Film Pricing!K47:
 *   IF(K45>0, IF(I47="✓", HLOOKUP(K45, Preferences!F46:R56, M46+1, TRUE)*K45*-1, 0), 0)
 *
 * K45 is the film total: catalog line dollars plus removal plus French panes.
 * C-Bond (K48) and the attachment (K46) are outside that total. The 4% fee
 * (K50) is applied after this discount and is not part of list price.
 * M46 is the highest pricing group on the job. I47 is the "Other" checkbox.
 * The blank V-10.9 sheet has it checked, and this calculator always applies
 * the discount.
 *
 * HLOOKUP uses approximate match: the greatest threshold less than or equal
 * to the film total. An empty cell returns 0, which is what Excel does.
 * A film total at or above $50,000 stays on the $50,000 rate and the rate
 * still multiplies the whole film total.
 *
 * Preferences!F46:R56. Groups 1–7 share one row of rates and groups 8–10
 * share the other. Both rows are stored in full so a later workbook change
 * that splits a group is visible.
 */

/** Preferences!F46:R46. Dollar thresholds for the film total. */
export const BULK_DISCOUNT_THRESHOLDS = [
  0, 500, 1000, 1500, 2000, 2500, 3000, 4000, 5000, 7500, 10000, 20000, 50000,
] as const;

/**
 * Preferences!F47:R56, one row per pricing group.
 * null is an empty cell. HLOOKUP of that cell is 0.
 */
export const BULK_DISCOUNT_RATES: Record<number, readonly (number | null)[]> = {
  1: [0, 0, null, 0.02, 0.05, 0.07, 0.09, 0.12, 0.14, 0.15, 0.16, 0.17, 0.17],
  2: [0, 0, null, 0.02, 0.05, 0.07, 0.09, 0.12, 0.14, 0.15, 0.16, 0.17, 0.17],
  3: [0, 0, null, 0.02, 0.05, 0.07, 0.09, 0.12, 0.14, 0.15, 0.16, 0.17, 0.17],
  4: [0, 0, null, 0.02, 0.05, 0.07, 0.09, 0.12, 0.14, 0.15, 0.16, 0.17, 0.17],
  5: [0, 0, null, 0.02, 0.05, 0.07, 0.09, 0.12, 0.14, 0.15, 0.16, 0.17, 0.17],
  6: [0, 0, null, 0.02, 0.05, 0.07, 0.09, 0.12, 0.14, 0.15, 0.16, 0.17, 0.17],
  7: [0, 0, null, 0.02, 0.05, 0.07, 0.09, 0.12, 0.14, 0.15, 0.16, 0.17, 0.17],
  8: [0, null, null, null, null, null, 0.02, 0.04, 0.06, 0.07, 0.08, 0.09, 0.1],
  9: [0, null, null, null, null, null, 0.02, 0.04, 0.06, 0.07, 0.08, 0.09, 0.1],
  10: [0, null, null, null, null, null, 0.02, 0.04, 0.06, 0.07, 0.08, 0.09, 0.1],
};

/** Greatest threshold column that is less than or equal to the film total. */
export function bulkDiscountThresholdIndex(filmTotal: number): number {
  if (!(filmTotal > 0)) return -1;
  let index = -1;
  for (let i = 0; i < BULK_DISCOUNT_THRESHOLDS.length; i++) {
    if (filmTotal >= BULK_DISCOUNT_THRESHOLDS[i]) index = i;
  }
  return index;
}

/**
 * Discount fraction for one pricing group and one film total.
 * Groups outside 1–10, and a film total that is not positive, return 0.
 * The sheet's HLOOKUP row for group 0 is the threshold header, which is not
 * a rate. Callers leave the list unverified instead of using that header.
 */
export function bulkDiscountRate(pricingGroup: number, filmTotal: number): number {
  if (!(filmTotal > 0) || !Number.isInteger(pricingGroup)) return 0;
  const rates = BULK_DISCOUNT_RATES[pricingGroup];
  if (!rates) return 0;
  const index = bulkDiscountThresholdIndex(filmTotal);
  if (index < 0) return 0;
  const rate = rates[index];
  return rate == null ? 0 : rate;
}

/** Dollar threshold the rate came from. Null when no column matches. */
export function bulkDiscountThreshold(pricingGroup: number, filmTotal: number): number | null {
  if (!(filmTotal > 0) || BULK_DISCOUNT_RATES[pricingGroup] == null) return null;
  const index = bulkDiscountThresholdIndex(filmTotal);
  if (index < 0) return null;
  return BULK_DISCOUNT_THRESHOLDS[index];
}

/** Smallest film total at which this group's rate is above zero. */
export function firstPaidBulkThreshold(pricingGroup: number): number | null {
  const rates = BULK_DISCOUNT_RATES[pricingGroup];
  if (!rates) return null;
  for (let i = 0; i < rates.length; i++) {
    if ((rates[i] ?? 0) > 0) return BULK_DISCOUNT_THRESHOLDS[i];
  }
  return null;
}

/**
 * True when every pricing group 1–10 yields the same rate at this film total.
 * Below the first paid tier that is true (the rate is 0), so a missing group
 * does not change the discount.
 */
export function bulkDiscountSchedulesAgree(filmTotal: number): boolean {
  const rates = new Set<number>();
  for (let group = 1; group <= 10; group++) {
    rates.add(bulkDiscountRate(group, filmTotal));
  }
  return rates.size <= 1;
}
