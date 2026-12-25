/**
 * The MCP-SDK-touching layer (ADR 0001). It adapts the pure tool definitions and resource
 * builders into MCP `registerTool` / `registerResource` calls, and exposes the public
 * `createNeweggMcpServer` factory. Tool *logic* lives under `../tools`; this file only wires it.
 */
import { type z } from "zod";
import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult, ReadResourceResult } from "@modelcontextprotocol/sdk/types.js";
import {
  createNeweggClient,
  NeweggBaseUrlNotAllowedError,
  NeweggConfigurationError,
} from "@joinmarka/newegg";
import type {
  NeweggClient,
  NeweggClientConfig,
  NeweggLogger,
  OperationStore,
} from "@joinmarka/newegg";
import { McpConfigError, weakBearerTokenReason, type McpServerConfig } from "../config/index.js";
import {
  bindPreviewStoreToSession,
  InMemoryPreviewStore,
  type PreviewStore,
} from "../preview-store/index.js";
import { operationStoreFor } from "./operation-store.js";
import { SERVER_NAME, SERVER_VERSION } from "../version.js";
import { redactLogFields } from "../tools/log-redact.js";
import { buildCapabilities, buildPublicConfiguration } from "../resources/index.js";
import {
  TOOL_NAMES,
  catalogLookupStatusTool,
  catalogResolveTool,
  reportsDailyInventoryTool,
  reportsDailyPriceTool,
  reportsItemBasicInfoTool,
  reportsOrderListTool,
  reportsRmaListTool,
  reportsSettlementSummaryTool,
  reportsSettlementTransactionsTool,
  reportsStatusTool,
  createInventoryPreviewTool,
  createListingPreviewTool,
  listingApplyTool,
  volumeDiscountGetTool,
  createVolumeDiscountPreviewTool,
  volumeDiscountApplyTool,
  createVolumeDiscountRemovePreviewTool,
  volumeDiscountRemoveApplyTool,
  feedResultTool,
  feedStatusInputSchema,
  feedStatusTool,
  inventoryApplyTool,
  inventoryGetTool,
  ordersGetStatusTool,
  ordersGetAdditionalInfoTool,
  ordersGetTool,
  ordersListTool,
  refundListTool,
  refundStatusTool,
  rmaGetTool,
  rmaListTool,
  createRmaPreviewSubmitTool,
  rmaApplySubmitTool,
  createRmaPreviewEditTool,
  rmaApplyEditTool,
  createRmaPreviewProcessTool,
  rmaApplyProcessTool,
  createRmaPreviewRejectTool,
  rmaApplyRejectTool,
  createRefundPreviewIssueTool,
  refundApplyIssueTool,
  createPricingPreviewTool,
  pricingApplyTool,
  pricingGetTool,
  serviceStatusTool,
  sellerStatusTool,
  industriesListTool,
  subcategoriesListTool,
  subcategoryPropertiesTool,
  propertyValuesTool,
  sbnShipmentsListTool,
  sbnRequestStatusTool,
  sbnRequestResultTool,
  sbnWarehousesListTool,
  shippingLabelEstimateTool,
  shippingLabelPreviewCreateTool,
  shippingLabelApplyCreateTool,
  shippingLabelPreviewReprintTool,
  shippingLabelApplyReprintTool,
  adsCampaignsListTool,
  adsCampaignGetTool,
  adsGroupsListTool,
  adsKeywordsListTool,
  adsPerformanceReportTool,
  type Logger,
  type ToolContext,
  type ToolDefinition,
  type ToolResult,
} from "../tools/index.js";

/**
 * Default structured logger: JSON lines on stderr (never stdout). Every string field is redacted
 * (URL credentials and query strings), so no call site can leak them by accident.
 */
export const defaultLogger: Logger = (level, event, fields) => {
  const entry: Record<string, unknown> = { level, event, time: new Date().toISOString() };
  if (fields !== undefined) {
    for (const [key, value] of Object.entries(fields)) {
      if (value !== undefined) {
        entry[key] = redactLogFields(value);
      }
    }
  }
  console.error(JSON.stringify(entry));
};

