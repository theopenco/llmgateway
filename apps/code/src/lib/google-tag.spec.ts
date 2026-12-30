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
			referrer: "https://other.example/share/MARKER?utm_source=news",
		});
		tag = await import("./google-tag");
		tag.startGoogleTag(["G-TEST", "AW-TEST"]);
		page.dataLayer = window.dataLayer;
	});

	afterEach(() => {
		page.dataLayer = undefined;
		vi.unstubAllGlobals();
	});

	it("sets a clean location and referrer before any config", () => {
		expect(sent()).toEqual([
			["js", expect.any(Date)],
			[
				"set",
				{
					page_location: "https://app.example/a?gclid=click",
					page_referrer: "https://other.example/share/[value]?utm_source=news",
				},
			],
			["config", "G-TEST"],
			["config", "AW-TEST"],
		]);
	});

	it("sends one page view when the path changes", () => {
		window.location.href = "https://app.example/c?x=MARKER";
		tag.updateGoogleTagPage();
		tag.updateGoogleTagPage();
		expect(sent().slice(4)).toEqual([
			[
				"set",
				{
					page_location: "https://app.example/c",
					page_referrer: "https://app.example/a?gclid=click",
				},
			],
			["event", "page_view"],
		]);
	});

	it("counts shared chats together", () => {
		window.location.href = "https://app.example/share/MARKER";
		tag.updateGoogleTagPage();
		expect(sent().slice(4)).toEqual([
			[
				"set",
				{
					page_location: "https://app.example/share/[value]",
					page_referrer: "https://app.example/a?gclid=click",
				},
			],
			["event", "page_view"],
		]);
	});

	it("moves later events along when only the campaign changes", () => {
		window.location.href = "https://app.example/a?x=MARKER";
		tag.updateGoogleTagPage();
		expect(sent().slice(4)).toEqual([
			["set", { page_location: "https://app.example/a" }],
		]);
	});

	it("ignores a change of other parameters", () => {
		window.location.href = "https://app.example/a?y=MARKER&gclid=click";
		tag.updateGoogleTagPage();
		expect(sent()).toHaveLength(4);
	});

	it("does not configure twice", () => {
		tag.startGoogleTag(["G-TEST"]);
		tag.updateGoogleTagPage();
		expect(sent()).toHaveLength(4);
	});

	// Google's wrapper reads the same object after ours, so it must change in
	// place.
	it("takes the event out of an automatic history entry", () => {
		const entry = {
			event: "gtm.historyChange-v2",
			"gtm.historyChangeSource": "pushState",
			"gtm.oldUrl": "https://app.example/a?x=MARKER&gclid=click",
			"gtm.newUrl": "https://app.example/c?x=MARKER",
		};
		window.dataLayer?.push(entry);
		expect(window.dataLayer?.at(-1)).toBe(entry);
		expect(entry).toEqual({
			"gtm.historyChangeSource": "pushState",
			"gtm.oldUrl": "https://app.example/a?gclid=click",
			"gtm.newUrl": "https://app.example/c",
		});
	});

	it("cleans the other automatic events before the tag reads them", () => {
		const element = { href: "https://app.example/d?x=MARKER" };
		const entry = {
			event: "gtm.linkClick",
			"gtm.elementUrl": "/d?x=MARKER",
			"gtm.element": element,
		};
		window.dataLayer?.push(entry);
		expect(entry).toEqual({
			event: "gtm.linkClick",
			"gtm.elementUrl": "/d",
			"gtm.element": element,
		});
	});
});
