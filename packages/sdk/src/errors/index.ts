import type { NeweggMarketplace, OfferUpdateResult, RateLimitInfo } from "../types.js";
import {
  redactCredentialText,
  redactUrlCredentials,
  sanitizeCause,
  sanitizeDetails,
} from "./redact.js";

export { redactUrlCredentials };

/** Machine-readable category shared by every SDK error. */
export type NeweggErrorCode =
  | "configuration"
  | "validation"
  | "authentication"
  | "authorization"
  | "rate_limit"
  | "api"
  | "feed_submission"
  | "feed_submission_indeterminate"
  | "feed_processing"
  | "feed_cancelled"
  | "order_write_indeterminate"
  | "service_write_indeterminate"
  | "catalog_lookup_timeout"
  | "report_timeout"
  | "timeout"
  | "offer_update_aborted"
  | "unsupported_operation";

export interface NeweggErrorInit {
  httpStatus?: number;
  /** e.g. CT002, DF012, InvalidToken. */
  neweggErrorCode?: string;
  /** Feed request id when relevant. */
  neweggRequestId?: string;
  correlationId?: string;
  retryable?: boolean;
  /** JSON-safe. URL credentials are redacted by the constructor. */
  details?: unknown;
  /** Underlying error. URL credentials in its message, stack and properties are redacted. */
  cause?: unknown;
}

/**
 * Base class for every error thrown by the SDK. All fields are JSON-safe; `toJSON`
 * never emits credential material. As a backstop for upstream text that reaches an error by any
 * route, the constructor strips `user:password@` from every URL in `message` and `details`
 * (Newegg's report/label file links are `ftp://user:password@host/...`) and masks the value of a
 * credential name (`sellerid=`, `Authorization: Bearer ...`, `"SecretKey":"..."`, cookie lines)
 * there, as it does for `cause`.
 */
export class NeweggError extends Error {
  readonly code: NeweggErrorCode;
  readonly httpStatus?: number;
  readonly neweggErrorCode?: string;
  readonly neweggRequestId?: string;
  readonly correlationId?: string;
  readonly retryable: boolean;
  readonly details?: unknown;

  constructor(code: NeweggErrorCode, message: string, init: NeweggErrorInit = {}) {
    super(
      redactCredentialText(message),
      init.cause !== undefined ? { cause: sanitizeCause(init.cause) } : undefined,
    );
    this.name = "NeweggError";
    this.code = code;
    this.httpStatus = init.httpStatus;
    this.neweggErrorCode = init.neweggErrorCode;
    this.neweggRequestId = init.neweggRequestId;
    this.correlationId = init.correlationId;
    this.retryable = init.retryable ?? false;
    this.details = init.details === undefined ? undefined : sanitizeDetails(init.details);
  }

  toJSON(): Record<string, unknown> {
    return {
      name: this.name,
      code: this.code,
      message: this.message,
      httpStatus: this.httpStatus,
      neweggErrorCode: this.neweggErrorCode,
      neweggRequestId: this.neweggRequestId,
      correlationId: this.correlationId,
      retryable: this.retryable,
      details: this.details,
    };
  }
}

export class NeweggConfigurationError extends NeweggError {
  constructor(message: string, init: NeweggErrorInit = {}) {
    super("configuration", message, init);
    this.name = "NeweggConfigurationError";
  }
}

/**
 * `baseUrl` names a host outside the default newegg.com allowlist and `allowCustomBaseUrl` is not
 * set. Thrown only for that refusal (a missing trailing slash, an invalid URL or non-loopback
 * `http` stay plain {@link NeweggConfigurationError}s). A {@link NeweggConfigurationError}
 * (`code: "configuration"`) with a static message: the URL and host are never included.
 */
export class NeweggBaseUrlNotAllowedError extends NeweggConfigurationError {
  constructor(message: string, init: NeweggErrorInit = {}) {
    super(message, init);
    this.name = "NeweggBaseUrlNotAllowedError";
  }
}

export interface NeweggMarketplaceMismatchErrorInit extends NeweggErrorInit {
  /** The marketplace the client targets (`marketplace`), i.e. what the caller asked for. */
  expectedMarketplace: NeweggMarketplace;
  /**
   * The marketplace the credentials actually belong to: `credentialMarketplace`, or inferred
   * from response data (a CAD order page implies `"ca"`). Absent when it cannot be told apart.
   */
  actualMarketplace?: NeweggMarketplace;
}

/**
 * The credentials belong to a different marketplace than the one the client targets (config
 * `credentialMarketplace` differs from `marketplace`), or a response proved it (an orders page
 * whose currency cannot be the marketplace's). Newegg authenticates on seller id and key pair
 * only, so a mismatch would silently operate on the other account's data. A
 * {@link NeweggConfigurationError} (`code: "configuration"`); messages and `toJSON()` carry
 * marketplace names only, never credential values.
 */