/** Options for the server factory. Injecting `client`/`previewStore` is how tests wire mocks. */
export interface CreateNeweggMcpServerOptions {
  readonly config: McpServerConfig;
  readonly client?: NeweggClient;
  readonly previewStore?: PreviewStore;
  readonly logger?: Logger;
  readonly now?: () => Date;
  /**
   * The MCP session this server instance serves (the HTTP transport passes one per session).
   * Previews it creates can only be applied from the same session; leave unset on stdio, which has
   * a single implicit session.
   */
  readonly sessionId?: string;
}

export interface NeweggMcpServer {
  readonly server: McpServer;
  close(): Promise<void>;
}

/** Fully-resolved dependencies for {@link buildMcpServer}. */
export interface ServerDeps {
  readonly config: McpServerConfig;
  readonly client: NeweggClient;
  readonly previewStore: PreviewStore;
  readonly logger: Logger;
  readonly now: () => Date;
  readonly sessionId?: string;
}

function adaptLogger(logger: Logger): NeweggLogger {
  return {
    debug: (event, fields) => logger("debug", event, fields),
    info: (event, fields) => logger("info", event, fields),
    warn: (event, fields) => logger("warn", event, fields),
    error: (event, fields) => logger("error", event, fields),
  };
}

/**
 * Builds the SDK client from config. Only the trusted base-URL override is forwarded. Fails closed
 * when the config carries no `credentialMarketplace` (a hand-built or cast config): without it the SDK
 * skips the credential binding and a key pair from another marketplace would silently serve its own
 * account (T-5911, ADR 0006). `loadMcpConfigFromEnv` always sets it.
 */
function createClientFromConfig(
  config: McpServerConfig,
  logger: Logger,
  operationStore: OperationStore,
): NeweggClient {
  if ((config.credentialMarketplace as string | undefined) === undefined) {
    throw new NeweggConfigurationError(
      "McpServerConfig.credentialMarketplace is required: the credentials must be bound to the " +
        "marketplace they were issued for (use loadMcpConfigFromEnv, or set it explicitly).",
    );
  }
  const clientConfig: NeweggClientConfig = {
    sellerId: config.credentials.sellerId,
    apiKey: config.credentials.apiKey,
    secretKey: config.credentials.secretKey,
    marketplace: config.marketplace,
    credentialMarketplace: config.credentialMarketplace,
    logger: adaptLogger(logger),
    operationStore,
    labelCreateGuardWindowMs: config.limits.labelCreateGuardHours * 3_600_000,
  };
  if (
    config.reportFtps !== true &&
    (config.reportFtpsCertSha256 !== undefined || config.reportFtpsCa !== undefined)
  ) {
    // loadMcpConfigFromEnv already refuses this; never drop a pin silently for a hand-built config.
    throw new NeweggConfigurationError(
      "A report FTPS pin or CA is configured without reportFtps: refusing to fall back to plain FTP.",
    );
  }
  if (config.reportFtps === true) {
    clientConfig.reportFileFtp = {
      ftps: true,
      ...(config.reportFtpsCertSha256 === undefined
        ? {}
        : { tlsPinnedCertSha256: config.reportFtpsCertSha256 }),
      ...(config.reportFtpsCa === undefined ? {} : { tlsCa: config.reportFtpsCa }),
    };
  }
  if (config.baseUrl !== undefined) {
    clientConfig.baseUrl = config.baseUrl;
    clientConfig.allowCustomBaseUrl = config.allowCustomBaseUrl === true;
  }
  try {
    return createNeweggClient(clientConfig);
  } catch (err) {
    if (err instanceof NeweggBaseUrlNotAllowedError) {
      // Name the env var; the SDK message is static and names only its own field. No values echoed.
      throw new McpConfigError(
        "NEWEGG_API_BASE_URL must be an https newegg.com host (or http loopback); " +
          "set NEWEGG_MCP_ALLOW_CUSTOM_BASE_URL=true to use another https host.",
        { cause: err },
      );
    }
    throw err;
  }
}

