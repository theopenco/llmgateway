import { describe, expect, it } from "vitest";

import { REASONING_EFFORTS } from "@llmgateway/models";
import {
	ROUTING_EXCLUSION_REASONS,
	routingExclusionReasonMessage,
} from "@llmgateway/shared";

import {
	exclusionReason,
	getProviderFilterReasons,
	mergeFilteredProvider,
	preferDeclaredReasoningEffortProviders,
	preferInPlaceToolProviders,
	preferToolChoiceCapableProviders,
	recordFilteredProvider,
	type FilteredProvider,
} from "./provider-filter-reasons.js";

import type { ProviderModelMapping } from "@llmgateway/models";

function mapping(overrides: Partial<ProviderModelMapping> = {}) {
	return {
		providerId: "openai",
		externalId: "test-model",
		...overrides,
	} as ProviderModelMapping;
}

describe("getProviderFilterReasons", () => {
	it("returns no reasons when nothing is requested", () => {
		expect(getProviderFilterReasons(mapping(), {})).toEqual([]);
	});

	it("returns no reasons when the provider supports everything requested", () => {
		const provider = mapping({
			reasoning: true,
			reasoningMaxTokens: true,
			tools: true,
			webSearch: true,
			jsonOutput: true,
			jsonOutputSchema: true,
			vision: true,
			audio: true,
			document: true,
			maxOutput: 10000,
			supportsN: true,
		});
		expect(
			getProviderFilterReasons(provider, {
				webSearchTool: true,
				responseFormatType: "json_schema",
				hasImages: true,
				hasAudio: true,
				hasDocuments: true,
				hasTools: true,
				reasoningEffort: "high",
				reasoningMaxTokens: 1024,
				maxTokens: 5000,
				n: 2,
				stream: true,
			}),
		).toEqual([]);
	});

	it("flags reasoning constraints", () => {
		expect(
			getProviderFilterReasons(mapping({ reasoning: true }), {
				noReasoning: true,
			}),
		).toEqual([exclusionReason("no_reasoning_variant")]);
		expect(
			getProviderFilterReasons(mapping(), { reasoningEffort: "high" }),
		).toEqual([exclusionReason("reasoning_effort")]);
		expect(
			getProviderFilterReasons(mapping(), { reasoningMaxTokens: 512 }),
		).toEqual([exclusionReason("reasoning_max_tokens")]);
	});

	it("drops mappings that do not declare the requested reasoning.mode", () => {
		expect(
			getProviderFilterReasons(mapping({ reasoning: true }), {
				reasoningMode: "pro",
			}),
		).toEqual([exclusionReason("reasoning_mode")]);
		expect(
			getProviderFilterReasons(
				mapping({ reasoning: true, reasoningModes: ["standard"] }),
				{ reasoningMode: "pro" },
			),
		).toEqual([exclusionReason("reasoning_mode")]);
		expect(
			getProviderFilterReasons(
				mapping({ reasoning: true, reasoningModes: ["standard", "pro"] }),
				{ reasoningMode: "pro" },
			),
		).toEqual([]);
	});

	it('treats reasoning_effort "none" as not requiring reasoning support', () => {
		expect(
			getProviderFilterReasons(mapping(), { reasoningEffort: "none" }),
		).toEqual([]);
	});

	it("flags unsupported tools and web search", () => {
		expect(getProviderFilterReasons(mapping(), { hasTools: true })).toEqual([
			exclusionReason("tools"),
		]);
		// Chat mappings without native search get gateway-run search.
		expect(
			getProviderFilterReasons(mapping({ tools: true }), {
				hasTools: true,
				webSearchTool: true,
			}),
		).toEqual([]);
		expect(
			getProviderFilterReasons(mapping({ imageGenerations: true }), {
				webSearchTool: true,
			}),
		).toEqual([exclusionReason("web_search")]);
	});

	describe("search-on-demand-only mappings", () => {
		const dashScope = mapping({
			providerId: "alibaba",
			webSearch: true,
			webSearchForcedOnly: true,
		});

		it("skips them when the tool is merely offered", () => {
			// The chat-toggle case: the tool rides along on every turn with
			// tool_choice auto. These mappings cannot elect a search, so letting
			// them win the route would answer from stale weights.
			expect(
				getProviderFilterReasons(dashScope, { webSearchTool: true }),
			).toEqual([exclusionReason("web_search_forced_only")]);
		});

		it("allows them once the caller forces", () => {
			expect(
				getProviderFilterReasons(dashScope, {
					webSearchTool: true,
					webSearchForced: true,
				}),
			).toEqual([]);
		});

		it("reads intent off the tool when no separate flag is passed", () => {
			// filterEligibleModelProviders forwards the extracted tool and no
			// webSearchForced flag, so missing this would filter out the mappings
			// a forced request exists to reach.
			expect(
				getProviderFilterReasons(dashScope, {
					webSearchTool: { type: "web_search", forced: true },
				}),
			).toEqual([]);
			expect(
				getProviderFilterReasons(dashScope, {
					webSearchTool: { type: "web_search" },
				}),
			).toEqual([exclusionReason("web_search_forced_only")]);
		});

		it("leaves them alone when no web search was requested", () => {
			expect(getProviderFilterReasons(dashScope, {})).toEqual([]);
		});

		it("does not constrain providers that elect their own searches", () => {
			expect(
				getProviderFilterReasons(mapping({ webSearch: true }), {
					webSearchTool: true,
				}),
			).toEqual([]);
		});
	});

	it("flags n > 1 constraints", () => {
		expect(getProviderFilterReasons(mapping(), { n: 2 })).toEqual([
			exclusionReason("n_unsupported"),
		]);
		expect(
			getProviderFilterReasons(mapping({ supportsN: true, maxN: 2 }), { n: 4 }),
		).toEqual([exclusionReason("n_limit")]);
		expect(
			getProviderFilterReasons(
				mapping({ supportsN: true, supportsNStreaming: false }),
				{ n: 2, stream: true },
			),
		).toEqual([exclusionReason("n_streaming")]);
		expect(getProviderFilterReasons(mapping(), { n: 1 })).toEqual([]);
	});

	it("flags json output constraints", () => {
		expect(
			getProviderFilterReasons(mapping(), {
				responseFormatType: "json_object",
			}),
		).toEqual([exclusionReason("json_output")]);
		expect(
			getProviderFilterReasons(mapping({ jsonOutput: true }), {
				responseFormatType: "json_schema",
			}),
		).toEqual([exclusionReason("json_schema")]);
	});

	it("treats the two JSON tiers independently for json_schema routing", () => {
		// A provider that supports strict json_schema without json_object
		// (e.g. Runware, Perplexity, Anthropic) must not be excluded from
		// json_schema routing just because it lacks soft jsonOutput.
		expect(
			getProviderFilterReasons(
				mapping({ jsonOutputSchema: true, jsonOutput: false }),
				{ responseFormatType: "json_schema" },
			),
		).toEqual([]);
		// ...but json_object still requires soft jsonOutput.
		expect(
			getProviderFilterReasons(
				mapping({ jsonOutputSchema: true, jsonOutput: false }),
				{ responseFormatType: "json_object" },
			),
		).toEqual([exclusionReason("json_output")]);
	});

	it("flags unsupported modalities", () => {
		expect(getProviderFilterReasons(mapping(), { hasImages: true })).toEqual([
			exclusionReason("vision"),
		]);
		expect(getProviderFilterReasons(mapping(), { hasAudio: true })).toEqual([
			exclusionReason("audio"),
		]);
		expect(getProviderFilterReasons(mapping(), { hasDocuments: true })).toEqual(
			[exclusionReason("documents")],
		);
	});

	it("flags mappings whose chat image limit the request exceeds", () => {
		const limited = mapping({ vision: true, maxChatInputImages: 30 });
		expect(
			getProviderFilterReasons(limited, {
				hasImages: true,
				inputImageCount: 31,
			}),
		).toEqual([exclusionReason("image_count")]);
		expect(
			getProviderFilterReasons(limited, {
				hasImages: true,
				inputImageCount: 30,
			}),
		).toEqual([]);
		expect(
			getProviderFilterReasons(mapping({ vision: true }), {
				hasImages: true,
				inputImageCount: 500,
			}),
		).toEqual([]);
	});

	it("flags mappings that reject a trailing assistant message", () => {
		expect(
			getProviderFilterReasons(mapping({ supportsAssistantPrefill: false }), {
				hasAssistantPrefill: true,
			}),
		).toEqual([exclusionReason("assistant_prefill")]);
		expect(
			getProviderFilterReasons(mapping(), { hasAssistantPrefill: true }),
		).toEqual([]);
		expect(
			getProviderFilterReasons(
				mapping({ supportsAssistantPrefill: false }),
				{},
			),
		).toEqual([]);
	});

	it("flags max_tokens above the provider's max output", () => {
		expect(
			getProviderFilterReasons(mapping({ maxOutput: 4096 }), {
				maxTokens: 8192,
			}),
		).toEqual([exclusionReason("max_tokens")]);
		expect(
			getProviderFilterReasons(mapping({ maxOutput: 4096 }), {
				maxTokens: 1024,
			}),
		).toEqual([]);
		expect(getProviderFilterReasons(mapping(), { maxTokens: 8192 })).toEqual(
			[],
		);
	});

	it("flags a tool_choice the mapping cannot honour during strict routing", () => {
		const restricted = mapping({
			tools: true,
			supportedToolChoices: ["auto", "none"],
		});
		expect(
			getProviderFilterReasons(restricted, {
				toolChoice: "required",
				strictToolChoice: true,
			}),
		).toEqual([exclusionReason("tool_choice")]);
		expect(
			getProviderFilterReasons(restricted, {
				toolChoice: { type: "function", function: { name: "get_weather" } },
				strictToolChoice: true,
			}),
		).toEqual([exclusionReason("tool_choice")]);
		expect(
			getProviderFilterReasons(restricted, {
				toolChoice: "none",
				strictToolChoice: true,
			}),
		).toEqual([]);
	});

	it("preserves unsupported tool_choice candidates for pinned fallback", () => {
		expect(
			getProviderFilterReasons(
				mapping({
					tools: true,
					supportedToolChoices: ["auto", "none"],
				}),
				{ toolChoice: "required" },
			),
		).toEqual([]);
	});

	it("never flags tool_choice auto", () => {
		// "auto" is what prepareRequestBody downgrades to, so a mapping that
		// cannot honour it serves the request identically — narrowing routing on
		// it would drop candidates for no behavioural gain.
		expect(
			getProviderFilterReasons(
				mapping({ tools: true, supportedToolChoices: ["auto"] }),
				{ toolChoice: "auto" },
			),
		).toEqual([]);
	});

	it("does not treat forced web search as a function tool choice", () => {
		expect(
			getProviderFilterReasons(
				mapping({
					webSearch: true,
					supportedToolChoices: ["auto", "none"],
				}),
				{
					toolChoice: { type: "web_search" },
					strictToolChoice: true,
				},
			),
		).toEqual([]);
	});

	it("honours a mapping's thinking-disabled tool_choice modes", () => {
		const canopywaveLike = mapping({
			tools: true,
			reasoning: true,
			supportedToolChoices: ["auto", "none"],
			supportedToolChoicesWithThinkingDisabled: ["required", "function"],
		});
		expect(
			getProviderFilterReasons(canopywaveLike, {
				toolChoice: "required",
				reasoningEffort: "high",
				strictToolChoice: true,
			}),
		).toEqual([exclusionReason("tool_choice")]);
		expect(
			getProviderFilterReasons(canopywaveLike, {
				toolChoice: "required",
				reasoningEffort: "none",
				strictToolChoice: true,
			}),
		).toEqual([]);
	});

	it("matches request shaping when supportedParameters omits tool_choice", () => {
		expect(
			getProviderFilterReasons(
				mapping({ tools: true, supportedParameters: ["temperature", "tools"] }),
				{ toolChoice: "required", strictToolChoice: true },
			),
		).toEqual([exclusionReason("tool_choice")]);
	});

	it("collects multiple reasons at once", () => {
		expect(
			getProviderFilterReasons(mapping(), {
				hasTools: true,
				hasImages: true,
				responseFormatType: "json_object",
			}),
		).toEqual([
			exclusionReason("tools"),
			exclusionReason("json_output"),
			exclusionReason("vision"),
		]);
	});
});

