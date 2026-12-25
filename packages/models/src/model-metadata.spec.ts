import { describe, expect, it } from "vitest";

import { models } from "./models.js";

import type { ModelDefinition, ProviderModelMapping } from "./models.js";

// A model's non-text capabilities are signalled by per-mapping flags, but the
// gateway routes gate requests on the model-level `output` array. The two must
// agree: a model that serves a dedicated endpoint (embeddings, OCR, etc.) must
// declare the matching output, or chat completions (which defaults a missing
// `output` to ["text"]) would wrongly accept it. Image is intentionally allowed
// on chat completions, so image-gen models just need "image" present — they may
// also output text.
const REQUIRED_OUTPUT_BY_FLAG: {
	flag: keyof ProviderModelMapping;
	output: string;
}[] = [
	{ flag: "imageGenerations", output: "image" },
	{ flag: "embeddings", output: "embedding" },
	{ flag: "speechGenerations", output: "audio" },
	{ flag: "musicGenerations", output: "audio" },
	{ flag: "videoGenerations", output: "video" },
	{ flag: "ocr", output: "ocr" },
	{ flag: "transcriptions", output: "transcription" },
	{ flag: "realtimeTranscription", output: "transcription" },
	{ flag: "rerank", output: "rerank" },
	{ flag: "decisions", output: "decision" },
	{ flag: "search", output: "search" },
];

describe("model metadata", () => {
	// The gateway's 410 for a retired mapping names `<provider>/<replacedBy>`.
	it("names only replacements the same provider actively serves", () => {
		const catalogue: readonly ModelDefinition[] = models;
		const replaced = catalogue.flatMap((model) =>
			model.providers
				.filter((mapping) => mapping.replacedBy !== undefined)
				.map((mapping) => ({ model, mapping })),
		);
		expect(replaced.length).toBeGreaterThan(0);
		for (const { model, mapping } of replaced) {
			const label = `${mapping.providerId}/${model.id} -> ${mapping.replacedBy}`;
			expect(mapping.deactivatedAt, label).toBeInstanceOf(Date);
			const replacement = catalogue
				.find((candidate) => candidate.id === mapping.replacedBy)
				?.providers.find((p) => p.providerId === mapping.providerId);
			expect(replacement, label).toBeDefined();
			// Not even scheduled: retiring a replacement has to update this pointer.
			expect(replacement?.deactivatedAt, label).toBeUndefined();
		}
	});

	it("keeps the Gemini 3.1 Flash Image preview ID as a stable-model alias", () => {
		const stableModel = models.find(
			(model) => model.id === "gemini-3.1-flash-image",
		);
		const previewModel = models.find(
			(model) => model.id === "gemini-3.1-flash-image-preview",
		);

		expect(stableModel).toBeDefined();
		expect(previewModel).toBeDefined();
		const expectedMappings = [
			["google-ai-studio", "gemini-3.1-flash-image"],
			["google-vertex", "gemini-3.1-flash-image"],
			["quartz", "gemini-3.1-flash-image"],
		];

		for (const model of [stableModel, previewModel]) {
			expect(
				model?.providers.map((provider) => [
					provider.providerId,
					provider.externalId,
				]),
			).toEqual(expectedMappings);
		}
		expect(previewModel?.providers).toEqual(stableModel?.providers);
	});

	it("keeps the Gemini 3 Pro Image preview ID as a stable-model alias", () => {
		const stableModel = models.find(
			(model) => model.id === "gemini-3-pro-image",
		);
		const previewModel = models.find(
			(model) => model.id === "gemini-3-pro-image-preview",
		);

		expect(stableModel).toBeDefined();
		expect(previewModel).toBeDefined();
		const expectedMappings = [
			["google-ai-studio", "gemini-3-pro-image"],
			["google-vertex", "gemini-3-pro-image"],
			["quartz", "gemini-3-pro-image"],
		];

		for (const model of [stableModel, previewModel]) {
			expect(
				model?.providers.map((provider) => [
					provider.providerId,
					provider.externalId,
				]),
			).toEqual(expectedMappings);
		}
	});

	it("sets releasedAt for every model", () => {
		const missing = models
			.filter((model) => !model.releasedAt)
			.map((model) => model.id);

		expect(missing).toEqual([]);
	});

	it("uses valid Date instances for releasedAt", () => {
		const invalid = models
			.filter(
				(model) =>
					model.releasedAt !== undefined &&
					(!(model.releasedAt instanceof Date) ||
						Number.isNaN(model.releasedAt.getTime())),
			)
			.map((model) => model.id);

		expect(invalid).toEqual([]);
	});

	it("declares matching output for every non-text capability flag", () => {
		const offenders: string[] = [];

		for (const model of models as readonly ModelDefinition[]) {
			const outputs: string[] = model.output ?? ["text"];

			for (const { flag, output } of REQUIRED_OUTPUT_BY_FLAG) {
				const hasFlag = model.providers.some(
					(provider) => (provider as ProviderModelMapping)[flag] === true,
				);

				if (hasFlag && !outputs.includes(output)) {
					offenders.push(
						`${model.id} (flag "${flag}" needs output "${output}")`,
					);
				}
			}
		}

		expect(offenders).toEqual([]);
	});
});
