import { describe, expect, it } from "vitest";
import type { MockRoute, RecordedCall } from "../src/testing/index.js";
import {
  IndeterminateFeedSubmissionError,
  InMemoryOperationStore,
  NeweggApiError,
  NeweggPriceChangeLimitError,
  NeweggReactivationBlockedError,
  NeweggValidationError,
  OfferUpdateAbortedError,
  UnsupportedMarketplaceOperationError,
  type ItemIdentifier,
  type OfferUpdate,
} from "../src/index.js";
import { createMockFetch } from "../src/testing/index.js";
import { parseUpstreamError } from "../src/errors/parse-upstream.js";
import { feedSubmitBody, makeClient, paths } from "./helpers.js";

// All SKUs, item numbers and ids below are synthetic. Nothing here touches a real account.
const spn = (value: string): ItemIdentifier => ({ type: "sellerPartNumber", value });

interface Offer {
  active: boolean;
  quantity: number;
  price: number;
}

interface BookOptions {
  /** SKUs whose inventory part is silently dropped while they are deactivated (contracts §6.2, live 2026-09-01). */
  dropInventoryWhileInactive?: string[];
  /** Replaces the write reply (after the book has been updated, unless `apply` is false). */
  writeReply?: (req: RecordedCall, body: Record<string, string>) => ReturnType<MockRoute["reply"]>;
  /** Whether the write is applied to the book before `writeReply` answers; default true. */
  apply?: boolean;
}

/**
 * A stateful Newegg.ca offer book. PUT inventoryandprice applies only the fields in the body
 * (omitted = no change); the item and price reads reflect it.
 */
function offerBook(
  initial: Record<string, Offer>,
  options: BookOptions = {},
): { routes: MockRoute[]; offers: Record<string, Offer> } {
  const offers: Record<string, Offer> = Object.fromEntries(
    Object.entries(initial).map(([sku, offer]) => [sku, { ...offer }]),
  );
  const routes: MockRoute[] = [
    {
      method: "PUT",
      pathPattern: paths.itemInventoryAndPrice,
      reply: (req) => {
        const body = req.bodyJson as Record<string, string>;
        const offer = offers[body.Value ?? ""];
        if (offer !== undefined && options.apply !== false) {
          const wasActive = offer.active;
          if (body.Active !== undefined) offer.active = body.Active === "1";
          if (body.SellingPrice !== undefined) offer.price = Number(body.SellingPrice);
          const dropped =
            !wasActive && options.dropInventoryWhileInactive?.includes(body.Value ?? "");
          if (body.Inventory !== undefined && !dropped && (wasActive || offer.active)) {
            offer.quantity = Number(body.Inventory);
          }
        }
        if (options.writeReply) return options.writeReply(req, body);
        return {
          status: 200,
          body: {
            UpdateInventoryAndPriceResult: {
              ItemNumber: `9SI-${body.Value}`,
              SellerPartNumber: body.Value,
              Result: "1",
              SellingPrice: body.SellingPrice,
            },
          },
        };
      },
    },
    {
      method: "POST",
      pathPattern: paths.itemInventory,
      reply: (req) => {
        const value = (req.bodyJson as { Value: string }).Value;
        const offer = offers[value];
        if (offer === undefined) {
          return { status: 400, body: [{ Code: "CT026", Message: "Item does not exist" }] };
        }
        return {
          status: 200,
          body: {
            Active: offer.active ? "1" : "0",
            ItemNumber: `9SI-${value}`,
            SellerPartNumber: value,
            AvailableQuantity: offer.quantity,
          },
        };
      },
    },
    {
      method: "POST",
      pathPattern: paths.itemPrice,
      reply: (req) => {
        const value = (req.bodyJson as { Value: string }).Value;
        const offer = offers[value];
        if (offer === undefined) {
          return { status: 400, body: [{ Code: "CT026", Message: "Item does not exist" }] };
        }
        return {
          status: 200,
          body: {
            Active: offer.active ? "1" : "0",
            ItemNumber: `9SI-${value}`,
            SellerPartNumber: value,
            SellingPrice: offer.price,
          },
        };
      },
    },
  ];
  return { routes, offers };
}

const writes = (calls: RecordedCall[]): RecordedCall[] =>
  calls.filter((call) => call.method === "PUT" && call.url.pathname.includes("inventoryandprice"));

const DEACTIVATED: Offer = { active: false, quantity: 0, price: 100 };

