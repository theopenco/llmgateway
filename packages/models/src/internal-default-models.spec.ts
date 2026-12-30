import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

import { models } from "./models.js";
import { isLiveMapping } from "./providers.js";

import type { ModelDefinition } from "./models.js";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const RETIREMENT_CHECK_DATE = new Date("2026-12-11");

const INTERNAL_DEFAULTS = [
	{
		label: "apps/api SKILL_GENERATION_MODEL",
		file: "apps/api/src/routes/skills.ts",
		pattern: /SKILL_GENERATION_MODEL\s*=\s*"([^"]+)"/,
		requiresToolChoice: true,
	},
	{
		label: "apps/api MEMORY_EXTRACTION_MODEL",
		file: "apps/api/src/routes/chat-projects.ts",
		pattern: /MEMORY_EXTRACTION_MODEL\s*=\s*"([^"]+)"/,
		requiresToolChoice: true,
	},
	{
		label: "apps/playground Escape DEFAULT_MODEL",
		file: "apps/playground/src/components/escape/escape-client.tsx",
		pattern: /DEFAULT_MODEL\s*=\s*"([^"]+)"/,
		requiresToolChoice: false,
	},
	{
		label: "apps/mobile escape-model preference default",
		file: "apps/mobile/src/lib/escape-model.ts",
		pattern: /createModelPreference\("escape",\s*"([^"]+)"\)/,
		requiresToolChoice: false,
	},
	{
		label: "apps/mobile Escape screen fallback",
		file: "apps/mobile/src/screens/Escape.tsx",
		pattern: /const selected = model\.data \?\? "([^"]+)"/,
		requiresToolChoice: false,
	},
] as const;

describe("internal default models", () => {
	it.each(INTERNAL_DEFAULTS)(
		"$label is live past 2026-12-10",
		({ file, pattern, requiresToolChoice }) => {
			const content = readFileSync(resolve(REPO_ROOT, file), "utf8");
			const match = content.match(pattern);
			expect(match, `expected pattern ${pattern} in ${file}`).not.toBeNull();

			const [providerId, modelId] = match![1].split("/");
			const def = (models as readonly ModelDefinition[]).find(
				(m) => m.id === modelId,
			);
			expect(def, `model ${modelId} not found in catalogue`).toBeDefined();

			const liveProviders = def!.providers.filter(
				(p) =>
					p.providerId === providerId &&
					isLiveMapping(p, RETIREMENT_CHECK_DATE),
			);
			expect(liveProviders.length).toBeGreaterThan(0);

			if (requiresToolChoice) {
				expect(
					liveProviders.some(
						(p) =>
							p.tools === true && p.supportedToolChoices?.includes("required"),
					),
				).toBe(true);
			}
		},
	);
});