describe("recordFilteredProvider", () => {
	it("adds a new entry per provider id with codes and messages", () => {
		const list: FilteredProvider[] = [];
		recordFilteredProvider(list, "openai", [exclusionReason("tools")]);
		recordFilteredProvider(list, "anthropic", [exclusionReason("vision")]);
		expect(list).toEqual([
			{
				providerId: "openai",
				reasons: ["tools not supported"],
				codes: ["tools"],
			},
			{
				providerId: "anthropic",
				reasons: ["vision not supported"],
				codes: ["vision"],
			},
		]);
	});

	it("merges reasons for repeated provider ids without duplicates", () => {
		const list: FilteredProvider[] = [];
		recordFilteredProvider(list, "openai", [exclusionReason("tools")]);
		recordFilteredProvider(list, "openai", [
			exclusionReason("tools"),
			exclusionReason("vision"),
		]);
		expect(list).toEqual([
			{
				providerId: "openai",
				reasons: ["tools not supported", "vision not supported"],
				codes: ["tools", "vision"],
			},
		]);
	});

	it("keeps a caller's custom message while still recording the code", () => {
		const list: FilteredProvider[] = [];
		recordFilteredProvider(list, "azure", [
			exclusionReason("service_tier", "service tier 'flex' not supported"),
		]);
		expect(list).toEqual([
			{
				providerId: "azure",
				reasons: ["service tier 'flex' not supported"],
				codes: ["service_tier"],
			},
		]);
	});

	it("dedupes a code recorded twice under different prose", () => {
		// Two call sites can describe the same drop differently (the service-tier
		// filter varies its wording by source). Both messages are worth showing,
		// but the aggregation key must appear once.
		const list: FilteredProvider[] = [];
		recordFilteredProvider(list, "azure", [
			exclusionReason("service_tier", "service tier 'flex' not supported"),
		]);
		recordFilteredProvider(list, "azure", [
			exclusionReason(
				"service_tier",
				"service tier 'flex' (coding plan default) not supported",
			),
		]);
		expect(list[0].codes).toEqual(["service_tier"]);
		expect(list[0].reasons).toHaveLength(2);
	});

	it("keeps every exclusion code mapped to a message", () => {
		for (const code of ROUTING_EXCLUSION_REASONS) {
			expect(routingExclusionReasonMessage(code)).toBeTruthy();
		}
	});
});

