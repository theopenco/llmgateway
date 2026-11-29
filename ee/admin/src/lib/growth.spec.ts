import { describe, expect, it } from "vitest";

import {
	gmailComposeUrl,
	isForbidden,
	parseProspectCsv,
	renderTemplate,
	trackedLink,
	unfilledVariables,
} from "./growth";

describe("isForbidden", () => {
	it("is true only for a 403 error envelope", () => {
		expect(isForbidden({ error: true, status: 403, message: "nope" })).toBe(
			true,
		);
		expect(isForbidden({ error: true, status: 500, message: "boom" })).toBe(
			false,
		);
		expect(isForbidden({ success: false, error: { name: "ZodError" } })).toBe(
			false,
		);
		expect(isForbidden(new TypeError("Failed to fetch"))).toBe(false);
		expect(isForbidden(undefined)).toBe(false);
	});
});

describe("renderTemplate", () => {
	it("fills known variables and leaves empty ones visible", () => {
		const text = renderTemplate(
			"Hi {{firstName}}, about {{ company }} and {{name}}",
			{
				firstName: "Ada",
				company: "Acme",
				name: "  ",
			},
		);
		expect(text).toBe("Hi Ada, about Acme and {{name}}");
		expect(unfilledVariables(text)).toEqual(["name"]);
	});

	it("leaves inherited property names as placeholders", () => {
		const template = "{{constructor}} {{toString}} {{__proto__}} {{firstName}}";
		expect(renderTemplate(template, { firstName: "Ada" })).toBe(
			"{{constructor}} {{toString}} {{__proto__}} Ada",
		);
	});
});

describe("trackedLink", () => {
	it("tags outreach links for attribution", () => {
		expect(trackedLink("newsletter", "newsletter", "/models")).toBe(
			"https://llmgateway.io/models?utm_source=newsletter&utm_medium=outreach&utm_campaign=newsletter",
		);
	});
});

describe("gmailComposeUrl", () => {
	it("encodes the draft", () => {
		const url = new URL(
			gmailComposeUrl("a@b.co", "hi there", "line 1\nline 2"),
		);
		expect(url.searchParams.get("su")).toBe("hi there");
		expect(url.searchParams.get("body")).toBe("line 1\nline 2");
		expect(url.searchParams.get("to")).toBe("a@b.co");
	});
});

describe("parseProspectCsv", () => {
	it("maps common export headers, quotes and bad values", () => {
		const { rows, dropped } = parseProspectCsv(
			[
				"Company,Full Name,Email,Website,Subscribers,Notes",
				'"Acme, Inc",Ada Lovelace,ADA@acme.io,acme.io,"12,500","Saw their ""AI"" launch"',
				",,bob@globex.com,,not-a-number,",
				",,,,,",
				"Initech,,not-an-email,https://initech.com,,",
			].join("\n"),
		);
		expect(dropped).toBe(1);
		expect(rows).toEqual([
			{
				name: "Acme, Inc",
				contactName: "Ada Lovelace",
				contactEmail: "ada@acme.io",
				url: "https://acme.io/",
				audienceSize: 12500,
				notes: 'Saw their "AI" launch',
			},
			{ name: "globex.com", contactEmail: "bob@globex.com" },
			{ name: "Initech", url: "https://initech.com/" },
		]);
	});

	it("keeps quoted newlines inside one record", () => {
		const { rows, dropped } = parseProspectCsv(
			'company,email,notes\r\n\r\nAcme,ada@acme.io,"first line\r\nsecond ""line"""\nGlobex,bob@globex.com,\n',
		);
		expect(dropped).toBe(0);
		expect(rows).toEqual([
			{
				name: "Acme",
				contactEmail: "ada@acme.io",
				notes: 'first line\r\nsecond "line"',
			},
			{ name: "Globex", contactEmail: "bob@globex.com" },
		]);
	});
});
