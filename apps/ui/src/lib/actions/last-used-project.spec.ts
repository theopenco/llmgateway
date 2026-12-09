import { beforeEach, describe, expect, test, vi } from "vitest";

import { setLastUsedProjectAction } from "./last-used-project.js";

const { set } = vi.hoisted(() => ({ set: vi.fn() }));

vi.mock("next/headers", () => ({
	cookies: async () => ({ set, getAll: () => [], delete: vi.fn() }),
}));

describe("setLastUsedProjectAction", () => {
	beforeEach(() => {
		set.mockClear();
	});

	test("sets the cookie for valid IDs", async () => {
		await setLastUsedProjectAction("abc123XYZ", "proj_456-a");
		expect(set).toHaveBeenCalledTimes(1);
		expect(set.mock.calls[0]?.[0]).toBe(
			"llmgateway-last-used-project-abc123XYZ",
		);
		expect(set.mock.calls[0]?.[1]).toBe("proj_456-a");
	});

	test.each([
		["a\r\nSet-Cookie: injected=1", "p"],
		["org", "p\r\nX-Injected: 1"],
		["a=b; Path=/", "p"],
		["org", ""],
		["", "p"],
		["órg", "p"],
		["org", "x".repeat(65)],
	])("ignores invalid input %j / %j", async (orgId, projectId) => {
		await expect(
			setLastUsedProjectAction(orgId, projectId),
		).resolves.toBeUndefined();
		expect(set).not.toHaveBeenCalled();
	});

	test("ignores non-string input", async () => {
		await setLastUsedProjectAction(
			{ toString: () => "x" } as unknown as string,
			"p",
		);
		expect(set).not.toHaveBeenCalled();
	});
});
