import {
  bulkDiscountRate,
  bulkDiscountSchedulesAgree,
  bulkDiscountThreshold,
} from "./bulk-discount";

/**
 * SWT commission and V-10.9 list pricing.
 *
 * Owner-confirmed 2026-11-05. Ported from scripts/engine/commission.py.
 * A future per-rep dashboard should import this module rather than reimplementing pay.
 *
 * Prices exclude the 4% fee. Charged amounts are pre-fee job totals.
 * Commission is never negative.
 *
 * List price is the V-10.9 catalog total minus the sheet's bulk discount.
 * The discount is one percent of the film total (catalog dollars + removal +
 * French panes), looked up on Preferences!F46:R56 by the highest pricing
 * group. C-Bond is added after that percent and is not discounted. The 4%
 * fee stays out of the list. See bulk-discount.ts.
 *
 * - Charged >= list: commission = rate × charged
 *   Example: list $1,000, rate 5%, sold $1,100 → $55
 * - Undersold by less than 10% of list: commission = rate × list − 0.5 × (list − charged)
 *   Example: list $1,000, rate 5%, sold $950 → $50 − $25 = $25
 * - Charged <= 90% of list: commission = $0
 *   Example: list $1,000, rate 5%, sold $900 → $0
 * - managerApproved (Jenny, 2026-12-18): the charged price is accepted. Commission
 *   is rate × charged, the same as at or over list. No 10% floor and no
 *   half-shortfall reduction. Example: list $1,000, rate 5%, sold $900 → $45.
 *   A mild undersell is included: sold $950 → $47.50, not $25.
 * - List cannot be computed: commission = rate × charged, listVerified = false
 *   ("list not verified"). Approval does not change that amount.
 *
 * Paid by credit card (owner-confirmed 2026-11-18). The tier above is chosen
 * from the original commissionable amount. The credit-card fee is applied
 * after that, so it cannot move a job into a lower tier.
 *
 * The fee is 2.9% of the commissionable amount (film, removal, C-Bond, and
 * labor, minus discounts; the 4% fee, travel, and lifts are already excluded).
 * It applies only when the job is marked paid by credit card AND that amount
 * is strictly over $10,000. At $10,000 or under, the mark changes nothing.
 *
 *   fee = half-up cents of (commissionable cents × 29 / 1000)
 *
 * At or over list, and when list is not verified (the rate multiplies the
 * commissionable amount):
 *   commission base = commissionable − fee
 *   commission = rate × commission base
 *   Example: $20,000 commissionable, Blake 15%
 *     fee = $580, base = $19,420, commission = $2,913
 *
 * Undersold by less than 10% with no manager approval. Let U be that
 * commission, already rounded to cents and floored at $0:
 *   U = round(rate × list − 0.5 × (list − commissionable))
 * U's commission base is B = U / rate (the amount which, times the rate,
 * equals U). Subtract the fee from that base, then apply the rate again.
 * The half-shortfall penalty stays on the original list and commissionable
 * amount, because the tier was already chosen:
 *   commission = round(rate × (B − fee)) = round(U − rate × fee), floored at $0
 *
 * A manager-approved undersold job uses the at/over-list fee path, because
 * its commission base is the commissionable amount:
 *   commission = rate × (commissionable − fee)
 *
 * A below-floor sale with no manager approval stays $0. The fee is still
 * reported when the amount is over $10,000, and it does not raise the pay.
 *
 * Only Dana (7%), Amy (5%), Blake (15%), Scott (15%), and John (15%) earn commission.
 */

export const PRICING_VERSION = "V-10.9" as const;

/** Documented only. List and charged figures passed into this module are already pre-fee. */
export const EXCLUDED_FEE_RATE = 0.04;

/**
 * Card-processing deduction. 2.9% of the commissionable amount, and only when
 * that amount is strictly over CREDIT_CARD_FEE_THRESHOLD.
 */
