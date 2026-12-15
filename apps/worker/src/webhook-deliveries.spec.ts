import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
	db,
	organization,
	platformWebhookDelivery,
	project,
	webhookEndpoint,
	eq,
	tables,
} from "@llmgateway/db";

import {
	processWebhookDeliveries,
	acquireLease,
	LeaseLostError,
} from "./worker.js";

import type * as UrlSafetyNodeModule from "@llmgateway/shared/url-safety-node";

const fetchSafeUserUrl = vi.hoisted(() => vi.fn());

vi.mock("@llmgateway/shared/url-safety-node", async (importOriginal) => ({
	...(await importOriginal<typeof UrlSafetyNodeModule>()),
	fetchSafeUserUrl,
}));

const ORG_ID = "webhook-delivery-org";
const PROJECT_ID = "webhook-delivery-project";
const ENDPOINT_URL = "https://hooks.example.com/llmgateway";
const MINUTE_MS = 60_000;
const TWO_MINUTES_MS = 2 * MINUTE_MS;
// Older than the worker's lock TTL.
const LOCK_EXPIRED_MS = 15 * MINUTE_MS;

describe("processWebhookDeliveries", () => {
	beforeEach(async () => {
		fetchSafeUserUrl.mockReset();
		await db.delete(tables.lock);
		await db.delete(platformWebhookDelivery);
		await db.delete(webhookEndpoint);
		await db.delete(project);
		await db.delete(organization);
		await db.insert(organization).values({
			id: ORG_ID,
			name: "Webhook Org",
			billingEmail: "webhooks@example.com",
		});
		await db.insert(project).values({
			id: PROJECT_ID,
			name: "Webhook Project",
			organizationId: ORG_ID,
		});
		await db.insert(webhookEndpoint).values({
			id: "webhook-delivery-endpoint",
			organizationId: ORG_ID,
			projectId: PROJECT_ID,
			url: ENDPOINT_URL,
			secret: ["whsec", "delivery", "test"].join("_"),
		});
		await db.insert(platformWebhookDelivery).values({
			id: "webhook-delivery-row",
			webhookEndpointId: "webhook-delivery-endpoint",
			eventId: "evt_delivery_test",
			eventType: "wallet.credited",
			payload: { id: "evt_delivery_test" },
		});
	});

	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it("delivers through the SSRF-safe fetch and records a refused delivery as a failed attempt", async () => {
		const globalFetch = vi.fn(async () => new Response("ok"));
		vi.stubGlobal("fetch", globalFetch);
		fetchSafeUserUrl.mockRejectedValue(new TypeError("fetch failed: redirect"));

		await processWebhookDeliveries();

		expect(fetchSafeUserUrl).toHaveBeenCalledWith(
			ENDPOINT_URL,
			expect.objectContaining({ method: "POST" }),
		);
		expect(globalFetch).not.toHaveBeenCalled();
		const delivery = await db.query.platformWebhookDelivery.findFirst({
			where: { id: { eq: "webhook-delivery-row" } },
		});
		expect(delivery?.status).toBe("pending");
		expect(delivery?.attempts).toBe(1);
		expect(delivery?.lastError).toContain("redirect");
	});

	it("stops the batch once another worker takes the lease over", async () => {
		const now = Date.now();
		await db
			.update(platformWebhookDelivery)
			.set({ nextAttemptAt: new Date(now - TWO_MINUTES_MS) })
			.where(eq(platformWebhookDelivery.id, "webhook-delivery-row"));
		await db.insert(platformWebhookDelivery).values({
			id: "webhook-delivery-row-2",
			webhookEndpointId: "webhook-delivery-endpoint",
			eventId: "evt_delivery_test_2",
			eventType: "wallet.credited",
			payload: { id: "evt_delivery_test_2" },
			nextAttemptAt: new Date(now - MINUTE_MS),
		});

		// The first delivery outlasts the lock TTL and another replica takes
		// the lease over meanwhile.
		let takeover: string | null = null;
		fetchSafeUserUrl.mockImplementationOnce(async () => {
			await db
				.update(tables.lock)
				.set({ updatedAt: new Date(now - LOCK_EXPIRED_MS) })
				.where(eq(tables.lock.key, "platform_webhook_delivery"));
			takeover = await acquireLease("platform_webhook_delivery");
			return new Response("ok");
		});

		await expect(processWebhookDeliveries()).rejects.toBeInstanceOf(
			LeaseLostError,
		);

		expect(takeover).toBeTruthy();
		expect(fetchSafeUserUrl).toHaveBeenCalledTimes(1);
		const second = await db.query.platformWebhookDelivery.findFirst({
			where: { id: { eq: "webhook-delivery-row-2" } },
		});
		expect(second?.attempts).toBe(0);
		// The stale pass must not release the new holder's lease.
		const held = await db.query.lock.findMany({
			where: { key: { eq: "platform_webhook_delivery" } },
		});
		expect(held.map((row) => row.id)).toEqual([takeover]);
	});
});
