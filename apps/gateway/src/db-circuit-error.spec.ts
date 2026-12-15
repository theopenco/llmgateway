import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { app } from "@/app.js";
import * as cachedQueries from "@/lib/cached-queries.js";

import { DbCircuitOpenError } from "@llmgateway/cache";

vi.mock("@/lib/cached-queries.js", async (importOriginal) => ({
	...(await importOriginal<typeof cachedQueries>()),
	findApiKeyByToken: vi.fn(),
	listAirsidePairs: vi.fn(),
}));

describe("database circuit open without a stale fallback", () => {
	const previousOpenMs = process.env.DB_CIRCUIT_OPEN_MS;

	beforeEach(() => {
		process.env.DB_CIRCUIT_OPEN_MS = "5000";
	});

	afterEach(() => {
		vi.resetAllMocks();
		if (previousOpenMs === undefined) {
			delete process.env.DB_CIRCUIT_OPEN_MS;
		} else {
			process.env.DB_CIRCUIT_OPEN_MS = previousOpenMs;
		}
	});

	test("GET /v1/models returns 503 with Retry-After", async () => {
		vi.mocked(cachedQueries.listAirsidePairs).mockRejectedValue(
			new DbCircuitOpenError(),
		);

		const res = await app.request("/v1/models");

		expect(res.status).toBe(503);
		expect(res.headers.get("Retry-After")).toBe("5");
	});

	test("POST /v1/chat/completions returns 503 with Retry-After", async () => {
		vi.mocked(cachedQueries.findApiKeyByToken).mockRejectedValue(
			new DbCircuitOpenError(),
		);

		const res = await app.request("/v1/chat/completions", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer test-token",
			},
			body: JSON.stringify({
				model: "gpt-4o-mini",
				messages: [{ role: "user", content: "Hello" }],
			}),
		});

		expect(res.status).toBe(503);
		expect(res.headers.get("Retry-After")).toBe("5");
	});
});