describe("listings.updateOffers - direct route (one inventoryandprice PUT per item)", () => {
  it.each(["ca", "b2b"] as const)(
    "%s: active + quantity + price travel in ONE request and verify by read-back",
    async (marketplace) => {
      const book = offerBook({ "SKU-A1": DEACTIVATED });
      const { client, calls } = makeClient(marketplace, book.routes);
      const result = await client.listings.updateOffers({
        identifier: spn("SKU-A1"),
        active: true,
        quantity: 3,
        sellingPrice: 105,
      });

      const sent = writes(calls);
      expect(sent).toHaveLength(1);
      expect(sent[0]?.url.pathname).toBe(
        `/marketplace/${marketplace === "ca" ? "can" : "b2b"}/contentmgmt/item/inventoryandprice`,
      );
      // The whole point: Active, Inventory and SellingPrice in the SAME body (the CT045 fix).
      expect(sent[0]?.bodyJson).toEqual({
        Type: "1",
        Value: "SKU-A1",
        Active: "1",
        Inventory: "3",
        SellingPrice: "105.00",
      });
      expect(result).toMatchObject({
        marketplace,
        strategy: "direct",
        submittedItemCount: 1,
        appliedItemCount: 1,
        failedItemCount: 0,
        unresolvedItemCount: 0,
      });
      expect(result.items[0]).toMatchObject({
        inputIndex: 0,
        route: "direct",
        status: "verified",
        requested: { active: true, quantity: 3, sellingPrice: 105 },
        observed: { active: true, quantity: 3, sellingPrice: 105 },
      });
      expect(book.offers["SKU-A1"]).toEqual({ active: true, quantity: 3, price: 105 });
    },
  );

  it.each([
    ["active only", { active: true }, { Active: "1" }],
    ["deactivate only", { active: false }, { Active: "0" }],
    ["quantity only", { quantity: 0 }, { Inventory: "0" }],
    ["price only", { sellingPrice: 19.9 }, { SellingPrice: "19.90" }],
    ["active + price", { active: true, sellingPrice: 99 }, { Active: "1", SellingPrice: "99.00" }],
    [
      "quantity + price",
      { quantity: 7, sellingPrice: 99 },
      { Inventory: "7", SellingPrice: "99.00" },
    ],
    ["active + quantity", { active: true, quantity: 2 }, { Active: "1", Inventory: "2" }],
  ] as Array<[string, Partial<OfferUpdate>, Record<string, string>]>)(
    "partial field set (%s) sends only the fields that were set",
    async (_label, fields, expectedWire) => {
      const book = offerBook({ "SKU-A1": { active: true, quantity: 5, price: 100 } });
      const { client, calls } = makeClient("ca", book.routes);
      await client.listings.updateOffers(
        { identifier: spn("SKU-A1"), ...fields },
        { verify: false },
      );
      const sent = writes(calls);
      expect(sent).toHaveLength(1);
      expect(sent[0]?.bodyJson).toEqual({ Type: "1", Value: "SKU-A1", ...expectedWire });
    },
  );

  it("sends the UPC condition code like the price write does", async () => {
    const book = offerBook({ "SKU-A1": DEACTIVATED });
    const { client, calls } = makeClient("ca", book.routes);
    await client.listings.updateOffers(
      {
        identifier: { type: "upc", value: "012345678905", condition: "refurbished" },
        sellingPrice: 50,
      },
      { verify: false },
    );
    const body = writes(calls)[0]?.bodyJson as Record<string, string>;
    expect(body.Type).toBe("2");
    expect(body.Value).toBe("012345678905");
    expect(body.Condition).toBeDefined();
  });

  it("does not send any write for a preview and reports the CT045 trap offline", () => {
    const { client, calls } = makeClient("ca", []);
    const preview = client.listings.previewUpdateOffers([
      { identifier: spn("SKU-A1"), active: true },
      { identifier: spn("SKU-A2"), active: true, quantity: 0 },
      { identifier: spn("SKU-A3"), active: true, quantity: 2, sellingPrice: 10 },
    ]);
    expect(calls).toHaveLength(0);
    expect(preview.strategy).toBe("direct");
    expect(preview.plannedFeedCount).toBe(0);
    expect(preview.envelopes).toEqual([]);
    const text = preview.warnings.join("\n");
    expect(text).toContain("SKU-A1");
    expect(text).toContain("CT045");
    expect(text).toContain("SKU-A2");
    expect(text).not.toMatch(/SKU-A3.*CT045/);
    expect(text).toContain("NeweggPriceChangeLimitError");
  });

  it("merges updates for the same identifier field by field, a later value wins per field", async () => {
    const book = offerBook({ "SKU-A1": { active: true, quantity: 5, price: 100 } });
    const { client, calls } = makeClient("ca", book.routes);
    const result = await client.listings.updateOffers(
      [
        { identifier: spn("SKU-A1"), quantity: 1, sellingPrice: 90 },
        { identifier: spn("SKU-A1"), active: true, quantity: 4 },
        { identifier: spn("SKU-A1"), sellingPrice: 95 },
      ],
      { verify: false },
    );
    // ONE request carrying every field any of the three set: quantity 4 (2nd beats 1st),
    // price 95 (3rd beats 1st), active from the 2nd. Nothing is silently dropped.
    expect(writes(calls)).toHaveLength(1);
    expect(writes(calls)[0]?.bodyJson).toEqual({
      Type: "1",
      Value: "SKU-A1",
      Active: "1",
      Inventory: "4",
      SellingPrice: "95.00",
    });
    expect(result.deduplicatedItemCount).toBe(2);
    expect(result.submittedItemCount).toBe(1);
    expect(result.items[0]).toMatchObject({
      inputIndex: 2,
      requested: { active: true, quantity: 4, sellingPrice: 95 },
    });
    expect(result.warnings.join(" ")).toContain("merged");
  });

  it("sends several items with different field sets, each with exactly its own wire body", async () => {
    const book = offerBook({
      "SKU-A1": DEACTIVATED,
      "SKU-A2": { active: true, quantity: 5, price: 50 },
      "SKU-A3": { active: true, quantity: 2, price: 10 },
      "SKU-A4": { active: true, quantity: 2, price: 10 },
    });
    const { client, calls } = makeClient("ca", book.routes);
    const result = await client.listings.updateOffers(
      [
        { identifier: spn("SKU-A1"), active: true, quantity: 3, sellingPrice: 105 },
        { identifier: spn("SKU-A2"), quantity: 0 },
        { identifier: spn("SKU-A3"), sellingPrice: 11.5 },
        { identifier: spn("SKU-A4"), active: false },
      ],
      { verify: false },
    );
    const byValue = new Map(
      writes(calls).map((call) => [(call.bodyJson as { Value: string }).Value, call.bodyJson]),
    );
    expect(writes(calls)).toHaveLength(4);
    expect(byValue.get("SKU-A1")).toEqual({
      Type: "1",
      Value: "SKU-A1",
      Active: "1",
      Inventory: "3",
      SellingPrice: "105.00",
    });
    expect(byValue.get("SKU-A2")).toEqual({ Type: "1", Value: "SKU-A2", Inventory: "0" });
    expect(byValue.get("SKU-A3")).toEqual({ Type: "1", Value: "SKU-A3", SellingPrice: "11.50" });
    expect(byValue.get("SKU-A4")).toEqual({ Type: "1", Value: "SKU-A4", Active: "0" });
    expect(result.appliedItemCount).toBe(4);
  });

  it("runs the writes one at a time when the call mixes identifier kinds (the same offer could be named twice)", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const route: MockRoute = {
      method: "PUT",
      pathPattern: paths.itemInventoryAndPrice,
      reply: async () => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 5));
        inFlight--;
        return { status: 200, body: { UpdateInventoryAndPriceResult: { Result: "1" } } };
      },
    };
    const { client, calls } = makeClient("ca", [route]);
    const result = await client.listings.updateOffers(
      [
        { identifier: spn("SKU-A1"), quantity: 1 },
        { identifier: { type: "neweggItemNumber", value: "9SI-A1" }, sellingPrice: 5 },
        { identifier: spn("SKU-A2"), quantity: 2 },
        { identifier: { type: "neweggItemNumber", value: "9SI-A2" }, sellingPrice: 6 },
      ],
      { verify: false, concurrency: 4 },
    );
    expect(writes(calls)).toHaveLength(4);
    expect(maxInFlight).toBe(1);
    expect(result.appliedItemCount).toBe(4);

    // Same kind of call with ONE identifier kind: the requested concurrency applies.
    inFlight = 0;
    maxInFlight = 0;
    await client.listings.updateOffers(
      [
        { identifier: spn("SKU-A1"), quantity: 1 },
        { identifier: spn("SKU-A2"), quantity: 2 },
        { identifier: spn("SKU-A3"), quantity: 3 },
      ],
      { verify: false, concurrency: 3 },
    );
    expect(maxInFlight).toBeGreaterThan(1);
  });

  it("validates before any network call", async () => {
    const { client, calls } = makeClient("ca", [], { maxQuantity: 10 });
    const bad: OfferUpdate[] = [
      { identifier: spn("SKU-A1") },
      { identifier: spn("SKU-A2"), sellingPrice: 10.005 },
      { identifier: spn("SKU-A3"), sellingPrice: 0 },
      { identifier: spn("SKU-A4"), quantity: -1 },
      { identifier: spn("SKU-A5"), quantity: 11 },
      { identifier: spn("SKU-A6"), quantity: 1.5 },
    ];
    const error = await client.listings.updateOffers(bad).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(NeweggValidationError);
    const issues = (error as NeweggValidationError).issues;
    expect(issues.map((issue) => issue.inputIndex)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(issues[0]?.message).toContain("at least one of active, quantity or sellingPrice");
    expect(calls).toHaveLength(0);
    await expect(client.listings.updateOffers([])).rejects.toBeInstanceOf(NeweggValidationError);
  });

  it("caps the direct route at 100 items per call", async () => {
    const { client, calls } = makeClient("ca", []);
    const many = Array.from({ length: 101 }, (_, i) => ({
      identifier: spn(`SKU-${i}`),
      quantity: 1,
    }));
    await expect(client.listings.updateOffers(many)).rejects.toBeInstanceOf(NeweggValidationError);
    expect(calls).toHaveLength(0);
  });

  it("the US marketplace is refused before any request", async () => {
    const { client, calls } = makeClient("us", []);
    const update = { identifier: spn("SKU-A1"), quantity: 1 };
    expect(() => client.listings.previewUpdateOffers(update)).toThrow(
      UnsupportedMarketplaceOperationError,
    );
    await expect(client.listings.updateOffers(update)).rejects.toBeInstanceOf(
      UnsupportedMarketplaceOperationError,
    );
    expect(calls).toHaveLength(0);
  });
});

