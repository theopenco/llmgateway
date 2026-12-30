import { describe, expect, it } from "vitest";

import {
	deriveConversationAffinityKey,
	resolveConversationProvider,
	resolvePreferredProvider,
	serializeBounded,
} from "./preferred-provider.js";

const candidates = [
	{ providerId: "anthropic", region: undefined },
	{ providerId: "openai", region: undefined },
	{ providerId: "google", region: undefined },
];

describe("resolvePreferredProvider", () => {
	it("returns preferred candidate when score is within margin", () => {
		const preferred = { providerId: "anthropic" };
		const scores = [
			{ providerId: "anthropic", score: 0.05, uptime: 99 },
			{ providerId: "openai", score: 0.02, uptime: 99 },
			{ providerId: "google", score: 0.08, uptime: 99 },
		];
		// anthropic score (0.05) - best score (0.02) = 0.03, within default margin of 0.15
		expect(resolvePreferredProvider(preferred, candidates, scores)).toEqual(
			candidates[0],
		);
	});

	it("returns null when preferred score exceeds margin over best", () => {
		const preferred = { providerId: "anthropic" };
		const scores = [
			{ providerId: "anthropic", score: 0.5, uptime: 99 },
			{ providerId: "openai", score: 0.1, uptime: 99 },
			{ providerId: "google", score: 0.2, uptime: 99 },
		];
		// anthropic score (0.5) - best score (0.1) = 0.4, exceeds default margin 0.15
		expect(resolvePreferredProvider(preferred, candidates, scores)).toBeNull();
	});

	it("returns null when preferred provider uptime is below threshold", () => {
		const preferred = { providerId: "anthropic" };
		const scores = [
			{ providerId: "anthropic", score: 0.02, uptime: 80 },
			{ providerId: "openai", score: 0.05, uptime: 99 },
		];
		// anthropic uptime 80% < default threshold 85%
		expect(resolvePreferredProvider(preferred, candidates, scores)).toBeNull();
	});

	it("returns preferred candidate when uptime is exactly at threshold", () => {
		const preferred = { providerId: "anthropic" };
		const scores = [
			{ providerId: "anthropic", score: 0.02, uptime: 85 },
			{ providerId: "openai", score: 0.05, uptime: 99 },
		];
		expect(resolvePreferredProvider(preferred, candidates, scores)).toEqual(
			candidates[0],
		);
	});

	it("returns null when preferred provider is not in candidates", () => {
		const preferred = { providerId: "cohere" };
		const scores = [{ providerId: "cohere", score: 0.01, uptime: 99 }];
		expect(resolvePreferredProvider(preferred, candidates, scores)).toBeNull();
	});

	it("returns null when preferred provider has no score entry", () => {
		const preferred = { providerId: "anthropic" };
		const scores = [{ providerId: "openai", score: 0.01, uptime: 99 }];
		expect(resolvePreferredProvider(preferred, candidates, scores)).toBeNull();
	});

	it("returns preferred candidate when uptime is undefined (no data)", () => {
		const preferred = { providerId: "openai" };
		const scores = [
			{ providerId: "anthropic", score: 0.01, uptime: 99 },
			{ providerId: "openai", score: 0.05, uptime: undefined },
		];
		// No uptime data → skip uptime check; score diff 0.04 within margin
		expect(resolvePreferredProvider(preferred, candidates, scores)).toEqual(
			candidates[1],
		);
	});

	it("matches preferred provider by region when region is set", () => {
		const regionalCandidates = [
			{ providerId: "vertex", region: "us-east4" },
			{ providerId: "vertex", region: "us-central1" },
		];
		const preferred = { providerId: "vertex", region: "us-east4" };
		const scores = [
			{ providerId: "vertex", region: "us-east4", score: 0.05, uptime: 99 },
			{ providerId: "vertex", region: "us-central1", score: 0.02, uptime: 99 },
		];
		expect(
			resolvePreferredProvider(preferred, regionalCandidates, scores),
		).toEqual(regionalCandidates[0]);
	});

	it("returns null when preferred region is not in candidates", () => {
		const regionalCandidates = [
			{ providerId: "vertex", region: "us-central1" },
		];
		const preferred = { providerId: "vertex", region: "us-east4" };
		const scores = [
			{ providerId: "vertex", region: "us-central1", score: 0.02, uptime: 99 },
		];
		expect(
			resolvePreferredProvider(preferred, regionalCandidates, scores),
		).toBeNull();
	});
});

