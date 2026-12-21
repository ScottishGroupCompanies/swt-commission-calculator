import { describe, expect, it } from "vitest";
import {
  BULK_DISCOUNT_RATES,
  BULK_DISCOUNT_THRESHOLDS,
  bulkDiscountRate,
} from "./bulk-discount";
import { EXCLUDED_FEE_RATE, priceJob, roundMoney, SELL_PER_SF_BY_GROUP } from "./commission";

/**
 * Preferences!F46:R56 from SWT-pricing-V10.9.xlsm, Film Pricing!K47.
 * Copied cell by cell. null is an empty cell, which Excel's HLOOKUP returns as 0.
 * This grid is not imported from the calculator's table.
 */
const WORKBOOK_THRESHOLDS = [
  0, 500, 1000, 1500, 2000, 2500, 3000, 4000, 5000, 7500, 10000, 20000, 50000,
] as const;

const GROUPS_1_TO_7: readonly (number | null)[] = [
  0, 0, null, 0.02, 0.05, 0.07, 0.09, 0.12, 0.14, 0.15, 0.16, 0.17, 0.17,
];
const GROUPS_8_TO_10: readonly (number | null)[] = [
  0, null, null, null, null, null, 0.02, 0.04, 0.06, 0.07, 0.08, 0.09, 0.1,
];

const WORKBOOK_ROWS: Record<number, readonly (number | null)[]> = {
  1: GROUPS_1_TO_7,
  2: GROUPS_1_TO_7,
  3: GROUPS_1_TO_7,
  4: GROUPS_1_TO_7,
  5: GROUPS_1_TO_7,
  6: GROUPS_1_TO_7,
  7: GROUPS_1_TO_7,
  8: GROUPS_8_TO_10,
  9: GROUPS_8_TO_10,
  10: GROUPS_8_TO_10,
};

/** HLOOKUP(filmTotal, Preferences!F46:R56, group + 1, TRUE), with blanks as 0. */
function workbookRate(group: number, filmTotal: number): number {
  const row = WORKBOOK_ROWS[group];
  if (!row || !(filmTotal > 0)) return 0;
  let index = -1;
  for (let i = 0; i < WORKBOOK_THRESHOLDS.length; i++) {
    if (filmTotal >= WORKBOOK_THRESHOLDS[i]) index = i;
  }
  if (index < 0) return 0;
  return row[index] ?? 0;
}

const GROUP_1_TO_7_BOUNDARIES: Array<[number, number]> = [
  [0.01, 0],
  [499.99, 0],
  [500, 0],
  [999.99, 0],
  [1000, 0],
  [1499.99, 0],
  [1500, 0.02],
  [1999.99, 0.02],
  [2000, 0.05],
  [2499.99, 0.05],
  [2500, 0.07],
  [2999.99, 0.07],
  [3000, 0.09],
  [3999.99, 0.09],
  [4000, 0.12],
  [4999.99, 0.12],
  [5000, 0.14],
  [7499.99, 0.14],
  [7500, 0.15],
  [9999.99, 0.15],
  [10000, 0.16],
  [19999.99, 0.16],
  [20000, 0.17],
  [49999.99, 0.17],
  [50000, 0.17],
  [80000, 0.17],
];

const GROUP_8_TO_10_BOUNDARIES: Array<[number, number]> = [
  [0.01, 0],
  [499.99, 0],
  [500, 0],
  [1499.99, 0],
  [1500, 0],
  [2499.99, 0],
  [2500, 0],
  [2999.99, 0],
  [3000, 0.02],
  [3999.99, 0.02],
  [4000, 0.04],
  [4999.99, 0.04],
  [5000, 0.06],
  [7499.99, 0.06],
  [7500, 0.07],
  [9999.99, 0.07],
  [10000, 0.08],
  [19999.99, 0.08],
  [20000, 0.09],
  [49999.99, 0.09],
  [50000, 0.1],
  [80000, 0.1],
];

