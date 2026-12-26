import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type * as GoogleTag from "./google-tag";

const page = {
	location: { href: "https://app.example/a?x=MARKER&gclid=click#MARKER" },
	dataLayer: undefined as unknown[] | undefined,
};

function sent(): unknown[][] {
	return (page.dataLayer ?? []).map((entry) =>
		Array.from(entry as ArrayLike<unknown>),
	);
}

describe("Google tag", () => {
	let tag: typeof GoogleTag;

	beforeEach(async () => {
		vi.resetModules();
		vi.stubGlobal("window", {
			...page,
			location: { ...page.location },
		});
		vi.stubGlobal("document", {
			referrer: "https://other.example/b?x=MARKER&utm_source=news",
		});
		tag = await import("./google-tag");
		tag.startGoogleTag(["G-TEST", "AW-TEST"]);
		page.dataLayer = window.dataLayer;
	});

	afterEach(() => {
		page.dataLayer = undefined;
		vi.unstubAllGlobals();
	});

	it("gives every config a clean location and referrer", () => {
		const values = {
			page_location: "https://app.example/a?gclid=click",
			page_referrer: "https://other.example/b?utm_source=news",
		};
		expect(sent()).toEqual([
			["js", expect.any(Date)],
			["config", "G-TEST", values],
			["config", "AW-TEST", values],
		]);
	});

	it("updates every config once when the page changes", () => {
		window.location.href = "https://app.example/c?x=MARKER";
		tag.updateGoogleTagPage();
		tag.updateGoogleTagPage();
		const values = {
			page_location: "https://app.example/c",
			page_referrer: "https://app.example/a?gclid=click",
			update: true,
		};
		expect(sent().slice(3)).toEqual([
			["config", "G-TEST", values],
			["config", "AW-TEST", values],
		]);
	});

	it("does not configure twice", () => {
		tag.startGoogleTag(["G-TEST"]);
		tag.updateGoogleTagPage();
		expect(sent()).toHaveLength(3);
	});

	it("cleans the automatic events before the tag reads them", () => {
		const element = { href: "https://app.example/d?x=MARKER" };
		const entry = {
			event: "gtm.historyChange-v2",
			"gtm.oldUrl": "https://app.example/a?x=MARKER&gclid=click",
			"gtm.newUrl": "https://app.example/c?x=MARKER",
			"gtm.elementUrl": "/d?x=MARKER",
			"gtm.element": element,
		};
		window.dataLayer?.push(entry);
		expect(window.dataLayer?.at(-1)).toBe(entry);
		expect(entry).toEqual({
			event: "gtm.historyChange-v2",
			"gtm.oldUrl": "https://app.example/a?gclid=click",
			"gtm.newUrl": "https://app.example/c",
			"gtm.elementUrl": "/d",
			"gtm.element": element,
		});
	});
});
