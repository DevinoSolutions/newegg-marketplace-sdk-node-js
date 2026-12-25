import { describe, expect, it } from "vitest";
import { NeweggValidationError, planVolumeDiscountReprice } from "../src/index.js";
import type { VolumeDiscountTier } from "../src/index.js";

// All prices and quantities here are fictional.
const OLD_TIERS: VolumeDiscountTier[] = [
  { quantity: 5, sellingPrice: 90 },
  { quantity: 10, sellingPrice: 85 },
];

function actions(plan: ReturnType<typeof planVolumeDiscountReprice>): string[] {
  return plan.steps.map((s) => s.action);
}

describe("planVolumeDiscountReprice - price cut (tiers first, CT065)", () => {
  it("writes tiers, waits for them to go live, then writes the price", () => {
    const plan = planVolumeDiscountReprice({
      oldPrice: 100,
      oldTiers: OLD_TIERS,
      newPrice: 80,
      newTiers: [
        { quantity: 5, sellingPrice: 70 },
        { quantity: 10, sellingPrice: 65 },
      ],
    });
    expect(plan.direction).toBe("cut");
    expect(actions(plan)).toEqual(["writeTiers", "waitForTiersLive", "writePrice"]);
    const wait = plan.steps[1];
    expect(wait).toMatchObject({ action: "waitForTiersLive", minMinutes: 11, maxMinutes: 16 });
    expect(wait && "note" in wait ? wait.note : "").toContain("CT065");
    expect(plan.steps[2]).toMatchObject({ action: "writePrice", price: 80 });
  });

  it("carries the new tiers (cent-rounded) on the writeTiers step", () => {
    const plan = planVolumeDiscountReprice({
      oldPrice: 100,
      oldTiers: OLD_TIERS,
      newPrice: 80,
      newTiers: [{ quantity: 3, sellingPrice: 70.004, freeShipping: true }],
    });
    expect(plan.steps[0]).toMatchObject({
      action: "writeTiers",
      tiers: [{ quantity: 3, sellingPrice: 70, freeShipping: true }],
    });
  });

  it("skips the wait when the new price stays above the existing first tier", () => {
    const plan = planVolumeDiscountReprice({
      oldPrice: 100,
      oldTiers: OLD_TIERS,
      newPrice: 95,
      newTiers: [{ quantity: 5, sellingPrice: 80 }],
    });
    expect(plan.direction).toBe("cut");
    expect(actions(plan)).toEqual(["writeTiers", "writePrice"]);
  });

  it("treats a new price equal to the existing first tier as blocked (regular must exceed tier 1)", () => {
    const plan = planVolumeDiscountReprice({
      oldPrice: 100,
      oldTiers: OLD_TIERS,
      newPrice: 90,
      newTiers: [{ quantity: 5, sellingPrice: 80 }],
    });
    expect(actions(plan)).toEqual(["writeTiers", "waitForTiersLive", "writePrice"]);
  });

  it("with unchanged tiers and a price above tier 1 is just the price step", () => {
    const plan = planVolumeDiscountReprice({
      oldPrice: 100,
      oldTiers: OLD_TIERS,
      newPrice: 95,
      newTiers: OLD_TIERS,
    });
    expect(actions(plan)).toEqual(["writePrice"]);
  });

  it("with unchanged tiers and a price at/below tier 1 is rejected (new tiers must sit below the new price)", () => {
    expect(() =>
      planVolumeDiscountReprice({
        oldPrice: 100,
        oldTiers: OLD_TIERS,
        newPrice: 88,
        newTiers: OLD_TIERS,
      }),
    ).toThrow(NeweggValidationError);
  });

  it("with no existing discount there is nothing for CT065 to block, so no wait", () => {
    const plan = planVolumeDiscountReprice({
      oldPrice: 100,
      oldTiers: [],
      newPrice: 80,
      newTiers: [{ quantity: 5, sellingPrice: 70 }],
    });
    expect(actions(plan)).toEqual(["writeTiers", "writePrice"]);
  });

  it("removing the discount first, then waiting, then cutting the price below the old tier 1", () => {
    const plan = planVolumeDiscountReprice({
      oldPrice: 100,
      oldTiers: OLD_TIERS,
      newPrice: 80,
      newTiers: [],
    });
    expect(actions(plan)).toEqual(["removeTiers", "waitForTiersLive", "writePrice"]);
    const wait = plan.steps[1];
    expect(wait && "note" in wait ? wait.note : "").toMatch(/tryGet/);
  });

  it("removing the discount with a cut that stays above tier 1 needs no wait", () => {
    const plan = planVolumeDiscountReprice({
      oldPrice: 100,
      oldTiers: OLD_TIERS,
      newPrice: 95,
      newTiers: [],
    });
    expect(actions(plan)).toEqual(["removeTiers", "writePrice"]);
  });
});