export class NeweggMarketplaceMismatchError extends NeweggConfigurationError {
  readonly expectedMarketplace: NeweggMarketplace;
  readonly actualMarketplace?: NeweggMarketplace;
  constructor(message: string, init: NeweggMarketplaceMismatchErrorInit) {
    super(message, init);
    this.name = "NeweggMarketplaceMismatchError";
    this.expectedMarketplace = init.expectedMarketplace;
    this.actualMarketplace = init.actualMarketplace;
  }
  override toJSON(): Record<string, unknown> {
    return {
      ...super.toJSON(),
      expectedMarketplace: this.expectedMarketplace,
      actualMarketplace: this.actualMarketplace,
    };
  }
}

export interface NeweggValidationIssue {
  path: string;
  message: string;
  inputIndex?: number;
}

/** A copy of `issue` with the credential values of a string `path` and `message` redacted. */
function redactIssue(issue: NeweggValidationIssue): NeweggValidationIssue {
  if (typeof issue !== "object" || issue === null) return issue;
  const copy = { ...issue };
  if (typeof copy.path === "string") copy.path = redactCredentialText(copy.path);
  if (typeof copy.message === "string") copy.message = redactCredentialText(copy.message);
  return copy;
}

export class NeweggValidationError extends NeweggError {
  /** Copies of the issues passed in, with credential values redacted from `path` and `message`. */
  readonly issues: NeweggValidationIssue[];
  constructor(message: string, issues: NeweggValidationIssue[], init: NeweggErrorInit = {}) {
    super("validation", message, init);
    this.name = "NeweggValidationError";
    // Malformed input (a missing path, a non-string message, a null item, a non-array) is kept as it
    // is: a throw in an error constructor would hide the error being reported.
    this.issues = Array.isArray(issues) ? issues.map(redactIssue) : issues;
  }
  override toJSON(): Record<string, unknown> {
    return { ...super.toJSON(), issues: this.issues };
  }
}

export class NeweggAuthenticationError extends NeweggError {
  constructor(message: string, init: NeweggErrorInit = {}) {
    super("authentication", message, init);
    this.name = "NeweggAuthenticationError";
  }
}

export class NeweggAuthorizationError extends NeweggError {
  constructor(message: string, init: NeweggErrorInit = {}) {
    super("authorization", message, init);
    this.name = "NeweggAuthorizationError";
  }
}

export interface NeweggRateLimitErrorInit extends NeweggErrorInit {
  rateLimit?: RateLimitInfo;
  retryAfterMs?: number;
}

export class NeweggRateLimitError extends NeweggError {
  readonly rateLimit?: RateLimitInfo;
  readonly retryAfterMs?: number;
  constructor(message: string, init: NeweggRateLimitErrorInit = {}) {
    super("rate_limit", message, { ...init, retryable: init.retryable ?? true });
    this.name = "NeweggRateLimitError";
    this.rateLimit = init.rateLimit;
    this.retryAfterMs = init.retryAfterMs;
  }
  override toJSON(): Record<string, unknown> {
    return { ...super.toJSON(), rateLimit: this.rateLimit, retryAfterMs: this.retryAfterMs };
  }
}

export class NeweggApiError extends NeweggError {
  constructor(message: string, init: NeweggErrorInit = {}) {
    super("api", message, init);
    this.name = "NeweggApiError";
  }
}

/**
 * Newegg refused to (re)activate an offer because it was auto-deactivated for sitting out of
 * stock (CT045: "automatically deactivated due to 3 days out of stock and cannot be reactivated
 * with 0 inventory"). On Newegg.ca the `Active` flag and a positive `Inventory` must be sent in
 * the SAME submission (`listings.updateOffers` does that); sending them in separate submissions
 * trips this error. A {@link NeweggApiError} (`code: "api"`), never retryable.
 */
export class NeweggReactivationBlockedError extends NeweggApiError {
  constructor(message: string, init: NeweggErrorInit = {}) {
    super(message, { ...init, retryable: false });
    this.name = "NeweggReactivationBlockedError";
  }
}

/**
 * Newegg refused a selling-price change because it is too large for the API (the price
 * safeguard: CT104 / CT114, and `PDR-0016` as reported by the owner's tooling). Newegg rejects a
 * change of roughly 20% or more through the API; the change has to be made in the Seller Portal
 * (or in smaller steps). A {@link NeweggApiError} (`code: "api"`), never retryable: resending the
 * same price cannot succeed.
 */
export class NeweggPriceChangeLimitError extends NeweggApiError {
  constructor(message: string, init: NeweggErrorInit = {}) {
    super(message, { ...init, retryable: false });
    this.name = "NeweggPriceChangeLimitError";
  }
}