/**
 * The set of tool names actually registered for a given config. Every write flow is preview ->
 * apply (ADR 0005), and BOTH halves exist only with `NEWEGG_MCP_ALLOW_WRITES=true`: a preview that
 * registered with writes off would still fill the preview store and offer a plan nothing can apply.
 */
export function enabledToolNames(config: McpServerConfig): string[] {
  const names: string[] = [TOOL_NAMES.inventoryGet];
  if (config.allowWrites) {
    names.push(TOOL_NAMES.inventoryPreviewUpdate, TOOL_NAMES.inventoryApplyUpdate);
  }
  // Price reads (Get Item Price) are read-only and never write-gated.
  names.push(TOOL_NAMES.pricingGet);
  names.push(TOOL_NAMES.feedStatus, TOOL_NAMES.feedResult, TOOL_NAMES.serviceStatus);
  // Order reads are always available (never write-gated).
  names.push(
    TOOL_NAMES.ordersList,
    TOOL_NAMES.ordersGet,
    TOOL_NAMES.ordersGetStatus,
    TOOL_NAMES.ordersGetAdditionalInfo,
  );
  // RMA / courtesy refund reads (contracts §18) are always available (never write-gated).
  names.push(TOOL_NAMES.rmaList, TOOL_NAMES.rmaGet, TOOL_NAMES.refundList, TOOL_NAMES.refundStatus);
  // Seller / category reference reads (contracts §19) are always available (never write-gated).
  names.push(
    TOOL_NAMES.sellerStatus,
    TOOL_NAMES.industriesList,
    TOOL_NAMES.subcategoriesList,
    TOOL_NAMES.subcategoryProperties,
    TOOL_NAMES.propertyValues,
  );
  // Shipped-by-Newegg inbound-shipment reads (contracts §21) are always available (never write-gated).
  names.push(
    TOOL_NAMES.sbnShipmentsList,
    TOOL_NAMES.sbnRequestStatus,
    TOOL_NAMES.sbnRequestResult,
    TOOL_NAMES.sbnWarehousesList,
  );
  // Sponsored Ads reads (contracts §25) are always available (never write-gated): every one is a
  // READ even though Newegg uses POST; no ads write is exposed.
  names.push(
    TOOL_NAMES.adsCampaignsList,
    TOOL_NAMES.adsCampaignGet,
    TOOL_NAMES.adsGroupsList,
    TOOL_NAMES.adsKeywordsList,
    TOOL_NAMES.adsPerformanceReport,
  );
  // Catalog resolution is read-only (report submission mutates nothing; contracts §12.4).
  names.push(TOOL_NAMES.catalogResolve, TOOL_NAMES.catalogLookupStatus);
  // Reports (settlement / daily inventory / daily price) are read-only report jobs (contracts §17).
  names.push(
    TOOL_NAMES.reportsSettlementSummary,
    TOOL_NAMES.reportsSettlementTransactions,
    TOOL_NAMES.reportsDailyInventory,
    TOOL_NAMES.reportsDailyPrice,
    TOOL_NAMES.reportsItemBasicInfo,
    TOOL_NAMES.reportsOrderList,
    TOOL_NAMES.reportsRmaList,
    TOOL_NAMES.reportsStatus,
  );
  // Listing creation: BOTH the preview and the apply tool exist only with writes enabled.
  if (config.allowWrites) {
    names.push(TOOL_NAMES.listingPreviewCreate, TOOL_NAMES.listingApplyCreate);
  }
  // Volume discounts (contracts §22): only the read is never write-gated; the preview and the
  // apply tool exist only with writes enabled.
  names.push(TOOL_NAMES.volumeDiscountGet);
  if (config.allowWrites) {
    names.push(TOOL_NAMES.volumeDiscountPreviewUpdate, TOOL_NAMES.volumeDiscountApplyUpdate);
    names.push(TOOL_NAMES.volumeDiscountPreviewRemove, TOOL_NAMES.volumeDiscountApplyRemove);
  }
  // Price updates: BOTH the preview and the apply tool exist only with writes enabled.
  if (config.allowWrites) {
    names.push(TOOL_NAMES.pricingPreviewUpdate, TOOL_NAMES.pricingApplyUpdate);
  }
  // RMA and courtesy-refund writes (contracts §20) move customer money or change a return: BOTH the
  // preview and the apply tool of each exist only with writes enabled.
  if (config.allowWrites) {
    names.push(
      TOOL_NAMES.rmaPreviewSubmit,
      TOOL_NAMES.rmaApplySubmit,
      TOOL_NAMES.rmaPreviewEdit,
      TOOL_NAMES.rmaApplyEdit,
      TOOL_NAMES.rmaPreviewProcess,
      TOOL_NAMES.rmaApplyProcess,
      TOOL_NAMES.rmaPreviewReject,
      TOOL_NAMES.rmaApplyReject,
      TOOL_NAMES.refundPreviewIssue,
      TOOL_NAMES.refundApplyIssue,
    );
  }
  // Buying or reprinting a UPS label spends money (contracts §23): BOTH the preview and the apply
  // tool of each exist only with writes enabled. So does the label quote: Newegg documents it as
  // estimation only, but that is unproven live (contracts §23.6), so it is gated like a write.
  if (config.allowWrites) {
    names.push(
      TOOL_NAMES.shippingLabelEstimate,
      TOOL_NAMES.shippingLabelPreviewCreate,
      TOOL_NAMES.shippingLabelApplyCreate,
      TOOL_NAMES.shippingLabelPreviewReprint,
      TOOL_NAMES.shippingLabelApplyReprint,
    );
  }
  return names;
}