describe("V-10.9 bulk discount table", () => {
  it("keeps every Preferences!F46:R56 cell", () => {
    expect([...BULK_DISCOUNT_THRESHOLDS]).toEqual([...WORKBOOK_THRESHOLDS]);
    for (let group = 1; group <= 10; group++) {
      expect(BULK_DISCOUNT_RATES[group]).toEqual(WORKBOOK_ROWS[group]);
    }
  });

  it("matches the workbook HLOOKUP at every tier boundary", () => {
    for (const group of [1, 2, 3, 4, 5, 6, 7]) {
      for (const [amount, rate] of GROUP_1_TO_7_BOUNDARIES) {
        expect(workbookRate(group, amount)).toBe(rate);
        expect(bulkDiscountRate(group, amount)).toBe(rate);
      }
    }
    for (const group of [8, 9, 10]) {
      for (const [amount, rate] of GROUP_8_TO_10_BOUNDARIES) {
        expect(workbookRate(group, amount)).toBe(rate);
        expect(bulkDiscountRate(group, amount)).toBe(rate);
      }
    }
  });

  it("steps each threshold column for groups 1–7 and 8–10", () => {
    for (let i = 0; i < WORKBOOK_THRESHOLDS.length; i++) {
      const at = WORKBOOK_THRESHOLDS[i];
      const below = at === 0 ? 0.01 : at - 0.01;
      for (const group of [1, 7, 8, 10]) {
        expect(bulkDiscountRate(group, at)).toBe(workbookRate(group, at));
        expect(bulkDiscountRate(group, below)).toBe(workbookRate(group, below));
        if (i + 1 < WORKBOOK_THRESHOLDS.length) {
          const next = WORKBOOK_THRESHOLDS[i + 1];
          expect(bulkDiscountRate(group, next - 0.01)).toBe(workbookRate(group, next - 0.01));
        }
      }
    }
  });

  it("does not use a group outside 1–10", () => {
    expect(bulkDiscountRate(0, 20000)).toBe(0);
    expect(bulkDiscountRate(11, 50000)).toBe(0);
    expect(bulkDiscountRate(2, 0)).toBe(0);
    expect(bulkDiscountRate(2, -100)).toBe(0);
  });
});

