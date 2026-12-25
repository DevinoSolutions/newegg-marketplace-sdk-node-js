import type {
  VolumeDiscountRepriceInput,
  VolumeDiscountRepricePlan,
  VolumeDiscountRepriceStep,
  VolumeDiscountTier,
  VolumeDiscountTierSnapshot,
} from "../types.js";
import { NeweggValidationError, type NeweggValidationIssue } from "../errors/index.js";
import {
  VOLUME_DISCOUNT_MAX_QUANTITY,
  VOLUME_DISCOUNT_MAX_TIERS,
  VOLUME_DISCOUNT_MIN_QUANTITY,
  VOLUME_DISCOUNT_PROPAGATION_MINUTES,
} from "./constants.js";

const roundToCent = (value: number): number => Math.round(value * 100) / 100;

function normalizeTiers(
  tiers: ReadonlyArray<VolumeDiscountTier | VolumeDiscountTierSnapshot>,
): VolumeDiscountTier[] {
  return tiers.map((tier) => ({
    quantity: tier.quantity,
    sellingPrice: roundToCent(tier.sellingPrice),
    freeShipping: tier.freeShipping ?? false,
  }));
}

function sameTiers(a: VolumeDiscountTier[], b: VolumeDiscountTier[]): boolean {
  return (
    a.length === b.length &&
    a.every((tier, i) => {
      const other = b[i];
      return (
        other !== undefined &&
        tier.quantity === other.quantity &&
        tier.sellingPrice === other.sellingPrice &&
        tier.freeShipping === other.freeShipping
      );
    })
  );
}

function validate(input: VolumeDiscountRepriceInput, newTiers: VolumeDiscountTier[]): void {
  const issues: NeweggValidationIssue[] = [];
  for (const [path, value] of [
    ["oldPrice", input.oldPrice],
    ["newPrice", input.newPrice],
  ] as const) {
    if (!Number.isFinite(value) || roundToCent(value) <= 0) {
      issues.push({ path, message: "Must be a finite price above 0.00." });
    }
  }
  if (newTiers.length > VOLUME_DISCOUNT_MAX_TIERS) {
    issues.push({
      path: "newTiers",
      message: `At most ${VOLUME_DISCOUNT_MAX_TIERS} tiers are allowed (got ${newTiers.length}).`,
    });
  }
  newTiers.forEach((tier, t) => {
    if (
      !Number.isInteger(tier.quantity) ||
      tier.quantity < VOLUME_DISCOUNT_MIN_QUANTITY ||
      tier.quantity > VOLUME_DISCOUNT_MAX_QUANTITY
    ) {
      issues.push({
        path: `newTiers.${t}.quantity`,
        message: `Must be an integer from ${VOLUME_DISCOUNT_MIN_QUANTITY} to ${VOLUME_DISCOUNT_MAX_QUANTITY}.`,
      });
    }
    if (!Number.isFinite(tier.sellingPrice) || tier.sellingPrice <= 0) {
      issues.push({ path: `newTiers.${t}.sellingPrice`, message: "Must be a price above 0.00." });
    }
    const previous = newTiers[t - 1];
    if (previous === undefined) return;
    if (tier.quantity <= previous.quantity) {
      issues.push({
        path: `newTiers.${t}.quantity`,
        message: `Tier quantities must be strictly ascending (${tier.quantity} <= ${previous.quantity}).`,
      });
    }
    if (tier.sellingPrice >= previous.sellingPrice) {
      issues.push({
        path: `newTiers.${t}.sellingPrice`,
        message: `Tier prices must be strictly descending (${tier.sellingPrice} >= ${previous.sellingPrice}).`,
      });
    }
  });
  const first = newTiers[0];
  if (first !== undefined && first.sellingPrice >= roundToCent(input.newPrice)) {
    issues.push({
      path: "newTiers.0.sellingPrice",
      message:
        `Tier 1 (${first.sellingPrice}) must be strictly below the new selling price ` +
        `(${roundToCent(input.newPrice)}); Newegg refuses it with CT062 otherwise.`,
    });
  }
  if (issues.length > 0) {
    throw new NeweggValidationError("Invalid volume-discount reprice input.", issues);
  }
}