function toCallToolResult(result: ToolResult): CallToolResult {
  if (!result.ok) {
    return {
      isError: true,
      content: [{ type: "text", text: JSON.stringify(result.error, null, 2) }],
    };
  }
  // Round-trip through JSON so the structured object is pure JSON (no undefined/Date) and is
  // byte-identical to its text fallback.
  const structured = JSON.parse(JSON.stringify(result.structuredContent)) as Record<
    string,
    unknown
  >;
  return {
    structuredContent: structured,
    content: [{ type: "text", text: JSON.stringify(structured, null, 2) }],
  };
}

function registerToolDefinition<InputSchema extends z.ZodType, OutputSchema extends z.ZodType>(
  server: McpServer,
  definition: ToolDefinition<InputSchema, OutputSchema>,
  ctx: ToolContext,
): void {
  // The schemas are widened to the concrete `z.ZodType` so the SDK's overload resolves the tool
  // callback's arg type (a conditional over a bare type variable would stay deferred). The real
  // (strict) schema object is still used at runtime for validation and JSON-schema generation.
  server.registerTool(
    definition.name,
    {
      title: definition.title,
      description: definition.description,
      inputSchema: definition.inputSchema as z.ZodType,
      outputSchema: definition.outputSchema as z.ZodType,
      annotations: definition.annotations,
    },
    async (args) =>
      // The MCP SDK has already validated `args` against the input schema; this cast bridges the
      // SDK's inferred arg type to the handler's zod-inferred input type.
      toCallToolResult(await definition.handler(args as unknown as z.infer<InputSchema>, ctx)),
  );
}

function jsonResource(uri: URL, payload: unknown): ReadResourceResult {
  return {
    contents: [
      { uri: uri.href, mimeType: "application/json", text: JSON.stringify(payload, null, 2) },
    ],
  };
}

