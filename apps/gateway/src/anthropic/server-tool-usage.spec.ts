import { describe, expect, it } from "vitest";

import { serverToolUsage } from "./server-tool-usage.js";

describe("serverToolUsage", () => {
	const result = (content: unknown[]) => ({
		type: "web_search_tool_result",
		content,
	});

	it("counts the provider's own web search results", () => {
		expect(
			serverToolUsage([
				{ type: "server_tool_use" },
				result([{ type: "web_search_result" }]),
				{ type: "server_tool_use" },
				result([{ type: "web_search_result" }]),
			]),
		).toEqual({ web_search_requests: 2 });
	});

	it("does not count results rebuilt from another provider's citations", () => {
		// Streamed: one rebuilt block per citation chunk, flagged on the block.
		const streamed = Array.from({ length: 8 }, () => ({
			...result([{ type: "web_search_result" }]),
			synthesized: true,
		}));
		expect(serverToolUsage(streamed)).toBeUndefined();

		// Not streamed: one rebuilt block per turn, named by the caller.
		const rebuilt = result([{ type: "web_search_result" }]);
		expect(
			serverToolUsage(
				[{ type: "server_tool_use" }, rebuilt],
				new Set<object>([rebuilt]),
			),
		).toBeUndefined();
	});
});
