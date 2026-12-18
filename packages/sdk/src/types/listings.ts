/** Existing-item listing creation types (contracts §13). Re-exported from `../types.ts`. */

import type { ItemIdentifier, NeweggMarketplace, RequestOptions } from "./common.js";
import type { FeedSubmission } from "./feeds.js";
import type { FeedJobSummary, InventoryUpdateStrategy } from "./inventory.js";
import type { RateLimitInfo } from "./runtime.js";

// ----------------------------------------------------------------------------
// listings (existing item creation; contracts §13) — WRITE surface
// ----------------------------------------------------------------------------
export type ListingCondition = "New" | "Refurbished";
export type ListingShipping = "Default" | "Free";

/** One seller offer to create on an item already in Newegg's catalog (contracts §13).
 * At least one identifier (neweggItemNumber / upc / manufacturerPartNumber) is required;
 * `manufacturer` is ALWAYS required and must match Newegg's predefined manufacturer name
 * (carry it from `catalog.resolve()` matches). */
export interface CreateListingInput {
  /** Seller SKU, <=40 chars, immutable once created. */
  sellerPartNumber: string;
  manufacturer: string;
  neweggItemNumber?: string;
  upc?: string;
  /** Maps to the wire field `ManufacturerPartsNumber`. */
  manufacturerPartNumber?: string;
  sellingPrice: number;
  /** Available quantity for the default warehouse. */
  quantity: number;
  /** Default "New". CA supports only New/Refurbished. Immutable once created. */
  condition?: ListingCondition;
  /** Default 1. Immutable once created. */
  packsOrSets?: number;
  /** Default "Default" (seller-portal shipping settings). */
  shipping?: ListingShipping;
  /** Default false: the offer is created DEACTIVATED (hidden, not for sale). */
  activate?: boolean;
  currency?: "USD" | "CAD";
  msrp?: number;
  map?: number;
  checkoutMap?: boolean;
  /** ISO 3166-1 alpha-3. */
  countryOfOrigin?: string;
  /** Business days, 1-14. Newegg defaults to 2 when omitted. */
  leadTime?: number;
  shippingTemplate?: string;
}

/** A validated input with defaults resolved and its position recorded. */
export interface NormalizedCreateListing extends CreateListingInput {
  inputIndex: number;
  condition: ListingCondition;
  packsOrSets: number;
  shipping: ListingShipping;
  activate: boolean;
}

/** Offline plan for a listing creation — validation + envelopes, zero network. */
export interface ListingCreatePreview {
  marketplace: NeweggMarketplace;
  items: NormalizedCreateListing[];
  itemCount: number;
  chunkCount: number;
  warnings: string[];
  /** One §13.2 envelope per chunk — exactly what `create` would submit. */
  envelopes: unknown[];
}

/** Accepted by `previewCreate`/`create`: raw inputs OR the normalized output of a prior
 * `previewCreate` (round-trip safe — `inputIndex` is stripped internally). */
export type CreateListingInputOrNormalized = CreateListingInput | NormalizedCreateListing;

// ----------------------------------------------------------------------------
// combined offer update (active + quantity + price in ONE submission; contracts §6.4) — WRITE
// ----------------------------------------------------------------------------
/**
 * One combined update of an existing offer: any of `active`, `quantity`, `sellingPrice` (at least
 * one). Everything given travels in the SAME submission, which is what Newegg.ca needs to
 * reactivate an item that sat out of stock (CT045). An omitted field means "no change".
 */
export interface OfferUpdate {
  identifier: ItemIdentifier;
  /** true = activate (list), false = deactivate. */
  active?: boolean;
  /** Absolute available quantity (non-negative safe integer). */
  quantity?: number;
  /** Absolute selling price: > 0, <= 99999.99, at most 2 decimals (never rounded or clamped). */
  sellingPrice?: number;
  /** Caller bookkeeping; never sent to Newegg. */
  metadata?: Record<string, string>;
}
export interface NormalizedOfferUpdate extends OfferUpdate {
  /** Index in the caller's original array. */
  inputIndex: number;
}
/** The three fields an offer update can carry. */
export interface OfferFields {
  active?: boolean;
  quantity?: number;
  sellingPrice?: number;
}
export type OfferField = keyof OfferFields;

export interface UpdateOffersOptions extends RequestOptions {
  /**
   * `direct`: one PUT per item to the inventory-and-price endpoint (the live-proven path).
   * `feed`: INVENTORY_AND_PRICE_DATA feed(s), `Overwrite` always "No" (documented shape only;
   * sellerPartNumber identifiers required). `auto`: direct up to the client's autoFeedThreshold,
   * feed above it (ADR 0003). Default **`direct`**: unlike inventory, the feed path has no live proof.
   */
  strategy?: InventoryUpdateStrategy;
  /** Direct only: read each item back afterwards (inventory + price reads); default true. */
  verify?: boolean;
  /** Direct-update concurrency; default 2. */
  concurrency?: number;
  /** Direct only: wait this long before each read-back (the price read can lag the write); default 0. */
  verifyDelayMs?: number;
}
export interface PreviewUpdateOffersOptions {
  strategy?: InventoryUpdateStrategy;
}