export const CREDIT_CARD_FEE_RATE = 0.029;
export const CREDIT_CARD_FEE_THRESHOLD = 10_000;

/** Film Pricing add-on rates from the V-10.9 Preferences sheet. */
export const ADDON_RATES = {
  removalPerSf: 1.25,
  cBondPerSf: 1.25,
  frenchPane: 3,
} as const;

/** Sell $/SF by pricing group (Preferences Price_Group table). */
export const SELL_PER_SF_BY_GROUP: Record<number, number> = {
  1: 16.2019,
  2: 17.2834,
  3: 18.3649,
  4: 20.4558,
  5: 23.5664,
  6: 26.9139,
  7: 29.252,
  8: 34.5256,
  9: 41.097,
  10: 47.3594,
};

export type Rep = {
  id: "dana" | "amy" | "blake" | "scott" | "john";
  name: string;
  shortName: string;
  rate: number;
};

export const REPS: readonly Rep[] = [
  { id: "dana", name: "Dana Hojnacki", shortName: "Dana", rate: 0.07 },
  { id: "amy", name: "Amy Haley", shortName: "Amy", rate: 0.05 },
  { id: "blake", name: "Blake Parish", shortName: "Blake", rate: 0.15 },
  { id: "scott", name: "Scott Gafney", shortName: "Scott", rate: 0.15 },
  { id: "john", name: "John", shortName: "John", rate: 0.15 },
] as const;

const REPS_BY_KEY = new Map<string, Rep>();
for (const rep of REPS) {
  REPS_BY_KEY.set(rep.name.toLowerCase(), rep);
  REPS_BY_KEY.set(rep.shortName.toLowerCase(), rep);
  REPS_BY_KEY.set(rep.id, rep);
}

export function findRep(designer: string | null | undefined): Rep | null {
  if (!designer) return null;
  const key = designer.trim().toLowerCase();
  const direct = REPS_BY_KEY.get(key);
  if (direct) return direct;
  const first = key.split(/\s+/)[0];
  return (first && REPS_BY_KEY.get(first)) || null;
}

/** Null when the designer is outside the commissioned allowlist. */
export function commissionRateFor(designer: string | null | undefined): number | null {
  return findRep(designer)?.rate ?? null;
}

export function sellPerSfForGroup(group: number): number | null {
  return SELL_PER_SF_BY_GROUP[group] ?? null;
}

export type CommissionStatus =
  | "ok"
  | "oversold"
  | "undersold"
  | "below_floor"
  | "manager_approved"
  | "list_not_verified"
  | "needs_review"
  | "not_sold";

export type CommissionResult = {
  listPrice: number | null;
  charged: number | null;
  difference: number | null;
  /** Amount the rate multiplies. Null when pay is the undersold formula or the 10% floor blocks pay. */
  commissionBase: number | null;
  commission: number | null;
  rate: number;
  status: CommissionStatus;
  listVerified: boolean;
  /** Charged is at or under 90% of list. */
  belowFloor: boolean;
  managerApproved: boolean;
  reason: string | null;
  /** True when accounting marked this job paid by credit card. */
  paidByCreditCard: boolean;
  /**
   * 2.9% of the commissionable amount when the card fee applies, otherwise 0.
   * The tier is chosen before this is subtracted.
   */
  creditCardFee: number;
  /** Commission from the tier formula before the credit-card fee. */
  commissionBeforeCreditCard: number | null;
};

export type FilmLineInput = {
  /** Catalog sell $/SF. Null when the film is not on the V-10.9 catalog. */
  sellPerSf: number | null;
  /**
   * Billed square feet at full precision. Do not round this before list or
   * commission math. 20.096 stays 20.096, not 20.1 or 21.
   */
  sf: number | null;
  removal?: boolean;
  cBond?: boolean;
  /**
   * V-10.9 pricing group, 1–10. The bulk discount uses the highest group on
   * the job. When this is omitted, a sell rate that matches one group rate
   * selects that group.
   */
  pricingGroup?: number | null;
};

