import { describe, expect, test } from "vitest";

import { geminiDecisionInputTokens } from "./decision-questions.js";

describe("geminiDecisionInputTokens", () => {
	test("prefers total_input_tokens", () => {
		expect(
			geminiDecisionInputTokens({
				total_input_tokens: 1234,
				total_output_tokens: 12,
				total_tokens: 1246,
			}),
		).toBe(1234);
	});

	test("subtracts output and thought tokens from the total fallback", () => {
		expect(
			geminiDecisionInputTokens({
				total_output_tokens: 12,
				total_thought_tokens: 30,
				total_tokens: 1276,
			}),
		).toBe(1234);
	});

	test("returns null without a usable count", () => {
		expect(geminiDecisionInputTokens({ total_tokens: -1 })).toBeNull();
	});
});
