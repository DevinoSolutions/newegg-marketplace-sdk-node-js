import type { NeweggClient, NeweggClientConfig } from "../types.js";
import { getAdapter } from "../platform/index.js";
import { rateLimitKey } from "../rate-limit/index.js";
import { FEED_RECORDS_PER_HOUR, FEED_SUBMISSIONS_PER_MINUTE } from "../feeds/constants.js";
import { AdsApiImpl } from "../ads/api.js";
import { CatalogApiImpl } from "../catalog/api.js";
import { FeedsApiImpl } from "../feeds/api.js";
import { InventoryApiImpl } from "../inventory/api.js";
import { ListingsApiImpl } from "../listings/api.js";
import { OrdersApiImpl } from "../orders/api.js";
import { PricingApiImpl } from "../pricing/api.js";
import { ReferenceApiImpl } from "../reference/api.js";
import { RefundsApiImpl } from "../refunds/api.js";
import { RmaApiImpl } from "../rma/api.js";
import { ReportsApiImpl } from "../reports/api.js";
import { SbnApiImpl } from "../sbn/api.js";
import { ShippingLabelsApiImpl } from "../shippinglabel/api.js";
import { ServiceApiImpl } from "../service/api.js";
import { createStorefrontApi } from "../storefront/api.js";
import { VolumeDiscountsApiImpl } from "../volume-discounts/api.js";
import { resolveConfig } from "./config.js";
import { NeweggHttpClient } from "./http.js";
import { Operation } from "./operations.js";

/**
 * Creates a Newegg Marketplace client. Validates configuration eagerly (throws
 * {@link NeweggConfigurationError} on invalid input) and performs no network access or
 * credential use at construction time. Call {@link NeweggClient.verifyCredentials} once at
 * startup for a read-only, fail-fast check that the credentials are actually accepted.
 */
export function createNeweggClient(config: NeweggClientConfig): NeweggClient {
  const resolved = resolveConfig(config);
  const adapter = getAdapter(resolved.marketplace);
  const http = new NeweggHttpClient(resolved, adapter);

  // Local feed-submission budget: 10 submissions/min + 100,000 records/hour per seller.
  resolved.rateLimitStore.configure(
    rateLimitKey(resolved.marketplace, resolved.sellerId, Operation.FeedSubmit),
    { maxPerMinute: FEED_SUBMISSIONS_PER_MINUTE, maxRecordsPerHour: FEED_RECORDS_PER_HOUR },
  );

  const feeds = new FeedsApiImpl(http);
  const inventory = new InventoryApiImpl(http, feeds);
  const pricing = new PricingApiImpl(http);
  const service = new ServiceApiImpl(http);
  const orders = new OrdersApiImpl(http);
  // The RMA and courtesy refund WRITES read each other's APIs (duplicate and balance checks), so
  // each receives the other lazily.
  const rma: RmaApiImpl = new RmaApiImpl(http, orders, () => refunds);
  const refunds: RefundsApiImpl = new RefundsApiImpl(http, orders, () => rma);
  const reference = new ReferenceApiImpl(http);
  const sbn = new SbnApiImpl(http);
  const shippingLabels = new ShippingLabelsApiImpl(http, orders);
  const ads = new AdsApiImpl(http);
  const catalog = new CatalogApiImpl(http);
  const reports = new ReportsApiImpl(http);
  const listings = new ListingsApiImpl(http, inventory, pricing);
  const volumeDiscounts = new VolumeDiscountsApiImpl(http);
  // UNOFFICIAL public storefront (contracts §14): a different origin, unauthenticated, so it
  // deliberately bypasses NeweggHttpClient (no seller credentials, no rate-limit budget) and
  // only borrows the configured fetch + timeout. Always attached — `b2b` throws on call, not
  // at construction, so creating a b2b client keeps working exactly as before.
  const storefront = createStorefrontApi({
    marketplace: resolved.marketplace,
    fetchFn: resolved.fetch,
    timeoutMs: resolved.timeoutMs,
  });

  return {
    marketplace: resolved.marketplace,
    inventory,
    pricing,
    feeds,
    service,
    orders,
    rma,
    refunds,
    reference,
    sbn,
    shippingLabels,
    ads,
    catalog,
    reports,
    listings,
    volumeDiscounts,
    storefront,
    async verifyCredentials(options) {
      // Read-only preflight: a single service-status GET. Bad/unauthorized credentials throw
      // here (NeweggAuthenticationError on 401, NeweggAuthorizationError on 403) so callers
      // fail fast at startup instead of scattering credential checks through their code.
      const status = await service.getStatus("contentmgmt", options);
      return {
        ok: true,
        marketplace: resolved.marketplace,
        domain: status.domain,
        serviceAvailable: status.available,
        timestamp: status.timestamp,
        correlationId: status.correlationId,
      };
    },
  };
}