describe("listings.updateOffers - typed Newegg rejections", () => {
  const ct045Message =
    "Item is automatically deactivated due to 3 days out of stock and cannot be reactivated with 0 inventory.";

  it.each([
    ["JSON array", [{ Code: "CT045", Message: ct045Message }]],
    ["JSON object", { Code: "CT045", Message: ct045Message }],
    ["XML", `<Errors><Error><Code>CT045</Code><Message>${ct045Message}</Message></Error></Errors>`],
  ] as Array<[string, unknown]>)(
    "CT045 (%s body) maps to NeweggReactivationBlockedError and is not retried",
    async (_shape, body) => {
      const book = offerBook(
        { "SKU-A1": DEACTIVATED },
        { apply: false, writeReply: () => ({ status: 400, body }) },
      );
      const { client, calls } = makeClient("ca", book.routes);
      const result = await client.listings.updateOffers({
        identifier: spn("SKU-A1"),
        active: true,
        quantity: 0,
      });
      expect(writes(calls)).toHaveLength(1);
      expect(result).toMatchObject({ failedItemCount: 1, appliedItemCount: 0 });
      const item = result.items[0];
      expect(item).toMatchObject({ status: "failed", errorCode: "CT045" });
      expect(item?.error).toBeInstanceOf(NeweggReactivationBlockedError);
      expect(item?.error).toBeInstanceOf(NeweggApiError);
      expect((item?.error as NeweggReactivationBlockedError).retryable).toBe(false);
      expect(item?.observed).toEqual({ active: false, quantity: 0 });
    },
  );

  it.each(["CT104", "CT114", "PDR-0016"])(
    "%s (price change too large) maps to NeweggPriceChangeLimitError and reports what was applied",
    async (code) => {
      // Live-observed: a blocked price still applies the other fields of the same request.
      const book = offerBook(
        { "SKU-A1": { active: true, quantity: 1, price: 100 } },
        {
          writeReply: () => {
            // The price part is refused and not stored; the inventory part stays applied.
            const offer = book.offers["SKU-A1"];
            if (offer) offer.price = 100;
            return { status: 400, body: [{ Code: code, Message: "Price change too large." }] };
          },
        },
      );
      const { client } = makeClient("ca", book.routes);
      const result = await client.listings.updateOffers({
        identifier: spn("SKU-A1"),
        quantity: 4,
        sellingPrice: 250,
      });
      const item = result.items[0];
      expect(item?.status).toBe("failed");
      expect(item?.errorCode).toBe(code);
      expect(item?.error).toBeInstanceOf(NeweggPriceChangeLimitError);
      expect(item?.error).toBeInstanceOf(NeweggApiError);
      // Quantity was applied, price was not: the read-back says so instead of hiding it.
      expect(item?.observed).toMatchObject({ quantity: 4, sellingPrice: 100 });
    },
  );

  it("a rejection code inside a 2xx body is surfaced as a typed failure, not success", async () => {
    const book = offerBook(
      { "SKU-A1": { active: true, quantity: 1, price: 100 } },
      {
        writeReply: () => ({
          status: 200,
          body: {
            UpdateInventoryAndPriceResult: {
              Result: "1",
              Errors: [{ Code: "CT114", Message: "price change exceeds 20%" }],
            },
          },
        }),
      },
    );
    const { client } = makeClient("ca", book.routes);
    const result = await client.listings.updateOffers({
      identifier: spn("SKU-A1"),
      sellingPrice: 130,
    });
    expect(result.items[0]?.status).toBe("failed");
    expect(result.items[0]?.error).toBeInstanceOf(NeweggPriceChangeLimitError);
    expect(result.failedItemCount).toBe(1);
  });

  it("Result=0 is a failure even on HTTP 200", async () => {
    const book = offerBook(
      { "SKU-A1": DEACTIVATED },
      {
        writeReply: () => ({
          status: 200,
          body: { UpdateInventoryAndPriceResult: { Result: "0" } },
        }),
      },
    );
    const { client } = makeClient("ca", book.routes);
    const result = await client.listings.updateOffers({ identifier: spn("SKU-A1"), quantity: 1 });
    expect(result.items[0]?.status).toBe("failed");
    expect(result.items[0]?.error).toBeUndefined();
  });

  it("other API errors stay plain NeweggApiError (no false typing)", async () => {
    const book = offerBook(
      { "SKU-A1": DEACTIVATED },
      {
        apply: false,
        writeReply: () => ({ status: 400, body: [{ Code: "CT007", Message: "bad price" }] }),
      },
    );
    const { client } = makeClient("ca", book.routes);
    const item = (
      await client.listings.updateOffers({ identifier: spn("SKU-A1"), sellingPrice: 5 })
    ).items[0];
    expect(item?.error).toBeInstanceOf(NeweggApiError);
    expect(item?.error).not.toBeInstanceOf(NeweggPriceChangeLimitError);
    expect(item?.error).not.toBeInstanceOf(NeweggReactivationBlockedError);
  });
});