describe("planVolumeDiscountReprice - price raise (price first)", () => {
  it("writes the price, then the tiers", () => {
    const plan = planVolumeDiscountReprice({
      oldPrice: 100,
      oldTiers: OLD_TIERS,
      newPrice: 120,
      newTiers: [
        { quantity: 5, sellingPrice: 108 },
        { quantity: 10, sellingPrice: 102 },
      ],
    });
    expect(plan.direction).toBe("raise");
    expect(actions(plan)).toEqual(["writePrice", "writeTiers"]);
    expect(plan.steps[0]).toMatchObject({ action: "writePrice", price: 120 });
  });

  it("flags that the price must be live first when a new tier is not below the old price", () => {
    const plan = planVolumeDiscountReprice({
      oldPrice: 100,
      oldTiers: OLD_TIERS,
      newPrice: 120,
      newTiers: [{ quantity: 5, sellingPrice: 105 }],
    });
    const step = plan.steps[0];
    expect(step && "note" in step ? step.note : "").toContain("CT062");
    expect(plan.warnings.join(" ")).toContain("CT062");
  });

  it("does not warn when every new tier is still below the old price", () => {
    const plan = planVolumeDiscountReprice({
      oldPrice: 100,
      oldTiers: OLD_TIERS,
      newPrice: 120,
      newTiers: [{ quantity: 5, sellingPrice: 95 }],
    });
    expect(plan.warnings.join(" ")).not.toContain("CT062");
  });

  it("with unchanged tiers is just the price step", () => {
    const plan = planVolumeDiscountReprice({
      oldPrice: 100,
      oldTiers: OLD_TIERS,
      newPrice: 110,
      newTiers: OLD_TIERS,
    });
    expect(actions(plan)).toEqual(["writePrice"]);
  });

  it("writes the price then removes the discount", () => {
    const plan = planVolumeDiscountReprice({
      oldPrice: 100,
      oldTiers: OLD_TIERS,
      newPrice: 110,
      newTiers: [],
    });
    expect(actions(plan)).toEqual(["writePrice", "removeTiers"]);
  });

  it("never needs a wait on a raise", () => {
    const plan = planVolumeDiscountReprice({
      oldPrice: 100,
      oldTiers: OLD_TIERS,
      newPrice: 500,
      newTiers: [{ quantity: 2, sellingPrice: 450 }],
    });
    expect(actions(plan)).not.toContain("waitForTiersLive");
  });
});

