import React, { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeAll, describe, expect, test, vi } from "vitest";

import { WhereItRuns, type WhereItRunsMapping } from "./where-it-runs";

// The root vitest config compiles JSX with the classic runtime.
beforeAll(() => vi.stubGlobal("React", React));

function render(mappings: WhereItRunsMapping[]): string {
	return renderToStaticMarkup(
		createElement(WhereItRuns, {
			modelId: "test-model",
			mappings,
			showProviderLinks: false,
		}),
	);
}

const alibaba = (region?: string): WhereItRunsMapping => ({
	providerId: "alibaba",
	providerName: "Alibaba",
	region,
});

describe("WhereItRuns", () => {
	test("lists every declared region, global ones tagged Global", () => {
		const regions = ["singapore", "eu-frankfurt", "us-virginia", "ap-tokyo"];
		const html = render(regions.map(alibaba));
		// One chip per region, matching the providers table's region count.
		for (const region of regions) {
			expect(html).toContain(`title="${region}"`);
		}
		expect(html).toContain("Singapore (default)");
		expect(html).toContain(">Global</span>");
		expect(html).toContain(">EU</span>");
	});

	test("renders nothing for region-less deployments", () => {
		expect(render([alibaba()])).toBe("");
		expect(
			render([{ providerId: "openai", providerName: "OpenAI", region: null }]),
		).toBe("");
	});
});