describe("listings.updateOffers - read-back and ambiguous outcomes", () => {
  it("flags a silently dropped Inventory on an inactive item as unverified, with guidance", async () => {
    const book = offerBook({ "SKU-A1": DEACTIVATED }, { dropInventoryWhileInactive: ["SKU-A1"] });
    const { client } = makeClient("ca", book.routes);
    const result = await client.listings.updateOffers({
      identifier: spn("SKU-A1"),
      active: true,
      quantity: 3,
      sellingPrice: 105,
    });
    expect(result).toMatchObject({ unresolvedItemCount: 1, appliedItemCount: 0 });
    const item = result.items[0];
    expect(item?.status).toBe("unverified");
    expect(item?.mismatches).toEqual(["quantity"]);
    expect(item?.message).toContain("inventory.updateItem");
    expect(result.warnings.join(" ")).toContain("re-read");
  });

  it("an update to a deactivated item that Newegg ignores reads back as unverified", async () => {
    const book = offerBook({ "SKU-A1": DEACTIVATED }, { dropInventoryWhileInactive: ["SKU-A1"] });
    const { client } = makeClient("ca", book.routes);
    const result = await client.listings.updateOffers({ identifier: spn("SKU-A1"), quantity: 5 });
    expect(result.items[0]).toMatchObject({ status: "unverified", mismatches: ["quantity"] });
  });

  it("verify:false skips every read", async () => {
    const book = offerBook({ "SKU-A1": DEACTIVATED });
    const { client, calls } = makeClient("ca", book.routes);
    const result = await client.listings.updateOffers(
      { identifier: spn("SKU-A1"), active: true, quantity: 1 },
      { verify: false },
    );
    expect(result.items[0]?.status).toBe("accepted");
    expect(calls).toHaveLength(1);
  });

  it("an ambiguous failure that actually landed resolves to verified through the read-back", async () => {
    const book = offerBook(
      { "SKU-A1": DEACTIVATED },
      { writeReply: () => ({ status: 503, body: { message: "unavailable" } }) },
    );
    const { client, calls } = makeClient("ca", book.routes);
    const result = await client.listings.updateOffers({
      identifier: spn("SKU-A1"),
      active: true,
      quantity: 2,
    });
    // Retried by the direct-operation policy (absolute assignment), then settled by reading back.
    expect(writes(calls).length).toBeGreaterThan(1);
    expect(result.items[0]?.status).toBe("verified");
    expect(result.items[0]?.message).toContain("ambiguously");
  });

  it("an ambiguous failure that did not land is unknown, never failed", async () => {
    const book = offerBook(
      { "SKU-A1": DEACTIVATED },
      { apply: false, writeReply: () => ({ status: 503, body: { message: "unavailable" } }) },
    );
    const { client } = makeClient("ca", book.routes);
    const result = await client.listings.updateOffers({
      identifier: spn("SKU-A1"),
      active: true,
      quantity: 2,
    });
    expect(result.items[0]?.status).toBe("unknown");
    expect(result.unresolvedItemCount).toBe(1);
    expect(result.failedItemCount).toBe(0);
  });
});