/**
 * Job-level list math, in cents. `bulkDiscount` is the positive amount taken
 * off. The sheet shows it as a negative "Other" line.
 * `listPrice` is the rounded full-precision net, so it can differ by one cent
 * from catalogFilm + removal + frenchPanes − bulkDiscount + cBond.
 */
export type ListBreakdown = {
  catalogFilm: number;
  removal: number;
  frenchPanes: number;
  cBond: number;
  /** Catalog + removal + French panes. The percent multiplies this. C-Bond is not included. */
  bulkDiscountBase: number;
  /** Highest pricing group. Null when every group is 0% and no line named a group. */
  highestPricingGroup: number | null;
  /** Greatest dollar threshold at or below the film total. Null when no group was named. */
  bulkDiscountThreshold: number | null;
  /** Fraction from the V-10.9 table. 0.07 is 7%. */
  bulkDiscountRate: number;
  /** Positive dollars, rounded to cents. */
  bulkDiscount: number;
};

export const BULK_DISCOUNT_UNVERIFIED =
  "Pricing group is missing, so the bulk discount cannot be calculated.";

export type ListPriceResult = {
  listPrice: number | null;
  listVerified: boolean;
  usedOverride: boolean;
  lineAmounts: Array<number | null>;
  missingFilm: boolean;
  missingSf: boolean;
  frenchInvalid: boolean;
  listBreakdown: ListBreakdown | null;
  bulkDiscountReason: string | null;
};

export type JobPriceInput = {
  rate: number;
  charged: number | null;
  lines: FilmLineInput[];
  frenchPanes?: number;
  /** Pre-fee list, when accounting already knows it. Replaces the catalog total. */
  listOverride?: number | null;
  /**
   * Written manager approval. An undersold price then pays rate × charged,
   * with no 10% floor and no half-shortfall reduction.
   */
  managerApproved?: boolean;
  /** Manager who approved the price, when managerApproved is set. */
  managerApprover?: string | null;
  /**
   * False when the Zoho Books quote is not accepted or invoiced.
   * Omitted means the caller already knows the quote is sold.
   */
  sold?: boolean;
  /** Accounting marked the job paid by credit card. Omitted means no. */
  paidByCreditCard?: boolean;
};

export type JobPriceResult = {
  listPrice: number | null;
  charged: number | null;
  difference: number | null;
  commissionBase: number | null;
  commission: number | null;
  rate: number;
  status: CommissionStatus;
  listVerified: boolean;
  needsReview: boolean;
  belowFloor: boolean;
  managerApproved: boolean;
  /** Manager who approved the price. Null when the job is not approved. */
  managerApprover: string | null;
  notSold: boolean;
  usedOverride: boolean;
  reasons: string[];
  lineAmounts: Array<number | null>;
  /** Bulk-discount math for a calculated list. Null when list is an override or cannot be calculated. */
  listBreakdown: ListBreakdown | null;
  paidByCreditCard: boolean;
  /** 2.9% of the commissionable amount when the card rule applies, otherwise 0. */
  creditCardFee: number;
  /** Commission from the tier formula before the credit-card fee. */
  commissionBeforeCreditCard: number | null;
};

/** Half-up rounding to cents. */
export function roundMoney(value: number): number {
  if (!Number.isFinite(value)) {
    throw new Error("roundMoney requires a finite number");
  }
  const sign = value < 0 ? -1 : 1;
  return (sign * Math.round(Math.abs(value) * 100 + 1e-8)) / 100;
}

function isFiniteNumber(value: number | null | undefined): value is number {
  return value != null && Number.isFinite(value);
}

function toCents(value: number): number {
  return Math.round(roundMoney(value) * 100);
}

/** Payable commission, never below zero. */
export function clampCommission(amount: number): number {
  return Math.max(0, roundMoney(amount));
}

/**
 * Credit-card fee in dollars. Half-up on cents of commissionable × 29 / 1000.
 * $20,000 → $580. Callers still have to check the $10,000 threshold.
 */
