import { afterEach, describe, expect, it, vi } from "vitest";

import { logger } from "@llmgateway/logger";

import { classifyContentFilterError } from "./content-filter-error.js";
import {
	ContentFilterRequestState,
	ModerationRateLimits,
} from "./content-filter-request-state.js";

const FAILURE = {
	context: {
		requestId: "request-id",
		organizationId: "org-id",
		projectId: "project-id",
		apiKeyId: "api-key-id",
	},
	error: classifyContentFilterError({ source: "openai", status: 429 }),
	payload: { status: 429 },
};

describe("ModerationRateLimits", () => {
	it("blocks a key only while its retry-after outlasts the pause", () => {
		const limits = new ModerationRateLimits();
		limits.record("key-a", 5_000, FAILURE, 1_000);
		limits.record("key-b", undefined, FAILURE, 1_000);

		expect([...limits.blockedFor(2_000, 1_000)]).toEqual(["key-a"]);
		expect([...limits.blockedFor(2_000, 4_000)]).toEqual(["key-a"]);
		expect([...limits.blockedFor(2_000, 4_001)]).toEqual([]);
		// A shorter time budget shortens the pause a retry may take.
		expect([...limits.blockedFor(500, 4_001)]).toEqual(["key-a"]);
		expect([...limits.blockedFor(0, 6_000)]).toEqual([]);
	});

	it("frees a key on a verdict sent after its 429, not on an older one", () => {
		const limits = new ModerationRateLimits();
		const blocked = () => limits.blockedFor(2_000, 1_000).size;
		// All in one millisecond: only the order counts.
		const olderEnded = limits.callSent("key-a");
		limits.record("key-a", 30_000, FAILURE, 1_000);
		olderEnded(true);
		expect(blocked()).toBe(1);

		const outdatedEnded = limits.callSent("key-a");
		limits.record("key-a", 30_000, FAILURE, 1_000);
		outdatedEnded(true);
		expect(blocked()).toBe(1);

		const newerEnded = limits.callSent("key-a");
		newerEnded(true);
		expect(blocked()).toBe(0);
	});

	it("does not count a key while a call sent after its 429 is underway", () => {
		const limits = new ModerationRateLimits();
		const blocked = () => limits.blockedFor(2_000, 1_000).size;
		limits.record("key-a", 30_000, FAILURE, 1_000);
		const firstEnded = limits.callSent("key-a");
		const secondEnded = limits.callSent("key-a");

		expect(blocked()).toBe(0);
		firstEnded(false);
		expect(blocked()).toBe(0);
		secondEnded(false);
		expect(blocked()).toBe(1);
	});
});

describe("ContentFilterRequestState", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("writes one line when the last hold ends, and a new one for later failures", async () => {
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const state = new ContentFilterRequestState();
		const fail = () => {
			state.errors.attemptFailed(FAILURE);
			state.errors.callFailed(FAILURE);
		};
		const release = state.hold();
		const late = state.hold();

		fail();
		release();
		release();
		expect(warn).not.toHaveBeenCalled();
		fail();
		late();
		expect(warn).toHaveBeenCalledTimes(1);
		expect(warn.mock.calls[0]![1]).toMatchObject({ failedCalls: 2 });

		await expect(
			state.holdWhile(
				(async () => {
					fail();
					throw new Error("check failed");
				})(),
			),
		).rejects.toThrow("check failed");
		expect(warn).toHaveBeenCalledTimes(2);
		expect(warn.mock.calls[1]![1]).toMatchObject({ failedCalls: 1 });
	});
});