/** Offline plan for a combined offer update: validation, strategy, warnings and envelopes; zero network. */
export interface OfferUpdatePreview {
  marketplace: NeweggMarketplace;
  strategy: "direct" | "feed";
  /** Post-validation, post-dedup (fields merged per identifier, a later value wins per field). */
  normalizedUpdates: NormalizedOfferUpdate[];
  deduplicated: Array<{ keptInputIndex: number; droppedInputIndexes: number[] }>;
  plannedFeedCount: number;
  warnings: string[];
  /** The INVENTORY_AND_PRICE_DATA envelope per feed chunk: exactly what would be submitted. */
  envelopes: unknown[];
}

/**
 * Per-item result. Direct: `verified` (read-back shows every requested field), `accepted`
 * (accepted, `verify: false`), `unverified` (accepted but the read-back differs, see
 * `mismatches`), `unknown` (ambiguous failure the read-back could not settle), `failed`.
 * Feed: `submitted` (the feed was accepted; per-record results come from `feeds.getResult`; NOT
 * counted as applied). `not_sent`: the call was aborted before this item was sent (see
 * `OfferUpdateAbortedError`); `unknown` also covers the item in flight when the abort hit.
 */
export type OfferOutcomeStatus =
  "verified" | "accepted" | "submitted" | "unverified" | "unknown" | "failed" | "not_sent";
export interface OfferUpdateOutcome {
  inputIndex: number;
  identifier: ItemIdentifier;
  route: "direct" | "feed";
  status: OfferOutcomeStatus;
  requested: OfferFields;
  /** Read-back values (direct, when read). */
  observed?: OfferFields;
  /** Requested fields whose read-back value differs (status `unverified`). */
  mismatches?: OfferField[];
  /** Feed route: the request id to poll. */
  requestId?: string;
  errorCode?: string;
  message?: string;
  /**
   * The typed failure: `NeweggReactivationBlockedError` (CT045), `NeweggPriceChangeLimitError`
   * (CT104 / CT114 / PDR-0016), or the underlying `NeweggError`. Present on `failed` / `unknown`.
   */
  error?: Error;
}
export interface OfferUpdateResult {
  operationId: string;
  correlationId: string;
  marketplace: NeweggMarketplace;
  strategy: "direct" | "feed";
  /** Offers in the call after de-duplication (every status, including `not_sent`). */
  submittedItemCount: number;
  /** verified + accepted: direct writes Newegg took (and, for verified, the read-back confirms). */
  appliedItemCount: number;
  /** Feed records accepted for processing (status `submitted`): NOT applied until feeds.getResult says so. */
  feedPendingItemCount: number;
  /** Items never sent because the call was aborted (only on a partial result). */
  notSentItemCount: number;
  failedItemCount: number;
  /** unverified + unknown. */
  unresolvedItemCount: number;
  deduplicatedItemCount: number;
  feedJobs?: FeedJobSummary[];
  items: OfferUpdateOutcome[];
  warnings: string[];
  rateLimit?: RateLimitInfo;
}

/** Existing-item listing creation (contracts §13) and combined offer updates (§6.4). WRITE surface. */
export interface ListingsApi {
  /** Validate + normalize + build envelopes without any network access. */
  previewCreate(
    input: CreateListingInputOrNormalized | CreateListingInputOrNormalized[],
  ): ListingCreatePreview;
  /** Submit the Existing Item Creation feed. Poll the returned requestId(s) with
   * `feeds.getStatus` / `feeds.getResult`. */
  create(
    input: CreateListingInputOrNormalized | CreateListingInputOrNormalized[],
    options?: RequestOptions,
  ): Promise<FeedSubmission>;
  /** Validate + plan a combined offer update without any network access. Newegg.ca / Business only. */
  previewUpdateOffers(
    updates: OfferUpdate | OfferUpdate[],
    options?: PreviewUpdateOffersOptions,
  ): OfferUpdatePreview;
  /**
   * WRITE: set active state, quantity and/or price of existing offers, all fields of an item in ONE
   * submission (closes the CT045 trap). Newegg.ca and Business; the US marketplace throws
   * `UnsupportedMarketplaceOperationError`. Per-item failures are reported in `items` (with a typed
   * `error`), not thrown.
   */
  updateOffers(
    updates: OfferUpdate | OfferUpdate[],
    options?: UpdateOffersOptions,
  ): Promise<OfferUpdateResult>;
}