function registerResources(server: McpServer, ctx: ToolContext, toolNames: string[]): void {
  server.registerResource(
    "newegg-capabilities",
    "newegg://capabilities",
    {
      title: "Newegg MCP server capabilities",
      description: "Server identity, registered tools, marketplace, and configured limits.",
      mimeType: "application/json",
    },
    (uri) => jsonResource(uri, buildCapabilities(ctx.config, toolNames)),
  );

  server.registerResource(
    "newegg-configuration-public",
    "newegg://configuration/public",
    {
      title: "Newegg MCP public configuration",
      description: "Non-sensitive operational configuration and Newegg batch limits.",
      mimeType: "application/json",
    },
    (uri) => jsonResource(uri, buildPublicConfiguration(ctx.config, toolNames)),
  );

  server.registerResource(
    "newegg-feed",
    new ResourceTemplate("newegg://feeds/{requestId}", { list: undefined }),
    {
      title: "Newegg feed status",
      description:
        "Feed processing status for a given feed request id (same payload as newegg_feed_status).",
      mimeType: "application/json",
    },
    async (uri, variables) => {
      const raw = variables.requestId;
      const requestId = Array.isArray(raw) ? (raw[0] ?? "") : (raw ?? "");
      const parsed = feedStatusInputSchema.safeParse({ requestId });
      if (!parsed.success) {
        return jsonResource(uri, {
          errorCode: "validation",
          message:
            "Invalid feed requestId in resource URI (expected 1-64 alphanumeric characters).",
        });
      }
      const result = await feedStatusTool.handler(parsed.data, ctx);
      return jsonResource(uri, result.ok ? result.structuredContent : result.error);
    },
  );
}

/** Builds and wires a fresh `McpServer` (not yet connected to a transport). */
export function buildMcpServer(deps: ServerDeps): McpServer {
  const { config } = deps;
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION });
  const ctx: ToolContext = {
    client: deps.client,
    config,
    // Every handler sees the store through its session: records are stamped on put and only
    // this session's records can be read or consumed (T-5675).
    previewStore: bindPreviewStoreToSession(deps.previewStore, deps.sessionId),
    logger: deps.logger,
    now: deps.now,
    sessionId: deps.sessionId,
  };

  registerToolDefinition(server, inventoryGetTool, ctx);
  if (config.allowWrites) {
    registerToolDefinition(server, createInventoryPreviewTool(config), ctx);
    registerToolDefinition(server, inventoryApplyTool, ctx);
  }
  registerToolDefinition(server, pricingGetTool, ctx);
  registerToolDefinition(server, feedStatusTool, ctx);
  registerToolDefinition(server, feedResultTool, ctx);
  registerToolDefinition(server, serviceStatusTool, ctx);
  registerToolDefinition(server, ordersListTool, ctx);
  registerToolDefinition(server, ordersGetTool, ctx);
  registerToolDefinition(server, ordersGetStatusTool, ctx);
  registerToolDefinition(server, ordersGetAdditionalInfoTool, ctx);
  registerToolDefinition(server, rmaListTool, ctx);
  registerToolDefinition(server, rmaGetTool, ctx);
  registerToolDefinition(server, refundListTool, ctx);
  registerToolDefinition(server, refundStatusTool, ctx);
  registerToolDefinition(server, sellerStatusTool, ctx);
  registerToolDefinition(server, industriesListTool, ctx);
  registerToolDefinition(server, subcategoriesListTool, ctx);
  registerToolDefinition(server, subcategoryPropertiesTool, ctx);
  registerToolDefinition(server, propertyValuesTool, ctx);
  registerToolDefinition(server, sbnShipmentsListTool, ctx);
  registerToolDefinition(server, sbnRequestStatusTool, ctx);
  registerToolDefinition(server, sbnRequestResultTool, ctx);
  registerToolDefinition(server, sbnWarehousesListTool, ctx);
  registerToolDefinition(server, adsCampaignsListTool, ctx);
  registerToolDefinition(server, adsCampaignGetTool, ctx);
  registerToolDefinition(server, adsGroupsListTool, ctx);
  registerToolDefinition(server, adsKeywordsListTool, ctx);
  registerToolDefinition(server, adsPerformanceReportTool, ctx);
  registerToolDefinition(server, catalogResolveTool, ctx);
  registerToolDefinition(server, catalogLookupStatusTool, ctx);
  registerToolDefinition(server, reportsSettlementSummaryTool, ctx);
  registerToolDefinition(server, reportsSettlementTransactionsTool, ctx);
  registerToolDefinition(server, reportsDailyInventoryTool, ctx);
  registerToolDefinition(server, reportsDailyPriceTool, ctx);
  registerToolDefinition(server, reportsItemBasicInfoTool, ctx);
  registerToolDefinition(server, reportsOrderListTool, ctx);
  registerToolDefinition(server, reportsRmaListTool, ctx);
  registerToolDefinition(server, reportsStatusTool, ctx);
  if (config.allowWrites) {
    registerToolDefinition(server, createListingPreviewTool(config), ctx);
    registerToolDefinition(server, listingApplyTool, ctx);
  }
  registerToolDefinition(server, volumeDiscountGetTool, ctx);
  if (config.allowWrites) {
    registerToolDefinition(server, createVolumeDiscountPreviewTool(config), ctx);
    registerToolDefinition(server, volumeDiscountApplyTool, ctx);
    registerToolDefinition(server, createVolumeDiscountRemovePreviewTool(config), ctx);
    registerToolDefinition(server, volumeDiscountRemoveApplyTool, ctx);
  }
  if (config.allowWrites) {
    registerToolDefinition(server, createPricingPreviewTool(config), ctx);
    registerToolDefinition(server, pricingApplyTool, ctx);
  }
  if (config.allowWrites) {
    registerToolDefinition(server, createRmaPreviewSubmitTool(config), ctx);
    registerToolDefinition(server, rmaApplySubmitTool, ctx);
    registerToolDefinition(server, createRmaPreviewEditTool(config), ctx);
    registerToolDefinition(server, rmaApplyEditTool, ctx);
    registerToolDefinition(server, createRmaPreviewProcessTool(config), ctx);
    registerToolDefinition(server, rmaApplyProcessTool, ctx);
    registerToolDefinition(server, createRmaPreviewRejectTool(config), ctx);
    registerToolDefinition(server, rmaApplyRejectTool, ctx);
    registerToolDefinition(server, createRefundPreviewIssueTool(config), ctx);
    registerToolDefinition(server, refundApplyIssueTool, ctx);
  }
  if (config.allowWrites) {
    registerToolDefinition(server, shippingLabelEstimateTool, ctx);
    registerToolDefinition(server, shippingLabelPreviewCreateTool, ctx);
    registerToolDefinition(server, shippingLabelApplyCreateTool, ctx);
    registerToolDefinition(server, shippingLabelPreviewReprintTool, ctx);
    registerToolDefinition(server, shippingLabelApplyReprintTool, ctx);
  }

  registerResources(server, ctx, enabledToolNames(config));
  return server;
}

