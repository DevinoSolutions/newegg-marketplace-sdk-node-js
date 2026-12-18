import { randomUUID } from "node:crypto";
import type {
  FeedJobSummary,
  InventoryApi,
  NormalizedOfferUpdate,
  OfferFields,
  OfferUpdate,
  OfferUpdateOutcome,
  OfferUpdatePreview,
  OfferUpdateResult,
  PreviewUpdateOffersOptions,
  PricingApi,
  RateLimitInfo,
  RequestOptions,
  UpdateOffersOptions,
} from "../types.js";
import type { HttpResult, NeweggHttpClient } from "../client/http.js";
import { NeweggApiError, NeweggError, OfferUpdateAbortedError } from "../errors/index.js";
import { typedErrorInBody } from "../errors/parse-upstream.js";
import { Operation } from "../client/operations.js";
import { INVENTORY_FEED_MAX_RECORDS } from "../feeds/constants.js";
import { SUBMIT_FEED_PATH, submitLedgeredFeedChunk } from "../feeds/submit-core.js";
import { LogEvent } from "../logging/index.js";
import {
  assertOfferUpdateSupported,
  getOfferUpdatePlatform,
  offerUpdateRequest,
} from "../platform/offer-update.js";
import { buildOfferFeedEnvelope } from "../platform/feed-envelope.js";
import { parseFlatPriceUpdate } from "../platform/price.js";
import { isAmbiguousFailure } from "../pricing/api.js";
import { rateLimitKey } from "../rate-limit/index.js";
import { chunk, delay, isAbortError, mapWithConcurrency } from "../util.js";
import { DEFAULT_OFFER_WRITE_CONCURRENCY, OFFER_UPDATE_DIRECT_MAX_ITEMS } from "./constants.js";
import {
  decideOfferStrategy,
  dedupeOfferUpdates,
  offerMismatches,
  offerUpdateWarnings,
  requestedFields,
  validateOfferUpdates,
} from "./offers.js";

interface FeedSink {
  /** The chunk whose POST is in flight right now (cleared once it is answered). */
  inFlight?: NormalizedOfferUpdate[];
  items: OfferUpdateOutcome[];
  feedJobs: FeedJobSummary[];
  rateLimit?: RateLimitInfo;
}

interface Plan {
  normalized: NormalizedOfferUpdate[];
  deduped: NormalizedOfferUpdate[];
  report: Array<{ keptInputIndex: number; droppedInputIndexes: number[] }>;
  deduplicatedItemCount: number;
  decision: ReturnType<typeof decideOfferStrategy>;
  warnings: string[];
}

/**
 * Combined offer update (contracts §6.4): `Active` + `Inventory` + `SellingPrice` of an existing
 * offer in ONE submission, so Newegg.ca never sees the activation without the stock it needs
 * (CT045). The direct route is one `inventoryandprice` PUT per item (live-proven); the feed route
 * is the INVENTORY_AND_PRICE_DATA feed with `Overwrite` hard-coded "No" (documented shape only).
 */
export class OfferUpdater {
  readonly #http: NeweggHttpClient;
  readonly #inventory: InventoryApi;
  readonly #pricing: PricingApi;

  constructor(http: NeweggHttpClient, inventory: InventoryApi, pricing: PricingApi) {
    this.#http = http;
    this.#inventory = inventory;
    this.#pricing = pricing;
  }

