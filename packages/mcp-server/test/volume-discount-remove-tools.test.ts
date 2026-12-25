import { describe, expect, it } from "vitest";
import type { MockRoute } from "@joinmarka/newegg/testing";
import { callTool, makeEnv, startHarness } from "./helpers.js";

const writesEnv = (overrides: Record<string, string | undefined> = {}) =>
  makeEnv({ NEWEGG_MCP_ALLOW_WRITES: "true", ...overrides });

// Fictional identifiers; the wire shape follows the official feed page (contracts §22.5).
const ITEM = "9SIAFAKE0000001";
const REMOVE = { neweggItemNumber: ITEM, sellerPartNumber: "FAKE-SKU-1" };

function submitRoute(requestId = "VD-RM-9"): MockRoute {
  return {
    method: "POST",
    pathPattern: "datafeedmgmt/feeds/submitfeed",
    reply: () => ({
      status: 200,
      body: {
        IsSuccess: true,
        ResponseBody: {
          ResponseList: [
            {
              RequestId: requestId,
              RequestStatus: "SUBMITTED",
              RequestType: "VOLUME_DISCOUNT_DATA",
            },
          ],
        },
      },
    }),
  };
}

describe("newegg_volume_discount_preview_remove", () => {
  it("plans a removal, echoes the normalized items, flags it experimental and touches no network", async () => {
    const harness = await startHarness({ env: writesEnv(), routes: [submitRoute()] });
    try {
      const res = await callTool(harness.mcp, "newegg_volume_discount_preview_remove", {
        items: [REMOVE],
      });
      expect(res.isError).toBe(false);
      expect(res.json.mode).toBe("preview");
      expect(typeof res.json.previewId).toBe("string");
      expect((res.json.previewId as string).length).toBeGreaterThan(20);
      expect(res.structuredContent).toEqual(res.json);
      expect(res.json.items).toEqual([{ inputIndex: 0, ...REMOVE }]);
      const warnings = res.json.warnings as string[];
      expect(warnings.some((w) => w.includes("EXPERIMENTAL"))).toBe(true);
      expect(harness.calls).toHaveLength(0);
    } finally {
      await harness.close();
    }
  });

  it("is not registered when writes are disabled", async () => {
    const harness = await startHarness({ env: makeEnv({ NEWEGG_MCP_ALLOW_WRITES: "false" }) });
    try {
      const tools = (
        (await harness.mcp.listTools()) as { tools: Array<{ name: string }> }
      ).tools.map((tool) => tool.name);
      expect(tools).not.toContain("newegg_volume_discount_preview_remove");
      expect(tools).not.toContain("newegg_volume_discount_apply_remove");
    } finally {
      await harness.close();
    }
  });

  it.each([
    ["an item with no identifier", [{}]],
    ["tiers (that is an update)", [{ neweggItemNumber: ITEM, tiers: [] }]],
    ["an empty item list", []],
  ])("rejects %s", async (_label, items) => {
    const harness = await startHarness({ env: writesEnv() });
    try {
      const res = await callTool(harness.mcp, "newegg_volume_discount_preview_remove", { items });
      expect(res.isError).toBe(true);
      expect(harness.calls).toHaveLength(0);
    } finally {
      await harness.close();
    }
  });

  it("surfaces the SDK's unsupported-marketplace error on US", async () => {
    const harness = await startHarness({ env: writesEnv({ NEWEGG_MARKETPLACE: "us" }) });
    try {
      const res = await callTool(harness.mcp, "newegg_volume_discount_preview_remove", {
        items: [REMOVE],
      });
      expect(res.isError).toBe(true);
    } finally {
      await harness.close();
    }
  });
});