describe("mergeFilteredProvider", () => {
	it("carries both prose and codes across lists", () => {
		const source: FilteredProvider[] = [];
		recordFilteredProvider(source, "azure", [exclusionReason("service_tier")]);
		const target: FilteredProvider[] = [];
		recordFilteredProvider(target, "azure", [exclusionReason("vision")]);

		mergeFilteredProvider(target, source[0]);

		expect(target).toEqual([
			{
				providerId: "azure",
				reasons: [
					"vision not supported",
					"service tier not supported by this mapping",
				],
				codes: ["vision", "service_tier"],
			},
		]);
	});

	it("adds a provider the target list has never seen", () => {
		const target: FilteredProvider[] = [];
		mergeFilteredProvider(target, {
			providerId: "aws-mantle",
			reasons: ["max_tokens exceeds provider limit"],
			codes: ["max_tokens"],
		});
		expect(target).toEqual([
			{
				providerId: "aws-mantle",
				reasons: ["max_tokens exceeds provider limit"],
				codes: ["max_tokens"],
			},
		]);
	});
});

describe("preferInPlaceToolProviders", () => {
	const anthropic = mapping({
		providerId: "anthropic",
		midConversationTools: true,
	});
	const vertex = mapping({ providerId: "vertex-anthropic" });
	const openai = mapping({ supportsResponsesApi: true });
	const azure = mapping({ providerId: "azure", supportsResponsesApi: true });

	it("keeps only the mappings that add tools in place", () => {
		const filteredOut: FilteredProvider[] = [];
		expect(
			preferInPlaceToolProviders(
				[vertex, anthropic, azure, openai],
				{ loadsTools: true },
				filteredOut,
			),
		).toEqual([anthropic, openai]);
		expect(
			filteredOut.map(({ providerId, codes }) => [providerId, codes]),
		).toEqual([
			["vertex-anthropic", ["mid_conversation_tools"]],
			["azure", ["mid_conversation_tools"]],
		]);
	});

	it("keeps an opted-in Gemini request on Google AI Studio", () => {
		const studio = mapping({
			providerId: "google-ai-studio",
			midConversationTools: true,
		});
		const googleVertex = mapping({ providerId: "google-vertex" });
		const both = [googleVertex, studio];

		expect(preferInPlaceToolProviders(both, { loadsTools: true })).toEqual(
			both,
		);
		for (const loadsTools of [true, false]) {
			expect(
				preferInPlaceToolProviders(both, {
					loadsTools,
					googleInteractions: true,
				}),
			).toEqual([studio]);
		}
		// Signatures from Vertex cannot be replayed elsewhere.
		expect(
			preferInPlaceToolProviders(both, {
				loadsTools: true,
				googleInteractions: true,
				reasoningPinnedProvider: "google-vertex",
			}),
		).toEqual(both);
		// The opt-in does not change the routing of other models.
		expect(
			preferInPlaceToolProviders([vertex, anthropic], {
				googleInteractions: true,
			}),
		).toEqual([vertex, anthropic]);
	});

	it("keeps every mapping when none can, or no tool is added", () => {
		expect(preferInPlaceToolProviders([vertex], { loadsTools: true })).toEqual([
			vertex,
		]);
		expect(preferInPlaceToolProviders([vertex, anthropic], {})).toEqual([
			vertex,
			anthropic,
		]);
	});
});