  #plan(
    updatesInput: OfferUpdate | OfferUpdate[],
    strategy: PreviewUpdateOffersOptions["strategy"],
  ): Plan {
    const { marketplace, maxQuantity, autoFeedThreshold } = this.#http.config;
    assertOfferUpdateSupported(getOfferUpdatePlatform(marketplace));
    const updates = Array.isArray(updatesInput) ? updatesInput : [updatesInput];
    const normalized = validateOfferUpdates(updates, { maxQuantity });
    const dedup = dedupeOfferUpdates(normalized);
    const decision = decideOfferStrategy(dedup.deduped, {
      strategy: strategy ?? "direct",
      autoFeedThreshold,
      directMaxItems: OFFER_UPDATE_DIRECT_MAX_ITEMS,
    });
    const warnings = [...decision.warnings, ...offerUpdateWarnings(dedup.deduped)];
    if (dedup.deduplicatedItemCount > 0) {
      warnings.push(
        `${dedup.deduplicatedItemCount} duplicate update(s) were merged (updates for the same item are combined field by field; a later value wins per field).`,
      );
    }
    if (decision.feed.length > 0) {
      warnings.push(
        "The feed route is documented shape only (contracts §7.2): it has not been verified against a " +
          "live account, results arrive asynchronously (feeds.getResult), and the feed cannot send " +
          "the item's CT045 rejection back synchronously. Prefer strategy 'direct' for small sets.",
      );
    }
    return {
      normalized,
      deduped: dedup.deduped,
      report: dedup.report,
      deduplicatedItemCount: dedup.deduplicatedItemCount,
      decision,
      warnings,
    };
  }

  #envelopes(items: NormalizedOfferUpdate[]): unknown[] {
    return chunk(items, INVENTORY_FEED_MAX_RECORDS).map((part) =>
      buildOfferFeedEnvelope(
        part.map((update) => ({
          sellerPartNumber: update.identifier.value,
          active: update.active,
          quantity: update.quantity,
          sellingPrice: update.sellingPrice,
        })),
      ),
    );
  }

  preview(
    updatesInput: OfferUpdate | OfferUpdate[],
    options: PreviewUpdateOffersOptions = {},
  ): OfferUpdatePreview {
    const plan = this.#plan(updatesInput, options.strategy);
    return {
      marketplace: this.#http.config.marketplace,
      strategy: plan.decision.resolved,
      normalizedUpdates: plan.deduped,
      deduplicated: plan.report,
      plannedFeedCount: plan.decision.plannedFeedCount,
      warnings: plan.warnings,
      envelopes: this.#envelopes(plan.decision.feed),
    };
  }

  async update(
    updatesInput: OfferUpdate | OfferUpdate[],
    options: UpdateOffersOptions = {},
  ): Promise<OfferUpdateResult> {
    const { marketplace } = this.#http.config;
    const plan = this.#plan(updatesInput, options.strategy);
    const correlationId = options.correlationId ?? randomUUID();
    const operationId = randomUUID();
    const verify = options.verify ?? true;
    const sink: FeedSink = { items: [], feedJobs: [] };
    let rateLimit: RateLimitInfo | undefined;
    const direct: OfferUpdateOutcome[] = [];
    let aborted: unknown;

    try {
      // Feeds first: an indeterminate feed submission throws before any direct write has happened.
      if (plan.decision.feed.length > 0) {
        await this.#submitFeeds(plan.decision.feed, correlationId, options, sink);
        rateLimit = sink.rateLimit ?? rateLimit;
      }
    } catch (err) {
      if (!isAbortError(err)) throw err;
      aborted = err;
      // The aborted chunk's POST may already have reached Newegg: its records are unknown, not
      // unsent (resending them blindly could double-submit). Only chunks never started are not_sent.
      for (const update of sink.inFlight ?? []) {
        sink.items.push({
          inputIndex: update.inputIndex,
          identifier: update.identifier,
          route: "feed",
          status: "unknown",
          requested: requestedFields(update),
          message:
            "The call was aborted while this offer's feed was being submitted; the feed may or " +
            "may not have reached Newegg. Check feeds.getStatus before resubmitting.",
        });
      }
    }

    if (aborted === undefined) {
      // Items named by more than one identifier kind could be the same offer: one PUT at a time.
      const concurrency = plan.decision.mixedIdentifierKinds
        ? 1
        : (options.concurrency ?? DEFAULT_OFFER_WRITE_CONCURRENCY);
      await mapWithConcurrency(plan.decision.direct, concurrency, async (update) => {
        // Once the caller has aborted, nothing further is sent (the outcome is filled in below).
        if (aborted !== undefined || options.signal?.aborted === true) return;
        try {
          const written = await this.#writeOne(update, verify, correlationId, options);
          rateLimit = written.rateLimit ?? rateLimit;
          direct.push(written.outcome);
        } catch (err) {
          if (!isAbortError(err)) throw err;
          aborted = err;
          // The write may have landed before the abort: never claim otherwise.
          direct.push({
            inputIndex: update.inputIndex,
            identifier: update.identifier,
            route: "direct",
            status: "unknown",
            requested: requestedFields(update),
            message:
              "The call was aborted while this offer was being written; the write may or may not " +
              "have landed. Re-read it (inventory.getItem + pricing.get) before retrying.",
          });
        }
      });
    }

    const feedKeys = new Set(plan.decision.feed.map((update) => update.inputIndex));
    const items: OfferUpdateOutcome[] = [...sink.items, ...direct];
    const have = new Set(items.map((item) => item.inputIndex));
    for (const update of plan.deduped) {
      if (have.has(update.inputIndex)) continue;
      items.push({
        inputIndex: update.inputIndex,
        identifier: update.identifier,
        route: feedKeys.has(update.inputIndex) ? "feed" : "direct",
        status: "not_sent",
        requested: requestedFields(update),
        message: "The call was aborted before this offer was sent; nothing was written for it.",
      });
    }
    items.sort((a, b) => a.inputIndex - b.inputIndex);
    // Skipped because the signal was already aborted (no request threw): still an abort.
    if (aborted === undefined && items.some((item) => item.status === "not_sent")) {
      aborted = options.signal?.reason ?? new DOMException("Aborted", "AbortError");
    }

    const count = (...statuses: OfferUpdateOutcome["status"][]): number =>
      items.filter((item) => statuses.includes(item.status)).length;
    const failedItemCount = count("failed");
    const unresolvedItemCount = count("unverified", "unknown");
    if (failedItemCount + unresolvedItemCount > 0) {
      this.#http.config.logger.warn(LogEvent.PartialFailure, {
        correlationId,
        operation: "listings.updateOffers",
        marketplace,
        sellerIdHash: this.#http.sellerIdHash,
        failedItemCount,
        unresolvedItemCount,
      });
    }
    const warnings = [...plan.warnings];
    if (unresolvedItemCount > 0) {
      warnings.push(
        `${unresolvedItemCount} offer(s) are unresolved (unverified/unknown): re-read them ` +
          "(inventory.getItem + pricing.get) before trusting or retrying; the price read can lag the write by about a minute.",
      );
    }
    const feedPendingItemCount = count("submitted");
    if (feedPendingItemCount > 0) {
      warnings.push(
        `${feedPendingItemCount} offer(s) were only submitted in a feed: they are NOT applied ` +
          "until feeds.getResult reports each record.",
      );
    }
    const result: OfferUpdateResult = {
      operationId,
      correlationId,
      marketplace,
      strategy: plan.decision.resolved,
      submittedItemCount: plan.deduped.length,
      appliedItemCount: count("verified", "accepted"),
      feedPendingItemCount,
      notSentItemCount: count("not_sent"),
      failedItemCount,
      unresolvedItemCount,
      deduplicatedItemCount: plan.deduplicatedItemCount,
      ...(sink.feedJobs.length === 0 ? {} : { feedJobs: sink.feedJobs }),
      items,
      warnings,
      rateLimit,
    };
    if (aborted !== undefined) {
      result.warnings.push(
        "The call was aborted part-way: finished items keep their status, the item(s) in flight " +
          "are unknown and the rest are not_sent. Writes that already landed are not undone.",
      );
      throw new OfferUpdateAbortedError(
        `listings.updateOffers was aborted after ${items.length - result.notSentItemCount} of ` +
          `${items.length} offer(s) were attempted; see partialResult for each item.`,
        result,
        { correlationId, cause: aborted },
      );
    }
    return result;
  }

  async #submitFeeds(
    feedUpdates: NormalizedOfferUpdate[],
    correlationId: string,
    options: UpdateOffersOptions,
    sink: FeedSink,
  ): Promise<void> {
    const { adapter } = this.#http;
    const parts = chunk(feedUpdates, INVENTORY_FEED_MAX_RECORDS);
    for (let chunkIndex = 0; chunkIndex < parts.length; chunkIndex++) {
      const part = parts[chunkIndex] ?? [];
      const bodyText = JSON.stringify(this.#envelopes(part)[0]);
      sink.inFlight = part;
      // The ledgered submit applies ADR 0004: only provably-unsent failures are retried, an
      // ambiguous one throws IndeterminateFeedSubmissionError carrying the payload hash.
      const { job, rateLimit: chunkRate } = await submitLedgeredFeedChunk({
        http: this.#http,
        path: `${adapter.prefix}${SUBMIT_FEED_PATH}`,
        requestType: adapter.feedRequestType,
        bodyText,
        recordCount: part.length,
        chunkIndex,
        correlationId,
        options,
      });
      sink.inFlight = undefined;
      sink.feedJobs.push({
        requestId: job.requestId,
        status: job.status,
        itemCount: job.itemCount,
      });
      sink.rateLimit = chunkRate ?? sink.rateLimit;
      for (const update of part) {
        sink.items.push({
          inputIndex: update.inputIndex,
          identifier: update.identifier,
          route: "feed",
          status: "submitted",
          requested: requestedFields(update),
          requestId: job.requestId,
        });
      }
    }
  }

  /** Reads the requested fields back: inventory (active, quantity) and price (sellingPrice). */
  async #readBack(
    update: NormalizedOfferUpdate,
    readOptions: RequestOptions,
  ): Promise<OfferFields> {
    const observed: OfferFields = {};
    if (update.active !== undefined || update.quantity !== undefined) {
      const snapshot = await this.#inventory.getItem(
        { identifier: update.identifier },
        readOptions,
      );
      if (snapshot.active !== undefined) observed.active = snapshot.active;
      observed.quantity = snapshot.totalAvailableQuantity;
    }
    if (update.sellingPrice !== undefined) {
      const snapshot = await this.#pricing.get({ identifier: update.identifier }, readOptions);
      const entry = snapshot.prices[0];
      if (entry?.sellingPrice !== undefined) observed.sellingPrice = entry.sellingPrice;
    }
    return observed;
  }

  /** One combined write plus its (optional) read-back. Never throws except on caller aborts. */
  async #writeOne(
    update: NormalizedOfferUpdate,
    verify: boolean,
    correlationId: string,
    options: UpdateOffersOptions,
  ): Promise<{ outcome: OfferUpdateOutcome; rateLimit?: RateLimitInfo }> {
    const { marketplace, sellerId } = this.#http.config;
    const requested = requestedFields(update);
    const base = {
      inputIndex: update.inputIndex,
      identifier: update.identifier,
      route: "direct" as const,
      requested,
    };
    const readOptions: RequestOptions = { signal: options.signal, timeoutMs: options.timeoutMs };
    const settle = async (): Promise<OfferFields | undefined> => {
      if (options.verifyDelayMs !== undefined && options.verifyDelayMs > 0) {
        await delay(options.verifyDelayMs, options.signal);
      }
      try {
        return await this.#readBack(update, readOptions);
      } catch (err) {
        if (isAbortError(err)) throw err;
        return undefined;
      }
    };

    const spec = offerUpdateRequest(this.#http.adapter.prefix, update);
    let result: HttpResult;
    try {
      // Absolute assignments => idempotent => the direct-operation retry policy applies (ADR 0004).
      result = await this.#http.request(spec, {
        operation: Operation.OfferUpdate,
        correlationId,
        signal: options.signal,
        timeoutMs: options.timeoutMs,
        rateLimitKey: rateLimitKey(marketplace, sellerId, Operation.OfferUpdate),
      });
    } catch (err) {
      if (isAbortError(err)) throw err;
      const error =
        err instanceof NeweggError
          ? err
          : new NeweggApiError("Offer update failed.", { correlationId });
      if (!isAmbiguousFailure(error)) {
        // Definitively rejected. Newegg can still have applied part of it (a blocked price leaves
        // the inventory change in place), so report what the item reads now.
        const observed = verify && error instanceof NeweggApiError ? await settle() : undefined;
        return {
          outcome: {
            ...base,
            status: "failed",
            ...(observed === undefined ? {} : { observed }),
            errorCode: error.neweggErrorCode,
            message: error.message,
            error,
          },
        };
      }
      // The write may have landed. Resolve it by reading the item back when allowed.
      if (verify) {
        const observed = await settle();
        if (observed !== undefined && offerMismatches(requested, observed).length === 0) {
          return {
            outcome: {
              ...base,
              status: "verified",
              observed,
              message:
                "The write errored ambiguously but the read-back shows the requested values.",
            },
          };
        }
      }
      return {
        outcome: {
          ...base,
          status: "unknown",
          errorCode: error.neweggErrorCode,
          message: `${error.message} The offer may or may not have been changed; re-read it before retrying.`,
          error,
        },
      };
    }

    // A 2xx body can still carry a rejection (a partially applied update): surface it typed.
    // The body is scanned in whatever shape it has (JSON, XML or plain text), by its error fields.
    const rejected = typedErrorInBody(
      result.bodyText,
      (code) =>
        `Newegg accepted the request but reported ${code}; other fields may have been applied.`,
      { correlationId, httpStatus: result.status },
    );
    if (rejected !== undefined) {
      const observed = verify ? await settle() : undefined;
      return {
        outcome: {
          ...base,
          status: "failed",
          ...(observed === undefined ? {} : { observed }),
          errorCode: rejected.neweggErrorCode,
          message: rejected.message,
          error: rejected,
        },
        rateLimit: result.rateLimit,
      };
    }
    if (parseFlatPriceUpdate(result.json).success === false) {
      return {
        outcome: {
          ...base,
          status: "failed",
          message: "Newegg accepted the request but reported Result=0 (failure) for this item.",
        },
        rateLimit: result.rateLimit,
      };
    }
    if (!verify) return { outcome: { ...base, status: "accepted" }, rateLimit: result.rateLimit };

    const observed = await settle();
    if (observed === undefined) {
      return {
        outcome: {
          ...base,
          status: "unverified",
          message: "Newegg accepted the write but the read-back failed; re-read the offer.",
        },
        rateLimit: result.rateLimit,
      };
    }
    const mismatches = offerMismatches(requested, observed);
    if (mismatches.length === 0) {
      return { outcome: { ...base, status: "verified", observed }, rateLimit: result.rateLimit };
    }
    const dropped =
      mismatches.includes("quantity") && !mismatches.includes("active")
        ? " Newegg can drop Inventory while it activates an item (contracts §6.2): once the item reads active, send the quantity again (inventory.updateItem)."
        : "";
    return {
      outcome: {
        ...base,
        status: "unverified",
        observed,
        mismatches,
        message:
          `Newegg accepted the write but the read-back differs for ${mismatches.join(", ")} (a ` +
          `deactivated or promotion-locked item, or read lag).${dropped}`,
      },
      rateLimit: result.rateLimit,
    };
  }
}
