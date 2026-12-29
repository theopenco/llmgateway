import { describe, expect, it } from "vitest";

import { accountTagChanges, customTagError } from "./crm-meta";

function selection(type: string, tags?: string) {
	const data = new FormData();
	data.set("accountType", type);
	if (tags !== undefined) {
		data.set("tags", tags);
	}
	return data;
}

describe("CRM tag edits", () => {
	it("distinguishes untouched creation from an explicit reset", () => {
		expect(accountTagChanges(selection("keep"))).toStrictEqual({});
		expect(accountTagChanges(selection("auto"))).toStrictEqual({
			accountTypes: [],
		});
		expect(accountTagChanges(selection("both"))).toStrictEqual({
			accountTypes: ["enterprise-client", "airside-provider"],
		});
	});

	it.each(["enterprise-client", "airside-provider"])(
		"does not silently discard %s from mixed custom tags",
		(type) => {
			const text = `  QA, ${type.toUpperCase()} , gpu`;
			expect(customTagError(text)).toContain("Account type");
			expect(customTagError(type)).toContain(type);
			expect(customTagError(`${type}-tools`)).toBe("");
			expect(accountTagChanges(selection("auto", text), ["qa"])).toStrictEqual({
				customTags: ["qa", type, "gpu"],
			});
		},
	);

	it("omits untouched fields on a stale profile save", () => {
		expect(
			accountTagChanges(selection("auto", "Airside-Provider"), [
				"Airside-Provider",
			]),
		).toStrictEqual({});
		const saved = ["gpu", "airside-provider", "sso"];
		expect(
			accountTagChanges(selection("airside-provider", "gpu, sso"), saved),
		).toStrictEqual({});
		expect(
			accountTagChanges(selection("auto", "gpu, sso"), saved),
		).toStrictEqual({ accountTypes: [] });
		expect(
			accountTagChanges(selection("airside-provider", " Beta, gpu"), saved),
		).toStrictEqual({ customTags: ["beta", "gpu"] });
		expect(accountTagChanges(selection("auto", ""), ["gpu"])).toStrictEqual({
			customTags: [],
		});
	});
});
