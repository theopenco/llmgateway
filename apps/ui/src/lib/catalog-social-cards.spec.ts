import React from "react";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import ProviderImage from "@/app/providers/[id]/opengraph-image";
import CountryImage from "@/app/providers/country/[country]/opengraph-image";
import ProvidersImage from "@/app/providers/opengraph-image";
import YearImage from "@/app/timeline/[year]/opengraph-image";
import { generateCategoryOgImage } from "@/components/models/category-og-image";

beforeAll(() => vi.stubGlobal("React", React));
afterAll(() => vi.unstubAllGlobals());

vi.mock("@llmgateway/shared/social-card", () => ({
	socialCard: ({ eyebrow, title, accent, detail }: Record<string, string>) =>
		[eyebrow, title, accent, detail].filter(Boolean).join(" "),
}));
vi.mock("./fetch-models", () => ({
	fetchModels: () => {
		throw new Error("No API at build time");
	},
}));

describe("prerendered directory cards", () => {
	it.each([
		["decision", () => generateCategoryOgImage("decisions")],
		["discount", () => generateCategoryOgImage("discounted")],
		[
			"TypeSafe AI",
			() => ProviderImage({ params: Promise.resolve({ id: "typesafe" }) }),
		],
		[
			"United States",
			() => CountryImage({ params: Promise.resolve({ country: "us" }) }),
		],
		["providers", () => ProvidersImage()],
		["2026", () => YearImage({ params: Promise.resolve({ year: "2026" }) })],
	] as const)(
		"keeps %s identifiable without freezing live inventory",
		async (subject, render) => {
			const copy = await render();
			expect(copy).toMatch(new RegExp(subject, "i"));
			expect(copy).not.toMatch(/\b[\d,]+ (?:models?|providers?)\b/i);
		},
	);
});