interface FeedEnvelope {
  NeweggEnvelope: {
    Header: { DocumentVersion: string };
    MessageType: string;
    Overwrite?: string;
    Message: { Inventory: { Item: Array<Record<string, unknown>> } };
  };
}

describe("listings.updateOffers - feed route (INVENTORY_AND_PRICE_DATA)", () => {
  const submit = (id = "REQ0"): MockRoute => ({
    method: "POST",
    pathPattern: paths.feedSubmit,
    reply: () => ({ status: 200, body: feedSubmitBody(id) }),
  });

  it("builds ONE envelope carrying active, quantity and price, with Overwrite hard-coded No", async () => {
    const { client, calls } = makeClient("ca", [submit("REQ-OFFER")]);
    const result = await client.listings.updateOffers(
      [
        { identifier: spn("SKU-A1"), active: true, quantity: 3, sellingPrice: 105.5 },
        { identifier: spn("SKU-A2"), quantity: 0 },
        { identifier: spn("SKU-A3"), active: false },
      ],
      { strategy: "feed" },
    );
    expect(calls).toHaveLength(1);
    const call = calls[0];
    expect(call?.url.pathname).toBe("/marketplace/can/datafeedmgmt/feeds/submitfeed");
    expect(call?.url.searchParams.get("requesttype")).toBe("INVENTORY_AND_PRICE_DATA");
    const envelope = call?.bodyJson as FeedEnvelope;
    expect(envelope.NeweggEnvelope.Overwrite).toBe("No");
    expect(envelope.NeweggEnvelope.Header.DocumentVersion).toBe("1.0");
    expect(envelope.NeweggEnvelope.Message.Inventory.Item).toEqual([
      {
        SellerPartNumber: "SKU-A1",
        Inventory: "3",
        SellingPrice: "105.50",
        ActivationMark: "True",
      },
      { SellerPartNumber: "SKU-A2", Inventory: "0" },
      { SellerPartNumber: "SKU-A3", ActivationMark: "False" },
    ]);
    expect(result).toMatchObject({
      strategy: "feed",
      submittedItemCount: 3,
      // A record accepted into a feed is pending, not applied: feeds.getResult has the verdict.
      appliedItemCount: 0,
      feedPendingItemCount: 3,
      failedItemCount: 0,
      feedJobs: [{ requestId: "REQ-OFFER", itemCount: 3 }],
    });
    expect(result.items.map((item) => [item.route, item.status, item.requestId])).toEqual([
      ["feed", "submitted", "REQ-OFFER"],
      ["feed", "submitted", "REQ-OFFER"],
      ["feed", "submitted", "REQ-OFFER"],
    ]);
    expect(result.warnings.join(" ")).toContain("documented shape only");
  });

  it("never emits Overwrite Yes: the preview envelopes all say No", () => {
    const { client } = makeClient("b2b", []);
    const preview = client.listings.previewUpdateOffers(
      [{ identifier: spn("SKU-A1"), quantity: 1, active: true, sellingPrice: 9.99 }],
      { strategy: "feed" },
    );
    expect(preview.strategy).toBe("feed");
    expect(preview.plannedFeedCount).toBe(1);
    expect(preview.envelopes).toHaveLength(1);
    for (const envelope of preview.envelopes as FeedEnvelope[]) {
      expect(envelope.NeweggEnvelope.Overwrite).toBe("No");
    }
    expect(JSON.stringify(preview.envelopes)).not.toContain('"Yes"');
  });

  it("requires sellerPartNumber identifiers for an explicit feed", async () => {
    const { client, calls } = makeClient("ca", [submit()]);
    await expect(
      client.listings.updateOffers(
        { identifier: { type: "neweggItemNumber", value: "9SI0000000" }, quantity: 1 },
        { strategy: "feed" },
      ),
    ).rejects.toBeInstanceOf(NeweggValidationError);
    expect(calls).toHaveLength(0);
  });

  it("auto: direct up to the threshold, feed above it; default strategy is direct", async () => {
    const mk = (n: number): OfferUpdate[] =>
      Array.from({ length: n }, (_, i) => ({ identifier: spn(`SKU-${i}`), quantity: 1 }));
    const small = makeClient("ca", [], { strategy: { autoFeedThreshold: 2 } });
    expect(small.client.listings.previewUpdateOffers(mk(2), { strategy: "auto" }).strategy).toBe(
      "direct",
    );
    expect(small.client.listings.previewUpdateOffers(mk(3), { strategy: "auto" }).strategy).toBe(
      "feed",
    );
    // Unlike inventory, the unspecified strategy never silently picks the unproven feed route.
    expect(small.client.listings.previewUpdateOffers(mk(50)).strategy).toBe("direct");
  });

  it("an ambiguous feed failure throws IndeterminateFeedSubmissionError and the ledger blocks a resend", async () => {
    let attempts = 0;
    const badFetch: typeof globalThis.fetch = () => {
      attempts++;
      return Promise.reject(new DOMException("aborted after dispatch", "AbortError"));
    };
    const operationStore = new InMemoryOperationStore();
    const { client } = makeClient("ca", [], { fetch: badFetch, operationStore });
    const updates = [{ identifier: spn("SKU-A1"), active: true, quantity: 2, sellingPrice: 10 }];

    const first = await client.listings
      .updateOffers(updates, { strategy: "feed" })
      .catch((err: unknown) => err);
    expect(first).toBeInstanceOf(IndeterminateFeedSubmissionError);
    expect((first as IndeterminateFeedSubmissionError).payloadHash).toMatch(/^[0-9a-f]{64}$/);
    expect((first as IndeterminateFeedSubmissionError).marketplace).toBe("ca");

    const second = await client.listings
      .updateOffers(updates, { strategy: "feed" })
      .catch((err: unknown) => err);
    expect(second).toBeInstanceOf(IndeterminateFeedSubmissionError);
    // The identical payload is short-circuited by the dedup ledger: nothing was sent again.
    expect(attempts).toBe(1);
  });

  it("auto never splits a call that mixes identifier kinds between a feed and direct PUTs", async () => {
    const book = offerBook({ "SKU-D1": { active: true, quantity: 1, price: 10 } });
    const { client, calls } = makeClient("ca", [submit("REQ-MIX"), ...book.routes], {
      strategy: { autoFeedThreshold: 1 },
    });
    const result = await client.listings.updateOffers(
      [
        { identifier: spn("SKU-F1"), quantity: 1 },
        { identifier: spn("SKU-F2"), quantity: 2 },
        { identifier: { type: "neweggItemNumber", value: "9SI-D1" }, quantity: 3 },
      ],
      { strategy: "auto", verify: false },
    );
    expect(result.strategy).toBe("direct");
    expect(calls.filter((c) => c.url.pathname.includes("submitfeed"))).toHaveLength(0);
    expect(writes(calls)).toHaveLength(3);
    expect(result.items.map((item) => item.route)).toEqual(["direct", "direct", "direct"]);
    expect(result.warnings.join(" ")).toContain("mix identifier kinds");
  });
});

