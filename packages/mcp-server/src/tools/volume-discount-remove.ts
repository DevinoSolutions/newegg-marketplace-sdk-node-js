/**
 * The gated preview/apply pair for volume-discount REMOVAL (contracts §22.5, EXPERIMENTAL),
 * mirroring the update pair in `volume-discount-write.ts` and the listing flow (ADR 0005).
 * `newegg_volume_discount_preview_remove` validates the item identifiers offline (zero network),
 * stores them under a cryptographically random previewId and returns the plan.
 * `newegg_volume_discount_apply_remove` atomically consumes that previewId and submits the
 * VOLUME_DISCOUNT_DATA feed with `VolumeActivation` False - it registers only when writes are
 * enabled.
 */
import { randomBytes } from "node:crypto";
import { z } from "zod";
import type { McpServerConfig } from "../config/index.js";
import type { VolumeDiscountRemovalPreviewRecord } from "../preview-store/index.js";
import {
  errorResult,
  mapErrorToPayload,
  marketplaceSchema,
  okResult,
  rateLimitOutputSchema,
  serializeRateLimit,
  type ToolContext,
  type ToolDefinition,
  type ToolResult,
} from "./shared.js";
import { appendConsumedNote, consumeTypedPreview } from "./preview-apply-core.js";
import { TOOL_NAMES } from "./names.js";
import { hashItemsPreview, sealFor } from "./preview-hash.js";
import { feedJobSchema, itemAssignmentSchema } from "./volume-discount-write.js";

// ---------------------------------------------------------------------------
// input schema (mirrors the SDK's VolumeDiscountRemoval)
// ---------------------------------------------------------------------------
const removeItemSchema = z
  .strictObject({
    neweggItemNumber: z.string().min(1).optional().describe("Newegg item number."),
    sellerPartNumber: z.string().min(1).max(40).optional().describe("Seller SKU."),
  })
  .refine((item) => item.neweggItemNumber !== undefined || item.sellerPartNumber !== undefined, {
    message: "Provide neweggItemNumber or sellerPartNumber.",
  })
  .describe("The item whose whole volume discount to remove (send both identifiers when known).");

function makeInputSchema(maxItems: number) {
  return z
    .strictObject({
      items: z
        .array(removeItemSchema)
        .min(1)
        .max(maxItems)
        .describe(`1-${maxItems} items whose volume discount to remove.`),
    })
    .describe("Volume-discount removals to validate and plan (nothing is changed here).");
}

type PreviewInputSchema = ReturnType<typeof makeInputSchema>;
type PreviewInput = z.infer<PreviewInputSchema>;

// ---------------------------------------------------------------------------
// output schema (permissive; fields are mode-dependent)
// ---------------------------------------------------------------------------
const normalizedRemovalSchema = z.object({
  inputIndex: z.number().int(),
  neweggItemNumber: z.string().optional(),
  sellerPartNumber: z.string().optional(),
});

const operationResultSchema = z.object({
  marketplace: marketplaceSchema,
  mode: z.enum(["preview", "apply"]),
  itemCount: z.number().int().optional(),
  chunkCount: z.number().int().optional(),
  previewId: z.string().optional(),
  previewExpiresAt: z.string().optional(),
  items: z.array(normalizedRemovalSchema).optional(),
  feedJobs: z.array(feedJobSchema).optional(),
  itemAssignments: z.array(itemAssignmentSchema).optional(),
  warnings: z.array(z.string()),
  rateLimit: rateLimitOutputSchema.optional(),
});

// ---------------------------------------------------------------------------
// newegg_volume_discount_preview_remove
// ---------------------------------------------------------------------------
async function previewHandler(input: PreviewInput, ctx: ToolContext): Promise<ToolResult> {
  const { limits } = ctx.config;

  let preview;
  try {
    preview = ctx.client.volumeDiscounts.previewRemove(input.items);
  } catch (error) {
    return errorResult(mapErrorToPayload(error, ctx.logger));
  }

  const createdAt = ctx.now();
  const expiresAt = new Date(createdAt.getTime() + limits.previewTtlSeconds * 1000);
  const previewId = randomBytes(32).toString("base64url");

  const record: VolumeDiscountRemovalPreviewRecord = {
    previewId,
    kind: "volumeDiscountRemove",
    hash: hashItemsPreview(
      sealFor(ctx, previewId, expiresAt),
      "volumeDiscountRemove",
      preview.marketplace,
      preview.items,
    ),
    marketplace: preview.marketplace,
    items: preview.items,
    createdAt,
    expiresAt,
  };
  await ctx.previewStore.put(record);

  const warnings = [
    ...preview.warnings,
    "Apply submits an asynchronous data feed; poll newegg_feed_status / newegg_feed_result.",
  ];

  return okResult({
    marketplace: preview.marketplace,
    mode: "preview",
    itemCount: preview.itemCount,
    chunkCount: preview.chunkCount,
    previewId,
    previewExpiresAt: expiresAt.toISOString(),
    items: preview.items,
    warnings,
  });
}

