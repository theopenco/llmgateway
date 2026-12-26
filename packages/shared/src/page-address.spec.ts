import { describe, expect, it } from "vitest";

import {
	cleanAddressesInText,
	cleanAddressReference,
	cleanPageAddress,
} from "./page-address.js";

const PAGE = "https://app.example/path/page";

describe("cleanPageAddress", () => {
	it("keeps the origin, the path and the campaign parameters", () => {
		const campaign =
			"utm_source=a&utm_custom=b&gclid=1&gbraid=2&wbraid=3&gad_source=4&fbclid=5&msclkid=6&ttclid=7&twclid=8&li_fat_id=9&ref=friend";
		expect(cleanPageAddress(`${PAGE}?${campaign}`)).toBe(`${PAGE}?${campaign}`);
	});

	it.each([
		["another parameter", "?other=MARKER&utm_source=a", "?utm_source=a"],
		["a fragment", "#MARKER", ""],
		["parameters in a fragment", "#utm_source=MARKER", ""],
		["repeated names", "?x=MARKER&ref=a&x=MARKER&ref=b", "?ref=a&ref=b"],
		["an encoded allowed name", "?utm%5Fsource=a", "?utm_source=a"],
		["an encoded other name", "?%6Fther=MARKER", ""],
		["a name that only contains an allowed one", "?my_utm_source=MARKER", ""],
		["a name in other letter case", "?GCLID=MARKER", ""],
		["array syntax", "?ref[]=MARKER", ""],
		["a value glued on by a second ?", "?ref=a?other=MARKER", "?ref=a"],
		["a value glued on encoded", "?ref=a%26other%3DMARKER", "?ref=a"],
		["a value glued on by a semicolon", "?ref=a;other=MARKER", "?ref=a"],
		["a broken escape", "?other=%E0%A4%A&%=MARKER", ""],
		["an empty query", "?", ""],
	])("handles %s", (_name, query, expected) => {
		expect(cleanPageAddress(PAGE + query)).toBe(PAGE + expected);
	});

	it("keeps punctuation in a campaign value", () => {
		const url = new URL(cleanPageAddress(`${PAGE}?utm_campaign=Q%26A+%231`));
		expect(url.searchParams.get("utm_campaign")).toBe("Q&A #1");
	});

	it("drops credentials", () => {
		expect(cleanPageAddress("https://MARKER:MARKER@app.example/a")).toBe(
			"https://app.example/a",
		);
	});

	it("keeps the host of an app address", () => {
		expect(cleanPageAddress("android-app://com.example.app/?x=MARKER")).toBe(
			"android-app://com.example.app/",
		);
	});

	it.each([
		"",
		"not an address",
		"/relative?x=MARKER",
		"https://",
		"http://[MARKER",
		"mailto:MARKER@app.example",
		"data:text/plain,MARKER",
	])("turns %j into an empty string", (address) => {
		expect(cleanPageAddress(address)).toBe("");
	});
});

describe("cleanAddressReference", () => {
	it.each([
		["/a?x=MARKER&ref=b#MARKER", "/a?ref=b"],
		["page?x=MARKER one", "page"],
		["?x=MARKER", ""],
		["#MARKER", ""],
		["//app.example/a?x=MARKER", "//app.example/a"],
		["//MARKER:MARKER@app.example/a?x=MARKER", "//app.example/a"],
		["//app.example/@team/a", "//app.example/@team/a"],
		["/a-//team@b/c?x=MARKER", "/a-//team@b/c"],
		["https://app.example/a?x=one MARKER", "https://app.example/a"],
		["mailto:team@app.example?subject=MARKER", "mailto:team@app.example"],
		["file:///a/b.js?x=MARKER", "file:///a/b.js"],
	])("cleans %s", (reference, expected) => {
		expect(cleanAddressReference(reference)).toBe(expected);
	});
});

describe("cleanAddressesInText", () => {
	it("cleans each address and leaves the text", () => {
		expect(
			cleanAddressesInText(
				'Failed: "https://app.example/a?x=MARKER" and /b?x=MARKER, then (../c#MARKER',
			),
		).toBe('Failed: "https://app.example/a" and /b then (../c');
	});

	it.each([
		["[/b?x=MARKER", "[/b"],
		["at page?x=MARKER", "at page"],
		["localhost:3000/a?x=MARKER", "localhost:3000/a"],
		["app.example/a?x=MARKER&ref=b", "app.example/a?ref=b"],
		['https://app.example/a?x="one MARKER" b', "https://app.example/a b"],
		['https://app.example/a?x=\\"MARKER\\" b', "https://app.example/a b"],
		['https://app.example/a?x="one\\" MARKER" b', "https://app.example/a b"],
		[
			'https://app.example/a?x=\\"one\\\\\\" MARKER\\" b',
			"https://app.example/a b",
		],
		['https://app.example/a?x="MARKER', "https://app.example/a"],
		["https://app.example/a?x=<MARKER> b", "https://app.example/a b"],
		[
			'<a href="https://app.example/a?x=MARKER" title="b">',
			'<a href="https://app.example/a" title="b">',
		],
		["(//MARKER@app.example/a)", "(//app.example/a)"],
		["/b,(//MARKER:MARKER@app.example/a)", "/b,(//app.example/a)"],
		[
			"https://app.example/a,https://MARKER:MARKER@app.example/b",
			"https://app.example/a,https://app.example/b",
		],
		["//app.example?x=MARKER@b", "//app.example"],
		["/a?next=https://app.example/b?x=MARKER", "/a"],
		["from=https://app.example/a#MARKER", "from=https://app.example/a"],
		["(webpack-internal:///./x.tsx?12)", "(webpack-internal:///./x.tsx"],
	])("cleans %s", (text, expected) => {
		expect(cleanAddressesInText(text)).toBe(expected);
	});

	it.each([
		"Is it 1/2? Yes #1",
		"team@app.example",
		"$direct",
		"a/b",
		"org/repo#12",
		"/a-//team@b/c",
		"",
	])("leaves %j alone", (text) => {
		expect(cleanAddressesInText(text)).toBe(text);
	});

	it.each([
		"!",
		"a:",
		"/?",
		"//",
		",//a",
		"https://",
		'?="',
		'?="\\',
		'?=\\"',
		"?=\\",
		"?=<",
	])("stays fast on repeated %j", (part) => {
		const text = part.repeat(65_535 / part.length);
		const start = performance.now();
		cleanAddressesInText(text);
		expect(performance.now() - start).toBeLessThan(1000);
	});
});
