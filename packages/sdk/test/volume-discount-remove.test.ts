import { describe, expect, it } from "vitest";
import type { MockRoute } from "../src/testing/index.js";
import {
  IndeterminateFeedSubmissionError,
  NeweggFeedSubmissionError,
  NeweggValidationError,
  UnsupportedMarketplaceOperationError,
} from "../src/index.js";
import type { NormalizedVolumeDiscountRemoval, VolumeDiscountRemoval } from "../src/index.js";
import { buildVolumeDiscountRemovalEnvelope } from "../src/platform/volume-discount.js";
import { makeClient, paths } from "./helpers.js";

// Fictional identifiers. The envelope shapes follow the official "Volume Discount Feed" page
// (contracts §22.5): removal is VolumeActivation "False" with no DiscountSetting.
const ITEM = "9SIAFAKE0000001";
const SKU = "FAKE-SKU-1";

function submitRoute(): MockRoute {
  let n = 1;
  return {
    method: "POST",
    pathPattern: paths.feedSubmit,
    reply: () => ({
      status: 200,
      body: {
        IsSuccess: true,
        OperationType: "SubmitFeedResponse",
        ResponseBody: {
          ResponseList: [
            {
              RequestId: `VD-RM-${n++}`,
              RequestStatus: "SUBMITTED",
              RequestType: "VOLUME_DISCOUNT_DATA",
            },
          ],
        },
      },
    }),
  };
}

interface RemovalEnvelope {
  NeweggEnvelope: {
    Header: { DocumentVersion: string };
    MessageType: string;
    Message: { VolumeDiscountList: { ItemVolumeDiscountInfo: Array<Record<string, unknown>> } };
  };
}

describe("volume-discount removal envelope (contracts §22.5)", () => {
  it("emits VolumeActivation False with no DiscountSetting, ids exactly as given", () => {
    const items: NormalizedVolumeDiscountRemoval[] = [
      { inputIndex: 0, sellerPartNumber: SKU, neweggItemNumber: ITEM },
      { inputIndex: 1, sellerPartNumber: "FAKE-SKU-2" },
      { inputIndex: 2, neweggItemNumber: "9SIAFAKE0000003" },
    ];
    const envelope = buildVolumeDiscountRemovalEnvelope(items) as RemovalEnvelope;
    expect(envelope.NeweggEnvelope.Header.DocumentVersion).toBe("1.0");
    expect(envelope.NeweggEnvelope.MessageType).toBe("VolumeDiscount");
    expect(envelope.NeweggEnvelope.Message.VolumeDiscountList.ItemVolumeDiscountInfo).toEqual([
      { SellerPartNumber: SKU, NeweggItemNumber: ITEM, VolumeActivation: "False" },
      { SellerPartNumber: "FAKE-SKU-2", VolumeActivation: "False" },
      { NeweggItemNumber: "9SIAFAKE0000003", VolumeActivation: "False" },
    ]);
  });

  it("never carries a DiscountSetting or a Tier", () => {
    const text = JSON.stringify(
      buildVolumeDiscountRemovalEnvelope([{ inputIndex: 0, neweggItemNumber: ITEM }]),
    );
    expect(text).not.toContain("DiscountSetting");
    expect(text).not.toContain("Tier");
    expect(text).not.toContain('"True"');
  });
});

