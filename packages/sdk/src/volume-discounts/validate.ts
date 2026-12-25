import { z } from "zod";
import type {
  NormalizedVolumeDiscountRemoval,
  NormalizedVolumeDiscountUpdate,
  VolumeDiscountRemovalOrNormalized,
  VolumeDiscountUpdateOrNormalized,
} from "../types.js";
import { NeweggValidationError, type NeweggValidationIssue } from "../errors/index.js";
import { parseOrThrow } from "../inventory/validate.js";
import {
  SELLER_PART_NUMBER_MAX_LENGTH,
  VOLUME_DISCOUNT_MAX_QUANTITY,
  VOLUME_DISCOUNT_MAX_SELLING_PRICE,
  VOLUME_DISCOUNT_MAX_TIERS,
  VOLUME_DISCOUNT_MIN_QUANTITY,
} from "./constants.js";

const roundToCent = (value: number): number => Math.round(value * 100) / 100;

const tierSchema = z.strictObject({
  quantity: z.number().int().min(VOLUME_DISCOUNT_MIN_QUANTITY).max(VOLUME_DISCOUNT_MAX_QUANTITY),
  sellingPrice: z
    .number()
    .positive()
    .finite()
    .max(VOLUME_DISCOUNT_MAX_SELLING_PRICE)
    .refine((value) => roundToCent(value) > 0, { message: "Price rounds to 0.00." }),
  freeShipping: z.boolean().optional(),
});

const updateSchema = z
  .strictObject({
    neweggItemNumber: z.string().min(1).optional(),
    sellerPartNumber: z.string().min(1).max(SELLER_PART_NUMBER_MAX_LENGTH).optional(),
    tiers: z.array(tierSchema).min(1).max(VOLUME_DISCOUNT_MAX_TIERS),
  })
  .refine((v) => v.neweggItemNumber !== undefined || v.sellerPartNumber !== undefined, {
    message: "At least one identifier is required: neweggItemNumber or sellerPartNumber.",
  });

const updatesSchema = z.array(updateSchema).min(1);

/** Recovers a `VolumeDiscountUpdate` from a normalized item by dropping the `inputIndex` and tier
 * `priority` the strict schema would reject, so a preview's output round-trips. Genuine unknown
 * keys still fail. */
function stripNormalizedFields(item: VolumeDiscountUpdateOrNormalized): unknown {
  if (typeof item !== "object" || item === null) return item;
  const { inputIndex: _inputIndex, tiers, ...rest } = item as unknown as Record<string, unknown>;
  return {
    ...rest,
    tiers: Array.isArray(tiers)
      ? tiers.map((tier: unknown) => {
          if (typeof tier !== "object" || tier === null) return tier;
          const { priority: _priority, ...tierRest } = tier as Record<string, unknown>;
          return tierRest;
        })
      : tiers,
  };
}

/**
 * Validates and normalizes volume-discount updates (docs rules, contracts §22.2): 1-3 tiers,
 * quantities are integers >= 2 and strictly ascending, prices > 0 and strictly descending (after
 * rounding to the cent), at least one identifier, no duplicate item in one call.
 */
export function normalizeVolumeDiscountUpdates(
  inputs: VolumeDiscountUpdateOrNormalized[],
): NormalizedVolumeDiscountUpdate[] {
  const parsed = parseOrThrow(
    updatesSchema,
    inputs.map(stripNormalizedFields),
    "volumeDiscounts.update input validation failed.",
  );
  const issues: NeweggValidationIssue[] = [];
  const seen = new Map<string, number>();
  parsed.forEach((item, index) => {
    item.tiers.forEach((tier, t) => {
      if (t === 0) return;
      const previous = item.tiers[t - 1];
      if (previous === undefined) return;
      if (tier.quantity <= previous.quantity) {
        issues.push({
          path: `[${index}].tiers.${t}.quantity`,
          message: `Tier quantities must be strictly ascending (${tier.quantity} <= ${previous.quantity}).`,
          inputIndex: index,
        });
      }
      if (roundToCent(tier.sellingPrice) >= roundToCent(previous.sellingPrice)) {
        issues.push({
          path: `[${index}].tiers.${t}.sellingPrice`,
          message: `Tier prices must be strictly descending (${tier.sellingPrice} >= ${previous.sellingPrice}).`,
          inputIndex: index,
        });
      }
    });
    for (const key of [
      item.neweggItemNumber === undefined ? undefined : `n:${item.neweggItemNumber.toUpperCase()}`,
      item.sellerPartNumber === undefined ? undefined : `s:${item.sellerPartNumber.toUpperCase()}`,
    ]) {
      if (key === undefined) continue;
      const first = seen.get(key);
      if (first !== undefined && first !== index) {
        issues.push({
          path: `[${index}]`,
          message: `Duplicate item (first occurrence at index ${first}).`,
          inputIndex: index,
        });
      } else {
        seen.set(key, index);
      }
    }
  });
  if (issues.length > 0) {
    throw new NeweggValidationError("Invalid volume-discount input.", issues);
  }
  return parsed.map((item, inputIndex) => {
    const out: NormalizedVolumeDiscountUpdate = {
      inputIndex,
      tiers: item.tiers.map((tier, t) => ({
        priority: t + 1,
        quantity: tier.quantity,
        sellingPrice: roundToCent(tier.sellingPrice),
        freeShipping: tier.freeShipping ?? false,
      })),
    };
    if (item.neweggItemNumber !== undefined) out.neweggItemNumber = item.neweggItemNumber;
    if (item.sellerPartNumber !== undefined) out.sellerPartNumber = item.sellerPartNumber;
    return out;
  });
}