describe("listings.updateOffers - rejection detection hardening", () => {
  it("a non-JSON 2xx body (plain text) carrying a rejection is a typed failure, even with verify:false", async () => {
    const book = offerBook(
      { "SKU-A1": { active: true, quantity: 1, price: 100 } },
      {
        writeReply: () => ({
          status: 200,
          body: "Error CT045: item cannot be reactivated with 0 inventory",
        }),
      },
    );
    const { client } = makeClient("ca", book.routes);
    const result = await client.listings.updateOffers(
      { identifier: spn("SKU-A1"), active: true, quantity: 0 },
      { verify: false },
    );
    expect(result.items[0]?.status).toBe("failed");
    expect(result.items[0]?.error).toBeInstanceOf(NeweggReactivationBlockedError);
    expect(result).toMatchObject({ failedItemCount: 1, appliedItemCount: 0 });
  });

  it("a non-JSON 2xx body (XML) carrying a rejection is a typed failure, even with verify:false", async () => {
    const book = offerBook(
      { "SKU-A1": { active: true, quantity: 1, price: 100 } },
      {
        writeReply: () => ({
          status: 200,
          body: "<Errors><Error><Code>CT104</Code><Message>too large</Message></Error></Errors>",
        }),
      },
    );
    const { client } = makeClient("ca", book.routes);
    const result = await client.listings.updateOffers(
      { identifier: spn("SKU-A1"), sellingPrice: 500 },
      { verify: false },
    );
    expect(result.items[0]?.status).toBe("failed");
    expect(result.items[0]?.error).toBeInstanceOf(NeweggPriceChangeLimitError);
    expect(result.appliedItemCount).toBe(0);
  });

  it("a JSON 2xx rejection with verify:false is failed, not accepted", async () => {
    const book = offerBook(
      { "SKU-A1": { active: true, quantity: 1, price: 100 } },
      {
        writeReply: () => ({
          status: 200,
          body: { UpdateInventoryAndPriceResult: { Result: "1", Code: "PDR-0016" } },
        }),
      },
    );
    const { client } = makeClient("ca", book.routes);
    const result = await client.listings.updateOffers(
      { identifier: spn("SKU-A1"), sellingPrice: 500 },
      { verify: false },
    );
    expect(result.items[0]?.status).toBe("failed");
    expect(result.items[0]?.errorCode).toBe("PDR-0016");
  });

  it.each([
    [
      "JSON",
      (sku: string): unknown => ({
        UpdateInventoryAndPriceResult: {
          Result: "1",
          SellerPartNumber: sku,
          ItemNumber: `9SI-${sku}`,
        },
      }),
    ],
    ["plain text", (sku: string): unknown => `Updated ${sku} (9SI-${sku}) successfully`],
  ] as Array<[string, (sku: string) => unknown]>)(
    "an echoed SKU that looks like a code (%s body) is not a rejection",
    async (_shape, makeBody) => {
      const sku = "X-CT104-Y";
      const book = offerBook(
        { [sku]: { active: true, quantity: 1, price: 100 } },
        { writeReply: () => ({ status: 200, body: makeBody(sku) as never }) },
      );
      const { client } = makeClient("ca", book.routes);
      const result = await client.listings.updateOffers({
        identifier: spn(sku),
        quantity: 2,
      });
      expect(result.items[0]).toMatchObject({ status: "verified" });
      expect(result.items[0]?.error).toBeUndefined();
      expect(result.failedItemCount).toBe(0);
    },
  );

  it("a typed code later in a multi-entry error array still yields the typed error", async () => {
    const body = [
      { Code: "CT007", Message: "some other problem" },
      { Code: "CT104", Message: "Price change too large." },
    ];
    const book = offerBook(
      { "SKU-A1": { active: true, quantity: 1, price: 100 } },
      { apply: false, writeReply: () => ({ status: 400, body }) },
    );
    const { client } = makeClient("ca", book.routes);
    const result = await client.listings.updateOffers({
      identifier: spn("SKU-A1"),
      sellingPrice: 500,
    });
    expect(result.items[0]?.error).toBeInstanceOf(NeweggPriceChangeLimitError);
    expect(result.items[0]?.errorCode).toBe("CT104");
  });

  it("parseUpstreamError scans every entry (first non-typed, last CT045 / PDR-0016)", () => {
    const err = parseUpstreamError(
      400,
      JSON.stringify([
        { Code: "CT007", Message: "x" },
        { Code: "CT008", Message: "y" },
        { Code: "ct045", Message: "z" },
      ]),
      new Headers(),
    );
    expect(err).toBeInstanceOf(NeweggReactivationBlockedError);
    expect(err.neweggErrorCode).toBe("CT045");
    const plain = parseUpstreamError(
      400,
      JSON.stringify([
        { Code: "CT007", Message: "x" },
        { Code: "CT008", Message: "y" },
      ]),
      new Headers(),
    );
    expect(plain).toBeInstanceOf(NeweggApiError);
    expect(plain).not.toBeInstanceOf(NeweggReactivationBlockedError);
    expect(plain).not.toBeInstanceOf(NeweggPriceChangeLimitError);
  });
});