describe("deriveConversationAffinityKey", () => {
	const system = { role: "system", content: "You are a helpful assistant." };
	const firstUser = { role: "user", content: "Summarize this repository." };

	it("is stable across the turns of one conversation", () => {
		const turn1 = [system, firstUser];
		const turn2 = [
			system,
			firstUser,
			{ role: "assistant", content: "It is an LLM gateway." },
			{ role: "user", content: "Which providers does it support?" },
		];

		const key = deriveConversationAffinityKey(turn1);
		expect(key).toMatch(/^[0-9a-f]{32}$/);
		expect(deriveConversationAffinityKey(turn2)).toBe(key);
	});

	it("differs between conversations with different openings", () => {
		expect(deriveConversationAffinityKey([system, firstUser])).not.toBe(
			deriveConversationAffinityKey([
				system,
				{ role: "user", content: "Write a haiku." },
			]),
		);
		expect(
			deriveConversationAffinityKey([
				{ role: "system", content: "Another system prompt." },
				firstUser,
			]),
		).not.toBe(deriveConversationAffinityKey([system, firstUser]));
	});

	it("keys on structured content parts too", () => {
		const parts = [
			{
				role: "user",
				content: [{ type: "text", text: "Describe the attached file." }],
			},
		];
		expect(deriveConversationAffinityKey(parts)).toBe(
			deriveConversationAffinityKey([
				...parts,
				{ role: "assistant", content: "Sure." },
			]),
		);
	});

	it("only hashes a bounded prefix of a huge opening", () => {
		const huge = "x".repeat(100_000);
		expect(
			deriveConversationAffinityKey([
				{ role: "system", content: huge },
				{ role: "user", content: "first" },
			]),
		).toBe(
			deriveConversationAffinityKey([
				{ role: "system", content: huge },
				{ role: "user", content: "second" },
			]),
		);
	});

	it("returns undefined without a user message", () => {
		expect(deriveConversationAffinityKey(undefined)).toBeUndefined();
		expect(deriveConversationAffinityKey([])).toBeUndefined();
		expect(deriveConversationAffinityKey([system])).toBeUndefined();
	});
});

describe("resolveConversationProvider", () => {
	const sticky = {
		enabled: true,
		ttlSeconds: 3600,
		uptimeThreshold: 85,
		scoreMargin: 0.15,
	};
	const googleCandidates = [
		{ providerId: "google-ai-studio", region: undefined },
		{ providerId: "google-vertex", region: "global" },
	];

	it("keeps the conversation on its provider even when another scores far better", () => {
		const scores = [
			{ providerId: "google-ai-studio", score: 0.9, uptime: 99 },
			{ providerId: "google-vertex", region: "global", score: 0.1, uptime: 99 },
		];
		// The org-wide hysteresis would move away (0.8 > 0.15 margin)...
		expect(
			resolvePreferredProvider(
				{ providerId: "google-ai-studio" },
				googleCandidates,
				scores,
				sticky,
			),
		).toBeNull();
		// ...the conversation pin does not.
		expect(
			resolveConversationProvider(
				{ providerId: "google-ai-studio" },
				googleCandidates,
				scores,
				sticky,
			),
		).toEqual(googleCandidates[0]);
	});

	it("releases the pin when the provider is unhealthy", () => {
		const scores = [
			{ providerId: "google-ai-studio", score: 0.1, uptime: 99 },
			{ providerId: "google-vertex", region: "global", score: 0.2, uptime: 40 },
		];
		expect(
			resolveConversationProvider(
				{ providerId: "google-vertex", region: "global" },
				googleCandidates,
				scores,
				sticky,
			),
		).toBeNull();
	});

	it("releases the pin when the provider is no longer a candidate", () => {
		expect(
			resolveConversationProvider(
				{ providerId: "google-vertex", region: "eu" },
				googleCandidates,
				[{ providerId: "google-ai-studio", score: 0.1, uptime: 99 }],
				sticky,
			),
		).toBeNull();
	});
});

describe("serializeBounded", () => {
	it("matches JSON.stringify within the budget", () => {
		const value = [
			["system", null, "You are helpful."],
			["user", null, [{ type: "text", text: 'quote " and \\ ' }]],
			{ a: 1, b: true, c: undefined, d: [null] },
		];
		expect(serializeBounded(value, 10_000)).toBe(JSON.stringify(value));
	});

	it("stops at the limit for huge content", () => {
		const image = `data:image/png;base64,${"A".repeat(5_000_000)}`;
		const value = [
			[
				"user",
				null,
				[
					{ type: "image_url", image_url: { url: image } },
					{ type: "text", text: "after the image" },
				],
			],
		];
		const out = serializeBounded(value, 1024);
		expect(out).toHaveLength(1024);
		expect(JSON.stringify(value).startsWith(out)).toBe(true);
	});
});