describe("volumeDiscounts.previewRemove", () => {
  it("normalizes with zero network and returns the exact envelope remove() would submit", () => {
    const { client, calls } = makeClient("ca", []);
    const preview = client.volumeDiscounts.previewRemove({
      sellerPartNumber: SKU,
      neweggItemNumber: ITEM,
    });
    expect(calls).toHaveLength(0);
    expect(preview.marketplace).toBe("ca");
    expect(preview.itemCount).toBe(1);
    expect(preview.chunkCount).toBe(1);
    expect(preview.items).toEqual([
      { inputIndex: 0, sellerPartNumber: SKU, neweggItemNumber: ITEM },
    ]);
    expect(preview.envelopes).toHaveLength(1);
  });

  it("marks the operation experimental and warns about the unverified wire path", () => {
    const { client } = makeClient("ca", []);
    const { warnings } = client.volumeDiscounts.previewRemove({ neweggItemNumber: ITEM });
    const text = warnings.join(" ");
    expect(text).toMatch(/EXPERIMENTAL/);
    expect(text).toMatch(/not been live-verified/i);
  });

  it("warns when only the Newegg item number is given (docs table marks the seller part number required)", () => {
    const { client } = makeClient("ca", []);
    const only = client.volumeDiscounts
      .previewRemove({ neweggItemNumber: ITEM })
      .warnings.join(" ");
    expect(only).toMatch(/SellerPartNumber/);
    const both = client.volumeDiscounts
      .previewRemove({ neweggItemNumber: ITEM, sellerPartNumber: SKU })
      .warnings.join(" ");
    expect(both).not.toMatch(/SellerPartNumber is listed as required/);
  });

  it("re-feeds its own normalized output (inputIndex is tolerated)", () => {
    const { client } = makeClient("ca", []);
    const first = client.volumeDiscounts.previewRemove([
      { neweggItemNumber: ITEM, sellerPartNumber: SKU },
      { sellerPartNumber: "FAKE-SKU-2" },
    ]);
    const second = client.volumeDiscounts.previewRemove(first.items);
    expect(second.items).toEqual(first.items);
    expect(second.envelopes).toEqual(first.envelopes);
  });

  const bad: Array<[string, unknown]> = [
    ["no identifier", {}],
    ["empty list", []],
    ["tiers (an update, not a removal)", { neweggItemNumber: ITEM, tiers: [] }],
    ["an unknown key", { neweggItemNumber: ITEM, volumeActivation: "True" }],
    ["an empty item number", { neweggItemNumber: "" }],
    ["a 41-character seller part number", { sellerPartNumber: "x".repeat(41) }],
  ];
  for (const [label, input] of bad) {
    it(`rejects ${label} before any network call`, () => {
      const { client, calls } = makeClient("ca", []);
      expect(() => client.volumeDiscounts.previewRemove(input as VolumeDiscountRemoval)).toThrow(
        NeweggValidationError,
      );
      expect(calls).toHaveLength(0);
    });
  }

  it("rejects the same item twice in one call (case-insensitive)", () => {
    const { client } = makeClient("ca", []);
    expect(() =>
      client.volumeDiscounts.previewRemove([
        { sellerPartNumber: "abc" },
        { sellerPartNumber: "ABC" },
      ]),
    ).toThrow(NeweggValidationError);
  });

  it("is unsupported on US and B2B (only Newegg.ca is covered)", () => {
    for (const marketplace of ["us", "b2b"] as const) {
      const { client } = makeClient(marketplace, []);
      expect(() => client.volumeDiscounts.previewRemove({ neweggItemNumber: ITEM })).toThrow(
        UnsupportedMarketplaceOperationError,
      );
    }
  });
});

