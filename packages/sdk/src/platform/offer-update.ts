/**
 * Per-marketplace support and wire shape of the combined offer update (contracts §6.4).
 *
 * Newegg.ca and Neweggbusiness.com share the `inventoryandprice` PUT, which takes `Active`,
 * `Inventory` and `SellingPrice` in ONE body. The US marketplace has no such endpoint (inventory
 * and price are separate operations there and `Active` lives in the price rows), so it fails with
 * the existing unsupported-operation error instead of guessing a wire shape (ADR 0002). Keeping
 * that here means the API layer has no per-marketplace `if`s.
 */
import type { NeweggMarketplace, NormalizedOfferUpdate } from "../types.js";
import type { RequestSpec } from "./types.js";
import { UnsupportedMarketplaceOperationError } from "../errors/index.js";
import { conditionToCode } from "../schemas/condition.js";
import { identifierTypeCode } from "./normalize.js";

export interface OfferUpdatePlatform {
  readonly marketplace: NeweggMarketplace;
  readonly supported: boolean;
}

/** Returns the combined-offer-update platform data for a marketplace. */
export function getOfferUpdatePlatform(marketplace: NeweggMarketplace): OfferUpdatePlatform {
  return { marketplace, supported: marketplace !== "us" };
}

/** Throws {@link UnsupportedMarketplaceOperationError} when the combined update is not offered. */
export function assertOfferUpdateSupported(platform: OfferUpdatePlatform): void {
  if (platform.supported) return;
  throw new UnsupportedMarketplaceOperationError(
    `The combined offer update (Active + Inventory + SellingPrice in one request) exists on ` +
      `Newegg.ca and Newegg Business only; the ${platform.marketplace} marketplace is not supported ` +
      `(use inventory.updateMany and pricing.update there).`,
  );
}

/**
 * The single direct request for one offer update: `PUT {prefix}contentmgmt/item/inventoryandprice`
 * with `Type`/`Value` plus ONLY the fields the caller set (`Active` "1"/"0", `Inventory`,
 * `SellingPrice`); everything omitted means "no change" (contracts §6.2). `prefix` is the
 * adapter's `can/` or `b2b/`.
 */
export function offerUpdateRequest(prefix: string, update: NormalizedOfferUpdate): RequestSpec {
  const body: Record<string, unknown> = {
    Type: identifierTypeCode(update.identifier.type),
    Value: update.identifier.value,
  };
  if (update.identifier.type === "upc" && update.identifier.condition) {
    body.Condition = conditionToCode(update.identifier.condition);
  }
  if (update.active !== undefined) body.Active = update.active ? "1" : "0";
  if (update.quantity !== undefined) body.Inventory = String(update.quantity);
  if (update.sellingPrice !== undefined) body.SellingPrice = update.sellingPrice.toFixed(2);
  return { method: "PUT", path: `${prefix}contentmgmt/item/inventoryandprice`, body };
}
