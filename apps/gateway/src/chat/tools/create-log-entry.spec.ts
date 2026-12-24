import { describe, expect, it } from "vitest";

import { createLogEntry } from "./create-log-entry.js";
import { validateSource } from "./validate-source.js";

import type { CreateLogEntryOptions } from "./create-log-entry.js";
import type { GatewayApiKey } from "@/lib/cached-queries.js";

/**
 * `usedMode` decides whether the organization is charged for a request: the
 * worker deducts the full cost for `credits` and only the data-storage cost for
 * `api-keys` (apps/worker/src/worker.ts). Getting it wrong for a
 * platform-managed credential means LLM Gateway pays the provider and bills
 * nobody, so the mapping is pinned here.
 */
describe("createLogEntry", () => {
	const project = {
		id: "project-id",
		organizationId: "org-id",
	} as unknown as CreateLogEntryOptions["project"];

	const apiKey = {
		id: "api-key-id",
		projectId: "project-id",
	} as unknown as GatewayApiKey;

	function entry(overrides: Partial<CreateLogEntryOptions> = {}) {
		return createLogEntry({
			requestId: "request-id",
			project,
			apiKey,
			usedModel: "openai/gpt-4o-mini",
			usedProvider: "openai",
			requestedModel: "gpt-4o-mini",
			messages: [],
			customHeaders: {},
			debugMode: false,
			...overrides,
		});
	}

	it.each([
		"codex",
		"claude.com/claude-code",
		"open-code",
		"lounge.llmgateway.io",
		"chat.llmgateway.io",
		"docs-ask-ai",
		"support-chat",
		"onboarding",
		"llmgateway.io/playground",
		"chatbox",
		"continue.dev",
		"bolt.new",
		"v0.dev",
		"lovable.dev",
	])("preserves the recognized source %s", (source) => {
		expect(entry({ source }).source).toBe(source);
	});

	it("keeps Grok Build and legacy Cursor logs in the same source bucket", () => {
		expect(entry({ source: "grok-build" }).source).toBe("cursor");
		expect(entry({ source: "cursor" }).source).toBe("cursor");
	});

	it("normalizes raw sources used by client-error logging", () => {
		expect(entry({ source: "https://www.lounge.llmgateway.io" }).source).toBe(
			"lounge.llmgateway.io",
		);
		expect(entry({ source: "invalid_source?request=123" }).source).toBeNull();
		expect(entry({ source: "a".repeat(10_000) }).source).toBeNull();
		expect(entry().source).toBeNull();
	});

	it("bounds distinct sources from validated headers and referers", () => {
		const sources = new Set(
			Array.from(
				{ length: 100 },
				(_, index) =>
					entry({ source: validateSource(`app-${index}.example.com`) }).source,
			),
		);
		expect([...sources]).toEqual([null]);
		expect(
			entry({ source: validateSource(undefined, "https://www.example.com") })
				.source,
		).toBeNull();
		expect(entry({ source: "custom-claw-1" }).source).toBe("openclaw");
		expect(entry({ source: "custom-claw-2" }).source).toBe("openclaw");
	});

	it("bills as credits when the platform's own credential served the request", () => {
		// Covers both platform paths: an `LLM_*` env var and a managed
		// provider-key row. Neither is the organization's key, so neither sets
		// organizationProviderKeyId.
		expect(entry().usedMode).toBe("credits");
	});

	it("bills as api-keys only for the organization's own provider key", () => {
		expect(entry({ organizationProviderKeyId: "byok-key-id" }).usedMode).toBe(
			"api-keys",
		);
	});

	it("treats an undefined organization key as credits", () => {
		expect(entry({ organizationProviderKeyId: undefined }).usedMode).toBe(
			"credits",
		);
	});

	it("bills as credits through the positional overload with no org key", () => {
		const positional = createLogEntry(
			"request-id",
			project,
			apiKey,
			undefined,
			"openai/gpt-4o-mini",
			undefined,
			"openai",
			"gpt-4o-mini",
			undefined,
			[],
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			{},
			false,
			undefined,
		);
		expect(positional.usedMode).toBe("credits");
	});

	it.each([
		"data:image/png;base64,c2Vuc2l0aXZl",
		"https://example.com/markup.png?signature=private",
	])("redacts markup from persistent parameters: %s", (imageUrl) => {
		const imageConfig = {
			output_format: "gif",
			complexity: "low",
			frame_count: 2,
			frame_duration_ms: 20,
			markup: { image_url: imageUrl },
		};
		const log = entry({
			imageConfig,
			rawRequest: { image_config: imageConfig },
		});
		expect(log.params).toEqual({
			image_config: {
				output_format: "gif",
				complexity: "low",
				frame_count: 2,
				frame_duration_ms: 20,
				markup: true,
			},
		});
		expect(JSON.stringify(log)).not.toContain(imageUrl);
		expect(imageConfig.markup.image_url).toBe(imageUrl);
	});
	it("records markup-only metadata without retaining the image", () => {
		const imageConfig = {
			image_size: undefined,
			markup: { image_url: "data:image/png;base64,c2Vuc2l0aXZl" },
		};
		expect(entry({ imageConfig }).params).toEqual({
			image_config: { markup: true },
		});
	});

	it.each([
		["google-ai-studio", "gemini-3.1-flash-image", "512", "0.5K"],
		["google-vertex", "gemini-3.1-flash-image", "512", "0.5K"],
		["quartz", "gemini-3.1-flash-image", "512", "0.5K"],
		["google-ai-studio", "gemini-3.1-flash-image", "0.5K", "0.5K"],
		["google-ai-studio", "gemini-3.1-flash-image", "512x512", "512x512"],
		["google-ai-studio", "gemini-3.1-flash-image", "4K", "4K"],
		["openai", "gpt-image-2", "512", "512"],
	])(
		"logs an image of %s/%s with size %s as %s",
		(usedProvider, usedModelMapping, size, logged) => {
			expect(
				entry({
					usedProvider,
					usedModelMapping,
					imageConfig: { image_size: size },
				}).params,
			).toEqual({ image_config: { image_size: logged } });
		},
	);
});

describe("client safety identifier metadata", () => {
	it("records client attribution without debug payloads", () => {
		const log = createLogEntry({
			requestId: "request-id",
			project: {
				id: "project-id",
				organizationId: "org-id",
			} as CreateLogEntryOptions["project"],
			apiKey: {
				id: "key-id",
				projectId: "project-id",
			} as GatewayApiKey,
			usedModel: "openai/gpt-4o-mini",
			usedProvider: "openai",
			requestedModel: "gpt-4o-mini",
			messages: [],
			customHeaders: {},
			debugMode: false,
			rawRequest: { safety_identifier: "end-user-123" },
			imageConfig: { image_size: "1024x1024" },
		});
		expect(log.params).toEqual({
			image_config: { image_size: "1024x1024" },
			safety_identifier: "end-user-123",
		});
		expect(log.rawRequest).toBeNull();
	});
});
