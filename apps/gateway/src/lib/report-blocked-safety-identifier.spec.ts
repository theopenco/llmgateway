import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { redisClient } from "@llmgateway/cache";

import { waitForPendingWork } from "./pending-work.js";
import {
	blockedSafetyIdentifierWindowKey,
	reportBlockedSafetyIdentifier,
	resetBlockedSafetyIdentifierReports,
} from "./report-blocked-safety-identifier.js";

import type * as Db from "@llmgateway/db";

const openCase = vi.hoisted(() => vi.fn());

vi.mock("@llmgateway/db", async (importOriginal) => ({
	...(await importOriginal<typeof Db>()),
	openChildSafetyReviewCase: openCase,
}));

const organizationId = "org-report-blocked-safety-identifier";
const windowKey = blockedSafetyIdentifierWindowKey(organizationId);

function report(overrides: { usedProvider?: string; sent?: boolean } = {}) {
	reportBlockedSafetyIdentifier({
		organizationId,
		projectId: "project-id",
		apiKeyId: "token-id",
		requestId: "req-1",
		usedProvider: overrides.usedProvider ?? "openai",
		usedModel: "gpt-6-luna",
		sentSafetyIdentifier: overrides.sent ?? true,
	});
}

describe("reportBlockedSafetyIdentifier", () => {
	beforeEach(async () => {
		openCase.mockReset();
		openCase.mockResolvedValue({ caseId: "case", created: true });
		resetBlockedSafetyIdentifierReports();
		await redisClient.del(windowKey);
	});

	afterEach(async () => {
		expect(await waitForPendingWork(5000)).toBe(0);
		vi.unstubAllEnvs();
		await redisClient.del(windowKey);
	});

	test("records a block from a provider that received the identifier", async () => {
		report();
		await waitForPendingWork(5000);
		expect(openCase).toHaveBeenCalledWith(
			expect.objectContaining({
				organizationId,
				source: "provider_safety_identifier",
				provider: "openai",
			}),
		);
		// The committed hit holds the window for the hour.
		expect(await redisClient.ttl(windowKey)).toBeGreaterThan(60);
	});

	test.each([
		["no identifier was sent", { sent: false }],
		["the provider never receives identifiers", { usedProvider: "deepseek" }],
		["the provider is a custom endpoint", { usedProvider: "custom" }],
	] as const)("skips the review when %s", async (_label, overrides) => {
		report(overrides);
		await waitForPendingWork(5000);
		expect(openCase).not.toHaveBeenCalled();
	});

	test("skips the review on the EU gateway", async () => {
		vi.stubEnv("GATEWAY_REGION", "eu");
		report();
		await waitForPendingWork(5000);
		expect(openCase).not.toHaveBeenCalled();
	});

	test("a failed write frees both windows for the next block", async () => {
		openCase.mockRejectedValueOnce(new Error("database unavailable"));
		report();
		await waitForPendingWork(5000);
		expect(await redisClient.exists(windowKey)).toBe(0);

		report();
		await waitForPendingWork(5000);
		expect(openCase).toHaveBeenCalledTimes(2);
		expect(await redisClient.exists(windowKey)).toBe(1);
	});

	test("a pending claim lapses quickly if its writer never finishes", async () => {
		let finish = () => {};
		openCase.mockImplementationOnce(
			async () =>
				await new Promise((resolve) => {
					finish = () => resolve({ caseId: "case", created: true });
				}),
		);
		report();
		await vi.waitFor(() => expect(openCase).toHaveBeenCalled());
		const ttl = await redisClient.ttl(windowKey);
		expect(ttl).toBeGreaterThan(0);
		expect(ttl).toBeLessThanOrEqual(60);
		finish();
	});

	test("a failed write keeps a window another instance claimed", async () => {
		openCase.mockImplementationOnce(async () => {
			// Another instance claims the window after this one's claim lapsed.
			await redisClient.set(windowKey, "other-instance");
			throw new Error("database unavailable");
		});
		report();
		await waitForPendingWork(5000);
		expect(await redisClient.get(windowKey)).toBe("other-instance");
	});
});
