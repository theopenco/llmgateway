import React, { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { ContentFilterProviderLists } from "./content-filter-provider-lists";

import type {
	ContentFilterProvider,
	ProviderEdits,
} from "@/lib/content-filter-providers";

beforeAll(() => vi.stubGlobal("React", React));
afterAll(() => vi.unstubAllGlobals());

const base = {
	color: null,
	source: "catalogue",
	status: "active",
	recentRequestShare: 0,
	enabled: false,
	enforced: false,
	devPassEnforced: false,
} satisfies Partial<ContentFilterProvider>;

const providers: ContentFilterProvider[] = [
	{ ...base, id: "alpha", name: "Alpha Cloud", enabled: true },
	{
		...base,
		id: "carrier",
		name: "Example Carrier",
		source: "database",
		enabled: true,
	},
	{
		...base,
		id: "second",
		name: "Second Carrier",
		source: "database",
		recentRequestShare: 0.125,
	},
	{
		...base,
		id: "example-gone",
		name: "example-gone",
		source: "unknown",
		status: "inactive",
		recentRequestShare: null,
		enforced: true,
	},
];

function render(
	readOnly: boolean,
	entries = providers,
	edits: ProviderEdits = {},
): string {
	return renderToStaticMarkup(
		createElement(ContentFilterProviderLists, {
			providers: entries,
			edits,
			onEditsChange: () => undefined,
			pending: false,
			readOnly,
		}),
	);
}

describe("content filter provider lists", () => {
	it.each([false, true])(
		"marks both kinds and unknown ids, read-only: %s",
		(readOnly) => {
			const html = render(readOnly);
			expect(html).toContain("Alpha Cloud");
			expect(html).toContain("Example Carrier");
			expect(html.match(/Not in catalogue/g)?.length).toBeGreaterThanOrEqual(1);
			expect(html).toContain("example-gone");
			expect(html).toContain("No longer exists");
			expect(html).not.toMatch(/unknown/i);
		},
	);

	it("names the providers that are not on the list, with their share", () => {
		const html = render(false);
		expect(html).toContain("1 of 3 active providers is not on the list");
		expect(html).toContain("Second Carrier");
		expect(html).toContain("12.5%");
	});

	it("warns about the stored lists until an edit is saved", () => {
		expect(
			render(false, providers, {
				providerIds: { add: ["second"], remove: [] },
			}),
		).toContain("1 of 3 active providers is not on the list");
	});

	it("gives every remove button a name and no submit role", () => {
		const html = render(false);
		expect(html).toContain('aria-label="Remove example-gone"');
		expect(html.match(/<button(?![^>]*type="button")[^>]*>/g)).toBeNull();
	});

	it("shows no warning once every active provider is listed", () => {
		expect(
			render(
				false,
				providers.map((entry) => ({ ...entry, enabled: true })),
			),
		).not.toContain("not on the list");
	});
});