/**
 * The caller aborted `listings.updateOffers` part-way through. Writes that had already landed are
 * NOT undone, so the outcomes gathered so far are on {@link OfferUpdateAbortedError.partialResult}:
 * finished items keep their real status, an item in flight when the abort hit is `unknown` (the
 * write may have landed; re-read it) and an item never sent is `not_sent`. `cause` is the original
 * abort. Not retryable as a whole: resend only the `not_sent` items.
 */
export class OfferUpdateAbortedError extends NeweggError {
  readonly partialResult: OfferUpdateResult;
  constructor(message: string, partialResult: OfferUpdateResult, init: NeweggErrorInit = {}) {
    super("offer_update_aborted", message, { ...init, retryable: false });
    this.name = "OfferUpdateAbortedError";
    this.partialResult = partialResult;
  }
  override toJSON(): Record<string, unknown> {
    const { items, failedItemCount, unresolvedItemCount, notSentItemCount } = this.partialResult;
    return {
      ...super.toJSON(),
      itemCount: items.length,
      failedItemCount,
      unresolvedItemCount,
      notSentItemCount,
    };
  }
}

export class NeweggFeedSubmissionError extends NeweggError {
  constructor(message: string, init: NeweggErrorInit = {}) {
    super("feed_submission", message, init);
    this.name = "NeweggFeedSubmissionError";
  }
}

export interface IndeterminateFeedSubmissionErrorInit extends NeweggErrorInit {
  payloadHash: string;
  marketplace: NeweggMarketplace;
  submittedAtIso: string;
  guidance?: string;
}

export class IndeterminateFeedSubmissionError extends NeweggError {
  readonly payloadHash: string;
  readonly marketplace: NeweggMarketplace;
  readonly submittedAtIso: string;
  readonly guidance: string;
  constructor(message: string, init: IndeterminateFeedSubmissionErrorInit) {
    super("feed_submission_indeterminate", message, { ...init, retryable: false });
    this.name = "IndeterminateFeedSubmissionError";
    this.payloadHash = init.payloadHash;
    this.marketplace = init.marketplace;
    this.submittedAtIso = init.submittedAtIso;
    this.guidance =
      init.guidance ??
      "The feed request may or may not have reached Newegg. Check recent feed status " +
        "(feeds.getStatus) before resubmitting to avoid a double submission.";
  }
  override toJSON(): Record<string, unknown> {
    return {
      ...super.toJSON(),
      payloadHash: this.payloadHash,
      marketplace: this.marketplace,
      submittedAtIso: this.submittedAtIso,
      guidance: this.guidance,
    };
  }
}

export interface IndeterminateOrderWriteErrorInit extends NeweggErrorInit {
  marketplace: NeweggMarketplace;
  /** The order-write operation that was in flight, e.g. `"orders.ship"`. */
  operation: string;
  submittedAtIso: string;
  orderNumber?: string;
  guidance?: string;
}

/**
 * Thrown when an order mutation (ship / cancel / confirm / remove-item) may have reached Newegg
 * but its outcome is unknown — an ambiguous transport failure (timeout/reset after dispatch) or a
 * 408/5xx returned after the body was sent. Order writes are NOT idempotent, so the SDK never
 * auto-retries past this point: resubmitting could double-ship or double-cancel. Check the order's
 * current state (`orders.getStatus` / `orders.get`) before retrying. `retryable` is always `false`.
 */
export class IndeterminateOrderWriteError extends NeweggError {
  readonly marketplace: NeweggMarketplace;
  readonly operation: string;
  readonly submittedAtIso: string;
  readonly orderNumber?: string;
  readonly guidance: string;
  constructor(message: string, init: IndeterminateOrderWriteErrorInit) {
    super("order_write_indeterminate", message, { ...init, retryable: false });
    this.name = "IndeterminateOrderWriteError";
    this.marketplace = init.marketplace;
    this.operation = init.operation;
    this.submittedAtIso = init.submittedAtIso;
    this.orderNumber = init.orderNumber;
    this.guidance =
      init.guidance ??
      "The order write may or may not have reached Newegg. Check the order status " +
        "(orders.getStatus) before retrying to avoid a double ship/cancel.";
  }
  override toJSON(): Record<string, unknown> {
    return {
      ...super.toJSON(),
      marketplace: this.marketplace,
      operation: this.operation,
      submittedAtIso: this.submittedAtIso,
      orderNumber: this.orderNumber,
      guidance: this.guidance,
    };
  }
}

export interface CatalogLookupTimeoutErrorInit extends NeweggErrorInit {
  /** The lookup report's request id — poll it instead of resubmitting. */
  requestId: string;
}

/**
 * The Item Lookup Report did not reach FINISHED within the resolve() time budget (or Newegg
 * cancelled it). The report keeps its request id at Newegg — continue with
 * `catalog.lookupStatus(requestId)` / `catalog.lookupResult(requestId)` rather than
 * resubmitting (submissions are budgeted at 100/hour).
 */