/** Non-blocking notes about rules only Newegg can check, shared by preview and update. */
export function volumeDiscountWarnings(items: NormalizedVolumeDiscountUpdate[]): string[] {
  const warnings = [
    "Each item's whole volume discount is replaced by the tiers given; a tier price must be below " +
      "the item's current selling price (Newegg rejects it with CT062 otherwise) and the first " +
      "tier quantity must not be below the item's minimum purchase quantity (CT058).",
    "An active Newegg promotion priced below tier 1 disables the volume discount for shoppers.",
  ];
  const mixed = items.filter((item) =>
    item.tiers.some((tier) => tier.freeShipping !== item.tiers[0]?.freeShipping),
  ).length;
  if (mixed > 0) {
    warnings.push(
      `${mixed} item(s) mix free and default shipping across tiers. The docs allow a tier's ` +
        "shipping only to match or beat the previous tier's for the buyer (Default/Free valid, " +
        "Default/Free/Default invalid), yet a live feed with Free then Default was accepted; " +
        "Newegg may reject a mixed set with CT063.",
    );
  }
  return warnings;
}

const removalSchema = z
  .strictObject({
    neweggItemNumber: z.string().min(1).optional(),
    sellerPartNumber: z.string().min(1).max(SELLER_PART_NUMBER_MAX_LENGTH).optional(),
  })
  .refine((v) => v.neweggItemNumber !== undefined || v.sellerPartNumber !== undefined, {
    message: "At least one identifier is required: neweggItemNumber or sellerPartNumber.",
  });

const removalsSchema = z.array(removalSchema).min(1);

/** Drops the `inputIndex` the strict schema would reject so a preview's output round-trips. */
function stripNormalizedRemovalFields(item: VolumeDiscountRemovalOrNormalized): unknown {
  if (typeof item !== "object" || item === null) return item;
  const { inputIndex: _inputIndex, ...rest } = item as unknown as Record<string, unknown>;
  return rest;
}

/**
 * Validates and normalizes volume-discount removals (contracts §22.5): at least one identifier per
 * item (seller part number <= 40 characters), no duplicate item in one call, unknown keys (such as
 * `tiers`) rejected.
 */
export function normalizeVolumeDiscountRemovals(
  inputs: VolumeDiscountRemovalOrNormalized[],
): NormalizedVolumeDiscountRemoval[] {
  const parsed = parseOrThrow(
    removalsSchema,
    inputs.map(stripNormalizedRemovalFields),
    "volumeDiscounts.remove input validation failed.",
  );
  const issues: NeweggValidationIssue[] = [];
  const seen = new Map<string, number>();
  parsed.forEach((item, index) => {
    for (const key of [
      item.neweggItemNumber === undefined ? undefined : `n:${item.neweggItemNumber.toUpperCase()}`,
      item.sellerPartNumber === undefined ? undefined : `s:${item.sellerPartNumber.toUpperCase()}`,
    ]) {
      if (key === undefined) continue;
      const first = seen.get(key);
      if (first !== undefined && first !== index) {
        issues.push({
          path: `[${index}]`,
          message: `Duplicate item (first occurrence at index ${first}).`,
          inputIndex: index,
        });
      } else {
        seen.set(key, index);
      }
    }
  });
  if (issues.length > 0) {
    throw new NeweggValidationError("Invalid volume-discount removal input.", issues);
  }
  return parsed.map((item, inputIndex) => {
    const out: NormalizedVolumeDiscountRemoval = { inputIndex };
    if (item.neweggItemNumber !== undefined) out.neweggItemNumber = item.neweggItemNumber;
    if (item.sellerPartNumber !== undefined) out.sellerPartNumber = item.sellerPartNumber;
    return out;
  });
}

/** Non-blocking notes for a removal, shared by preview and remove. */
export function volumeDiscountRemovalWarnings(items: NormalizedVolumeDiscountRemoval[]): string[] {
  const warnings = [
    "EXPERIMENTAL: removal sends VolumeActivation False through the VOLUME_DISCOUNT_DATA feed as the " +
      "official Volume Discount Feed page documents it; it has not been live-verified on Newegg.ca " +
      "(contracts §22.5). Poll the feed result and confirm with volumeDiscounts.tryGet.",
    "Removal clears EVERY tier of the item. Like a tier write it can take about 11-16 minutes to " +
      "become readable; a price cut below the old first tier is refused with CT065 until the removal " +
      "is live (see planVolumeDiscountReprice).",
  ];
  const onlyItemNumber = items.filter(
    (item) => item.neweggItemNumber !== undefined && item.sellerPartNumber === undefined,
  ).length;
  if (onlyItemNumber > 0) {
    warnings.push(
      `${onlyItemNumber} item(s) give only a neweggItemNumber. SellerPartNumber is listed as ` +
        "required in the feed page's attribute table although its examples omit it; supply both " +
        "identifiers if Newegg rejects the item.",
    );
  }
  return warnings;
}
