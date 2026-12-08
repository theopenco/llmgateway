import { beforeEach, describe, expect, it, vi } from "vitest";

import {
	getContentFilterFocusOrganizations,
	getContentFilterViolations,
} from "./admin-content-filter";
import { getContentFilterSettings } from "./admin-settings";

let status = 503;

vi.mock("./server-api", () => ({
	createServerApiClient: async () => ({
		GET: async () => ({
			error: { message: "Unavailable" },
			response: new Response(null, { status }),
		}),
	}),
}));

const loaders = [
	["settings", () => getContentFilterSettings()],
	["violations", () => getContentFilterViolations("24h")],
	[
		"focused organizations",
		() => getContentFilterFocusOrganizations("24h", "test"),
	],
] as const;

describe("content filter request failures", () => {
	beforeEach(() => {
		status = 503;
	});

	it.each(loaders)(
		"does not turn unavailable %s into empty data",
		async (_name, load) => {
			await expect(load()).rejects.toThrow();
		},
	);

	it.each(loaders)(
		"returns null for %s when the API rejects the session",
		async (_name, load) => {
			for (const rejected of [401, 403]) {
				status = rejected;
				await expect(load()).resolves.toBeNull();
			}
		},
	);
});