describe("newegg_volume_discount_apply_remove", () => {
  it("is unreachable when writes are disabled", async () => {
    const harness = await startHarness({ env: makeEnv({ NEWEGG_MCP_ALLOW_WRITES: "false" }) });
    try {
      const res = await callTool(harness.mcp, "newegg_volume_discount_apply_remove", {
        previewId: "x",
      });
      expect(res.isError).toBe(true);
      expect(harness.calls).toHaveLength(0);
    } finally {
      await harness.close();
    }
  });

  it("consumes the previewId and submits the feed with VolumeActivation False", async () => {
    const harness = await startHarness({ env: writesEnv(), routes: [submitRoute("VD-RM-9")] });
    try {
      const preview = await callTool(harness.mcp, "newegg_volume_discount_preview_remove", {
        items: [REMOVE],
      });
      const apply = await callTool(harness.mcp, "newegg_volume_discount_apply_remove", {
        previewId: preview.json.previewId as string,
      });
      expect(apply.isError).toBe(false);
      expect(apply.json.mode).toBe("apply");
      const feedJobs = apply.json.feedJobs as Array<{ requestId: string; requestType: string }>;
      expect(feedJobs).toHaveLength(1);
      expect(feedJobs[0]?.requestId).toBe("VD-RM-9");
      expect(feedJobs[0]?.requestType).toBe("VOLUME_DISCOUNT_DATA");
      const warnings = apply.json.warnings as string[];
      expect(warnings.some((w) => w.includes("newegg_feed_status"))).toBe(true);

      const submit = harness.calls.find((call) =>
        call.url.pathname.includes("datafeedmgmt/feeds/submitfeed"),
      );
      expect(submit?.method).toBe("POST");
      expect(submit?.url.search).toContain("requesttype=VOLUME_DISCOUNT_DATA");
      const body = JSON.stringify(submit?.bodyJson);
      expect(body).toContain('"VolumeActivation":"False"');
      expect(body).not.toContain("DiscountSetting");
    } finally {
      await harness.close();
    }
  });

  it("only applies the stored items: extra arguments are rejected", async () => {
    const harness = await startHarness({ env: writesEnv(), routes: [submitRoute()] });
    try {
      const preview = await callTool(harness.mcp, "newegg_volume_discount_preview_remove", {
        items: [REMOVE],
      });
      const res = await callTool(harness.mcp, "newegg_volume_discount_apply_remove", {
        previewId: preview.json.previewId as string,
        items: [{ neweggItemNumber: "9SIAFAKE0000002" }],
      });
      expect(res.isError).toBe(true);
      expect(harness.calls).toHaveLength(0);
    } finally {
      await harness.close();
    }
  });

  it("rejects a second apply of the same preview (single-use)", async () => {
    const harness = await startHarness({ env: writesEnv(), routes: [submitRoute()] });
    try {
      const preview = await callTool(harness.mcp, "newegg_volume_discount_preview_remove", {
        items: [REMOVE],
      });
      const previewId = preview.json.previewId as string;
      const first = await callTool(harness.mcp, "newegg_volume_discount_apply_remove", {
        previewId,
      });
      expect(first.isError).toBe(false);
      const second = await callTool(harness.mcp, "newegg_volume_discount_apply_remove", {
        previewId,
      });
      expect(second.isError).toBe(true);
      expect(second.json.errorCode).toBe("preview_already_used");
    } finally {
      await harness.close();
    }
  });

  it("refuses a volume-discount UPDATE previewId (kind mismatch) and sends nothing", async () => {
    const harness = await startHarness({ env: writesEnv(), routes: [submitRoute()] });
    try {
      const preview = await callTool(harness.mcp, "newegg_volume_discount_preview_update", {
        items: [{ neweggItemNumber: ITEM, tiers: [{ quantity: 5, sellingPrice: 90 }] }],
      });
      const apply = await callTool(harness.mcp, "newegg_volume_discount_apply_remove", {
        previewId: preview.json.previewId as string,
      });
      expect(apply.isError).toBe(true);
      expect(apply.json.errorCode).toBe("preview_kind_mismatch");
      expect(harness.calls).toHaveLength(0);
    } finally {
      await harness.close();
    }
  });

  it("refuses a removal previewId applied through the update tool (kind mismatch)", async () => {
    const harness = await startHarness({ env: writesEnv(), routes: [submitRoute()] });
    try {
      const preview = await callTool(harness.mcp, "newegg_volume_discount_preview_remove", {
        items: [REMOVE],
      });
      const apply = await callTool(harness.mcp, "newegg_volume_discount_apply_update", {
        previewId: preview.json.previewId as string,
      });
      expect(apply.isError).toBe(true);
      expect(apply.json.errorCode).toBe("preview_kind_mismatch");
      expect(harness.calls).toHaveLength(0);
    } finally {
      await harness.close();
    }
  });
});
