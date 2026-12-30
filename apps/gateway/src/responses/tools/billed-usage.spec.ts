import { describe, expect, it, vi } from "vitest";

import { toResponsesInputTokensDetails } from "./input-tokens-details.js";

vi.mock("@llmgateway/db", () => ({
	and: vi.fn(),
	db: {},
	eq: vi.fn(),
	log: {},
}));

const { storedResponseUsage, usageFromLogRow } =
	await import("./billed-usage.js");

describe("background response usage keeps the input breakdown", () => {
	it("reports a logged hop's cache writes, their split and audio", () => {
		const usage = usageFromLogRow({
			promptTokens: "30000",
			completionTokens: "100",
			cachedTokens: "2000",
			cacheWriteTokens: "20000",
			cacheWrite5mTokens: "5000",
			cacheWrite1hTokens: "15000",
			audioInputTokens: "1500",
			cost: 0.1,
		});

		expect(usage.input_tokens_details).toEqual({
			cached_tokens: 2000,
			cache_write_tokens: 20000,
			cache_creation: {
				ephemeral_5m_input_tokens: 5000,
				ephemeral_1h_input_tokens: 15000,
			},
			audio_tokens: 1500,
		});
	});

	it("keeps a stored response's breakdown when it is read back", () => {
		const details = {
			cached_tokens: 2000,
			cache_write_tokens: 20000,
			cache_creation: {
				ephemeral_5m_input_tokens: 5000,
				ephemeral_1h_input_tokens: 15000,
			},
			audio_tokens: 1500,
		};
		const read = storedResponseUsage(
			{
				input_tokens: 30000,
				output_tokens: 100,
				total_tokens: 30100,
				input_tokens_details: details,
				cost: 0.1,
			},
			true,
		);
		expect(read?.input_tokens_details).toEqual(details);
	});

	it("takes the canonical cache-write count over the older name, zero included", () => {
		expect(
			toResponsesInputTokensDetails({
				cached_tokens: 0,
				cache_write_tokens: 0,
				cache_creation_tokens: 500,
			}),
		).toEqual({ cached_tokens: 0 });
	});
});
