/**
 * Public entry point for `@joinmarka/newegg-mcp`.
 *
 * Embedders typically call `loadMcpConfigFromEnv()` then `createNeweggMcpServer({ config })`
 * and connect the returned server to a transport. Tests inject a `client` (wired to the SDK's
 * mock fetch) and/or a `previewStore`.
 */
export {
  createNeweggMcpServer,
  buildMcpServer,
  enabledToolNames,
  defaultLogger,
  type CreateNeweggMcpServerOptions,
  type NeweggMcpServer,
  type ServerDeps,
} from "./server/build.js";
export { connectStdioTransport } from "./server/stdio.js";
export {
  startHttpServer,
  type StartHttpServerOptions,
  type HttpServerHandle,
} from "./server/http.js";

export {
  loadMcpConfigFromEnv,
  McpConfigError,
  type EnvRecord,
  type McpCredentials,
  type McpHttpConfig,
  type McpLimits,
  type McpPreviewIntegrity,
  type McpServerConfig,
} from "./config/index.js";

export {
  InMemoryPreviewStore,
  type ConsumeResult,
  type InMemoryPreviewStoreOptions,
  type InventoryPreviewRecord,
  type ListingPreviewRecord,
  type PricePreviewRecord,
  type PreviewRecord,
  type PreviewRecordBase,
  type PreviewScope,
  type PreviewStore,
  type ServiceWriteInputs,
  type ServiceWriteKind,
  type ServiceWritePreviewRecord,
  type VolumeDiscountPreviewRecord,
  type VolumeDiscountRemovalPreviewRecord,
  type ShippingLabelInputs,
  type ShippingLabelKind,
  type ShippingLabelPreviewRecord,
} from "./preview-store/index.js";

export { TOOL_NAMES, type ToolName } from "./tools/names.js";
export type { Logger, LogLevel } from "./tools/shared.js";

export { SERVER_NAME, SERVER_VERSION } from "./version.js";