export function creditCardProcessingFee(commissionable: number): number {
  const cents = toCents(commissionable);
  const feeCents = Math.round((Math.abs(cents) * 29) / 1000);
  return (cents < 0 ? -feeCents : feeCents) / 100;
}

/** True when the checkbox is on and the commissionable amount is over $10,000. */
export function creditCardFeeApplies(
  paidByCreditCard: boolean,
  commissionable: number | null | undefined,
): boolean {
  if (!paidByCreditCard || !isFiniteNumber(commissionable)) return false;
  return toCents(commissionable) > toCents(CREDIT_CARD_FEE_THRESHOLD);
}

type FeeTarget = {
  charged: number | null;
  commission: number | null;
  commissionBase: number | null;
  rate: number;
};

/**
 * Subtract the card fee after the tier is known.
 * At/over list and list-not-verified: the rate multiplies (commissionable − fee).
 * Undersold formula, when commissionBase is null: commission = round(U − rate × fee),
 * where U is the already-rounded undersold commission. That is rate × (U / rate − fee).
 * A manager-approved undersold job sets commissionBase to the commissionable
 * amount, so it uses the at/over-list path instead.
 */
export function applyCreditCardFee<T extends FeeTarget>(
  result: T,
  paidByCreditCard: boolean,
): T & Pick<CommissionResult, "paidByCreditCard" | "creditCardFee" | "commissionBeforeCreditCard"> {
  const flagged = Boolean(paidByCreditCard);
  const before = result.commission;
  const applies = creditCardFeeApplies(flagged, result.charged);
  const fee = applies && result.charged != null ? creditCardProcessingFee(result.charged) : 0;
  const card = {
    paidByCreditCard: flagged,
    creditCardFee: fee,
    commissionBeforeCreditCard: before,
  };
  if (!applies || before == null || result.charged == null || fee === 0) {
    return { ...result, ...card };
  }

  if (result.commissionBase != null) {
    const commissionBase = roundMoney(result.commissionBase - fee);
    return {
      ...result,
      ...card,
      commissionBase,
      commission: clampCommission(result.rate * commissionBase),
    };
  }

  // Unapproved undersold formula. U is `before`. Its base is U / rate.
  // Subtract the fee from that base. A manager-approved job does not land
  // here: its commission base is the commissionable amount.
  return {
    ...result,
    ...card,
    commission: clampCommission(before - result.rate * fee),
  };
}

/**
 * True when charged is at or under 90% of list, compared in cents.
 * `chargedCents * 10 <= listCents * 9` is the same test as charged <= 0.9 × list.
 */
export function isBelowListFloor(listPrice: number, charged: number): boolean {
  const listCents = toCents(listPrice);
  const chargedCents = toCents(charged);
  return chargedCents * 10 <= listCents * 9;
}

/**
 * rate × list − half the shortfall, clamped at $0.
 * Used for a mild undersell that a manager has not approved.
 */
export function undersoldCommission(rate: number, listPrice: number, charged: number): number {
  const shortfall = roundMoney(roundMoney(listPrice) - roundMoney(charged));
  return clampCommission(rate * roundMoney(listPrice) - 0.5 * shortfall);
}

/**
 * Tier commission for one job from a pre-fee list and a pre-fee charged amount.
 * The credit-card fee is not applied here. Mirrors scripts/engine/commission.py.
 */
