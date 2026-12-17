import type {
  InventoryUpdateStrategy,
  ItemIdentifier,
  NormalizedOfferUpdate,
  OfferField,
  OfferFields,
  OfferUpdate,
} from "../types.js";
import { NeweggValidationError, type NeweggValidationIssue } from "../errors/index.js";
import { INVENTORY_FEED_MAX_RECORDS } from "../feeds/constants.js";
import { offerUpdateSchema } from "../schemas/inputs.js";
import { OFFER_PRICE_COMPARE_EPSILON } from "./constants.js";

/** The fields of an update that are set, in a stable order. */
export function requestedFields(update: OfferUpdate): OfferFields {
  const fields: OfferFields = {};
  if (update.active !== undefined) fields.active = update.active;
  if (update.quantity !== undefined) fields.quantity = update.quantity;
  if (update.sellingPrice !== undefined) fields.sellingPrice = update.sellingPrice;
  return fields;
}

/**
 * Validates combined offer updates (schema + the app's `maxQuantity` policy) and returns them
 * normalized with their original input index. Throws {@link NeweggValidationError} listing every
 * issue with its path and `inputIndex`. Nothing is clamped or rounded.
 */
export function validateOfferUpdates(
  updates: OfferUpdate[],
  options: { maxQuantity?: number },
): NormalizedOfferUpdate[] {
  if (updates.length === 0) {
    throw new NeweggValidationError("Offer update validation failed.", [
      { path: "updates", message: "at least one offer update is required" },
    ]);
  }
  const issues: NeweggValidationIssue[] = [];
  const normalized: NormalizedOfferUpdate[] = [];
  updates.forEach((update, inputIndex) => {
    const result = offerUpdateSchema.safeParse(update);
    if (!result.success) {
      for (const issue of result.error.issues) {
        issues.push({ path: issue.path.join("."), message: issue.message, inputIndex });
      }
      return;
    }
    const value = result.data;
    if (
      options.maxQuantity !== undefined &&
      value.quantity !== undefined &&
      value.quantity > options.maxQuantity
    ) {
      issues.push({
        path: "quantity",
        message: `quantity ${value.quantity} exceeds configured maxQuantity ${options.maxQuantity}`,
        inputIndex,
      });
    }
    normalized.push({ ...value, inputIndex });
  });
  if (issues.length > 0) throw new NeweggValidationError("Offer update validation failed.", issues);
  return normalized;
}

function identifierKey(identifier: ItemIdentifier): string {
  return JSON.stringify([
    identifier.type,
    identifier.value,
    identifier.type === "upc" ? (identifier.condition ?? "") : "",
  ]);
}

interface DedupResult {
  deduped: NormalizedOfferUpdate[];
  report: Array<{ keptInputIndex: number; droppedInputIndexes: number[] }>;
  deduplicatedItemCount: number;
}

/**
 * Last-write-wins on the identifier (a later update REPLACES an earlier one for the same item, it
 * is not merged field by field), keeping first-seen order for stable chunking.
 */
export function dedupeOfferUpdates(updates: NormalizedOfferUpdate[]): DedupResult {
  const byKey = new Map<string, { kept: NormalizedOfferUpdate; dropped: number[] }>();
  const order: string[] = [];
  for (const update of updates) {
    const key = identifierKey(update.identifier);
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, { kept: update, dropped: [] });
      order.push(key);
    } else {
      existing.dropped.push(existing.kept.inputIndex);
      existing.kept = update;
    }
  }
  const deduped: NormalizedOfferUpdate[] = [];
  const report: DedupResult["report"] = [];
  let deduplicatedItemCount = 0;
  for (const key of order) {
    const entry = byKey.get(key);
    if (!entry) continue;
    deduped.push(entry.kept);
    if (entry.dropped.length > 0) {
      report.push({ keptInputIndex: entry.kept.inputIndex, droppedInputIndexes: entry.dropped });
      deduplicatedItemCount += entry.dropped.length;
    }
  }
  return { deduped, report, deduplicatedItemCount };
}

export interface OfferStrategyDecision {
  resolved: "direct" | "feed" | "mixed";
  direct: NormalizedOfferUpdate[];
  feed: NormalizedOfferUpdate[];
  plannedFeedCount: number;
  warnings: string[];
}

const isSellerPartNumber = (update: NormalizedOfferUpdate): boolean =>
  update.identifier.type === "sellerPartNumber";

/**
 * Splits a deduped set between the direct route and the feed route (ADR 0003). Explicit `feed`
 * with a non-sellerPartNumber identifier throws; `auto` sends the sellerPartNumber items to a feed
 * only above `autoFeedThreshold`. The direct route is capped at `directMaxItems` (SDK policy).
 */
