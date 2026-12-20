import { describe, expect, it } from "vitest";

import { foldAssistantRefusals } from "./fold-assistant-refusals.js";

describe("foldAssistantRefusals", () => {
	it("replays an assistant refusal as its content", () => {
		expect(
			foldAssistantRefusals([
				{ role: "user", content: "Hi" },
				{ role: "assistant", content: null, refusal: "I can't help." },
			]),
		).toEqual([
			{ role: "user", content: "Hi" },
			{ role: "assistant", content: "I can't help." },
		]);
	});

	it("keeps existing content and drops the refusal field", () => {
		expect(
			foldAssistantRefusals([
				{ role: "assistant", content: "Answer", refusal: "ignored" },
				{ role: "assistant", content: "Other", refusal: null },
			]),
		).toEqual([
			{ role: "assistant", content: "Answer" },
			{ role: "assistant", content: "Other" },
		]);
	});

	it("returns the same array when no message has a refusal", () => {
		const messages = [{ role: "user", content: "Hi" }];
		expect(foldAssistantRefusals(messages)).toBe(messages);
	});
});