function commissionTier(
  rate: number,
  charged: number | null,
  listPrice: number | null,
  managerApproved = false,
): Omit<CommissionResult, "paidByCreditCard" | "creditCardFee" | "commissionBeforeCreditCard"> {
  const approved = Boolean(managerApproved);
  if (!isFiniteNumber(charged)) {
    return {
      listPrice: isFiniteNumber(listPrice) ? listPrice : null,
      charged: null,
      difference: null,
      commissionBase: null,
      commission: null,
      rate,
      status: "needs_review",
      listVerified: false,
      belowFloor: false,
      managerApproved: approved,
      reason: "invalid charged",
    };
  }

  const listVerified = isFiniteNumber(listPrice);
  if (!listVerified) {
    const base = charged;
    return {
      listPrice: null,
      charged: roundMoney(charged),
      difference: null,
      commissionBase: roundMoney(base),
      commission: clampCommission(rate * base),
      rate,
      status: "list_not_verified",
      listVerified: false,
      belowFloor: false,
      managerApproved: approved,
      reason: "list not verified — used charged as base",
    };
  }

  const listRounded = roundMoney(listPrice);
  const chargedRounded = roundMoney(charged);
  const difference = roundMoney(chargedRounded - listRounded);

  if (chargedRounded >= listRounded - 1e-9) {
    const status: CommissionStatus = Math.abs(difference) < 0.01 ? "ok" : "oversold";
    return {
      listPrice: listRounded,
      charged: chargedRounded,
      difference,
      commissionBase: chargedRounded,
      commission: clampCommission(rate * chargedRounded),
      rate,
      status,
      listVerified: true,
      belowFloor: false,
      managerApproved: approved,
      reason: null,
    };
  }

  const belowFloor = isBelowListFloor(listRounded, chargedRounded);
  if (approved) {
    return {
      listPrice: listRounded,
      charged: chargedRounded,
      difference,
      commissionBase: chargedRounded,
      commission: clampCommission(rate * chargedRounded),
      rate,
      status: "manager_approved",
      listVerified: true,
      belowFloor,
      managerApproved: true,
      reason: null,
    };
  }
  const formulaPay = undersoldCommission(rate, listRounded, chargedRounded);
  return {
    listPrice: listRounded,
    charged: chargedRounded,
    difference,
    commissionBase: null,
    commission: belowFloor ? 0 : formulaPay,
    rate,
    status: belowFloor ? "below_floor" : "undersold",
    listVerified: true,
    belowFloor,
    managerApproved: false,
    reason: belowFloor ? "below 10% floor" : null,
  };
}

/**
 * Commission for one job. The list/undersold tier uses the original
 * commissionable amount. A credit-card fee, when it applies, is deducted
 * from that tier's commission base afterwards.
 */
export function commissionFromListAndCharged(
  rate: number,
  charged: number | null,
  listPrice: number | null,
  managerApproved = false,
  paidByCreditCard = false,
): CommissionResult {
  return applyCreditCardFee(
    commissionTier(rate, charged, listPrice, managerApproved),
    paidByCreditCard,
  );
}

export function computeCommission(
  rate: number,
  charged: number | null,
  listPrice: number | null,
  managerApproved = false,
  paidByCreditCard = false,
): CommissionResult {
  return commissionFromListAndCharged(
    rate,
    charged,
    listPrice,
    managerApproved,
    paidByCreditCard,
  );
}

/** Sell rates are unique and more than $1 apart. This only absorbs binary noise. */
const SELL_RATE_MATCH = 1e-6;

/** Pricing group whose V-10.9 sell rate equals this $/SF. Null when none does. */
export function pricingGroupForSellRate(sellPerSf: number): number | null {
  let found: number | null = null;
  for (const [group, rate] of Object.entries(SELL_PER_SF_BY_GROUP)) {
    if (Math.abs(rate - sellPerSf) <= SELL_RATE_MATCH) {
      if (found != null) return null;
      found = Number(group);
    }
  }
  return found;
}

function resolvedPricingGroup(line: FilmLineInput): number | null {
  const explicit = line.pricingGroup;
  if (explicit != null && Number.isFinite(explicit)) {
    if (Number.isInteger(explicit) && explicit >= 1 && explicit <= 10) return explicit;
    return null;
  }
  if (!isFiniteNumber(line.sellPerSf)) return null;
  return pricingGroupForSellRate(line.sellPerSf);
}

/**
 * Square feet used in list math. Returns the value unchanged.
 * Callers must not ceil, floor, or round SF before multiplying by the sell rate.
 */
