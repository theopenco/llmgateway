import { afterEach, describe, expect, it, vi } from "vitest";

import { resolveDecisionMapping } from "./handle-decision-request.js";

import type { AirsideListedModel } from "@/lib/cached-queries.js";
import type * as EuMode from "@/lib/eu-mode.js";

const state = vi.hoisted(() => ({
	// `provider` or `provider:region` of the EU deployments.
	euDeployments: null as Set<string> | null,
	listings: [] as unknown[],
}));

vi.mock("@/lib/cached-queries.js", async (importOriginal) => ({
	...(await importOriginal<Record<string, unknown>>()),
	findAirsidePairsByBareName: vi.fn(async () => ({
		listings: state.listings,
		unlisted: [],
	})),
}));

// Stands in for a catalogue where only some decision deployments are EU.
vi.mock("@/lib/eu-mode.js", async (importOriginal) => {
	const actual = await importOriginal<typeof EuMode>();
	return {
		...actual,
		isEuResidentCandidate: (mapping: {
			providerId: string;
			region?: string | null;
		}) =>
			state.euDeployments
				? state.euDeployments.has(
						mapping.region
							? `${mapping.providerId}:${mapping.region}`
							: mapping.providerId,
					)
				: true,
	};
});

afterEach(() => {
	state.euDeployments = null;
	state.listings = [];
	vi.unstubAllEnvs();
});

function euMode(deployments: string[]) {
	vi.stubEnv("GATEWAY_REGION", "eu");
	state.euDeployments = new Set(deployments);
}

/** An approved Airside decision listing with regional rows. */
function regionalListing(regions: string[]): AirsideListedModel {
	return {
		model: { id: "gpt-6-luna-decisions", name: "GPT-6 Luna Decisions" },
		mapping: {
			modelId: "gpt-6-luna-decisions",
			providerId: "acme-carrier",
			externalId: "luna-decisions",
			decisions: true,
			inputPrice: "0.000001",
			outputPrice: "0.000002",
			deactivatedAt: null,
		},
		regionMappings: regions.map((region) => ({
			region,
			inputPrice: "0.0000012",
			outputPrice: "0.0000024",
			deactivatedAt: null,
		})),
	} as unknown as AirsideListedModel;
}

describe("resolveDecisionMapping in EU mode", () => {
	it("keeps the first candidate outside EU mode", async () => {
		state.euDeployments = new Set(["azure"]);
		const { match } = await resolveDecisionMapping("gpt-6-luna-decisions");
		expect(match?.mapping.providerId).toBe("openai");
	});

	it("picks a later EU deployment over an earlier non-EU one", async () => {
		euMode(["azure"]);
		const { match } = await resolveDecisionMapping("gpt-6-luna-decisions");
		expect(match?.mapping.providerId).toBe("azure");
	});

	it("still returns a match without an EU deployment, for the caller to reject", async () => {
		euMode([]);
		const { match } = await resolveDecisionMapping("gpt-6-luna-decisions");
		expect(match?.mapping.providerId).toBe("openai");
		expect(match?.mapping.region).toBeUndefined();
	});

	it("picks a listing's EU regional row by its own region", async () => {
		euMode(["acme-carrier:eu"]);
		state.listings = [regionalListing(["us", "eu"])];
		const { match } = await resolveDecisionMapping("gpt-6-luna-decisions");
		expect(match?.airside).toBe(true);
		expect(match?.mapping).toMatchObject({
			providerId: "acme-carrier",
			region: "eu",
			inputPrice: "0.0000012",
		});
		expect(match?.mapping.regions).toBeUndefined();
	});

	it("never picks a non-EU regional row", async () => {
		euMode(["acme-carrier:eu"]);
		state.listings = [regionalListing(["us"])];
		const { match } = await resolveDecisionMapping("gpt-6-luna-decisions");
		expect(match?.mapping.region).toBeUndefined();
		expect(match?.mapping.providerId).toBe("openai");
	});
});