describe("volumeDiscounts.remove (VOLUME_DISCOUNT_DATA feed, VolumeActivation False)", () => {
  it("submits the feed and maps the item to the request id", async () => {
    const { client, calls } = makeClient("ca", [submitRoute()]);
    const submission = await client.volumeDiscounts.remove({
      neweggItemNumber: ITEM,
      sellerPartNumber: SKU,
    });
    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect(call.method).toBe("POST");
    expect(call.url.pathname).toBe("/marketplace/can/datafeedmgmt/feeds/submitfeed");
    expect(call.url.searchParams.get("requesttype")).toBe("VOLUME_DISCOUNT_DATA");
    const body = call.bodyJson as RemovalEnvelope;
    expect(body.NeweggEnvelope.Message.VolumeDiscountList.ItemVolumeDiscountInfo).toEqual([
      { SellerPartNumber: SKU, NeweggItemNumber: ITEM, VolumeActivation: "False" },
    ]);
    expect(submission.feeds).toHaveLength(1);
    expect(submission.feeds[0]!.requestId).toBe("VD-RM-1");
    expect(submission.feeds[0]!.requestType).toBe("VOLUME_DISCOUNT_DATA");
    expect(submission.itemAssignments).toEqual([
      { inputIndex: 0, requestId: "VD-RM-1", chunkIndex: 0 },
    ]);
    expect(submission.warnings.join(" ")).toMatch(/EXPERIMENTAL/);
  });

  it("submits previewRemove().items unchanged", async () => {
    const { client, calls } = makeClient("ca", [submitRoute()]);
    const preview = client.volumeDiscounts.previewRemove([{ neweggItemNumber: ITEM }]);
    await client.volumeDiscounts.remove(preview.items);
    expect(calls[0]!.bodyJson).toEqual(preview.envelopes[0]);
  });

  it("sends several items in one feed", async () => {
    const { client, calls } = makeClient("ca", [submitRoute()]);
    const submission = await client.volumeDiscounts.remove([
      { neweggItemNumber: ITEM },
      { sellerPartNumber: "FAKE-SKU-2" },
    ]);
    expect(calls).toHaveLength(1);
    const body = calls[0]!.bodyJson as RemovalEnvelope;
    expect(body.NeweggEnvelope.Message.VolumeDiscountList.ItemVolumeDiscountInfo).toHaveLength(2);
    expect(submission.itemAssignments.map((a) => a.inputIndex)).toEqual([0, 1]);
  });

  it("never calls the direct (non-feed) volume-discount endpoint", async () => {
    const { client, calls } = makeClient("ca", [submitRoute()]);
    await client.volumeDiscounts.remove({ neweggItemNumber: ITEM });
    expect(calls.every((c) => !/contentmgmt\/item\/volumediscount/.test(c.url.pathname))).toBe(
      true,
    );
  });

  it("validates before sending", async () => {
    const { client, calls } = makeClient("ca", [submitRoute()]);
    await expect(client.volumeDiscounts.remove({})).rejects.toBeInstanceOf(NeweggValidationError);
    expect(calls).toHaveLength(0);
  });

  it("is unsupported (and sends nothing) on US and B2B", async () => {
    for (const marketplace of ["us", "b2b"] as const) {
      const { client, calls } = makeClient(marketplace, [submitRoute()]);
      await expect(
        client.volumeDiscounts.remove({ neweggItemNumber: ITEM }),
      ).rejects.toBeInstanceOf(UnsupportedMarketplaceOperationError);
      expect(calls).toHaveLength(0);
    }
  });

  it("dedups an identical resubmission via the operation ledger (ADR 0004)", async () => {
    const { client } = makeClient("ca", [submitRoute()]);
    await client.volumeDiscounts.remove({ neweggItemNumber: ITEM });
    await expect(client.volumeDiscounts.remove({ neweggItemNumber: ITEM })).rejects.toBeInstanceOf(
      IndeterminateFeedSubmissionError,
    );
  });

  it("throws NeweggFeedSubmissionError when Newegg reports IsSuccess:false", async () => {
    const { client } = makeClient("ca", [
      {
        method: "POST",
        pathPattern: paths.feedSubmit,
        reply: () => ({ status: 200, body: { IsSuccess: false } }),
      },
    ]);
    await expect(client.volumeDiscounts.remove({ neweggItemNumber: ITEM })).rejects.toBeInstanceOf(
      NeweggFeedSubmissionError,
    );
  });

  it("does not change the update path: update still never emits VolumeActivation False", async () => {
    const { client, calls } = makeClient("ca", [submitRoute()]);
    await client.volumeDiscounts.update({
      neweggItemNumber: ITEM,
      tiers: [{ quantity: 5, sellingPrice: 9 }],
    });
    expect(JSON.stringify(calls[0]!.bodyJson)).not.toContain('"False"');
  });
});
