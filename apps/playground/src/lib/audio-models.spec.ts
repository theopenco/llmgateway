import { describe, expect, it } from "vitest";

import {
	initialAudioModels,
	matchVoice,
	speechModels,
	voiceForModel,
} from "./audio-models";

import type { ApiModel } from "@/lib/fetch-models";

const models = [
	{
		id: "tts-1",
		output: ["audio"],
		mappings: [
			{
				providerId: "openai",
				status: "active",
				speechGenerations: true,
				realtime: null,
			},
			{ providerId: "offline", status: "inactive", speechGenerations: true },
			{
				providerId: "removed",
				status: "active",
				speechGenerations: true,
				deactivatedAt: "2020-01-01",
			},
			{ providerId: "chat", status: "active", speechGenerations: false },
		],
	},
	{
		id: "grok-voice-3-0",
		output: ["text", "audio"],
		mappings: [{ providerId: "xai", speechGenerations: null, realtime: true }],
	},
	{
		id: "gpt-4o",
		output: ["text"],
		mappings: [
			{ providerId: "openai", speechGenerations: null, realtime: null },
		],
	},
] as unknown as ApiModel[];

describe("speechModels", () => {
	it("lists speech models and leaves out realtime models that also output audio", () => {
		const offered = speechModels(models);
		expect(offered.map((model) => model.id)).toEqual(["tts-1"]);
		expect(offered[0].mappings.map((mapping) => mapping.providerId)).toEqual([
			"openai",
		]);
	});
});

describe("initialAudioModels", () => {
	const offered = [
		{ id: "tts-1" },
		{ id: "openai/tts-1" },
		{ id: "eleven-v3" },
	];

	it("keeps the first saved selection the picker offers", () => {
		expect(
			initialAudioModels(["eleven-v3,openai/tts-1", "tts-1"], offered),
		).toEqual(["eleven-v3", "openai/tts-1"]);
	});

	it("drops saved models the picker no longer offers", () => {
		expect(initialAudioModels(["grok-voice-3-0,eleven-v3"], offered)).toEqual([
			"eleven-v3",
		]);
	});

	it("falls through to the next saved selection, then the first offered model", () => {
		expect(
			initialAudioModels(["xai/grok-voice-3-0", "eleven-v3"], offered),
		).toEqual(["eleven-v3"]);
		expect(initialAudioModels(["grok-voice-3-0", null], offered)).toEqual([
			"tts-1",
		]);
	});

	it("selects nothing when the picker offers nothing", () => {
		expect(initialAudioModels(["tts-1"], [])).toEqual([]);
	});
});

describe("voiceForModel", () => {
	it("returns the model's own spelling", () => {
		const config = { voices: ["Vivian", "Serena"], defaultVoice: "Vivian" };
		expect(voiceForModel("serena", config)).toBe("Serena");
	});

	it("prefers an exact match over one that differs in case", () => {
		const config = { voices: ["Serena", "serena"], defaultVoice: "Serena" };
		expect(voiceForModel("serena", config)).toBe("serena");
	});

	it("falls back to the default for a voice the model lacks", () => {
		const config = { voices: ["alloy", "nova"], defaultVoice: "alloy" };
		expect(voiceForModel("Serena", config)).toBe("alloy");
		expect(voiceForModel("Serena", { voices: [], defaultVoice: "" })).toBe("");
	});
});

describe("matchVoice", () => {
	it("returns the model's own spelling, preferring an exact match", () => {
		expect(matchVoice("serena", ["Vivian", "Serena"])).toBe("Serena");
		expect(matchVoice("serena", ["Serena", "serena"])).toBe("serena");
	});

	it("returns nothing for a voice the model lacks", () => {
		expect(matchVoice("alloy", ["Vivian", "Serena"])).toBeUndefined();
	});
});