/**
 * Plans the safe order of writes for changing an item's selling price together with its volume
 * discount (contracts §22.6). Pure: no network, no clock, input untouched.
 *
 * - Price CUT: tiers (or the removal) FIRST. While the item still has its old first tier, a price at
 *   or below it is refused with CT065, so when that can happen the plan inserts a wait of about
 *   11-16 minutes (the lag before a tier write is readable) between the tier step and the price.
 * - Price RAISE: price FIRST, then the tiers. The old tiers stay valid under a higher price, and new
 *   tiers are checked against the price already live (CT062).
 * - Price unchanged: only the tier step, if the tiers differ.
 *
 * `newTiers` must already satisfy the tier rules (1-3 tiers, ascending quantities from 2,
 * descending prices, tier 1 strictly below `newPrice`); otherwise a `NeweggValidationError` is
 * thrown, e.g. a cut that would leave the unchanged old tiers at or above the new price. A removal
 * step is EXPERIMENTAL (see `volumeDiscounts.remove`).
 */
export function planVolumeDiscountReprice(
  input: VolumeDiscountRepriceInput,
): VolumeDiscountRepricePlan {
  const newTiers = normalizeTiers(input.newTiers);
  validate(input, newTiers);
  const oldTiers = normalizeTiers(input.oldTiers);
  const oldPrice = roundToCent(input.oldPrice);
  const newPrice = roundToCent(input.newPrice);
  const direction = newPrice < oldPrice ? "cut" : newPrice > oldPrice ? "raise" : "unchanged";
  const warnings: string[] = [];

  const hadDiscount = oldTiers.length > 0;
  const tiersChange = !sameTiers(oldTiers, newTiers);
  let tierStep: VolumeDiscountRepriceStep | undefined;
  if (tiersChange && newTiers.length > 0) {
    tierStep = {
      action: "writeTiers",
      tiers: newTiers,
      note: "volumeDiscounts.update replaces the item's whole discount with these tiers.",
    };
  } else if (tiersChange) {
    tierStep = {
      action: "removeTiers",
      note: "EXPERIMENTAL: volumeDiscounts.remove clears every tier (VolumeActivation False, not yet live-verified).",
    };
  }
  const priceStep = (note: string): VolumeDiscountRepriceStep => ({
    action: "writePrice",
    price: newPrice,
    note,
  });

  const steps: VolumeDiscountRepriceStep[] = [];
  if (direction === "raise") {
    const first = newTiers[0];
    const tiersNeedNewPrice =
      tierStep?.action === "writeTiers" && first !== undefined && first.sellingPrice >= oldPrice;
    steps.push(
      priceStep(
        tiersNeedNewPrice
          ? "Write the price first and confirm it is live before the tiers: a new tier at or above the old price is refused with CT062 until then."
          : "Raise first: the old tiers stay valid under a higher price.",
      ),
    );
    if (tiersNeedNewPrice) {
      warnings.push(
        "A new tier is not below the OLD price, so the price write must be live (read it back with pricing.get) before the tier write, or Newegg refuses the tiers with CT062.",
      );
    }
    if (tierStep) steps.push(tierStep);
  } else {
    if (tierStep) steps.push(tierStep);
    const oldTop = oldTiers[0];
    const priceBlocked = hadDiscount && oldTop !== undefined && newPrice <= oldTop.sellingPrice;
    if (direction === "cut" && tierStep && priceBlocked) {
      steps.push({
        action: "waitForTiersLive",
        minMinutes: VOLUME_DISCOUNT_PROPAGATION_MINUTES.min,
        maxMinutes: VOLUME_DISCOUNT_PROPAGATION_MINUTES.max,
        note:
          `The new price (${newPrice}) is at or below the old first tier (${oldTop?.sellingPrice}); ` +
          "Newegg refuses it with CT065 until the tier change is live. Poll volumeDiscounts.tryGet " +
          "until it returns the new tiers (or undefined after a removal), then write the price.",
      });
    }
    if (direction === "cut") {
      steps.push(
        priceStep(
          tierStep
            ? "Cut last: the tiers are already live, so the new price sits above tier 1."
            : "No tier change is needed: the new price stays above the existing tier 1.",
        ),
      );
    }
  }
  return { direction, steps, warnings };
}
