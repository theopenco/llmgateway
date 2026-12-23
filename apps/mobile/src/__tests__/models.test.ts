import { readChat } from "@/api/chat-messages";
import { eligibleModels, starterFirst, starters } from "@/lib/models";

import { models } from "@llmgateway/models";

import type { CatalogModel } from "@/lib/models";
import type { ProviderModelMapping } from "@llmgateway/models";

const offered = (...ids: string[]) =>
	ids.map((id) => ({ id })) as CatalogModel[];

test("a studio begins with a model that answers, not with the newest one", () => {
	expect(
		starterFirst(offered("newest", starters.video, "older"), "video"),
	).toEqual(offered(starters.video, "newest", "older"));
});

test("a studio still begins with something when its starter is gone", () => {
	expect(starterFirst(offered("newest", "older"), "video")).toEqual(
		offered("newest", "older"),
	);
	expect(starterFirst([], "video")).toEqual([]);
});

test.each(Object.entries(starters))(
	"the %s starter, %s, is still in the catalogue",
	(use, id) => {
		const providers = (models.find((model) => model.id === id)?.providers ??
			[]) as readonly ProviderModelMapping[];
		const live = providers.filter(
			({ deactivatedAt }) => !deactivatedAt || deactivatedAt > new Date(),
		);
		const jobs: Record<keyof typeof starters, keyof ProviderModelMapping> = {
			video: "videoGenerations",
			audio: "speechGenerations",
			decision: "decisions",
			transcription: "transcriptions",
			realtime: "realtime",
			realtimeTranscription: "realtimeTranscription",
		};
		expect(
			live.some((mapping) => mapping[jobs[use as keyof typeof starters]]),
		).toBe(true);
	},
);

const entry = (id: string) =>
	({
		id,
		status: "active",
		output: ["text"],
		mappings: [{ providerId: "maker", status: "active" }],
	}) as unknown as CatalogModel;

test("models changed to stop declining stay on the web", () => {
	const offers = [
		"grok-4-7",
		"deepseek-v4.1-flash-1214-uncensored",
		"ergo-1.0-abliterated",
		"kimi-k3.1-pro-cyber",
	].map(entry);
	expect(eligibleModels(offers, "text").map(({ id }) => id)).toEqual([
		"grok-4-7",
	]);
});

test.each([
	["maker/deepseek-v4.1-flash-uncensored", "auto"],
	["maker/grok-4-7", "maker/grok-4-7"],
])("a chat begun on the web with %s goes on with %s", (model, expected) => {
	const saved = { chat: { id: "chat", model }, messages: [] };
	expect(
		readChat(saved as unknown as Parameters<typeof readChat>[0]).chat.model,
	).toBe(expected);
});