/**
 * Creates a Newegg MCP server instance. When `client` is omitted, one is built from `config`
 * (only the trusted base-URL override is forwarded). The returned server is not yet connected
 * to a transport — callers connect it via stdio or the HTTP transport.
 */
export function createNeweggMcpServer(options: CreateNeweggMcpServerOptions): NeweggMcpServer {
  const { config } = options;
  // loadMcpConfigFromEnv already enforces this; a hand-built config gets the same rule. Names the
  // variable and the rule only, never the key.
  const hmacKey = config.previewIntegrity?.hmacKey;
  const keyWeakness = hmacKey === undefined ? undefined : weakBearerTokenReason(hmacKey);
  if (keyWeakness !== undefined) {
    throw new McpConfigError(
      `NEWEGG_MCP_PREVIEW_HMAC_KEY (previewIntegrity.hmacKey) ${keyWeakness}.`,
    );
  }
  const logger = options.logger ?? defaultLogger;
  const now = options.now ?? (() => new Date());
  const previewStore = options.previewStore ?? new InMemoryPreviewStore(now);
  const client =
    options.client ??
    createClientFromConfig(config, logger, operationStoreFor(previewStore, config, logger));
  const server = buildMcpServer({
    config,
    client,
    previewStore,
    logger,
    now,
    sessionId: options.sessionId,
  });
  return {
    server,
    close: () => server.close(),
  };
}