describe("planVolumeDiscountReprice - price unchanged and no-ops", () => {
  it("only rewrites the tiers", () => {
    const plan = planVolumeDiscountReprice({
      oldPrice: 100,
      oldTiers: OLD_TIERS,
      newPrice: 100,
      newTiers: [{ quantity: 4, sellingPrice: 88 }],
    });
    expect(plan.direction).toBe("unchanged");
    expect(actions(plan)).toEqual(["writeTiers"]);
  });

  it("removes the discount when the price is unchanged and no tiers are wanted", () => {
    const plan = planVolumeDiscountReprice({
      oldPrice: 100,
      oldTiers: OLD_TIERS,
      newPrice: 100,
      newTiers: [],
    });
    expect(actions(plan)).toEqual(["removeTiers"]);
  });

  it("returns no steps when nothing changes", () => {
    const plan = planVolumeDiscountReprice({
      oldPrice: 100,
      oldTiers: OLD_TIERS,
      newPrice: 100,
      newTiers: OLD_TIERS,
    });
    expect(plan.steps).toEqual([]);
  });

  it("returns no steps when there is no discount before or after and the price is unchanged", () => {
    const plan = planVolumeDiscountReprice({
      oldPrice: 100,
      oldTiers: [],
      newPrice: 100,
      newTiers: [],
    });
    expect(plan.steps).toEqual([]);
  });

  it("treats prices equal after cent rounding as unchanged", () => {
    const plan = planVolumeDiscountReprice({
      oldPrice: 100.004,
      oldTiers: [],
      newPrice: 100,
      newTiers: [],
    });
    expect(plan.direction).toBe("unchanged");
  });

  it("treats snapshot-shaped old tiers (with priority) as the same set", () => {
    const plan = planVolumeDiscountReprice({
      oldPrice: 100,
      oldTiers: [
        { priority: 1, quantity: 5, sellingPrice: 90, freeShipping: false },
        { priority: 2, quantity: 10, sellingPrice: 85, freeShipping: false },
      ],
      newPrice: 100,
      newTiers: OLD_TIERS,
    });
    expect(plan.steps).toEqual([]);
  });
});

describe("planVolumeDiscountReprice - validation (no network, throws before planning)", () => {
  const bad: Array<[string, Parameters<typeof planVolumeDiscountReprice>[0]]> = [
    ["zero old price", { oldPrice: 0, oldTiers: [], newPrice: 10, newTiers: [] }],
    ["negative new price", { oldPrice: 10, oldTiers: [], newPrice: -1, newTiers: [] }],
    ["NaN new price", { oldPrice: 10, oldTiers: [], newPrice: Number.NaN, newTiers: [] }],
    [
      "four new tiers",
      {
        oldPrice: 100,
        oldTiers: [],
        newPrice: 100,
        newTiers: [
          { quantity: 2, sellingPrice: 9 },
          { quantity: 3, sellingPrice: 8 },
          { quantity: 4, sellingPrice: 7 },
          { quantity: 5, sellingPrice: 6 },
        ],
      },
    ],
    [
      "new tier quantity 1",
      { oldPrice: 100, oldTiers: [], newPrice: 100, newTiers: [{ quantity: 1, sellingPrice: 9 }] },
    ],
    [
      "non-ascending new quantities",
      {
        oldPrice: 100,
        oldTiers: [],
        newPrice: 100,
        newTiers: [
          { quantity: 10, sellingPrice: 9 },
          { quantity: 5, sellingPrice: 8 },
        ],
      },
    ],
    [
      "non-descending new prices",
      {
        oldPrice: 100,
        oldTiers: [],
        newPrice: 100,
        newTiers: [
          { quantity: 5, sellingPrice: 9 },
          { quantity: 10, sellingPrice: 9 },
        ],
      },
    ],
    [
      "new tier 1 not below the new price",
      { oldPrice: 100, oldTiers: [], newPrice: 50, newTiers: [{ quantity: 5, sellingPrice: 50 }] },
    ],
  ];
  for (const [label, input] of bad) {
    it(`rejects ${label}`, () => {
      expect(() => planVolumeDiscountReprice(input)).toThrow(NeweggValidationError);
    });
  }

  it("does not mutate its input", () => {
    const oldTiers = OLD_TIERS.map((t) => ({ ...t }));
    const newTiers = [{ quantity: 5, sellingPrice: 70 }];
    const snapshot = JSON.stringify({ oldTiers, newTiers });
    planVolumeDiscountReprice({ oldPrice: 100, oldTiers, newPrice: 80, newTiers });
    expect(JSON.stringify({ oldTiers, newTiers })).toBe(snapshot);
  });
});