describe("preferToolChoiceCapableProviders", () => {
	const capable = mapping({
		providerId: "deepinfra",
		tools: true,
	});
	const restricted = mapping({
		providerId: "canopywave",
		tools: true,
		supportedToolChoices: ["auto", "none"],
	});

	it("keeps only the mappings that honour a forced tool choice", () => {
		const filteredOut: FilteredProvider[] = [];
		expect(
			preferToolChoiceCapableProviders(
				[restricted, capable],
				{ toolChoice: "required" },
				filteredOut,
			),
		).toEqual([capable]);
		expect(filteredOut).toEqual([
			{
				providerId: "canopywave",
				reasons: [routingExclusionReasonMessage("tool_choice")],
				codes: ["tool_choice"],
			},
		]);
	});

	it("keeps every mapping when none can honour the choice", () => {
		// Dropping the last candidate would fail a request that succeeds today,
		// downgraded to "auto" by prepareRequestBody.
		const filteredOut: FilteredProvider[] = [];
		expect(
			preferToolChoiceCapableProviders(
				[restricted],
				{ toolChoice: "required" },
				filteredOut,
			),
		).toEqual([restricted]);
		expect(filteredOut).toEqual([]);
	});

	it("keeps a provider whose other region can honour the choice", () => {
		const restrictedRegion = mapping({
			providerId: "canopywave",
			region: "us-east-1",
			tools: true,
			supportedToolChoices: ["auto", "none"],
		});
		const capableRegion = mapping({
			providerId: "canopywave",
			region: "eu-west-1",
			tools: true,
		});
		const filteredOut: FilteredProvider[] = [];
		expect(
			preferToolChoiceCapableProviders(
				[restrictedRegion, capableRegion],
				{ toolChoice: "required" },
				filteredOut,
			),
		).toEqual([capableRegion]);
		expect(filteredOut).toEqual([]);
	});

	it("passes the list through for auto and for no tool_choice", () => {
		expect(
			preferToolChoiceCapableProviders([restricted, capable], {
				toolChoice: "auto",
			}),
		).toEqual([restricted, capable]);
		expect(preferToolChoiceCapableProviders([restricted, capable], {})).toEqual(
			[restricted, capable],
		);
	});

	it("keeps a thinking-disabled request on the restricted mapping", () => {
		const canopywaveLike = mapping({
			providerId: "canopywave",
			tools: true,
			reasoning: true,
			supportedToolChoices: ["auto", "none"],
			supportedToolChoicesWithThinkingDisabled: ["required", "function"],
		});
		expect(
			preferToolChoiceCapableProviders([canopywaveLike, capable], {
				toolChoice: "required",
				reasoningEffort: "none",
			}),
		).toEqual([canopywaveLike, capable]);
	});
});

