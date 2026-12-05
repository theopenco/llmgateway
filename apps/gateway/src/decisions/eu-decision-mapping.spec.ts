import { afterEach, describe, expect, it, vi } from "vitest";

import { resolveDecisionMapping } from "./handle-decision-request.js";

import type * as EuMode from "@/lib/eu-mode.js";

const state = vi.hoisted(() => ({ euProviders: null as Set<string> | null }));

vi.mock("@/lib/cached-queries.js", async (importOriginal) => ({
	...(await importOriginal<Record<string, unknown>>()),
	findAirsidePairsByBareName: vi.fn(async () => ({
		listings: [],
		unlisted: [],
	})),
}));

// Stands in for a catalogue where only some decision deployments are EU.
vi.mock("@/lib/eu-mode.js", async (importOriginal) => {
	const actual = await importOriginal<typeof EuMode>();
	return {
		...actual,
		isEuResidentCandidate: (mapping: { providerId: string }) =>
			state.euProviders ? state.euProviders.has(mapping.providerId) : true,
	};
});

afterEach(() => {
	state.euProviders = null;
});

describe("resolveDecisionMapping in EU mode", () => {
	it("keeps the first candidate outside EU mode", async () => {
		const { match } = await resolveDecisionMapping("gpt-6-luna-decisions");
		expect(match?.mapping.providerId).toBe("openai");
	});

	it("picks a later EU deployment over an earlier non-EU one", async () => {
		state.euProviders = new Set(["azure"]);
		const { match } = await resolveDecisionMapping("gpt-6-luna-decisions");
		expect(match?.mapping.providerId).toBe("azure");
	});

	it("still returns a match without an EU deployment, for the caller to reject", async () => {
		state.euProviders = new Set();
		const { match } = await resolveDecisionMapping("gpt-6-luna-decisions");
		expect(match?.mapping.providerId).toBe("openai");
	});
});