describe("list price includes the bulk discount", () => {
  it("prices 148 sf of Silver Sparkle Elegant Frost like the sheet's Other line", () => {
    // Group 2 sell rate. 148 × 17.2834 = $2,557.9432, displayed $2,557.94.
    // Film total is in the $2,500 tier, group 2 rate 7%.
    // 7% × $2,557.9432 = $179.056, displayed Other −$179.06.
    // Net $2,378.887 rounds to list $2,378.89. The 4% fee is not added.
    const sell = SELL_PER_SF_BY_GROUP[2];
    const sf = 148;
    const film = sell * sf;
    expect(roundMoney(film)).toBe(2557.94);
    expect(roundMoney(film * 0.07)).toBe(179.06);
    const result = priceJob({
      rate: 0.07,
      charged: 2378.89,
      lines: [{ sellPerSf: sell, sf, pricingGroup: 2 }],
    });
    expect(result.listBreakdown).toMatchObject({
      catalogFilm: 2557.94,
      removal: 0,
      frenchPanes: 0,
      cBond: 0,
      bulkDiscountBase: 2557.94,
      highestPricingGroup: 2,
      bulkDiscountThreshold: 2500,
      bulkDiscountRate: 0.07,
      bulkDiscount: 179.06,
    });
    expect(result.listPrice).toBe(2378.89);
    expect(result.listPrice).not.toBeCloseTo(film * (1 + EXCLUDED_FEE_RATE), 2);
    expect(result.lineAmounts[0]).toBeCloseTo(film, 6);
    expect(result.status).toBe("ok");
    expect(result.commission).toBe(roundMoney(0.07 * 2378.89));
  });

  it("applies the rate to the whole job using the highest pricing group", () => {
    const result = priceJob({
      rate: 0.15,
      charged: 3840,
      lines: [
        { sellPerSf: 20, sf: 100, pricingGroup: 2 },
        { sellPerSf: 20, sf: 100, pricingGroup: 8 },
      ],
    });
    // $4,000 film total. Group 2 would be 12%. Group 8, the higher group, is 4%.
    expect(result.listBreakdown?.highestPricingGroup).toBe(8);
    expect(result.listBreakdown?.bulkDiscountRate).toBe(0.04);
    expect(result.listBreakdown?.bulkDiscount).toBe(160);
    expect(result.listPrice).toBe(3840);
    expect(result.lineAmounts).toEqual([2000, 2000]);
  });

  it("includes removal and French panes in the discount base and leaves C-Bond out", () => {
    const removal = priceJob({
      rate: 0.15,
      charged: 1,
      lines: [{ sellPerSf: 20, sf: 100, pricingGroup: 1, removal: true }],
    });
    // Base $2,125. Still the $2,000 tier at 5%. 5% of $2,125 is $106.25.
    expect(removal.listBreakdown?.bulkDiscountBase).toBe(2125);
    expect(removal.listBreakdown?.bulkDiscountRate).toBe(0.05);
    expect(removal.listBreakdown?.bulkDiscount).toBe(106.25);
    expect(removal.listPrice).toBe(2018.75);

    const french = priceJob({
      rate: 0.15,
      charged: 1,
      frenchPanes: 2,
      lines: [{ sellPerSf: 20, sf: 100, pricingGroup: 1 }],
    });
    // Base $2,006. 5% is $100.30. List $1,905.70. French panes are inside the percent.
    expect(french.listBreakdown?.bulkDiscountBase).toBe(2006);
    expect(french.listBreakdown?.frenchPanes).toBe(6);
    expect(french.listBreakdown?.bulkDiscount).toBe(100.3);
    expect(french.listPrice).toBe(1905.7);

    const cBond = priceJob({
      rate: 0.15,
      charged: 1,
      lines: [{ sellPerSf: 20, sf: 100, pricingGroup: 1, cBond: true }],
    });
    // C-Bond $125 is after the percent. Base stays $2,000, discount $100, list $2,025.
    expect(cBond.listBreakdown?.bulkDiscountBase).toBe(2000);
    expect(cBond.listBreakdown?.cBond).toBe(125);
    expect(cBond.listBreakdown?.bulkDiscount).toBe(100);
    expect(cBond.listPrice).toBe(2025);
  });

  it("keeps the $50,000 rate on the whole film total", () => {
    const result = priceJob({
      rate: 0.15,
      charged: 1,
      lines: [{ sellPerSf: 60, sf: 1000, pricingGroup: 1 }],
    });
    expect(result.listBreakdown?.bulkDiscountRate).toBe(0.17);
    expect(result.listBreakdown?.bulkDiscountThreshold).toBe(50000);
    expect(result.listBreakdown?.bulkDiscount).toBe(10200);
    expect(result.listPrice).toBe(49800);
  });

  it("charges group 7 and group 8 differently at $3,000", () => {
    const group7 = priceJob({
      rate: 0.15,
      charged: 1,
      lines: [{ sellPerSf: 30, sf: 100, pricingGroup: 7 }],
    });
    const group8 = priceJob({
      rate: 0.15,
      charged: 1,
      lines: [{ sellPerSf: 30, sf: 100, pricingGroup: 8 }],
    });
    expect(group7.listBreakdown?.bulkDiscountRate).toBe(0.09);
    expect(group7.listPrice).toBe(2730);
    expect(group8.listBreakdown?.bulkDiscountRate).toBe(0.02);
    expect(group8.listPrice).toBe(2940);
  });

  it("leaves a list override alone and does not add the 4% fee", () => {
    const result = priceJob({
      rate: 0.15,
      charged: 5000,
      listOverride: 5000,
      lines: [{ sellPerSf: 20, sf: 100, pricingGroup: 1 }],
    });
    expect(result.usedOverride).toBe(true);
    expect(result.listPrice).toBe(5000);
    expect(result.listBreakdown).toBeNull();
  });

  it("does not guess a pricing group once the two schedules disagree", () => {
    const missing = priceJob({
      rate: 0.15,
      charged: 2000,
      lines: [{ sellPerSf: 20, sf: 100 }],
    });
    expect(missing.listPrice).toBeNull();
    expect(missing.listVerified).toBe(false);
    expect(missing.listBreakdown).toBeNull();
    expect(missing.status).toBe("list_not_verified");
    expect(missing.commission).toBe(300);
    expect(missing.reasons.join(" ")).toMatch(/Pricing group is missing/);

    const underFirstTier = priceJob({
      rate: 0.05,
      charged: 162.02,
      lines: [{ sellPerSf: SELL_PER_SF_BY_GROUP[1], sf: 10 }],
    });
    expect(underFirstTier.listVerified).toBe(true);
    expect(underFirstTier.listBreakdown?.bulkDiscountRate).toBe(0);
    expect(underFirstTier.listPrice).toBe(roundMoney(SELL_PER_SF_BY_GROUP[1] * 10));

    const explicit = priceJob({
      rate: 0.15,
      charged: 1,
      lines: [{ sellPerSf: SELL_PER_SF_BY_GROUP[2], sf: 200, pricingGroup: 8 }],
    });
    // The sheet uses the pricing group, not the sell rate. Group 8 at about $3,456.68 is 2%.
    expect(explicit.listBreakdown?.highestPricingGroup).toBe(8);
    expect(explicit.listBreakdown?.bulkDiscountRate).toBe(0.02);
  });
});