export function createVolumeDiscountRemovePreviewTool(
  config: McpServerConfig,
): ToolDefinition<PreviewInputSchema, typeof operationResultSchema> {
  return {
    name: TOOL_NAMES.volumeDiscountPreviewRemove,
    title: "Preview a volume discount removal",
    description:
      "EXPERIMENTAL. Validate and plan removing the WHOLE quantity-tier volume discount (every " +
      "tier) from existing items. The removal follows the official feed documentation but has not " +
      "been verified against a live account. Returns the normalized items and a single-use " +
      "previewId; nothing is changed here. When the item's selling price is also being cut, remove " +
      "the discount first and wait for it to go live (about 11-16 minutes) before cutting the " +
      "price, or Newegg refuses the price with CT065. Only the Canadian marketplace supports it.",
    annotations: { readOnlyHint: true, openWorldHint: true },
    inputSchema: makeInputSchema(config.limits.maxItemsPerOperation),
    outputSchema: operationResultSchema,
    handler: previewHandler,
  };
}

// ---------------------------------------------------------------------------
// newegg_volume_discount_apply_remove
// ---------------------------------------------------------------------------
const applyInputSchema = z
  .strictObject({
    previewId: z
      .string()
      .min(1)
      .describe("The single-use previewId returned by newegg_volume_discount_preview_remove."),
  })
  .describe("The previewId to apply. Items cannot be supplied here.");

async function applyHandler(
  input: z.infer<typeof applyInputSchema>,
  ctx: ToolContext,
): Promise<ToolResult> {
  const outcome = await consumeTypedPreview(ctx, input.previewId, "volumeDiscountRemove");
  if ("error" in outcome) {
    return outcome.error;
  }

  const record = outcome.record;
  try {
    // The SDK round-trips its own normalized output (strips inputIndex internally).
    const submission = await ctx.client.volumeDiscounts.remove(record.items);

    const warnings = [...submission.warnings];
    if (submission.feeds.length > 0) {
      warnings.push(
        "Feed accepted; poll newegg_feed_status with the requestId(s) and fetch " +
          "newegg_feed_result once FINISHED, then confirm with newegg_volume_discount_get " +
          "(a removal can take about 11-16 minutes to show).",
      );
    }

    return okResult({
      marketplace: record.marketplace,
      mode: "apply",
      previewId: record.previewId,
      feedJobs: submission.feeds.map((feed) => ({
        requestId: feed.requestId,
        requestType: feed.requestType,
        status: feed.status,
        itemCount: feed.itemCount,
        chunkIndex: feed.chunkIndex,
      })),
      itemAssignments: submission.itemAssignments,
      warnings,
      rateLimit: serializeRateLimit(submission.rateLimit),
    });
  } catch (error) {
    return errorResult(appendConsumedNote(mapErrorToPayload(error, ctx.logger)));
  }
}

export const volumeDiscountRemoveApplyTool: ToolDefinition<
  typeof applyInputSchema,
  typeof operationResultSchema
> = {
  name: TOOL_NAMES.volumeDiscountApplyRemove,
  title: "Apply a previewed volume discount removal",
  description:
    "EXPERIMENTAL. Remove exactly the volume discounts captured by a previewId from " +
    "newegg_volume_discount_preview_remove. Accepts only the previewId - items cannot be changed " +
    "at apply time. The preview is single-use and consumed atomically (replays and expired " +
    "previews are rejected). Submits the VOLUME_DISCOUNT_DATA data feed (VolumeActivation False) " +
    "and returns feed jobs to poll with newegg_feed_status / newegg_feed_result. This tool exists " +
    "only when the server is started with writes enabled.",
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: true,
  },
  inputSchema: applyInputSchema,
  outputSchema: operationResultSchema,
  handler: applyHandler,
};