export class CatalogLookupTimeoutError extends NeweggError {
  readonly requestId: string;
  constructor(message: string, init: CatalogLookupTimeoutErrorInit) {
    super("catalog_lookup_timeout", message, { ...init, retryable: init.retryable ?? true });
    this.name = "CatalogLookupTimeoutError";
    this.requestId = init.requestId;
  }
  override toJSON(): Record<string, unknown> {
    return { ...super.toJSON(), requestId: this.requestId };
  }
}

export interface ReportTimeoutErrorInit extends NeweggErrorInit {
  /** The report's request id - continue with `status` / `waitForRequest` instead of resubmitting. */
  requestId: string;
}

/**
 * A `client.reports` report did not reach FINISHED within the wait budget (retryable), or Newegg
 * cancelled it (not retryable). The report keeps its request id at Newegg - continue with
 * `reports.<type>.status(requestId)` / `waitForRequest(requestId)` rather than resubmitting
 * (submissions are budgeted at 100/hour).
 */
export class ReportTimeoutError extends NeweggError {
  readonly requestId: string;
  constructor(message: string, init: ReportTimeoutErrorInit) {
    super("report_timeout", message, { ...init, retryable: init.retryable ?? true });
    this.name = "ReportTimeoutError";
    this.requestId = init.requestId;
  }
  override toJSON(): Record<string, unknown> {
    return { ...super.toJSON(), requestId: this.requestId };
  }
}

export class NeweggFeedProcessingError extends NeweggError {
  constructor(message: string, init: NeweggErrorInit = {}) {
    super("feed_processing", message, init);
    this.name = "NeweggFeedProcessingError";
  }
}

export class NeweggFeedCancelledError extends NeweggError {
  constructor(message: string, init: NeweggErrorInit = {}) {
    super("feed_cancelled", message, init);
    this.name = "NeweggFeedCancelledError";
  }
}

export class NeweggTimeoutError extends NeweggError {
  constructor(message: string, init: NeweggErrorInit = {}) {
    super("timeout", message, { ...init, retryable: init.retryable ?? true });
    this.name = "NeweggTimeoutError";
  }
}

export class UnsupportedMarketplaceOperationError extends NeweggError {
  constructor(message: string, init: NeweggErrorInit = {}) {
    super("unsupported_operation", message, init);
    this.name = "UnsupportedMarketplaceOperationError";
  }
}

export interface IndeterminateServiceWriteErrorInit extends NeweggErrorInit {
  marketplace: NeweggMarketplace;
  /** The Service Management write that was in flight, e.g. `"rma.receive"`. */
  operation: string;
  submittedAtIso: string;
  orderNumber?: string;
  rmaNumber?: string;
  guidance?: string;
}

/**
 * Thrown when an RMA or courtesy-refund mutation (submit / edit / receive / reject RMA, issue
 * courtesy refund) may have reached Newegg but its outcome is unknown: an ambiguous transport
 * failure (timeout/reset after dispatch), a 408/5xx returned after the body was sent, or a 2xx
 * response that lacks the identifier proving the write. These writes move customer money or change a
 * return and are NOT idempotent, so the SDK never auto-retries past this point: resubmitting could
 * create a second RMA or a second refund. Check the current state (`rma.list` / `rma.get` by order or
 * RMA number, `refunds.list` / `refunds.listRequests`) before retrying. `retryable` is always `false`.
 */
export class IndeterminateServiceWriteError extends NeweggError {
  readonly marketplace: NeweggMarketplace;
  readonly operation: string;
  readonly submittedAtIso: string;
  readonly orderNumber?: string;
  readonly rmaNumber?: string;
  readonly guidance: string;
  constructor(message: string, init: IndeterminateServiceWriteErrorInit) {
    super("service_write_indeterminate", message, { ...init, retryable: false });
    this.name = "IndeterminateServiceWriteError";
    this.marketplace = init.marketplace;
    this.operation = init.operation;
    this.submittedAtIso = init.submittedAtIso;
    this.orderNumber = init.orderNumber;
    this.rmaNumber = init.rmaNumber;
    this.guidance =
      init.guidance ??
      "The RMA / courtesy refund write may or may not have reached Newegg. Check the order's RMAs " +
        "(rma.list with an order-number keyword, or rma.get) and courtesy refunds (refunds.list, " +
        "refunds.listRequests) before retrying to avoid a duplicate RMA or a double refund.";
  }
  override toJSON(): Record<string, unknown> {
    return {
      ...super.toJSON(),
      marketplace: this.marketplace,
      operation: this.operation,
      submittedAtIso: this.submittedAtIso,
      orderNumber: this.orderNumber,
      rmaNumber: this.rmaNumber,
      guidance: this.guidance,
    };
  }
}
