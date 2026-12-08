import { beforeEach, describe, expect, it, vi } from "vitest";

import { consumeRateLimit, tryConsumeRateLimit } from "./public-rate-limit.js";

const mocks = vi.hoisted(() => ({ eval: vi.fn() }));
vi.mock("@/auth/config.js", () => ({ redisClient: { eval: mocks.eval } }));
describe("rate limit failure policy", () => {
	beforeEach(() => {
		mocks.eval.mockReset();
	});
	it("preserves fail-open behavior for existing public callers", async () => {
		mocks.eval.mockRejectedValue(new Error("Synthetic outage"));
		expect(await consumeRateLimit("test", 5, 3600)).toBe(true);
	});
	it("reports a store failure so expensive actions can fail closed", async () => {
		mocks.eval.mockRejectedValue(new Error("Synthetic outage"));
		expect(await tryConsumeRateLimit("test", 5, 3600)).toBe("unavailable");
	});
});