export function decideOfferStrategy(
  deduped: NormalizedOfferUpdate[],
  options: { strategy: InventoryUpdateStrategy; autoFeedThreshold: number; directMaxItems: number },
): OfferStrategyDecision {
  let direct: NormalizedOfferUpdate[];
  let feed: NormalizedOfferUpdate[];
  const warnings: string[] = [];
  if (options.strategy === "direct") {
    direct = deduped;
    feed = [];
  } else if (options.strategy === "feed") {
    const nonSpn = deduped.filter((update) => !isSellerPartNumber(update));
    if (nonSpn.length > 0) {
      throw new NeweggValidationError(
        "Feed strategy requires sellerPartNumber identifiers.",
        nonSpn.map((update) => ({
          path: "identifier.type",
          message: "strategy 'feed' requires a sellerPartNumber identifier",
          inputIndex: update.inputIndex,
        })),
      );
    }
    direct = [];
    feed = deduped;
  } else if (deduped.length <= options.autoFeedThreshold) {
    direct = deduped;
    feed = [];
  } else {
    feed = deduped.filter(isSellerPartNumber);
    direct = deduped.filter((update) => !isSellerPartNumber(update));
    if (feed.length > 0 && direct.length > 0) {
      warnings.push(
        `${direct.length} item(s) without a sellerPartNumber will be updated directly instead of via feed`,
      );
    }
  }
  if (direct.length > options.directMaxItems) {
    throw new NeweggValidationError("Offer update validation failed.", [
      {
        path: "updates",
        message:
          `at most ${options.directMaxItems} offer updates per call on the direct route ` +
          `(one request each); use strategy 'feed' for more`,
      },
    ]);
  }
  const resolved = feed.length > 0 ? (direct.length > 0 ? "mixed" : "feed") : "direct";
  const plannedFeedCount =
    feed.length === 0 ? 0 : Math.ceil(feed.length / INVENTORY_FEED_MAX_RECORDS);
  return { resolved, direct, feed, plannedFeedCount, warnings };
}

/**
 * Offline warnings for the traps Newegg.ca sets around a combined update (contracts §6.4). Pure:
 * they depend only on the requested fields, never on the item's current state.
 */
export function offerUpdateWarnings(updates: NormalizedOfferUpdate[]): string[] {
  const label = (update: NormalizedOfferUpdate): string =>
    update.identifier.type === "sellerPartNumber"
      ? update.identifier.value
      : `input ${update.inputIndex}`;
  const warnings: string[] = [];
  for (const update of updates) {
    if (update.active === true && update.quantity === undefined) {
      warnings.push(
        `Item ${label(update)}: activation without a quantity in the same update. An item that ` +
          "Newegg auto-deactivated after 3 days out of stock is refused with CT045 unless a " +
          "positive quantity is sent in the same submission; add `quantity`.",
      );
    }
    if (update.active === true && update.quantity === 0) {
      warnings.push(
        `Item ${label(update)}: activating with quantity 0 is refused with CT045 for items that ` +
          "were auto-deactivated after 3 days out of stock.",
      );
    }
    if (
      update.active === false &&
      (update.quantity !== undefined || update.sellingPrice !== undefined)
    ) {
      warnings.push(
        `Item ${label(update)}: Newegg disregards quantity and price updates for deactivated ` +
          "items; deactivate in a separate update if you need the other fields to apply.",
      );
    }
    if (
      update.active === undefined &&
      (update.quantity !== undefined || update.sellingPrice !== undefined)
    ) {
      warnings.push(
        `Item ${label(update)}: without \`active\`, a deactivated item silently ignores the ` +
          "update while Newegg reports success (contracts §6.2); the read-back will show it.",
      );
    }
  }
  const priced = updates.filter((update) => update.sellingPrice !== undefined).length;
  if (priced > 0) {
    warnings.push(
      `${priced} update(s) set a price. A change of about 20% or more is rejected through the API ` +
        "(NeweggPriceChangeLimitError: CT104 / CT114 / PDR-0016) and needs the Seller Portal or " +
        "smaller steps; the current price is not known offline.",
    );
  }
  return warnings;
}

/** Fields whose observed value does not confirm the requested one. */
export function offerMismatches(requested: OfferFields, observed: OfferFields): OfferField[] {
  const out: OfferField[] = [];
  if (requested.active !== undefined && observed.active !== requested.active) out.push("active");
  if (requested.quantity !== undefined && observed.quantity !== requested.quantity) {
    out.push("quantity");
  }
  if (
    requested.sellingPrice !== undefined &&
    (observed.sellingPrice === undefined ||
      Math.abs(observed.sellingPrice - requested.sellingPrice) >= OFFER_PRICE_COMPARE_EPSILON)
  ) {
    out.push("sellingPrice");
  }
  return out;
}
