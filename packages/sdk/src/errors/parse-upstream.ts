import type { RateLimitInfo } from "../types.js";
import { parsePacificTimestamp } from "../platform/dates.js";
import { isRecord } from "../util.js";
import { redactUrlCredentials } from "./redact.js";
import {
  NeweggApiError,
  NeweggAuthenticationError,
  NeweggAuthorizationError,
  type NeweggError,
  type NeweggErrorInit,
  NeweggPriceChangeLimitError,
  NeweggRateLimitError,
  NeweggReactivationBlockedError,
} from "./index.js";

/** A single upstream error, normalized across Newegg's JSON/XML/plain-text shapes. */
interface UpstreamErrorEntry {
  code?: string;
  message?: string;
}

const MAX_MESSAGE_LEN = 500;

function clip(value: string): string {
  return value.length > MAX_MESSAGE_LEN ? `${value.slice(0, MAX_MESSAGE_LEN)}…` : value;
}

function decodeXmlEntities(value: string): string {
  return value
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

function entryFromRecord(record: Record<string, unknown>): UpstreamErrorEntry {
  const code = record.Code ?? record.code;
  const message = record.Message ?? record.message;
  return {
    code: typeof code === "string" ? code : code == null ? undefined : String(code),
    message: typeof message === "string" ? message : message == null ? undefined : String(message),
  };
}

function normalizeJsonError(json: unknown): UpstreamErrorEntry[] {
  if (Array.isArray(json)) {
    return json.filter(isRecord).map(entryFromRecord);
  }
  if (isRecord(json)) {
    if ("Code" in json || "Message" in json || "code" in json || "message" in json) {
      return [entryFromRecord(json)];
    }
  }
  return [];
}

function parseXmlErrors(text: string): UpstreamErrorEntry[] {
  const codes = [...text.matchAll(/<Code>([\s\S]*?)<\/Code>/gi)].map((m) =>
    decodeXmlEntities((m[1] ?? "").trim()),
  );
  const messages = [...text.matchAll(/<Message>([\s\S]*?)<\/Message>/gi)].map((m) =>
    decodeXmlEntities((m[1] ?? "").trim()),
  );
  const count = Math.max(codes.length, messages.length);
  const out: UpstreamErrorEntry[] = [];
  for (let i = 0; i < count; i++) {
    out.push({ code: codes[i] || undefined, message: messages[i] || undefined });
  }
  return out;
}

function redactEntry(entry: UpstreamErrorEntry): UpstreamErrorEntry {
  return {
    code: entry.code === undefined ? undefined : redactUrlCredentials(entry.code),
    message: entry.message === undefined ? undefined : redactUrlCredentials(entry.message),
  };
}

/**
 * Parses any Newegg error body (JSON object, JSON array, XML, or plain text) into entries.
 * Every returned string has URL credentials (`ftp://user:password@host`) redacted. The raw text
 * is redacted before parsing/clipping (a clip could otherwise cut a credential mid-way and leave
 * a partial secret) and the parsed values again afterwards (JSON unicode escapes only become
 * an `@` once decoded).
 */
export function parseUpstreamBody(bodyText: string | undefined): UpstreamErrorEntry[] {
  const text = redactUrlCredentials((bodyText ?? "").trim());
  if (text === "") return [];
  if (text.startsWith("{") || text.startsWith("[")) {
    try {
      return normalizeJsonError(JSON.parse(text)).map(redactEntry);
    } catch {
      // Not valid JSON despite the leading brace — fall through to other parsers.
    }
  }
  if (text.startsWith("<")) {
    const xml = parseXmlErrors(text);
    if (xml.length > 0) return xml.map(redactEntry);
  }
  return [{ message: clip(text) }];
}

function extractFeedRequestId(message: string | undefined): string | undefined {
  if (!message) return undefined;
  const m = /request id:\s*([A-Za-z0-9]+)/i.exec(message);
  return m?.[1];
}

/** Parses the "submit your feed again after <Pacific timestamp>" hint from a DF012 body. */
function parseDf012RetryAfterMs(message: string | undefined, now: number): number | undefined {
  if (!message) return undefined;
  const m = /submit your feed again after\s+([0-9\-/: ]+)/i.exec(message);
  const raw = m?.[1]?.trim();
  if (!raw) return undefined;
  const resetAt = parsePacificTimestamp(raw);
  if (!resetAt) return undefined;
  const ms = resetAt.getTime() - now;
  return ms > 0 ? ms : 0;
}

/** CT045: auto-deactivated (3 days out of stock), cannot be reactivated with 0 inventory. */
const REACTIVATION_BLOCKED_CODES: ReadonlySet<string> = new Set(["CT045"]);
/**
 * Price-change safeguard codes: CT104 (live-observed on Newegg.ca: a change of $20+ AND 20%+) and
 * CT114 (live-observed: exactly 20%), plus `PDR-0016`, named by the owner's tooling for the same
 * ">~20%" rejection but NOT observed by this repo on a Newegg response (contracts §6.3, ASSUMPTION).
 */
const PRICE_CHANGE_LIMIT_CODES: ReadonlySet<string> = new Set(["CT104", "CT114", "PDR-0016"]);

/**
 * The typed error for a Newegg error code that has one (CT045 -> {@link NeweggReactivationBlockedError};
 * CT104 / CT114 / PDR-0016 -> {@link NeweggPriceChangeLimitError}), else undefined. Matching is on
 * the exact code, case-insensitively and ignoring surrounding whitespace.
 */
function typedErrorForCode(
  code: string | undefined,
  message: string,
  init: NeweggErrorInit = {},
): NeweggError | undefined {
  const normalized = code?.trim().toUpperCase();
  if (normalized === undefined) return undefined;
  if (REACTIVATION_BLOCKED_CODES.has(normalized)) {
    return new NeweggReactivationBlockedError(message, { ...init, neweggErrorCode: normalized });
  }
  if (PRICE_CHANGE_LIMIT_CODES.has(normalized)) {
    return new NeweggPriceChangeLimitError(message, { ...init, neweggErrorCode: normalized });
  }
  return undefined;
}

interface UpstreamErrorContext {
  correlationId?: string;
  rateLimit?: RateLimitInfo;
  /** Cap applied to reset-derived retry delays (defaults to 5 minutes). */
  maxRetryAfterMs?: number;
}

/**
 * Maps an upstream non-2xx response to the correct SDK error subclass. Never includes
 * credential material — only Newegg's own `Code`/`Message` values reach `details`, with URL
 * credentials redacted.
 */
export function parseUpstreamError(
  status: number,
  bodyText: string | undefined,
  _headers: Headers,
  ctx: UpstreamErrorContext = {},
): NeweggError {
  const entries = parseUpstreamBody(bodyText);
  const first = entries[0] ?? {};
  const code = first.code;
  const message = first.message;
  const details = { status, entries };
  const base = {
    httpStatus: status,
    neweggErrorCode: code,
    correlationId: ctx.correlationId,
    details,
  };
  const lowerMessage = (message ?? "").toLowerCase();

  if (status === 401 || code === "InvalidConsumerKey" || code === "InvalidToken") {
    return new NeweggAuthenticationError(
      `Newegg authentication failed (HTTP ${status}${code ? `, ${code}` : ""}).`,
      { ...base, retryable: false },
    );
  }

  if (
    status === 403 ||
    lowerMessage.includes("do not have authorization") ||
    lowerMessage.includes("has been deactivated")
  ) {
    return new NeweggAuthorizationError(
      `Newegg authorization denied (HTTP ${status}${code ? `, ${code}` : ""}).`,
      { ...base, retryable: false },
    );
  }

  if (status === 429 || code === "429" || code === "DF012") {
    const cap = ctx.maxRetryAfterMs ?? 5 * 60_000;
    const now = Date.now();
    let retryAfterMs = parseDf012RetryAfterMs(message, now);
    if (retryAfterMs === undefined && ctx.rateLimit?.requestResetAt) {
      const ms = ctx.rateLimit.requestResetAt.getTime() - now;
      if (ms > 0) retryAfterMs = ms;
    }
    if (retryAfterMs !== undefined) retryAfterMs = Math.min(retryAfterMs, cap);
    return new NeweggRateLimitError(
      `Newegg rate limit exceeded (HTTP ${status}${code ? `, ${code}` : ""}).`,
      {
        ...base,
        rateLimit: ctx.rateLimit,
        retryAfterMs,
        neweggRequestId: extractFeedRequestId(message),
        retryable: true,
      },
    );
  }

  const retryable =
    status === 408 ||
    status === 502 ||
    status === 503 ||
    status === 504 ||
    // Newegg's transient 500: code "InternalError" with a body that asks for a retry
    // ("currently unavailable … Please try again", observed live on reportmgmt). A bare
    // 500 without that signal stays non-retryable.
    (status === 500 &&
      (code === "InternalError" ||
        lowerMessage.includes("please try again") ||
        lowerMessage.includes("currently unavailable")));
  // Scan EVERY entry: Newegg can list several errors and the typed one need not be first.
  for (const entry of entries) {
    const typed = typedErrorForCode(
      entry.code,
      `Newegg API request failed (HTTP ${status}, ${entry.code}).`,
      { ...base, retryable: false },
    );
    if (typed) return typed;
  }
  return new NeweggApiError(
    `Newegg API request failed (HTTP ${status}${code ? `, ${code}` : ""}).`,
    { ...base, retryable },
  );
}

const TYPED_CODE_IN_TEXT = /(?<![A-Za-z0-9-])(CT045|CT104|CT114|PDR-0016)(?![A-Za-z0-9-])/gi;
const CODE_KEYS: ReadonlySet<string> = new Set(["code", "errorcode"]);
/** Fields that echo the request or name an item: never read for a rejection code. */
const IDENTIFIER_KEY =
  /sku|partnumber|itemnumber|item_?id|upc|identifier|^value$|^type$|^id$|number$/i;

function textCodes(text: string): string[] {
  return [...text.matchAll(TYPED_CODE_IN_TEXT)].map((match) => match[1] ?? "");
}

function collectJsonCodes(value: unknown, out: string[], depth: number, key: string): void {
  if (depth > 8) return;
  if (typeof value === "string") {
    // A message-like string (Warnings, Message, Description, ...): look for a standalone code.
    if (!IDENTIFIER_KEY.test(key)) out.push(...textCodes(value));
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectJsonCodes(item, out, depth + 1, key);
    return;
  }
  if (!isRecord(value)) return;
  for (const [childKey, child] of Object.entries(value)) {
    if (
      CODE_KEYS.has(childKey.toLowerCase()) &&
      (typeof child === "string" || typeof child === "number")
    ) {
      out.push(String(child));
    } else {
      collectJsonCodes(child, out, depth + 1, childKey);
    }
  }
}

function collectXmlCodes(text: string, out: string[]): void {
  for (const entry of parseXmlErrors(text)) {
    if (entry.code !== undefined) out.push(entry.code);
  }
  // Text nodes of every other element (<Message>, <Warning>, ...), except identifier elements.
  for (const node of text.matchAll(/<([A-Za-z][\w.-]*)(?:\s[^>]*)?>([^<]+)<\/\1>/g)) {
    const name = node[1] ?? "";
    if (name.toLowerCase() === "code" || IDENTIFIER_KEY.test(name)) continue;
    out.push(...textCodes(decodeXmlEntities(node[2] ?? "")));
  }
}

/**
 * The typed error for a typed Newegg code (CT045, CT104, CT114, PDR-0016) reported inside ANY
 * response body (typically a 2xx that carries a partial rejection): JSON object/array, XML or
 * plain text. Read: a JSON `Code` / `ErrorCode` property at any depth, an XML `<Code>` element,
 * and a standalone token in a message-like text (a JSON string value or XML text node, or the whole
 * plain-text body). Identifier fields (SellerPartNumber, NeweggItemNumber, SKU, UPC, Value, ...) are
 * skipped and the token must stand alone, so an echoed SKU such as `X-CT104-Y` is not a rejection.
 */
export function typedErrorInBody(
  bodyText: string | undefined,
  message: (code: string) => string,
  init: NeweggErrorInit = {},
): NeweggError | undefined {
  const text = (bodyText ?? "").trim();
  if (text === "") return undefined;
  const codes: string[] = [];
  let structured = false;
  if (text.startsWith("{") || text.startsWith("[")) {
    try {
      collectJsonCodes(JSON.parse(text), codes, 0, "");
      structured = true;
    } catch {
      // Not valid JSON despite the leading brace: treat it as plain text below.
    }
  } else if (text.startsWith("<")) {
    collectXmlCodes(text, codes);
    structured = true;
  }
  if (!structured) codes.push(...textCodes(text));
  for (const code of codes) {
    const typed = typedErrorForCode(code, message(code.trim().toUpperCase()), init);
    if (typed) return typed;
  }
  return undefined;
}