describe("declared reasoning efforts", () => {
	const restricted = mapping({
		reasoning: true,
		reasoningEfforts: ["none", "low", "high", "xhigh", "max"],
	});

	it.each(REASONING_EFFORTS)(
		"checks the exact requested effort %s",
		(reasoningEffort) => {
			expect(getProviderFilterReasons(restricted, { reasoningEffort })).toEqual(
				restricted.reasoningEfforts?.includes(reasoningEffort)
					? []
					: [exclusionReason("reasoning_effort")],
			);
		},
	);

	it("does not substitute another effort when none of the mappings accepts it", () => {
		const candidates = [
			restricted,
			mapping({ reasoning: true, reasoningEfforts: ["high"] }),
		];
		expect(
			candidates.filter(
				(provider) =>
					getProviderFilterReasons(provider, { reasoningEffort: "medium" })
						.length === 0,
			),
		).toEqual([]);
	});

	it("excludes an always-thinking mapping when none is requested", () => {
		expect(
			getProviderFilterReasons(
				mapping({ reasoning: true, reasoningEfforts: ["high", "max"] }),
				{ reasoningEffort: "none" },
			),
		).toEqual([exclusionReason("reasoning_effort")]);
	});

	it("keeps non-reasoning mappings eligible for none", () => {
		expect(
			getProviderFilterReasons(mapping({ reasoning: false }), {
				reasoningEffort: "none",
			}),
		).toEqual([]);
	});

	it("preserves legacy mappings with undeclared efforts", () => {
		expect(
			getProviderFilterReasons(mapping({ reasoning: true }), {
				reasoningEffort: "medium",
			}),
		).toEqual([]);
	});

	it("rejects explicit efforts when the declared list is empty", () => {
		expect(
			getProviderFilterReasons(
				mapping({ reasoning: true, reasoningEfforts: [] }),
				{ reasoningEffort: "medium" },
			),
		).toEqual([exclusionReason("reasoning_effort")]);
	});

	it("does not constrain a request without an effort", () => {
		expect(getProviderFilterReasons(restricted, {})).toEqual([]);
	});

	it("evaluates regional mappings independently", () => {
		const candidates = [
			mapping({ ...restricted, region: "us-east-1" }),
			mapping({
				...restricted,
				region: "eu-west-1",
				reasoningEfforts: ["medium", "high"],
			}),
		];
		expect(
			candidates
				.filter(
					(provider) =>
						getProviderFilterReasons(provider, { reasoningEffort: "medium" })
							.length === 0,
				)
				.map((provider) => provider.region),
		).toEqual(["eu-west-1"]);
	});
});

