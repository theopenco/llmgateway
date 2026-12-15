import { afterEach, describe, expect, test, vi } from "vitest";

import {
	EU_ENDPOINT_BASE_URL,
	EU_ENDPOINT_CLAIM,
	isEuEndpointEnabled,
} from "./eu-endpoint";

afterEach(() => {
	vi.unstubAllEnvs();
});

describe("isEuEndpointEnabled", () => {
	test("is on only for the exact string true", () => {
		vi.stubEnv("NEXT_PUBLIC_EU_ENDPOINT", "true");
		expect(isEuEndpointEnabled()).toBe(true);
		vi.stubEnv("NEXT_PUBLIC_EU_ENDPOINT", "1");
		expect(isEuEndpointEnabled()).toBe(false);
		vi.stubEnv("NEXT_PUBLIC_EU_ENDPOINT", "");
		expect(isEuEndpointEnabled()).toBe(false);
	});
});

describe("EU endpoint copy", () => {
	test("uses the contract base URL and approved claim", () => {
		expect(EU_ENDPOINT_BASE_URL).toBe("https://eu.llmgateway.io/v1");
		expect(EU_ENDPOINT_CLAIM).toContain(
			"billing metadata (timestamps, token counts, cost, model, provider, ids, status) is stored in the US",
		);
		expect(EU_ENDPOINT_CLAIM.toLowerCase()).not.toContain(
			"no data leaves the eu",
		);
	});
});