export function exactSquareFeet(sf: number | null | undefined): number | null {
  if (!isFiniteNumber(sf) || sf < 0) return null;
  return sf;
}

function lineParts(line: FilmLineInput): { film: number; removal: number; cBond: number } | null {
  if (!isFiniteNumber(line.sellPerSf) || line.sellPerSf < 0) return null;
  const sf = exactSquareFeet(line.sf);
  if (sf == null) return null;
  return {
    film: line.sellPerSf * sf,
    removal: line.removal ? ADDON_RATES.removalPerSf * sf : 0,
    cBond: line.cBond ? ADDON_RATES.cBondPerSf * sf : 0,
  };
}

/** Unrounded list dollars for one film line, including removal and C-Bond on that SF. */
export function lineListPrice(line: FilmLineInput): number | null {
  const parts = lineParts(line);
  if (!parts) return null;
  return parts.film + parts.removal + parts.cBond;
}

export function calculateListPrice(input: {
  lines: FilmLineInput[];
  frenchPanes?: number;
  listOverride?: number | null;
}): ListPriceResult {
  const lineAmounts = input.lines.map(lineListPrice);
  let missingFilm = input.lines.length === 0;
  let missingSf = input.lines.length === 0;
  for (const line of input.lines) {
    if (!isFiniteNumber(line.sellPerSf) || line.sellPerSf < 0) missingFilm = true;
    if (exactSquareFeet(line.sf) == null) missingSf = true;
  }

  if (isFiniteNumber(input.listOverride)) {
    return {
      listPrice: roundMoney(input.listOverride),
      listVerified: true,
      usedOverride: true,
      lineAmounts,
      missingFilm,
      missingSf,
      frenchInvalid: false,
      listBreakdown: null,
      bulkDiscountReason: null,
    };
  }

  const french = input.frenchPanes ?? 0;
  const frenchInvalid = !Number.isFinite(french) || french < 0;
  if (frenchInvalid || missingFilm || missingSf || lineAmounts.some((amount) => amount == null)) {
    return {
      listPrice: null,
      listVerified: false,
      usedOverride: false,
      lineAmounts,
      missingFilm,
      missingSf,
      frenchInvalid,
      listBreakdown: null,
      bulkDiscountReason: null,
    };
  }

  let catalogFilm = 0;
  let removal = 0;
  let cBond = 0;
  let highestGroup = 0;
  let unresolvedGroup = false;
  for (const line of input.lines) {
    const parts = lineParts(line);
    if (!parts) continue;
    catalogFilm += parts.film;
    removal += parts.removal;
    cBond += parts.cBond;
    const group = resolvedPricingGroup(line);
    if (group == null) unresolvedGroup = true;
    else if (group > highestGroup) highestGroup = group;
  }

  const frenchAmount = french * ADDON_RATES.frenchPane;
  const base = catalogFilm + removal + frenchAmount;
  // Below the first paid tier every group is 0%, so a missing group cannot
  // change the discount. At or above that tier the two schedules differ, and
  // a missing group would mean guessing which row to use.
  if (unresolvedGroup && !bulkDiscountSchedulesAgree(base)) {
    return {
      listPrice: null,
      listVerified: false,
      usedOverride: false,
      lineAmounts,
      missingFilm: false,
      missingSf: false,
      frenchInvalid: false,
      listBreakdown: null,
      bulkDiscountReason: BULK_DISCOUNT_UNVERIFIED,
    };
  }

  const groupForRate = highestGroup >= 1 ? highestGroup : 1;
  const rate = bulkDiscountRate(groupForRate, base);
  const discount = base * rate;
  return {
    listPrice: roundMoney(base - discount + cBond),
    listVerified: true,
    usedOverride: false,
    lineAmounts,
    missingFilm: false,
    missingSf: false,
    frenchInvalid: false,
    bulkDiscountReason: null,
    listBreakdown: {
      catalogFilm: roundMoney(catalogFilm),
      removal: roundMoney(removal),
      frenchPanes: roundMoney(frenchAmount),
      cBond: roundMoney(cBond),
      bulkDiscountBase: roundMoney(base),
      highestPricingGroup: highestGroup >= 1 ? highestGroup : null,
      bulkDiscountThreshold: highestGroup >= 1 ? bulkDiscountThreshold(highestGroup, base) : null,
      bulkDiscountRate: rate,
      bulkDiscount: roundMoney(discount),
    },
  };
}

