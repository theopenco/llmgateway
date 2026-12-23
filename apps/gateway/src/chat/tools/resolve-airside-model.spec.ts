import { HTTPException } from "hono/http-exception";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { findAirsidePairsByBareName } from "@/lib/cached-queries.js";

import { resolveAirsideModel } from "./resolve-airside-model.js";

vi.mock("@/lib/cached-queries.js", () => ({
	findAirsideCustomProvider: vi.fn(),
	findAirsidePairsByBareName: vi.fn(),
}));

describe("resolveAirsideModel for a retired catalogue model", () => {
	beforeEach(() => {
		vi.useFakeTimers({ toFake: ["Date"] });
		// A listing taken out of service still owns its provider's pair.
		vi.mocked(findAirsidePairsByBareName).mockResolvedValue({
			listings: [],
			unlisted: [{ modelId: "deepseek-v4.1-flash", providerId: "acme" }],
		});
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it("answers 410 with the latest alias once every mapping is past its date", async () => {
		vi.setSystemTime(new Date("2027-01-21T16:00:01Z"));
		const error: unknown = await resolveAirsideModel(
			"deepseek-v4.1-flash",
		).catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(HTTPException);
		expect((error as HTTPException).status).toBe(410);
		expect((error as HTTPException).message).toContain(
			'Use "deepseek-v4.1-flash-latest" instead',
		);
	});

	it("keeps routing to the catalogue mappings before the date", async () => {
		vi.setSystemTime(new Date("2027-01-21T15:59:59Z"));
		const resolution = await resolveAirsideModel("deepseek-v4.1-flash");
		expect(resolution?.modelInfoResult.activeProviders.length).toBeGreaterThan(
			0,
		);
	});
});
