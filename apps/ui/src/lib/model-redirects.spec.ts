import { describe, expect, it } from "vitest";

import {
	getVirtualModelTarget,
	models,
	type ModelDefinition,
} from "@llmgateway/models";

import {
	removedModelRedirects,
	renamedModelRedirects,
} from "./model-redirects";

const catalogue = new Map<string, ModelDefinition>(
	models.map((model) => [model.id, model as ModelDefinition]),
);

// Directories, for removed models without a close successor.
const directories = new Set(["/models", "/models/text-to-image"]);

describe("model redirects", () => {
	it("send a renamed model to its current id", () => {
		for (const [from, to] of Object.entries(renamedModelRedirects)) {
			expect(catalogue.has(to), `${from} -> ${to}`).toBe(true);
		}
	});

	// A deactivation date counts as soon as it is set, so the pull request that
	// retires a target fails here instead of an unrelated build on that day.
	it("send a removed model to itself or to a model that still has a provider", () => {
		for (const [from, target] of Object.entries(removedModelRedirects)) {
			if (directories.has(target)) {
				continue;
			}
			const id = target.replace("/models/", "");
			const model = catalogue.get(id) ?? getVirtualModelTarget(id);
			expect(model, `${from} -> ${target}`).toBeDefined();
			if (from.endsWith("-free") && id.startsWith(from.replace(/-free$/, ""))) {
				continue;
			}
			expect(
				model?.providers.some((mapping) => !mapping.deactivatedAt),
				`${from} -> ${target}`,
			).toBe(true);
		}
	});
});
