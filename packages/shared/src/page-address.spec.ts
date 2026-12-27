import { describe, expect, it } from "vitest";

import {
	cleanAddressesInText,
	cleanAddressReference,
	cleanPageAddress,
	cleanParameterValue,
} from "./page-address.js";

const PAGE = "https://app.example/path/page";

describe("cleanPageAddress", () => {
	it("keeps the origin, the path and the campaign parameters", () => {
		const campaign =
			"utm_source=a&utm_custom=b&gclid=1&gbraid=2&wbraid=3&gad_source=4&fbclid=5&msclkid=6&ttclid=7&twclid=8&li_fat_id=9&gclsrc=10&dclid=11&igshid=12&rdt_cid=13&epik=14&qclid=15&sccid=16&irclid=17&mc_cid=18&ref=friend";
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
		[
			"an address in a value",
			"?ref=https://b.example/c?MARKER",
			"?ref=https%3A%2F%2Fb.example%2Fc",
		],
		[
			"its fragment",
			"?ref=https://b.example/c%23MARKER+MARKER",
			"?ref=https%3A%2F%2Fb.example%2Fc",
		],
		[
			"its credentials",
			"?ref=https://MARKER:MARKER@b.example",
			"?ref=https%3A%2F%2Fb.example",
		],
		[
			"its campaign parameters",
			"?ref=https://b.example/c?utm_source=a",
			"?ref=https%3A%2F%2Fb.example%2Fc",
		],
		[
			"an address in a value without a scheme",
			"?ref=b.example%23MARKER",
			"?ref=b.example",
		],
		["a path in a value", "?ref=/c%3FMARKER", "?ref=%2Fc"],
		[
			"a path value in it",
			"?ref=https://b.example/invite/MARKER",
			"?ref=https%3A%2F%2Fb.example%2Finvite%2F%5Bvalue%5D",
		],
		["a broken escape", "?other=%E0%A4%A&%=MARKER", ""],
		["an empty query", "?", ""],
	])("handles %s", (_name, query, expected) => {
		expect(cleanPageAddress(PAGE + query)).toBe(PAGE + expected);
	});

	it.each([" ", "\t", "\n", "\r\n", "\u00a0"])(
		"cleans an address after %j in a value",
		(space) => {
			const value = `Read${space}https://MARKER:MARKER@b.example/c#MARKER`;
			const url = new URL(
				cleanPageAddress(`${PAGE}?ref=${encodeURIComponent(value)}`),
			);
			expect(url.searchParams.get("ref")).toBe(
				`Read${space}https://b.example/c`,
			);
		},
	);

	it("keeps punctuation in a campaign value", () => {
		const url = new URL(cleanPageAddress(`${PAGE}?utm_campaign=Q%26A+%231`));
		expect(url.searchParams.get("utm_campaign")).toBe("Q&A #1");
	});

	it.each([
		["/reset-password/MARKER", "/reset-password/[value]"],
		["/verify-email/MARKER.MARKER/", "/verify-email/[value]/"],
		["/a/Invite/MARKER/accept", "/a/Invite/[value]/accept"],
		["/invitations/MARKER?x=MARKER", "/invitations/[value]"],
		["/share/MARKER?ref=friend", "/share/[value]?ref=friend"],
		["/org/a1/chat/MARKER?ref=friend", "/org/a1/chat/[value]?ref=friend"],
	])("counts %s with its siblings", (path, expected) => {
		expect(cleanPageAddress(`https://app.example${path}`)).toBe(
			`https://app.example${expected}`,
		);
		expect(cleanAddressReference(path)).toBe(expected);
		expect(cleanAddressesInText(`GET ${path}`)).toBe(`GET ${expected}`);
	});

	it.each([
		"/reset-password",
		"/reset-password/",
		"/share",
		"/shared/a",
		"/org/a1",
		"/org/a1/chat",
		"/org/a1/settings/b2",
		"/_next/static/chunks/app/org/[orgId]/chat/[shareId]/page-1a2b.js",
		"/_next/static/chunks/app/share/[shareId]/page-1a2b.js",
		"/blog/invite-friends/a",
		"/_next/static/chunks/app/invite/[token]/page-1a2b.js",
		"/_next/static/chunks/app/invite/%5Btoken%5D/page-1a2b.js",
		"/_next/static/chunks/app/reset-password/page-1a2b.js",
	])("keeps %s", (path) => {
		expect(cleanPageAddress(`https://app.example${path}`)).toBe(
			`https://app.example${path}`,
		);
		const frame = `at f (https://app.example${path}:1:23)`;
		if (path.endsWith(".js")) {
			expect(cleanAddressesInText(frame)).toBe(frame);
		}
	});

	it.each([
		["/p%3Fname=MARKER", "/p"],
		["/p%3fname%3DMARKER/b", "/p"],
		["/p%3Fa%3Fname=MARKER", "/p%3Fa"],
		["/p%3Fname=MARKER&x=MARKER?utm_source=a", "/p?utm_source=a"],
		["/what%3F", "/what%3F"],
		["/what%3F/a=b", "/what%3F/a=b"],
		["/caf%C3%A9%20a=b", "/caf%C3%A9%20a=b"],
	])("cuts a path at an encoded query in %s", (path, expected) => {
		expect(cleanPageAddress(`https://app.example${path}`)).toBe(
			`https://app.example${expected}`,
		);
		expect(cleanAddressReference(path)).toBe(expected);
		expect(cleanAddressesInText(`GET ${path}`)).toBe(`GET ${expected}`);
	});

	it("keeps the campaign after an encoded address in a query", () => {
		expect(
			cleanAddressesInText(
				"/a?ref=https%3A%2F%2Fb.example%2Fc%3Fx%3DMARKER&utm_source=a",
			),
		).toBe("/a?ref=https%3A%2F%2Fb.example%2Fc&utm_source=a");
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

describe("a login with an encoded query", () => {
	const query = "%3Fx=MARKER";
	const logins = [
		`MARKER${query}@`,
		`MARKER${query}:MARKER@`,
		`MARKER:MARKER${query}@`,
		`MARKER:MARKER%3Fx%3DMARKER@`,
		`MARKER${query}:MARKER${query}@`,
	];
	const cases = ["https://", "HTTPS://", "//"].flatMap((scheme) =>
		logins.flatMap((login) =>
			["", query].map((end) => [`${scheme}${login}app.example/a${end}`]),
		),
	);

	it.each(cases)("goes from %s", (address) => {
		const expected = address.startsWith("//")
			? "//app.example/a"
			: "https://app.example/a";
		expect(cleanAddressesInText(address)).toBe(expected);
		expect(cleanAddressesInText(`GET ${address} 200`)).toBe(
			`GET ${expected} 200`,
		);
		expect(cleanAddressReference(address)).toBe(expected);
		expect(cleanParameterValue(address).toLowerCase()).toBe(expected);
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
		["app.example/a#MARKER", "app.example/a"],
		["(from=app.example/a#MARKER", "(from=app.example/a"],
		["app.example#MARKER", "app.example"],
		["localhost:3000/a#MARKER", "localhost:3000/a"],
		["localhost/a#MARKER", "localhost/a"],
		["10.0.0.1/a#MARKER", "10.0.0.1/a"],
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
		"org/repo.git#12",
		"version 1.2#3",
		"Do you know app.example?",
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
		"/invite/a",
		"/invite/",
		"a.",
		"a.a#",
		"a:1",
		"1.1.1.1",
		"%3F",
		"%3Fa",
		"/org/",
		"/org/a/chat/",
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
