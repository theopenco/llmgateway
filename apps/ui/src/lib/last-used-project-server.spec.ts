import { beforeEach, describe, expect, test, vi } from "vitest";

import { getLastUsedProjectId } from "./last-used-project-server.js";

const { get } = vi.hoisted(() => ({ get: vi.fn() }));

vi.mock("next/headers", () => ({
	cookies: async () => ({ get }),
}));

describe("getLastUsedProjectId", () => {
	beforeEach(() => {
		get.mockReset();
	});

	test("returns a valid stored project ID", async () => {
		get.mockReturnValue({ value: "proj_456-a" });
		await expect(getLastUsedProjectId("abc123XYZ")).resolves.toBe("proj_456-a");
		expect(get).toHaveBeenCalledWith("llmgateway-last-used-project-abc123XYZ");
	});

	test("returns null without a cookie", async () => {
		get.mockReturnValue(undefined);
		await expect(getLastUsedProjectId("org")).resolves.toBeNull();
	});

	test("returns null for an invalid org ID without reading cookies", async () => {
		await expect(getLastUsedProjectId("a\r\nb")).resolves.toBeNull();
		expect(get).not.toHaveBeenCalled();
	});

	test.each(["", "p; Path=/", "x".repeat(65)])(
		"ignores invalid stored value %j",
		async (value) => {
			get.mockReturnValue({ value });
			await expect(getLastUsedProjectId("org")).resolves.toBeNull();
		},
	);
});
