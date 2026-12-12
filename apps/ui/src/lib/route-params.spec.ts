import { describe, expect, it } from "vitest";

import { decodeRouteParam, safeDecodeURIComponent } from "./route-params";

const malformed = ["%", "%E0%A4%A", "100%"];

function thrownDigest(fn: () => unknown): string | undefined {
	try {
		fn();
	} catch (error) {
		return (error as { digest?: string }).digest;
	}
	return undefined;
}

describe("safeDecodeURIComponent", () => {
	it("decodes valid input", () => {
		expect(safeDecodeURIComponent("gpt-4o%2Fmini")).toBe("gpt-4o/mini");
	});

	it.each(malformed)("returns null for %s", (value) => {
		expect(safeDecodeURIComponent(value)).toBeNull();
	});
});

describe("decodeRouteParam", () => {
	it("decodes valid input", () => {
		expect(decodeRouteParam("claude%20sonnet")).toBe("claude sonnet");
	});

	it.each(malformed)("renders a 404 for %s", (value) => {
		expect(thrownDigest(() => decodeRouteParam(value))).toBe(
			"NEXT_HTTP_ERROR_FALLBACK;404",
		);
	});
});
