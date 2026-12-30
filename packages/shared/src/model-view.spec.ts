import { describe, expect, it } from "vitest";

import { modelViewKey, parseModelView } from "./model-view.js";

describe("parseModelView", () => {
	it("defaults to canonical models", () => {
		expect(parseModelView(undefined)).toBe("canonical");
		expect(parseModelView("other")).toBe("canonical");
		expect(parseModelView("mapping")).toBe("mapping");
	});
});

describe("modelViewKey", () => {
	it.each([
		["openai/gpt-4o", "openai", "gpt-4o", "openai/gpt-4o"],
		["alibaba/qwen-plus:sg", "alibaba", "qwen-plus", "alibaba/qwen-plus:sg"],
		["gpt-4o", "openai", "gpt-4o", "openai/gpt-4o"],
		["gpt-4o", "azure", "gpt-4o", "azure/gpt-4o"],
		["gpt-4o", "", "gpt-4o", "gpt-4o"],
		// A custom provider's colon belongs to the model id, not to a region.
		["ollama/llama3:8b", "custom", "llama3:8b", "ollama/llama3:8b"],
		["router/meta/llama", "custom", "meta/llama", "router/meta/llama"],
		["", "openai", "unknown", "unknown"],
		["unknown", "unknown", "unknown", "unknown"],
	])("keys %s served by %s", (usedModel, provider, canonical, mapping) => {
		expect(modelViewKey(usedModel, provider, "canonical")).toBe(canonical);
		expect(modelViewKey(usedModel, provider, "mapping")).toBe(mapping);
	});
});