describe("listings.updateOffers - rejection text outside a Code field", () => {
  it.each([
    [
      "JSON Warnings string",
      {
        UpdateInventoryAndPriceResult: { Result: "1", Warnings: "CT114 price change exceeds 20%" },
      },
      NeweggPriceChangeLimitError,
    ],
    [
      "JSON array of message strings",
      { Result: "1", Messages: ["ok", "Error CT045: cannot be reactivated"] },
      NeweggReactivationBlockedError,
    ],
    [
      "XML <Message> without <Code>",
      "<Result><Status>1</Status><Message>CT104 price change too large</Message></Result>",
      NeweggPriceChangeLimitError,
    ],
  ] as Array<[string, unknown, new (...args: never[]) => Error]>)(
    "%s is a typed failure, also with verify:false",
    async (_label, body, errorClass) => {
      const book = offerBook(
        { "SKU-A1": { active: true, quantity: 1, price: 100 } },
        { writeReply: () => ({ status: 200, body: body as never }) },
      );
      const { client } = makeClient("ca", book.routes);
      const result = await client.listings.updateOffers(
        { identifier: spn("SKU-A1"), sellingPrice: 150, quantity: 2 },
        { verify: false },
      );
      expect(result.items[0]?.status).toBe("failed");
      expect(result.items[0]?.error).toBeInstanceOf(errorClass);
      expect(result.appliedItemCount).toBe(0);
    },
  );

  it("an echoed SKU in identifier fields (JSON and XML) is still not a rejection", async () => {
    const sku = "X-CT104-Y";
    for (const body of [
      { UpdateInventoryAndPriceResult: { Result: "1", SellerPartNumber: sku, Message: "Done" } },
      `<Result><SellerPartNumber>${sku}</SellerPartNumber><Message>Done</Message></Result>`,
      { Result: "1", Warnings: `Updated ${sku}` },
    ]) {
      const book = offerBook(
        { [sku]: { active: true, quantity: 1, price: 100 } },
        { writeReply: () => ({ status: 200, body: body as never }) },
      );
      const { client } = makeClient("ca", book.routes);
      const result = await client.listings.updateOffers(
        { identifier: spn(sku), quantity: 2 },
        { verify: false },
      );
      expect(result.items[0]?.status).toBe("accepted");
    }
  });
});