/**
 * Full job price: V-10.9 list (catalog × SF + add-ons − bulk discount) and commission.
 * This is the function the calculator and a future dashboard should call.
 */
export function priceJob(input: JobPriceInput): JobPriceResult {
  const list = calculateListPrice({
    lines: input.lines,
    frenchPanes: input.frenchPanes,
    listOverride: input.listOverride,
  });
  const charged = isFiniteNumber(input.charged) ? input.charged : null;
  const paidByCreditCard = Boolean(input.paidByCreditCard);
  if (input.sold === false) {
    const unsold = applyCreditCardFee(
      {
        listPrice: list.listPrice,
        charged: charged == null ? null : roundMoney(charged),
        difference:
          list.listVerified && list.listPrice != null && charged != null
            ? roundMoney(roundMoney(charged) - list.listPrice)
            : null,
        commissionBase: null,
        commission: 0,
        rate: input.rate,
        status: "not_sold" as const,
        listVerified: list.listVerified,
        needsReview: list.missingFilm || list.missingSf || list.frenchInvalid,
        belowFloor: false,
        managerApproved: Boolean(input.managerApproved),
        managerApprover: input.managerApproved ? input.managerApprover || null : null,
        notSold: true,
        usedOverride: list.usedOverride,
        reasons: ["Not sold in Zoho Books — no commission."],
        lineAmounts: list.lineAmounts,
        listBreakdown: list.listBreakdown,
      },
      paidByCreditCard,
    );
    return {
      ...unsold,
      // A quote that is not sold pays $0. The fee is reported, not added to pay.
      commission: 0,
    };
  }
  const pay = commissionFromListAndCharged(
    input.rate,
    charged,
    list.listVerified ? list.listPrice : null,
    input.managerApproved,
    paidByCreditCard,
  );

  const reasons: string[] = [];
  if (list.missingFilm) reasons.push("Film is missing.");
  if (list.missingSf) reasons.push("Square footage is missing.");
  if (list.frenchInvalid) reasons.push("French pane count is invalid.");
  if (list.bulkDiscountReason) reasons.push(list.bulkDiscountReason);
  if (charged == null) reasons.push("Charged amount is missing.");
  else if (!list.listVerified) reasons.push("List not verified.");
  else if (pay.belowFloor && !pay.managerApproved) reasons.push("Below 10% floor.");

  const needsReview =
    list.missingFilm || list.missingSf || list.frenchInvalid || charged == null;

  return {
    listPrice: list.listPrice,
    charged: charged == null ? null : roundMoney(charged),
    difference: list.listVerified && charged != null ? pay.difference : null,
    commissionBase: pay.commissionBase,
    commission: pay.commission,
    rate: input.rate,
    status: charged == null ? "needs_review" : pay.status,
    listVerified: list.listVerified && charged != null ? pay.listVerified : list.listVerified,
    needsReview,
    belowFloor: list.listVerified && charged != null ? pay.belowFloor : false,
    managerApproved: pay.managerApproved,
    managerApprover: pay.managerApproved ? input.managerApprover || null : null,
    notSold: false,
    usedOverride: list.usedOverride,
    reasons,
    lineAmounts: list.lineAmounts,
    listBreakdown: list.listBreakdown,
    paidByCreditCard: pay.paidByCreditCard,
    creditCardFee: pay.creditCardFee,
    commissionBeforeCreditCard: pay.commissionBeforeCreditCard,
  };
}
