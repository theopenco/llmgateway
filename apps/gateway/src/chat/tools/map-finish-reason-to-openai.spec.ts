import { describe, expect, test } from "vitest";

import {
	finishReasonForLog,
	mapFinishReasonToOpenai,
} from "./map-finish-reason-to-openai.js";

describe("mapFinishReasonToOpenai", () => {
	test.each([
		["end_turn", "stop"],
		["stop_sequence", "stop"],
		["max_tokens", "length"],
		["tool_use", "tool_calls"],
		["refusal", "content_filter"],
		["stop", "stop"],
		["tool_calls", "tool_calls"],
	])("maps aws-bedrock %s to %s", (raw, expected) => {
		expect(mapFinishReasonToOpenai(raw, "aws-bedrock")).toBe(expected);
	});

	test("defaults a missing aws-bedrock reason from tool calls", () => {
		expect(mapFinishReasonToOpenai(null, "aws-bedrock", true)).toBe(
			"tool_calls",
		);
		expect(mapFinishReasonToOpenai(null, "aws-bedrock")).toBe("stop");
	});

	test.each([
		["mistral", "model_length", "length"],
		["zai", "sensitive", "content_filter"],
		["novita", "sensitive", "content_filter"],
		["anthropic", "schema_enforcement_failed", "length"],
		["azure-anthropic", "schema_enforcement_failed", "length"],
	])("maps %s %s to %s", (provider, raw, expected) => {
		expect(mapFinishReasonToOpenai(raw, provider)).toBe(expected);
	});
});

describe("finishReasonForLog", () => {
	test.each([
		["length", "model_length", "model_length"],
		["content_filter", "sensitive", "sensitive"],
		["upstream_error", "sensitive", "upstream_error"],
		["upstream_error", "model_length", "upstream_error"],
		["tool_calls", "tool_use", "tool_calls"],
		["stop", "stop", "stop"],
		["length", null, "length"],
		[null, undefined, null],
	])("logs %s (raw %s) as %s", (finishReason, raw, expected) => {
		expect(finishReasonForLog(finishReason, raw)).toBe(expected);
	});
});