describe("listings.updateOffers - caller abort during a feed submission", () => {
  it("the chunk in flight is unknown, only chunks never started are not_sent", async () => {
    const operationStore = new InMemoryOperationStore();
    const controller = new AbortController();
    let posts = 0;
    const fetchWithAbort: typeof globalThis.fetch = () => {
      posts++;
      // The caller gives up while the first feed POST is on the wire.
      controller.abort();
      return Promise.reject(new DOMException("This operation was aborted", "AbortError"));
    };
    const { client } = makeClient("ca", [], { fetch: fetchWithAbort, operationStore });
    // 10,001 records: chunk 0 holds 10,000 (in flight), chunk 1 holds the last one (never started).
    const updates = Array.from({ length: 10_001 }, (_, i) => ({
      identifier: spn(`SKU-${i}`),
      quantity: 1,
    }));
    const error = await client.listings
      .updateOffers(updates, { strategy: "feed", signal: controller.signal })
      .catch((err: unknown) => err);
    expect(error).toBeInstanceOf(OfferUpdateAbortedError);
    const partial = (error as OfferUpdateAbortedError).partialResult;
    expect(posts).toBe(1);
    const statuses = partial.items.map((item) => item.status);
    expect(statuses.slice(0, 10_000).every((status) => status === "unknown")).toBe(true);
    expect(statuses[10_000]).toBe("not_sent");
    expect(partial).toMatchObject({
      appliedItemCount: 0,
      feedPendingItemCount: 0,
      unresolvedItemCount: 10_000,
      notSentItemCount: 1,
    });
    expect(partial.items[0]?.route).toBe("feed");
    expect(partial.items[0]?.message).toContain("feeds.getStatus");
  });
});

describe("listings.updateOffers - caller abort mid-batch", () => {
  it("throws OfferUpdateAbortedError carrying the outcomes of writes that already landed", async () => {
    const book = offerBook({
      "SKU-A1": { active: true, quantity: 1, price: 10 },
      "SKU-A2": { active: true, quantity: 1, price: 10 },
      "SKU-A3": { active: true, quantity: 1, price: 10 },
    });
    const mock = createMockFetch(book.routes);
    const controller = new AbortController();
    let writeCount = 0;
    const fetchWithAbort: typeof globalThis.fetch = async (input, init) => {
      const isWrite = (init?.method ?? "GET").toUpperCase() === "PUT";
      if (isWrite && ++writeCount === 2) {
        // The caller gives up while the second write is in flight.
        controller.abort();
        throw new DOMException("This operation was aborted", "AbortError");
      }
      return mock.fetch(input, init);
    };
    const { client } = makeClient("ca", [], { fetch: fetchWithAbort });
    const error = await client.listings
      .updateOffers(
        [
          { identifier: spn("SKU-A1"), quantity: 5 },
          { identifier: spn("SKU-A2"), quantity: 6 },
          { identifier: spn("SKU-A3"), quantity: 7 },
        ],
        { concurrency: 1, signal: controller.signal },
      )
      .catch((err: unknown) => err);

    expect(error).toBeInstanceOf(OfferUpdateAbortedError);
    const aborted = error as OfferUpdateAbortedError;
    expect((aborted.cause as DOMException).name).toBe("AbortError");
    expect(aborted.retryable).toBe(false);
    const partial = aborted.partialResult;
    // The first write landed and was verified: its outcome is NOT lost.
    expect(partial.items.map((item) => [item.identifier.value, item.status])).toEqual([
      ["SKU-A1", "verified"],
      ["SKU-A2", "unknown"],
      ["SKU-A3", "not_sent"],
    ]);
    expect(partial).toMatchObject({
      appliedItemCount: 1,
      unresolvedItemCount: 1,
      notSentItemCount: 1,
      failedItemCount: 0,
      submittedItemCount: 3,
    });
    expect(book.offers["SKU-A1"]?.quantity).toBe(5);
    expect(book.offers["SKU-A3"]?.quantity).toBe(1);
    expect(aborted.toJSON()).toMatchObject({ itemCount: 3, notSentItemCount: 1 });
  });

  it("an already-aborted signal sends nothing and reports every item as not_sent", async () => {
    const book = offerBook({ "SKU-A1": { active: true, quantity: 1, price: 10 } });
    const { client, calls } = makeClient("ca", book.routes);
    const controller = new AbortController();
    controller.abort();
    const error = await client.listings
      .updateOffers({ identifier: spn("SKU-A1"), quantity: 2 }, { signal: controller.signal })
      .catch((err: unknown) => err);
    expect(error).toBeInstanceOf(OfferUpdateAbortedError);
    expect((error as OfferUpdateAbortedError).partialResult.items[0]?.status).toBe("not_sent");
    expect(writes(calls)).toHaveLength(0);
  });
});