describe("preferDeclaredReasoningEffortProviders", () => {
	const undeclared = mapping({ providerId: "undeclared", reasoning: true });
	const declared = mapping({
		providerId: "declared",
		reasoning: true,
		reasoningEfforts: ["none", "medium"],
	});

	it("prefers a mapping that declares the requested effort", () => {
		const filteredOut: FilteredProvider[] = [];
		expect(
			preferDeclaredReasoningEffortProviders(
				[undeclared, declared],
				{ reasoningEffort: "medium" },
				filteredOut,
			),
		).toEqual([declared]);
		expect(filteredOut).toEqual([
			{
				providerId: "undeclared",
				reasons: [
					"Does not declare support for the requested reasoning effort",
				],
				codes: ["reasoning_effort"],
			},
		]);
	});

	it("counts a non-reasoning mapping as declaring none", () => {
		const plain = mapping({ providerId: "plain", reasoning: false });
		expect(
			preferDeclaredReasoningEffortProviders([undeclared, plain], {
				reasoningEffort: "none",
			}),
		).toEqual([plain]);
	});

	it("keeps undeclared mappings when no mapping declares the effort", () => {
		const filteredOut: FilteredProvider[] = [];
		expect(
			preferDeclaredReasoningEffortProviders(
				[undeclared],
				{ reasoningEffort: "max" },
				filteredOut,
			),
		).toEqual([undeclared]);
		expect(filteredOut).toEqual([]);
	});

	it("does not record a provider that still serves through another region", () => {
		const undeclaredRegion = mapping({
			...undeclared,
			providerId: "declared",
			region: "us",
		});
		const declaredRegion = mapping({ ...declared, region: "eu" });
		const filteredOut: FilteredProvider[] = [];
		expect(
			preferDeclaredReasoningEffortProviders(
				[undeclaredRegion, declaredRegion],
				{ reasoningEffort: "medium" },
				filteredOut,
			),
		).toEqual([declaredRegion]);
		expect(filteredOut).toEqual([]);
	});

	it("passes the list through without an effort", () => {
		expect(
			preferDeclaredReasoningEffortProviders([undeclared, declared], {}),
		).toEqual([undeclared, declared]);
	});

	it("keeps the provider a replay's reasoning is pinned to", () => {
		expect(
			preferDeclaredReasoningEffortProviders([undeclared, declared], {
				reasoningEffort: "medium",
				reasoningPinnedProvider: "undeclared",
			}),
		).toEqual([undeclared, declared]);
	});
});
